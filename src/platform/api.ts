import { reviewedBy } from '../domain/sub-task-responses.js';
import { GithubRest } from './github-rest.js';
import { GithubGitAccess } from './github-git-access.js';
import { featureEnabled } from './early-access.js';
import { CONCURRENT_AGENTS_FLAG } from '../config/feature-flags.js';
import * as __asyncCollections from '../util/async-collections.js';
import { CEO_KEY, RETIRE_NEEDS_PERSON, RETIRE_NOT_CANCEL, RETIRE_TARGET, retireLabel } from '../domain/coordinator.js';
import { cleanedReviewFiles } from '../domain/changed-files.js';
import { withSpendResolutions } from './spend-review.js';
import { isWebTarget, releaseReviewArtifacts, snapshotReviewArtifact, withReviewArtifacts } from '../store/review-artifacts.js';
import { ReviewInfoRejected, validateReviewActions } from '../agent/review-info.js';
import { worldHandleForView } from '../world/resolve.js';
import { projectAutonomy, setUpAutonomy } from './autonomous-projects.js';
import { normalizeSharing, personalAskText, possessive, sharingAllows, sharingAlwaysFor, sharingShows } from '../domain/personal-items.js';
import { relayOnlineTitle } from '../domain/browsing-relay.js';
import { ownerOnlyText, personalAvatar, personalDecider, personalSpendAsk } from './personal-owner.js';
import { openRelayRequest, organizationAllowsRelays, relayGrant, relayRequest, relaySettings, resolveRelayRequest, withdrawRelayRequest, type RelayRequest } from './relays.js';
import { activateJudge, approvingJudges, judgeAuthorized, judgeRoute, organizationJudge, projectJudge, recordJudge, removeJudge } from './judge.js';
import { JUDGE_AVATAR_ROLES, JUDGE_SCOPES, JUDGE_TEMPLATE_ID, judgeAuthorityText, judgeAvatarPrompt, normalizeJudge, storedJudge, type JudgeDuties, type JudgeScope } from '../domain/judge.js';
import { isDeepStrictEqual } from 'node:util';
import type { AutonomyScope, ProjectAutonomy } from '../domain/autonomous-projects.js';
import { BudgetService, PaymentRegistry, resolvePaymentPolicy, samePaymentPolicy, validatePaymentPolicy, withPolicyCurrency, type PaymentPolicy } from '../autonomy/payments.js';
import { approvalPillTone, approvalPool, money, shortfallText, type ApprovalShortfall } from '../autonomy/approval-budgets.js';
import { randomUUID } from 'node:crypto';
import { timingEnabled, installationTiming, timingReport } from '../timing/index.js';
import { checkoutBranches, expectedTaskRemoteHeads, recordTaskPublication } from '../world/publication.js';
import { recordHumanConfirmation } from './review-confirmation.js';
import { notifyChildSettlement } from './child-settlement.js';
import { WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError, type Client, type WorkflowExecutionDescription } from '@temporalio/client';
import { WorkflowIdReusePolicy } from '@temporalio/common';
import { Store, slugify, type CollaborationRequest, type PersonDelegationScope } from '../store/db.js';
import { TokenAuthority, type HumanDelegationArgs, type RevokedBy, type ScopedToken } from './tokens.js';
import { TOOL_CAPABILITY, Capability, IRREVERSIBLE_CAPABILITIES, ORGANIZATION_WIKI_WRITE_DENIED, allows, attenuate, heldBackCapabilities, withoutCapabilities } from './capabilities.js';
import { engineFor, PUBLIC_PRINCIPAL, PUBLIC_READ, type Decision } from './authz/index.js';
import { elicitationDecidersText } from './authz/rules/requests.js';
import { ownerAuthority } from './owner-authority.js';
import { AppGrants, sessionCapabilities } from '../auth/app-grants.js';
import { WORKFLOW_TYPE, SIG, pinnedType, TASK_WORKFLOW_TASK_TIMEOUT } from '../workflows/names.js';
import { isDelegationStop, isOutOfDiskEscalation, priceMayFreeMachine } from '../domain/escalation.js';
import { restoreLapsedDelegations } from './delegation-restore.js';
import { bundledStart, StartResolution } from './resolve-start.js';
import { MANIFESTS, RETIRED_WORKFLOWS, RETIRED_WORKFLOW_HINT, WorkflowManifest, eventCatalog } from '../contrib/manifests.js';
import { organizationSkillsDir, projectSkillsDir } from '../resolve/skills.js';
import { validGitBranch } from '../util/git-ref.js';
import type { WorkflowManager, WorkflowSummary } from '../packages/manager.js';
import {
  mergeQueueId,
  agentQueueId,
  accountCoordinatorId,
  SIG_CANCEL_MERGE,
  SIG_CANCEL_AGENT,
  SIG_CANCEL_ACCOUNT,
  SIG_PRIORITIZE,
  SIG_REORDER,
  QRY_QUEUE,
  SIG_SET_AGENT_CAPACITY,
  QRY_AGENT_QUEUE,
  QRY_ACCOUNT_TASK_LEASES,
  QRY_ACCOUNT_LEASE,
  QRY_ACCOUNT_QUEUE,
  SIG_REPLAN_ACCOUNTS,
  MERGE_QUEUE_WORKFLOW,
  AGENT_QUEUE_WORKFLOW,
} from '../coordinators/names.js';
import { templateContent, templateName, templateParams, templateAuthorization } from '../domain/task-templates.js';
import { derivedTaskTitle, forkSourceId, givenTaskTitle, taskNaming, type ForkSource } from '../domain/task-title.js';
import { landsByPushOnTavya } from '../domain/hosted-repository.js';
import { assertMessageForms } from '../domain/message-forms.js';
import { TaskRecord, TaskView, AttentionAsk, Message, Project, TaskInput, ImageRef, FileRef, Tag, SavedView, TaskTemplate, TaskQuery, AgentRole, AgentSpec, AgentAuthority, FieldSpec, Provider, PrincipalRef, ConfirmationPolicy, OrganizationExecutionPolicy, Stage, StageTransition, TaskRecoveryCheckpoint, AuthorizationSelection, mergeQueueDomains, Urgency, DEFAULT_URGENCY, normalizeUrgency, remotePolicyOf, ResourceAccess, ResourceTarget, type Avatar, type InheritedConversation, type TaskCreatedVia, type TaskCreator, type ConfirmConfig, type Repository, type WorldHandleRef } from '../domain/types.js';
import { askReachNotice, askReachNoticeKey, askRingKey, reachLine, unreachableNote } from '../domain/alert-reach.js';
import { hasActiveTriggers, cloneParamsWithoutTriggers, normalizeTriggers, validateTriggers, forcesRepeatable, awaitsSuccessOf, isSeries,
  normalizeFollowUpTriggers, validateFollowUpTriggers, followUpTriggerSummary, followUpsAfterFiring, taskUnstarted, eventRunTitle, type FollowUpTrigger, type TaskTrigger, isTrigger } from '../domain/triggers.js';
import { STORE_TASKS, runsOnInstall, storeTaskIsAvatar, storeTaskNeeds, storeTaskRepeatable, takenFromStore, type StoreNeed, type StoreTask } from '../domain/task-store.js';
import { EventRunRefused, applyTriggerContext, followUpMessage, normalizeEventInput, type KeyedRun, type ProjectEvent, type ProjectEventClaim,
  type ProjectEventInput, type ProjectEventOrigin, type TriggerContext } from '../domain/project-events.js';
import { newId } from '../util/id.js';
import { IncomingWebhooks, WebhookConfigError, webhookDeliveryKey, type IncomingWebhook, type LinkedPerson, type WebhookPatch } from '../integrations/incoming-webhooks.js';
import { isChatPlatform, type ChatPlatform } from '../integrations/chat-platforms.js';
import { chatThreadKey, type ChatReplies } from '../integrations/chat-replies.js';
import { ChatLinkError, ChatLinks, type ChatLink } from '../integrations/chat-links.js';
import { pullRequestOf } from '../domain/pull-requests.js';
import { evaluateQuery, fieldCatalogue, tagPath, EvalResult, EvalContext, forClauseValues, attentionCandidates, isCeo, pageOfResult } from '../domain/search.js';
import { parseQuery } from '../domain/query-language.js';
import { assertComputerFits, diskGrowsAtStart, providerLabel } from '../domain/computer-limits.js';
import { MANAGED_COMPUTE } from '../world/connections.js';
import { taskProvider } from '../world/task-provider.js';
import { ANY_PROVIDER, applyComputer, assertInFlightComputerEdit, computerOf, computerResizable, describeMachine, isAnyProvider, isComputerless, machineShape, normalizeComputer, sameMachine,
  type ComputerSpec, type MachineShape, worldMachine, LOCAL_WORLD_KINDS, NO_COMPUTER, runsOnHost,
  MAX_PRICE_BY_PARAM, maxPriceSetter, withoutMaxPrice, type MaxPriceSetter } from '../domain/computer.js';
import { resolveParamsLayers, assembleTaskInput, projectSettingsFor, globalSettingsFor, effectiveRepos, ValueMap } from './params.js';
import { splitSharedSettings } from '../domain/shared-settings.js';
import { coordinatorRetryMinutes, coordinatorSetting, normalizeCoordinatorSetting, coordinatorRolePrompt, rolePromptMarkerFor,
  readRolePromptMarker, ROLE_PROMPT_PARAM, type RolePromptMarker } from '../domain/coordinator.js';
import { REPOSITORY_BRANCHES_RESOLVED_PARAM, TARGET_CHOSEN_PARAM, applyRepoBranches, normalizeRepoBranches, planRepositoryBranches, repoBranchesFor, repositoryBranchDefaults, targetChosen } from './branch-defaults.js';
import { withTimeout } from '../util/timeout.js';
import { firstRunInput } from './task-start.js';
import path from 'node:path';
import fs from 'node:fs';
import { paths } from '../config/paths.js';
import { defaultProvider } from '../agent/adapters.js';
import { MAX_FILE_BYTES, MAX_FILES_BYTES_PER_MESSAGE, MAX_FILES_PER_MESSAGE, sanitizeAttachmentName } from '../store/attachments.js';
import { WikiScope, wikiRoot, listWiki, readWikiPage, writeWikiPage, deleteWikiPage, moveWikiPage, collectDefaultPages, isDefaultDelivered, searchWiki, suggestWiki, safeWikiPath, parseFrontmatter, renderWikiToc, resolveBuiltins, BUILTIN_WIKI_ENTRIES, BUILTIN_WIKI_PREFIX, WikiConflict } from '../wiki/wiki.js';
import { NOTES_MAX_CHARS, longRunningOn, longRunningSwitchedText, notesAgent, notesPageAgent, notesPageContent, notesPath, pageBodyOf, taskLabel } from '../domain/long-running.js';
import { longRunningToldKey, notesNoticeKey, notesWrittenKey } from '../activities/long-running.js';
import { copyRemoteWiki, RemoteWikiSnapshots } from '../wiki/remote-snapshot.js';
import { ensureOrganizationWiki, organizationWikiPublishTarget } from '../wiki/organization-wiki.js';
import { commitProjectWiki, wikiPageAt, ensureProjectWikiRepository, fetchProjectWikiBranch, mutateAndPublishProjectWiki, projectWikiBranches, projectWikiBranchView, removeProjectWikiRepository, serializeProjectWikiOperation, WikiBranchMissing, PROJECT_WIKI_BRANCH } from '../wiki/repository.js';
import { applyAgentSpec, defaultModel, defaultEffort, ProfileResolver, organizationProfileId, profileVisibleTo, projectProfileId } from '../agent/profiles.js';
import { effectiveParams, inputParamValues, isSet, sameValue, type EffectiveTaskParams, type ParamSource } from './effective-params.js';
import { AUTHORIZER_DEFAULT, AUTHORIZER_FIELD, normalizeAuthorizer, type AuthorizerRoute, type AutoApproval } from '../domain/task-authorizer.js';
import { adoptJudgeAsAuthorizer, forgetJudgeAsAuthorizer } from './task-authorizer-migration.js';
import { authorizerNominees, autoApprovalApplies, autoApprovalOf, autoApprovesNow, markAutoApprovalRevoked, noteAutoApproval, taskAuthorizerField, type Nominees } from './task-authorizer.js';
import { defaultAgentProfile } from './readiness.js';
import { assertQuote, computerRoute, readQuote, type ComputeQuote } from './computer-route.js';
import { capacityCause, type RoutePreview, type RouterConnections } from '../world/compute-router.js';
import { setupDataNeed } from '../world/data-disk.js';
import { outgrownDiskGb } from '../domain/disk-growth.js';
import { saveFailure } from '../world/save-failure.js';
import { looksLikeConversationUrl, PanagentError, publicConversationShare } from '../agent/panagent.js';
import { stepWindow } from './step-window.js';
import { importConversationShare } from '../agent/conversation-sources.js';
import { SHARE_APPS } from '../agent/conversation-shares.js';
import { hostLocal as deploymentHostLocal } from '../config/deployment.js';
import { FileAccessError, FileNotFoundError, projectRepositoryCredential, worldRunning } from '../world/project-files.js';
import { TaskFiles } from './task-files.js';
import { secretScope, TaskSecrets } from '../autonomy/task-secrets.js';
import { AuthorizationGrantError, LEVEL_AUDIENCES, type AuthorizationGap, type AuthorizationService, type EffectiveAuthorization } from './authorization.js';
import { PermissionRequests, exactCapability, type PermissionRequest } from './permission-requests.js';
import { AccessRequestError, RepositoryAccessRequests, taskRepositoryAccessRequests, withdrawRepositoryAccessRequests, type RepositoryAccessRequest } from '../integrations/repository-access.js';
import { repositoryAccessGrants } from '../integrations/project-github-access.js';
import { AuthorizationRequests, type AuthorizationRequest } from './authorization-requests.js';
import { RESOLVE_AGENT_ENABLED } from '../config/features.js';
import { confirmLayersOf } from '../domain/confirm.js';
import { untrustedBlock } from '../domain/untrusted.js';
import { applyEnvironmentChange, changedFieldsWords, changesNothing, editedFields, environmentChange, environmentDiffMarkdown,
  newCommands, normalizeEdit, notApplicable, recordEnvironmentChange, taskEnvironmentChanges, updateEnvironmentChange, type EnvironmentChange, type EnvironmentCheck } from './environment-changes.js';
import { EnvironmentChangeFollower } from './environment-change-checks.js';
import type { BuildConnections } from '../world/environment-build-start.js';
import { ProjectEnvironment } from '../store/project-environment.js';
import { McpElicitations, type McpElicitation } from './mcp-elicitations.js';
import { AVATAR_CALL_PREFIX, afterAvatarCall, avatarCallKey, subjectKinds, type AvatarCall, type AvatarCallEnd, type AvatarCallSubject } from '../domain/avatar-calls.js';
import { computerlessModelNeed } from '../agent/computerless.js';
import { elicitationFields } from '../mcp/elicitation.js';
import { baseTaskAuthority, endedTaskGrants, previousTaskGrants, taskAuthorityNow, taskGrants, tokenScopeOf } from './task-authority.js';
import { DELEGATED_PROFILE, delegatedFromParent } from './delegation.js';
import { authorizationAsk, permissionAsk, taskAgent, type PermissionAsk } from '../domain/permission-ask.js';
export { previousTaskGrants };
import type { KarmaxBus } from '../contrib/bus.js';
import type { WorldRegistry } from '../world/registry.js';
import type { WorldHandle } from '../world/types.js';
import { isRemoteWorldKind, worldRepos, worldRepoSource } from '../world/types.js';
import { linkedTaskView, listTaskBranchViews, projectTaskByKey, taskBranchView, taskLanded, taskViewLabel, wikiBranchOf, wikiViewOpens } from './task-branch-views.js';
import { pullRequestHandle } from '../world/pr-view.js';
import { repositoryBrokerCredentials } from '../world/hosted-git.js';
import { brokerImportLiveTaskBranch, brokerImportTaskBranch, brokerPublishBranch, brokerRefreshUpstream, describePublishFailures, type GitBrokerAuth } from '../world/git-broker.js';
import { sameRepository } from '../world/repository-identity.js';
import { remoteName } from '../domain/world-location.js';
import { forkLandingBranch, forkSourceLanding, forkWorldSource, type ForkWorldSource } from '../world/fork.js';
import { enrollWorldRepositories } from '../world/repository-enrollment.js';
import { ensureTaskBranchAncestry } from '../world/task-branch.js';
import type { WorldAccessService } from '../world/access.js';
import type { RunnerPoolService } from '../world/runners.js';
import { sizedTaskConfig } from '../world/auto-size.js';
import { autoReason } from '../domain/auto-size.js';
import { machineWaits, withMachineWait, type MachineWait } from '../world/machine-wait.js';
import { restoringWait, withRestoringWait } from '../world/restoring.js';
import { VaultItems, type CredentialAccessRequest, type VaultItem, type VaultItemPolicy, type VaultTaskPolicyOverrides } from '../autonomy/vault-items.js';
import { accountSharing, CONNECTION_PREFIX, connectionRequestsVia, passOnConnectionRequest, withdrawConnectionRequest } from '../integrations/connection-requests.js';
import type { ServiceConnection } from '../integrations/service-connections.js';
import { itemHandle, loosensPolicy } from '../autonomy/vault-items.js';
import { avatarAllows, avatarAuthorizationCapabilities, avatarCallableBy, avatarReaches, avatarReachesSelection, avatarEnabled, avatarPrincipal, avatarRoleOf, avatarSetting, forkedAvatar, notCallableReason,
  normalizeAvatarSetting, AVATAR_ROLE_LABELS, type AvatarRole } from './avatars.js';
import { principalName, TaskHistoryService, type HistoryScope, type HistoryScopeTask } from './task-history.js';
import type { HistoryKind } from '../store/task-history.js';
import { CapabilityError, ConflictError, FeatureOffError, NotFoundError, TaskStartedError, ValidationError, WouldDisarmError } from './errors.js';
import { decidedText, decidersText, decidingPrincipal, decisionMaker, makerWords, principalTaskId, requestRef, withDecisionMaker } from './decision-maker.js';
import { AVATAR_REASON_ASK, askingTaskLine, avatarTitle, markAvatarCallEnded, recordAvatarCall, recordAvatarDecision, taskRef } from './avatar-decisions.js';
import { CEO_PRINCIPAL, ensureCeo, untouchedCeoDraft } from './ceo.js';
import { acceptsQueuedMessages, parsePending, pendingForView, pendingMessagesKey, PENDING_MESSAGES_PREFIX, QUEUED_FOLLOW_UP_ACTION, type PendingMessage, type SentMessage } from './pending-messages.js';
import type { AccountLeaseAnswer, AccountQueueView } from '../coordinators/account.js';
import type { SchedulingQueueTask, SchedulingQueueView } from '../scheduling/view.js';
import { assertAgentSpec, childComputer, childPriceBy, inheritedComputer, subTaskParams, colonAgentKeys } from './agent-params.js';
import { CALLED_AGENT_FIELD, agentSpecsByParticipant, authorityKey, normalizeAgentAuthority, type StoredAgentAuthorization } from './agent-authority.js';
import { continuesInNewTask, endedTaskAnswer, endedTaskAsk, forkConversation, forkCut, forkedAgent, forkSourceRole, inheritForkAgent, type AgentChoice, type EndedTaskAsk, type ForkCut } from '../domain/forks.js';
import { EndedRunError } from './ended-run.js';
import { forkFilesFor, sourceConversation } from '../world/fork-files.js';
import { forkSourceRan, turnAgent } from '../agent/fork-at.js';
import { AGENT_SELECTOR, MAIN_AGENT, agentSelector, conversationFor, isParticipantKey, nextAgentKey, participantLabel, participantLabels, selectorAgent, taskAgentKeys } from '../domain/participants.js';
import type { CredentialBroker } from '../autonomy/broker.js';
import type { ProjectResourceService } from '../world/resources.js';
import { lifecycleReplacementKey } from './lifecycle-replacement.js';
import type { GithubActionsStatus, GithubActionsInspectOptions } from '../integrations/github-actions.js';
import { BRAND } from '../domain/brand.js';
import { withPullRequestStates } from '../integrations/github-pr.js';
import { canMergeAll, mergeCapableUsers } from '../integrations/github-merge-rights.js';
import { throughYouText, viaParent, type Via } from './sub-task-asks.js';
import { TaskTodos, statusState, type TodoCaller, type TodoInput } from './task-todos.js';
import { TaskBookmarks, type BookmarkCaller } from './task-bookmarks.js';
import type { BookmarkView } from '../domain/bookmarks.js';
import { OWN_AGENT, statusTask, type StatusAttachment, type StatusNow, type TodoItemView, type TodoList, type TodoRow } from '../domain/todos.js';
import { offeredOwners, personalRequestTitle, taskRequests, type RawRequest } from './task-asks.js';
import { askClosuresKey, askDismissalsKey, askOpen, readAskClosures, readAsksOpenFrom, readAskDismissals, waitSignature, type AskClosure, type RequestRecord, type AskClosures, type AskDismissals, type AskDismissalState } from '../domain/task-asks.js';
import type { TodoAskContext } from './task-todos.js';
import type { TodoRoute } from '../domain/todos.js';
import { messageAnchor, taskPath } from '../domain/console-links.js';
import { canonicalSelectors, documentedSelector } from '../domain/authorizer.js';

export { CapabilityError, NotFoundError, ValidationError } from './errors.js';

/** Signals a person or agent may send to a task; a workflow may offer more as
 *  declared actions (`TaskView.actions`, kind 'signal'). */
const PUBLIC_TASK_SIGNALS = new Set<string>([SIG.followUp, SIG.confirm, SIG.openPr, SIG.cancel, SIG.retry]);
/** Workflows whose tasks have an agent to keep messages for (wiki features/queued-messages). */
const QUEUEING_WORKFLOWS = new Set<string>(['software-dev', 'goal', 'just-do']);

/**
 * The dispatcher hook (SPEC §3.3). A triggered task is stored-not-started and
 * *armed* through this so the in-process scheduler can start it when a trigger
 * fires. Kept structural (not an import) so the API doesn't depend on the
 * scheduler, and so tests can pass a fake. Optional everywhere: with no armer
 * wired, triggered tasks are simply held as armed rows and picked up on the next
 * boot's re-arm (the store is the durable source of truth).
 */
/** Who a task may ask for input (`GET /api/agent/escalation-targets`). */
export interface EscalationTargets {
  taskId: string;
  users: Array<{ id: string; selector: string; name?: string }>;
  teams: Array<{ id: string; name: string; slug: string; selector: string }>;
  special: Array<{ selector: string; description: string }>;
  avatars: Array<{ id: string; name: string; selector: string }>;
}

/** Who can grant a task agent's permission request, nearest first (`permissionGrantors`). */
export interface PermissionGrantors {
  /** Tasks it acts for that hold it: their agents decide. */
  tasks: Array<{ taskId: string; num?: number; title: string; selector: string }>;
  users: Array<{ id: string; selector: string; name?: string }>;
  teams: Array<{ id: string; name: string; slug: string; selector: string; eligibleUserIds: string[] }>;
  /** Level groups, owners and everyone, each standing for its members who can. */
  special: Array<{ selector: string; eligibleUserIds: string[] }>;
  avatars: Array<{ id: string; name: string; selector: string }>;
  /** Whom a request naming no audience asks. */
  default?: string;
  /** Of the tasks the task's Authorizer field names (not in its chain), those that hold it all. */
  nominatedTasks?: string[];
}

/** The selectors a grantor list offers, in the order to ask them. */
function grantorSelectors(grantors: PermissionGrantors): string[] {
  return [...new Set([...grantors.tasks.map((task) => task.selector), ...(grantors.default ? [grantors.default] : []),
    ...grantors.special.map((group) => group.selector), ...grantors.teams.map((team) => team.selector),
    ...grantors.users.map((user) => user.selector), ...grantors.avatars.map((avatar) => avatar.selector)])];
}

/** A grantor list as agents and people read it: Authorizers as `authorizer:<id>`. */
function documentedGrantors<T extends PermissionGrantors>(grantors: T): T {
  return { ...grantors, avatars: grantors.avatars.map((avatar) => ({ ...avatar, selector: documentedSelector(avatar.selector) })),
    ...(grantors.default ? { default: documentedSelector(grantors.default) } : {}) };
}

/** The task whose authority a task was given: its parent, else the task whose agent created it. */
function delegatorOf(task: TaskRecord): string | undefined {
  return task.parentTaskId ?? (task.createdBy?.kind === 'task-agent' ? task.createdBy.taskId : undefined);
}

/** The refusal for an ask that names nobody: what the tool is for, the
 * alternative, and every selector the agent may use. */
export function unnamedAudienceError(targets: EscalationTargets, subTask: boolean): string {
  const choices = [
    ...targets.users.map((user) => `${user.selector}${user.name ? ` (${user.name})` : ''}`),
    ...targets.teams.map((team) => `${team.selector} (${team.name})`),
    ...targets.special.map((option) => `${option.selector} (${option.description.replace(/\.$/, '')})`),
    ...targets.avatars.map((avatar) => `${documentedSelector(avatar.selector)} (Authorizer ${avatar.name})`),
  ];
  return 'Name who to ask (audience). escalate_to_human is for input only a person can give — an approval, a secret, '
    + 'an action in the real world, a personal decision. For anything else, ask with pause (needs_input, no minutes); '
    + `it goes to ${subTask ? 'your parent task' : "whoever answers this task's questions"}.`
    + `\nYou can ask: ${choices.join('; ') || 'nobody — this task has no people to ask'}`;
}

export interface TriggerArmer {
  arm(task: TaskRecord): unknown;
  disarm(taskId: string): void;
  /** Graph-aware validation (self-dependency, cycles, dangling dependency ids).
   *  Only the armer can do this half — it needs the store to resolve dependency
   *  ids — so `armStoredTask` asks for it before mutating anything. */
  validationErrors?(task: TaskRecord): string[] | Promise<string[]>;
  /** A project event was recorded in this process (the inbox; see triggers). */
  projectEventRecorded?(event: ProjectEvent): void;
  /** Listen for a started task's follow-up triggers (none: stop listening). */
  armFollowUps?(task: TaskRecord): unknown;
}

/** A permanent co-ordinator's actions: no Cancel, which its workflow still
 * declares; its stage menu offers Retire instead (wiki features/coordinator § Retiring). */
function withoutCoordinatorCancel(actions: TaskView['actions'], task?: Pick<TaskRecord, 'params'>): TaskView['actions'] {
  return task && coordinatorSetting(task.params) ? actions.filter((action) => action.name !== 'cancel' && action.name !== 'finish') : [...actions];
}
/** A CEO a person retired, with its project: Restore makes it the CEO again. */
const retiredCeoKey = (taskId: string) => `ceo:retired:${taskId}`;
// Human-facing stage names. `do` is the replay-stable internal key; a person
// reads it as "Working" (the console's stageLabel says the same).
const stageName = (stage: string) => stage === 'human'
  ? 'Waiting for human input'
  : stage === 'do' ? 'Working'
    : stage.charAt(0).toUpperCase() + stage.slice(1);
const agentSnapshotKey = (taskId: string) => `task-agents:${taskId}`;
const wikiFiles = (root: string): string[] => {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const file = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(file);
      else out.push(file);
    }
  };
  walk('');
  return out;
};

function principalRefOf(principal: string, kind?: 'agent' | 'human' | 'system'): PrincipalRef | undefined {
  if (principal.startsWith('user:')) return { kind: 'user', userId: principal.slice(5) };
  if (principal.startsWith('avatar:')) return { kind: 'avatar', avatarId: principal.slice(7) };
  const taskAgent = principal.match(/^task-agent:([^:]+):(.+)$/);
  if (taskAgent) return { kind: 'task-agent', taskId: taskAgent[1]!, role: taskAgent[2]! };
  // Older callers used the bare user id as the token principal. Token kind is
  // authoritative here; retain that human provenance so @creator remains a
  // useful route for migrated installations and API clients.
  return kind === 'human' ? { kind: 'user', userId: principal } : undefined;
}

/** What calling an Authorizer in takes, in its project: making the task that
 * forks it (reading the conversation it forks). */
const AVATAR_CALL_CAPABILITIES: Capability[] = ['task:create', 'task:read', 'task:conversation:read', 'task:conversation:fork'];

/**
 * Whether an Authorizer's call to decide `subject` runs without a computer (wiki
 * features/avatars § Calling one in): deciding takes only tavya's platform
 * tools. Not an app connection, whose sign-in it may complete in a browser,
 * nor a model that cannot run without one (computerlessModelNeed: an agent
 * other than Claude, Codex or a host-served OpenCode model). Which login or
 * key a turn gets is known only then; a call that fails is made again on the
 * project's computer (settleAvatarCalls).
 */
function decidesWithoutComputer(avatar: Pick<Avatar, 'runtime'>, subject: AvatarCallSubject | undefined): boolean {
  if (!subject || subject.kind === 'connection') return false;
  const runtime = avatar.runtime;
  return !runtime?.provider || !computerlessModelNeed({ provider: runtime.provider, ...(runtime.model ? { model: runtime.model } : {}) }, { apiKey: true });
}

function creatorRefOf(caller: ScopedToken): PrincipalRef | undefined {
  return caller.taskId && caller.taskId !== '*'
    ? { kind: 'task-agent', taskId: caller.taskId, role: caller.role ?? 'do' }
    : principalRefOf(caller.principal, caller.kind);
}

/** Deepest cause message — unwraps Temporal's WorkflowUpdateFailedError → the
 *  validator's ApplicationFailure so the user sees the real "why". */
function unwrapCause(e: unknown): string {
  let cur: any = e;
  let msg = e instanceof Error ? e.message : String(e);
  for (let i = 0; cur && i < 8; i++) {
    if (typeof cur.message === 'string' && cur.message) msg = cur.message;
    cur = cur.cause;
  }
  return msg;
}

/** How long to wait on a live workflow query before falling back to the snapshot. */
const QUERY_TIMEOUT_MS = 3000;

/**
 * How long to wait for the durable engine to *accept* a new workflow before we
 * give up. A healthy server accepts in well under a second; this only trips when
 * Temporal is wedged/unreachable — in which case we surface a real error and undo
 * the task row instead of hanging the request and stranding an orphan task (the
 * "clicked queue, nothing happened, pile of tasks stuck at setup" failure mode).
 */
const START_TIMEOUT_MS = 12_000;
/** How many tasks of a fork lineage, and how many steps of each, a forked
 *  conversation shows before its own (`taskForkHistory`). */
const FORK_HISTORY_DEPTH = 8;
const FORK_HISTORY_STEPS = 300;
/** How many events other than steps a conversation is drawn from. */
const CONVERSATION_EVENTS = 300;
/** How long a create waits for the advisory GitHub merge preflight's warning. */
const PREFLIGHT_WAIT_MS = 2_000;
const TERMINAL_CLEANUP_TIMEOUT_MS = 10_000;

/**
 * Which workflows can start a replacement run from a failed execution's
 * persisted world/conversation checkpoint.
 *
 * `goal` belongs here and used to be excluded by a bare `=== 'software-dev'`
 * string test: every `goalV1_x` delegates to the matching `softwareDevV1_x`, so
 * `input.recovery` was already fully supported and only the check rejected it.
 * The exclusion also caught a task *created* as software-dev and switched to
 * Goal in flight — `changeWorkflow` persists the new name, so its recovery
 * controls silently vanished mid-task. Matches the `resumable` predicate below.
 *
 * `merge-only` is deliberately NOT here: `recoverFailedTask` injects a
 * "continue from the existing worktree" message and reads `session:<id>:do`,
 * and merge-only has no Do agent to resume. Adding it needs that assumption
 * removed first, not just a name in this set.
 */
const RECOVERABLE_WORKFLOWS = new Set(['software-dev', 'goal']);
/** Fields a later run of a task does not take from its first run's start
 * record (startLayer): its branches are its own once it starts, its project's
 * repositories are the project's. */
const UNKEPT_START_FIELDS: ReadonlySet<string> = new Set(['base', 'target', 'repoBranches', 'repos']);

/** Decisions a task page shows as under way once accepted (`acceptedAction`). */
const ACCEPTED_ACTIONS = new Set<string>([SIG.confirm, SIG.openPr, SIG.retry]);
const acceptedActionKey = (taskId: string) => `accepted-action:${taskId}`;

/** Why an approval's Apply is disabled, in a tooltip's words; undefined once it may be applied. */
function environmentApplyBlocked(change: EnvironmentChange): string | undefined {
  if (change.checkState === 'checking') return 'Checking its commands…';
  if (change.checkState === 'failed') return `A check failed${change.checkNote ? `: ${change.checkNote}` : ''}`;
  if (change.checkState === 'not-checked') return `Not checked${change.checkNote ? `: ${change.checkNote}` : ''}`;
  return undefined;
}

/** `_`-prefixed task params are platform metadata — the task's authorization
 * and delegation, its pinned GitHub account, fork provenance, the Temporal run
 * id, one-shot start flags. Only the platform writes them; remove any a caller
 * put in a params bag. Mutates and returns `params`. */
/** A draft, a task armed on a trigger, or a repeatable series: what has no workflow of its own yet. */
function unstarted(task: Pick<TaskRecord, 'params'> | undefined): boolean {
  return !!task && taskUnstarted(task.params);
}

/** `_maxPriceBy` as params to spread: nothing when there is no setter. */
function withPriceBy(setter: MaxPriceSetter | undefined): Record<string, MaxPriceSetter> {
  return setter ? { [MAX_PRICE_BY_PARAM]: setter } : {};
}

/** Whether a task's own Computer sets anything (a stale value that no longer validates sets nothing). */
function ownComputerSet(raw: unknown): boolean {
  try { return Object.keys(normalizeComputer(raw) ?? {}).length > 0; } catch { return false; }
}

function stripPlatformMetadata<T extends Record<string, unknown>>(params: T): T {
  for (const key of Object.keys(params)) if (key.startsWith('_')) delete params[key];
  return params;
}

/** The `agent:agent-N` specs of agents called into a task with `@`. */
function calledAgentFields(params: Record<string, unknown>): ValueMap {
  return Object.fromEntries(Object.entries(params).filter(([name]) => CALLED_AGENT_FIELD.test(name)));
}

/**
 * The merge-queue domains a task's view says it may be queued in: where to
 * look when a reorder names no domain, or names one the task is not in. Only a
 * hint — the coordinators are the fact (`KarmaxApi.mergeQueueSlot`). A view
 * names them in several ways, by version: `mergeDomains` (every slot held,
 * software-dev >= 1.10; under a GitHub fallback landing only those already
 * granted, none while the task waits), `mergeDomain` (the first), the world's
 * repositories with the target (mergeQueueDomains, as the workflow derives
 * them), and a GitHub landing's participants (`github:<slug>:<target>`).
 */
function mergeQueueCandidates(task: TaskRecord): string[] {
  const view = task.lastView;
  const state = view?.state as { mergeDomain?: unknown; mergeDomains?: unknown; recoveryWorld?: WorldHandleRef } | undefined;
  const world = view?.world ?? state?.recoveryWorld;
  const target = view?.targetBranch ?? world?.target;
  return [...new Set([
    ...(Array.isArray(state?.mergeDomains) ? state.mergeDomains : []),
    state?.mergeDomain,
    ...Object.values(view?.landing?.participants ?? {}).map((participant) => participant?.domain),
    ...(target && world ? mergeQueueDomains(world, target, task.projectId) : []),
  ].filter((domain): domain is string => typeof domain === 'string' && domain.length > 0))];
}


/** A failed execution is terminal, but a recoverable workflow can start a
 * replacement run from its persisted world/conversation checkpoint. These mirror
 * escalation's controls; signalTask gives them terminal-aware semantics. */
const RETRY_ACTION = (): TaskView['actions'][number] =>
  ({ name: 'retry', kind: 'signal', label: 'Retry', enabled: true });

/** Past the point of no return a failed task keeps Retry and follow-ups, but
 * not Cancel: part of its proposal already landed. */
const FAILED_RECOVERY_ACTIONS = (pointOfNoReturnPassed?: boolean): TaskView['actions'] => [
  RETRY_ACTION(),
  {
    name: 'followUp',
    kind: 'signal',
    label: 'Send follow-up',
    enabled: true,
    args: [{ name: 'text', type: 'text', label: 'Message', required: true }],
  },
  ...(pointOfNoReturnPassed ? [] : [{ name: 'cancel', kind: 'signal' as const, label: 'Cancel', enabled: true, danger: true }]),
];

/** A message to a confirmed task's agent, which continues in a new task. */
const CONTINUE_ACTION = (): TaskView['actions'][number] => ({
  name: 'followUp',
  kind: 'signal',
  label: 'Continue',
  enabled: true,
  args: [{ name: 'text', type: 'text', label: 'Message', required: true }],
  roles: ['do'],
});

const FOLLOW_UP_ACTION = (role?: AgentRole): TaskView['actions'][number] => ({
  name: 'followUp',
  kind: 'signal',
  label: 'Send follow-up',
  enabled: true,
  args: [{ name: 'text', type: 'text', label: 'Message', required: true }],
  ...(role ? { roles: [role] } : {}),
});

type CollaborationTargetIssue = {
  admission: string;
  result: string;
};

/**
 * Whether a target can still satisfy a background agent action. Keep this
 * classification shared by admission, live event routing, and startup repair:
 * otherwise one path can accept a request that another path will never settle.
 *
 * PR/Merge are admission-only failures. A request accepted while the target was
 * still in Do may legitimately observe PR before the platform emits the
 * succeeding push.branch event, so an in-flight request waits for that push or
 * a genuinely terminal/blocked state.
 */
function collaborationTargetIssue(
  view: Pick<TaskView, 'stage' | 'status' | 'pointOfNoReturnPassed'> | undefined,
  phase: 'admission' | 'pending',
): CollaborationTargetIssue | undefined {
  if (!view) return undefined;
  if (view.status === 'done' || view.stage === 'done') return {
    admission: 'target task is already done',
    result: 'target task completed without publishing its branch',
  };
  if (view.status === 'cancelled' || view.stage === 'cancelled') return {
    admission: 'target task is already cancelled',
    result: 'target task became cancelled',
  };
  if (view.status === 'failed' || view.stage === 'failed') return {
    admission: 'target task is already failed',
    result: 'target task became failed',
  };
  if (view.status === 'blocked' || view.stage === 'escalated') return {
    admission: 'target task is blocked and cannot run its Do agent; resume it before requesting collaboration',
    result: 'target task became blocked before publishing its branch',
  };
  if (phase === 'admission'
    && (view.pointOfNoReturnPassed || view.stage === 'pr' || view.stage === 'merge')) return {
      admission: 'target task has passed its agent-work stage and can no longer publish on request',
      result: 'target task passed its agent-work stage without publishing its branch',
    };
  return undefined;
}

function collaborationTargetIssueFromViewEvent(
  payload: unknown,
  current?: TaskView,
): CollaborationTargetIssue | undefined {
  const event = (payload ?? {}) as { stage?: unknown; status?: unknown };
  if (!current && (typeof event.stage !== 'string' || typeof event.status !== 'string')) return undefined;
  return collaborationTargetIssue({
    stage: typeof event.stage === 'string' ? event.stage as Stage : current!.stage,
    status: typeof event.status === 'string' ? event.status as TaskView['status'] : current!.status,
    pointOfNoReturnPassed: current?.pointOfNoReturnPassed,
  }, 'pending');
}

export interface KarmaxApiDeps {
  store: Store;
  client: Client;
  taskQueue: string;
  tokens: TokenAuthority;
  contentDir?: string;
  /**
   * Optional workflow-package manager (§21d). When present, tasks can run
   * installed (git-loaded) workflows and `installWorkflow`/`listWorkflows` work;
   * when absent the API serves only the built-in workflows (unchanged behavior).
   */
  workflows?: WorkflowManager;
  authorization?: AuthorizationService;
  /** Provider selected by the host/harness; avoids re-detecting ambient creds. */
  defaultAgentProvider?: Provider;
  /** Enforce hosted control-plane invariants without consulting mutable ambient env. */
  hosted?: boolean;
  /** Gate host-filesystem affordances without consulting mutable ambient env. */
  hostLocal?: boolean;
  /** Organization-scoped cloud provider credentials. Kept optional for the
   * small unit-test API harnesses; production always supplies it. */
  providerConnections?: import('../world/connections.js').WorldProviderConnectionService;
  /** World access for permission-checked collaboration tools. */
  worlds?: WorldRegistry;
  worldAccess?: WorldAccessService;
  /** The project Files reader: the wiki reads a parked task's checkout from its last save through it. */
  projectFiles?: import('../world/project-files.js').ProjectFiles;
  /** Durable execution-capacity leases. Production always supplies this; small
   * unit harnesses may omit it and still get direct store-level release. */
  runners?: RunnerPoolService;
  /** The world lifecycle sweep, which frees a task's computer on request. */
  worldLifecycle?: Pick<import('../world/runners.js').WorldLifecycleManager, 'release'>;
  /** Each project's ready image (wiki features/ready-images). */
  readyImages?: Pick<import('../world/ready-images.js').ReadyImages, 'status' | 'requestRebuild'>;
  resources?: ProjectResourceService;
  /** Where checked conversation sources are kept (conversation imports). */
  objects?: import('../store/objects.js').ObjectStore;
  broker?: CredentialBroker;
  /** The organizations' model logins: whether one can run a task's default agent. */
  configHomes?: import('../autonomy/config-homes.js').ConfigHomeManager;
  githubApp?: import('../integrations/github-app.js').GitHubAppService;
  /** Wake live gateway subscribers when platform-side actions append events. The
   * durable event table remains the source of truth when this is absent. */
  bus?: KarmaxBus;
  /** Re-arm eligible automatic credential quarantines before replaying a credential
   * escalation. Production supplies this; lightweight API tests may omit it. */
  /** Re-arm the task's automatically quarantined credentials (and, on request,
   * exhausted ones) so a parked turn can try them again. */
  refreshCredentialHealth?: (task: TaskRecord, provider?: string, options?: { includeExhausted?: boolean }) => Promise<void>;
}

/**
 * The single service layer agents and humans act through. Both the gateway
 * (HTTP, for users) and the platform MCP server (for agents) translate into
 * these calls; every call is capability-checked against a scoped token (§8.3),
 * so authz lives in exactly one place.
 */
/** Why `parent` can take no more sub-tasks (it has ended), if it cannot. */
function subTaskParentEnded(parent: TaskRecord): string | undefined {
  const view = parent.lastView;
  if (view && (['done', 'cancelled', 'failed'].includes(view.status) || ['done', 'cancelled'].includes(view.stage)))
    return `its parent task has ${view.status === 'failed' ? 'failed' : 'ended'}`;
  return undefined;
}

/** Validate a task's permanent co-ordinator setting (`params.coordinator`,
 * wiki features/coordinator), normalized in place. Only a top-level Software
 * dev task that runs once can be one: it never finishes. Its work always lands
 * branch by branch, so that is what its params say. */
function assertCoordinatorSetting(params: Record<string, unknown>, workflow: string, parentTaskId?: string): void {
  const setting = normalizeCoordinatorSetting(params.coordinator);
  if (!setting) { delete params.coordinator; return; }
  params.coordinator = setting;
  if (workflow !== 'software-dev') throw new ValidationError('Only a Software dev task can be a permanent co-ordinator');
  if (parentTaskId) throw new ValidationError("A sub-task can't be a permanent co-ordinator");
  if (params.repeatable === true) throw new ValidationError("A repeatable task can't be a permanent co-ordinator: it never finishes");
  params.multiPr = true;
}

/** A co-ordinator given no prompt starts with the role text for where it is:
 * an organization's (the CEO project) or a project's. A prompt it was given is
 * its creator's choice, kept as it is. */
function fillCoordinatorRole(params: Record<string, unknown>, project: Pick<Project, 'coordinator'>): void {
  if (coordinatorSetting(params) && !String(params.prompt ?? '').trim())
    params.prompt = coordinatorRolePrompt(project.coordinator ? 'organization' : 'project');
}

/** Which default role text a co-ordinator's prompt is, if it is one untouched
 * (`params._rolePrompt`, platform metadata, recomputed on every write: a caller
 * never sets it). `previous` is the marker the task had. */
function coordinatorRoleMarker(params: Record<string, unknown>, prompt: string, previous?: unknown): RolePromptMarker | undefined {
  if (!coordinatorSetting(params)) return undefined;
  return rolePromptMarkerFor(prompt, readRolePromptMarker({ [ROLE_PROMPT_PARAM]: previous }));
}

/** A permanent co-ordinator's run: it knows it is one, and its own work always
 * lands branch by branch, never as the proposal that finishes a task. */
function withCoordinator(input: TaskInput, params: Record<string, unknown>): void {
  const setting = coordinatorSetting(params);
  if (!setting || input.parentTaskId || input.shippedFrom) return;
  input.coordinator = setting;
  input.project = { ...input.project, multiPr: true };
}

/** How recently a task must have stopped on a lapsed delegation for boot to
 * retry it once the delegation is restored (`repairLapsedDelegations`). */
export const LAPSE_RETRY_WINDOW_MS = 7 * 24 * 3600_000;

/** One row of what "Sign out everywhere" stops (`KarmaxApi.personAutomations`):
 * a series, a task waiting for its trigger, or a task under way; `inside`
 * counts the runs or sub-tasks folded into it. */
export interface StoppingTask { id: string; num?: number; title: string; projectId: string; kind: 'series' | 'trigger' | 'task'; inside?: number }
export interface PersonAutomations { stopping: StoppingTask[]; total: number }

/** Which view of a wiki a request reads or writes (openWikiSelector): a
 * task's version (`taskId`, or `task` as `?task=` takes it — its number or an
 * attempt's id — with `attempt` to pick another attempt), a branch, or `from`
 * a task's link. */
/** Which version of a wiki a call reads or writes. `mainline` is set only by
 * tavya itself (never from a request): the canonical wiki even for a task with
 * a checkout of its own — where a task's Notes live (wiki features/long-running). */
type WikiSelector = { taskId?: string; task?: string; attempt?: number; branch?: string; from?: string; mainline?: boolean };

/** How long what the wiki's remote said of a branch is trusted before it is asked again. */
const WIKI_REMOTE_BRANCH_MS = 30_000;

/** What GET /api/tasks/:id/params answers (KarmaxApi.taskParams). */
export interface TaskParamsView {
  taskId: string;
  num?: number;
  title: string;
  workflow: string;
  projectId: string;
  /** draft: not run yet; armed: waiting for its trigger; series: a repeatable
   *  template whose runs are tasks of their own; started: it has run. */
  state: 'draft' | 'armed' | 'series' | 'started';
  /** Its form as stored (prompt, triggers, …), without lifecycle flags or platform metadata. */
  params: Record<string, unknown>;
  /** What an edit may change: everything until it starts, then the workflow's in-flight-editable fields. */
  editable: 'all' | string[];
  /** In plain words, what an edit does to it. */
  edit: string;
  /** Each field's value in its run (or, not started, what it would get now)
   *  and where it comes from (src/platform/effective-params.ts). */
  effective?: EffectiveTaskParams;
}

/** What a fork at a message says about where it starts: the reply it follows,
 * the messages it leaves out to start at a turn's end, and its files. */
export interface ForkNote { after?: string; skipped?: string[]; files?: ForkWorldSource['files'] }

export class KarmaxApi {
  private remoteWikiReadCache?: RemoteWikiSnapshots;
  /** What the wiki's remote last said of a branch, per project and branch (wikiRemoteHas). */
  private readonly wikiRemoteBranches = new Map<string, { at: number; has: Promise<boolean> }>();
  private get remoteWikiReads(): RemoteWikiSnapshots {
    return this.remoteWikiReadCache ??= new RemoteWikiSnapshots(
      path.join(this.deps.contentDir ?? paths().content, '.wiki-snapshots'));
  }
  /** The run a task's signals reach now: its pin, else (legacy tasks, or one
   * mid continue-as-new) the workflow id's current run. */
  private async currentRunId(taskId: string): Promise<string | undefined> {
    const pinned = (await this.deps.store.taskMetadata(taskId))?.params?._workflowRunId;
    if (typeof pinned === 'string' && pinned) return pinned;
    return withTimeout((async () => (await this.deps.client.workflow.getHandle(taskId).describe())?.runId as string | undefined)(),
      QUERY_TIMEOUT_MS).catch(() => undefined);
  }

  /** A workflow id can have several unrelated runs after a lifecycle recovery.
   * Temporal's id-only handle may resolve an earlier closed run; replacements
   * persist their exact run id so every later query/signal targets the live run. */
  private async workflowHandle(taskId: string, metadata?: TaskRecord | null): Promise<any> {
    const runId = (metadata === undefined ? (await this.deps.store.taskMetadata(taskId)) : metadata)?.params?._workflowRunId;
    return this.endedAware(taskId, this.deps.client.workflow.getHandle(taskId,
      typeof runId === 'string' && runId ? runId : undefined));
  }

  /** A task's workflow handle whose signals and updates, once its run has
   * closed, fail in plain words (`EndedRunError`) instead of Temporal's
   * "workflow execution already completed", which the console used to show
   * as it was (nonvf#3, 2026-12-07). */
  private endedAware(taskId: string, handle: any): any {
    const wrapped = Object.create(handle);
    wrapped.signal = async (signal: string, ...args: unknown[]) => {
      try { return await handle.signal(signal, ...args); }
      catch (error) { throw await this.endedRunError(taskId, error, endedTaskAsk(signal)); }
    };
    wrapped.executeUpdate = async (...args: unknown[]) => {
      try { return await handle.executeUpdate(...args); }
      catch (error) { throw await this.endedRunError(taskId, error, 'change'); }
    };
    return wrapped;
  }

  /** `error` said plainly, when it is a run not found: what the task answers
   * if it has ended, else (it should be running) a reported failure. */
  private async endedRunError(taskId: string, error: unknown, ask: EndedTaskAsk): Promise<unknown> {
    if (!(error instanceof WorkflowNotFoundError) || error instanceof EndedRunError) return error;
    const task = (await this.deps.store.getTask(taskId));
    const answer = endedTaskAnswer(task?.lastView, ask, ask === 'message' && !!task && continuesInNewTask(task, task.lastView));
    return new EndedRunError(answer ?? 'tavya could not reach this task just now. Try again in a minute.', answer ? 409 : 500, error);
  }

  /** Settle a task the workflow can no longer settle. A parent that continued
   * as new learns of it only from this signal, not from its child's handle. */
  private async saveSettledView(taskId: string, view: TaskView): Promise<void> {
    (await this.deps.store.saveView(taskId, view));
    await notifyChildSettlement(this.deps.store, this.deps.client, view)
      .catch((error) => console.warn(`[karmax] could not tell the parent that ${taskId} settled:`, error));
  }

  private armer?: TriggerArmer;
  private chatReplies?: ChatReplies;
  private collaborationNotificationRetries = new Map<string, number>();
  /** The permission engine (src/platform/authz): every access decision here goes through it. */
  /** The engine with this API's request rules registered (the gateway shares it). */
  get engine() { return this.authz; }

  private get authz() {
    const engine = engineFor(this.deps);
    if (!engine.requestRule('permission')) this.registerRequestRules(engine);
    return engine;
  }

  /**
   * Who may decide a permission or an authorization request is judged with
   * the task-grant machinery here (what deciding takes in each project, the
   * GitHub account it keeps, the grant it would make); the engine dispatches
   * and explains it like every other request kind, so the resolve routes and
   * the buttons (`mayApprove`, `mayDeny`, `waitingOn`) ask the same rule.
   */
  private registerRequestRules(engine: ReturnType<typeof engineFor>): void {
    const judged = async (decide: () => Promise<void>): Promise<Decision> => {
      try { await decide(); return { allow: true, reasons: [{ rule: 'request.decide', ok: true, text: 'may decide it' }] }; }
      catch (error) {
        if (!(error instanceof CapabilityError)) throw error;
        return { allow: false, reasons: [{ rule: 'request.decide', ok: false, text: error.message }], summary: error.message };
      }
    };
    engine.registerRequest<{ request: PermissionRequest; task?: TaskRecord; organizationId: string; verb: 'approve' | 'deny' | 'dismiss' }>('permission',
      async (_engine, principal, action) => judged(() => this.assertMayDecidePermission(principal.bearer ?? '', principal.token, action.request,
        action.task, action.organizationId, action.verb)));
    engine.registerRequest<{ request: AuthorizationRequest; organizationId: string; verb: 'approve' | 'deny' | 'dismiss' }>('authorization',
      async (_engine, principal, action) => judged(() => this.assertMayDecideAuthorization(principal.bearer ?? '', principal.token, action.request,
        action.organizationId, action.verb)));
  }

  /** `decide-request` for a permission or authorization request, thrown as its refusal. */
  private async mayDecide(token: string, caller: ScopedToken, action: Record<string, unknown>): Promise<boolean> {
    const decision = await this.authz.authorize(await this.authz.principalOf(caller, token), { kind: 'decide-request', ...action } as never);
    return decision.allow;
  }

  private async requireDecide(token: string, caller: ScopedToken, action: Record<string, unknown>): Promise<void> {
    const reader = await this.authz.principalOf(caller, token);
    const decision = await this.authz.authorize(reader, { kind: 'decide-request', ...action } as never);
    if (!decision.allow) throw new CapabilityError(await this.authz.refusal(reader, decision));
  }

  constructor(private deps: KarmaxApiDeps) {
    deps.bus?.onAny((event) => {
      void this.routeCollaborationEvent(event).catch(() => {
        // Settlement is durable and startup reconciliation retries notification.
      });
      // A stage change may let a task take the messages kept for it.
      if (event.type === 'view.updated') void this.flushPendingMessages(event.taskId);
    });
    queueMicrotask(() => {
      void this.flushAllPendingMessages().catch(() => {
        // Temporal may still be coming up; the task's next view change retries.
      });
    });
    queueMicrotask(() => {
      void this.reconcileCollaborationRequests().catch(() => {
        // Temporal may still be coming up. The next relevant event retries this,
        // and unnotified settlements remain durable in SQLite.
      });
    });
  }

  /** Attach the trigger dispatcher after construction (resolves the ctor cycle). */
  setTriggerArmer(armer: TriggerArmer) {
    this.armer = armer;
  }

  /** Attach what answers in chat, so a bot can tell someone it does not take their requests. */
  setChatReplies(replies: ChatReplies) {
    this.chatReplies = replies;
  }

  private async collaborationTask(token: string, tool: 'publish_task_branch' | 'import_task_branch' | 'refresh_upstream') {
    const caller = await this.requireCallingTask(token, tool);
    if (!caller.taskId || caller.taskId === '*') throw new CapabilityError(`${tool} requires a task-agent token`);
    const task = (await this.deps.store.getTask(caller.taskId));
    if (!task) throw new Error('calling task not found');
    const project = (await this.deps.store.getProject(task.projectId));
    if (!project?.organizationId) throw new Error('calling task project is unavailable');
    const handle = ((await this.deps.store.currentWorld(task.id)) ?? task.lastView?.world) as WorldHandle | undefined;
    if (!handle) throw new Error('calling task has no recoverable world');
    return { task, project, handle };
  }

  private async gitBrokerAuth(projectId: string): Promise<GitBrokerAuth> {
    const linked = (await this.deps.store.listProjectRepositories(projectId));
    const wiki = (await this.deps.store.projectWiki(projectId))?.repository;
    return async (repo) => {
      const source = worldRepoSource(repo);
      const repository = linked.find((candidate) => sameRepository(candidate.repository.sshUrl, source))?.repository
        ?? (wiki && sameRepository(wiki.sshUrl, source) ? wiki : undefined);
      if (!repository) throw new Error(`repository is not enrolled in this project: ${repo.repo}`);
      return repositoryBrokerCredentials(repository, this.deps.githubApp);
    };
  }

  /** Reconcile a live world against the project's current repository
   * attachments. Project metadata is deliberately live while a workflow input
   * is a replay-safe snapshot, so collaboration operations must close that gap
   * before they can truthfully claim every checkout was published/imported. */
  private async enrollProjectRepositories(task: TaskRecord, world: import('../world/types.js').World): Promise<string[]> {
    const linked = (await this.deps.store.listProjectRepositories(task.projectId));
    const added = await enrollWorldRepositories(world, linked, (await this.gitBrokerAuth(task.projectId)), async (enrolled) => {
      const current = ((await this.deps.store.currentWorld(task.id)) ?? world.handle) as WorldHandle;
      const durable = (await this.deps.store.updateWorldCheckouts(current, world.handle.repos!));
      world.handle = durable as WorldHandle;
      const event = { taskId: task.id, type: 'world.repository-enrolled', ts: Date.now(), payload: {
        repo: enrolled.name, source: worldRepoSource(enrolled), branch: enrolled.branch,
      } };
      const seq = (await this.deps.store.appendEvent(event));
      this.deps.bus?.emit({ ...event, seq });
    });
    return added.map((repo) => repo.name);
  }

  /** Attach a repository and, for a live task-agent caller, atomically enroll
   * it into that task's already-provisioned world. A failed enrollment restores
   * the previous project metadata instead of leaving a checkout the task can
   * see but neither use nor publish. */
  async attachProjectRepository(token: string, input: {
    projectId: string; repositoryId: string; baseBranch?: string; targetBranch?: string; order?: number;
  }) {
    const project = (await this.deps.store.getProject(input.projectId));
    if (!project) throw new NotFoundError('project not found');
    const caller = (await this.require(token, 'repository:write', {
      projectId: input.projectId, organizationId: project.organizationId,
    }));
    const previous = (await this.deps.store.listProjectRepositories(input.projectId))
      .find((candidate) => candidate.repositoryId === input.repositoryId);
    const attached = (await this.deps.store.attachProjectRepository(input));
    const task = caller.actor.kind === 'task-agent' ? (await this.deps.store.getTask(caller.actor.taskId)) : undefined;
    const handle = task?.projectId === input.projectId
      ? (await this.deps.store.currentWorld(task.id)) as WorldHandle | undefined
      : undefined;
    if (!task || !handle) return attached;
    try {
      const access = await this.openCollaborationWorld(task.id, handle);
      try {
        const enrolled = await this.enrollProjectRepositories(task, access.world);
        return { ...attached, ...(enrolled.length ? { enrollment: { taskId: task.id, checkouts: enrolled } } : {}) };
      } finally { await access.release(); }
    } catch (error) {
      if (previous) (await this.deps.store.attachProjectRepository({
        projectId: previous.projectId,
        repositoryId: previous.repositoryId,
        baseBranch: previous.baseBranch,
        targetBranch: previous.targetBranch,
        order: previous.order,
      }));
      else (await this.deps.store.detachProjectRepository(input.projectId, input.repositoryId));
      throw new Error(`repository attachment was rolled back because the running task checkout could not be enrolled: ${unwrapCause(error)}. Retry the task after fixing the repository or world configuration.`);
    }
  }

  private async openCollaborationWorld(taskId: string, handle: WorldHandle, options: { wake?: boolean } = {}) {
    if (this.deps.worldAccess) return this.deps.worldAccess.open(taskId, handle, options);
    if (!this.deps.worlds) throw new Error('world access is unavailable');
    return { world: await this.deps.worlds.open(handle, options.wake === false ? { wake: false } : undefined), handle, release: async () => {} };
  }

  private async collaborationCaller(token: string) {
    const caller = await this.requireCallingTask(token, 'request_agent_action');
    if (!caller.taskId || caller.taskId === '*')
      throw new CapabilityError('request_agent_action requires a task-agent token');
    const task = (await this.deps.store.getTask(caller.taskId));
    if (!task) throw new Error('calling task not found');
    return task;
  }

  /**
   * Register work with another task without synchronously waiting for it. The
   * requester workflow records the durable request before the target is nudged;
   * at its turn boundary it can therefore park without racing a fast publish.
   */
  async requestAgentAction(token: string, input: {
    taskId: string;
    role?: string;
    action: 'publish_branch';
    message?: string;
  }): Promise<CollaborationRequest> {
    const requester = (await this.collaborationCaller(token));
    await this.require(token, 'request_agent_action', { taskId: input.taskId });
    const target = (await this.deps.store.getTask(input.taskId));
    if (!target || target.projectId !== requester.projectId)
      throw new Error('target task must belong to the same project');
    if (target.id === requester.id) throw new Error('a task cannot request collaboration from itself');
    if (input.action !== 'publish_branch') throw new Error(`unsupported agent action: ${input.action}`);
    const unavailable = collaborationTargetIssue(target.lastView, 'admission');
    if (unavailable) throw new Error(unavailable.admission);

    const request = (await this.deps.store.createCollaborationRequest({
      requesterTaskId: requester.id,
      targetTaskId: target.id,
      targetRole: input.role ?? 'do',
      action: input.action,
    }));

    // New software-dev workers understand this signal and hold the requester in
    // Do at its turn boundary. Other workflow types still receive the eventual
    // follow-up notification, so an unknown signal is a safe compatibility case.
    try {
      await this.deps.client.workflow.getHandle(requester.id)
        .signal(SIG.collaborationRequested, request.id);
    } catch (error) {
      (await this.deps.store.deleteCollaborationRequest(request.id));
      throw new Error(`could not register collaboration with the requesting workflow: ${unwrapCause(error)}`);
    }

    const instruction = [
      `[Collaboration request ${request.id}]`,
      input.message?.trim() || `Task ${requester.num ? `#${requester.num}` : requester.id} needs your current branch.`,
      'Continue your work as needed, then commit all intended changes and call publish_task_branch.',
      `${BRAND} will notify the requester automatically when publication succeeds or this task terminates; do not message it back just to report status.`,
    ].join('\n\n');
    try {
      await this.deliverWorkflowMessage(target.id, instruction, input.role ?? 'do');
    } catch (error) {
      const failed = (await this.deps.store.settleCollaborationRequest(request.id, 'failed', {
        requestId: request.id,
        reason: `could not deliver the request: ${unwrapCause(error)}`,
      }));
      if (failed) await this.notifyCollaborationRequest(failed);
      return (await this.deps.store.getCollaborationRequest(request.id)) ?? request;
    }
    // The target can cross into a blocked/terminal state between the admission
    // check and signal delivery. Re-read the durable view after delivery so that
    // race cannot strand the requester waiting for an event that already fired.
    const raced = collaborationTargetIssue(
      (await this.deps.store.getTask(target.id))?.lastView,
      'pending',
    );
    if (raced) {
      const failed = (await this.deps.store.settleCollaborationRequest(request.id, 'failed', {
        requestId: request.id,
        reason: raced.result,
      }));
      if (failed) await this.notifyCollaborationRequest(failed);
    }
    return (await this.deps.store.getCollaborationRequest(request.id)) ?? request;
  }

  /** Withdraw one background collaboration owned by the calling task. A
   * requester must be able to abandon work that can no longer complete (for
   * example, when the target is escalated), otherwise its Do-stage join is a
   * permanent circular dependency. */
  async cancelAgentAction(token: string, requestId: string): Promise<CollaborationRequest> {
    const requester = (await this.collaborationCaller(token));
    const request = (await this.deps.store.getCollaborationRequest(requestId));
    if (!request || request.requesterTaskId !== requester.id)
      throw new Error('collaboration request not found for the calling task');
    if (request.status !== 'pending') return request;

    const settled = (await this.deps.store.settleCollaborationRequest(request.id, 'failed', {
      reason: 'request withdrawn by the requesting task',
    }));
    if (!settled) return (await this.deps.store.getCollaborationRequest(request.id)) ?? request;
    await this.notifyCollaborationRequest(settled);
    return (await this.deps.store.getCollaborationRequest(request.id)) ?? settled;
  }

  /** A sub-task asking people tells its parent so, in the parent's conversation.
   * Addressed to those people, it does not call the parent's agent, which reads
   * it on its next turn. Before shared conversations any message called it, so
   * such a parent is not told. */
  private async noteInParent(task: TaskRecord, audience: string[], detail: string): Promise<void> {
    const parent = (await this.deps.store.getTask(task.parentTaskId!));
    if (!parent || !this.sharedConversation(parent)) return;
    const message: Message = { id: `u${randomUUID()}`, role: 'user', author: `task:${task.id}`,
      authorLabel: `Task #${task.num ?? task.id}`, to: audience, text: detail, ts: Date.now() };
    try {
      await (await this.workflowHandle(parent.id)).signal(SIG.followUp, message);
      (await this.publishConversationMessage(parent.id, MAIN_AGENT, message));
    } catch { /* the parent is gone: nobody is left to tell */ }
  }

  private async deliverWorkflowMessage(taskId: string, text: string, role = 'do'): Promise<Message> {
    const now = Date.now();
    // `n` (a notice): tavya's own words, never a person's `u` follow-up — the
    // console tells them apart by it (web/app.js messageOrigin). One that wakes
    // an agent whose work waits in Review brings that work back to it.
    const review = (await this.deps.store.getTask(taskId))?.lastView?.stage === 'review';
    const message: Message = { id: `n${randomUUID()}`, role: 'user', text, ts: now, ...(review ? { returnsWork: true } : {}) };
    await (await this.workflowHandle(taskId)).signal(SIG.followUp, message, role);
    (await this.publishConversationMessage(taskId, role, message));
    return message;
  }

  /**
   * Resume a task after a credential decision without requiring the approver to
   * send a mechanical follow-up. The decision is already authorization-checked
   * by the gateway; this method only delivers the durable workflow message that
   * makes the blocked agent retry (or continue after a denial).
   */
  async resumeAfterCredentialDecision(taskId: string, text: string, role = 'do'): Promise<
    { resumed: true; messageId: string } | { resumed: false; reason: string }
  > {
    const task = (await this.deps.store.getTask(taskId));
    if (!task) return { resumed: false, reason: 'task no longer exists' };
    if (['done', 'cancelled', 'failed'].includes(task.lastView?.status ?? ''))
      return { resumed: false, reason: `task is already ${task.lastView!.status}` };
    try {
      const message = await this.deliverWorkflowMessage(taskId, text, role);
      return { resumed: true, messageId: message.id };
    } catch (error) {
      return { resumed: false, reason: `could not resume the task: ${unwrapCause(error)}` };
    }
  }

  /** One of a task's app-connection requests was ignored: a task waiting on its
   * requests checks them again, and goes on to its own ask if none still holds
   * it. Best effort — a task that is not waiting has nothing to wake. */
  async connectionsChanged(taskId: string): Promise<void> {
    try { await (await this.workflowHandle(taskId)).signal(SIG.connectionsChanged); }
    catch (error) { if (!(error instanceof WorkflowNotFoundError) && !(error instanceof NotFoundError)) throw error; }
  }

  async publishTaskBranch(token: string): Promise<{ branch: string; pushed: string[] }> {
    const { task, handle } = (await this.collaborationTask(token, 'publish_task_branch'));
    const access = await this.openCollaborationWorld(task.id, handle);
    try {
      await this.enrollProjectRepositories(task, access.world);
      for (const repo of worldRepos(access.world.handle)) {
        const dirty = await access.world.exec('git', ['status', '--porcelain'], { cwd: repo.root });
        if (dirty.code !== 0) throw new Error(`could not inspect ${repo.name}: ${dirty.stderr || dirty.stdout}`);
        if (dirty.stdout.trim()) throw new Error(`repo "${repo.name}" has uncommitted changes; commit them before publishing`);
      }
      const ancestry = await ensureTaskBranchAncestry(access.world,
        task.lastView?.targetBranch ?? access.world.handle.target ?? access.world.handle.base);
      if (Object.keys(ancestry.errors).length)
        throw new Error(`could not publish ${Object.entries(ancestry.errors).map(([repo, detail]) => `${repo}: ${detail}`).join('; ')}`);
      for (const repair of ancestry.repaired) {
        (await this.deps.store.appendEvent({ taskId: task.id, type: 'branch.ancestry-repaired', ts: Date.now(), payload: repair }));
      }
      const result = await brokerPublishBranch(access.world, (await this.gitBrokerAuth(task.projectId)),
        (await expectedTaskRemoteHeads(this.deps.store, task.id, checkoutBranches(worldRepos(access.world.handle)))), recordTaskPublication(this.deps.store, task.id));
      if (!result.pushed.length || result.skipped.length)
        throw new Error(`could not publish ${result.skipped.length ? describePublishFailures(result) : 'task branch'}`);
      const event = { taskId: task.id, type: 'push.branch', ts: Date.now(), payload: {
        branch: access.handle.branch, repos: result.pushed, reason: 'agent-collaboration' } };
      const seq = (await this.deps.store.appendEvent(event));
      this.deps.bus?.emit({ ...event, seq });
      await this.routeCollaborationEvent({ ...event, seq });
      return { branch: access.handle.branch, pushed: result.pushed };
    } finally { await access.release(); }
  }

  async proposeProjectResource(token: string, input: {
    source: { kind: 'path'; path: string } | { kind: 'vault-item'; itemId: string; field?: string };
    name: string;
    driver?: 'volume@1' | 'object-tree@1' | 'secret@1' | 'service@1' | 'database@1';
    target: ResourceTarget;
    access?: ResourceAccess;
    publish?: 'discard' | 'review';
  }) {
    const caller = await this.requireCallingTask(token, 'propose_project_resource');
    if (!caller.taskId || caller.taskId === '*') throw new CapabilityError('propose_project_resource requires a task-agent token');
    if (!this.deps.resources) throw new Error('project resources are unavailable');
    const task = (await this.deps.store.getTask(caller.taskId));
    if (!task) throw new NotFoundError('calling task not found');
    const resourceReviewMinor = task.workflow === 'software-dev' || task.workflow === 'goal' ? 19
      : task.workflow === 'just-do' ? 5 : undefined;
    const [taskMajor, taskMinor] = task.workflowVersion.split('.').map(Number);
    const supportsResourceReview = resourceReviewMinor !== undefined && Number.isFinite(taskMajor)
      && Number.isFinite(taskMinor) && (taskMajor! > 1 || (taskMajor === 1 && taskMinor! >= resourceReviewMinor));
    if (!supportsResourceReview)
      throw new ValidationError('this task workflow version does not support review-gated project resource adoption');
    const project = (await this.deps.store.getProject(task.projectId));
    if (!project?.organizationId) throw new NotFoundError('calling task project is unavailable');
    (await this.require(token, 'propose_project_resource', { taskId: task.id, projectId: task.projectId,
      organizationId: project.organizationId }));
    const current = (await this.deps.store.currentWorld(task.id)) as WorldHandle | undefined;
    if (caller.worldGeneration == null || current?.generation == null || caller.worldGeneration !== current.generation)
      throw new CapabilityError('project resource proposals require a token for the task’s current world generation');
    if (input.source.kind === 'path') {
      if (input.driver && !['volume@1', 'object-tree@1'].includes(input.driver))
        throw new ValidationError('filesystem candidates require volume@1 or object-tree@1');
      return this.deps.resources.proposePath(task.id, { path: input.source.path, name: input.name,
        target: input.target, access: input.access, publish: input.publish,
        driver: input.driver as 'volume@1' | 'object-tree@1' | undefined });
    }
    if (!this.deps.broker) throw new Error('credential broker is unavailable');
    const vault = new VaultItems(this.deps.store, this.deps.broker, undefined, project.organizationId);
    const item = (await vault.get(input.source.itemId));
    if (!item) throw new NotFoundError('vault item not found');
    // The narrow vault:store capability lets an agent preserve credentials it
    // created, not silently repurpose somebody else's credential as a project
    // default. Existing-item attachment requires explicit credential administration.
    if (item.provenance.taskId !== task.id)
      throw new CapabilityError('only a vault item created by this task can be proposed as a project resource');
    const field = input.source.field ?? item.fields[0];
    if (!field || !item.fields.includes(field as any)) throw new ValidationError('vault item field is not stored');
    const driver = input.driver ?? 'secret@1';
    if (!['secret@1', 'service@1', 'database@1'].includes(driver))
      throw new ValidationError('vault-item candidates require secret@1, service@1, or database@1');
    if ((driver === 'service@1' || driver === 'database@1') && input.access === 'write'
      && !allows(caller.caps, 'project:resource:shared-write'))
      throw new CapabilityError('a writable shared service or database requires project:resource:shared-write');
    return this.deps.resources.proposeCredential(task.id, { itemId: item.id, field,
      credentialHandle: itemHandle(item.id, field as any), name: input.name,
      driver: driver as 'secret@1' | 'service@1' | 'database@1', target: input.target,
      access: input.access, source: { vaultItemLabel: item.label, vaultItemType: item.type } });
  }

  async adoptProjectResource(token: string, taskId: string, candidateId: string) {
    const task = (await this.deps.store.getTask(taskId));
    if (!task) throw new NotFoundError('task not found');
    const project = (await this.deps.store.getProject(task.projectId));
    const caller = (await this.require(token, 'adopt_project_resource', { taskId, projectId: task.projectId,
      organizationId: project?.organizationId }));
    if (!this.deps.resources) throw new Error('project resources are unavailable');
    const result = (await this.deps.resources.adoptCandidate(taskId, candidateId, caller.principal));
    // The durable store transition is authoritative. The signal only wakes a
    // Review workflow that is currently parked on this decision; if the workflow
    // has already closed, the adopted resource must remain adopted.
    try { await (await this.workflowHandle(taskId)).signal(SIG.resourceResolved); }
    catch (error) { if (!(error instanceof WorkflowNotFoundError)) throw error; }
    return result;
  }

  async discardProjectResource(token: string, taskId: string, candidateId: string) {
    const task = (await this.deps.store.getTask(taskId));
    if (!task) throw new NotFoundError('task not found');
    const project = (await this.deps.store.getProject(task.projectId));
    const caller = (await this.require(token, 'discard_project_resource', { taskId, projectId: task.projectId,
      organizationId: project?.organizationId }));
    if (!this.deps.resources) throw new Error('project resources are unavailable');
    const result = await this.deps.resources.discardCandidate(taskId, candidateId, caller.principal);
    try { await (await this.workflowHandle(taskId)).signal(SIG.resourceResolved); }
    catch (error) { if (!(error instanceof WorkflowNotFoundError)) throw error; }
    return result;
  }

  // ── environment changes an agent proposes (wiki features/project-environment) ──

  /**
   * `propose_environment_change`: the calling task proposes an edit to its
   * project's Setup, Install and/or Boot commands. It is recorded at once and
   * answers with its id: the Install and Boot commands it adds are re-run in
   * the task's own world in the background (`checking`; Install in its
   * repository's checkout), each exit code and duration recorded, and only a
   * change whose checks passed is ever applied (environment-change-checks.ts).
   * Setup's check is the build applying it starts. An agent holding
   * project:settings:write proposes too: the recipe runs in every future task.
   * It rides with the task's Review (applied on Confirm unless excluded), or,
   * for a task that will not reach Review soon (`now`, a long-running task, a
   * workflow whose Review applies none, a task past Review), asks the task's
   * Authorizer, who applies or declines it.
   */
  async proposeEnvironmentChange(token: string, input: { setup?: unknown; install?: unknown; boot?: unknown; why?: unknown; now?: unknown }) {
    const caller = await this.requireCallingTask(token, 'propose_environment_change');
    if (!caller.taskId || caller.taskId === '*') throw new CapabilityError('propose_environment_change requires a task-agent token');
    const task = await this.deps.store.getTask(caller.taskId);
    if (!task) throw new NotFoundError('calling task not found');
    const project = await this.deps.store.getProject(task.projectId);
    if (!project) throw new NotFoundError('calling task project is unavailable');
    const organizationId = project.organizationId ?? 'org_personal';
    const edit = normalizeEdit(input);
    if (!edit.setup && !edit.install && !edit.boot) throw new ValidationError('name at least one of setup, install or boot');
    const why = typeof input.why === 'string' && input.why.trim() ? input.why.trim().slice(0, 2000) : undefined;
    const environments = new ProjectEnvironment(this.deps.store);
    const spec = await environments.spec(project.id);
    if (changesNothing(spec, edit)) throw new ValidationError('the recipe already has exactly these commands');
    // Setup is checked by the build applying it starts, never in this world (it is system-level, run before checkout).
    const checks: EnvironmentCheck[] = newCommands(spec, edit).filter((command) => command.field !== 'setup')
      .map((command) => ({ field: command.field, ...(command.repository ? { repository: command.repository } : {}), command: command.command }));
    if (edit.install || checks.length) {
      const handle = (await this.deps.store.currentWorld(task.id)) as WorldHandle | undefined;
      if (checks.length && !handle) throw new ValidationError('this task has no computer to check the new commands in');
      const repos = handle ? worldRepos(handle) : [];
      for (const name of Object.keys(edit.install ?? {}))
        if (handle && !repos.some((repo) => repo.name === name))
          throw new ValidationError(`install: no repository "${name}" here; its repositories: ${repos.map((repo) => repo.name).join(', ') || 'none'}`);
    }
    const via = this.environmentChangeVia(task, input.now === true);
    let audience: string[] | undefined;
    let authorizerRoute: unknown;
    if (via === 'approval') ({ audience, authorizerRoute } = await this.environmentChangeAudience(task, organizationId));
    const { change, superseded } = await recordEnvironmentChange(this.deps.store, { taskId: task.id, projectId: project.id, organizationId,
      change: edit, before: editedFields(spec, edit), checks, ...(why ? { why } : {}), via,
      ...(audience ? { audience } : {}), ...(authorizerRoute ? { authorizerRoute } : {}) });
    for (const prior of superseded) if (prior.via === 'approval')
      await this.emitTaskEvent({ taskId: task.id, type: 'environment.approval-resolved', ts: Date.now(), payload: { requestId: prior.id, action: 'superseded' } });
    await this.deps.store.appendAudit({ principalId: `task:${task.id}`, action: 'environment:change-propose', scopeKey: `project:${project.id}`,
      detail: { changeId: change.id, via, change: edit } });
    if (via === 'approval') {
      const ask = `Change ${changedFieldsWords(change)} in the project's environment`;
      await this.emitTaskEvent({ taskId: task.id, type: 'environment.approval-requested', ts: Date.now(),
        payload: { requestId: change.id, audience, ask } });
    } else await this.emitTaskEvent({ taskId: task.id, type: 'environment.change-proposed', ts: Date.now(), payload: { changeId: change.id } });
    this.environmentChanges().start(change);
    const decided = via === 'review'
      ? 'It rides with your Review: Confirm applies it, unless the reviewer excludes it.'
      : `${audience?.length === 1 && audience[0] === '@maintainers' ? 'The project\'s maintainers' : 'This task\'s Authorizer'} can apply it with one click.`;
    return { id: change.id, via, checkState: change.checkState,
      message: change.checkState === 'checking'
        ? `Recorded. tavya is re-running its ${checks.length === 1 ? 'new Install/Boot command' : `${checks.length} new Install/Boot commands`} in this computer`
          + ' in the background; it can be applied only once they pass, and you get a message if one fails. Keep working. ' + decided
        : `Recorded. ${decided}${edit.setup ? ' Its Setup is checked by the image build applying it starts; you hear if that fails.' : ''}` };
  }

  /** Follows proposed environment changes: their checks, applying a confirmed one, its build (environment-change-checks.ts). */
  private environmentChangeFollower?: EnvironmentChangeFollower;
  environmentChanges(): EnvironmentChangeFollower {
    return this.environmentChangeFollower ??= new EnvironmentChangeFollower({
      store: this.deps.store,
      openWorld: (taskId, handle) => this.openCollaborationWorld(taskId, handle),
      tell: (taskId, text) => this.sayToTask(taskId, text, 'Environment check', 'system:environment'),
      mention: async (taskId, people, text) => {
        const event = { taskId, type: 'task.mentioned', ts: Date.now(),
          payload: { recipients: people, by: 'tavya', text: text.slice(0, 500), urgency: DEFAULT_URGENCY.mentioned } };
        const seq = await this.deps.store.appendEvent(event);
        this.deps.bus?.emit({ ...event, seq });
      },
      changed: (change) => this.emitTaskEvent({ taskId: change.taskId, type: 'environment.change-updated', ts: Date.now(),
        payload: { changeId: change.id, status: change.status, checkState: change.checkState, ...(change.applied?.build ? { build: change.applied.build.state } : {}) } }),
      connections: this.deps.providerConnections as BuildConnections | undefined,
    });
  }

  /** Boot and the reconcile sweep: pick up every environment change still needing something (a check a restart cut short, a build). */
  async followEnvironmentChanges(): Promise<void> {
    await this.environmentChanges().follow();
  }

  /** Where a new environment change goes: with the task's Review, when that Review is still ahead and applies it on Confirm. */
  private environmentChangeVia(task: TaskRecord, now: boolean): 'review' | 'approval' {
    if (now || longRunningOn(task.params as Record<string, unknown> | undefined)) return 'approval';
    const view = task.lastView;
    if (view && (['done', 'cancelled'].includes(view.status) || ['merge', 'done'].includes(String(view.stage)))) return 'approval';
    const [major, minor] = task.workflowVersion.split('.').map(Number);
    const reviewMinor = task.workflow === 'software-dev' || task.workflow === 'goal' ? 19 : task.workflow === 'just-do' ? 5 : undefined;
    const reviewApplies = reviewMinor !== undefined && Number.isFinite(major) && Number.isFinite(minor)
      && (major! > 1 || (major === 1 && minor! >= reviewMinor));
    // A pull request shipped from another task (software-dev ≥ 1.30) settles no data of its own.
    if (!reviewApplies || (task.workflow !== 'just-do' && minor! >= 30 && (task.params as { shippedFrom?: unknown } | undefined)?.shippedFrom)) return 'approval';
    return 'review';
  }

  /** Who an environment change asks (wiki features/task-authorizer): the people its Authorizer names who may change
   *  the project's settings; when none of them may, the project's maintainers. Never automatic, never an agent. */
  private async environmentChangeAudience(task: TaskRecord, organizationId: string): Promise<{ audience: string[]; authorizerRoute?: AuthorizerRoute }> {
    const authorization = this.deps.authorization;
    const field = await this.taskAuthorizer(task).catch(() => undefined);
    if (!field || !authorization) return { audience: ['@maintainers'] };
    const nominees = await authorizerNominees(this.deps.store, task, field);
    const users = await __asyncCollections.filter([...nominees.users.keys()], async (userId) =>
      allows(await authorization.capabilities(`user:${userId}`, task.projectId, organizationId), 'project:settings:write'));
    // `person` undefined: "Approve all I hold" never applies an environment change.
    const routed = await this.routeByAuthorizer(field, { ...nominees, tasks: [], avatars: [] }, { users, tasks: [], avatars: [] }, undefined, organizationId);
    if (routed.route.fallback) return { audience: ['@maintainers'], authorizerRoute: routed.route };
    return { audience: routed.route.asked, authorizerRoute: routed.route };
  }

  private async emitTaskEvent(event: { taskId: string; type: string; ts: number; payload: Record<string, unknown> }) {
    const seq = await this.deps.store.appendEvent(event);
    this.deps.bus?.emit({ ...event, seq });
  }

  /** `GET /api/tasks/:id/environment-changes`: a task's environment changes, each with its diff. */
  async listEnvironmentChanges(token: string, taskId: string) {
    const task = await this.deps.store.taskMetadataAsync(taskId);
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    await this.require(token, 'get_task', { projectId: task.projectId, taskId });
    return (await taskEnvironmentChanges(this.deps.store, taskId)).map((change) => ({ ...change, diff: environmentDiffMarkdown(change) }));
  }

  /** `PUT /api/tasks/:id/environment-changes/:changeId/selection {excluded}`: leave a Review's change out of its Confirm, or back in. */
  async setEnvironmentChangeExcluded(token: string, taskId: string, changeId: string, excluded: unknown) {
    if (typeof excluded !== 'boolean') throw new ValidationError('excluded must be a boolean');
    const task = await this.deps.store.taskMetadataAsync(taskId);
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    await this.require(token, 'exclude_environment_change', { projectId: task.projectId, taskId });
    const change = await environmentChange(this.deps.store, taskId, changeId);
    if (!change) throw new NotFoundError(`no environment change ${changeId} on this task`);
    if (change.via !== 'review') throw new ValidationError('this change asks for approval: apply or decline it instead');
    if (change.status !== 'pending' || change.confirmed || task.lastView?.state?.applyingResources)
      throw new ConflictError('this change can only be included or excluded before its Review is confirmed');
    return (await updateEnvironmentChange(this.deps.store, taskId, changeId, (current) => ({ ...current, excluded }))) ?? change;
  }

  /**
   * `POST /api/tasks/:id/environment-changes/:changeId/apply` | `/decline {dismiss?}`:
   * a change that asked for approval. Whoever may change the project's
   * settings decides, except the proposing task itself. Ignore (`dismiss`)
   * stops it asking anyone; it stays answerable.
   */
  async decideEnvironmentChange(token: string, taskId: string, changeId: string, action: 'apply' | 'decline', options: { dismiss?: boolean } = {}) {
    const task = await this.deps.store.taskMetadataAsync(taskId);
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    const change = await environmentChange(this.deps.store, taskId, changeId);
    if (!change) throw new NotFoundError(`no environment change ${changeId} on this task`);
    const caller = await this.require(token, 'decide_environment_change', { projectId: task.projectId });
    if (caller.taskId === taskId) throw new CapabilityError('A task does not decide its own environment change: a person, or whoever its Authorizer names, does');
    if (change.via !== 'approval') throw new ValidationError('this change rides with its task\'s Review: Confirm applies it, Exclude leaves it out');
    if (change.status !== 'pending') return change;
    if (task.lastView?.status === 'cancelled') throw new ConflictError('its task was cancelled, so its environment change is not applied');
    const by = decidingPrincipal(caller);
    if (action === 'decline' && options.dismiss) {
      const next = (await updateEnvironmentChange(this.deps.store, taskId, change.id, (current) => ({ ...current, dismissed: true }))) ?? change;
      await this.emitTaskEvent({ taskId, type: 'environment.approval-dismissed', ts: Date.now(), payload: { requestId: change.id, by } });
      return next;
    }
    if (action === 'apply') {
      const blocked = notApplicable(change);
      if (blocked) throw new ConflictError(`Not applied: ${blocked}.`);
    }
    const next: EnvironmentChange = action === 'apply'
      ? await applyEnvironmentChange(this.deps.store, change, by,
        { connections: this.deps.providerConnections as BuildConnections | undefined, onBuildFinished: () => void this.environmentChanges().follow() })
      : (await updateEnvironmentChange(this.deps.store, taskId, change.id, (current) => current.status !== 'pending' ? undefined
        : { ...current, status: 'declined', resolution: { action: 'decline', by, at: Date.now() } })) ?? change;
    if (action === 'apply' && next.status !== 'applied') throw new ConflictError(`Not applied: ${notApplicable(next) ?? 'it changed meanwhile'}.`);
    await this.emitTaskEvent({ taskId, type: 'environment.approval-resolved', ts: Date.now(), payload: { requestId: change.id, action, by } });
    return next;
  }

  // ── another task's files (wiki features/task-files) ─────────────────────────

  private projectFilesReader?: () => import('../world/project-files.js').ProjectFiles;
  private taskFilesService?: TaskFiles;

  /** The gateway's Files reader, where none was given (one process, one reader). */
  setProjectFiles(files: () => import('../world/project-files.js').ProjectFiles) {
    this.projectFilesReader ??= files;
  }

  private taskFiles(): TaskFiles {
    const files = this.deps.projectFiles ?? this.projectFilesReader?.();
    if (!files) throw new Error('Reading task files is unavailable on this server.');
    return this.taskFilesService ??= new TaskFiles({ store: this.deps.store, files,
      scrub: async (taskId) => {
        const secrets = new TaskSecrets({ store: this.deps.store, broker: this.deps.broker }, await secretScope(this.deps.store, taskId));
        const scrubber = await secrets.refresh();
        return (text: string) => scrubber.scrub(text);
      } });
  }

  /**
   * The task `key` names — its id, or its number (`5`, `#5`) in `projectId`,
   * else in the caller's own project — and whether its project's data may be
   * read too. Allowed exactly when the caller may read its conversation
   * (task:conversation:read there). A task the caller cannot see at all
   * answers as one that does not exist (#1102): only someone who can see it
   * is told which right they lack.
   */
  private async readableTask(token: string, key: string, options: { attempt?: number; projectId?: string; reading?: string } = {}) {
    const named = String(key ?? '').trim();
    if (!named) throw new ValidationError('Name the task: its number or id.');
    const numbered = /^#?\d+$/.test(named);
    const asked = numbered ? `#${named.replace(/^#/, '')}` : named;
    let projectId = options.projectId;
    if (numbered && !projectId) {
      const caller = await this.deps.tokens.verify(token);
      projectId = caller?.taskId && caller.taskId !== '*' ? (await this.deps.store.getTask(caller.taskId))?.projectId : caller?.projectId;
      if (!projectId) throw new ValidationError(`Task ${asked}: say its project (projectId), or name it by its id.`);
    }
    const found = numbered ? await projectTaskByKey(this.deps.store, projectId!, named)
      : await this.deps.store.getTask(named);
    const missing = () => new NotFoundError(`There is no task ${asked}${numbered ? ' in this project' : ''}`);
    if (!found || (options.projectId && found.projectId !== options.projectId)) throw missing();
    const sees = async (tool: string) => this.requireAsPerson(token, tool, { projectId: found.projectId, taskId: found.id })
      .then(() => true, (error) => { if (error instanceof CapabilityError) return false; throw error; });
    if (!(await sees('get_task'))) throw missing();
    const task = options.attempt === undefined ? found : await projectTaskByKey(this.deps.store, found.projectId, found.id, options.attempt);
    if (!task) throw new NotFoundError(`Task ${asked} has no attempt ${options.attempt}`);
    if (!(await sees('read_task_file')))
      throw new CapabilityError(`Reading task ${asked}'s ${options.reading ?? 'files'} needs the right to read its conversation (task:conversation:read) in its project.`);
    return { task, data: await sees('project:settings:read') };
  }

  /** File errors as the API answers them (404, 403), in their own words. */
  private async fileAnswer<T>(read: () => Promise<T>): Promise<T> {
    try { return await read(); }
    catch (error) {
      if (error instanceof FileNotFoundError) throw new NotFoundError(error.message);
      if (error instanceof FileAccessError) throw new CapabilityError(error.message);
      throw error;
    }
  }

  async listTaskFiles(token: string, key: string, input: { path?: string; attempt?: number; projectId?: string } = {}) {
    const { task, data } = await this.readableTask(token, key, input);
    return this.fileAnswer(() => this.taskFiles().list(task, input.path ?? '', data));
  }

  async readTaskFile(token: string, key: string, input: { path: string; attempt?: number; projectId?: string; offset?: number; limit?: number }) {
    const { task, data } = await this.readableTask(token, key, input);
    return this.fileAnswer(() => this.taskFiles().read(task, input, data));
  }

  async searchTaskFiles(token: string, key: string, input: { query: string; path?: string; attempt?: number; projectId?: string }) {
    const { task, data } = await this.readableTask(token, key, input);
    return this.fileAnswer(() => this.taskFiles().search(task, input.query, input.path ?? '', data));
  }

  // ── A task's whole history: search_history / read_history (wiki features/history-search) ──

  private taskHistoryService?: TaskHistoryService;
  private taskHistory(): TaskHistoryService {
    // A scrubber per call, as for task files: no secret stays in memory between reads.
    return this.taskHistoryService ??= new TaskHistoryService({ store: this.deps.store, secrets: async (taskIds) => {
      const roots = [...new Set((await Promise.all(taskIds.map((id) => secretScope(this.deps.store, id)))).flat())];
      return new TaskSecrets({ store: this.deps.store, broker: this.deps.broker }, roots).refresh();
    } });
  }

  /** The tasks a history read covers: the task (`key`, its id or number; none
   * names the caller's own), every attempt of it and the part of its fork
   * sources it inherited, each only if the caller may read its conversation. */
  private async historyScope(token: string, key: string, projectId?: string): Promise<HistoryScope> {
    let named = String(key ?? '').trim();
    if (!named) {
      const caller = await this.deps.tokens.verify(token);
      if (!caller?.taskId || caller.taskId === '*') throw new ValidationError('Name the task: its number or id.');
      named = caller.taskId;
    }
    const { task } = await this.readableTask(token, named, { ...(projectId ? { projectId } : {}), reading: 'history' });
    const readable = (other: TaskRecord) => this.requireAsPerson(token, 'get_conversation', { projectId: other.projectId, taskId: other.id })
      .then(() => true, (error) => { if (error instanceof CapabilityError) return false; throw error; });
    const attempts = task.intentId ? await this.deps.store.attemptsOf(task.id) : [];
    const several = attempts.length > 1;
    const tasks: HistoryScopeTask[] = [];
    for (const attempt of [task, ...attempts.filter((other) => other.id !== task.id)])
      if (attempt === task || await readable(attempt)) tasks.push({ taskId: attempt.id, ...(attempt.num != null ? { num: attempt.num } : {}),
        ...(several && attempt.attemptNumber ? { attempt: attempt.attemptNumber } : {}), creator: principalName(attempt.createdBy) });
    const lineage = await this.taskForkHistory(token, task.id)
      .catch((error) => { if (error instanceof CapabilityError) return []; throw error; });
    for (const source of lineage) {
      if (tasks.some((other) => other.taskId === source.taskId)) continue;
      tasks.push({ taskId: source.taskId, ...(source.num != null ? { num: source.num } : {}), ...(source.attempt ? { attempt: source.attempt } : {}),
        until: source.until, creator: principalName((await this.deps.store.getTask(source.taskId))?.createdBy) });
    }
    return { named: task.id, tasks };
  }

  async searchTaskHistory(token: string, key: string, input: { query: string; kind?: HistoryKind; limit?: number; projectId?: string }) {
    return this.taskHistory().search(await this.historyScope(token, key, input.projectId), input);
  }

  async readTaskHistory(token: string, key: string, input: Parameters<TaskHistoryService['read']>[1] & { projectId?: string }) {
    return this.taskHistory().read(await this.historyScope(token, key, input.projectId), input);
  }

  /**
   * Copy another task's branch into this task's world (`refs/tavya/tasks/<id>/<repo>`),
   * from wherever it can be had without its agent (wiki features/task-files):
   * its running world itself (`from: 'live'`), else what it published — its
   * last save pushes it (`saved`), or its agent did (`published`). Otherwise
   * its agent is asked to publish (the collaboration request,
   * `requested`), and this task hears when it has: then import again.
   * `sourceTask` is its id or its number in this project. Allowed to whoever
   * may read its conversation.
   */
  async importTaskBranch(token: string, sourceTask: string, options: { attempt?: number } = {}): Promise<{
    sourceTaskId: string; refs?: Array<{ repo: string; branch: string; ref: string; sha: string }>;
    from?: 'live' | 'saved' | 'published'; at?: number; uncommitted?: number;
    requested?: { requestId: string; status: string }; message: string;
  }> {
    const { task, handle } = (await this.collaborationTask(token, 'import_task_branch'));
    const { task: source } = await this.readableTask(token, sourceTask, { ...options, projectId: task.projectId });
    if (source.id === task.id) throw new ValidationError('That is this task: its branch is already here.');
    const name = `#${source.num ?? source.id}`;
    const sourceHandle = ((await this.deps.store.currentWorld(source.id)) ?? source.lastView?.world) as WorldHandle | undefined;
    if (!sourceHandle) throw new ValidationError(`Task ${name} has no world yet, so it has no branch to import.`);
    const attachments = (await this.deps.store.listProjectRepositories(task.projectId));
    const requiredSourceRepos = attachments.flatMap((attachment) => {
      const checkout = worldRepos(sourceHandle).find((repo) => sameRepository(worldRepoSource(repo), attachment.repository.sshUrl));
      return checkout ? [checkout.name] : [];
    });
    const sourceMissing = attachments.filter((attachment) => !worldRepos(sourceHandle)
      .some((repo) => sameRepository(worldRepoSource(repo), attachment.repository.sshUrl)));
    const access = await this.openCollaborationWorld(task.id, handle);
    try {
      await this.enrollProjectRepositories(task, access.world);
      // Its running world, read in place (never woken): what it has now, committed.
      if (await worldRunning(this.deps.store, sourceHandle)) {
        const live = await this.openCollaborationWorld(source.id, sourceHandle, { wake: false }).catch(() => undefined);
        if (live) {
          try {
            const refs = await brokerImportLiveTaskBranch(access.world, live.world, source.id);
            const uncommitted = await uncommittedFiles(live.world);
            return { sourceTaskId: source.id, refs, from: 'live', ...(uncommitted ? { uncommitted } : {}),
              message: `Imported task ${name}'s branch from its running world (its commits as of now).`
                + (uncommitted ? ` It also has ${uncommitted} uncommitted file${uncommitted === 1 ? '' : 's'}, not in its branch: read them with read_task_file.` : '') };
          } finally { await live.release(); }
        }
      }
      if (sourceMissing.length) throw new Error(`source task is missing newly attached checkout(s): ${sourceMissing.map((entry) => entry.repository.name).join(', ')}; ask its agent to call publish_task_branch to enroll and publish them`);
      const publication = (await this.deps.store.eventsSince(source.id, 0)).filter((event) => {
        if (event.type !== 'push.branch') return false;
        const payload = event.payload as { branch?: string; repos?: string[] } | undefined;
        return payload?.branch === sourceHandle.branch && requiredSourceRepos.every((repo) => payload.repos?.includes(repo));
      }).at(-1);
      if (publication) {
        const refs = await brokerImportTaskBranch(access.world, sourceHandle, source.id, (await this.gitBrokerAuth(task.projectId)));
        const saved = (publication.payload as { reason?: string } | undefined)?.reason === 'checkpoint';
        const checkpoint = saved ? await this.deps.store.latestWorldCheckpoint(sourceHandle.id) : undefined;
        const uncommitted = checkpoint?.filesystemDelta?.files ?? 0;
        const when = new Date(publication.ts).toISOString().slice(0, 16).replace('T', ' ');
        return { sourceTaskId: source.id, refs, from: saved ? 'saved' : 'published', at: publication.ts, ...(uncommitted ? { uncommitted } : {}),
          message: `Imported task ${name}'s branch as ${saved ? 'saved' : 'its agent published it'} at ${when} UTC.`
            + (uncommitted ? ` Its last save also holds ${uncommitted} uncommitted file${uncommitted === 1 ? '' : 's'}, not in its branch: read them with read_task_file.` : '') };
      }
    } finally { await access.release(); }
    // Only its agent can: ask it (the collaboration request), once.
    const pending = (await this.deps.store.listCollaborationRequests({ requesterTaskId: task.id, targetTaskId: source.id, status: 'pending' }))
      .find((request) => request.action === 'publish_branch');
    let request = pending;
    if (!request) {
      try {
        request = await this.requestAgentAction(token, { taskId: source.id, action: 'publish_branch',
          message: `Task #${task.num ?? task.id} wants to import your branch (import_task_branch), and its commits can only come from you.` });
      } catch (error) {
        throw new Error(`Task ${name}'s branch can't be imported without its agent (it is not running and has not published it), and asking it failed: ${unwrapCause(error)}`);
      }
    }
    if (request.status === 'failed') throw new Error(`Task ${name}'s branch can't be imported: it is not running, has not published it, and could not be asked to (${String((request.result as { reason?: unknown } | undefined)?.reason ?? 'it cannot publish now')}).`);
    return { sourceTaskId: source.id, requested: { requestId: request.id, status: request.status },
      message: `Task ${name} is not running and has not published its branch, so its agent was asked to publish it (request ${request.id}). `
        + 'You will be told when it has; then call import_task_branch again. Meanwhile read_task_file reads its last saved files.' };
  }

  async refreshUpstream(token: string, branch?: string) {
    const { task, handle } = (await this.collaborationTask(token, 'refresh_upstream'));
    const access = await this.openCollaborationWorld(task.id, handle);
    try {
      const project = (await this.deps.store.getProject(task.projectId));
      const targetAuthority = remotePolicyOf(project ? (await this.deps.store.effectiveProjectConfig(project)) : undefined) === 'pr'
        ? 'origin'
        : 'project';
      return await brokerRefreshUpstream(access.world, (await this.gitBrokerAuth(task.projectId)), branch, targetAuthority);
    } finally { await access.release(); }
  }

  async listWorldProviderConnections(token: string, organizationId: string) {
    (await this.require(token, 'organization:read', { organizationId }));
    return (await this.deps.providerConnections?.list(organizationId)) ?? [];
  }

  async saveWorldProviderConnection(token: string, input: {
    organizationId: string;
    provider: string;
    apiKey?: string;
    name?: string;
    config?: import('../domain/types.js').WorldProviderConnection['config'];
    enabled?: boolean;
  }) {
    (await this.require(token, 'organization:edit', { organizationId: input.organizationId }));
    if (!this.deps.providerConnections) throw new Error('world provider connections are unavailable');
    return (await this.deps.providerConnections.save(input));
  }

  async testWorldProviderConnection(token: string, organizationId: string, provider: string) {
    (await this.require(token, 'organization:edit', { organizationId }));
    if (!this.deps.providerConnections) throw new Error('world provider connections are unavailable');
    return this.deps.providerConnections.test(organizationId, provider);
  }

  async deleteWorldProviderConnection(token: string, organizationId: string, provider: string) {
    (await this.require(token, 'organization:edit', { organizationId }));
    if (!this.deps.providerConnections) throw new Error('world provider connections are unavailable');
    const active = await this.deps.store.worldsOnOwnConnection(organizationId, provider);
    if (active.length) throw new Error(`${active.length} task world(s) still use ${provider}; finish or delete them first`);
    return { deleted: Boolean((await this.deps.providerConnections.delete(organizationId, provider))) };
  }

  async getExecutionPolicy(token: string, input: { organizationId: string; projectId?: string }) {
    if (!input.projectId) {
      (await this.require(token, 'organization:read', { organizationId: input.organizationId }));
      return { organization: (await this.deps.store.getOrganizationExecutionPolicy(input.organizationId)) };
    }
    const project = (await this.deps.store.getProject(input.projectId));
    if (!project || project.organizationId !== input.organizationId) throw new Error('project does not belong to this organization');
    (await this.require(token, 'project:settings:read', { organizationId: input.organizationId, projectId: project.id }));
    return {
      organization: (await this.deps.store.getOrganizationExecutionPolicy(input.organizationId)),
      override: executionConfigOf(project.config),
      effective: executionConfigOf((await this.deps.store.effectiveProjectConfig(project))),
    };
  }

  async setExecutionPolicy(token: string, input: { organizationId: string; projectId?: string;
    policy: Partial<OrganizationExecutionPolicy> & Record<string, unknown> }) {
    const project = input.projectId ? (await this.deps.store.getProject(input.projectId)) : undefined;
    if (input.projectId && (!project || project.organizationId !== input.organizationId))
      throw new Error('project does not belong to this organization');
    (await this.require(token, project ? 'project:settings:write' : 'organization:edit',
      { organizationId: input.organizationId, ...(project ? { projectId: project.id } : {}) }));
    // Null means "inherit" for project overrides. At organization scope it
    // means "restore the built-in default", so never persist null policy values.
    const policy = project ? input.policy
      : Object.fromEntries(Object.entries(input.policy).map(([key, value]) => [key, value == null ? undefined : value]));
    const candidate = project
      ? (await this.deps.store.effectiveProjectConfig({ ...project, config: applyExecutionConfig(project.config, policy) }))
      : policy;
    const provider = typeof candidate.worldProvider === 'string' ? candidate.worldProvider : undefined;
    if (provider && !LOCAL_WORLD_KINDS.includes(provider)
      && !(await this.deps.providerConnections?.available(input.organizationId, provider)))
      throw new Error(`${provider} is not connected and verified`);
    if (provider && policy.resources && typeof policy.resources === 'object')
      (await this.deps.providerConnections?.assertFits?.(input.organizationId, provider, machineShape(candidate as Partial<import('../domain/types.js').ProjectConfig>)));
    const runnerPoolId = typeof candidate.runnerPoolId === 'string' ? candidate.runnerPoolId : undefined;
    if (runnerPoolId) {
      const pool = (await this.deps.store.getRunnerPool(runnerPoolId));
      if (!pool || pool.organizationId !== input.organizationId) throw new Error('runner pool does not belong to this organization');
      if (provider && pool.provider !== provider) throw new Error('runner pool provider must match the execution provider');
    }
    if (project) (await this.deps.store.setProjectExecutionPolicy(project.id, policy));
    else (await this.deps.store.setOrganizationExecutionPolicy(input.organizationId, policy as OrganizationExecutionPolicy));
    return (await this.getExecutionPolicy(token, input));
  }

  private async require(token: string, tool: string, scope?: { projectId?: string; taskId?: string; organizationId?: string }) {
    const r = await this.checkTool(token, tool, scope);
    if (!r.ok) throw new CapabilityError(r.reason ?? `denied: ${TOOL_CAPABILITY[tool] ?? tool}`);
    return r.record!;
  }

  /** `require`'s check, answered instead of thrown (a flag the console shows a control by). */
  private checkTool(token: string, tool: string, scope?: { projectId?: string; taskId?: string; organizationId?: string }) {
    return this.authz.check(token, TOOL_CAPABILITY[tool] ?? tool, scope);
  }

  /** Only operations that act on the calling task may infer their object scope. */
  private async requireCallingTask(token: string, tool: string) {
    const caller = await this.deps.tokens.verify(token);
    return this.require(token, tool, caller?.taskId && caller.taskId !== '*'
      ? { taskId: caller.taskId } : undefined);
  }

  private async taskCreator(caller: ScopedToken, projectId: string): Promise<PrincipalRef | undefined> {
    const creator = creatorRefOf(caller);
    // Legacy unscoped human tokens can predate organization membership. Apply
    // the same rule to ordinary tasks, recurring runs, and alternate attempts:
    // never auto-subscribe an outsider merely by recording them as creator.
    if (creator?.kind === 'user') {
      const organizationId = (await this.deps.store.getProject(projectId))?.organizationId ?? 'org_personal';
      if (!(await this.deps.store.organizationMembership(organizationId, creator.userId))) return undefined;
    }
    return creator;
  }

  /** The Review of a task the calling agent creates: that agent (ConfirmLayer.live),
   * forked with its own harness, model and effort when it no longer works.
   * Undefined for a person, or an agent whose task is gone. */
  private async creatorReview(caller: ScopedToken): Promise<ConfirmConfig | undefined> {
    const creator = creatorRefOf(caller);
    if (creator?.kind !== 'task-agent') return undefined;
    const source = await this.deps.store.getTask(creator.taskId);
    if (!source) return undefined;
    const key = caller.participant ?? creator.role;
    const spec = source.lastView?.participants?.find((participant) => participant.key === key)?.spec
      ?? (source.params?.[`agent:${key}`] as Partial<AgentSpec> | undefined);
    const provider = spec?.provider ?? (source.lastView?.agentTurn?.role === key ? source.lastView.agentTurn.provider : undefined);
    return { layers: [{ kind: 'agent', ...(provider ? { provider } : {}), ...(spec?.model ? { model: spec.model } : {}),
      ...(spec?.effort ? { effort: spec.effort } : {}), resumeFrom: { taskId: source.id, role: key }, live: true }] };
  }

  /** Who created `task` and with what, as the reader may see it
   * (TaskView.creator): the task whose agent — or the Authorizer — created it is
   * named only to a reader who may read that task. */
  private async taskCreatorView(token: string, task: TaskRecord | undefined): Promise<TaskCreator | undefined> {
    const { createdBy, createdVia } = task ?? {};
    if (!task || (!createdBy && !createdVia)) return undefined;
    const sourceId = createdBy?.kind === 'task-agent' ? createdBy.taskId : createdBy?.kind === 'avatar' ? createdBy.avatarId : undefined;
    let source = sourceId ? await this.deps.store.taskMetadataAsync(sourceId) : undefined;
    if (source && source.projectId !== task.projectId)
      source = await this.requireAsPerson(token, 'get_task', { projectId: source.projectId, taskId: source.id }).then(() => source, () => undefined);
    return {
      ...(createdBy ? { createdBy } : {}),
      ...(createdVia ? { via: createdVia } : {}),
      ...(source ? { task: { id: source.id, projectId: source.projectId, ...(source.num != null ? { num: source.num } : {}), title: source.title } } : {}),
    };
  }

  /** The credential a task is being created with, recorded beside its creator
   * (TaskRecord.createdVia): the person's app grant — a CLI login, an MCP
   * client or a personal access token — or tavya's own automation. Nothing for
   * a console sign-in, nor for a task's own agent, whose task `createdBy` names. */
  private async creationVia(caller: ScopedToken): Promise<{ createdVia?: TaskCreatedVia }> {
    const createdVia = await this.creationCredential(caller);
    return createdVia ? { createdVia } : {};
  }
  private async creationCredential(caller: ScopedToken): Promise<TaskCreatedVia | undefined> {
    if (caller.taskId && caller.taskId !== '*') return undefined;
    if (caller.kind === 'system') return { kind: 'system', principal: caller.principal };
    const grant = caller.identitySessionId ? await new AppGrants(this.deps.store).get(caller.identitySessionId) : undefined;
    // A phone app's session is the console itself, like a browser sign-in.
    return grant && grant.kind !== 'app' && grant.kind !== 'browser' ? { kind: grant.kind, grantId: grant.id, name: grant.name } : undefined;
  }

  /**
   * Validate each agent resume source, then authorize every
   * `agent:<role>.resumeFrom.taskId` against the **source** task, not just the
   * task being created/edited. A `sessionId` is accepted only when it is a
   * supported public share URL, unless this is a host-local install where the
   * browser and provider histories intentionally share one machine.
   *
   * `resumeFrom` makes the activity runtime (`src/activities/core.ts`) load
   * another task's provider session and splice its transcript into the new
   * agent's messages. That is a conversation read of the source task, so it has
   * to be checked at the source's project/organization — otherwise a token
   * holding only `task:create` in its own project could replay any conversation
   * from any sibling project or tenant into an agent it controls. `forkTaskAgent`
   * already models the intended check; this closes the same door on the raw
   * params path (POST /api/tasks, PATCH /api/tasks/:id/params).
   */
  private async validateAndAuthorizeResumeSources(token: string, params: Record<string, unknown> | undefined,
    projectId: string): Promise<void> {
    // Every agent spec can carry the pointer: the `agent:*` roles, each
    // Confirm-agent layer (and the legacy single-gate `{mode:'agent'}`), and
    // the Responder. Walk them by shape so a renamed field cannot slip past.
    const specs: unknown[] = [];
    for (const value of Object.values(params ?? {})) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      specs.push(value);
      const layers = (value as Record<string, unknown>).layers;
      if (Array.isArray(layers)) specs.push(...layers);
    }
    for (const value of specs) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const resumeFrom = (value as Record<string, unknown>).resumeFrom;
      if (!resumeFrom || typeof resumeFrom !== 'object' || Array.isArray(resumeFrom)) continue;
      const sessionId = (resumeFrom as Record<string, unknown>).sessionId;
      if (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId.trim()
        || (looksLikeConversationUrl(sessionId) && !publicConversationShare(sessionId))))
        throw new ValidationError(`use a public HTTPS share link of ${SHARE_APPS} or upload a conversation file`);
      if (typeof sessionId === 'string' && !publicConversationShare(sessionId)
        && !(this.deps.hostLocal ?? deploymentHostLocal()))
        throw new ValidationError(`provider conversation IDs are available only on a host-local ${BRAND}; upload the Codex/Claude conversation file or use a public HTTPS share link of ${SHARE_APPS}`);
      // A share link is read now, as the task form reads one, and replaced by
      // what was read: an unreadable link never reaches a turn (lvpm#4), and the
      // turn starts from this copy instead of fetching it again.
      if (typeof sessionId === 'string' && publicConversationShare(sessionId)) {
        try {
          const upload = await importConversationShare({ store: this.deps.store, objects: this.deps.objects }, projectId, sessionId);
          // Without a store to keep it in (small harnesses), the link stays a link.
          if (this.deps.objects) {
            delete (resumeFrom as Record<string, unknown>).sessionId;
            (resumeFrom as Record<string, unknown>).upload = upload;
          }
        } catch (error) {
          if (error instanceof PanagentError) throw new ValidationError(error.message);
          throw error;
        }
      }
      const upload = (resumeFrom as Record<string, unknown>).upload as { id?: unknown; projectId?: unknown } | undefined;
      if (upload !== undefined && (!upload || typeof upload.id !== 'string' || upload.projectId !== projectId))
        throw new ValidationError('that uploaded conversation belongs to another project; upload it here again');
      const sourceId = (resumeFrom as Record<string, unknown>).taskId;
      if (typeof sourceId !== 'string' || !sourceId) continue;
      const source = (await this.deps.store.getTask(sourceId));
      if (!source) throw new NotFoundError(`no task ${sourceId} to resume from`);
      // Nobody sets up a fork of an agent whose conversation they could not read themselves.
      (await this.requireAsPerson(token, 'get_conversation', { projectId: source.projectId, taskId: sourceId }).catch(async (error) => {
        if (!(error instanceof CapabilityError)) throw error;
        const sourceProject = (await this.deps.store.getProject(source.projectId));
        const name = JSON.stringify(sourceProject?.name ?? source.projectId);
        const reference = source.num != null ? `#${source.num}` : JSON.stringify(source.title);
        throw new CapabilityError(`You can’t fork ${reference}: its conversation is in project ${name}, which you can’t read. An administrator of this organization can give you access to ${name} (${error.message})`);
      }));
      const at = (resumeFrom as Record<string, unknown>).at;
      if (at !== undefined && (typeof at !== 'string' || !(await this.sourceCut(resumeFrom as { taskId: string; role?: string; at: string })).cut.last))
        throw new ValidationError('nothing was said before that message; start a new task instead');
      // A fork that names no model runs on its source's agent, never on the
      // project's default (#1339, #1423 for one naming only its harness): the
      // API, the CLI and `fork_agent` store exactly what the task form shows.
      const spec = value as Partial<AgentSpec>;
      if (!spec.model) Object.assign(spec, inheritForkAgent(spec,
        await this.forkSourceAgent(resumeFrom as NonNullable<AgentSpec['resumeFrom']>)));
    }
  }

  /** The harness, model and effort a fork of `from` starts on (`forkedAgent`):
   *  at a message, the agent of that turn (`turnAgent`); else the agent that
   *  last ran the session; else the source's configured agent. */
  private async forkSourceAgent(from: { taskId?: string; role?: string; at?: string }): Promise<AgentChoice | undefined> {
    const source = from.taskId ? await this.deps.store.getTask(from.taskId) : undefined;
    if (!source) return undefined;
    const role = from.role ?? MAIN_AGENT;
    // A Reviewer's session belongs to the task's first attempt (its intent).
    const sessionTask = role === 'confirm' ? source.intentId ?? source.id : source.id;
    const last = from.at ? (await this.sourceCut({ taskId: source.id, role, at: from.at })).cut.last : undefined;
    const ran = await turnAgent(this.deps.store, sessionTask, role, last);
    const configured = await this.continuedAgentSpec(source, role).catch(() => undefined);
    return forkedAgent(ran, configured);
  }

  /** Where a fork at a message leaves its source's agent (`forkCut`). */
  private async sourceCut(from: { taskId: string; role?: string; at: string }): Promise<{ cut: ForkCut; role: string }> {
    const role = from.role ?? MAIN_AGENT;
    const { messages, agent } = await sourceConversation(this.deps.store, from.taskId, role);
    const cut = forkCut(messages, from.at, agent);
    if (cut) return { cut, role };
    const author = messages.find((message) => message.id === from.at)?.author;
    throw author ? new ValidationError(`that is another agent's message; fork ${author} at it`)
      : new NotFoundError(`no message ${from.at} in the ${role} agent's conversation`);
  }

  /**
   * `require` for an object in another project of the organization than the
   * one a person's token is narrowed to: the browser and app-grant tokens are
   * minted for the route's project, so forking a conversation from project A
   * into a task in B would otherwise be refused as "token is scoped to project
   * B". A person is judged by their own current grants there, as their session
   * may use them. Agents and other bearers stay limited to their token, and so
   * does any request that leaves the token's organization.
   */
  private async requireAsPerson(token: string, tool: string, scope: { projectId: string; taskId?: string }) {
    const caller = (await this.deps.tokens.verify(token));
    const person = caller?.kind === 'human' && caller.humanSubject?.presence === 'interactive' ? caller.humanSubject.userId : undefined;
    const organizationId = (await this.deps.store.projectOrganizationAsync(scope.projectId));
    if (!caller || !person || !this.deps.authorization || !caller.projectId || caller.projectId === scope.projectId
      || !organizationId || organizationId !== caller.organizationId)
      return this.require(token, tool, scope);
    const grant = caller.identitySessionId ? (await new AppGrants(this.deps.store).get(caller.identitySessionId)) : undefined;
    if (grant && grant.userId !== person) return this.require(token, tool, scope);
    const capability = TOOL_CAPABILITY[tool] ?? tool;
    if (!allows((await sessionCapabilities(this.deps.authorization, person, grant?.ceiling, { projectId: scope.projectId, organizationId })), capability)) {
      const project = (await this.deps.store.getProject(scope.projectId));
      throw new CapabilityError(`missing capability ${capability} in project ${project ? `${JSON.stringify(project.name)} (${project.id})` : scope.projectId}`);
    }
    return caller;
  }

  /** Carry file handles across task-agent forks. A provider session remembers the
   * old prompt text, including old world paths; copying the refs onto the new task
   * lets every generation rematerialize them at its own current path. */
  private async inheritedResumeFiles(params: Record<string, unknown> | undefined): Promise<FileRef[]> {
    const files: FileRef[] = [];
    for (const [key, value] of Object.entries(params ?? {})) {
      if (!key.startsWith('agent:') || !value || typeof value !== 'object' || Array.isArray(value)) continue;
      const resumeFrom = (value as Record<string, any>).resumeFrom;
      if (!resumeFrom?.taskId) continue;
      const source = (await this.deps.store.getTask(String(resumeFrom.taskId)));
      if (!source) continue;
      const role = String(resumeFrom.role ?? key.slice('agent:'.length));
      // Only what the forked agent was given by then: never a later attachment.
      if (typeof resumeFrom.at === 'string') {
        const { cut } = await this.sourceCut({ taskId: source.id, role, at: resumeFrom.at });
        for (const message of cut.kept) files.push(...(message.files ?? []));
        continue;
      }
      files.push(...((source.params.files as FileRef[] | undefined) ?? []));
      const view = source.lastView;
      if (!view) continue;
      // A shared conversation is every agent's (an agent called in with @ too).
      for (const message of forkConversation(view, role).messages) files.push(...(message.files ?? []));
    }
    return uniqueFileRefs(files);
  }

  /** A new task's prompt files: what its sender attached, and the files its
   * forked agents were given (`inheritedResumeFiles`), readable in its project.
   * A message's limits bind only what the sender attached in this send: a fork
   * is never refused for what its source was given (12 files over a long
   * conversation failed "at most 8 files"). */
  private async taskPromptFiles(projectId: string, params: Record<string, unknown>): Promise<FileRef[]> {
    const inherited = (await this.inheritedResumeFiles(params));
    // Resume authorization grants conversation-read authority on the source:
    // extend each inherited content hash into the destination project.
    for (const file of inherited) (await this.deps.store.grantAttachment(file.id, projectId));
    const carried = new Set(inherited.map((file) => `${file.id}\0${file.name}`));
    const attached = uniqueFileRefs((params.files as FileRef[] | undefined) ?? []);
    (await this.validatePromptFiles(projectId, attached.filter((file) => !carried.has(`${file?.id}\0${file?.name}`))));
    const files = uniqueFileRefs([...attached, ...inherited]);
    (await this.validateFileRefs(projectId, files));
    return files;
  }

  private async validatePromptFiles(projectId: string, files: FileRef[]): Promise<void> {
    if (files.length > MAX_FILES_PER_MESSAGE) throw new Error(`a prompt can attach at most ${MAX_FILES_PER_MESSAGE} files`);
    const total = files.reduce((sum, file) => sum + Number(file.bytes || 0), 0);
    if (total > MAX_FILES_BYTES_PER_MESSAGE)
      throw new Error(`attached files exceed the ${MAX_FILES_BYTES_PER_MESSAGE / 1024 / 1024} MiB prompt limit`);
    (await this.validateFileRefs(projectId, files));
  }

  /** Each reference well-formed, and its file readable in the project. */
  private async validateFileRefs(projectId: string, files: FileRef[]): Promise<void> {
    for (const file of files) {
      if (!file || !/^[a-f0-9]{64}$/.test(String(file.id)) || typeof file.name !== 'string'
        || sanitizeAttachmentName(file.name) !== file.name || typeof file.mediaType !== 'string'
        || !/^[a-z0-9][a-z0-9!#$&^_.+\-]*\/[a-z0-9][a-z0-9!#$&^_.+\-]*$/.test(file.mediaType)
        || !Number.isInteger(file.bytes) || file.bytes <= 0 || file.bytes > MAX_FILE_BYTES)
        throw new Error('invalid file attachment reference');
      if (!(await this.deps.store.attachmentAllowed(file.id, projectId)))
        throw new Error(`file attachment is not available in this project: ${file.name}`);
    }
  }

  /** Validate configured repository selections without making repositories a
   * prerequisite. An empty effective list is the supported zero-repo form of a
   * workflow; hosted repository enrollment applies only when a repo was chosen. */
  /** `base`/`target`/`branch` become positional `git` arguments on the host: a
   *  value git would not accept as a branch name (or that starts with `-`) is
   *  refused at intake, whichever route — form, MCP, in-flight edit — set it. */
  /** A task's role → profile map names profiles by id; refuse ids scoped to
   *  another project or organization (the resolver ignores them too). */
  private assertProfilesVisible(profiles: unknown, project: Project): void {
    if (profiles === undefined || profiles === null) return;
    if (typeof profiles !== 'object' || Array.isArray(profiles)) throw new ValidationError('profiles must map roles to profile ids');
    for (const [role, id] of Object.entries(profiles))
      if (typeof id !== 'string' || !profileVisibleTo(id, project.id, project.organizationId ?? 'org_personal'))
        throw new ValidationError(`the ${role} profile is not available in this project`);
  }

  private assertBranchParams(values: Record<string, unknown>): void {
    for (const key of ['base', 'target', 'branch'] as const) {
      const value = values[key];
      if (value === undefined || value === null || value === '') continue;
      if (typeof value !== 'string' || !validGitBranch(value.trim())) throw new Error(`invalid ${key} branch name`);
    }
  }

  /** A task's own Computer, validated: sizes in range, and a provider this
   * deployment can run and the organization has connected. */
  private async taskComputer(project: Project, overrides: ValueMap): Promise<ComputerSpec | undefined> {
    let computer: ComputerSpec | undefined;
    try {
      computer = normalizeComputer(overrides.computer);
      if (!computer?.provider && typeof overrides.worldProvider === 'string' && overrides.worldProvider)
        computer = normalizeComputer({ ...computer, provider: overrides.worldProvider });
    } catch (error) { throw new ValidationError(error instanceof Error ? error.message : String(error)); }
    const provider = computer?.provider;
    if (provider) {
      const local = LOCAL_WORLD_KINDS.includes(provider);
      if (runsOnHost(provider) && this.deps.hosted) throw new ValidationError('hosted tasks run on a cloud computer (E2B, Daytona, Fly.io or Hetzner)');
      if (!local && this.deps.providerConnections
        && !(await this.deps.providerConnections.available(project.organizationId ?? 'org_personal', provider)))
        throw new ValidationError(`${provider} is not connected. Connect it under Settings → Computers first.`);
    }
    // Ask only for what the organization's provider account can give (wiki
    // features/computers): the sizes this value names, or every effective size
    // when it moves to another provider.
    if (computer && (provider || computer.cpu != null || computer.memoryMb != null || computer.diskGb != null || computer.network)) {
      const effective = applyComputer(await this.deps.store.effectiveProjectConfig(project), computer);
      // Its outbound network too: "Any" needs an account that gives it.
      const shape = { ...(provider ? machineShape(effective) : machineShape({ resources: computer })), network: effective.network };
      try { await this.deps.providerConnections?.assertFits?.(project.organizationId ?? 'org_personal', effective.worldProvider, shape); }
      catch (error) { throw new ValidationError(error instanceof Error ? error.message : String(error)); }
    }
    return computer;
  }

  private routeDeps() {
    return { store: this.deps.store, ...(this.deps.providerConnections ? { providerConnections: this.deps.providerConnections as unknown as RouterConnections } : {}),
      hosted: this.deps.hosted };
  }

  /**
   * The computer quote (wiki features/compute-routing § Quote): where a task
   * of this Computer (sparse, over the project's defaults) would run in
   * `projectId` if it started now, what it would get and what an hour takes
   * from the compute credit; the others it would try and those it can't use.
   * Read-only: nothing is reserved, queued or remembered.
   */
  async computerRoute(token: string, projectId: string, rawComputer?: unknown): Promise<RoutePreview> {
    await this.require(token, 'get_task', { projectId });
    const project = (await this.deps.store.getProject(projectId));
    if (!project) throw new NotFoundError(`no project ${projectId}`);
    let computer: ComputerSpec | undefined;
    try { computer = normalizeComputer(rawComputer); } catch (error) { throw new ValidationError(error instanceof Error ? error.message : String(error)); }
    return computerRoute(this.routeDeps(), project, applyComputer(await this.deps.store.effectiveProjectConfig(project), computer));
  }

  /** The quote for an existing task as its Computer stands (with `rawComputer`
   * over its own, when given): a running task's stays where its world is when it can. */
  async taskComputerRoute(token: string, taskId: string, rawComputer?: unknown): Promise<RoutePreview> {
    const task = (await this.deps.store.getTask(taskId));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    await this.require(token, 'get_task', { projectId: task.projectId, taskId });
    const project = (await this.deps.store.getProject(task.projectId));
    if (!project) throw new NotFoundError(`no project ${task.projectId}`);
    let computer: ComputerSpec | undefined;
    try { computer = rawComputer === undefined ? undefined : normalizeComputer(rawComputer); }
    catch (error) { throw new ValidationError(error instanceof Error ? error.message : String(error)); }
    const config = computer ? applyComputer(await this.deps.store.effectiveProjectConfig(project), computer)
      : await this.deps.store.effectiveTaskConfig(project, taskId);
    const world = await this.deps.store.currentWorld(taskId);
    return computerRoute(this.routeDeps(), project, config, { taskId, ...(world ? { worldKind: world.kind } : {}) });
  }

  /**
   * Let a task's computer cost up to `maxPriceMicrosPerHour` an hour of
   * compute credit (its ceiling; null: no ceiling), and try again at once if it
   * waits for a machine or stopped for want of one: the "Run on <provider> at
   * $X/h" fix of a task that waits because only dearer computers have room.
   * `retried` says whether it is trying now; else `retryAvailable` whether its
   * Retry would (the console's toast says which, pramana #230).
   */
  async setComputerPrice(token: string, taskId: string, maxPriceMicrosPerHour: number | null): Promise<{ maxPriceMicrosPerHour: number | null; applied: string[]; retried: boolean; retryAvailable: boolean }> {
    const task = (await this.deps.store.getTask(taskId));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    const caller = (await this.require(token, 'edit_task', { projectId: task.projectId, taskId }));
    if (maxPriceMicrosPerHour !== null && (!Number.isSafeInteger(maxPriceMicrosPerHour) || maxPriceMicrosPerHour < 0))
      throw new ValidationError('maxPriceMicrosPerHour must be a whole number of USD micros, or null for no ceiling');
    let own: ComputerSpec = {};
    try { own = normalizeComputer(task.params?.computer) ?? {}; } catch { own = {}; }
    const { maxPriceMicrosPerHour: _old, ...rest } = own;
    const next = { ...rest, ...(maxPriceMicrosPerHour !== null ? { maxPriceMicrosPerHour } : {}) };
    // A draft (or a waiting task) has no running workflow: its stored Computer is all there is.
    if (task.params?.draft || !task.lastView) {
      const priceBy = maxPriceSetter({ price: own.maxPriceMicrosPerHour, setter: task.params?.[MAX_PRICE_BY_PARAM] as MaxPriceSetter | undefined },
        maxPriceMicrosPerHour ?? undefined, await this.priceSetter(caller));
      (await this.deps.store.patchTaskParams(taskId, { computer: Object.keys(next).length ? next as ValueMap[string] : null,
        [MAX_PRICE_BY_PARAM]: priceBy ?? null }));
      return { maxPriceMicrosPerHour, applied: ['computer'], retried: false, retryAvailable: false };
    }
    const { applied } = await this.updateParams(token, taskId, { computer: next as ValueMap[string] }, { priceAsGiven: true });
    // Waiting for a machine, or stopped for want of one (no machine for a day,
    // in any release's words, or a price below every computer that fits): try
    // again now, at the new price. Any other stop keeps its Retry for a person:
    // a price does not fix it.
    const view = task.lastView as (typeof task.lastView & { error?: string; actions?: Array<{ name: string; enabled?: boolean }> }) | undefined;
    const waitsForMachine = view?.waitingFor?.kind === 'retry';
    const retryAvailable = waitsForMachine || Boolean(view?.actions?.some((action) => action.name === 'retry' && action.enabled !== false));
    const forMachine = waitsForMachine
      || [view?.waitingFor?.detail, view?.waitingFor?.summary, view?.error].some((said) => priceMayFreeMachine(String(said ?? '')));
    const retried = retryAvailable && forMachine
      && (await this.signalTask(token, taskId, 'retry').then(() => true, () => false));
    return { maxPriceMicrosPerHour, applied, retried, retryAvailable };
  }

  /** Whether a task with these params runs without a computer: its own
   * Computer, else its project's and organization's default. */
  private async computerlessParams(project: Project, params: Record<string, unknown>): Promise<boolean> {
    const computer = normalizeComputer(params.computer);
    return isComputerless(applyComputer(await this.deps.store.effectiveProjectConfig(project), computer).worldProvider);
  }

  /** Store a task's Computer in its one canonical, validated form. */
  private async normalizeTaskComputer(project: Project, params: ValueMap): Promise<void> {
    if (params.computer === undefined && params.worldProvider === undefined) return;
    const computer = (await this.taskComputer(project, params));
    delete params.worldProvider;
    if (computer) params.computer = computer;
    else delete params.computer;
  }

  private async assertRepositoriesValid(manifest: WorkflowManifest, project: Project, resolved: ValueMap) {
    const needsRepo = (manifest.params ?? []).some((p) => p.name === 'repos');
    if (!needsRepo) return;
    const repositories = effectiveRepos(resolved, project.config);
    if (!repositories.length) return;
    if (this.deps.hosted) {
      const linked = (await this.deps.store.listProjectRepositories(project.id));
      if (!linked.length) {
        throw new Error('Please connect GitHub in organization settings, then add a git repo in project settings.');
      }
      const enrolled = linked.map((candidate) => candidate.repository.sshUrl);
      const outside = repositories
        .filter((repository) => !enrolled.some((candidate) => sameRepository(candidate, repository)));
      if (outside.length) throw new Error('Please choose a GitHub repo attached to this project in project settings.');
    }
  }

  /**
   * Refuse, before a task starts, a target someone chose that a repository it
   * applies to lacks, naming the repository and the branches it has, instead
   * of failing in Setup. Each repository's branches resolve as provisioning
   * resolves them (planRepositoryBranches). Only chosen targets that differ
   * from where the repository starts and from its default branch are read
   * from its remote; an inherited target needs no check (a repository without
   * it lands on its own default), and a repository whose branches cannot be
   * read now is left to Setup.
   */
  private async assertTargetsExist(project: Project, resolved: ValueMap, forkWorld: unknown): Promise<void> {
    const repositories = effectiveRepos(resolved, project.config);
    const files = this.deps.projectFiles;
    if (!repositories.length || !files) return;
    const base = typeof resolved.base === 'string' ? resolved.base : undefined;
    const common = { base, target: typeof resolved.target === 'string' ? resolved.target : undefined,
      targetChosen: resolved[TARGET_CHOSEN_PARAM] === true, resolved: true };
    const fork = forkWorld as ForkWorldSource | undefined;
    const startsFromSource = fork && fork.base === base ? fork : undefined;
    const own = normalizeRepoBranches(resolved.repoBranches);
    const linked = await this.deps.store.listProjectRepositories(project.id);
    const checks = repositories.flatMap((source) => {
      const attached = linked.find((candidate) => sameRepository(candidate.repository.sshUrl, source));
      const saved = startsFromSource?.repos.find((repo) => sameRepository(repo.source, source));
      const plan = planRepositoryBranches({ common, own: repoBranchesFor(own, [source]),
        ...(attached ? { attachment: { baseBranch: attached.baseBranch, targetBranch: attached.targetBranch,
          defaultBranch: attached.repository.defaultBranch } } : {}),
        ...(saved ? { fork: { base: saved.base, target: saved.target } } : {}) });
      const repoBase = plan?.base ?? base;
      const target = plan?.target ?? common.target ?? repoBase;
      const inherited = plan?.targetInherited ?? !common.targetChosen;
      // The same missing name as the base moves with it to the repository's default.
      if (inherited || !target || target === repoBase || target === attached?.repository.defaultBranch) return [];
      return [{ source, target, name: remoteName(source) }];
    });
    const missing = (await Promise.all(checks.map(async (check) => {
      const branches = await files.remoteBranches(project.id, check.source).catch(() => undefined);
      return branches && !branches.includes(check.target) ? { ...check, branches } : undefined;
    }))).filter((check) => check !== undefined);
    if (!missing.length) return;
    throw new ValidationError(missing.map(({ name, target, branches }) =>
      `${name} has no branch "${target}" (it has ${branches.length ? branches.slice(0, 8).map((branch) => `"${branch}"`).join(', ')
        + (branches.length > 8 ? ', …' : '') : 'none'})`).join('; ')
      + `. Choose a target ${missing.length > 1 ? 'they have' : 'it has'}, or set ${missing.length > 1 ? 'their own' : 'its own'} under Different branches per repo.`);
  }

  /**
   * What a fork acting for `avatar` stores: what it asks for — by default all
   * of it — of the Authorizer's authorization and vault credentials, granted from
   * the Authorizer's package instead of by whoever makes the fork. Asking for more
   * than the Authorizer holds is refused; its credential policies are kept (a fork
   * cannot loosen them).
   */
  private async avatarGrant(avatar: Avatar, projectId: string, requested?: string | AuthorizationSelection,
    credentialGrants?: Capability[]): Promise<AvatarGrant> {
    const held = avatar.authorization.capabilities;
    const own = avatarSelection(avatar);
    const selection = requested ?? own;
    const name = JSON.stringify(avatar.name);
    if (typeof selection !== 'string' && !scopeWithin(selection, own))
      throw new ValidationError(`Authorizer ${name}'s authorization does not reach that far: ${await this.authorizationSummary(projectId, own)}`);
    const granted: EffectiveAuthorization = this.deps.authorization
      ? (await this.deps.authorization.taskGrant(avatarPrincipal(avatar.id), projectId, selection, held))
      : { ...own, profileId: avatar.authorization.profileId, capabilities: [...held], attenuated: false };
    if (this.deps.authorization && typeof selection !== 'string') {
      // More than the Authorizer's own selection asks for is more than it holds.
      const asked = (await this.deps.authorization.requestedCapabilities(projectId, selection));
      const its = (await this.deps.authorization.requestedCapabilities(projectId, own));
      if (asked.some((capability) => !allows(held, capability) && !its.includes(capability)))
        throw new ValidationError(`Authorizer ${name}'s authorization is ${await this.authorizationSummary(projectId, own)}; a fork can take that or less`);
    }
    const credentials = credentialGrants ?? held.filter((capability) => capability.startsWith('use-credential:'));
    const missing = credentials.filter((capability) => !allows(held, capability));
    if (missing.length) throw new ValidationError(`Authorizer ${name} does not hold ${missing.join(', ')}`);
    const capabilities = [...new Set([...granted.capabilities.filter((capability) => !capability.startsWith('use-credential:')), ...credentials])];
    const credentialPolicies = Object.fromEntries(Object.entries(avatar.credentialPolicies ?? {})
      .filter(([itemId]) => allows(capabilities, `use-credential:item:${itemId}`))) as VaultTaskPolicyOverrides;
    return { ...granted, capabilities, attenuated: false, profileAttenuated: false, principal: avatarPrincipal(avatar.id), credentialPolicies };
  }

  /** The person a caller acts for: a person, the person its task's agent acts
   * for (`Store.taskPersonUserId`), or — for a system caller (the trigger
   * dispatcher) starting a stored task — the person that task acts for.
   * Calling an Avatar is judged against them (wiki features/avatars § Who
   * calls an Authorizer). */
  /** A call made for a person other than the asking task's (callAvatar's
   * `person`: a person's own Authorizer deciding for their items), by caller. */
  private calledForPerson = new WeakMap<ScopedToken, string>();

  /** Who `caller` is, as a task's max price records it (`_maxPriceBy`):
   * a task's agent, else its person. */
  private async priceSetter(caller: ScopedToken): Promise<MaxPriceSetter> {
    const at = Date.now();
    if (caller.kind === 'agent' && caller.taskId && caller.taskId !== '*') {
      const task = (await this.deps.store.getTask(caller.taskId));
      return { by: `task:${caller.taskId}`, label: `#${task?.num ?? caller.taskId}'s agent`, at };
    }
    const userId = caller.humanSubject?.userId;
    const label = userId ? (await this.deps.store.userDisplayName(userId)) : undefined;
    return { by: userId ? `user:${userId}` : caller.principal, ...(label ? { label } : {}), at };
  }

  private async humanBehind(caller: ScopedToken, taskId?: string): Promise<string | undefined> {
    return this.calledForPerson.get(caller) ?? caller.humanSubject?.userId
      ?? (caller.taskId && caller.taskId !== '*' ? (await this.deps.store.taskPersonUserId(caller.taskId)) : undefined)
      ?? (caller.kind === 'system' && taskId ? (await this.deps.store.taskPersonUserId(taskId)) : undefined);
  }

  /** What an authorization an Authorizer backs (`principal: avatar:<id>`) records
   * beside it: the person it was called for, as whom the task is judged on
   * every turn after (`Store.taskPersonUserId`). Nothing for any other. */
  private calledFor(principal: string | undefined, person: string | undefined): { calledFor?: string } {
    return principal?.startsWith('avatar:') && person ? { calledFor: person } : {};
  }

  /** Validate a task's Avatar setting (`params.avatar`), normalized in place,
   * and return the Avatar its main agent forks and acts for, if any. Refused
   * where Avatars are disabled, or for a fork of an Avatar that does not let
   * its forks be Avatars. */
  private async assertAvatarSetting(caller: ScopedToken, project: Project, params: Record<string, unknown>,
    taskId?: string): Promise<Avatar | undefined> {
    const setting = normalizeAvatarSetting(params.avatar);
    if (setting) params.avatar = setting;
    else delete params.avatar;
    const mainAvatar = (await forkedAvatar(this.deps.store, project.id, params['agent:do'], (await this.humanBehind(caller, taskId))));
    if (setting && !(await this.deps.store.avatarAvailability(project.id)).effective)
      throw new ValidationError('Authorizers are disabled for this project');
    if (setting && mainAvatar && !mainAvatar.forksMayBeAvatars)
      throw new ValidationError(`Forks of Authorizer ${JSON.stringify(mainAvatar.name)} can't be Authorizers themselves`);
    return mainAvatar;
  }

  /** Validate a judge setting (`params.judge`, src/domain/judge.ts), normalized
   * in place: the project's Authorizer, saved and never run, one per project. It
   * is forked only to decide the requests routed to it (`avatarAllows`), so
   * its Authorizer setting is fixed but for who may call it, and its forks are
   * never Authorizers. */
  private async assertJudgeSetting(project: Project, params: Record<string, unknown>, taskId?: string): Promise<JudgeDuties | undefined> {
    const duties = normalizeJudge(params.judge);
    if (!duties) { delete params.judge; return undefined; }
    params.judge = duties;
    const setting = avatarSetting(params);
    if (!setting) throw new ValidationError('Only an Authorizer can decide for the project: make it one (params.avatar)');
    params.avatar = { callableBy: setting.callableBy, roles: [...JUDGE_AVATAR_ROLES] };
    if (params.repeatable || hasActiveTriggers(params) || params.coordinator)
      throw new ValidationError('The project’s Authorizer is never run, so it takes no trigger, Repeatable or co-ordinator');
    const existing = await projectJudge(this.deps.store, project.id);
    if (existing && existing.task.id !== taskId)
      throw Object.assign(new ConflictError(`This project already has its Authorizer (${existing.task.num != null ? `#${existing.task.num}` : existing.task.id}): open it to change what it does`),
        { taskId: existing.task.id });
    return duties;
  }

  /** Whether the caller may change who approves the project's requests (as
   * changing its settings needs): what the judge's duties change. */
  private async maySetRoutes(token: string, projectId: string): Promise<boolean> {
    const organizationId = (await this.deps.store.getProject(projectId))?.organizationId ?? 'org_personal';
    return (await this.authz.check(token, 'project:settings:write', { projectId, organizationId })).ok;
  }

  /** Validate the task's agent fields (shared with create_sub_task) and resolve
   * every Avatar they and the Review-agent layers fork and act for. Calling one
   * is checked against the human who initiated the calling chain. */
  private async validateTaskAgents(caller: ScopedToken, project: Project, manifest: WorkflowManifest, resolved: ValueMap,
    taskId?: string, mainRole: AvatarRole = 'do') {
    const callerUserId = (await this.humanBehind(caller, taskId));
    const selected: Array<{ avatar: import('../domain/types.js').Avatar; role: string }> = [];
    // A fork of an Avatar plays only the roles it allows.
    const allow = (avatar: Avatar | undefined, role: string) => {
      if (avatar && !avatarAllows(avatar, role))
        throw new ValidationError(`Authorizer ${JSON.stringify(avatar.name)} can't be forked as ${AVATAR_ROLE_LABELS[avatarRoleOf(role)]}`);
      return avatar;
    };
    for (const field of manifest.params) {
      if (field.type === 'agent') {
        const role = field.role ?? field.name.replace(/^agent:/, '');
        const avatar = allow((await assertAgentSpec(this.deps.store, project, resolved[field.name], role, callerUserId)),
          avatarRoleOf(role) === 'do' ? mainRole : role);
        if (avatar) selected.push({ avatar, role });
      }
      if (field.type === 'confirmer') {
        for (const layer of confirmLayersOf(resolved[field.name] as any)) {
          const avatar = layer.kind === 'agent'
            ? allow((await assertAgentSpec(this.deps.store, project, layer, field.role ?? 'confirm', callerUserId)), 'confirm') : undefined;
          if (avatar) selected.push({ avatar, role: field.role ?? 'confirm' });
        }
      }
      if (field.type === 'responder') {
        const route = resolved[field.name] as { kind?: string } | undefined;
        if (route?.kind === 'agent' && (route as Partial<AgentSpec>).authority !== undefined)
          normalizeAgentAuthority((route as Partial<AgentSpec>).authority, 'Responder');
        if (route?.kind === 'agent')
          allow((await forkedAvatar(this.deps.store, project.id, route, callerUserId)), 'responder');
      }
    }
    for (const [name, spec] of Object.entries(resolved)) {
      if (!CALLED_AGENT_FIELD.test(name)) continue;
      const avatar = allow((await assertAgentSpec(this.deps.store, project, spec, 'agent', callerUserId)), 'agent');
      if (avatar) selected.push({ avatar, role: 'agent' });
    }
    return selected;
  }

  /** Keep the checkpoint a fork at a message starts from until it has run, or
   * let go of the one it no longer does. */
  private async pinForkFiles(taskId: string, params: ValueMap): Promise<void> {
    const files = (params._forkWorld as ForkWorldSource | undefined)?.files;
    if (files?.kind === 'checkpoint') (await this.deps.store.pinWorldCheckpointForFork(taskId, files.checkpointId));
    else (await this.deps.store.kvDelete(`fork-checkpoint:${taskId}`));
  }

  private async prepareForkWorld(projectId: string, params: ValueMap, previous?: ValueMap): Promise<void> {
    // Never accept a caller-supplied checkpoint or repository manifest.
    delete params._forkWorld;
    const spec = (params['agent:do'] ?? params['agent:unified']) as AgentSpec | undefined;
    const sourceId = spec?.resumeFrom?.taskId;
    if (!sourceId) return;
    const source = (await this.deps.store.getTask(sourceId));
    // Cross-project conversation reuse does not grant access to private worlds.
    if (!source || source.projectId !== projectId) return;
    const at = spec?.resumeFrom?.at;
    const role = spec?.resumeFrom?.role ?? MAIN_AGENT;
    const before = previous?._forkWorld as ForkWorldSource | undefined;
    const retained = before?.taskId === sourceId && before.point?.at === at && (!at || before.point?.role === role) ? before : undefined;
    const handle = retained ? undefined : (await this.deps.store.currentWorld(sourceId)) as WorldHandle | undefined;
    let start = retained ?? forkWorldSource(source, handle);
    if (!start) return;
    if (at && !retained) {
      const { cut } = await this.sourceCut({ taskId: sourceId, role, at });
      const files = await forkFilesFor(this.deps.store, { taskId: sourceId, participant: role, landed: !start.unpublished }, cut);
      const provider = (await turnAgent(this.deps.store, sourceId, role, cut.last))?.provider;
      start = { ...start, ...(files ? { files } : {}), point: { role, at, ...(provider ? { provider } : {}),
        ...(cut.last ? { after: { ts: cut.last.ts, text: cut.last.text.replace(/\s+/g, ' ').trim().slice(0, 80) } } : {}),
        ...(cut.skipped.length ? { skipped: cut.skipped.length } : {}) } };
    }
    params._forkWorld = start;
    if (previous) return;
    // A fork lands where its source lands unless it names its own target: an
    // inherited default (master) may not exist in the source's repository (main).
    const landing = forkLandingBranch(source, handle);
    if (params.target === undefined && landing) params.target = landing;
    if (params.base !== undefined) return;
    // A fork that waits for its source to succeed starts after the source has
    // landed, so it starts where the source lands rather than from its branch.
    if (awaitsSuccessOf(normalizeTriggers(params), sourceId)) {
      if (landing) params.base = landing;
    } else params.base = start.base;
  }

  /**
   * A task fork reads its source's conversation with the forking agent's own
   * turn token (`src/activities/core.ts`), so an agent whose authorization does
   * not reach the source's project fails on its first turn — after the task was
   * queued. Refuse to start (or arm) such a task instead, naming the project to
   * add. Mirrors the token's scope: the participant's stored authorization (an
   * Avatar's own), whose project list must include the source's project.
   */
  private async assertForkSourcesReadable(task: TaskRecord, specs?: Map<string, Partial<AgentSpec>>): Promise<void> {
    specs ??= (await this.taskAgentSpecs(task)).specs;
    const main = (task.params['agent:do'] ?? task.params['agent:unified']) as Partial<AgentSpec> | undefined;
    const organizationId = (await this.deps.store.projectOrganizationAsync(task.projectId)) ?? 'org_personal';
    for (const [participant, spec] of [[MAIN_AGENT, main], ...specs] as [string, Partial<AgentSpec> | undefined][]) {
      const sourceId = spec?.resumeFrom?.taskId;
      const source = sourceId ? (await this.deps.store.getTask(sourceId)) : undefined;
      if (!source) continue;
      const sourceProject = (await this.deps.store.getProject(source.projectId));
      const reference = source.num != null ? `#${source.num}` : JSON.stringify(source.title);
      if ((sourceProject?.organizationId ?? 'org_personal') !== organizationId)
        throw new ValidationError(`${reference} is in another organization; an agent can only fork from this organization`);
      const avatar = (await forkedAvatar(this.deps.store, task.projectId, spec, (await this.deps.store.taskPersonUserId(task.id))));
      const own = participant === MAIN_AGENT ? undefined : this.storedAgentAuthorizations(task)[participant];
      const held: Partial<AuthorizationSelection> | undefined = avatar ? avatar.authorization
        : own ?? task.params._authorization as Partial<AuthorizationSelection> | undefined;
      if (authorizationReaches(held, source.projectId, task.projectId)) continue;
      // Each names what to change and who may: the task's Authorization (its
      // main agent's fork is the task's own), the agent's (it named one; left
      // unset, `withForkReach` adds the project), or the Authorizer's.
      const name = JSON.stringify(sourceProject?.name ?? source.projectId);
      throw new ValidationError(avatar
        ? `Add project ${name} to ${JSON.stringify(avatar.name)}’s Authorization to fork ${reference}; whoever manages that Authorizer can`
        : own ? `Add project ${name} to the ${participantLabel(participant)}’s Authorization to fork ${reference}, or leave it unset: it then gets this task’s Authorization plus ${name}`
          : `Add project ${name} to this task’s Authorization to fork ${reference}: its agent reads that conversation as this task (only someone with access to ${name} can add it)`);
    }
  }

  /**
   * The dependency counterpart of `validateAndAuthorizeResumeSources`: a dependency
   * reads another task's outcome, so whoever names one must be able to read
   * that task, judged in its own project. An unknown id is left to the trigger
   * graph check, which reports it when the task is armed.
   */
  private async authorizeDependencies(token: string, params: Record<string, unknown> | undefined): Promise<void> {
    for (const trigger of normalizeTriggers(params)) {
      if (trigger.kind !== 'dependency') continue;
      for (const id of trigger.tasks ?? []) {
        const dependency = (await this.deps.store.taskMetadata(id));
        if (dependency) (await this.requireAsPerson(token, 'get_task', { projectId: dependency.projectId, taskId: id }));
      }
    }
  }

  /**
   * The dependency counterpart of `assertForkSourcesReadable`. An armed task
   * keeps watching the task it waits on, and its agent then usually reads what
   * that task did, so the task's own Authorization — not only whoever armed
   * it — must reach the other project. Refused when the task is armed (Run,
   * queue, saving an armed task), naming the project to add.
   */
  private async assertDependenciesReachable(task: TaskRecord): Promise<void> {
    const organizationId = (await this.deps.store.projectOrganizationAsync(task.projectId)) ?? 'org_personal';
    const held = task.params._authorization as Partial<AuthorizationSelection> | undefined;
    for (const trigger of normalizeTriggers(task.params)) {
      if (trigger.kind !== 'dependency') continue;
      for (const id of trigger.tasks ?? []) {
        const dependency = (await this.deps.store.taskMetadata(id));
        if (!dependency || dependency.projectId === task.projectId) continue;
        const project = (await this.deps.store.getProject(dependency.projectId));
        const reference = dependency.num != null ? `#${dependency.num}` : JSON.stringify(dependency.title);
        if ((project?.organizationId ?? 'org_personal') !== organizationId)
          throw new ValidationError(`${reference} is in another organization; a task can only depend on tasks in this organization`);
        if (authorizationReaches(held, dependency.projectId, task.projectId)) continue;
        throw new ValidationError(`Add project ${JSON.stringify(project?.name ?? dependency.projectId)} to this task’s Authorization to depend on ${reference}`);
      }
    }
  }

  async createTask(
    token: string,
    args: {
      projectId: string;
      title?: string;
      prompt?: string;
      /** Images attached to the initial prompt (references, never inline bytes). */
      images?: ImageRef[];
      /** Files attached to the initial prompt (references, never inline bytes). */
      files?: FileRef[];
      /** Wiki context to inline, as `[[proj:…]]`/`[[org:…]]` references (see TaskParams.wikiContext). */
      wikiContext?: string[];
      workflow?: string;
      base?: string;
      target?: string;
      command?: string;
      branch?: string;
      profiles?: Record<string, string>;
      /** Full task-form field values (SPEC §10.4); takes precedence over the flat fields. */
      params?: ValueMap;
      /** Free-form human notes (cosmetic, UI-only — stored off `params` so they never reach the agent). */
      notes?: string;
      /** Save without starting the workflow (SPEC §10.4 drafts). */
      draft?: boolean;
      /** Job-shaped permission profile for every agent spawned by this workflow. */
      authorizationProfile?: string;
      /** Who the task is for, when it is made on their behalf (a follow-up trigger's fork keeps its source's). */
      createdBy?: PrincipalRef;
      /** Canonical level plus its project-list / organization / global scope. */
      authorization?: AuthorizationSelection;
      /** Act with the creator's own level and scope (their membership), not the
       * project's default: how the console's "Ask" starts a task for its person. */
      ownAuthority?: boolean;
      /** A task without a computer holds back the irreversible capabilities
       * (IRREVERSIBLE_CAPABILITIES); these are the ones its creator keeps. */
      keepIrreversible?: Capability[];
      /** Draft auto-save may preserve an over-broad selection as an explicitly
       * unaccepted attenuated package. `acceptAttenuation` is the user's choice
       * to run with that limited package. */
      allowAttenuation?: boolean;
      /** `true` accepts the limited package for the task and every agent; a
       * list accepts it for those participants (`do` is the task's own). */
      acceptAttenuation?: boolean | string[];
      /** Instead of refusing what the caller cannot grant, hold the task for it:
       * the request goes to whoever can grant it and approval starts the task
       * (a deliberate `draft` is only held, and says whom to ask). How agents create tasks. */
      holdForAuthorization?: boolean;
      /** With holdForAuthorization: whom to ask for what the caller cannot grant
       * (default: the lowest level that can grant it all), and why. */
      authorizationAudience?: string[];
      authorizationReason?: string;
      /** Per-task vault item grants (wiki plans/PLAN-passwords §6): `use-credential:item:…`
       *  / `:tag:…` / `:domain:…` caps layered onto the profile package. */
      credentialGrants?: string[];
      /** Sparse blind-use/plaintext policy overrides for the credentials this
       * task was granted. Missing values inherit organization defaults. */
      credentialPolicies?: VaultTaskPolicyOverrides;
      /** Capabilities the main agent starts with as if approved through
       *  `request_permission`: what a source task's agent was approved for,
       *  carried on (`endedTaskGrants`). The caller must hold each. */
      permissionGrants?: string[];
      /** Total mutually-exclusive attempts to create and queue up front. */
      attempts?: number;
      /** Ordinal priority (index into PRIORITY_NAMES). Part of the creation
       *  payload, so it is applied under `task:create` — see `applyTagPatch`. */
      priority?: number;
      /** Tag names or `a/b` paths, created on demand. Applied under
       *  `task:create` for the same reason as `priority`. */
      tags?: string[];
      assignee?: PrincipalRef;
      delegate?: PrincipalRef;
      confirmationPolicy?: ConfirmationPolicy;
      /** Start from this task template (the project's or its organization's);
       *  every other argument overrides it, `params` field by field. */
      templateId?: string;
      /** The computer quote a person saw (GET …/computer-route): a start that
       * would now cost more is refused (409, with the new quote). Only checked:
       * it never becomes the task's max price (wiki features/compute-routing § Quote). */
      computerQuote?: ComputeQuote;
    },
    receivedAt?: { monoMs: number; wallMs: number },
    /** Platform-internal: the role an Authorizer called in from a route plays
     * (callAvatar). Never taken from a request. */
    internal: { avatarRole?: AvatarRole; person?: string;
      /** A copy's source (continueTask): its max price and who set it, kept by the copy. */
      maxPriceFrom?: { price?: number; setter?: MaxPriceSetter } } = {},
  ): Promise<TaskRecord & { authorizationGap?: AuthorizationGap & { participant?: string };
    authorizationRequest?: { id: string; audience: string[] } }> {
    // `agent_do` is `agent:do` (Gemini cannot write a key with a colon).
    if (args.params) args = { ...args, params: colonAgentKeys(args.params) };
    if (args.templateId) {
      const { templateId, ...plain } = args;
      return this.createTask(token, await this.withTemplate(token, templateId, plain), receivedAt, internal);
    }
    if (args.holdForAuthorization) {
      const { holdForAuthorization: _hold, ...plain } = args;
      try {
        return await this.createTask(token, plain, receivedAt, internal);
      } catch (error) {
        // Nothing is persisted before a grant is refused, so this is the same
        // task saved as a draft, as the console does before it summons someone.
        if (!(error instanceof AuthorizationGrantError) || !error.gap) throw error;
        const { authorizationAudience, authorizationReason, ...task } = plain;
        const held = await this.createTask(token, { ...task, draft: true, allowAttenuation: true }, receivedAt);
        const { summary, summon } = error.gap;
        const participant = (error as { participant?: string }).participant;
        const gap = { ...error.gap, ...(participant ? { participant } : {}) };
        // Asked to run, it runs: what its creator cannot grant is routed at once to
        // whoever can, and approval starts it (task #716). A deliberate draft only says whom to ask.
        if (!plain.draft && (summon || authorizationAudience?.length)) {
          try {
            const asked = await this.requestHeldAuthorization(token, held.id, { audience: authorizationAudience,
              reason: authorizationReason?.trim() || `Grant ${summary} to this task.` });
            return Object.assign((await this.deps.store.getTask(held.id))!, {
              authorizationGap: { ...gap, next: `Waiting for approval from ${asked.audience.join(', ')}: `
                + `you cannot grant ${summary}. Task ${held.id} starts once approved; nothing else to do.` },
              authorizationRequest: { id: asked.requestId, audience: asked.audience } });
          } catch (routing) {
            return Object.assign(held, { authorizationGap: { ...gap, next: `Kept as draft ${held.id}: you cannot grant ${summary}, `
              + `and asking for it failed (${routing instanceof Error ? routing.message : String(routing)}). `
              + `Retry with request_permission and task_id "${held.id}".` } });
          }
        }
        return Object.assign(held, { authorizationGap: { ...gap,
          next: summon
            ? `Kept as draft ${held.id}: you cannot grant ${summary}. Ask ${summon} (or an audience you name) to grant it with `
              + `request_permission and task_id "${held.id}"; it starts once approved.`
            : `Kept as draft ${held.id}: nobody in this organization can grant ${summary}.` } });
      }
    }
    receivedAt ??= (await timingEnabled(this.deps.store)) ? { monoMs: performance.now(), wallMs: Date.now() } : undefined;
    const caller = (await this.require(token, 'create_task', { projectId: args.projectId }));
    if (internal.person) this.calledForPerson.set(caller, internal.person);
    const project = (await this.deps.store.getProject(args.projectId));
    if (!project) throw new NotFoundError(`no project ${args.projectId}`);
    const workflow = args.workflow ?? 'software-dev';
    if (RETIRED_WORKFLOWS.has(workflow)) throw new ValidationError(RETIRED_WORKFLOW_HINT);
    // Honor a per-project version pin (§21d) so a project can hold on a specific
    // version while others take the latest; unpinned → latest.
    const start = this.resolveStart(workflow, (await this.workflowPinFor(args.projectId, workflow)), project.organizationId);
    if (!start) throw new ValidationError(`unknown workflow "${workflow}"`);
    const { manifest, startType } = start;
    // A fork of an Avatar its creator may call acts with the Avatar's
    // authorization, credentials and GitHub account: nobody grants it again
    // (src/platform/avatars.ts). Everything else is granted by the caller.
    const mainAvatar = (await this.assertAvatarSetting(caller, project, args.params ?? {}));
    if (args.params) assertCoordinatorSetting(args.params, workflow);
    // Who decides its requests (wiki features/task-authorizer): checked as it is set.
    if (args.params?.[AUTHORIZER_FIELD] !== undefined && args.params[AUTHORIZER_FIELD] !== null)
      args = { ...args, params: { ...args.params, [AUTHORIZER_FIELD]: await this.assertAuthorizerSetting(token, caller, args.params[AUTHORIZER_FIELD], { projectId: project.id }) } };
    const judge = args.params ? (await this.assertJudgeSetting(project, args.params)) : undefined;
    if (judge && !args.draft) throw new ValidationError('The project’s Authorizer is saved without running: create it with draft: true');
    if (judge && (args.attempts ?? 1) > 1) throw new ValidationError('The project’s Authorizer has no alternate attempts');
    const organizationId = project.organizationId ?? 'org_personal';
    const orgVault = (await this.deps.store.getSettings(`organization:${organizationId}`, 'vault')) ?? {};
    const projectVault = (await this.deps.store.getSettings(project.id, 'vault')) ?? {};
    const vaultDefaults = Object.hasOwn(projectVault, 'credentialGrants') ? projectVault : orgVault;
    const acceptsTaskAttenuation = args.acceptAttenuation === true
      || Array.isArray(args.acceptAttenuation) && args.acceptAttenuation.includes(MAIN_AGENT);
    let authorization: AvatarGrant | EffectiveAuthorization;
    let profileAttenuated = false, missingCredentialGrants: Capability[] = [];
    let credentialPolicies: VaultTaskPolicyOverrides;
    if (mainAvatar) {
      // A fork of an Authorizer its creator may call takes what it asks for — by
      // default all — of the Authorizer's authorization, credentials and GitHub
      // account: nobody grants it again (src/platform/avatars.ts).
      const granted = (await this.avatarGrant(mainAvatar, args.projectId, args.authorization ?? args.authorizationProfile, args.credentialGrants));
      authorization = granted;
      credentialPolicies = granted.credentialPolicies;
    } else {
      const own = args.ownAuthority && !args.authorization && caller.kind !== 'agent'
        ? await this.deps.authorization?.selectionForPrincipal(caller.principal, organizationId) : undefined;
      const requestedAuthorization = args.authorization ?? own ?? args.authorizationProfile ?? (await this.authorizationDefault(project));
      const grantorCaps = (await this.authorizationGrantorCaps(token, caller, requestedAuthorization, organizationId)
        .catch(async (error) => { throw error instanceof CapabilityError && args.authorization
          ? await this.authorizationGap(token, args.projectId, args.authorization, { kind: 'new-task' }, { canLimit: false }) : error; }));
      authorization = this.deps.authorization
        ? (await this.deps.authorization.taskGrant(caller.principal, args.projectId, requestedAuthorization, grantorCaps))
        : { profileId: args.authorizationProfile ?? 'caller', capabilities: caller.caps, attenuated: false } as EffectiveAuthorization;
      profileAttenuated = authorization.attenuated;
      const grants = args.credentialGrants ?? vaultDefaults.credentialGrants as string[] | undefined;
      const ungranted = (await this.applyCredentialGrants(authorization, grants, caller, organizationId));
      // Credentials named explicitly are a gap like an explicit level; inherited
      // defaults are narrowed to the creator, as the default level is.
      missingCredentialGrants = args.credentialGrants === undefined ? [] : ungranted;
      if ((args.authorization && profileAttenuated || missingCredentialGrants.length)
        && !(args.draft && args.allowAttenuation) && !acceptsTaskAttenuation)
        throw await this.authorizationGap(token, args.projectId, args.authorization ?? selectionOf(authorization, args.projectId),
          { kind: 'new-task' }, { credentialGrants: missingCredentialGrants });
      credentialPolicies = await this.credentialPolicyOverrides(
        organizationId, args.credentialPolicies ?? (args.credentialGrants === undefined ? vaultDefaults.credentialPolicies as VaultTaskPolicyOverrides | undefined : undefined), caller.caps, authorization,
      );
    }
    const limited = missingCredentialGrants.length > 0 || profileAttenuated;
    const permissionGrants = [...new Set((args.permissionGrants ?? []).map((capability) => {
      try { return exactCapability(capability); }
      catch (error) { throw new ValidationError(error instanceof Error ? error.message : String(error)); }
    }))];
    for (const capability of permissionGrants) {
      const checked = (await this.authz.check(token, capability, { projectId: project.id, organizationId }));
      if (!checked.ok) throw new CapabilityError(`you cannot grant ${capability}: ${checked.reason ?? 'permission denied'}`);
    }

    this.assertProfilesVisible(args.profiles, project);
    // Task-scope overrides: the form's `params` plus the legacy flat fields.
    const taskOverrides: ValueMap = { ...(args.params ?? {}) };
    // Authority-owned fields are minted below. An API caller may never inject a
    // delegated subject or substitute the task-pinned external account through
    // the otherwise-open workflow params bag.
    stripPlatformMetadata(taskOverrides);
    // Archived is where a task goes once it is finished or put away, never where
    // a new one starts: params copied from a finished task (a continuation, a
    // fork) carry it, and a task born archived waits unseen (andhbhakt.com#5).
    delete taskOverrides.archived;
    for (const [k, v] of Object.entries({ prompt: args.prompt, base: args.base, target: args.target, command: args.command, branch: args.branch })) {
      if (v !== undefined && taskOverrides[k] === undefined) taskOverrides[k] = v;
    }
    // A permanent co-ordinator given no prompt starts with its role as its
    // prompt, shown and editable like any (wiki features/coordinator § Role prompt).
    fillCoordinatorRole(taskOverrides, project);
    // Image attachments ride alongside the prompt but aren't a manifest param, so
    // carry them explicitly (references only — bytes live in the attachment store).
    if (args.images?.length && taskOverrides.images === undefined) taskOverrides.images = args.images;
    if (args.files?.length && taskOverrides.files === undefined) taskOverrides.files = args.files;
    // Wiki context (which pages to inline) isn't a manifest param either; a
    // top-level arg (MCP/API) is folded in like the form sends it via `params`.
    if (args.wikiContext && taskOverrides.wikiContext === undefined) taskOverrides.wikiContext = args.wikiContext;
    // A fork acting for an Authorizer spends from the Authorizer's cards and budget,
    // which its whole family of forks shares (the Authorizer is their budget
    // parent: Store.paymentBudgetFamily); by default it may use all of it.
    const paymentDefaults = mainAvatar ? (await resolvePaymentPolicy(this.deps.store, mainAvatar.projectId, mainAvatar.id))
      : (await resolvePaymentPolicy(this.deps.store, project.id));
    if (taskOverrides.paymentPolicy !== undefined) {
      taskOverrides.paymentPolicy = withPolicyCurrency(taskOverrides.paymentPolicy, paymentDefaults.currency);
      (await validatePaymentPolicy(this.deps.store, project.id, project.organizationId ?? 'org_personal', taskOverrides.paymentPolicy));
      // Within an Authorizer's pool any policy only narrows it.
      if (!mainAvatar && !samePaymentPolicy(taskOverrides.paymentPolicy, paymentDefaults))
        (await this.require(token, 'manage_payments', { projectId: project.id }));
    }
    taskOverrides.paymentPolicy ??= paymentDefaults;
    this.assertBranchParams(taskOverrides);
    (await this.normalizeTaskComputer(project, taskOverrides));
    // A task without a computer holds back the irreversible capabilities its
    // creator does not keep explicitly; its agent asks for one when it needs
    // it (request_permission). Shown in its authorization like any limit.
    let heldBack: Capability[] = [];
    try { heldBack = (await this.computerlessParams(project, taskOverrides)) ? heldBackCapabilities(args.keepIrreversible) : []; }
    catch (error) { throw new ValidationError(error instanceof Error ? error.message : String(error)); }
    if (heldBack.length) authorization = { ...authorization, capabilities: withoutCapabilities(authorization.capabilities, heldBack) };
    // A `resumeFrom` pointer reads another task's conversation — authorize it
    // against that task's project before anything is created.
    // A task an agent creates is reviewed by that agent — itself while it
    // works, a fork of it after (ConfirmLayer.live) — unless it names its own
    // Review route: the project's Task defaults are written for people's tasks.
    if (!args.createdBy && !Object.hasOwn(taskOverrides, 'confirm') && manifest.params.some((field) => field.name === 'confirm')) {
      const review = await this.creatorReview(caller);
      // In another project too (an organization's CEO making a task in one of
      // its projects): its Reviewer is given that project (`withForkReach`),
      // not the task. Only an agent that could not grant it — a token without
      // task:create in its own project — leaves the project's own Review route,
      // rather than refusing the task.
      const reviewer = review?.layers?.[0]?.resumeFrom?.taskId;
      const reviewerProject = reviewer ? (await this.deps.store.getTask(reviewer))?.projectId : undefined;
      if (review && (!reviewerProject || authorizationReaches(selectionOf(authorization, args.projectId), reviewerProject, args.projectId)
        || (await this.authz.check(token, 'task:create', { projectId: reviewerProject, organizationId })).ok))
        taskOverrides.confirm = review as unknown as ValueMap[string];
    }
    (await this.validateAndAuthorizeResumeSources(token, taskOverrides, args.projectId));
    (await this.authorizeDependencies(token, taskOverrides));
    (await this.prepareForkWorld(args.projectId, taskOverrides));
    const promptFiles = (await this.taskPromptFiles(args.projectId, taskOverrides));
    if (promptFiles.length) taskOverrides.files = promptFiles;
    const resolved = await this.resolveTaskParams(manifest, project, taskOverrides);
    // Agents called in with `@` are not manifest fields; their specs ride in params.
    const agentValues: ValueMap = { ...resolved, ...calledAgentFields(taskOverrides) };
    const selectedAvatars = (await this.validateTaskAgents(caller, project, manifest, agentValues, undefined, internal.avatarRole));
    for (const { avatar } of selectedAvatars) {
      if (avatar.credentialPolicies) Object.assign(credentialPolicies, avatar.credentialPolicies);
    }
    // Validate any repository selection after resolution so this sees the exact
    // effective list the world will. An empty list is a supported zero-repo run.
    if (!args.draft) (await this.assertRepositoriesValid(manifest, project, resolved));
    if (!args.draft) (await this.assertTargetsExist(project, resolved, taskOverrides._forkWorld));
    // Started with the quote its person saw: not if it now costs more. An
    // estimate only: the task's max price is whatever its Computer sets.
    const ownComputer = normalizeComputer(taskOverrides.computer);
    const quote = readQuote(args.computerQuote);
    if (!args.draft && quote)
      (await assertQuote(this.routeDeps(), project, applyComputer(await this.deps.store.effectiveProjectConfig(project), ownComputer), quote));
    const priceBy = maxPriceSetter(internal.maxPriceFrom, ownComputer?.maxPriceMicrosPerHour, await this.priceSetter(caller));

    // A title given is manual: nothing renames it. Without one the task is
    // named automatically, as the console's title field showed it.
    // One with `{{…}}` on a task an event starts is how it titles each run, and
    // the task gets another name (taskNaming).
    const naming = taskNaming(givenTaskTitle(args.title), { ...resolved, coordinator: taskOverrides.coordinator,
      template: taskOverrides.template, triggers: taskOverrides.triggers }, undefined, (await this.titleForkSource(taskOverrides)));
    const { title } = naming;
    if (naming.triggers) taskOverrides.triggers = naming.triggers as unknown as ValueMap[string];
    const rolePrompt = coordinatorRoleMarker(taskOverrides, String(taskOverrides.prompt ?? resolved.prompt ?? ''));
    const createdBy = args.createdBy ?? (await this.taskCreator(caller, project.id));
    const principal = mainAvatar ? avatarPrincipal(mainAvatar.id) : caller.principal;
    const calledFor = this.calledFor(principal, (await this.humanBehind(caller)));
    const createdVia = await this.creationCredential(caller);
    // Pin the connected account when the task is created. Switching the user's
    // active account later must not silently change an existing task's commit or
    // pull-request actor.
    const avatarGithubAccountId = selectedAvatars.find(({ role }) => role === 'do')?.avatar.githubAccountId;
    const newAccount = avatarGithubAccountId ? { githubAccountId: avatarGithubAccountId } : (await this.newTaskGithubAccount(caller));
    const githubAccountId = newAccount.githubAccountId;
    // Human routing belongs to each workflow confirm layer. Keep accepting the
    // old task-level policy only for API/backward compatibility; the UI never
    // creates one and new workflows publish their current audience with the wait.
    const confirmationPolicy = args.confirmationPolicy;
    if (Object.hasOwn(taskOverrides, 'followUpTriggers'))
      taskOverrides.followUpTriggers = (await this.checkedFollowUpTriggers(taskOverrides.followUpTriggers, project.id)) as unknown as ValueMap[string];
    // A repeatable "series" (Model A) — forced on by a cron/recurring trigger.
    const repeatable = !!taskOverrides.repeatable || forcesRepeatable(normalizeTriggers(taskOverrides));
    // Persist only the task's OWN overrides (sparse), not the resolved snapshot.
    // A baked snapshot would freeze inherited values, so later changes to the
    // project/global defaults could never reach an unqueued task. Keeping the
    // task sparse means it re-resolves against the live defaults when it's
    // finally queued (createTask below for immediate start, queueTask for drafts).
    // Resolution may await external policy. Do not persist a task prepared
    // against an organization that changed while we were awaiting it.
    let { task, delegation } = await this.deps.store.transaction(async () => {
      await this.require(token, 'create_task', { projectId: args.projectId });
      // A transfer waits for this task, or this check sees it moved.
      await this.deps.store.lockProjectRow(project.id, 'key share');
      if ((await this.deps.store.getProject(project.id))?.organizationId !== project.organizationId)
        throw new ValidationError('Project moved while preparing this task. Reload and retry.');
      let task = (await this.deps.store.createTask({
        projectId: args.projectId,
        title,
        titleManual: naming.manual,
        workflow,
        workflowVersion: manifest.version,
        params: {
          ...taskOverrides,
          prompt: String(taskOverrides.prompt ?? resolved.prompt ?? ''),
          // Once an immediate task is queued, branch policy is execution state,
          // not an inheritable form default. Persist the exact pair provisioning
          // receives so recovery/fork/retarget paths cannot reconstruct a
          // different base from changed project settings.
          ...(!args.draft && typeof resolved.base === 'string' && resolved.base ? { base: resolved.base } : {}),
          ...(!args.draft && typeof resolved.target === 'string' && resolved.target ? { target: resolved.target } : {}),
          ...(!args.draft && resolved.repoBranches ? { repoBranches: resolved.repoBranches } : {}),
          [REPOSITORY_BRANCHES_RESOLVED_PARAM]: true,
          [TARGET_CHOSEN_PARAM]: resolved[TARGET_CHOSEN_PARAM] === true,
          profiles: args.profiles,
          draft: !!args.draft,
          _authorization: { ...authorization, profileAttenuated, principal, ...calledFor, credentialPolicies,
            ...(heldBack.length ? { heldBack } : {}),
            ...(missingCredentialGrants.length ? { missingCredentialGrants } : {}),
            ...(limited ? { attenuationAccepted: acceptsTaskAttenuation } : {}) },
          ...(githubAccountId ? { _githubAccountId: githubAccountId } : {}),
          ...(internal.avatarRole ? { _avatarRole: internal.avatarRole } : {}),
          ...(priceBy ? { [MAX_PRICE_BY_PARAM]: priceBy } : {}),
          ...(rolePrompt ? { [ROLE_PROMPT_PARAM]: rolePrompt } : {}),
          ...(repeatable ? { repeatable: true } : {}),
        },
        confirmer: (() => {
          const field = manifest.params.find((f) => f.type === 'confirmer');
          return field ? resolved[field.name] : undefined;
        })(),
        createdBy,
        ...(createdVia ? { createdVia } : {}),
        assignee: args.assignee,
        delegate: args.delegate,
        confirmationPolicy,
      }));
      // A budget above the defaults is given from the creator's approval budget
      // when it is limited (wiki features/approval-budgets § Top-ups).
      const ownPolicy = taskOverrides.paymentPolicy as PaymentPolicy | undefined;
      if (!mainAvatar && ownPolicy && !samePaymentPolicy(ownPolicy, paymentDefaults))
        await this.budgets().budgetEdited(project.organizationId ?? 'org_personal', task, paymentDefaults.budget, ownPolicy.budget ?? null,
          ownPolicy.currency ?? paymentDefaults.currency, decidingPrincipal(caller), async () => {});
      const authorizationScope = authorization as typeof authorization & {
        scope?: 'projects' | 'organization' | 'global'; projectIds?: string[]; organizationId?: string;
      };
      // A fork acting for an Avatar acts as the Avatar, not as its forker.
      const delegation = mainAvatar ? undefined : (await this.delegateTaskHuman(token, caller, {
        taskId: task.id,
        projectId: authorizationScope.scope ? undefined : task.projectId,
        projectIds: authorizationScope.scope === 'projects' ? authorizationScope.projectIds : undefined,
        organizationId: authorizationScope.scope === 'global' ? undefined
          : (authorizationScope.organizationId ?? project.organizationId),
        externalIdentities: githubAccountId ? { githubAccountId } : undefined,
        githubAccountChosenByPerson: newAccount.chosenByPerson,
      }));
      if (delegation) {
        (await this.deps.store.updateTaskParams(task.id, {
          ...task.params,
          _authorization: { ...(task.params._authorization as object), delegationId: delegation.id },
        }));
        task = (await this.deps.store.getTask(task.id))!;
      }
      (await this.persistTaskCredentialPolicies(task));
      (await new PermissionRequests(this.deps.store, organizationId).grant({ taskId: task.id, projectId: task.projectId,
        role: MAIN_AGENT, capabilities: permissionGrants, by: caller.principal }));
      // Every other agent's own authority, attenuated against the creator like
      // the task's. Inside the transaction: a refusal leaves no task behind.
      const { specs, fromDefaults } = this.agentSpecsOf(manifest, agentValues, taskOverrides);
      const agents = (await this.nextAgentAuthorizations(token, caller, task, specs, {
        mayAttenuate: !!(args.draft && args.allowAttenuation), accept: args.acceptAttenuation, fromDefaults,
      }));
      if (Object.keys(agents).length) {
        (await this.deps.store.patchTaskParams(task.id, { _agentAuthorization: agents }));
        task = (await this.deps.store.getTask(task.id))!;
      }
      if (!args.draft) (await this.assertForkSourcesReadable(task, specs));
      (await this.pinForkFiles(task.id, taskOverrides));

      return { task, delegation };
    });
    // Advisory only: GitHub is an external policy authority, so this can become
    // stale and is always revalidated at Merge. Still, catching the common
    // missing-reviewer setup at queue time is much kinder than discovering it
    // after CI. Never turn the observation into a krmax capability or reject the
    // task—the creator may intentionally arrange the reviewer later. Its live
    // GitHub calls run alongside the workflow start, not before it (LT-16).
    const mergePreflight = async () => {
      if (!args.draft && String(resolved.remote ?? 'none') === 'pr'
        && createdBy?.kind === 'user' && this.deps.githubApp) {
        const wikiRepository = (await this.deps.store.projectWiki(project.id))?.repository;
        const slugs = [...new Set([
          ...(await this.deps.store.listProjectRepositories(project.id))
            .map((linked) => `${linked.repository.owner}/${linked.repository.name}`),
          ...(wikiRepository ? [`${wikiRepository.owner}/${wikiRepository.name}`] : []),
        ])];
        const accountId = githubAccountId;
        const creatorCanMerge = Boolean(accountId && slugs.length && (await Promise.all(slugs.map((slug) =>
          this.deps.githubApp!.repositoryPermission(createdBy.userId, slug, accountId).catch(() => undefined))))
          .every((permission) => permission?.canMerge));
        if (!creatorCanMerge && slugs.length) {
          const confirmer = manifest.params.find((field) => field.type === 'confirmer');
          const layers = confirmer ? confirmLayersOf(resolved[confirmer.name] as any) : [];
          const routedUsers = [...new Set((await __asyncCollections.flatMap(layers.filter((layer) => layer.kind === 'human'), async (layer) => (await this.deps.store.humanAudience(task.id, layer.audience)))))];
          let routedEligible = false;
          for (const userId of routedUsers) {
            const reviewerAccount = (await this.deps.githubApp.activeUserAccountId(userId));
            if (!reviewerAccount) continue;
            const permissions = await Promise.all(slugs.map((slug) =>
              this.deps.githubApp!.repositoryPermission(userId, slug, reviewerAccount).catch(() => undefined)));
            if (permissions.every((permission) => permission?.canMerge)) { routedEligible = true; break; }
          }
          if (!routedEligible) {
            const warning = 'The task creator cannot merge every GitHub repository and no selected human Review step currently routes to a connected person who can. The task may proceed, but it will stop at Merge for an eligible human.';
            // Nothing is journaled for a creation undone meanwhile.
            if ((await this.deps.store.appendEventIfTaskExists({ taskId: task.id, type: 'github.merge.preflight-warning', ts: Date.now(),
              payload: { warning, repositories: slugs } })) === undefined) return;
            (task as TaskRecord & { warnings?: string[] }).warnings = [warning];
          }
        }
      }
    };
    if (!args.draft) {
      try { (await this.assertHumanRoutes(task, manifest, resolved)); }
      catch (error) { (await this.deps.store.deleteTask(task.id)); throw error; }
    }
    // Awaited only where the created task is returned, for its `warnings`.
    const preflight = mergePreflight().catch(() => { /* advisory: never fails the create */ });
    // Cosmetic human notes live in a dedicated column, never in `params`, so they
    // are structurally incapable of reaching the agent (SPEC §10). Persist them the
    // same way whether the task is queued now or saved as a draft.
    if (typeof args.notes === 'string') {
      (await this.deps.store.setTaskNotes(task.id, args.notes));
      task.notes = args.notes || undefined;
    }
    // Organizational metadata supplied WITH the create, applied here under the
    // caller's `task:create` rather than as follow-up `task:edit` calls. Both
    // are set before the task can be queued, so a created task is never briefly
    // visible without the priority/tags it was asked for.
    if (args.priority) (await this.deps.store.setTaskPriority(task.id, args.priority));
    if (args.tags?.length) (await this.applyTagPatch(task.id, task.projectId, { add: args.tags }));
    // Materialize up-front alternates before the first workflow can start. Draft
    // creation keeps all of them editable; immediate creation queues all of them.
    const createdAlternates: TaskRecord[] = [];
    const attemptCount = Math.max(1, Math.min(8, Math.floor(args.attempts ?? 1)));
    if (repeatable && attemptCount > 1) {
      (await this.deps.store.deleteTask(task.id));
      throw new Error('repeatable task templates cannot have alternate attempts; each spawned run is already a separate execution');
    }
    if (!repeatable) {
      // Keep declarative triggers for up-front siblings: queueing a triggered
      // attempt means arming it alongside the others, never starting it early.
      const { triggerState: _triggerState, repeatable: _repeatable, runOf: _runOf,
        archived: _archived, draft: _draft, ...copied } = task.params;
      for (let n = 1; n < attemptCount; n++) {
        let alt = (await this.deps.store.createTask({ projectId: task.projectId, listId: task.listId, title: task.title, titleManual: task.titleManual,
          workflow: task.workflow, workflowVersion: task.workflowVersion, params: { ...copied, draft: true, archived: false },
          parentTaskId: task.parentTaskId, intentId: task.intentId, createdBy: task.createdBy,
          ...(task.createdVia ? { createdVia: task.createdVia } : {}),
          assignee: task.assignee, delegate: task.delegate, confirmationPolicy: task.confirmationPolicy }));
        if (delegation) {
          const alternateDelegation = (await this.deps.tokens.deriveHumanDelegation(delegation.id, {
            taskId: alt.id, projectId: delegation.projectId, projectIds: delegation.projectIds,
            organizationId: delegation.organizationId,
          }));
          (await this.deps.store.updateTaskParams(alt.id, { ...alt.params,
            _authorization: { ...(alt.params._authorization as object), delegationId: alternateDelegation.id } }));
          alt = (await this.deps.store.getTask(alt.id))!;
        }
        const agentAuthorizations = (await this.inheritAgentDelegations(task, alt.id, alt.projectId));
        if (agentAuthorizations) {
          (await this.deps.store.patchTaskParams(alt.id, { _agentAuthorization: agentAuthorizations }));
          alt = (await this.deps.store.getTask(alt.id))!;
        }
        (await this.persistTaskCredentialPolicies(alt));
        if (task.notes) (await this.deps.store.setTaskNotes(alt.id, task.notes));
        createdAlternates.push(alt);
      }
    }
    const undoCreation = async () => {
      for (const alt of [...createdAlternates].reverse()) (await this.deps.store.deleteTask(alt.id));
      (await this.deps.store.deleteTask(task.id));
    };
    const queueCreatedAlternates = async () => Promise.all(createdAlternates.map(async (alternate) => {
      try {
        await this.queueTask(token, alternate.id);
      } catch (e) {
        // The principal is already durable and cannot be rolled back. Preserve a
        // failed sibling as a draft and leave an actionable audit event instead of
        // falsely reporting that the entire logical task was never created.
        (await this.deps.store.appendEvent({
          taskId: alternate.id,
          type: 'attempt.queue-failed',
          ts: Date.now(),
          payload: { error: e instanceof Error ? e.message : String(e) },
        }));
      }
    }));
    // The project's Authorizer decides from now on, if whoever made it may set
    // the project's routes and gave it all it asks for (src/platform/judge.ts).
    if (judge) await recordJudge(this.deps.store, task.projectId, task, judgeAuthorized(task) && (await this.maySetRoutes(token, task.projectId)));
    // Approving, it becomes the Authorizer of new tasks in its scope (wiki features/task-authorizer § Migration).
    if (judge) await this.adoptActiveJudge(task.projectId, task.id);
    // A fork, however it was made (Fork from here, the task form), starts from its source's Notes.
    (await this.copyForkSourceNotes(token, task));
    if (args.draft) return task; // stored but not queued

    // A repeatable series never runs its own workflow — it spawns run records.
    // With no trigger, spawn its first run now so it isn't inert; with a trigger,
    // it arms below (each fire spawns a run — see fireTriggeredTask/'clone').
    if (task.params.repeatable && !hasActiveTriggers(task.params)) {
      await this.spawnRun(token, task.id);
      return (await this.deps.store.getTask(task.id))!;
    }

    // Triggered tasks are stored-not-started and *armed* (SPEC §3.3): the
    // dispatcher starts them when a trigger fires. This is generic and
    // workflow-agnostic — a trigger gates *when* the workflow starts, not what
    // it does, so it applies to any task with any workflow.
    if (hasActiveTriggers(task.params)) {
      let armed: TaskRecord;
      try {
        armed = (await this.armStoredTask(task.id));
        await queueCreatedAlternates();
        if (typeof args.notes === 'string') armed.notes = args.notes || undefined;
      } catch (e) {
        (await undoCreation()); // undo the whole logical task on an invalid trigger
        throw e;
      }
      // Installed; a run that fails to start leaves it installed, to run again.
      if (runsOnInstall(armed.params)) await this.spawnRun(token, armed.id);
      return armed;
    }

    const input = assembleTaskInput(manifest, resolved, {
      taskId: task.id,
      projectId: args.projectId,
      title,
      project: (await this.deps.store.effectiveProjectConfig(project)),
    });
    input.createdAt = task.createdAt;
    input.workflow = workflow;
    withCoordinator(input, task.params);
    input.grant = authorization.capabilities;
    input.grantPrincipal = mainAvatar ? avatarPrincipal(mainAvatar.id) : caller.principal;
    input.delegationId = delegation?.id;
    input.authorizationProfile = authorization.profileId;
    input.resolveAgentEnabled = RESOLVE_AGENT_ENABLED;
    if (await featureEnabled(this.deps.store, project.organizationId, CONCURRENT_AGENTS_FLAG)) input.concurrentAgents = true;
    input.intentId = task.intentId ?? task.id;
    if (args.profiles) input.profiles = args.profiles;
    const initialImages = taskOverrides.images as ImageRef[] | undefined;
    if (initialImages?.length) input.images = initialImages;
    const initialFiles = taskOverrides.files as FileRef[] | undefined;
    if (initialFiles?.length) input.files = initialFiles;

    const requestTiming = (await installationTiming(this.deps.store, { taskId: task.id, requestIds: [`${task.id}:m0`] }, async row => {
      (await this.deps.store.appendEvent({ taskId: task.id, type: 'timing', ts: row.wallMs, payload: { ...row } }));
    }));
    (await requestTiming.mark('request.received', { requestId: `${task.id}:m0` }, receivedAt));
    const dispatchEnd = (await requestTiming.start('workflow.dispatch'));
    // Pin the execution to the manifest version stamped on the task (§21b), so a
    // later version upgrade only affects new tasks, never this running one.
    // Bounded + compensated: if the engine won't accept it (wedged/unreachable),
    // delete the row we just wrote so it can't linger as an orphan stuck at
    // "setup", and surface a real error instead of hanging.
    try {
      await withTimeout(
        this.deps.client.workflow.start(startType, { taskQueue: this.deps.taskQueue, workflowId: task.id, workflowTaskTimeout: TASK_WORKFLOW_TASK_TIMEOUT, args: [input] }),
        START_TIMEOUT_MS,
      );
    } catch (e) {
      (await undoCreation());
      throw new Error(
        `Could not start "${title}": the durable engine didn't accept the task (${e instanceof Error ? e.message : String(e)}). ` +
          `Nothing was queued — check that Temporal is healthy and try again.`,
      );
    }
    (await dispatchEnd());
    (await this.saveAgentSnapshot(task.id, manifest, input));
    (await this.armer?.armFollowUps?.(task));
    // Waited for only briefly (#396 review item 10): a hung GitHub must not hold
    // the create until the client times out and retries it into a duplicate.
    // A later answer is still journaled; only `warnings` misses it.
    let preflightWait: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([preflight, new Promise<void>((resolve) => { preflightWait = setTimeout(resolve, PREFLIGHT_WAIT_MS); })]);
    clearTimeout(preflightWait);
    // These attempts were explicitly requested as part of creation, so start all
    // of them. addAttempt() remains intentionally different: it creates one draft
    // for inspection/editing and never queues it implicitly.
    await queueCreatedAlternates();
    return task;
  }

  /**
   * Resolve a task's effective field values from its own overrides layered over
   * the CURRENT project + global defaults (SPEC §10.4 overlay). Shared by task
   * creation and draft queueing so both pick up the live defaults, and so an
   * unqueued task inherits any default change made after it was saved. A task
   * that has started passes `started`, what its first run started with
   * (startLayer): it sits between its own values and the defaults, so a later
   * run of it keeps what it inherited then (wiki features/task-parameters).
   */
  private async resolveTaskParams(manifest: WorkflowManifest, project: Project, taskOverrides: ValueMap, started?: ValueMap): Promise<ValueMap> {
    const getSettings = async (s: string, w: string) => (await this.deps.store.getSettings(s, w));
    const projectVals = (await projectSettingsFor(getSettings, project, manifest.name));
    const globalVals = (await globalSettingsFor(getSettings, manifest.name, project.organizationId));
    // One chain for every task: its own values, then (once it has started) what
    // its first run started with, then the project's, then the organization's.
    const layers: (ValueMap | undefined)[] = [taskOverrides, ...(started ? [started] : []), projectVals, globalVals];
    const resolved = resolveParamsLayers(manifest, layers);
    // The Computer's defaults are the execution policy (already in the project's
    // effective config); only the task's own override is a param. A legacy
    // `worldProvider` param (older drafts and API callers) is its provider.
    const computer = (await this.taskComputer(project, taskOverrides));
    if (computer) resolved.computer = computer;
    else delete resolved.computer;
    // `none` means a completed merge may remain only in its local world. That is
    // a valid self-hosted choice, but never a valid outcome for a disposable
    // hosted GitHub world. Coerce legacy settings rows here so every newly
    // started task in an existing hosted project gets the new PR contract. An
    // already-running Temporal execution keeps its recorded input unchanged.
    // Repositories tavya hosts have no pull requests: they land by push, as
    // effectiveProjectConfig says, whatever a layer above names — this value
    // overwrites the input's project policy (tavya-error 5b7a123b7e52ac15).
    if (this.deps.hosted && landsByPushOnTavya(effectiveRepos(resolved, project.config)))
      resolved.remote = 'push';
    else if (this.deps.hosted && (resolved.remote === undefined || resolved.remote === 'none'))
      resolved.remote = 'pr';
    (await this.materializeUnifiedAgents(resolved, project));
    (await this.pinIncludedModelDefaults(manifest, resolved, project));
    (await this.askEffort(resolved, layers, project));

    // Auto-detect the repo's branch policy when base/target weren't set anywhere,
    // instead of guessing "main" (which would make hosted task views disagree
    // with the enrolled repository policy used later during provisioning).
    const firstSet = (name: string) => layers.map((l) => l?.[name]).find((v) => v !== undefined && v !== null && v !== '');
    const explicitBase = firstSet('base');
    const explicitTarget = firstSet('target');
    const repo0 = effectiveRepos(resolved, project.config)[0];
    const own = typeof taskOverrides.target === 'string' && taskOverrides.target.trim() ? taskOverrides.target.trim() : undefined;
    const inheritedTarget = layers.slice(1).map((l) => l?.target).find((v) => typeof v === 'string' && v !== '') as string | undefined;
    let repoDefaults: Awaited<ReturnType<typeof repositoryBranchDefaults>>;
    if (repo0 && (!explicitBase || !explicitTarget || (own && !inheritedTarget))) {
      repoDefaults = await repositoryBranchDefaults(this.deps.store, project, repo0);
      if (repoDefaults) {
        if (!explicitBase) resolved.base = repoDefaults.base;
        if (!explicitTarget) resolved.target = repoDefaults.target;
      }
    }
    applyRepoBranches(resolved, layers, effectiveRepos(resolved, project.config));
    // Whether the common target is this task's own choice, applied to every
    // repository that has no target of its own, or a name it merely inherits.
    // A per-repository map that sets the common pair from its first entry
    // replaces it with that repository's own choice.
    resolved[TARGET_CHOSEN_PARAM] = resolved.target === own
      && targetChosen(own, inheritedTarget ?? repoDefaults?.target, forkSourceLanding(taskOverrides._forkWorld as ForkWorldSource | undefined));
    return resolved;
  }

  /** Resolve one full-form field without materializing agents or probing repository
   * defaults. Used by sparse reset handling, where only the inherited value matters. */
  private async resolveTaskField(manifest: WorkflowManifest, project: Project, taskOverrides: ValueMap, field: string): Promise<unknown> {
    const getSettings = async (scope: string, workflow: string) => (await this.deps.store.getSettings(scope, workflow));
    return resolveParamsLayers(manifest, [
      taskOverrides,
      (await projectSettingsFor(getSettings, project, manifest.name)),
      (await globalSettingsFor(getSettings, manifest.name, project.organizationId)),
    ])[field];
  }

  /** Turn the compact Agent setting into concrete per-role input. Profile defaults
   * live outside parameter settings, so this final materialization must happen
   * after the parameter overlays have selected the child scope's form shape. */
  private async materializeUnifiedAgents(resolved: ValueMap, project: Project): Promise<void> {
    if (resolved.separateAgents !== false) return;
    let spec = resolved['agent:do'] as AgentSpec | undefined;
    if (!spec?.provider) {
      const resumeFrom = spec?.resumeFrom;
      const { profile } = await this.defaultAgent('do', project);
      const provider = (profile?.provider ?? this.deps.defaultAgentProvider ?? defaultProvider().provider) as Provider;
      const model = profile?.model ?? defaultModel(provider);
      const effort = profile?.effort ?? defaultEffort(provider);
      spec = {
        provider,
        ...(model ? { model } : {}),
        ...(effort ? { effort: effort as AgentSpec['effort'] } : {}),
        ...(resumeFrom ? { resumeFrom } : {}),
        ...(profile?.mcpConnections !== undefined ? { mcpConnections: profile.mcpConnections } : {}),
      };
    }
    resolved['agent:do'] = spec;
    const { resumeFrom: _resumeFrom, ...shared } = spec;
    resolved['agent:merge'] = shared;
    if (RESOLVE_AGENT_ENABLED) resolved['agent:resolve'] = shared;
  }

  /** The role's default agent in `project`: its Task default, or the included
   * model when the organization can't run that (wiki features/included-model § Default). */
  private defaultAgent(role: string, project: Project) {
    return defaultAgentProfile({ store: this.deps.store, hosted: this.deps.hosted === true, broker: this.deps.broker,
      configHomes: this.deps.configHomes }, role, { organizationId: project.organizationId ?? 'org_personal', projectId: project.id },
    (this.deps.defaultAgentProvider ?? defaultProvider().provider) as Provider);
  }

  /** A role that inherits a default its organization can't run is pinned to the
   * included model at queue, so the run never waits for a login nobody chose,
   * and a login connected later does not switch a running task's model. */
  private async pinIncludedModelDefaults(manifest: WorkflowManifest, resolved: ValueMap, project: Project): Promise<void> {
    for (const field of manifest.params) {
      if (field.type !== 'agent' || !field.role) continue;
      const spec = resolved[field.name] as AgentSpec | undefined;
      if (spec?.provider) continue;
      const { profile, included } = await this.defaultAgent(field.role, project);
      if (!included || !profile) continue;
      resolved[field.name] = {
        ...spec,
        provider: profile.provider,
        ...(profile.model ? { model: profile.model } : {}),
        ...(profile.effort ? { effort: profile.effort } : {}),
        ...(spec?.mcpConnections === undefined && profile.mcpConnections !== undefined ? { mcpConnections: profile.mcpConnections } : {}),
      };
    }
  }

  /**
   * A task without a computer (an Ask) thinks at low effort unless a layer of
   * its own parameters chose one: an Ask is a few platform calls, and its
   * default model's effort is set for coding (the included model's is max),
   * which made Asks slow and dear (wiki features/computerless-tasks § What an
   * Ask costs). An inherited agent is pinned here, as the task form would.
   */
  private async askEffort(resolved: ValueMap, layers: (ValueMap | undefined)[], project: Project): Promise<void> {
    if (!isComputerless((resolved.computer as { provider?: string } | undefined)?.provider)) return;
    if (layers.some((layer) => (layer?.['agent:do'] as AgentSpec | undefined)?.effort)) return;
    let spec = resolved['agent:do'] as AgentSpec | undefined;
    if (!spec?.provider) {
      const { profile } = await this.defaultAgent('do', project);
      const provider = (profile?.provider ?? this.deps.defaultAgentProvider ?? defaultProvider().provider) as Provider;
      const model = profile?.model ?? defaultModel(provider);
      spec = { ...spec, provider, ...(model ? { model } : {}),
        ...(spec?.mcpConnections === undefined && profile?.mcpConnections !== undefined ? { mcpConnections: profile.mcpConnections } : {}) };
    }
    resolved['agent:do'] = { ...spec, effort: 'low' };
  }

  /** Capture the exact provider/model/effort selection that the activity runtime
   * will use for every declared agent role. This is execution metadata, kept in
   * KV rather than task params: task params remain sparse/inheritable until queue,
   * while a queued task's UI and audit trail stay pinned to what actually ran. */
  private async effectiveAgents(manifest: WorkflowManifest, input: TaskInput): Promise<Record<string, AgentSpec>> {
    const resolver = new ProfileResolver(this.deps.store, this.deps.defaultAgentProvider ?? defaultProvider().provider);
    const out: Record<string, AgentSpec> = {};
    const seen = new Set<string>();
    for (const field of manifest.params) {
      if (field.type !== 'agent' || !field.role || seen.has(field.role)) continue;
      seen.add(field.role);
      const role = field.role as AgentRole;
      const selected = input.agents?.[role];
      const base = (await resolver.resolve(role, input.profiles, undefined, input.projectId));
      // As the turn resolves it (core.ts turnProfile): a fork naming no model runs on its source's.
      const own = selected?.resumeFrom?.taskId && !selected.model
        ? inheritForkAgent(selected, await forkSourceRan(this.deps.store, selected.resumeFrom, role)) : selected;
      const profile = applyAgentSpec(base, own);
      out[role] = {
        provider: profile.provider,
        ...(profile.model ? { model: profile.model } : {}),
        ...(profile.effort ? { effort: profile.effort } : {}),
        ...(profile.mcpConnections !== undefined ? { mcpConnections: profile.mcpConnections } : {}),
        ...(selected?.resumeFrom ? { resumeFrom: selected.resumeFrom } : {}),
      };
    }
    return out;
  }

  private async saveAgentSnapshot(taskId: string, manifest: WorkflowManifest, input: TaskInput): Promise<void> {
    const agents = (await this.effectiveAgents(manifest, input));
    if (Object.keys(agents).length) (await this.deps.store.kvSet(agentSnapshotKey(taskId), JSON.stringify(agents)));
    // Every field as the task's first run starts with it: what its later runs
    // keep (startLayer) and its Parameters show (effectiveTaskParams). Written
    // once; a later run of it never replaces it.
    (await this.deps.store.claimTaskStart(taskId, inputParamValues(manifest, input), 'start'));
  }

  private async readAgentSnapshot(taskId: string): Promise<Record<string, AgentSpec> | undefined> {
    const raw = (await this.deps.store.kvGet(agentSnapshotKey(taskId)));
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  /** `_discardProgress` is serialized into one accepted start only. Keeping it on
   * the record would make a later cancellation recovery delete the new work. */
  private async consumeDiscardProgress(taskId: string): Promise<void> {
    const task = (await this.deps.store.getTask(taskId));
    if (!task?.params._discardProgress) return;
    const { _discardProgress: _used, ...params } = task.params as Record<string, unknown>;
    (await this.deps.store.updateTaskParams(taskId, params as any));
  }

  /** Keep the execution snapshot aligned with a workflow-accepted in-flight
   * agent retune. Rejected fields never reach here, so the stored display cannot
   * claim a change that the running workflow refused. */
  private async updateAgentSnapshot(taskId: string, patch: Record<string, unknown>, applied: string[]): Promise<void> {
    const agents = (await this.readAgentSnapshot(taskId));
    if (!agents) return; // legacy task: the UI still has the stored-override fallback
    let changed = false;
    for (const name of applied) {
      if (!name.startsWith('agent:')) continue;
      const role = name.slice('agent:'.length);
      const raw = patch[name];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const incoming = raw as Partial<AgentSpec>;
      const current = agents[role];
      if (!current) continue;
      const provider = incoming.provider ?? current.provider;
      const providerChanged = provider !== current.provider;
      const model = incoming.model ?? (providerChanged ? defaultModel(provider) : current.model);
      const effort = incoming.effort ?? (providerChanged ? undefined : current.effort);
      agents[role] = {
        provider,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(!providerChanged && current.resumeFrom ? { resumeFrom: current.resumeFrom } : {}),
        ...(incoming.resumeFrom ? { resumeFrom: incoming.resumeFrom } : {}),
      };
      changed = true;
    }
    if (changed) (await this.deps.store.kvSet(agentSnapshotKey(taskId), JSON.stringify(agents)));
  }

  /** Resolve a workflow's start type + manifest via the manager (installed) or built-ins. */
  private resolveStart(workflow: string, version?: string, organizationId = 'org_personal'): StartResolution | undefined {
    return this.deps.workflows?.resolveStart(workflow, version, organizationId) ?? bundledStart(workflow, version);
  }

  private pinKey(projectId: string, workflow: string): string {
    return `wfpin:${projectId}:${workflow}`;
  }

  /** The version a project pins `workflow` to, or undefined for latest. */
  private async workflowPinFor(projectId: string, workflow: string): Promise<string | undefined> {
    const v = (await this.deps.store.kvGet(this.pinKey(projectId, workflow)));
    return v || undefined;
  }

  /** Pin a project to a version of a workflow for new tasks (§21d); empty clears to latest. */
  async pinWorkflow(token: string, args: { projectId: string; workflow: string; version?: string }): Promise<{ workflow: string; version: string }> {
    const project = (await this.deps.store.getProject(args.projectId));
    if (!project) throw new NotFoundError(`no project ${args.projectId}`);
    (await this.require(token, 'edit_workflow', { projectId: args.projectId, organizationId: project.organizationId }));
    if (!this.resolveStart(args.workflow, args.version && args.version !== 'latest' ? args.version : undefined, project.organizationId))
      throw new Error(`workflow "${args.workflow}" is not available to this organization`);
    const v = args.version && args.version !== 'latest' ? args.version : '';
    (await this.deps.store.kvSet(this.pinKey(args.projectId, args.workflow), v));
    return { workflow: args.workflow, version: v || 'latest' };
  }

  /** The version each installed/built-in workflow is pinned to for a project (else 'latest'). */
  async workflowPins(token: string, projectId: string): Promise<Record<string, string>> {
    const project = (await this.deps.store.getProject(projectId));
    if (!project) throw new NotFoundError(`no project ${projectId}`);
    (await this.require(token, 'list_workflows', { projectId, organizationId: project.organizationId }));
    const out: Record<string, string> = {};
    for (const w of this.deps.workflows?.list(project.organizationId) ?? []) out[w.name] = (await this.workflowPinFor(projectId, w.name)) ?? 'latest';
    return out;
  }

  /**
   * Resolve a stored task into the (startType, TaskInput) needed to launch its
   * workflow. Shared by draft queueing and trigger firing so both re-resolve
   * against the CURRENT project/global defaults and pin the stamped version.
   * Meta fields (profiles/draft/archived/triggers) aren't workflow overrides.
   */
  private async buildStart(task: TaskRecord, migrateToLatest = false, caller?: ScopedToken): Promise<{ startType: string; input: TaskInput; version: string }> {
    const project = (await this.deps.store.getProject(task.projectId));
    const start = this.resolveStart(task.workflow, migrateToLatest ? undefined : task.workflowVersion, project?.organizationId);
    if (!project || !start) throw new Error(`cannot start task ${task.id}`);
    const { manifest, startType } = start;
    // Re-resolve against the CURRENT project/global defaults. The task stored only
    // its own overrides, so a draft queued after a default change picks up the new
    // default (SPEC §10.4). Meta fields (profiles/draft/archived/triggers) aren't overrides.
    const { profiles, draft: _d, archived: _a, triggers: _t, triggerState: _ts, images, files, _authorization,
      _discardProgress, _workflowRunId, ...overrides } = task.params as Record<string, unknown>;
    // A task that has run keeps what its first run started with: an escalation,
    // a hold, a stage move or a recovery does not pick up a Task defaults change.
    const replacing = migrateToLatest || typeof _workflowRunId === 'string';
    const pinned = await this.startLayer(task, manifest, replacing);
    const resolved = await this.resolveTaskParams(manifest, project, { ...overrides, ...pinned?.agents } as ValueMap, pinned?.layer);
    if (caller) (await this.validateTaskAgents(caller, project, manifest, resolved, task.id));
    // Drafts re-resolve at queue time. Stamp that the resulting common branch
    // values already include repository fallback so provisioning must not apply
    // the repository default again over a project/task override.
    // Concurrent lifecycle requests can arrive here with the same old snapshot.
    // A slower preparation must not overwrite the winner's _workflowRunId even
    // if its own subsequent Temporal start is rejected as already running.
    (await this.deps.store.patchTaskParams(task.id, {
      ...(typeof resolved.base === 'string' && resolved.base ? { base: resolved.base } : {}),
      ...(typeof resolved.target === 'string' && resolved.target ? { target: resolved.target } : {}),
      ...(resolved.repoBranches ? { repoBranches: resolved.repoBranches } : {}),
      [REPOSITORY_BRANCHES_RESOLVED_PARAM]: true,
      [TARGET_CHOSEN_PARAM]: resolved[TARGET_CHOSEN_PARAM] === true,
    }));
    // The confirmer belongs to the logical task, not an attempt. Snapshotting it
    // once prevents attempts queued days apart from inheriting different reviewers.
    const group = (await this.deps.store.attemptGroup(task.id));
    const confirmerField = manifest.params.find((f) => f.type === 'confirmer');
    if (confirmerField && group?.confirmer !== undefined) resolved[confirmerField.name] = group.confirmer;
    (await this.assertHumanRoutes(task, manifest, resolved));
    // Same guard as createTask, on the resolved effective repos, before we clear the draft.
    (await this.assertRepositoriesValid(manifest, project, resolved));
    // A person's (or agent's) start, never a replacement or recovery of one already running.
    if (caller && !task.parentTaskId) (await this.assertTargetsExist(project, resolved, task.params._forkWorld));
    const input = assembleTaskInput(manifest, resolved, {
      taskId: task.id,
      projectId: task.projectId,
      title: task.title,
      // Its Computer too: the one it started on, under its own (effectiveTaskConfig).
      project: (await this.deps.store.effectiveTaskConfig(project, task.id)),
      // A sub-task's run is its parent's confirmer route and raise target. Every
      // replacement (escalation, hold, stage move, recovery) starts here, and
      // without this the new run took itself for a top-level task: its Review and
      // input holds went to @creator and its parent was never told (task #456).
      ...(task.parentTaskId ? { parentTaskId: task.parentTaskId } : {}),
    });
    input.createdAt = task.createdAt;
    input.workflow = task.workflow;
    const auth = _authorization as { capabilities?: string[]; principal?: string; profileId?: string; delegationId?: string; heldBack?: string[] } | undefined;
    input.grant = auth?.capabilities ?? ['task:signal'];
    // A task that became computerless after it was created (a draft's Computer
    // edited, a project default changed) holds back what any such task does.
    if (isComputerless(input.project.worldProvider) && auth && !auth.heldBack) {
      const heldBack = heldBackCapabilities(undefined);
      input.grant = withoutCapabilities(input.grant, heldBack);
      (await this.deps.store.patchTaskParams(task.id, { _authorization: { ...auth, capabilities: input.grant, heldBack } }));
    }
    input.grantPrincipal = auth?.principal ?? 'system:legacy-task';
    input.delegationId = auth?.delegationId;
    input.authorizationProfile = auth?.profileId ?? 'legacy';
    input.resolveAgentEnabled = RESOLVE_AGENT_ENABLED;
    if (await featureEnabled(this.deps.store, project.organizationId, CONCURRENT_AGENTS_FLAG)) input.concurrentAgents = true;
    input.intentId = task.intentId ?? task.id;
    if (profiles) input.profiles = profiles as Record<string, string>;
    if ((images as ImageRef[] | undefined)?.length) input.images = images as ImageRef[];
    if ((files as FileRef[] | undefined)?.length) input.files = files as FileRef[];
    if (_discardProgress === true) input.discardProgress = true;
    // One pull request of its parent (SPEC §11.1): every run lands it through
    // its parent's world, as the first one did.
    const shippedFrom = task.params._shippedFrom as TaskInput['shippedFrom'] | undefined;
    if (task.parentTaskId && shippedFrom?.taskId === task.parentTaskId) {
      const parentWorld = (await this.deps.store.currentWorld(task.parentTaskId)) as WorldHandle | undefined;
      const checkout = parentWorld ? worldRepos(parentWorld).find((repo) => repo.name === shippedFrom.checkout) : undefined;
      input.shippedFrom = { taskId: shippedFrom.taskId, checkout: shippedFrom.checkout,
        ...(parentWorld && checkout ? { world: pullRequestHandle(parentWorld, checkout, task.id,
          String(task.params.target ?? input.target ?? parentWorld.target ?? parentWorld.base)) } : {}) };
    }
    const transferLock = await this.deps.store.kvGet(`project-transfer-lock:${project.id}`);
    if ((await this.deps.store.getProject(project.id))?.organizationId !== project.organizationId
      || transferLock && JSON.parse(transferLock).expiresAt > Date.now()
      || await this.deps.store.kvGet(`project-transfer-history:${task.id}`))
      throw new ValidationError('Project moved or is moving. Reload and start a new task.');
    withCoordinator(input, task.params);
    // A task that ran before start records, whose first run Temporal no longer
    // keeps, is fixed from here at what the defaults give now (`resolved`).
    if (replacing && !pinned) (await this.deps.store.claimTaskStart(task.id, inputParamValues(manifest, input), 'resolved'));
    return { startType, input, version: manifest.version };
  }

  /**
   * What a later run of a started task keeps (domain/task-start.ts): its first
   * run's values (`layer`, between its own values and the defaults) and the
   * agents it runs as now (`agents`, above its own: they follow every retune).
   * Undefined for a task never started. A task started before start records is
   * read from its first Temporal run and recorded (`first-run`).
   *
   * Not kept: the prompt (the start of its conversation), its branches (its
   * own once it starts: buildStart stores them) and its project's repositories
   * (the project's, adopted live: adopted-repositories.ts). Its Computer is
   * kept by effectiveTaskConfig, which every machine it gets reads.
   */
  private async startLayer(task: TaskRecord, manifest: WorkflowManifest, replacing: boolean): Promise<{ layer: ValueMap; agents: ValueMap } | undefined> {
    let start = await this.deps.store.taskStart(task.id);
    if (!start && replacing) {
      const first = await firstRunInput(this.deps.client, task.id);
      if (first) start = await this.deps.store.claimTaskStart(task.id, inputParamValues(manifest, first), 'first-run');
    }
    if (!start) return undefined;
    const ranAs = await this.readAgentSnapshot(task.id);
    const layer: ValueMap = {};
    const agents: ValueMap = {};
    for (const field of manifest.params) {
      if (field.bind === 'prompt' || field.bind === 'computer' || UNKEPT_START_FIELDS.has(field.name)) continue;
      const agent = field.type === 'agent' && field.role ? ranAs?.[field.role] : undefined;
      if (agent) agents[field.name] = agent as unknown as ValueMap[string];
      else if (start.values[field.name] !== undefined) layer[field.name] = start.values[field.name] as ValueMap[string];
    }
    return { layer, agents };
  }

  private async assertHumanRoutes(task: TaskRecord, manifest: WorkflowManifest, resolved: ValueMap): Promise<void> {
    const routes: { label: string; audience: string[] }[] = [];
    const confirmer = manifest.params.find((candidate) => candidate.type === 'confirmer');
    const confirmValue = confirmer && resolved[confirmer.name];
    if (confirmValue && typeof confirmValue === 'object') {
      for (const layer of confirmLayersOf(confirmValue as import('../domain/types.js').ConfirmConfig)) {
        if (layer.kind === 'human') routes.push({
          label: 'Review route', audience: layer.audience?.length ? layer.audience : ['@creator'],
        });
      }
    }
    const responder = manifest.params.find((candidate) => candidate.type === 'responder');
    const responderValue = responder && resolved[responder.name];
    if (responderValue && typeof responderValue === 'object'
      && (responderValue as import('../domain/types.js').ResponderConfig).kind !== 'agent') {
      const value = responderValue as import('../domain/types.js').ResponderConfig;
      routes.push({ label: 'Responder', audience: value.audience?.length ? value.audience : ['@creator'] });
    }
    for (const route of routes) {
      const audience = route.audience;
      if (!(await this.deps.store.humanAudience(task.id, audience)).length) {
        const project = (await this.deps.store.getProject(task.projectId));
        // A pre-collaboration/local database can contain historical tasks before
        // its personal organization is claimed. Do not make those tasks
        // unrecoverable; once an organization has people, every route must
        // resolve before new work can run.
        if (project?.organizationId
          && (await this.deps.store.listOrganizationMemberships(project.organizationId)).length === 0) continue;
        throw new Error(`${route.label} ${audience.join(', ')} does not resolve to a human in this organization`);
      }
    }
  }

  /**
   * Mark a stored task as *armed* on its triggers and register it with the
   * dispatcher (SPEC §3.3). Shared by createTask and queueTask so both the
   * "create with triggers" and "save draft → queue" paths gate correctly.
   * Clears any draft flag — an armed task is live (waiting), not a draft.
   */
  private async armStoredTask(taskId: string): Promise<TaskRecord> {
    const task = (await this.deps.store.getTask(taskId))!;
    // Validate BEFORE any mutation, and prefer the armer's graph-aware check.
    // Two bugs here: the pure `validateTriggers` cannot see self-dependencies,
    // cycles, or dangling dependency ids (it has no store), so those only surfaced
    // later inside `arm()` — by which point `clearDraft` and `triggerState: armed`
    // had already been persisted, leaving a rejected task marked armed but never
    // registered with the dispatcher, i.e. waiting forever with nothing to fire it.
    const errs = (await this.armer?.validationErrors?.(task)) ?? (await validateTriggers(normalizeTriggers(task.params)));
    if (errs.length) throw new Error(`invalid trigger(s): ${errs.join('; ')}`);
    (await this.assertDependenciesReachable(task));
    // Arming is the queue transition for triggered work, so this also assigns
    // the logical task's human-facing number if it has never been queued before.
    (await this.deps.store.clearDraft(taskId));
    const queued = (await this.deps.store.getTask(taskId))!;
    (await this.deps.store.updateTaskParams(taskId, { ...queued.params, triggerState: 'armed' }));
    const armed = (await this.deps.store.getTask(taskId))!;
    (await this.armer?.arm(armed));
    return armed;
  }

  /**
   * A stored grant (`params._authorization`) was minted for the principal who
   * saved the draft or series. Anyone else who queues, arms, spawns or clones it
   * — a project developer with `task:create`, or a Do agent that rewrote its
   * prompt via `task:edit` — must themselves be able to grant every capability
   * in it; otherwise an administrator's draft is a privilege-escalation template.
   */
  /**
   * Whether `token`'s holder may stop `task` acting for its person
   * (`revokeTaskDelegation`): that person themselves, signed in, or someone who
   * may already manage the task — `task:edit` in its project (a maintainer, an
   * admin, or a developer on a task of their own through `task:manage-own`).
   * Merely being able to create tasks there is not enough: that would let any
   * member quietly stop someone else's automations.
   */
  private async mayRevokeTaskDelegation(token: string, task: TaskRecord): Promise<ScopedToken | undefined> {
    const caller = (await this.deps.tokens.verify(token));
    if (!caller) return undefined;
    const person = (task.params?._authorization as { principal?: string } | undefined)?.principal;
    const own = !!caller.humanSubject && caller.humanSubject.presence === 'interactive' && person === `user:${caller.humanSubject.userId}`;
    const scope = { projectId: task.projectId, taskId: task.id };
    return (await this.authz.check(token, own ? 'task:read' : 'task:edit', scope)).ok ? caller : undefined;
  }

  /**
   * Check an Authorizer field someone sets on a task (wiki features/task-authorizer
   * § Security), at creation, on an edit of a draft and through
   * PUT /api/tasks/:id/authorizer. Naming grants nothing — whoever is asked
   * still decides within what they hold — so anyone who may edit the task may
   * set it, except:
   * - a task's own agents (the asker choosing who judges it);
   * - a task naming itself (`task:` or `authorizer:` its own id);
   * - a `task:<id>` the setter may not edit (they could not direct its agent either);
   * - an `authorizer:<id>` that cannot be called for the task's person;
   * - a person outside the organization, or a team that does not exist there.
   * Returns the normalized value.
   */
  async assertAuthorizerSetting(token: string, caller: ScopedToken, value: unknown,
    task: { id?: string; projectId: string; createdBy?: TaskRecord['createdBy'] }): Promise<string[]> {
    if (caller.kind === 'agent' && task.id && caller.taskId === task.id)
      throw new CapabilityError('A task’s own agents can’t change its Authorizer: it is who decides what they ask for.');
    let selectors: string[];
    try { selectors = normalizeAuthorizer(value); } catch (error) { throw new ValidationError(error instanceof Error ? error.message : String(error)); }
    const project = await this.deps.store.getProject(task.projectId);
    const organizationId = project?.organizationId ?? 'org_personal';
    const person = task.id ? await this.deps.store.taskPersonUserId(task.id) : await this.humanBehind(caller);
    for (const selector of selectors) {
      const id = selector.slice(selector.indexOf(':') + 1);
      if ((selector.startsWith('task:') || selector.startsWith('avatar:')) && id === task.id)
        throw new ValidationError('A task can’t be its own Authorizer.');
      if (selector.startsWith('task:')) {
        const named = await this.deps.store.getTask(id);
        if (!named || (await this.deps.store.getProject(named.projectId))?.organizationId !== organizationId)
          throw new ValidationError(`${selector}: no such task in this organization`);
        const mayEdit = await this.require(token, 'edit_task', { projectId: named.projectId, taskId: named.id }).then(() => true, () => false);
        if (!mayEdit) throw new CapabilityError(`You can’t name task #${named.num ?? named.id} as Authorizer: you may not edit it, so you can’t direct its agent.`);
      } else if (selector.startsWith('avatar:')) {
        const host = task.id ? await this.deps.store.getTask(task.id) : undefined;
        await this.routedAvatar(host ?? ({ id: '', projectId: task.projectId } as TaskRecord), selector, person, 'decide');
      } else if (selector.startsWith('user:')) {
        if (!(await this.deps.store.hasOrganizationMembershipAsync(organizationId, id)))
          throw new ValidationError(`${selector}: not a member of this organization`);
      } else if (selector.startsWith('@team:')) {
        if (!(await this.deps.store.listTeams(organizationId, task.projectId)).some((team) => team.slug === id))
          throw new ValidationError(`${selector}: no such team here`);
      }
    }
    return selectors;
  }

  /**
   * PUT /api/tasks/:id/authorizer {authorizer: [...] | null}: set (or, with null,
   * clear back to what the task started with) who decides a task's requests,
   * at any time — the platform reads it at each request, the workflow never.
   * Needs what editing the task needs; checked by assertAuthorizerSetting.
   */
  async setTaskAuthorizer(token: string, taskId: string, value: unknown): Promise<{ authorizer: string[] | null; effective?: string[] }> {
    const task = await this.deps.store.getTask(taskId);
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    const caller = await this.require(token, 'edit_task', { projectId: task.projectId, taskId });
    if (caller.kind === 'agent' && caller.taskId === taskId)
      throw new CapabilityError('A task’s own agents can’t change its Authorizer: it is who decides what they ask for.');
    const authorizer = value === null ? null : await this.assertAuthorizerSetting(token, caller, value, task);
    await this.deps.store.patchTaskParams(taskId, { [AUTHORIZER_FIELD]: authorizer });
    await this.deps.store.appendAudit({ principalId: decidingPrincipal(caller), action: 'task.authorizer.set',
      scopeKey: `project:${task.projectId}`, detail: { taskId, authorizer } });
    const effective = await this.taskAuthorizer((await this.deps.store.getTask(taskId))!);
    return { authorizer, ...(effective ? { effective } : {}) };
  }

  /**
   * Revoke what a person's "Approve all I hold" approved (POST
   * /api/auto-approvals/:requestId/revoke): that person, or anyone who may edit
   * the task. A permission's capabilities leave the task (unless another of
   * its grants still gives them) and the projects it added are taken off it; a
   * vault item allowed for the task is no longer; a held task's authorization
   * stops it acting for its person, as Revoke on its Authorization row does;
   * GitHub access to a repository is taken off the account it was given to.
   */
  async revokeAutoApproval(token: string, requestId: string): Promise<AutoApproval> {
    const record = await autoApprovalOf(this.deps.store, requestId);
    if (!record) throw new NotFoundError(`no automatic approval ${requestId}`);
    const task = await this.deps.store.getTask(record.taskId);
    const caller = await this.require(token, 'get_task', { projectId: record.projectId, taskId: record.taskId });
    const own = caller.humanSubject?.userId === record.userId && caller.kind === 'human';
    if (!own) await this.require(token, 'edit_task', { projectId: record.projectId, taskId: record.taskId }).catch(() => {
      throw new CapabilityError('Only the person it was approved for, or someone who may edit the task, can revoke it.');
    });
    if (record.revoked) return record;
    const by = decidingPrincipal(caller);
    if (record.kind === 'permission') {
      const service = new PermissionRequests(this.deps.store, record.organizationId);
      const request = await service.revokeGrant(requestId, by);
      if (request.projectIds?.length && task) {
        const stored = (task.params?._authorization ?? {}) as { projectIds?: string[]; approvedProjectIds?: string[]; addedProjectIds?: string[] };
        const drop = (list?: string[]) => list?.filter((id) => !request.projectIds!.includes(id) || id === task.projectId);
        await this.deps.store.patchTaskParams(task.id, { _authorization: { ...stored,
          ...(stored.projectIds ? { projectIds: drop(stored.projectIds) } : {}),
          ...(stored.approvedProjectIds ? { approvedProjectIds: drop(stored.approvedProjectIds) } : {}),
          ...(stored.addedProjectIds ? { addedProjectIds: drop(stored.addedProjectIds) } : {}) } });
      }
    } else if (record.kind === 'credential') {
      const request = (await new VaultItems(this.deps.store, this.deps.broker, undefined, record.organizationId).requests({ taskId: record.taskId }))
        .find((candidate) => candidate.id === requestId);
      if (request?.itemId) await new VaultItems(this.deps.store, this.deps.broker, undefined, record.organizationId)
        .revokeExtension(record.taskId, `use-credential:item:${request.itemId}`, by);
    } else if (record.kind === 'spend') {
      // An approved payment not used yet is withdrawn (its approval budget gets the draw back); one already paid can't be.
      const done = await this.deps.store.paymentTransaction(async () => {
        const request = await this.deps.store.getPaymentSpendRequest(requestId);
        if (request?.status === 'authorized')
          await this.deps.store.updatePaymentSpendRequest(requestId, { status: 'canceled', reason: 'Withdrawn: its automatic approval was revoked', resolvedBy: by });
        return !request || ['authorized', 'canceled', 'expired', 'denied'].includes(request.status);
      });
      if (!done) throw new ConflictError('It was already paid, so it can no longer be revoked.');
    } else if (record.kind === 'repository-access') {
      // The collaborator it added leaves the repository, unless a project's mirrored access gives it too.
      await this.repositoryAccess().revokeAutomatic({ organizationId: record.organizationId, requestId, by, at: Date.now(),
        stillGiven: async (repositoryId, login) => !!(await repositoryAccessGrants(this.deps.store, repositoryId))[login.toLowerCase()] });
    } else if (task) {
      const stored = task.params?._authorization as { delegationId?: string } | undefined;
      if (stored?.delegationId) {
        const at = Date.now();
        const { disarmed } = await this.markDelegationWithdrawn(task, { principal: by, at }, { main: true, agents: [] });
        const revoked = await this.deps.tokens.revokeTaskDelegation(task.id);
        await this.recordDelegationWithdrawn(task, { principal: by, at }, revoked, disarmed);
      }
    }
    // The request's card says so too.
    const revokedMark = { userId: record.userId, at: record.at, revoked: { by, at: Date.now() } };
    if (record.kind === 'authorization') await new AuthorizationRequests(this.deps.store, record.organizationId).markAuto(requestId, revokedMark);
    if (record.kind === 'credential') await new VaultItems(this.deps.store, this.deps.broker, undefined, record.organizationId).markAuto(requestId, revokedMark);
    const next = await markAutoApprovalRevoked(this.deps.store, record, by);
    await this.deps.store.appendAudit({ principalId: by, action: 'request.auto-approval-revoked', scopeKey: `project:${record.projectId}`,
      detail: { kind: record.kind, requestId, taskId: record.taskId } });
    const event = { taskId: record.taskId, type: 'auto-approval.revoked', ts: Date.now(), payload: { requestId, kind: record.kind, by } };
    const seq = await this.deps.store.appendEvent(event);
    this.deps.bus?.emit({ ...event, seq });
    return next;
  }

  /** A project's judge that is active and approves becomes the Authorizer of new tasks in its
   *  scope, unless its Task defaults name one (task-authorizer-migration.ts). */
  private async adoptActiveJudge(projectId: string, taskId: string): Promise<void> {
    const judge = await projectJudge(this.deps.store, projectId);
    if (judge?.task.id === taskId && judge.active && judge.duties.approves)
      await adoptJudgeAsAuthorizer(this.deps.store, judge.task).catch(() => undefined);
  }

  /** After an edit of the project's Authorizer: named in Task defaults while it approves, not once it stops. */
  private async syncJudgeAuthorizer(projectId: string, taskId: string): Promise<void> {
    const judge = await projectJudge(this.deps.store, projectId);
    if (judge?.task.id !== taskId) return;
    if (judge.active && judge.duties.approves) await adoptJudgeAsAuthorizer(this.deps.store, judge.task).catch(() => undefined);
    else if (!judge.duties.approves) await forgetJudgeAsAuthorizer(this.deps.store, judge.task).catch(() => undefined);
  }

  /** GET /api/tasks/:id/delegation: whether the task acts for a person now,
   * and whether the caller may revoke that (the console shows Revoke only then). */
  async taskDelegationState(token: string, taskId: string): Promise<{ active: boolean; revocable: boolean }> {
    const task = (await this.deps.store.getTask(taskId));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    (await this.require(token, 'get_task', { projectId: task.projectId, taskId }));
    const stored = task.params?._authorization as { delegationId?: string; revokedBy?: unknown } | undefined;
    const active = !!stored?.delegationId && !stored.revokedBy
      && !(await this.deps.tokens.withdrawal(stored.delegationId).then((w) => w === 'revoked', () => false));
    return { active, revocable: active && !!(await this.mayRevokeTaskDelegation(token, task)) };
  }

  /**
   * Stop a task acting for its person, by hand (DELETE /api/tasks/:id/delegation):
   * its permission to act for the person who authorized it — its own and each
   * agent's — is revoked, for good (`mayRevokeTaskDelegation` says who may). A
   * series or a task waiting for its trigger is disarmed too (back to a draft),
   * so nothing starts runs that could not act; a started task stops at its next
   * turn, naming who revoked it. Who did is kept in the audit log and on the
   * task (`_authorization.revokedBy`, shown on its Authorization row). Someone
   * who may work in the project carries it on by authorizing it again, as
   * themselves (`setTaskAuthorization`, a fresh delegation, which clears it).
   */
  async revokeTaskDelegation(token: string, taskId: string): Promise<{ revoked: number; disarmed: boolean }> {
    const task = (await this.deps.store.getTask(taskId));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    (await this.require(token, 'get_task', { projectId: task.projectId, taskId }));
    const caller = (await this.mayRevokeTaskDelegation(token, task));
    if (!caller) throw new CapabilityError('only the person this task acts for, or someone who may edit it (task:edit), can revoke its authorization');
    // Who, not their name: the name is read when shown, so it stays current.
    const by: RevokedBy = { principal: caller.principal, at: Date.now() };
    const { disarmed } = (await this.markDelegationWithdrawn(task, by, { main: true, agents: [] }));
    const revoked = (await this.deps.tokens.revokeTaskDelegation(taskId));
    (await this.recordDelegationWithdrawn(task, by, revoked, disarmed));
    return { revoked, disarmed };
  }

  /**
   * Record on a task that it no longer acts for its person, before the
   * revocation itself (so a turn minting in between already names who): who
   * revoked it (`_authorization.revokedBy`, or an agent's entry's), and a
   * series or task waiting for its trigger is disarmed, back to a draft, so
   * nothing starts runs that could not act — noting that it was armed
   * (`_authorization.armedWhenWithdrawn`), so that authorizing it again arms it
   * again (`setTaskAuthorization`): it undoes exactly what this did, and a
   * draft its person had left disarmed stays a draft. Used by a revocation by hand
   * (`revokeTaskDelegation`) and by "Sign out everywhere"
   * (`withdrawPersonDelegations`): one path.
   */
  private async markDelegationWithdrawn(task: TaskRecord, by: RevokedBy, which: { main: boolean; agents: string[] }): Promise<{ disarmed: boolean }> {
    const current = (await this.deps.store.getTask(task.id)) ?? task;
    const armed = which.main && current.params?.triggerState === 'armed';
    const { triggerState: _s, triggerLastFiredAt: _f, triggerPending: _p, ...rest } = current.params as Record<string, unknown>;
    const params: Record<string, unknown> = armed ? { ...rest, draft: true } : { ...current.params };
    if (which.main) params._authorization = { ...(current.params?._authorization as Record<string, unknown> | undefined), revokedBy: by,
      ...(armed ? { armedWhenWithdrawn: true } : {}) };
    if (which.agents.length) {
      const agents = this.storedAgentAuthorizations(current) as unknown as Record<string, Record<string, unknown>>;
      for (const key of which.agents) if (agents[key]) agents[key] = { ...agents[key], revokedBy: by };
      params._agentAuthorization = agents;
    }
    if (armed) this.armer?.disarm(task.id);
    (await this.deps.store.updateTaskParams(task.id, params as TaskRecord['params']));
    return { disarmed: armed };
  }

  /** The audit entry and task event of a withdrawal `markDelegationWithdrawn` recorded. */
  private async recordDelegationWithdrawn(task: TaskRecord, by: RevokedBy, revoked: number, disarmed: boolean): Promise<void> {
    const signedOut = { ...(by.signedOut ? { signedOut: by.signedOut } : {}), ...(by.organizationId ? { organizationId: by.organizationId } : {}) };
    (await this.deps.store.appendAudit({ principalId: by.principal, action: 'task.delegation.revoked', scopeKey: `project:${task.projectId}`,
      detail: { taskId: task.id, revoked, disarmed, by: by.principal, ...signedOut } }));
    const event = { taskId: task.id, type: 'delegation.revoked', ts: by.at, payload: { by: by.principal, revoked, disarmed, ...signedOut } };
    const seq = (await this.deps.store.appendEventIfTaskExists(event));
    if (seq !== undefined) this.deps.bus?.emit({ ...event, seq });
  }

  /**
   * What "Sign out everywhere" would stop of the tasks acting for `userId`
   * (`where`: everywhere, or one organization for its administrator): the
   * series, the tasks waiting for a trigger and the tasks under way whose
   * permission to act for them is theirs. A series' runs and a task's
   * sub-tasks are counted with it, not listed. Drafts and finished tasks lose
   * their permission too, but nothing of theirs is running to stop.
   */
  async personAutomations(userId: string, where: PersonDelegationScope): Promise<PersonAutomations> {
    const { tasks } = (await this.personDelegationTasks(userId, where));
    const listed = new Map<string, StoppingTask>();
    const kindOf = (task: TaskRecord): StoppingTask['kind'] | undefined => {
      if (isSeries(task.params)) return 'series';
      if (task.params?.draft) return undefined;
      if (task.params?.triggerState === 'armed') return 'trigger';
      return ['done', 'cancelled', 'failed'].includes(String(task.lastView?.status ?? '')) ? undefined : 'task';
    };
    for (const { task } of tasks) {
      const kind = kindOf(task);
      if (kind) listed.set(task.id, { id: task.id, ...(task.num ? { num: task.num } : {}), title: task.title, projectId: task.projectId, kind });
    }
    // A run under its series, a sub-task under its parent (and theirs): one row each.
    const records = new Map(tasks.map(({ task }) => [task.id, task]));
    const holderOf = (task: TaskRecord): string | undefined => typeof task.params?.runOf === 'string' && listed.get(task.params.runOf)?.kind === 'series'
      ? task.params.runOf : task.parentTaskId && listed.has(task.parentTaskId) ? task.parentTaskId : undefined;
    const top = (id: string, seen = new Set<string>()): string => {
      const holder = holderOf(records.get(id)!);
      return holder && !seen.has(holder) ? top(holder, seen.add(id)) : id;
    };
    const folded = new Map<string, number>();
    for (const id of listed.keys()) { const root = top(id); if (root !== id) folded.set(root, (folded.get(root) ?? 0) + 1); }
    const order = { series: 0, trigger: 1, task: 2 } as const;
    const stopping = Array.from(listed.values()).filter((item) => top(item.id) === item.id)
      .map((item) => folded.get(item.id) ? { ...item, inside: folded.get(item.id) } : item)
      .sort((a, b) => order[a.kind] - order[b.kind] || (b.num ?? 0) - (a.num ?? 0));
    return { stopping, total: listed.size };
  }

  /** The tasks holding a live delegation of `userId` in `where`, with which of
   * its entries are theirs (the task's own, and its agents'). */
  private async personDelegationTasks(userId: string, where: PersonDelegationScope): Promise<{
    tasks: Array<{ task: TaskRecord; main: boolean; agents: string[] }>; delegations: number }> {
    const rows = (await this.deps.store.livePersonDelegations(userId, where));
    const theirs = new Set(rows.map((row) => row.id));
    const tasks: Array<{ task: TaskRecord; main: boolean; agents: string[] }> = [];
    for (const taskId of new Set(rows.map((row) => row.taskId).filter((id): id is string => !!id && id !== '*'))) {
      const task = (await this.deps.store.getTask(taskId));
      if (!task) continue;
      const main = theirs.has(String((task.params?._authorization as { delegationId?: string } | undefined)?.delegationId ?? ''));
      const agents = Object.entries(this.storedAgentAuthorizations(task) as Record<string, { delegationId?: string }>)
        .filter(([, entry]) => !!entry.delegationId && theirs.has(entry.delegationId)).map(([key]) => key);
      if (main || agents.length) tasks.push({ task, main, agents });
    }
    return { tasks, delegations: rows.length };
  }

  /**
   * "Sign out everywhere", for the tasks: every delegation `userId` issued in
   * `where` is revoked, for good — so every task, series and armed trigger
   * acting for them stops at its next token mint, saying "revoked by <who>
   * (signed out everywhere)". The same path as a revocation by hand
   * (`markDelegationWithdrawn`): who and why are recorded on each task and in
   * the audit log, and series and armed tasks are disarmed. Only their
   * delegations: a task's agent that acts for someone else carries on. A run
   * stopped with its series is marked so (`revokedBy.series`): the series
   * stands for it in For me, and authorizing the series again carries it on.
   */
  async withdrawPersonDelegations(userId: string, byPrincipal: string, where: PersonDelegationScope): Promise<{
    delegations: number; stopped: string[]; disarmed: string[] }> {
    const { tasks } = (await this.personDelegationTasks(userId, where));
    const at = Date.now();
    const seriesStopping = new Set(tasks.filter((entry) => entry.main && entry.task.params?.repeatable).map((entry) => entry.task.id));
    const marked: Array<{ task: TaskRecord; by: RevokedBy; disarmed: boolean }> = [];
    for (const { task, main, agents } of tasks) {
      const runOf = typeof task.params?.runOf === 'string' && seriesStopping.has(task.params.runOf) ? task.params.runOf : undefined;
      const by: RevokedBy = { principal: byPrincipal, at, signedOut: `user:${userId}`, ...(runOf ? { series: runOf } : {}),
        ...(where !== 'everywhere' && where.organizationId ? { organizationId: where.organizationId } : {}) };
      const { disarmed } = (await this.markDelegationWithdrawn(task, by, { main, agents }));
      marked.push({ task, by, disarmed });
    }
    const delegations = (await this.deps.store.revokePersonDelegations(userId, where));
    const stopped: string[] = [], disarmed: string[] = [];
    for (const { task, by, disarmed: wasArmed } of marked) {
      (await this.recordDelegationWithdrawn(task, by, 1, wasArmed));
      if (wasArmed) disarmed.push(task.id);
      if (wasArmed || isSeries(task.params) || (!task.params?.draft
        && !['done', 'cancelled', 'failed'].includes(String(task.lastView?.status ?? '')))) stopped.push(task.id);
    }
    return { delegations, stopped, disarmed };
  }

  /**
   * At boot: every open task, series or armed task whose permission to act for
   * its person lapsed only by the old 30-day clock (deleted by the retention
   * sweep before tombstones, or kept as an expired tombstone) gets it re-made
   * from its recorded grant while that person still acts there
   * (`restoreLapsedDelegations`). A task that the lapse stopped is retried only
   * if it stopped within `LAPSE_RETRY_WINDOW_MS` (#1078, #1080): an older one
   * answers an event long stale, and restarting it unwatched could act on
   * outdated state, so it keeps its restored delegation and waits — its
   * person's Retry now just works. Returns the tasks restored, retried and
   * held (stopped on the lapse, but too long ago to retry by themselves).
   */
  async repairLapsedDelegations(now = Date.now()): Promise<{ restored: string[]; retried: string[]; held: string[] }> {
    const restored: string[] = [], retried: string[] = [], held: string[] = [];
    const system = (await this.deps.tokens.mintPrincipal('system:delegations', ['*'], undefined, 10 * 60_000)).token;
    try {
      for (const candidate of (await this.deps.store.tasksWithDelegations())) {
        const before = JSON.stringify([candidate.params?._authorization, candidate.params?._agentAuthorization]);
        const task = (await restoreLapsedDelegations(this.deps.store, this.deps.tokens, candidate));
        if (JSON.stringify([task.params?._authorization, task.params?._agentAuthorization]) === before) continue;
        restored.push(task.id);
        if (task.lastView?.status !== 'blocked' || !isDelegationStop(task.lastView.error)
          || !task.lastView.actions?.some((action) => action.name === SIG.retry)) continue;
        // When it stopped: its list state last changed then (blocked on the stop).
        if (!task.statusChangedAt || now - task.statusChangedAt > LAPSE_RETRY_WINDOW_MS) { held.push(task.id); continue; }
        try { await this.signalTask(system, task.id, SIG.retry); retried.push(task.id); }
        catch (error) { console.warn(`  • could not retry ${task.id} after restoring its delegation: ${error instanceof Error ? error.message : String(error)}`); }
      }
    } finally {
      await this.deps.tokens.revoke(system);
    }
    return { restored, retried, held };
  }

  private async assertStoredGrantQueueable(token: string, caller: ScopedToken, task: TaskRecord): Promise<void> {
    if (!this.deps.authorization || caller.kind === 'system') return;
    const stored = task.params?._authorization as { principal?: string; capabilities?: string[] } | undefined;
    if (!stored?.capabilities?.length || stored.principal === caller.principal) return;
    // A fork of an Avatar the starter may call acts with the Avatar's authorization.
    if (stored.principal?.startsWith('avatar:') && (await forkedAvatar(this.deps.store, task.projectId,
      task.params?.['agent:do'], (await this.humanBehind(caller, task.id))))?.id === stored.principal.slice(7)) return;
    const { authorization: selection } = (await this.taskGrants(task));
    if (!selection) return;
    const organizationId = (await this.deps.store.getProject(task.projectId))?.organizationId ?? 'org_personal';
    const grantorCaps = (await this.authorizationGrantorCaps(token, caller, selection, organizationId));
    const held = (await this.deps.authorization.taskGrant(caller.principal, task.projectId, selection, grantorCaps)).capabilities;
    const missing = stored.capabilities.filter((capability) => !allows(held, capability));
    if (missing.length) {
      throw new AuthorizationGrantError(`this task was authorized by ${stored.principal ?? 'another principal'}; `
        + `you cannot start it with authorization you do not hold (${missing.slice(0, 3).join(', ')}${missing.length > 3 ? ', …' : ''})`);
    }
  }

  /** Save a draft sub-task of `parentTaskId` (POST /api/tasks/:taskId/sub-tasks;
   * create_sub_task with `draft: true`). Nothing is prepared yet: it starts when
   * queued, off its parent's work as it is then (`queueSubTaskDraft`). Its
   * params take only agent fields, as create_sub_task's do. */
  async createSubTaskDraft(token: string, parentTaskId: string,
    input: { title?: unknown; prompt?: unknown; params?: unknown }): Promise<TaskRecord> {
    const parent = (await this.deps.store.getTask(parentTaskId));
    if (!parent) throw new NotFoundError(`no task ${parentTaskId}`);
    const caller = (await this.require(token, 'create_sub_task', { projectId: parent.projectId, taskId: parentTaskId }));
    if (parent.workflow !== 'software-dev' && parent.workflow !== 'goal')
      throw new ValidationError(`a ${parent.workflow} task has no sub-tasks`);
    const ended = subTaskParentEnded(parent);
    if (ended) throw new ValidationError(ended);
    const prompt = typeof input.prompt === 'string' ? input.prompt : '';
    if (!prompt.trim()) throw new ValidationError('a sub-task needs a prompt');
    // Its agent names it, else its prompt does (and keeps doing, while it is a draft).
    const givenTitle = givenTaskTitle(input.title);
    const title = givenTitle ?? derivedTaskTitle({ prompt });
    const params = (await subTaskParams(this.deps.store, { projectId: parent.projectId, parentTaskId, params: input.params,
      ...(this.deps.providerConnections ? { computers: this.deps.providerConnections } : {}) }));
    // The draft shows the machine it will run on: its parent's own Computer,
    // with what it chose over it (a person can still change it before it runs).
    const computer = childComputer(parent.params, params?.computer);
    const parentAgent = { kind: 'task-agent' as const, taskId: parentTaskId, role: 'do' as const };
    const ownAgent = caller.kind === 'agent' && caller.taskId === parentTaskId;
    const child = (await this.deps.store.createTask({
      projectId: parent.projectId,
      listId: parent.listId,
      title,
      titleManual: !!givenTitle,
      workflow: 'software-dev',
      workflowVersion: parent.workflowVersion ?? '1.0.0',
      params: { ...params, ...(computer ? { computer } : {}), prompt, draft: true,
        ...withPriceBy(childPriceBy(parent.params, computer, await this.priceSetter(caller))) },
      parentTaskId,
      createdBy: ownAgent ? parentAgent : (await this.taskCreator(caller, parent.projectId)) ?? parentAgent,
      ...(ownAgent ? {} : await this.creationVia(caller)),
      assignee: parentAgent,
    }));
    const event = { taskId: parentTaskId, type: 'subtask.created', ts: Date.now(), payload: { childTaskId: child.id, title, draft: true } };
    const seq = (await this.deps.store.appendEvent(event));
    this.deps.bus?.emit({ ...event, seq });
    return child;
  }

  /** Queue a draft sub-task: its parent prepares and starts it after its agent's
   * current turn, as it does one its agent asks for. Only a parent at work (in
   * Do) can: a sub-task builds on its parent's branch and returns to it. Anyone
   * other than the parent's own agent is said to have queued it, in the
   * parent's conversation, which also wakes a parent that waits. */
  private async queueSubTaskDraft(caller: ScopedToken, task: TaskRecord): Promise<TaskRecord> {
    const parent = (await this.deps.store.getTask(task.parentTaskId!));
    const ended = parent ? subTaskParentEnded(parent) : 'its parent task is gone';
    if (ended || !parent) throw new ValidationError(`${ended}. A sub-task starts from its parent's work and returns to it, so this draft cannot start now`);
    const stage = parent.lastView?.stage;
    if (stage !== 'do') {
      const where = !stage ? 'not started' : ({ setup: 'setting up', pr: 'in Review', review: 'in Review', merge: 'landing',
        escalated: 'blocked' } as Record<string, string>)[stage] ?? `in ${stage}`;
      throw new ValidationError(`its parent task is ${where}; a sub-task starts only while its parent works (Do)`);
    }
    await (await this.workflowHandle(parent.id)).signal(SIG.queueSubTask, { taskId: task.id, title: task.title });
    (await this.deps.store.patchTaskParams(task.id, { _queuedAt: Date.now() }));
    const event = { taskId: parent.id, type: 'subtask.queued', ts: Date.now(), payload: { childTaskId: task.id, title: task.title } };
    const seq = (await this.deps.store.appendEvent(event));
    this.deps.bus?.emit({ ...event, seq });
    if (!(caller.kind === 'agent' && caller.taskId === parent.id)) {
      const userId = caller.humanSubject?.userId;
      const label = userId ? (await this.deps.store.userDisplayName(userId)) : undefined;
      const author: Partial<Message> = userId ? { author: `user:${userId}`, ...(label ? { authorLabel: label } : {}) }
        : caller.kind === 'agent' && caller.taskId && caller.taskId !== '*' ? { author: `task:${caller.taskId}` } : {};
      const message: Message = { id: `u${randomUUID()}`, role: 'user', ...author, ts: Date.now(),
        text: `Queued your draft sub-task "${task.title}" (${task.id}). It starts off your work as it is when your current turn ends (at once if you are not working).` };
      await (await this.workflowHandle(parent.id)).signal(SIG.followUp, message);
      (await this.publishConversationMessage(parent.id, MAIN_AGENT, message));
    }
    return (await this.deps.store.getTask(task.id))!;
  }

  /** Start a previously-saved draft (SPEC §10.4). */
  async queueTask(token: string, taskId: string, options: { computerQuote?: unknown } = {}): Promise<TaskRecord> {
    // Read first: queueing clears the wait (Store.clearDraft).
    const stored = (await this.deps.store.getTask(taskId));
    // Its forks answer, review and decide; the Authorizer itself never runs.
    if (stored?.params?.judge) throw new ValidationError('The project’s Authorizer is never run: its forks decide the requests routed to it');
    // Started with the quote its person saw (createTask's computerQuote): not if it now costs more.
    const quote = readQuote(options.computerQuote);
    if (quote && stored?.params?.draft) {
      await this.require(token, 'create_task', { projectId: stored.projectId, taskId });
      const project = (await this.deps.store.getProject(stored.projectId));
      if (project) {
        let own: ComputerSpec | undefined;
        try { own = normalizeComputer(stored.params.computer); } catch { own = undefined; }
        (await assertQuote(this.routeDeps(), project, applyComputer(await this.deps.store.effectiveProjectConfig(project), own), quote));
      }
    }
    const awaited = stored?.params?._awaitingApproval;
    let queued = (await this.queueStoredTask(token, taskId));
    if (typeof awaited === 'string') (await this.withdrawApprovalWait(token, queued, awaited));
    // An archived draft someone runs is in use again: a task started (or armed)
    // archived would wait unseen.
    if (stored?.params?.archived) {
      (await this.deps.store.setTaskArchived(taskId, false));
      queued = (await this.deps.store.getTask(taskId)) ?? queued;
    }
    return queued;
  }

  /** Whoever runs a task waiting for approval has decided its authority: the
   * request no longer asks anyone, and approving it later could not regrant
   * what they chose (indike.org #19: it stayed in the conversation after Run). */
  private async withdrawApprovalWait(token: string, task: TaskRecord, requestId: string): Promise<void> {
    if (task.params?._awaitingApproval) (await this.deps.store.patchTaskParams(task.id, { _awaitingApproval: null }));
    const organizationId = (await this.deps.store.getProject(task.projectId))?.organizationId;
    const by = (await this.deps.tokens.verify(token))?.principal ?? 'unknown';
    const agentOf = /^task-agent:([^:]+):/.exec(by)?.[1];
    const agentTask = agentOf ? (await this.deps.store.getTask(agentOf)) : undefined;
    const name = by.startsWith('user:') ? (await this.deps.store.userDisplayName(by.slice(5)))
      : agentTask ? `Task #${agentTask.num ?? agentTask.id}'s agent` : undefined;
    const reason = `${name ?? 'Someone'} ran the task`;
    const withdrawn = organizationId
      && (await new AuthorizationRequests(this.deps.store, organizationId).withdraw(requestId, by, reason));
    if (!withdrawn) return;
    const event = { taskId: task.id, type: 'authorization.approval-resolved', ts: Date.now(),
      payload: { requestId, action: 'withdraw', resolvedBy: by, reason } };
    const seq = (await this.deps.store.appendEvent(event));
    this.deps.bus?.emit({ ...event, seq });
  }

  private async queueStoredTask(token: string, taskId: string): Promise<TaskRecord> {
    const receivedAt = (await timingEnabled(this.deps.store)) ? { monoMs: performance.now(), wallMs: Date.now() } : undefined;
    let task = await this.deps.store.getTask(taskId);
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    const caller = (await this.require(token, 'create_task', { projectId: task.projectId, taskId }));
    const storedAuthorization = task.params?._authorization as {
      profileAttenuated?: boolean; attenuationAccepted?: boolean; missingCredentialGrants?: string[];
    } | undefined;
    // A limited grant nobody accepted (its creator could not grant it all, or a
    // project transfer left it without a grantor) is granted again by whoever
    // runs it; it is refused only if they cannot grant it all either.
    if ((storedAuthorization?.profileAttenuated || storedAuthorization?.missingCredentialGrants?.length)
      && !storedAuthorization.attenuationAccepted) {
      const { authorization: selection, credentialGrants } = (await this.taskGrants(task));
      if (!selection) throw new AuthorizationGrantError('you cannot grant the agent more authorization than you have');
      task = (await this.setTaskAuthorization(token, taskId, selection,
        [...credentialGrants, ...(storedAuthorization.missingCredentialGrants ?? [])], undefined, { queue: true }));
    }
    // A draft sub-task is started by its parent, under the parent's grant.
    if (task.parentTaskId && task.params?.draft) return this.queueSubTaskDraft(caller, task);
    (await this.assertStoredGrantQueueable(token, caller, task));
    (await this.refreshAgentAuthorizationsForQueue(token, caller, task));
    const group = (await this.deps.store.attemptGroup(taskId));
    if (group?.committedAttemptId && group.otherAttempts !== 'keep' && group.committedAttemptId !== taskId) {
      throw new Error('another attempt has entered Merge; this task is committed and no other attempt can be queued');
    }
    // Queuing a task that carries triggers ARMS it (activates its triggers) rather
    // than starting now — otherwise a triggered draft would start immediately and
    // its triggers would be pointless. `fired` tasks have already started.
    if (hasActiveTriggers(task.params) && task.params.triggerState !== 'fired') {
      const installing = !!task.params.draft;
      const armed = (await this.armStoredTask(taskId));
      if (installing && runsOnInstall(armed.params)) await this.spawnRun(token, taskId);
      return armed;
    }
    // A repeatable series never runs its own workflow — queueing it spawns a run.
    if (task.params.repeatable) {
      (await this.deps.store.clearDraft(taskId));
      await this.spawnRun(token, taskId);
      return (await this.deps.store.getTask(taskId))!;
    }
    // Pin to the version stamped when the draft was created, not whatever is
    // current now — queueing a draft after an upgrade must not silently swap code.
    const { startType, input } = await this.buildStart(task, false, caller);
    const hadNumber = task.num != null;
    await this.deps.store.clearDraft(taskId);
    const requestTiming = await installationTiming(this.deps.store, { taskId, requestIds: [`${taskId}:m0`] }, async row => {
      await this.deps.store.appendEvent({ taskId, type: 'timing', ts: row.wallMs, payload: { ...row } });
    });
    // Draft creation is not a request to run. Start the initial-request clock
    // when it is queued; an idempotent queue retry must not restart that clock.
    if ((await requestTiming.enabled()) && task.params.draft && !task.params._workflowRunId
      && !(await this.deps.store.eventsOfType(taskId, 'timing')).some(event => event.payload?.name === 'request.received'))
      await requestTiming.mark('request.received', { requestId: `${taskId}:m0` }, receivedAt);
    const dispatchEnd = await requestTiming.start('workflow.dispatch');
    // Bounded + compensated: on a wedged engine, restore the draft and release a
    // number minted by this failed transition. Previously established permalinks
    // remain stable when already-numbered work is queued again.
    try {
      const started = await withTimeout(
        this.deps.client.workflow.start(startType, {
          taskQueue: this.deps.taskQueue,
          workflowId: task.id,
          workflowTaskTimeout: TASK_WORKFLOW_TASK_TIMEOUT,
          // Queueing is idempotent. In particular, never create a second run if
          // the first one finished before a lost start acknowledgement is retried.
          workflowIdReusePolicy: input.discardProgress
            ? WorkflowIdReusePolicy.ALLOW_DUPLICATE
            : WorkflowIdReusePolicy.REJECT_DUPLICATE,
          args: [input],
        }),
        START_TIMEOUT_MS,
      );
      const runId = (started as any)?.firstExecutionRunId ?? (started as any)?.runId;
      if (typeof runId === 'string' && runId) {
        (await this.deps.store.patchTaskParams(taskId, { _workflowRunId: runId }));
      }
    } catch (e) {
      // A start acknowledgement can be lost after Temporal durably accepted the
      // workflow. The retry then reports "already started"; that is proof of
      // acceptance for this task's unique workflow ID, not a queue failure.
      // Keep the task queued and repair the stale draft metadata.
      if (!(e instanceof WorkflowExecutionAlreadyStartedError)) {
        await dispatchEnd('failed');
        await this.deps.store.restoreDraft(taskId, !hadNumber);
        throw new Error(
          `Could not queue task: the durable engine didn't accept it (${e instanceof Error ? e.message : String(e)}). ` +
            `It's still saved as a draft — check that Temporal is healthy and try again.`,
        );
      }
    }
    await dispatchEnd();
    const started = this.resolveStart(task.workflow, task.workflowVersion,
      (await this.deps.store.getProject(task.projectId))?.organizationId);
    if (started) (await this.saveAgentSnapshot(task.id, started.manifest, input));
    (await this.consumeDiscardProgress(taskId));
    const queued = (await this.deps.store.getTask(taskId))!;
    (await this.armer?.armFollowUps?.(queued));
    return queued;
  }

  /**
   * Layer per-task vault item grants onto the attenuated profile package
   * (wiki plans/PLAN-passwords §6). A creator can attach only items its own grant
   * covers — or any item when it holds credential administration — so a
   * confused deputy cannot mint credential access it does not have. Returns
   * the grants it left out (marking the package attenuated); the caller
   * decides whether that is a gap to refuse or a default to narrow.
   */
  private async applyCredentialGrants(
    authorization: { capabilities: Capability[]; attenuated: boolean },
    requested: string[] | undefined,
    caller: ScopedToken,
    organizationId: string,
  ): Promise<Capability[]> {
    const ungranted: Capability[] = [];
    // A task's agent also passes on the vault items its task created (task #716:
    // an agent stored a key, then had to ask a person to let its follow-up use it).
    const callerCaps = requested?.length && caller.taskId && caller.taskId !== '*'
      ? [...caller.caps, ...(await new VaultItems(this.deps.store, undefined, undefined, organizationId).createdCaps(caller.taskId))]
      : caller.caps;
    for (const raw of requested ?? []) {
      const cap = String(raw);
      if (!cap.startsWith('use-credential:')) throw new Error(`credentialGrants entries must be use-credential:… capabilities (got ${cap})`);
      if (canGrantCredential(callerCaps, cap)) {
        if (!authorization.capabilities.includes(cap)) authorization.capabilities.push(cap);
      } else {
        authorization.attenuated = true;
        if (!ungranted.includes(cap)) ungranted.push(cap);
      }
    }
    return ungranted;
  }

  private async credentialPolicyOverrides(
    organizationId: string,
    requested: VaultTaskPolicyOverrides | undefined,
    callerCaps: Capability[],
    authorization: { attenuated: boolean },
  ): Promise<VaultTaskPolicyOverrides> {
    const vault = new VaultItems(this.deps.store, undefined, undefined, organizationId);
    const out: VaultTaskPolicyOverrides = {};
    const canAdminister = allows(callerCaps, 'credential:write');
    // Loosening a policy for a task hands it the secret: vault read access.
    const canLoosen = allows(callerCaps, 'credential:reveal');
    for (const [itemId, raw] of Object.entries(requested ?? {})) {
      const item = (await vault.get(itemId));
      if (!item || (!canAdminister && !allows(callerCaps, `use-credential:item:${itemId}`))) {
        authorization.attenuated = true;
        continue;
      }
      const policy: Partial<VaultItemPolicy> = {};
      if (raw?.use === 'auto' || raw?.use === 'ask') {
        if (canLoosen || !loosensPolicy(item.policy, { use: raw.use })) policy.use = raw.use;
        else authorization.attenuated = true;
      }
      if (raw?.reveal === 'auto' || raw?.reveal === 'ask' || raw?.reveal === 'never') {
        if (canLoosen || !loosensPolicy(item.policy, { reveal: raw.reveal })) policy.reveal = raw.reveal;
        else authorization.attenuated = true;
      }
      if (Object.keys(policy).length) out[itemId] = policy;
    }
    return out;
  }

  private async persistTaskCredentialPolicies(task: TaskRecord): Promise<void> {
    const organizationId = (await this.deps.store.getProject(task.projectId))?.organizationId ?? 'org_personal';
    const authorization = task.params?._authorization as { credentialPolicies?: VaultTaskPolicyOverrides } | undefined;
    (await new VaultItems(this.deps.store, undefined, undefined, organizationId)
      .setTaskPolicies(task.id, authorization?.credentialPolicies ?? {}));
  }

  private async inheritTaskDelegation(source: TaskRecord, target: TaskRecord): Promise<TaskRecord> {
    const agentAuthorizations = (await this.inheritAgentDelegations(source, target.id, target.projectId));
    if (agentAuthorizations) {
      (await this.deps.store.patchTaskParams(target.id, { _agentAuthorization: agentAuthorizations }));
      target = (await this.deps.store.getTask(target.id))!;
    }
    const sourceAuthorization = source.params?._authorization as {
      delegationId?: string; scope?: AuthorizationSelection['scope']; projectIds?: string[]; organizationId?: string } | undefined;
    if (!sourceAuthorization?.delegationId) return target;
    const sourceDelegation = sourceAuthorization.delegationId;
    // As far as the copy's tokens reach (`turnAuthority`): its authorization's
    // scope, not only its project, or no turn of a run of an organization-wide
    // series could ever mint.
    const parent = (await this.deps.tokens.deriveHumanDelegation(sourceDelegation, {
      taskId: target.id, ...tokenScopeOf(sourceAuthorization, target.projectId,
        (await this.deps.store.getProject(target.projectId))?.organizationId),
    }));
    (await this.deps.store.updateTaskParams(target.id, { ...target.params,
      _authorization: { ...(target.params._authorization as object), delegationId: parent.id },
      ...(parent.externalIdentities?.githubAccountId
        ? { _githubAccountId: parent.externalIdentities.githubAccountId } : {}) }));
    return (await this.deps.store.getTask(target.id))!;
  }

  // ─── Runs a linked chat sender starts (wiki planned/assistant §3) ─────────

  /** What a person may do in a project now; nothing outside its organization. */
  private async personCapabilities(userId: string, project: Project): Promise<Capability[]> {
    // Without an authorization service the installation trusts its one person.
    if (!this.deps.authorization) return ['*'];
    const organizationId = project.organizationId ?? 'org_personal';
    if (!(await this.deps.store.organizationMembership(organizationId, userId))) return [];
    return this.deps.authorization.capabilitiesAsync(`user:${userId}`, project.id, organizationId);
  }

  /** The person a run the dispatcher starts for an event acts as: the stored
   * event's `actsAs`, set at ingest from a linked chat account and never from
   * a payload or the trigger context it was handed. Refused for good when they
   * may no longer start tasks in the project. */
  private async eventAsker(caller: ScopedToken, trigger: TriggerContext | undefined, projectId: string):
    Promise<{ userId: string; capabilities: Capability[] } | undefined> {
    if (caller.kind !== 'system' || !trigger?.eventId) return undefined;
    const event = (await this.deps.store.getProjectEvent(trigger.eventId));
    if (!event?.actsAs || event.projectId !== projectId) return undefined;
    const project = (await this.deps.store.getProject(projectId));
    const capabilities = project ? (await this.personCapabilities(event.actsAs, project)) : [];
    if (!allows(capabilities, 'task:create')) throw new EventRunRefused('the person who asked cannot start tasks in this project');
    return { userId: event.actsAs, capabilities };
  }

  /** A task's stored grants (its own and each agent's) cut to what `capabilities`
   * allow: never widened. `ownProject`: also limited to the task's project, and
   * without the human delegations they were made with. */
  private narrowedToAsker(params: Record<string, unknown>, capabilities: Capability[], ownProject = false):
    { _authorization: Record<string, unknown>; _agentAuthorization?: Record<string, StoredAgentAuthorization> } {
    const narrow = <T extends Record<string, unknown>>(entry: T): T => {
      const held = Array.isArray(entry.capabilities) ? entry.capabilities as Capability[] : [];
      const kept = attenuate(held, capabilities);
      const { scope, projectIds: _p, organizationId: _o, delegationId: _d, ...rest } = entry;
      const lost = held.some((capability) => !allows(kept, capability)) || ownProject && !!scope;
      return { ...(ownProject ? rest : entry), capabilities: kept, profileAttenuated: entry.profileAttenuated === true || lost } as unknown as T;
    };
    const agents = Object.entries(this.storedAgentAuthorizations({ params } as Pick<TaskRecord, 'params'>));
    return {
      _authorization: narrow((params._authorization ?? {}) as Record<string, unknown>),
      ...(agents.length ? { _agentAuthorization: Object.fromEntries(agents.map(([key, entry]) =>
        [key, narrow(entry as unknown as Record<string, unknown>) as unknown as StoredAgentAuthorization])) } : {}),
    };
  }

  /** Make a series' fresh run act as the person who asked: the series' grants
   * cut to what they hold in the project, for its project only, with their
   * human delegation and GitHub account — so approvals, questions and For me
   * reach them, as for a task they created. */
  private async actAsAsker(series: TaskRecord, run: TaskRecord, asker: { userId: string; capabilities: Capability[] }): Promise<TaskRecord> {
    const organizationId = (await this.deps.store.getProject(run.projectId))?.organizationId;
    const githubAccountId = (await this.deps.githubApp?.activeUserAccountId(asker.userId));
    const delegate = async () => (await this.deps.tokens.delegateLinkedPerson(asker.userId, { taskId: run.id, projectId: run.projectId,
      organizationId, ...(githubAccountId ? { externalIdentities: { githubAccountId } } : {}) })).id;
    const narrowed = this.narrowedToAsker(series.params as Record<string, unknown>, asker.capabilities, true);
    const principal = `user:${asker.userId}`;
    const agents = narrowed._agentAuthorization && Object.fromEntries(await __asyncCollections.map(Object.entries(narrowed._agentAuthorization),
      async ([key, entry]) => [key, { ...entry, principal, ...((series.params._agentAuthorization as Record<string, StoredAgentAuthorization>)[key]?.delegationId
        ? { delegationId: await delegate() } : {}) }] as const));
    const { _githubAccountId: _connector, _agentAuthorization: _agents, ...params } = run.params as Record<string, unknown>;
    (await this.deps.store.updateTaskParams(run.id, { ...params,
      _authorization: { ...narrowed._authorization, principal, delegationId: await delegate() },
      ...(agents ? { _agentAuthorization: agents } : {}),
      ...(githubAccountId ? { _githubAccountId: githubAccountId } : {}) } as unknown as TaskRecord['params']));
    return (await this.deps.store.getTask(run.id))!;
  }

  /** Change the job-shaped grant on a task — before it starts, or in-flight while
   * it runs (SPEC §5.5). The selected profile is always re-attenuated against the
   * immediate bearer, so an agent cannot use a human principal recorded on the
   * draft as a confused deputy. For a running task the change is pushed into the
   * live workflow (which validates the lifecycle window and re-points its grant so
   * the next turn mints from it) BEFORE it's persisted — mirroring updateParams. */
  async setTaskAuthorization(
    token: string,
    taskId: string,
    requested: string | AuthorizationSelection,
    credentialGrants?: string[],
    credentialPolicies?: VaultTaskPolicyOverrides,
    options: { allowAttenuation?: boolean; acceptAttenuation?: boolean; preserveCredentialGrants?: boolean;
      /** Granting it to start it: a refusal's summons also starts it once approved. */
      queue?: boolean } = {},
  ): Promise<TaskRecord> {
    const task = (await this.deps.store.getTask(taskId));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    // Drafts, armed triggers, and repeatable series have no running workflow — edit
    // their stored authorization in place. Everything else routes through the live
    // workflow update below (frozen only once it's cancelled/terminal).
    const editInPlace = !!task.params?.draft || task.params?.triggerState === 'armed' || !!task.params?.repeatable;
    const caller = (await this.require(token, 'create_task', { projectId: task.projectId, taskId }));
    const organizationId = (await this.deps.store.getProject(task.projectId))?.organizationId ?? 'org_personal';
    // A fork of an Avatar it may call acts with the Avatar's authorization,
    // whatever is asked for here (src/platform/avatars.ts).
    // A fork of an Authorizer it may call takes what it asks for of the Authorizer's
    // authorization, granted from the Authorizer (src/platform/avatars.ts).
    // Whom the task acts for once this authorizes it: the person this caller acts for.
    const person = (await this.humanBehind(caller, taskId));
    const mainAvatar = (await forkedAvatar(this.deps.store, task.projectId, task.params?.['agent:do'], person));
    if (mainAvatar) {
      const granted = (await this.avatarGrant(mainAvatar, task.projectId, requested,
        credentialGrants ?? (options.preserveCredentialGrants ? (task.params?._authorization as { capabilities?: string[] } | undefined)
          ?.capabilities?.filter((capability) => capability.startsWith('use-credential:')) : undefined)));
      if (!editInPlace) {
        try {
          await this.endedAware(taskId, this.deps.client.workflow.getHandle(taskId)).executeUpdate('updateAuthorization', {
            args: [{ grant: granted.capabilities, grantPrincipal: granted.principal, authorizationProfile: granted.profileId }],
          });
        } catch (e) {
          if (e instanceof EndedRunError) throw e;
          throw new Error(unwrapCause(e));
        }
      }
      (await this.deps.store.patchTaskParams(taskId, { _authorization: { ...granted, ...this.calledFor(granted.principal, person) },
        ...(mainAvatar.githubAccountId ? { _githubAccountId: mainAvatar.githubAccountId } : {}) }));
      return (await this.deps.store.getTask(taskId))!;
    }
    const grantorCaps = (await this.authorizationGrantorCaps(token, caller, requested, organizationId)
      .catch(async (error) => { throw error instanceof CapabilityError && typeof requested !== 'string'
        ? await this.authorizationGap(token, task.projectId, requested, { kind: 'task', taskId }, { canLimit: false }) : error; }));
    const authorization = this.deps.authorization
      ? (await this.deps.authorization.taskGrant(caller.principal, task.projectId, requested, grantorCaps))
      : { profileId: typeof requested === 'string' ? requested : requested.level, capabilities: caller.caps, attenuated: false };
    const profileAttenuated = authorization.attenuated;
    const missingCredentialGrants = (await this.applyCredentialGrants(authorization, credentialGrants, caller, organizationId));
    const priorAuthorization = task.params?._authorization as {
      credentialPolicies?: VaultTaskPolicyOverrides; delegationId?: string; principal?: string;
      attenuationAccepted?: boolean; level?: string; scope?: string; projectIds?: string[]; capabilities?: string[];
      missingCredentialGrants?: string[]; heldBack?: Capability[];
    } | undefined;
    // What a task without a computer held back stays held back at any level.
    if (priorAuthorization?.heldBack?.length)
      authorization.capabilities = withoutCapabilities(authorization.capabilities, priorAuthorization.heldBack);
    if (options.preserveCredentialGrants) for (const capability of priorAuthorization?.capabilities ?? []) {
      if (capability.startsWith('use-credential:') && !authorization.capabilities.includes(capability))
        authorization.capabilities.push(capability);
    }
    const priorPolicies = priorAuthorization?.credentialPolicies;
    const policies = credentialPolicies === undefined
      ? (priorPolicies ?? {})
      : (await this.credentialPolicyOverrides(
        (await this.deps.store.getProject(task.projectId))?.organizationId ?? 'org_personal',
        credentialPolicies,
        caller.caps,
        authorization,
      ));
    const sameSelection = typeof requested === 'string'
      ? requested === priorAuthorization?.level
      : requested.level === priorAuthorization?.level
        && requested.scope === priorAuthorization?.scope
        && JSON.stringify(requested.projectIds ?? []) === JSON.stringify(priorAuthorization?.projectIds ?? []);
    // A limit accepted before stays accepted only for what it covered.
    const acceptedBefore = sameSelection && priorAuthorization?.attenuationAccepted === true
      && missingCredentialGrants.every((grant) => priorAuthorization.missingCredentialGrants?.includes(grant));
    const limited = profileAttenuated || missingCredentialGrants.length > 0;
    const attenuationAccepted = limited && (options.acceptAttenuation === true || acceptedBefore);
    if ((typeof requested !== 'string' && profileAttenuated || missingCredentialGrants.length)
      && !(editInPlace && options.allowAttenuation) && !attenuationAccepted)
      throw await this.authorizationGap(token, task.projectId,
        typeof requested === 'string' ? selectionOf(authorization, task.projectId) : requested,
        { kind: 'task', taskId, queue: options.queue }, { credentialGrants: missingCredentialGrants });
    const authorizationScope = authorization as typeof authorization & {
      scope?: 'projects' | 'organization' | 'global'; projectIds?: string[]; organizationId?: string;
    };
    // Every authorization update must mint fresh delegated provenance with the
    // new scope. Reusing the old delegation is not merely stale metadata: a
    // project-scoped draft promoted to Administrator would otherwise keep its
    // project-only human delegation, then fail before its first agent turn when
    // the workflow mints an organization-scoped token from it. An authorization
    // update is itself carried by a verified bearer, so it is the correct
    // authority boundary both for backfilling historical tasks and for changing
    // scope. Never infer a subject from `principal`, and never replace a task's
    // already-pinned account with the caller's currently-active account.
    const pinnedGithubAccountId = typeof task.params?._githubAccountId === 'string'
      ? task.params._githubAccountId : undefined;
    const kept = this.keptGithubAccount(task);
    const newAccount = kept.githubAccountId ? kept : (await this.newTaskGithubAccount(caller));
    const delegatedGithubAccountId = newAccount.githubAccountId;
    const delegationScope = {
      projectId: authorizationScope.scope ? undefined : task.projectId,
      projectIds: authorizationScope.scope === 'projects' ? authorizationScope.projectIds : undefined,
      organizationId: authorizationScope.scope === 'global' ? undefined
        : (authorizationScope.organizationId ?? organizationId),
    };
    const delegation = (await this.delegateTaskHuman(token, caller, {
      taskId, ...delegationScope,
      externalIdentities: delegatedGithubAccountId ? { githubAccountId: delegatedGithubAccountId } : undefined,
      githubAccountChosenByPerson: newAccount.chosenByPerson,
      keepsGithubAccountOf: kept.keepsGithubAccountOf,
    })) ?? (await this.keepPersonOf(caller, priorAuthorization?.delegationId, delegationScope));
    if (!editInPlace) {
      // The workflow validator is the single source of truth for the in-flight
      // window; if it rejects (cancelled / past the point of no return / already
      // finished) we surface that and leave the stored authorization untouched.
      try {
        await this.endedAware(taskId, this.deps.client.workflow.getHandle(taskId)).executeUpdate('updateAuthorization', {
          args: [{
            grant: authorization.capabilities,
            grantPrincipal: caller.principal,
            authorizationProfile: authorization.profileId ?? (typeof requested === 'string' ? requested : requested.level),
          }],
        });
      } catch (e) {
        if (e instanceof EndedRunError) throw e;
        throw new Error(unwrapCause(e));
      }
    }
    // Authorizing it again is a fresh delegation: what revoked the last one is history.
    const { delegationId: _staleDelegationId, revokedBy: priorRevokedBy, armedWhenWithdrawn, calledFor: _staleCalledFor, ...priorAuthorizationWithoutDelegation }
      = (priorAuthorization ?? {}) as typeof priorAuthorization & { revokedBy?: RevokedBy; armedWhenWithdrawn?: boolean; calledFor?: string };
    (await this.deps.store.patchTaskParams(taskId, {
      _authorization: { ...priorAuthorizationWithoutDelegation, ...authorization, profileAttenuated,
        principal: caller.principal, ...this.calledFor(caller.principal, person), credentialPolicies: policies,
        ...(delegation ? { delegationId: delegation.id } : {}),
        missingCredentialGrants: missingCredentialGrants.length ? missingCredentialGrants : undefined,
        attenuationAccepted: limited ? attenuationAccepted : undefined },
      ...(!pinnedGithubAccountId && delegation?.externalIdentities?.githubAccountId
        ? { _githubAccountId: delegation.externalIdentities.githubAccountId } : {}),
    }));
    let updated = (await this.deps.store.getTask(taskId))!;
    (await this.persistTaskCredentialPolicies(updated));
    // Agents whose authority inherits the task's level or vault grants follow it.
    const agentAuthorizations = this.storedAgentAuthorizations(updated);
    const inheriting = Object.entries(agentAuthorizations)
      .filter(([, entry]) => !entry.requested?.authorization || !entry.requested?.credentialGrants);
    if (inheriting.length) {
      for (const [key, entry] of inheriting) agentAuthorizations[key] = await this.agentAuthorizationFor(token, caller, updated, key,
        entry.requested ?? {}, { mayAttenuate: true, accepted: true, prior: entry, force: true });
      (await this.deps.store.patchTaskParams(taskId, { _agentAuthorization: agentAuthorizations }));
      updated = (await this.deps.store.getTask(taskId))!;
    }
    const requests = new PermissionRequests(this.deps.store, organizationId);
    for (const request of (await requests.requests({ taskId, status: 'pending' }))) {
      // A claimed request is being decided — possibly by the manual approval
      // that is making this very update — and that decision finishes it.
      const claim = (await requests.claim(request.id));
      if (!claim) continue;
      try {
        if ((await requests.requests()).find((candidate) => candidate.id === request.id)?.status !== 'pending') continue;
        if ((await this.permissionRequestSatisfied((await this.deps.store.getTask(taskId))!, request)))
          await this.finishPermissionDecision(requests, request, 'approve', decidingPrincipal(caller), true, claim);
      } finally {
        (await requests.release(request.id, claim));
      }
    }
    if (priorRevokedBy && updated.params?.repeatable)
      (await this.carryRunsOn(token, updated, requested, credentialGrants, credentialPolicies, options));
    // The project's Authorizer, now granted all it asks for by someone who may set
    // the project's routes (approving its request, say), decides from now on.
    if (updated.params?.judge && judgeAuthorized((await this.deps.store.getTask(taskId))!)
      && (await projectJudge(this.deps.store, task.projectId))?.task.id === taskId && (await this.maySetRoutes(token, task.projectId)))
    {
      (await activateJudge(this.deps.store, task.projectId));
      await this.adoptActiveJudge(task.projectId, taskId);
    }
    return armedWhenWithdrawn ? (await this.rearmWithdrawn(updated)) : updated;
  }

  /**
   * Authorizing again undoes what withdrawing the task's permission did
   * (`markDelegationWithdrawn`, `refuseWithdrawnSeries`): a series or task
   * that was armed then is armed again, on the triggers it kept, so nobody has
   * to re-arm a dozen automations by hand after "Sign out everywhere" — and
   * none forgotten stops for good. One armed again since, or stripped of its
   * triggers, is left as it is. Missed schedule occurrences are not replayed:
   * it is armed afresh, as when first queued. A trigger that no longer
   * validates (a dependency deleted meanwhile) leaves it an authorized draft,
   * and the caller is told why, to fix its triggers and queue it.
   */
  private async rearmWithdrawn(task: TaskRecord): Promise<TaskRecord> {
    if (task.params?.triggerState === 'armed' || !task.params?.draft || !hasActiveTriggers(task.params)) return task;
    try {
      return (await this.armStoredTask(task.id));
    } catch (error) {
      throw new ValidationError(`Authorized again, but it could not be armed again: ${error instanceof Error ? error.message : String(error)}. `
        + 'Fix its triggers and queue it.');
    }
  }

  /**
   * A series authorized again carries on the runs stopped with it ("Sign out
   * everywhere" marks them `revokedBy.series`): each is authorized again the
   * same way, by the same caller, and one that stopped on it is retried. They
   * were listed once, as the series (For me), so they are carried on once.
   * A run the caller may not authorize stays stopped, with its own Authorize again.
   */
  private async carryRunsOn(token: string, series: TaskRecord, requested: string | AuthorizationSelection,
    credentialGrants: string[] | undefined, credentialPolicies: VaultTaskPolicyOverrides | undefined,
    options: { allowAttenuation?: boolean; acceptAttenuation?: boolean }): Promise<void> {
    for (const run of (await this.deps.store.runsOf(series.id))) {
      const revokedBy = (run.params?._authorization as { revokedBy?: RevokedBy } | undefined)?.revokedBy;
      if (revokedBy?.series !== series.id || ['done', 'cancelled', 'failed'].includes(String(run.lastView?.status ?? ''))) continue;
      try {
        (await this.setTaskAuthorization(token, run.id, requested, credentialGrants, credentialPolicies,
          { acceptAttenuation: options.acceptAttenuation, allowAttenuation: options.allowAttenuation, preserveCredentialGrants: credentialGrants === undefined }));
        const view = (await this.deps.store.getTask(run.id))?.lastView;
        if (view?.status === 'blocked' && isDelegationStop(view.error) && view.actions?.some((action) => action.name === SIG.retry))
          (await this.signalTask(token, run.id, SIG.retry));
      } catch (error) {
        console.warn(`  • could not carry on run ${run.id} of ${series.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /**
   * The refusal for granting more than the caller holds (SPEC §8.2), the same
   * for a person and an agent: what is missing, whom to summon (the lowest
   * level audience that can grant all of it) and the API calls that proceed —
   * an authorization request to that audience, or cutting the grant back to the
   * caller's own authorization. The console turns it into one dialog.
   */
  async authorizationGap(
    token: string,
    projectId: string,
    authorization: AuthorizationSelection,
    target: { kind: 'new-task' } | { kind: 'task'; taskId: string; queue?: boolean; participant?: string },
    options: { canLimit?: boolean; credentialGrants?: Capability[] } = {},
  ): Promise<AuthorizationGrantError> {
    const credentialGrants = options.credentialGrants?.length ? options.credentialGrants : undefined;
    const targets = await this.authorizationEscalationTargets(token, { projectId, authorization, credentialGrants }).catch(() => undefined);
    const missingCapabilities = targets?.missingCapabilities ?? credentialGrants ?? [];
    const summon = targets?.summon;
    const credentialNames = (targets?.credentials ?? []).map((credential) => credential.label);
    const summary = await this.authorizationSummary(projectId, authorization)
      + (credentialNames.length ? ` with ${credentialNames.join(', ')}` : '');
    const request = (taskTarget: string) => `POST /api/authorization-requests?projectId=${projectId} with `
      + `{"target":${taskTarget},"authorization":${JSON.stringify(authorization)},`
      + `${credentialGrants ? `"credentialGrants":${JSON.stringify(credentialGrants)},` : ''}"audience":["${summon}"]}`;
    const limit = options.canLimit === false ? undefined
      : target.kind === 'task' && target.participant ? `retry with acceptAttenuation: ["${target.participant}"]`
        : target.kind === 'task' ? `PATCH /api/tasks/${target.taskId}/authorization with acceptAttenuation: true`
          : 'retry with acceptAttenuation: true';
    const ask = !summon ? 'nobody in this organization can grant all of it'
      : target.kind === 'new-task'
        ? `summon ${summon}: create it with draft: true and allowAttenuation: true, then ${request('{"kind":"task","taskId":"<its id>","queueAfterApproval":true}')}; it starts once approved`
        : `summon ${summon}: ${request(`{"kind":"task","taskId":"${target.taskId}"${target.participant ? `,"participant":"${target.participant}"` : ''}${target.queue ? ',"queueAfterApproval":true' : ''}}`)}`;
    const next = limit ? `To proceed, ${limit} to use only your own authorization, or ${ask}.` : `To proceed, ${ask}.`;
    const shown = missingCapabilities.slice(0, 4).join(', ') + (missingCapabilities.length > 4 ? ` and ${missingCapabilities.length - 4} more` : '');
    return new AuthorizationGrantError(
      `you cannot grant the ${target.kind === 'task' && target.participant ? participantLabel(target.participant) : 'agent'} more authorization than you have: `
      + `${summary}${shown ? ` needs ${shown}` : ''}. ${next}`,
      { summary, missingCapabilities, ...(summon ? { summon } : {}), next, ...(credentialGrants ? { credentialGrants } : {}) });
  }

  /** "Project maintainer · Site", "Developer · 3 projects", "Administrator · Acme". */
  private async authorizationSummary(projectId: string, authorization: AuthorizationSelection): Promise<string> {
    const organizationId = (await this.deps.store.getProject(projectId))?.organizationId ?? 'org_personal';
    const level = (await this.deps.authorization?.profile(authorization.level, undefined, organizationId))?.name ?? authorization.level;
    const projectIds = authorization.projectIds ?? [];
    const scope = authorization.scope === 'global' ? 'every organization'
      : authorization.scope === 'organization' ? ((await this.deps.store.getOrganization(organizationId))?.name ?? 'the organization')
        : projectIds.length === 1 ? ((await this.deps.store.getProject(projectIds[0]!))?.name ?? projectIds[0]!)
          : `${projectIds.length} projects`;
    return `${level} · ${scope}`;
  }

  // ── Per-agent authority (wiki features/collaboration-model) ──────────────────
  // The main agent acts with the task's `_authorization`. Every other agent's
  // spec may carry `authority`; it is attenuated against whoever set it exactly
  // like the task's own and stored per participant in `_agentAuthorization`.

  /** Set (or with `undefined`, clear) the authority of one agent of a task —
   * the Responder (`responder`), a Reviewer (`confirm`, `confirm-2`…) or an
   * agent called in with `@` (`agent-N`). This stores the effective grant its
   * turns use; the agent's spec (its request) lives in the task's params. A
   * running task's agents pick it up at their next turn. */
  async setAgentAuthority(
    token: string,
    taskId: string,
    key: string,
    authority: AgentAuthority | undefined,
    options: { allowAttenuation?: boolean; acceptAttenuation?: boolean } = {},
  ): Promise<TaskRecord> {
    if (key === MAIN_AGENT) throw new ValidationError('the main agent uses the task\'s authorization; change it with the task authorization endpoint');
    if (!isParticipantKey(key)) throw new ValidationError(`"${key}" is not an agent participant of a task`);
    const task = (await this.deps.store.getTask(taskId));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    const caller = (await this.require(token, 'edit_task', { projectId: task.projectId, taskId }));
    return this.applyAgentAuthority(token, caller, task, key, authority, options);
  }

  private async applyAgentAuthority(token: string, caller: ScopedToken, task: TaskRecord, key: string,
    authority: AgentAuthority | undefined, options: { allowAttenuation?: boolean; acceptAttenuation?: boolean }): Promise<TaskRecord> {
    const taskId = task.id;
    const editInPlace = !!task.params?.draft || task.params?.triggerState === 'armed' || !!task.params?.repeatable;
    const next = { ...this.storedAgentAuthorizations(task) };
    const own = normalizeAgentAuthority(authority, participantLabel(key));
    // Cleared, an agent forking another project's agent still reaches it (`withForkReach`).
    const spec = (await this.taskAgentSpecs(task)).specs.get(key);
    const forksAvatar = !!spec && !!(await forkedAvatar(this.deps.store, task.projectId, spec, (await this.deps.store.taskPersonUserId(task.id))));
    const requested = spec && !forksAvatar ? (await this.withForkReach(task, spec, own)) : own;
    if (requested) next[key] = await this.agentAuthorizationFor(token, caller, task, key, requested, {
      mayAttenuate: editInPlace && options.allowAttenuation === true,
      accepted: options.acceptAttenuation === true, prior: next[key], force: true,
    });
    else delete next[key];
    (await this.deps.store.patchTaskParams(taskId, { _agentAuthorization: next }));
    return (await this.deps.store.getTask(taskId))!;
  }

  private storedAgentAuthorizations(task: Pick<TaskRecord, 'params'>): Record<string, StoredAgentAuthorization> {
    const stored = task.params?._agentAuthorization;
    return stored && typeof stored === 'object' && !Array.isArray(stored)
      ? { ...(stored as Record<string, StoredAgentAuthorization>) } : {};
  }

  /** The agents a full set of form values configures, with the keys whose
   * authority the task did not set itself (it came from Task defaults). */
  private agentSpecsOf(manifest: WorkflowManifest | undefined, values: ValueMap, own: ValueMap) {
    const fields = {
      responder: manifest?.params.find((f) => f.type === 'responder')?.name,
      confirm: manifest?.params.find((f) => f.type === 'confirmer')?.name,
    };
    const specs = agentSpecsByParticipant(values, fields);
    const ownSpecs = agentSpecsByParticipant(own, fields);
    const fromDefaults = new Set([...specs].filter(([key, spec]) =>
      authorityKey(spec.authority) !== authorityKey(ownSpecs.get(key)?.authority)).map(([key]) => key));
    return { specs, fromDefaults };
  }

  /**
   * Recompute every agent authority of `task` from `specs`: an agent whose
   * request (and grantor) is unchanged keeps its entry; a changed one is
   * re-attenuated against `caller`; agents without authority, or using an
   * Avatar (which carries its own delegated authority), store nothing. With
   * `keys`, only those participants are touched.
   */
  private async nextAgentAuthorizations(
    token: string, caller: ScopedToken, task: TaskRecord, specs: Map<string, Partial<AgentSpec>>,
    options: { keys?: string[]; mayAttenuate: boolean; accept?: boolean | string[]; fromDefaults?: Set<string>; force?: boolean },
  ): Promise<Record<string, StoredAgentAuthorization>> {
    const prior = this.storedAgentAuthorizations(task);
    const next: Record<string, StoredAgentAuthorization> = options.keys ? { ...prior } : {};
    const keys = options.keys ?? [...specs.keys()];
    for (const key of keys) {
      delete next[key];
      const spec = specs.get(key);
      const own = spec ? normalizeAgentAuthority(spec.authority, participantLabel(key)) : undefined;
      // An agent that forks an Authorizer it may call acts with what it asks for of
      // the Authorizer's authority (all of it when it asks for nothing).
      const avatar = spec && (await forkedAvatar(this.deps.store, task.projectId, spec, (await this.deps.store.taskPersonUserId(task.id))));
      const requested = avatar || !spec ? own : (await this.withForkReach(task, spec, own));
      if (!requested) continue;
      if (avatar) {
        const granted = (await this.avatarGrant(avatar, task.projectId, requested.authorization, requested.credentialGrants));
        next[key] = { ...granted, ...(requested.paymentPolicy ? { paymentPolicy: requested.paymentPolicy } : {}), requested } as StoredAgentAuthorization;
        continue;
      }
      const kept = prior[key];
      const accepted = options.accept === true || (Array.isArray(options.accept) && options.accept.includes(key));
      if (!options.force && kept && kept.principal === caller.principal && authorityKey(kept.requested) === authorityKey(requested)) {
        next[key] = (kept.profileAttenuated || kept.missingCredentialGrants?.length) && !kept.attenuationAccepted && accepted
          ? { ...kept, attenuationAccepted: true } : kept;
        continue;
      }
      next[key] = await this.agentAuthorizationFor(token, caller, task, key, requested, {
        mayAttenuate: options.mayAttenuate, accepted, fromDefaults: options.fromDefaults?.has(key), prior: kept,
      });
    }
    return next;
  }

  /**
   * The authority an agent other than the main one asks for when it forks an
   * agent of another project (a Reviewer forking the organization's CEO): its
   * own, and — when it names no Authorization and the task's does not reach
   * the project it forks from — the task's, plus that project. It is then
   * granted like any agent's own authority (`agentAuthorizationFor`): by
   * whoever sets the agent up, never more than they hold, delegated from them
   * and re-checked on every turn; the task's own agent does not get the
   * project. A main agent's fork is the task's own (`assertForkSourcesReadable`),
   * and an Authorizer's fork acts with the Authorizer's authority.
   */
  private async withForkReach(task: TaskRecord, spec: Partial<AgentSpec>, own: AgentAuthority | undefined)
    : Promise<AgentAuthority | undefined> {
    const sourceId = spec.resumeFrom?.taskId;
    if (own?.authorization || !sourceId) return own;
    const source = (await this.deps.store.taskMetadataAsync(sourceId));
    if (!source || source.projectId === task.projectId) return own;
    const organizationId = (await this.deps.store.projectOrganizationAsync(task.projectId)) ?? 'org_personal';
    if (((await this.deps.store.projectOrganizationAsync(source.projectId)) ?? 'org_personal') !== organizationId) return own;
    const project = (await this.deps.store.getProject(task.projectId));
    const selection = (await this.taskGrants(task)).authorization ?? (project ? (await this.authorizationDefault(project)) : undefined);
    if (!selection || authorizationReaches(selection, source.projectId, task.projectId)) return own;
    return { ...own, authorization: { level: selection.level, scope: 'projects',
      projectIds: [...new Set([...(selection.projectIds?.length ? selection.projectIds : [task.projectId]), source.projectId])] } };
  }

  /** One agent's effective authorization, computed exactly like the task's in
   * `createTask`; omitted parts of the request inherit the task's own. */
  private async agentAuthorizationFor(
    token: string, caller: ScopedToken, task: TaskRecord, key: string, requested: AgentAuthority,
    options: { mayAttenuate: boolean; accepted: boolean; fromDefaults?: boolean; prior?: StoredAgentAuthorization; force?: boolean },
  ): Promise<StoredAgentAuthorization> {
    const project = (await this.deps.store.getProject(task.projectId));
    if (!project) throw new NotFoundError(`no project ${task.projectId}`);
    const organizationId = project.organizationId ?? 'org_personal';
    const inherited = (await this.taskGrants(task));
    const selection = requested.authorization ?? inherited.authorization ?? (await this.authorizationDefault(project))
      ?? { level: 'developer', scope: 'projects' as const, projectIds: [task.projectId] };
    const grantorCaps = (await this.authorizationGrantorCaps(token, caller, selection, organizationId));
    const authorization = this.deps.authorization
      ? (await this.deps.authorization.taskGrant(caller.principal, task.projectId, selection, grantorCaps))
      : { ...selection, profileId: selection.level, capabilities: [...caller.caps], attenuated: false };
    const profileAttenuated = authorization.attenuated;
    const ungranted = (await this.applyCredentialGrants(authorization, requested.credentialGrants ?? inherited.credentialGrants,
      caller, organizationId));
    const missingCredentialGrants = requested.credentialGrants === undefined ? [] : ungranted;
    const limited = profileAttenuated || missingCredentialGrants.length > 0;
    const credentialPolicies = (await this.credentialPolicyOverrides(organizationId,
      requested.credentialPolicies ?? (requested.credentialGrants === undefined ? inherited.credentialPolicies : undefined),
      caller.caps, authorization));
    const sameRequest = !!options.prior && authorityKey(options.prior.requested) === authorityKey(requested);
    const attenuationAccepted = limited && (options.accepted || !!options.fromDefaults
      || sameRequest && options.prior?.attenuationAccepted === true);
    // Like the task's own selection: an explicit level or credential the setter
    // cannot grant is refused unless a draft keeps it for later or the setter
    // accepts the limited package. Task defaults are snapshotted attenuated, never widened.
    if ((requested.authorization && profileAttenuated || missingCredentialGrants.length)
      && !options.mayAttenuate && !attenuationAccepted)
      throw Object.assign(await this.authorizationGap(token, task.projectId, selection,
        { kind: 'task', taskId: task.id, participant: key }, { credentialGrants: missingCredentialGrants }),
        { participant: key, authorization: selection });
    const scoped = authorization as typeof authorization & { scope?: AuthorizationSelection['scope']; projectIds?: string[]; organizationId?: string };
    const kept = this.keptGithubAccount(task);
    const delegation = (await this.delegateTaskHuman(token, caller, {
      taskId: task.id,
      projectId: scoped.scope ? undefined : task.projectId,
      projectIds: scoped.scope === 'projects' ? scoped.projectIds : undefined,
      organizationId: scoped.scope === 'global' ? undefined : (scoped.organizationId ?? organizationId),
      externalIdentities: kept.githubAccountId ? { githubAccountId: kept.githubAccountId } : undefined,
      keepsGithubAccountOf: kept.keepsGithubAccountOf,
    }).catch((error) => {
      // An agent bearer may hold no human subject to delegate; its turns then
      // run without one, as the task's own would.
      if (caller.kind === 'agent') return undefined;
      throw error;
    }));
    return {
      ...authorization, profileAttenuated, principal: caller.principal, credentialPolicies,
      ...(missingCredentialGrants.length ? { missingCredentialGrants } : {}),
      ...(limited ? { attenuationAccepted } : {}),
      ...(delegation ? { delegationId: delegation.id } : {}),
      ...(requested.paymentPolicy ? { paymentPolicy: requested.paymentPolicy } : {}),
      requested,
    };
  }

  /** Refuse to start a task while an agent's limited authority awaits its
   * setter's acceptance (the task-level gate in `queueTask`, per agent). */
  private assertAgentAuthorizationsAccepted(entries: Record<string, StoredAgentAuthorization>): void {
    for (const [key, entry] of Object.entries(entries)) {
      if ((entry.profileAttenuated || entry.missingCredentialGrants?.length) && !entry.attenuationAccepted)
        throw Object.assign(new AuthorizationGrantError(`you cannot grant the ${participantLabel(key)} more authorization than you have`),
          { participant: key, authorization: entry.requested.authorization,
            ...(entry.missingCredentialGrants?.length ? { credentialGrants: entry.missingCredentialGrants } : {}) });
    }
  }

  /**
   * Queueing re-resolves a draft against the current Task defaults, so its
   * agents' authority is re-derived too. An entry whose request and grantor are
   * unchanged is kept; anything else is computed for whoever queues it (so no
   * one starts a draft with authority they could not grant themselves). A
   * limited package nobody accepted refuses the start.
   */
  private async refreshAgentAuthorizationsForQueue(token: string, caller: ScopedToken, task: TaskRecord): Promise<void> {
    const { specs, fromDefaults, resolvable } = (await this.taskAgentSpecs(task));
    if (!resolvable) return;
    const next = (await this.nextAgentAuthorizations(token, caller, task, specs, { mayAttenuate: false, fromDefaults }));
    this.assertAgentAuthorizationsAccepted(next);
    if (Object.keys(next).length || task.params?._agentAuthorization !== undefined)
      (await this.deps.store.patchTaskParams(task.id, { _agentAuthorization: next }));
    (await this.assertForkSourcesReadable((await this.deps.store.getTask(task.id))!, specs));
  }

  /** Every agent other than the main one a stored task configures, resolved
   * against the live defaults as queueing it would. */
  private async taskAgentSpecs(task: TaskRecord) {
    const project = (await this.deps.store.getProject(task.projectId));
    const start = project && this.resolveStart(task.workflow, task.workflowVersion, project.organizationId);
    if (!project || !start) return { specs: new Map<string, Partial<AgentSpec>>(), fromDefaults: new Set<string>(), resolvable: false };
    const overrides = stripPlatformMetadata({ ...task.params }) as ValueMap;
    const resolved = await this.resolveTaskParams(start.manifest, project, overrides);
    const confirmer = start.manifest.params.find((f) => f.type === 'confirmer');
    const group = (await this.deps.store.attemptGroup(task.id));
    if (confirmer && group?.confirmer !== undefined) resolved[confirmer.name] = group.confirmer;
    return { ...this.agentSpecsOf(start.manifest, { ...resolved, ...calledAgentFields(overrides) }, overrides), resolvable: true };
  }

  /** A copy of a task (an attempt, a series run) gets its own delegated
   * provenance for every agent, derived from the source's. */
  private async inheritAgentDelegations(source: TaskRecord, targetId: string, projectId: string)
    : Promise<Record<string, StoredAgentAuthorization> | undefined> {
    const entries = this.storedAgentAuthorizations(source);
    if (!Object.keys(entries).length) return undefined;
    const organizationId = (await this.deps.store.getProject(projectId))?.organizationId;
    const out: Record<string, StoredAgentAuthorization> = {};
    for (const [key, entry] of Object.entries(entries)) {
      const { delegationId, ...rest } = entry;
      out[key] = rest;
      if (!delegationId) continue;
      const derived = (await this.deps.tokens.deriveHumanDelegation(delegationId, {
        taskId: targetId,
        projectId: entry.scope ? undefined : projectId,
        projectIds: entry.scope === 'projects' ? entry.projectIds : undefined,
        organizationId: entry.scope === 'global' ? undefined : (entry.organizationId ?? organizationId),
      }).catch(() => undefined));
      if (derived) out[key].delegationId = derived.id;
    }
    return out;
  }

  /** The project's, else the organization's, default authorization for a task
   * that names none (Task defaults), or undefined when neither sets one. A
   * project-list scope without projects means the task's own project. Always
   * attenuated against the creator, never widened. */
  private async authorizationDefault(project: Project): Promise<AuthorizationSelection | undefined> {
    const own = (await this.deps.store.getSettings(project.id, 'authorization'));
    const org = (await this.deps.store.getSettings(`organization:${project.organizationId ?? 'org_personal'}`, 'authorization'));
    const chosen = (own?.level ? own : org?.level ? org : undefined) as Partial<AuthorizationSelection> | undefined;
    if (!chosen?.level) return undefined;
    const scope = chosen.scope ?? 'projects';
    return scope === 'projects'
      ? { level: chosen.level, scope, projectIds: chosen.projectIds?.length ? chosen.projectIds : [project.id] }
      : { level: chosen.level, scope };
  }

  private async authorizationGrantorCaps(
    token: string,
    caller: ScopedToken,
    requested: string | AuthorizationSelection | undefined,
    organizationId: string,
  ): Promise<Capability[] | undefined> {
    // An authenticated human's durable grants are evaluated independently for
    // every selected project. A task/system bearer must use only its immediate
    // token: looking up the named human would turn it into a confused deputy.
    if (caller.kind === 'human' && caller.principal.startsWith('user:')) return undefined;
    if (!requested || typeof requested === 'string') return caller.caps;
    if (requested.scope === 'projects') {
      for (const projectId of requested.projectIds ?? []) {
        const checked = (await this.authz.check(token, 'task:create', { projectId, organizationId }));
        if (!checked.ok) throw new CapabilityError(`you cannot delegate access to project ${projectId}: ${checked.reason}`);
      }
    } else if (requested.scope === 'organization') {
      if (caller.organizationId !== organizationId || caller.projectId || caller.projectIds?.length)
        throw new CapabilityError('this token cannot delegate organization-wide access');
    } else if (caller.projectId || caller.projectIds?.length || caller.organizationId) {
      throw new CapabilityError('this token cannot delegate global access');
    }
    return caller.caps;
  }

  /** `taskGrant` has already checked an interactive human's durable grants for
   * the selected scope. Preserve that wider authorization when the browser's
   * short-lived API token is intentionally narrowed to the current route's
   * project; non-human callers still attenuate strictly from their bearer. */
  /**
   * The GitHub account a new task acts as — its commits, pull requests and
   * merges: the person's active account now (Profile → GitHub, "Use"), whether
   * they create the task or an agent acting for them does. The task keeps it
   * (`_githubAccountId`), so a later switch never moves work under way; a
   * sub-task shares its parent's (deriveHumanDelegation); an Avatar's fork acts
   * as the Avatar's. An agent's own pin is only the fallback when the person's
   * choice cannot be read: a long-lived agent (a CEO) handing down the account
   * it started with kept every task it made on an account the person had left
   * (#1070).
   */
  private async newTaskGithubAccount(caller: ScopedToken): Promise<{ githubAccountId?: string; chosenByPerson?: boolean }> {
    const chosen = caller.humanSubject
      ? (await this.deps.githubApp?.activeUserAccountId(caller.humanSubject.userId)) : undefined;
    if (chosen) return { githubAccountId: chosen, chosenByPerson: true };
    return { githubAccountId: caller.kind === 'agent' ? caller.externalIdentities?.githubAccountId : undefined };
  }

  /**
   * The GitHub account a task goes on acting as when its delegation is re-made
   * for another scope — a project access request approved, its authorization
   * edited: its own (`_githubAccountId`), with the delegation that carries it
   * as proof for an agent's bearer (`keepsGithubAccountOf`). Never the
   * caller's: granting a task access does not move it to another account.
   */
  private keptGithubAccount(task: Pick<TaskRecord, 'params'>): { githubAccountId?: string; keepsGithubAccountOf?: string; chosenByPerson?: undefined } {
    const pinned = typeof task.params?._githubAccountId === 'string' ? task.params._githubAccountId : undefined;
    if (!pinned) return {};
    const delegationId = (task.params?._authorization as { delegationId?: unknown } | undefined)?.delegationId;
    return { githubAccountId: pinned, ...(typeof delegationId === 'string' ? { keepsGithubAccountOf: delegationId } : {}) };
  }

  private async delegateTaskHuman(token: string, caller: ScopedToken, args: HumanDelegationArgs) {
    return this.deps.authorization && caller.kind === 'human' && caller.principal.startsWith('user:')
      ? (await this.deps.tokens.delegateAuthorizedInteractiveHuman(token, args))
      : (await this.deps.tokens.delegateHuman(token, args));
  }

  /**
   * Spawn a **run** from a series (repeatable template) and start it — a fresh
   * task record linked to the series via `runOf`, with trigger/series metadata
   * stripped so it's a plain one-off execution with its own history. Used on
   * each trigger fire of a repeatable series, and by "Run again".
   */
  async spawnRun(token: string, seriesId: string, trigger?: TriggerContext,
    /** The trigger that fired, whose `title` names the run. */
    cause?: TaskTrigger): Promise<TaskRecord> {
    const series = (await this.deps.store.getTask(seriesId));
    // Scope the check to the series' own project (the run inherits it), so a
    // project-scoped token cannot spawn a run from another project's series.
    const caller = (await this.require(token, 'create_task', { projectId: series?.projectId, taskId: seriesId }));
    if (!series) throw new NotFoundError(`no task ${seriesId}`);
    (await this.assertStoredGrantQueueable(token, caller, series));
    // A run a linked chat sender started acts as them (wiki planned/assistant §3).
    const asker = (await this.eventAsker(caller, trigger, series.projectId));
    // A series' permission that lapsed only by the old clock is re-made first
    // (#1078/#1080); one withdrawn starts nothing: the series is disarmed.
    const source = (await restoreLapsedDelegations(this.deps.store, this.deps.tokens, series));
    if (!asker) (await this.refuseWithdrawnSeries(source));
    // A run an event started carries that event (wiki features/events-and-automations).
    // Each run listens for the series' follow-up triggers; the series never runs.
    const followUpTriggers = normalizeFollowUpTriggers(series.params);
    const inherited = { ...cloneParamsWithoutTriggers(series.params), ...(followUpTriggers.length ? { followUpTriggers } : {}), runOf: seriesId };
    // Its event fills the run title of the trigger that fired; a run by hand is named as its series.
    const shaped = trigger ? applyTriggerContext(series.title, inherited, trigger, eventRunTitle(series.params, cause)) : { title: series.title, params: inherited };
    let run = (await this.deps.store.createTask({
      projectId: series.projectId,
      listId: series.listId,
      title: shaped.title,
      titleManual: series.titleManual !== false || shaped.title !== series.title,
      workflow: series.workflow,
      workflowVersion: series.workflowVersion,
      params: shaped.params,
      parentTaskId: series.parentTaskId,
      createdBy: asker ? { kind: 'user', userId: asker.userId } : (await this.taskCreator(caller, series.projectId)) ?? series.createdBy,
      ...(await this.creationVia(caller)),
      assignee: series.assignee,
      delegate: series.delegate,
      confirmationPolicy: series.confirmationPolicy,
    }));
    run = asker ? (await this.actAsAsker(source, run, asker)) : (await this.inheritTaskDelegation(source, run));
    (await this.persistTaskCredentialPolicies(run));
    (await this.followTriggerSubject(run, trigger));
    const { startType, input } = await this.buildStart(run, false, caller);
    try {
      await withTimeout(
        this.deps.client.workflow.start(startType, { taskQueue: this.deps.taskQueue, workflowId: run.id, workflowTaskTimeout: TASK_WORKFLOW_TASK_TIMEOUT, args: [input] }),
        START_TIMEOUT_MS,
      );
    } catch (e) {
      (await this.deps.store.deleteTask(run.id)); // no orphan run row on a wedged engine
      throw e;
    }
    const started = this.resolveStart(run.workflow, run.workflowVersion,
      (await this.deps.store.getProject(run.projectId))?.organizationId);
    if (started) (await this.saveAgentSnapshot(run.id, started.manifest, input));
    run = (await this.deps.store.getTask(run.id)) ?? run;
    (await this.armer?.armFollowUps?.(run));
    return run;
  }

  /** A series whose permission to act for its person was withdrawn (revoked,
   * or its person no longer has access) can start no run that could act: it is
   * disarmed (back to a draft, its triggers kept) and the start refused, for
   * good — the dispatcher skips the event. Authorizing it again arms it again
   * (`armedWhenWithdrawn`) and carries it on. */
  private async refuseWithdrawnSeries(series: TaskRecord): Promise<void> {
    const delegationId = (series.params?._authorization as { delegationId?: string } | undefined)?.delegationId;
    // (One that only lapsed was restored first, if its grant was on record.)
    const withdrawal = delegationId ? (await this.deps.tokens.withdrawal(delegationId)) : undefined;
    if (!withdrawal) return;
    if (series.params?.triggerState === 'armed') {
      this.armer?.disarm(series.id);
      const { triggerState: _s, triggerLastFiredAt: _f, triggerPending: _p, ...rest } = series.params as Record<string, unknown>;
      const authorization = { ...(rest._authorization as Record<string, unknown> | undefined), armedWhenWithdrawn: true };
      if (!rest.draft) (await this.deps.store.updateTaskParams(series.id, { ...rest, _authorization: authorization, draft: true } as unknown as TaskRecord['params']));
    }
    throw new EventRunRefused(withdrawal === 'no-access'
      ? `"${series.title}" can no longer act for the person who authorized it: they no longer have access here. Authorize it again to run it.`
      : withdrawal === 'lapsed' ? `"${series.title}"'s permission to act for the person who authorized it is no longer on record. Authorize it again to run it.`
        : `"${series.title}"'s permission to act for the person who authorized it was withdrawn. Authorize it again to run it.`);
  }

  /** "Run again": spawn a fresh run from a series on demand. */
  async runAgain(token: string, seriesId: string): Promise<{ startedTaskId: string }> {
    return { startedTaskId: (await this.spawnRun(token, seriesId)).id };
  }

  /**
   * Start an armed triggered task because a trigger fired (called by the
   * dispatcher). `self` starts the armed task itself (a non-repeatable one-off);
   * `clone` spawns a run from the series and leaves the armed template in place
   * (a repeatable series — cron, or any recurring trigger). Re-arms the task on a
   * start failure so a fire is never silently lost.
   */
  async fireTriggeredTask(token: string, taskId: string, mode: 'self' | 'clone' | 'followUp', trigger?: TriggerContext, cause?: TaskTrigger,
    /** `followUp`: what to say instead of the trigger's own words. */
    text?: string): Promise<{ startedTaskId: string; told?: true }> {
    const armed = (await this.deps.store.getTask(taskId));
    const caller = (await this.require(token, 'create_task', { projectId: armed?.projectId, taskId }));
    if (!armed) throw new NotFoundError(`no task ${taskId}`);

    if (mode === 'clone') return { startedTaskId: (await this.spawnRun(token, taskId, trigger, cause)).id };
    if (mode === 'followUp') return this.fireFollowUp(taskId, trigger, cause, text);
    // A one-off task stays its creator's; one a linked chat sender started does
    // only what both may do (wiki planned/assistant §3).
    const asker = (await this.eventAsker(caller, trigger, armed.projectId));

    // Under the task's lock, from its latest params: an edit of the armed task
    // either lands before (and starts with it) or is refused (writeUnstartedParams).
    const { task, shaped, fired } = (await this.deps.store.transaction(async () => {
      (await this.deps.store.lockTask(taskId));
      const task = (await this.deps.store.getTask(taskId)) ?? armed;
      const shaped = trigger ? applyTriggerContext(task.title, task.params as Record<string, unknown>, trigger, eventRunTitle(task.params, cause)) : undefined;
      const fired: Record<string, unknown> = { ...(shaped?.params ?? task.params as Record<string, unknown>), triggerState: 'fired' };
      delete fired.triggerPending;
      if (asker) Object.assign(fired, this.narrowedToAsker(fired, asker.capabilities));
      (await this.deps.store.updateTaskParams(taskId, fired as any));
      return { task, shaped, fired };
    }));
    if (shaped && shaped.title !== task.title) (await this.deps.store.setTaskTitle(taskId, shaped.title));
    (await this.followTriggerSubject(task, trigger));
    try {
      const { startType, input } = await this.buildStart({ ...task, ...(shaped ? { title: shaped.title } : {}), params: fired as TaskRecord['params'] }, false, caller);
      await withTimeout(
        this.deps.client.workflow.start(startType, { taskQueue: this.deps.taskQueue, workflowId: task.id, workflowTaskTimeout: TASK_WORKFLOW_TASK_TIMEOUT, args: [input] }),
        START_TIMEOUT_MS,
      );
      const started = this.resolveStart(task.workflow, task.workflowVersion,
        (await this.deps.store.getProject(task.projectId))?.organizationId);
      if (started) (await this.saveAgentSnapshot(task.id, started.manifest, input));
      (await this.consumeDiscardProgress(taskId));
    } catch (e) {
      // "Already started" is not a failure to compensate for: the execution IS
      // running under this task's workflow id (a duplicate fire, a retried
      // dispatch). Re-arming would leave the row claiming `armed` while the
      // workflow runs, and `src/platform/reconcile.ts` then excludes it from
      // reconciliation forever — the task is permanently invisible to recovery.
      if (e instanceof WorkflowExecutionAlreadyStartedError) return { startedTaskId: taskId };
      (await this.deps.store.updateTaskParams(taskId, { ...(task.params as Record<string, unknown>), triggerState: 'armed' } as any));
      if (shaped && shaped.title !== task.title) (await this.deps.store.setTaskTitle(taskId, task.title));
      throw e;
    }
    return { startedTaskId: taskId };
  }

  /**
   * Start an armed task immediately, bypassing the wait (the UI "Run now"). A
   * repeatable series spawns a run and stays armed; a one-off starts itself and
   * is disarmed.
   */
  async runArmedNow(token: string, taskId: string): Promise<{ startedTaskId: string }> {
    const task = (await this.deps.store.getTask(taskId));
    if (task?.params?.repeatable) return this.runAgain(token, taskId);
    this.armer?.disarm(taskId); // take it off the dispatcher so no later event double-fires
    return this.fireTriggeredTask(token, taskId, 'self');
  }

  /**
   * Delete a task that never started a workflow of its own: a draft, a
   * repeatable series (its runs stay, as ordinary tasks) or a task armed on a
   * trigger. A started task is cancelled instead: deleting it would pull its
   * record out from under a running workflow.
   */
  /** Make a project run itself (wiki features/autonomy): an Authorizer with the
   * project's — or, `organization`, the organization's — full authority that
   * approves requests, plain agent Responder and Reviewer, a `default` wiki page
   * saying there is no human, and a permanent co-ordinator draft holding the same authority. */
  async makeAutonomous(token: string, projectId: string, scope: AutonomyScope = 'project'): Promise<ProjectAutonomy> {
    return setUpAutonomy({ api: this, store: this.deps.store, tokens: this.deps.tokens }, token, projectId, scope);
  }

  /** What `makeAutonomous` set up for a project, if anything. */
  async autonomy(token: string, projectId: string): Promise<ProjectAutonomy | null> {
    (await this.require(token, 'project:read', { projectId }));
    return (await projectAutonomy(this.deps.store, projectId)) ?? null;
  }

  async deleteTask(token: string, taskId: string): Promise<void> {
    const task = (await this.deps.store.getTask(taskId));
    (await this.require(token, 'delete_task', { projectId: task?.projectId ?? '__missing__', taskId }));
    if (!task) throw new NotFoundError('no such task');
    const series = !!task.params?.repeatable && !task.params?.runOf;
    if (!task.params?.draft && !series && task.params?.triggerState !== 'armed')
      throw new ValidationError(coordinatorSetting(task.params) ? 'a started task cannot be deleted; retire it instead (its stage menu\'s Retire)'
        : 'a started task cannot be deleted; cancel it instead');
    this.armer?.disarm(taskId);
    // Deleting the project's Authorizer puts its routes back as they were, and new tasks no longer name it.
    if ((await projectJudge(this.deps.store, task.projectId))?.task.id === taskId)
      await forgetJudgeAsAuthorizer(this.deps.store, task).catch(() => undefined);
    (await removeJudge(this.deps.store, task.projectId, taskId));
    (await this.deps.store.deleteTask(taskId));
  }

  // ─── Project events and incoming webhooks ─────────────────────────────────
  // wiki features/events-and-automations: an outside occurrence is
  // one row in the project's inbox; armed tasks whose event triggers match it
  // start runs that receive it.

  /** Emit a project event as the caller: a task (its runs share one source, so a
   *  poller's re-emits collapse), a person, or a token. Emitting can start runs,
   *  so it needs the same authority as creating a task. */
  async emitProjectEvent(token: string, projectId: string | undefined, input: ProjectEventInput): Promise<{ event: ProjectEvent; duplicate: boolean }> {
    const verified = (await this.deps.tokens.verify(token));
    const callerTask = verified?.taskId && verified.taskId !== '*' ? (await this.deps.store.taskMetadata(verified.taskId)) : undefined;
    // A task's own command (`tavya emit` in its world) need not name its project.
    projectId ??= callerTask?.projectId;
    if (!projectId) throw new ValidationError('name the project to emit the event in');
    const caller = (await this.require(token, 'emit_event', { projectId }));
    const project = (await this.deps.store.getProject(projectId));
    if (!project) throw new NotFoundError(`no project ${projectId}`);
    const trigger = callerTask?.params?.trigger as { hops?: number } | undefined;
    return this.ingestProjectEvent({
      organizationId: project.organizationId ?? 'org_personal', projectId,
      source: callerTask ? `task:${String(callerTask.params?.runOf ?? callerTask.id)}` : caller.principal,
      origin: callerTask ? 'task' : 'external',
      hops: callerTask ? Number(trigger?.hops ?? -1) + 1 : 0,
    }, input);
  }

  /** Record an occurrence whose sender the caller has already authenticated
   *  (a verified webhook, a GitHub delivery, a chat platform). */
  async ingestProjectEvent(from: { organizationId: string; projectId: string; source: string; origin: ProjectEventOrigin; hops: number; actsAs?: string },
    input: ProjectEventInput): Promise<{ event: ProjectEvent; duplicate: boolean }> {
    const normalized = normalizeEventInput(input, () => newId('key'));
    if ('error' in normalized) throw new ValidationError(normalized.error);
    // A repeat of the key is counted on its event (`duplicate`), and the
    // dispatcher's sweep offers it again to the tasks that keep one run per key.
    const { event, created } = (await this.deps.store.recordProjectEvent({
      ...from, ...normalized, occurredAt: normalized.occurredAt ?? Date.now(),
    }));
    if (created) this.armer?.projectEventRecorded?.(event);
    return { event, duplicate: !created };
  }

  // ─── Task store: ready-made tasks ──────────────────────────────────────────
  // src/domain/task-store.ts. An ordinary one runs at once; a repeatable one
  // installs as an ordinary series.

  /** The store for a project: each task says which of the project's tasks
   *  came from it (a repeatable one's series, an ordinary one's runs) and what
   *  the project lacks for it. */
  async listTaskStore(token: string, projectId: string): Promise<Array<Omit<StoreTask, 'task'> & { task: Omit<StoreTask['task'], 'hostedPrompt'>;
    repeatable: boolean; installed: string[]; missing: StoreNeed[];
    /** An Authorizer's authority, in plain words, and how far it decides from this project. */
    can?: string; scope?: JudgeScope }>> {
    (await this.require(token, 'list_tasks', { projectId }));
    const project = (await this.deps.store.getProject(projectId));
    if (!project) throw new NotFoundError(`no project ${projectId}`);
    const judge = (await projectJudge(this.deps.store, projectId));
    const tasks = (await this.deps.store.listTasks(projectId));
    const repositories = (await this.deps.store.listProjectRepositories(projectId));
    const has: Record<StoreNeed, boolean> = {
      repository: repositories.length > 0,
      github: repositories.some((entry) => !!entry.repository.gitConnectionId),
      chat: this.deps.broker ? (await this.incomingWebhooks().list(projectId)).some((hook) => !!hook.kind) : false,
    };
    return STORE_TASKS.map((entry) => {
      const { hostedPrompt: _hosted, ...task } = this.storeTaskIn(entry, project);
      const { task: _task, ...template } = entry;
      return { ...template, task,
        repeatable: storeTaskRepeatable({ task }),
        // The project's Authorizer is one per project: an autonomous project's from before the store too.
        installed: template.id === JUDGE_TEMPLATE_ID ? (judge ? [judge.task.id] : [])
          : tasks.filter((candidate) => takenFromStore(candidate, { id: template.id, task }))
            .sort((a, b) => b.createdAt - a.createdAt).map((candidate) => candidate.id),
        missing: storeTaskNeeds({ task, needs: template.needs }).filter((need) => !has[need]),
        ...(template.id === JUDGE_TEMPLATE_ID ? { can: judgeAuthorityText(this.judgeScopeIn(project)), scope: this.judgeScopeIn(project) } : {}) };
    });
  }

  private storePrompt(template: Pick<StoreTask, 'task'>): string {
    return this.deps.hosted ? template.task.hostedPrompt ?? template.task.prompt : template.task.prompt;
  }

  /** How far the project's Authorizer decides: the organization's CEO project's, for the organization. */
  private judgeScopeIn(project: Project): JudgeScope {
    return project.coordinator ? 'organization' : 'project';
  }

  /** A store task as it is in this project: the Authorizer's level and words
   * follow its scope there. */
  private storeTaskIn(template: StoreTask, project: Project): StoreTask['task'] {
    const task = { ...template.task, prompt: this.storePrompt(template) };
    if (template.id !== JUDGE_TEMPLATE_ID) return task;
    const scope = this.judgeScopeIn(project);
    return scope === 'organization'
      ? { ...task, prompt: judgeAvatarPrompt(scope), authorization: { level: 'superadmin', scope: 'organization' } }
      : task;
  }

  /** Where the Authorizer goes when asked for `scope` from `project`: the whole
   * organization is its CEO project's (`project.coordinator`), a project is
   * that project — never the CEO project, whose Authorizer is the organization's. */
  private async judgeProjectFor(project: Project, scope: unknown): Promise<Project> {
    if (scope === undefined) return project;
    if (!JUDGE_SCOPES.includes(scope as JudgeScope)) throw new ValidationError(`scope must be ${JUDGE_SCOPES.join(' or ')}`);
    if (scope === 'project') {
      if (project.coordinator) throw new ValidationError(`${project.name} is the organization's CEO project: its Authorizer decides for the whole organization (scope organization), or choose another project`);
      return project;
    }
    const ceo = project.coordinator ? project : await this.deps.store.organizationCoordinatorProject(project.organizationId ?? 'org_personal');
    if (!ceo) throw new ValidationError('This organization has no CEO project for an organization-wide Authorizer; install it in a project (scope project)');
    return ceo;
  }

  /** Take a task from the store: an ordinary one starts now, a repeatable one
   *  becomes an armed series of the project — as often as asked, each one
   *  its own (say, one per label it builds).
   *  `overrides` customize it as createTask's arguments do, `params` field by
   *  field (what the task form sends when it is opened from the store).
   *  The Authorizer also takes `scope`: `organization` installs it in the
   *  organization's CEO project from any of its projects, `project` in this one. */
  async runStoreTask(token: string, projectId: string, templateId: string,
    { scope, ...overrides }: Omit<Parameters<KarmaxApi['createTask']>[1], 'projectId' | 'templateId'> & { scope?: unknown } = {}): Promise<TaskRecord> {
    const template = STORE_TASKS.find((candidate) => candidate.id === templateId);
    if (!template) throw new NotFoundError(`no store task ${templateId}`);
    if (scope !== undefined && templateId !== JUDGE_TEMPLATE_ID) throw new ValidationError('scope is for the Authorizer only');
    const asked = (await this.deps.store.getProject(projectId));
    if (!asked) throw new NotFoundError(`no project ${projectId}`);
    // Who cannot see the project it was asked from learns nothing of its organization.
    if (scope !== undefined) (await this.require(token, 'list_tasks', { projectId }));
    const project = templateId === JUDGE_TEMPLATE_ID ? await this.judgeProjectFor(asked, scope) : asked;
    projectId = project.id;
    (await this.require(token, 'create_task', { projectId }));
    // The project's Authorizer is one per project: installing it again opens it.
    const judge = templateId === JUDGE_TEMPLATE_ID ? (await projectJudge(this.deps.store, projectId)) : undefined;
    if (judge) return judge.task;
    const task = this.storeTaskIn(template, project);
    const { params, ...rest } = overrides;
    // The authority its agent needs, in this project (or organization); a caller
    // who cannot grant it is told whom to ask, as for any task.
    const level = task.authorization?.level;
    const authorization = !level ? undefined : task.authorization?.scope === 'organization'
      ? { level, scope: 'organization' as const } : { level, scope: 'projects' as const, projectIds: [projectId] };
    return this.createTask(token, { projectId, title: task.title, ...(task.workflow ? { workflow: task.workflow } : {}),
      ...(authorization ? { authorization } : {}), ...(task.credentialGrants ? { credentialGrants: task.credentialGrants } : {}),
      // An Authorizer is saved, never run.
      ...rest, ...(storeTaskIsAvatar(template) ? { draft: true } : {}),
      params: { ...task.params, prompt: task.prompt, ...params, template: template.id } });
  }

  /** A run started by an event follows what the event is about: the issue's
   *  comments, the chat thread's replies reach it as messages, while it runs. */
  private async followTriggerSubject(task: TaskRecord, trigger: TriggerContext | undefined): Promise<void> {
    const subject = trigger?.subject;
    if (!subject) return;
    const added = await this.deps.store.updateFollowUpTriggers(task.id, (current) => current.some((t) => t.kind === 'event' && t.subject === subject && t.type === '*') ? current
      : [...current, { id: newId('fol'), kind: 'event', type: '*', subject, recurring: true, whileRunning: true }]);
    if (added.length) (await this.armer?.armFollowUps?.((await this.deps.store.getTask(task.id)) ?? task));
  }

  /** Who may set a task's follow-up triggers, beyond `task:edit`: firing one
   *  can fork the task with the task's authority, so someone who could not
   *  start it with that authority cannot arrange for it either. Its own agent
   *  already acts with it. */
  private async assertMayFollowUp(token: string, caller: ScopedToken, task: TaskRecord): Promise<void> {
    if (!QUEUEING_WORKFLOWS.has(task.workflow) || task.params?.command) throw new ValidationError('this task has no agent to follow up');
    if (task.lastView?.status === 'cancelled') throw new ValidationError('this task was cancelled, so nothing can follow it up');
    if (caller.kind === 'agent' && caller.taskId === task.id) return;
    (await this.assertStoredGrantQueueable(token, caller, task));
  }

  /** A list from anyone, made safe to store: each trigger has an id (the given
   *  one is kept, so an edit does not re-issue them) and can fire. */
  private async checkedFollowUpTriggers(raw: unknown, projectId: string, taskId?: string): Promise<FollowUpTrigger[]> {
    if (!Array.isArray(raw)) throw new ValidationError('`followUpTriggers` must be a list of triggers');
    if (raw.some((trigger) => !isTrigger(trigger))) throw new ValidationError('each follow-up trigger needs a `kind` of event, schedule or dependency');
    const triggers = (raw as FollowUpTrigger[]).map((trigger) => ({ ...trigger, id: typeof trigger.id === 'string' && trigger.id ? trigger.id : newId('fol') }));
    const organizationId = (await this.deps.store.getProject(projectId))?.organizationId ?? 'org_personal';
    // A dependency in another organization does not exist for it (its outcome is that tenant's data).
    const exists = async (id: string) => { const project = await this.deps.store.taskMetadata(id).then((t) => t && this.deps.store.getProject(t.projectId));
      return !!project && (project.organizationId ?? 'org_personal') === organizationId; };
    const errors = await validateFollowUpTriggers(triggers, { ...(taskId ? { taskId } : {}), exists });
    if (errors.length) throw new ValidationError(errors.join('; '));
    return triggers;
  }

  private async saveFollowUpTriggers(taskId: string, triggers: FollowUpTrigger[]): Promise<void> {
    (await this.deps.store.updateFollowUpTriggers(taskId, () => triggers, { clearPending: true }));
    (await this.armer?.armFollowUps?.((await this.deps.store.getTask(taskId))!));
  }

  /** Add one follow-up trigger, leaving the task's others alone. */
  async addFollowUpTrigger(token: string, taskId: string, trigger: unknown): Promise<FollowUpTrigger> {
    const task = (await this.deps.store.getTask(taskId));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    const caller = (await this.require(token, 'edit_task', { projectId: task.projectId, taskId }));
    (await this.assertMayFollowUp(token, caller, task));
    const [added] = await this.checkedFollowUpTriggers([trigger], task.projectId, taskId);
    const list = await this.checkedFollowUpTriggers([...normalizeFollowUpTriggers(task.params), added], task.projectId, taskId);
    (await this.saveFollowUpTriggers(taskId, list));
    return added!;
  }

  async removeFollowUpTrigger(token: string, taskId: string, triggerId: string): Promise<void> {
    const task = (await this.deps.store.getTask(taskId));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    (await this.require(token, 'edit_task', { projectId: task.projectId, taskId }));
    const current = normalizeFollowUpTriggers(task.params);
    if (!current.some((trigger) => trigger.id === triggerId)) throw new NotFoundError(`no follow-up trigger ${triggerId} on task ${taskId}`);
    (await this.saveFollowUpTriggers(taskId, current.filter((trigger) => trigger.id !== triggerId)));
  }

  async listFollowUpTriggers(token: string, taskId: string): Promise<FollowUpTrigger[]> {
    const task = (await this.deps.store.getTask(taskId));
    (await this.require(token, 'get_task', { projectId: task?.projectId ?? '__missing__', taskId }));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    return normalizeFollowUpTriggers(task.params);
  }

  // ─── To-do list (wiki features/task-status) ─────────────────────────────────
  // Who may message a task may change its list (task:conversation:message);
  // who may read the task reads it. No workflow is involved: the list is rows
  // of the database, so it works whatever the task's stage or workflow.

  private todoService?: TaskTodos;
  private get todos(): TaskTodos {
    return this.todoService ??= new TaskTodos(this.deps.store, Date.now, async (id) => {
      const linked = await this.deps.store.getTask(id);
      const path = await this.todoTaskPath(linked);
      return linked ? { ...(linked.num != null ? { num: linked.num } : {}), ...(path ? { path } : {}) } : undefined;
    });
  }

  /**
   * The task an item names as doing it (`task`: `#12` of the card's project,
   * or a task's id), as its id: only a task the caller may read, so a card
   * never learns of another's end through a link (wiki features/task-status §
   * Work that ends by itself).
   */
  private async todoInputTask<T extends TodoInput>(token: string, card: TaskRecord, input: T): Promise<T> {
    if (typeof input.task !== 'string' || !input.task.trim()) return input;
    let ref: string;
    try { ref = statusTask(input.task)!; } catch (error) { throw new ValidationError((error as Error).message); }
    const num = /^#(\d{1,9})$/.exec(ref)?.[1];
    const linked = num ? await this.deps.store.taskPointerByNumAsync(card.projectId, Number(num)).then((pointer) => pointer && this.deps.store.getTask(pointer.id))
      : /^task_[A-Za-z0-9]{4,40}$/.test(ref) ? await this.deps.store.getTask(ref) : undefined;
    if (!linked) throw new ValidationError(`task ${ref}: no such task${num ? ' in this project (another project\'s task: its id)' : ''}`);
    if (linked.id === card.id) throw new ValidationError('task: an item of its own card is closed by the task\'s end already; name another task');
    await this.require(token, 'get_task', { projectId: linked.projectId, taskId: linked.id });
    return { ...input, task: linked.id };
  }

  /** An item just linked to a task that has already ended is closed at once, as its end would have
   *  (only when the link is set: an agent may reopen an item its task's end closed). */
  private async settleLinkedTodo(input: TodoInput, item: TodoItemView): Promise<boolean> {
    if (input.task === undefined || !item.task || item.section !== 'work' || item.done || item.status === 'dropped') return false;
    const status = (await this.deps.store.getTask(item.task))?.lastView?.status;
    if (status !== 'done' && status !== 'cancelled') return false;
    return (await this.deps.store.settleStatusOnTaskEnd(item.task, status, { ownCard: false })).length > 0;
  }

  /** The task's page in the console: where its derived "You" items are acted on. */
  private async todoTaskPath(task: Pick<TaskRecord, 'id' | 'num' | 'projectId'> | undefined): Promise<string | undefined> {
    const project = task && await this.deps.store.getProject(task.projectId).catch(() => undefined);
    if (!task || !project) return undefined;
    const organization = project.organizationId ? await this.deps.store.getOrganization(project.organizationId).catch(() => undefined) : undefined;
    return taskPath({ id: task.id, ...(task.num != null ? { num: task.num } : {}) }, project, organization);
  }

  /** A caller as the list names it: a person, the task's own agents (one
   *  "Agent"), or another task's agent. */
  private todoCaller(caller: ScopedToken, taskId: string): TodoCaller {
    const userId = speakingUser(caller);
    const actor = userId ? `user:${userId}`
      : caller.kind === 'agent' ? (caller.taskId === taskId ? OWN_AGENT : `task:${caller.taskId}`)
      : caller.principal;
    return { actor, principal: caller.principal, ...(userId ? { userId } : {}) };
  }

  private async todoTask(token: string, taskId: string, write: boolean): Promise<{ task: TaskRecord; caller: TodoCaller }> {
    const task = (await this.deps.store.getTask(taskId));
    const record = (await this.require(token, write ? 'update_todo' : 'get_task', { projectId: task?.projectId ?? '__missing__', taskId }));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    return { task, caller: this.todoCaller(record, taskId) };
  }

  /** `GET /api/tasks/:id/todos`: the items — what the task waits on from people among them — and which Reviews of it wait on the caller. */
  async listTodos(token: string, taskId: string): Promise<TodoList> {
    const { task, caller } = await this.todoTask(token, taskId, false);
    const reader = await this.require(token, 'get_task', { projectId: task.projectId, taskId });
    const snapshot = (await this.deps.store.taskSnapshotAsync(taskId)) ?? undefined;
    const view = snapshot && await this.withLiveWait(taskId, snapshot).catch(() => snapshot);
    return this.todos.list(taskId, caller, view, await this.todoAsks(token, reader, task, view));
  }

  /**
   * What `reader`'s list shows of the task's asks (wiki features/task-status §
   * Derived "You" items): every request of task #1093's catalogue with their
   * part in it — whether they may decide it, else whom it waits on, and its
   * Ignore when theirs — the questions put aside, and who decides its wait
   * and its Review. The same rules as each request's own buttons.
   */
  private async todoAsks(token: string, reader: ScopedToken | undefined, task: TaskRecord, view: TaskView | undefined): Promise<TodoAskContext> {
    const project = await this.deps.store.getProject(task.projectId).catch(() => undefined);
    const organizationId = project?.organizationId ?? 'org_personal';
    const notNowRoute = (itemId: string): TodoRoute => ({ method: 'POST', path: `/api/tasks/${encodeURIComponent(task.id)}/todos/${encodeURIComponent(itemId)}/dismiss` });
    const requests = await taskRequests(this.deps.store, organizationId, task.id,
      reader ? (raw) => this.decideTaskRequest(token, reader, task, organizationId, raw, notNowRoute) : undefined,
      async (request) => (await this.authorizationAskOf(request, task, { token })).question).catch(() => []);
    const names = async (users: string[]) => (await decidersText(this.deps.store, users.map((id) => `user:${id}`))) || undefined;
    let question: TodoAskContext['question'];
    const wait = view?.status === 'waiting' ? view.waitingFor : undefined;
    // Whether the reader answers its wait on people: the rule its Confirm (or Open PR) route asks (decide-request `confirmation`).
    const confirmation = reader && wait?.kind === 'human' ? await this.confirmationDecision(token, reader, task, organizationId,
      view?.stage === 'review' ? 'confirm' : 'openPr', 'confirmation.view', wait) : undefined;
    if (reader && wait?.kind === 'human') {
      question = confirmation!.allow ? { mayDecide: true }
        : { mayDecide: false, ...(confirmation!.whoCanGrantText ? { waitingOn: confirmation!.whoCanGrantText } : {}) };
    } else if (reader && wait?.kind === 'parent' && (wait.reviewerTask || task.parentTaskId)) {
      // A sub-task's parent, or the agent that created a top-level task (#1391): that agent's to answer, nobody's step.
      const above = (wait.reviewerTask ?? task.parentTaskId)!;
      const parent = await this.deps.store.getTask(above).catch(() => undefined);
      question = reader.kind === 'agent' && reader.taskId === above ? { mayDecide: true }
        : { mayDecide: false, waitingOn: `Task ${parent?.num != null ? `#${parent.num}` : above}'s agent` };
    } else if (reader && wait?.kind === 'responder') {
      // Its agent Responder is answering it: not a person's step unless it escalates to them.
      question = { mayDecide: false, waitingOn: 'the Responder' };
    }
    // The agent Responder is answering the main agent's question (or asking its own about it): the main agent's open questions are its.
    const responderAnswers = wait && ((wait.kind === 'responder' && !wait.participant) || wait.participant === 'responder')
      ? { mayDecide: false as const, waitingOn: 'the Responder' } : undefined;
    let review: TodoAskContext['review'];
    if (view?.stage === 'review') {
      const reviewers = await this.deps.store.reviewAudienceOf(task.id).catch(() => [] as string[]);
      const waitingOn = confirmation && !confirmation.allow ? confirmation.whoCanGrantText : await names(reviewers);
      review = { named: !!task.confirmationPolicy, ...(waitingOn ? { waitingOn } : {}),
        // Waiting on people, its Confirm is the rule's: one the reader is asked for but may not give is not theirs.
        ...(confirmation ? { mayDecide: confirmation.allow } : {}) };
    }
    const closureRecord = await this.askClosureRecord(task.id);
    // Its questions are answered by people, and by the tasks it reports to — never by a task reporting to it.
    const answeringTasks = [task.parentTaskId, task.createdBy?.kind === 'task-agent' ? task.createdBy.taskId : undefined]
      .filter((id): id is string => !!id && id !== task.id);
    return { path: await this.todoTaskPath(task), requests, dismissals: await this.askDismissals(task.id),
      closures: readAskClosures(closureRecord), ...(readAsksOpenFrom(closureRecord) !== undefined ? { openFrom: readAsksOpenFrom(closureRecord) } : {}),
      answeringTasks, question, review, ...(responderAnswers ? { responderAnswers } : {}),
      ...(reader && reader.taskId !== task.id ? { notNowRoute } : {}) };
  }

  /**
   * Whether `caller` may answer `task`'s wait on people — Review's Confirm, or
   * opening the proposal a hold keeps — as the engine's `confirmation` rule
   * judges it, with the code it replaced as the shadow comparator at `site`.
   */
  private async confirmationDecision(token: string, caller: ScopedToken, task: TaskRecord, organizationId: string,
    signal: 'confirm' | 'openPr', site: string, waitingFor?: TaskView['waitingFor']): Promise<Decision> {
    const asker = await this.authz.principalOf(caller, token);
    const decision = await this.authz.authorize(asker, { kind: 'decide-request', type: 'confirmation', verb: 'approve', organizationId,
      request: { taskId: task.id, ...(waitingFor ? { waitingFor } : {}) }, signal } as never);
    await this.authz.shadow(site, asker, decision, async () => (await this.authz.can(token, 'task:signal', { projectId: task.projectId, taskId: task.id }))
      && this.legacyMayConfirm(caller, task.id, signal), { taskId: task.id, signal });
    return decision;
  }

  /** The checks the `confirmation` rule replaced (`deliverSignal` after its task:signal gate, before #1246), kept only as its shadow comparator. */
  private async legacyMayConfirm(caller: ScopedToken, taskId: string, signal: 'confirm' | 'openPr'): Promise<boolean> {
    if (signal === 'confirm' && caller.kind === 'agent' && !allows(caller.caps, 'review:approve')) return false;
    const userId = caller.humanSubject?.userId;
    const delegatedReviewer = !userId && caller.kind === 'agent' && allows(caller.caps, 'review:approve');
    if (!userId && !delegatedReviewer) return false;
    const actingUserId = userId ?? (caller.taskId !== '*' ? (await this.deps.store.taskPersonUserId(caller.taskId)) : undefined);
    return !!actingUserId && (await this.deps.store.humanAudience(taskId)).includes(actingUserId);
  }

  /**
   * `reader`'s part in one open request of a task (task #1093): whether they
   * may decide it — the same answer its own route gives, and its buttons
   * show — else whom it waits on, and its Ignore if they may use it.
   */
  private async decideTaskRequest(token: string, reader: ScopedToken, task: TaskRecord, organizationId: string, raw: RawRequest,
    notNowRoute: (itemId: string) => TodoRoute): Promise<Pick<RequestRecord, 'mayDecide' | 'waitingOn' | 'dismissRoute' | 'actions'>> {
    const org = `?organizationId=${encodeURIComponent(organizationId)}`;
    const resolve = (base: string, id: string): TodoRoute => ({ method: 'POST', path: `${base}/${encodeURIComponent(id)}/resolve${org}`, body: { action: 'dismiss' } });
    const userId = speakingUser(reader);
    const check = async (capability: Capability, scope: { projectId?: string; organizationId?: string }) =>
      (await this.authz.check(token, capability, { organizationId, ...scope })).ok;
    switch (raw.kind) {
      case 'permission': {
        const view = await this.permissionDecisionView(token, reader, raw.request, task, organizationId);
        return { mayDecide: !!(view.mayApprove || view.mayDeny), ...(view.waitingOn ? { waitingOn: view.waitingOn } : {}),
          ...(view.mayDeny ? { dismissRoute: resolve('/api/permission-requests', raw.request.id) } : {}) };
      }
      case 'authorization': {
        const view = await this.authorizationDecisionView(token, reader, raw.request);
        return { mayDecide: !!(view.mayApprove || view.mayDeny), ...(view.waitingOn ? { waitingOn: view.waitingOn } : {}),
          ...(view.mayDeny ? { dismissRoute: resolve('/api/authorization-requests', raw.request.id) } : {}) };
      }
      case 'credential': {
        const view = await this.credentialDecisionView(token, reader, raw.request, organizationId);
        return { mayDecide: !!(view.mayApprove || view.mayDeny), ...(view.waitingOn ? { waitingOn: view.waitingOn } : {}),
          ...(view.mayDismiss ? { dismissRoute: { method: 'POST', path: `/api/vault/requests/${encodeURIComponent(raw.request.id)}/resolve${org}`, body: { action: 'dismiss' } } } : {}) };
      }
      case 'connection': case 'account': case 'project-account': {
        const c = raw.request;
        // A request for people's own accounts: their owners decide (wiki features/personal-items);
        // a person's account: its owner; a project's: its maintainers; a task's new one: who may edit it.
        // The rule the connection routes decide by (src/platform/authz/rules/requests.ts).
        const owners = raw.kind === 'connection' && c.offers?.length ? await offeredOwners(this.deps.store, c) : undefined;
        const asker = await this.authz.principalOf(reader, token);
        const judge = (verb: 'approve' | 'dismiss') => this.authz.authorize(asker, { kind: 'decide-request', type: 'connection', verb, organizationId,
          request: { id: c.id, taskId: c.taskId ?? task.id, ownerId: raw.kind === 'account' ? c.ownerId : undefined,
            ownerProjectId: raw.kind === 'project-account' ? c.ownerProjectId : undefined, offers: c.offers, label: c.label },
          ...(owners?.length ? { offeredOwners: owners } : {}) } as never);
        const decide = await judge('approve');
        const ignore = decide.allow ? decide : await judge('dismiss');
        const waitingOn = decide.allow ? undefined : decide.whoCanGrantText ?? (decide.whoCanGrant?.length ? await this.authz.names(decide.whoCanGrant) : undefined);
        return { mayDecide: decide.allow, ...(waitingOn ? { waitingOn } : {}),
          ...(ignore.allow ? { dismissRoute: { method: 'POST', path: `/api/connections/${encodeURIComponent(c.id)}/dismiss${org}` } } : {}) };
      }
      case 'repository-access': {
        const asker = await this.authz.principalOf(reader, token);
        const decision = await this.authz.authorize(asker, { kind: 'decide-request',
          type: 'repository-access', verb: 'approve', organizationId, request: raw.request } as never);
        return { mayDecide: decision.allow, ...(!decision.allow && decision.whoCanGrantText ? { waitingOn: decision.whoCanGrantText } : {}),
          ...(decision.allow ? { dismissRoute: resolve('/api/repository-access-requests', raw.request.id) } : {}) };
      }
      case 'elicitation': {
        // The person whose connection it is; a project's or a Tools connection's: who keeps it — the rule its
        // card and route ask (decide-request `elicitation`, wiki features/mcp-elicitation § Who answers).
        const r = raw.request;
        const deciders = r.deciders;
        const asker = await this.authz.principalOf(reader, token);
        const decision = await this.authz.authorize(asker, { kind: 'decide-request', type: 'elicitation', verb: 'approve',
          organizationId: r.organizationId, request: r } as never);
        // A "You" item is a person's ask: no agent decides it here, whatever the rule lets it do on the card (an Authorizer
        // a card is routed to answers the card itself).
        const may = !!userId && decision.allow;
        await this.authz.shadow('elicitation.todo', asker, { ...decision, allow: may }, async () => !!userId && ('userId' in deciders ? deciders.userId === userId
          : await check(deciders.capability, deciders.projectId ? { projectId: deciders.projectId } : { organizationId })), { requestId: r.id });
        const waitingOn = may ? undefined : decision.allow ? await elicitationDecidersText({ store: this.deps.store,
          people: async () => 'userId' in deciders ? [deciders.userId] : (await this.authz.holders(r.organizationId, [{ capabilities: [deciders.capability],
            ...(deciders.projectId ? { projectId: deciders.projectId } : {}) }])).map((holder) => holder.slice('user:'.length)) }, r) : decision.whoCanGrantText;
        return { mayDecide: may, ...(waitingOn ? { waitingOn } : {}),
          ...(may ? { dismissRoute: { method: 'POST', path: `/api/tasks/${encodeURIComponent(r.taskId)}/elicitations/${encodeURIComponent(r.id)}/dismiss` } } : {}) };
      }
      case 'spend': {
        // A person's card: its owner (or the Authorizer they chose for it) alone decides — never payment:write;
        // an organization's or a project's card: payment:write there (wiki features/personal-items § Cards).
        const card = raw.request.cardId ? await this.deps.store.getCard(raw.request.cardId).catch(() => undefined) : undefined;
        const asker = await this.authz.principalOf(reader, token);
        const decide = await this.authz.authorize(asker, { kind: 'decide-request', type: 'spend', verb: 'approve', organizationId,
          request: { ...raw.request, projectId: task.projectId }, ...(card ? { card } : {}) } as never);
        const waitingOn = decide.allow ? undefined : decide.whoCanGrantText ?? (decide.whoCanGrant?.length ? await this.authz.names(decide.whoCanGrant) : undefined);
        // A spend has no Ignore of its own: it is put aside on the list, as a question is.
        return { mayDecide: decide.allow, ...(waitingOn ? { waitingOn } : {}), ...(decide.allow ? { dismissRoute: notNowRoute(`spend:${raw.request.id}`) } : {}) };
      }
      case 'relay': {
        // A person's computer: they alone (or the Authorizer they chose) decide (wiki features/browsing-relay).
        const owner = raw.request.owner;
        const decider = await personalDecider(this.deps.store, reader, owner, organizationId);
        const may = decider === 'owner' || (decider === 'avatar' && (await relaySettings(this.deps.store, owner)).sharing.decides === 'avatar');
        const waitingOn = may ? undefined : (await this.deps.store.userDisplayName(owner)) ?? 'the computer’s owner';
        const route = `/api/relay/requests/${encodeURIComponent(raw.request.id)}`;
        // Turning it on is done on that computer: nothing to click, only Ignore.
        if (raw.request.want === 'online') return { mayDecide: decider === 'owner',
          ...(decider === 'owner' ? {} : { waitingOn: (await this.deps.store.userDisplayName(owner)) ?? 'the computer’s owner' }),
          ...(decider === 'owner' ? { dismissRoute: { method: 'POST' as const, path: `${route}/deny`, body: { dismiss: true } } } : {}) };
        const requester = raw.request.requester && raw.request.requester !== owner ? (await this.deps.store.userDisplayName(raw.request.requester)) ?? 'their' : undefined;
        return { mayDecide: may, ...(waitingOn ? { waitingOn } : {}),
          ...(may ? { dismissRoute: { method: 'POST', path: `${route}/deny`, body: { dismiss: true } },
            actions: [{ label: 'Allow', primary: true, route: { method: 'POST', path: `${route}/allow`, body: {} }, tip: 'For this task' },
              ...(requester ? [{ label: 'Always', route: { method: 'POST' as const, path: `${route}/allow`, body: { always: true } }, tip: `${possessive(requester)} tasks use it from now on, without asking` }] : []),
              { label: 'Decline', route: { method: 'POST', path: `${route}/deny`, body: {} } }] } : {}) };
      }
      case 'environment': {
        // Whoever may change the project's settings, never the proposing task itself (wiki features/project-environment).
        const may = reader.taskId !== raw.request.taskId && await check('project:settings:write', { projectId: task.projectId });
        const route = `/api/tasks/${encodeURIComponent(raw.request.taskId)}/environment-changes/${encodeURIComponent(raw.request.id)}`;
        const asked = may ? [] : await this.deps.store.humanAudience(task.id, raw.request.audience ?? ['@maintainers']);
        // Apply waits for its checks (wiki features/project-environment § Checks).
        const blocked = environmentApplyBlocked(raw.request);
        const waitingOn = may ? undefined : (await this.authz.names(asked.map((id) => `user:${id}`))) ?? 'someone who may change the project\'s settings';
        return { mayDecide: may, ...(waitingOn ? { waitingOn } : {}),
          ...(may ? { dismissRoute: { method: 'POST', path: `${route}/decline`, body: { dismiss: true } },
            actions: [{ label: 'Apply', primary: true, route: { method: 'POST', path: `${route}/apply`, body: {} },
              ...(blocked ? { disabled: true, tip: blocked } : { tip: 'Every new task gets it' }) },
              { label: 'Decline', route: { method: 'POST', path: `${route}/decline`, body: {} } }] } : {}) };
      }
    }
  }

  /**
   * Whether `caller` may decide a credential request, as its resolve route
   * answers (task #1093): `credential:write` or the asking project's
   * maintainers decide, approving also needs the item's reveal authority
   * (a project's own item: its maintainers); the asking task's parent may
   * decline. Else whom it waits on.
   */
  async credentialDecisionView(token: string, caller: ScopedToken, request: CredentialAccessRequest, organizationId: string):
    Promise<{ mayApprove?: boolean; mayDeny?: boolean; mayDismiss?: boolean; waitingOn?: string }> {
    if (request.status !== 'pending') return {};
    // The rule the resolve route decides by (src/platform/authz/rules/requests.ts).
    const reader = await this.authz.principalOf(caller, token);
    const judge = (verb: 'approve' | 'deny' | 'dismiss') => this.authz.authorize(reader,
      { kind: 'decide-request', type: 'credential', request, organizationId, verb } as never);
    const [approve, deny, dismiss] = [await judge('approve'), await judge('deny'), await judge('dismiss')];
    const waitingOn = approve.allow ? undefined : approve.whoCanGrantText
      ?? (approve.whoCanGrant?.length ? await this.authz.names(approve.whoCanGrant) : undefined);
    return { mayApprove: approve.allow, mayDeny: deny.allow, mayDismiss: dismiss.allow, ...(waitingOn ? { waitingOn } : {}) };
  }

  /** A task's record of the questions its asker withdrew or replaced (kv `todo-asks-closed:<task>`), as stored. */
  private async askClosureRecord(taskId: string): Promise<unknown> {
    const raw = await this.deps.store.kvGet(askClosuresKey(taskId)).catch(() => undefined);
    try { return raw ? JSON.parse(raw) : undefined; } catch { return undefined; }
  }

  /** Questions (and spends) people put aside on a task's list, by item id. */
  private async askDismissals(taskId: string): Promise<AskDismissals> {
    const raw = await this.deps.store.kvGet(askDismissalsKey(taskId)).catch(() => undefined);
    try { return readAskDismissals(raw ? JSON.parse(raw) : undefined).items; } catch { return {}; }
  }

  /**
   * `POST /api/tasks/:id/todos/:itemId/dismiss`: put aside a question, an
   * error to look at, or a spend ("Not now"), without answering it. It leaves
   * the reader's open items and For me; the agent is told — at once if the
   * task would otherwise wait on it for ever, else on its next turn, as it
   * carries on at its deadline anyway. Asked again, it is a new item. A
   * request's Ignore is its own route (the item's `dismissRoute`).
   */
  async dismissTodo(token: string, taskId: string, itemId: string): Promise<TodoList> {
    // A card item of its own: a Needs-you step is put aside for everyone (the
    // agent told on its next turn), anything else put away for this reader
    // alone — that needs only to read the task (wiki features/task-status § Dismiss).
    if (!itemId.includes(':')) {
      const { task, caller } = await this.todoTask(token, taskId, false);
      const row = (await this.deps.store.todoRows(taskId)).find((candidate) => candidate.id === itemId);
      if (row?.section === 'you') await this.require(token, 'update_todo', { projectId: task.projectId, taskId });
      await this.todos.dismissItem(taskId, task.projectId, caller, itemId);
      return this.listTodos(token, taskId);
    }
    const { task, caller } = await this.todoTask(token, taskId, true);
    const list = await this.listTodos(token, taskId);
    const item = list.items.find((candidate) => candidate.id === itemId);
    if (!item?.kind) throw new NotFoundError(`no question or request ${itemId} waits on task ${taskId}`);
    if (item.done || item.dismissed || item.replaced || item.withdrawn) return list;
    if (!item.dismissRoute) throw new CapabilityError(item.kind === 'review' || item.kind === 'review-named'
      ? 'A Review is not put aside: confirm it, or send the task back with a message'
      : `${item.waitingOn ? `This waits on ${item.waitingOn}` : 'This is not yours to put aside'}.`);
    if (!item.dismissRoute.path.startsWith(`/api/tasks/${encodeURIComponent(taskId)}/todos/`))
      throw new ValidationError(`${itemId} is a request: ignore it with its own route (${item.dismissRoute.method} ${item.dismissRoute.path})`);
    const view = task.lastView;
    const at = Date.now();
    const signature = item.wait && view?.waitingFor ? waitSignature(view.waitingFor.detail, view.waitingFor.until) : undefined;
    const { kvUpdate } = await import('../scheduling/state.js');
    await kvUpdate<AskDismissalState>(this.deps.store, askDismissalsKey(taskId), (previous) => {
      const state = readAskDismissals(previous);
      state.items[itemId] = { by: caller.actor, at };
      if (signature && !state.waits.includes(signature)) state.waits = [...state.waits, signature].slice(-50);
      return state;
    });
    await this.deps.store.appendAudit({ principalId: caller.principal, action: 'todo.dismissed', scopeKey: `project:${task.projectId}`,
      detail: { taskId, itemId, kind: item.kind, title: item.title, by: caller.actor } });
    // Off For me with it (materializeInbox), and every open page re-reads.
    await this.deps.store.appendEvent({ taskId, type: 'ask.dismissed', ts: at, payload: { itemId, kind: item.kind, wait: !!item.wait, by: caller.actor } });
    const who = (await this.todos.label(caller.actor)) ?? 'Someone';
    const note = `${who} put aside "${item.title}" (Not now) without answering it.`;
    // A wait with no deadline would wait on a question nobody now sees: the agent hears it now.
    const forever = item.wait && view?.status === 'waiting' && !view.waitingFor?.until;
    if (forever && view?.actions?.some((action) => action.name === SIG.followUp)) {
      try {
        // To the agent whose question it was (a Responder's own, say), whose pause it ends (#1391).
        const asker = view?.waitingFor?.participant && this.sharedConversation(task) ? view.waitingFor.participant : undefined;
        await this.deliverSignal('message_agent', token, task.id, SIG.followUp,
          `${note} Carry on without it, or ask again later if you still need it.`, asker, undefined, undefined, undefined, undefined,
          await this.speaker(await this.require(token, 'message_agent', { projectId: task.projectId, taskId: task.id })));
        return this.listTodos(token, taskId);
      } catch { /* told on its next turn instead */ }
    }
    await this.todos.addAskNotice(taskId, note);
    return this.listTodos(token, taskId);
  }

  /** `POST /api/tasks/:id/status/seen` {ids, seen?}: mark items seen (or new again) for the caller — seen is per person. */
  async markTodosSeen(token: string, taskId: string, ids: unknown, seen = true): Promise<TodoList> {
    const { caller } = await this.todoTask(token, taskId, false);
    await this.todos.markSeen(taskId, caller, ids, seen);
    return this.listTodos(token, taskId);
  }

  /** `PUT /api/tasks/:id/status/now` {text}: the card's "Now" line, standing while the task stays as it is now; '' clears it. */
  async setStatusNow(token: string, taskId: string, text: unknown): Promise<{ now: StatusNow | null }> {
    const { task, caller } = await this.todoTask(token, taskId, true);
    const view = (await this.deps.store.taskSnapshotAsync(taskId)) ?? task.lastView;
    return { now: (await this.todos.setNow(taskId, task.projectId, caller, text, statusState(view))) ?? null };
  }

  /**
   * `POST /api/tasks/:id/asks/:itemId/withdraw` (withdraw_ask): the task takes
   * back something it asked of people — a question or form (one of its "You"
   * items, by id), or a request of any kind it raised (permission,
   * authorization, vault credential, app connection, GitHub repository
   * access, spend, browsing through a person's computer). It closes everywhere: off the task's list, For me and the
   * inbox, no longer answerable. `replaced`: a question the task asks again
   * reworded (`replaces` on pause or escalate_to_human), folded as Replaced
   * by that next ask. Only the asking task does this; people answer, put
   * aside (Not now) or decline. Already closed or answered: returned as it is.
   */
  async withdrawAsk(token: string, itemId: string, input: { reason?: unknown; replaced?: unknown } = {},
    opts: { at?: number; check?: boolean } = {}): Promise<TodoItemView> {
    const verified = await this.deps.tokens.verify(token);
    const taskId = verified?.taskId && verified.taskId !== '*' ? verified.taskId : undefined;
    if (!taskId) throw new CapabilityError('Only the task that asked can withdraw what it asked: answer a question, put it aside (Not now), or decline a request instead');
    const task = await this.deps.store.getTask(taskId);
    const caller = await this.require(token, 'withdraw_ask', { projectId: task?.projectId ?? '__missing__', taskId });
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    const reason = String(input.reason ?? '').trim() || (input.replaced ? 'Asked again, reworded' : 'No longer needed');
    if ([...reason].length > 1_000) throw new ValidationError('reason must be at most 1000 characters');
    const find = async () => (await this.listTodos(token, taskId)).items.find((candidate) => candidate.id === itemId && !!candidate.kind);
    const item = await find();
    if (!item) {
      const open = (await this.listTodos(token, taskId)).items.filter((candidate) => candidate.kind && askOpen(candidate)).map((candidate) => candidate.id);
      throw new NotFoundError(`no question or request ${itemId} on this task${open.length ? `; its open ones: ${open.join(', ')}` : ''}`);
    }
    if (input.replaced && item.kind !== 'question') throw new ValidationError(`${itemId} is a ${item.kind} request: withdraw it, then ask again`);
    if (!askOpen(item) || opts.check) return item;
    const by = decidingPrincipal(caller);
    const project = await this.deps.store.getProject(task.projectId);
    const organizationId = project?.organizationId ?? 'org_personal';
    const emit = async (event: { taskId: string; type: string; ts: number; payload: Record<string, unknown> }) => {
      const seq = await this.deps.store.appendEvent(event);
      this.deps.bus?.emit({ ...event, seq });
    };
    const requestId = item.requestId!;
    switch (item.kind) {
      case 'question': {
        const how: AskClosure['how'] = input.replaced ? 'replaced' : 'withdrawn';
        const at = opts.at ?? Date.now();
        const { kvUpdate } = await import('../scheduling/state.js');
        await kvUpdate<{ items: AskClosures; openFrom?: number }>(this.deps.store, askClosuresKey(taskId), (previous) => {
          const items = readAskClosures(previous);
          const openFrom = readAsksOpenFrom(previous);
          // The task's own agent, as the list names it ("Agent").
          items[itemId] = { how, by: OWN_AGENT, at, reason };
          // Bounded: the oldest closures go first (their messages have long left the open asks).
          return { items: Object.fromEntries(Object.entries(items).sort(([, a], [, b]) => a.at - b.at).slice(-200)),
            ...(openFrom !== undefined ? { openFrom } : {}) };
        });
        await this.deps.store.appendAudit({ principalId: by, action: `ask.${how}`, scopeKey: `project:${task.projectId}`,
          detail: { taskId, itemId, title: item.title, reason } });
        // Off For me with it (materializeInbox), and every open page re-reads.
        await emit({ taskId, type: 'ask.withdrawn', ts: at, payload: { itemId, how, wait: !!item.wait, by } });
        break;
      }
      case 'permission':
        await this.withdrawPermissionRequest(token, { requestId, reason, organizationId });
        break;
      case 'credential': {
        const withdrawn = await new VaultItems(this.deps.store, undefined, undefined, organizationId).withdraw(requestId, by, reason);
        if (withdrawn?.status === 'withdrawn')
          await emit({ taskId, type: 'credential.approval-resolved', ts: Date.now(), payload: { requestId, action: 'withdraw', resolvedBy: by, reason } });
        break;
      }
      case 'connection': case 'account': case 'project-account':
        try { await withdrawConnectionRequest(this.deps.store, requestId, by, reason); }
        catch (error) { throw new ConflictError(error instanceof Error ? error.message : String(error)); }
        break;
      case 'repository-access': {
        const request = (await taskRepositoryAccessRequests(this.deps.store, organizationId, taskId)).find((candidate) => candidate.id === requestId);
        for (const withdrawn of await withdrawRepositoryAccessRequests(this.deps.store, organizationId, taskId, request?.repositoryId))
          await emit({ taskId, type: 'repository-access.approval-resolved', ts: Date.now(), payload: { requestId: withdrawn.id, action: 'withdraw', reason } });
        break;
      }
      case 'spend': {
        const canceled = await this.deps.store.paymentTransaction(async () => {
          const current = await this.deps.store.getPaymentSpendRequest(requestId);
          if (!current || current.taskId !== taskId || !['pending_approval', 'needs_funding'].includes(current.status)) return undefined;
          return this.deps.store.updatePaymentSpendRequest(requestId, { status: 'canceled', reason: `Withdrawn: ${reason}`, resolvedBy: by });
        });
        if (canceled) {
          await this.deps.store.appendAudit({ principalId: by, action: 'payment.request.withdrawn', scopeKey: `project:${task.projectId}`,
            detail: { requestId, taskId, reason } });
          await emit({ taskId, type: 'spend.approval-resolved', ts: Date.now(), payload: { requestId, status: 'canceled', reason } });
        }
        break;
      }
      case 'environment': {
        const change = await environmentChange(this.deps.store, taskId, requestId);
        if (change?.status === 'pending') {
          await updateEnvironmentChange(this.deps.store, taskId, change.id, (current) => current.status !== 'pending' ? undefined
            : { ...current, status: 'withdrawn', withdrawn: { by, reason } });
          await emit({ taskId, type: 'environment.approval-resolved', ts: Date.now(), payload: { requestId, action: 'withdraw', by, reason } });
        }
        break;
      }
      case 'relay': {
        const withdrawn = await withdrawRelayRequest(this.deps.store, requestId, by, reason);
        if (withdrawn) await emit({ taskId, type: 'relay.approval-resolved', ts: Date.now(),
          payload: { requestId, ownerUserId: withdrawn.owner, action: 'withdraw', by, reason } });
        // A wait on it (software-dev RELAY_ONLINE_WAIT) checks again.
        if (withdrawn?.want === 'online') await this.connectionsChanged(taskId).catch(() => undefined);
        break;
      }
      default:
        throw new ValidationError(item.kind === 'attention' ? 'This is tavya asking a person to look at an error, not your question'
          : item.kind === 'authorization' ? 'Whoever created this task asked for its authorization: they withdraw it (withdraw_permission_request)'
          : item.kind === 'elicitation' ? 'An app asked this, not you: it ends with the app\'s tool call'
          : 'A Review is not withdrawn: it is decided');
    }
    return (await find()) ?? item;
  }

  /** `PUT /api/tasks/:id/todos` {order}: put the items in this order. */
  async orderTodos(token: string, taskId: string, order: unknown): Promise<TodoList> {
    const { task, caller } = await this.todoTask(token, taskId, true);
    await this.todos.order(taskId, task.projectId, caller, order);
    return this.listTodos(token, taskId);
  }

  /** `POST /api/tasks/:id/todos`: add an item, or update the one with that `id`. */
  async addTodo(token: string, taskId: string, input: TodoInput): Promise<{ item: TodoItemView; created: boolean }> {
    const { task, caller } = await this.todoTask(token, taskId, true);
    const linked = await this.todoInputTask(token, task, input);
    const result = await this.withTodoAttachments(task, caller, typeof input.id === 'string' ? input.id : undefined, linked,
      (attached) => this.todos.add(taskId, task.projectId, caller, attached));
    if (result.lastYouTicked) await this.todoWake(token, task, result.item);
    const item = await this.settleLinkedTodo(input, result.item) ? await this.todos.item(taskId, result.item.id, caller) : result.item;
    return { item, created: !!result.created };
  }

  /** `PATCH /api/tasks/:id/todos/:itemId`: tick, untick, or edit one's own. */
  async updateTodo(token: string, taskId: string, itemId: string, patch: TodoInput & Record<string, unknown>): Promise<TodoItemView> {
    const { task, caller } = await this.todoTask(token, taskId, true);
    const linked = await this.todoInputTask(token, task, patch);
    const result = await this.withTodoAttachments(task, caller, itemId, linked,
      (attached) => this.todos.update(taskId, task.projectId, caller, itemId, attached as TodoInput & Record<string, unknown>));
    if (result.lastYouTicked) await this.todoWake(token, task, result.item);
    return await this.settleLinkedTodo(patch, result.item) ? await this.todos.item(taskId, itemId, caller) : result.item;
  }

  /** `DELETE /api/tasks/:id/todos/:itemId`: only whoever added it. Its saved attachments go with it. */
  async deleteTodo(token: string, taskId: string, itemId: string): Promise<void> {
    const { task, caller } = await this.todoTask(token, taskId, true);
    const before = await this.deps.store.todoRow(taskId, itemId);
    await this.todos.remove(taskId, task.projectId, caller, itemId);
    await releaseReviewArtifacts(this.deps.store, this.deps.objects, taskId, savedAttachmentIds(before));
  }

  /**
   * A change to an item with its attachments made ready (wiki
   * features/task-status § Attachments): checked as `create_review_info`
   * checks its actions, by the same code and limits, and each file of the
   * task's world saved now — the same snapshot a Review attachment gets, so
   * the item shows what it showed when attached, whatever the world does
   * later. Only the task's own agents attach. Copies nothing names any more
   * (replaced, removed, or saved for a change that was then refused) are
   * deleted afterwards.
   */
  private async withTodoAttachments<T extends { item: TodoItemView }>(task: TaskRecord, caller: TodoCaller, itemId: string | undefined,
    input: TodoInput, change: (input: TodoInput) => Promise<T>): Promise<T> {
    if (input.attachments === undefined) return change(input);
    if (caller.actor !== OWN_AGENT) throw new CapabilityError('only the task\'s own agents attach to its Status items');
    const before = itemId ? await this.deps.store.todoRow(task.id, itemId) : undefined;
    const attachments = await this.savedTodoAttachments(task, input.attachments);
    const saved = savedAttachmentIds({ attachments: attachments ?? undefined });
    let result: T;
    try { result = await change({ ...input, attachments }); } catch (error) {
      await releaseReviewArtifacts(this.deps.store, this.deps.objects, task.id, saved).catch(() => undefined);
      throw error;
    }
    const kept = new Set(savedAttachmentIds(result.item));
    await releaseReviewArtifacts(this.deps.store, this.deps.objects, task.id,
      [...savedAttachmentIds(before), ...saved].filter((id) => !kept.has(id)));
    return result;
  }

  /** Attachments checked, and each file of the task's world saved; null removes them. */
  private async savedTodoAttachments(task: TaskRecord, raw: unknown): Promise<StatusAttachment[] | null> {
    if (raw === null || (Array.isArray(raw) && !raw.length)) return null;
    let actions: StatusAttachment[];
    try { actions = validateReviewActions(raw, 'attachments') as StatusAttachment[]; }
    catch (error) { throw new ValidationError(error instanceof ReviewInfoRejected ? error.message : String(error)); }
    const files = [...new Set(actions.filter((action) => action.kind === 'open' && !isWebTarget(action.target!)).map((action) => action.target!))];
    // Without an object store (a bare self-host) a file opens from the world, as a Review's does.
    if (!files.length || !this.deps.objects) return actions;
    const handle = (await this.deps.store.currentWorld(task.id)) as WorldHandle | undefined
      ?? worldHandleForView(task.lastView, task.id, await this.deps.store.effectiveProjectConfig(task.projectId));
    if (!handle) throw new ValidationError(`attachments: this task has no workspace to read ${files[0]} from; attach a web page (https://…) instead`);
    const saved = new Map<string, string>();
    const access = await this.openCollaborationWorld(task.id, handle);
    try {
      for (const target of files) {
        try { saved.set(target, await snapshotReviewArtifact(this.deps.store, this.deps.objects, access.world, task.id, target)); }
        catch (error) {
          await releaseReviewArtifacts(this.deps.store, this.deps.objects, task.id, saved.values()).catch(() => undefined);
          throw new ValidationError(`attachments: could not save ${target}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } finally { await access.release(); }
    return actions.map((action) => (action.kind === 'open' && saved.has(action.target!) ? { ...action, artifact: saved.get(action.target!)! } : action));
  }

  /**
   * One attachment of a Status item, for whoever may read the task (`POST
   * /api/tasks/:id/status/:itemId/attachment`): the gateway opens it (a
   * file's saved copy) or, for whoever may run review actions, runs it. By
   * `target` for a file (what the page shows), else by `index`.
   */
  async statusAttachment(token: string, taskId: string, itemId: string, pick: { index?: unknown; target?: unknown }): Promise<{ task: TaskRecord; attachment: StatusAttachment }> {
    const { task, caller } = await this.todoTask(token, taskId, false);
    const attachments = (await this.todos.item(taskId, itemId, caller)).attachments ?? [];
    const attachment = typeof pick.target === 'string'
      ? attachments.find((candidate) => candidate.kind === 'open' && candidate.target === pick.target)
      : attachments[Number(pick.index)];
    if (!attachment) throw new NotFoundError('This attachment is no longer on the item');
    return { task, attachment };
  }

  /** What people changed on the list since the agent was last told (its turn's quiet note). Platform-internal. */
  async takeTodoNotice(taskId: string): Promise<string | undefined> {
    return this.todos.takeNotice(taskId);
  }

  /**
   * A person ticked the last open "you" item: the main agent hears it now,
   * as a message from them, while the task is in Do — waiting on them, paused
   * or resting, the agent reads it at once; working, mid-turn. In Review and
   * after, it stays a note for the next turn: a message would take the work
   * back from the person deciding on it.
   */
  private async todoWake(token: string, task: TaskRecord, item: TodoItemView): Promise<void> {
    const view = task.lastView;
    if (!view || view.stage !== 'do' || ['done', 'cancelled', 'failed'].includes(view.status)) return;
    if (!view.actions?.some((action) => action.name === SIG.followUp)) return;
    try {
      const text = await this.todos.wakeMessage(task.id, item);
      await this.deliverSignal('message_agent', token, task.id, SIG.followUp, text, undefined,
        undefined, undefined, undefined, undefined, await this.speaker(await this.require(token, 'message_agent', { projectId: task.projectId, taskId: task.id })));
    } catch { /* the tick stands; the agent reads it on its next turn */ }
  }

  // ─── Bookmarks (wiki features/bookmarks) ────────────────────────────────────
  // Shared pins on a task's messages: who may read the task reads them (on its
  // view, and under Artifacts in Files), who may message it adds and removes
  // them. Rows of the database, never workflow state, so they work whatever
  // the task's stage and never wake an agent.

  private bookmarkService?: TaskBookmarks;
  private get bookmarks(): TaskBookmarks { return this.bookmarkService ??= new TaskBookmarks(this.deps.store); }

  /** The caller as a bookmark records it (as the to-do list names it). */
  private bookmarkCaller(caller: ScopedToken, taskId: string): BookmarkCaller {
    const { actor, principal } = this.todoCaller(caller, taskId);
    return { actor, principal };
  }

  /** Authorize first, against the task's project, so a task the caller cannot read is never told apart from none. */
  private async bookmarkTask(token: string, taskId: string, write: boolean): Promise<{ task: TaskRecord; caller: BookmarkCaller }> {
    const task = (await this.deps.store.getTask(taskId));
    const record = (await this.require(token, write ? 'task:conversation:message' : 'task:read', { projectId: task?.projectId ?? '__missing__', taskId }));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    return { task, caller: this.bookmarkCaller(record, taskId) };
  }

  /** Each with where the console shows it (`path`: the task's address at that message). */
  private async bookmarkPaths(taskId: string, bookmarks: BookmarkView[]): Promise<BookmarkView[]> {
    const pointer = await this.deps.store.taskPointerAsync(taskId);
    const project = pointer && await this.deps.store.getProject(pointer.projectId).catch(() => undefined);
    if (!pointer || !project) return bookmarks;
    const organization = project.organizationId ? await this.deps.store.getOrganization(project.organizationId).catch(() => undefined) : undefined;
    const page = taskPath({ id: taskId, ...(pointer.num != null ? { num: pointer.num } : {}), ...(pointer.attempt ? { attempt: pointer.attempt } : {}) }, project, organization);
    return bookmarks.map((bookmark) => ({ ...bookmark, path: `${page}${messageAnchor(bookmark.role, bookmark.messageId)}` }));
  }

  /** `GET /api/tasks/:id/bookmarks`: every bookmark, in conversation order (`?text=1` with each message in full). */
  async listBookmarks(token: string, taskId: string, options: { text?: boolean } = {}): Promise<{ bookmarks: BookmarkView[] }> {
    const { caller } = await this.bookmarkTask(token, taskId, false);
    const view = await this.deps.store.taskSnapshotAsync(taskId);
    return { bookmarks: await this.bookmarkPaths(taskId, await this.bookmarks.list(taskId, { caller, ...(view ? { view } : {}), ...(options.text ? { text: true } : {}) })) };
  }

  /** `GET /api/tasks/:id/bookmarks/:messageId`: one, with the message in full. */
  async getBookmark(token: string, taskId: string, messageId: string, role = 'do'): Promise<BookmarkView> {
    const { caller } = await this.bookmarkTask(token, taskId, false);
    const view = await this.deps.store.taskSnapshotAsync(taskId);
    return (await this.bookmarkPaths(taskId, [await this.bookmarks.get(taskId, role, messageId, { caller, ...(view ? { view } : {}) })]))[0]!;
  }

  /** `POST /api/tasks/:id/bookmarks` {messageId, role?}: bookmark a message (201; 200 if it already was). */
  async addBookmark(token: string, taskId: string, input: { messageId?: unknown; role?: unknown }): Promise<{ bookmark: BookmarkView; created: boolean }> {
    const { task, caller } = await this.bookmarkTask(token, taskId, true);
    const view = await this.deps.store.taskSnapshotAsync(taskId);
    const creator = task.createdBy?.kind === 'user' ? `user:${task.createdBy.userId}`
      : task.createdBy?.kind === 'task-agent' ? `task:${task.createdBy.taskId}` : undefined;
    // A person's message the workflow has not republished yet is in its events.
    const posted = async (role: string, messageId: string) => (await this.deps.store.eventsOfType(taskId, 'conversation.message'))
      .map((event) => event.payload as { role?: string; message?: Message })
      .find((payload) => (payload.role ?? 'do') === role && payload.message?.id === messageId)?.message;
    const added = await this.bookmarks.add({ id: task.id, projectId: task.projectId, ...(view ? { view } : {}), ...(creator ? { creator } : {}) }, caller, input, posted);
    return { ...added, bookmark: (await this.bookmarkPaths(taskId, [added.bookmark]))[0]! };
  }

  /** `DELETE /api/tasks/:id/bookmarks/:messageId[?role=]`: remove it, whoever added it. */
  async removeBookmark(token: string, taskId: string, messageId: string, role = 'do'): Promise<{ removed: boolean }> {
    const { task, caller } = await this.bookmarkTask(token, taskId, true);
    return { removed: await this.bookmarks.remove(task, caller, role, messageId) };
  }

  /**
   * tavya itself tells a task something (wiki features/metrics: a threshold
   * that fired or recovered, to the organization's CEO). It goes through the
   * queue like any message, so it reaches the agent when the task can take it
   * and waits otherwise; it is nobody's, so it never continues a finished task.
   */
  async sayToTask(taskId: string, text: string, authorLabel: string, by = 'system:metrics'): Promise<void> {
    const message: Message = { id: `u${randomUUID()}`, role: 'user', text, ts: Date.now(), authorLabel };
    await this.withPendingLock(taskId, async () =>
      this.writePending(taskId, [...(await this.readPending(taskId)), { message, role: MAIN_AGENT, by }]));
    await this.flushPendingMessages(taskId);
  }

  /**
   * A follow-up trigger fired: say so to the task. Every firing goes through
   * the queue, durably, first: whether it reaches the agent now, waits, or
   * forks the finished task is `flushPendingMessages`' one decision, so a
   * restart mid-way loses nothing. A one-shot is used up before the delivery,
   * so a fork made from it does not inherit it.
   */
  private async fireFollowUp(taskId: string, context: TriggerContext | undefined, cause: TaskTrigger | undefined, text?: string): Promise<{ startedTaskId: string; told: true }> {
    // A chat reply from someone linked to their account is theirs (wiki planned/assistant §3).
    const asker = context?.eventId ? (await this.deps.store.getProjectEvent(context.eventId))?.actsAs : undefined;
    const message: Message = { id: `u${randomUUID()}`, role: 'user', text: text ?? followUpMessage(cause, context), ts: Date.now(),
      ...(asker ? await this.speaker({ kind: 'human', humanSubject: { userId: asker } }) : { authorLabel: 'Follow-up trigger' }) };
    await this.withPendingLock(taskId, async () =>
      this.writePending(taskId, [...(await this.readPending(taskId)), { message, role: MAIN_AGENT, by: 'system:triggers', fromTrigger: { ...(context ? { context } : {}) } }]));
    const firedId = (cause as FollowUpTrigger | undefined)?.id;
    const before = normalizeFollowUpTriggers((await this.deps.store.getTask(taskId))?.params).length;
    const left = await this.deps.store.updateFollowUpTriggers(taskId, (current) => followUpsAfterFiring(current, firedId), { clearPending: true });
    if (left.length !== before) (await this.armer?.armFollowUps?.((await this.deps.store.getTask(taskId))!));
    await this.flushPendingMessages(taskId);
    return { startedTaskId: taskId, told: true };
  }

  /** Newest first, each with what it did for every armed task it reached. */
  async listProjectEvents(token: string, projectId: string, options: { limit?: number; before?: number; type?: string; source?: string } = {}):
    Promise<Array<ProjectEvent & { claims: ProjectEventClaim[] }>> {
    (await this.require(token, 'list_events', { projectId }));
    const events = (await this.deps.store.listProjectEvents(projectId, options));
    return Promise.all(events.map(async (event) => ({ ...event, claims: (await this.deps.store.listProjectEventClaims(event.id)) })));
  }

  async getProjectEvent(token: string, eventId: string): Promise<ProjectEvent & { claims: ProjectEventClaim[] }> {
    const event = (await this.deps.store.getProjectEvent(eventId));
    (await this.require(token, 'list_events', { projectId: event?.projectId ?? '__missing__' }));
    if (!event) throw new NotFoundError(`no event ${eventId}`);
    return { ...event, claims: (await this.deps.store.listProjectEventClaims(eventId)) };
  }

  private incomingWebhooks(): IncomingWebhooks {
    if (!this.deps.broker) throw new ValidationError('incoming webhooks need the vault');
    return new IncomingWebhooks(this.deps.store, this.deps.broker);
  }

  private async webhookCall<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); } catch (error) {
      if (error instanceof WebhookConfigError) throw error.status === 404 ? new NotFoundError(error.message) : new ValidationError(error.message);
      throw error;
    }
  }

  async listIncomingWebhooks(token: string, projectId: string): Promise<WebhookView[]> {
    (await this.require(token, 'project:settings:read', { projectId }));
    const hooks = this.incomingWebhooks();
    return __asyncCollections.map(await hooks.list(projectId), (hook) => this.webhookView(hooks, hook));
  }

  /** A hook as people see it: a chat bot with the people linked through it,
   *  and who connected it (its guests act as them). */
  private async webhookView(hooks: IncomingWebhooks, hook: IncomingWebhook): Promise<WebhookView> {
    if (!hook.kind) return hook;
    const named = async (userId: string) => (await this.deps.store.userDisplayName(userId)) || undefined;
    const linked = await __asyncCollections.map(await hooks.linked(hook), async (person) => {
      const name = await named(person.userId);
      return { ...person, ...(name ? { name } : {}) };
    });
    const connector = hook.createdBy?.startsWith('user:') ? await named(hook.createdBy.slice(5)) : undefined;
    return { ...hook, linked, ...(connector ? { connectedBy: connector } : {}) };
  }

  /** The secret is in the answer once; it is never shown again. A chat bot
   *  (`kind`) is connected to its platform with `credentials`, at `hookUrl`. */
  async createIncomingWebhook(token: string, projectId: string,
    input: { name: string; type?: string; kind?: string; credentials?: Record<string, string> },
    options: { hookUrl?: (hookId: string) => string; fetcher?: typeof fetch } = {}): Promise<{ hook: IncomingWebhook; secret?: string; verifyToken?: string }> {
    const caller = (await this.require(token, 'project:settings:write', { projectId }));
    const project = (await this.deps.store.getProject(projectId));
    if (!project) throw new NotFoundError(`no project ${projectId}`);
    if (input.kind !== undefined && !isChatPlatform(input.kind)) throw new ValidationError(`unknown chat platform "${input.kind}"`);
    return this.webhookCall(() => this.incomingWebhooks().create({ organizationId: project.organizationId ?? 'org_personal', projectId,
      name: String(input.name ?? ''), ...(input.type ? { type: String(input.type) } : {}), createdBy: caller.principal,
      ...(input.kind ? { kind: input.kind as ChatPlatform, credentials: input.credentials ?? {} } : {}),
      ...(options.hookUrl ? { url: options.hookUrl } : {}), ...(options.fetcher ? { fetcher: options.fetcher } : {}) }));
  }

  private async ownedWebhook(token: string, hookId: string): Promise<IncomingWebhook> {
    const hook = await this.incomingWebhooks().get(hookId);
    (await this.require(token, 'project:settings:write', { projectId: hook?.projectId ?? '__missing__' }));
    if (!hook) throw new NotFoundError(`no webhook ${hookId}`);
    return hook;
  }

  async updateIncomingWebhook(token: string, hookId: string, patch: WebhookPatch): Promise<WebhookView> {
    (await this.ownedWebhook(token, hookId));
    const hooks = this.incomingWebhooks();
    return this.webhookView(hooks, await this.webhookCall(() => hooks.update(hookId, patch)));
  }

  // ─── Chat accounts linked to people (wiki planned/assistant §3) ──────────
  // A person's own: the token's human subject. src/integrations/chat-links.ts.

  /** The person a chat-link call is for. Linking lends their authority in the
   *  bot's project to a chat account, so only they link — signed in, through
   *  no limited app — never a task's agent acting for them. Listing and
   *  removing their links only narrows, so that may. */
  private async chatLinkPerson(token: string, linking = false): Promise<string> {
    const caller = (await this.deps.tokens.verify(token));
    if (!caller) throw new CapabilityError('sign in to link chat accounts');
    if (linking) {
      const grant = caller.identitySessionId ? (await new AppGrants(this.deps.store).get(caller.identitySessionId)) : undefined;
      if (caller.kind !== 'human' || caller.actor?.kind !== 'interactive-human' || grant?.ceiling)
        throw new CapabilityError('only the person themself can link a chat account to their account, signed in without a limited app');
    }
    const userId = caller.humanSubject?.userId;
    if (!userId) throw new CapabilityError('chat accounts are linked to people; this caller acts for nobody');
    return userId;
  }

  private async chatLinkView(link: ChatLink): Promise<ChatLinkView> {
    const hook = await this.incomingWebhooks().get(link.hookId);
    const { hookId: _h, projectId: _p, organizationId: _o, ...rest } = link;
    return { ...rest, bot: { id: link.hookId, name: hook?.name ?? 'Deleted bot', ...(hook?.bot?.username ? { username: hook.bot.username } : {}) } };
  }

  /** What following a link token would link, for its person to confirm. */
  async pendingChatLink(token: string, linkToken: string): Promise<Omit<ChatLinkView, 'id' | 'userId' | 'createdAt'> & { expiresAt: number; linkedToYou: boolean }> {
    const userId = (await this.chatLinkPerson(token));
    const offer = (await new ChatLinks(this.deps.store).pending(String(linkToken ?? '')));
    const hook = offer ? (await this.incomingWebhooks().get(offer.hookId)) : undefined;
    if (!offer || !hook) throw new NotFoundError('This link was used already, expired or is not valid. Message the bot again for a new one.');
    const current = (await new ChatLinks(this.deps.store).find(offer.hookId, offer.platformUserId));
    return { ...(offer.platform ? { platform: offer.platform } : {}), platformUserId: offer.platformUserId,
      ...(offer.platformName ? { platformName: offer.platformName } : {}),
      bot: { id: hook.id, name: hook.name, ...(hook.bot?.username ? { username: hook.bot.username } : {}) },
      expiresAt: offer.expiresAt, linkedToYou: current?.userId === userId };
  }

  /** Link the token's chat user to the signed-in person, on that bot only. */
  async linkChatAccount(token: string, linkToken: string): Promise<ChatLinkView> {
    const userId = (await this.chatLinkPerson(token, true));
    try {
      const link = await new ChatLinks(this.deps.store).redeem(String(linkToken ?? ''), userId);
      if (!(await this.incomingWebhooks().get(link.hookId))) {
        await new ChatLinks(this.deps.store).remove(link);
        throw new NotFoundError('That bot was deleted.');
      }
      return this.chatLinkView(link);
    } catch (error) {
      if (error instanceof ChatLinkError) throw error.status === 404 ? new NotFoundError(error.message) : new ValidationError(error.message);
      throw error;
    }
  }

  /** The person's chat accounts, on every bot. */
  async listChatLinks(token: string): Promise<ChatLinkView[]> {
    const userId = (await this.chatLinkPerson(token));
    return __asyncCollections.map(await new ChatLinks(this.deps.store).forUser(userId), (link) => this.chatLinkView(link));
  }

  async deleteChatLink(token: string, linkId: string): Promise<{ deleted: true }> {
    const userId = (await this.chatLinkPerson(token));
    const links = new ChatLinks(this.deps.store);
    const link = (await links.forUser(userId)).find((candidate) => candidate.id === linkId);
    if (!link) throw new NotFoundError('no such link');
    await links.remove(link);
    return { deleted: true };
  }

  async rotateIncomingWebhook(token: string, hookId: string): Promise<{ hook: IncomingWebhook; secret: string }> {
    (await this.ownedWebhook(token, hookId));
    return this.webhookCall(() => this.incomingWebhooks().rotate(hookId));
  }

  async deleteIncomingWebhook(token: string, hookId: string): Promise<{ deleted: true }> {
    (await this.ownedWebhook(token, hookId));
    await this.incomingWebhooks().delete(hookId);
    return { deleted: true };
  }

  /**
   * A delivery to a hook's public URL. Unknown hooks and bad credentials are the
   * same refusal, so the URL space cannot be probed for valid ids. A chat bot's
   * delivery may be a protocol handshake to `answer` at once, and may carry
   * several mentions; a plain webhook's delivery is one event.
   */
  async receiveIncomingWebhook(hookId: string, delivery: { method?: string; raw: Buffer; contentType?: string; headers: Record<string, string | string[] | undefined>; query: URLSearchParams }):
    Promise<{ answer?: { status: number; body: unknown; text?: boolean }; events: Array<{ event: ProjectEvent; duplicate: boolean }> }> {
    const hooks = this.incomingWebhooks();
    const hook = await hooks.get(hookId);
    const project = hook ? await this.deps.store.getProject(hook.projectId) : undefined;
    const method = delivery.method ?? 'POST';
    const inbound = hook && project && hook.kind ? await hooks.receiveChat(hook, { method, raw: delivery.raw, headers: delivery.headers, query: delivery.query })
      : hook && project && method === 'POST' && await hooks.verify(hook, delivery.raw, delivery.headers, delivery.query) ? undefined : 'refused' as const;
    if (!hook || inbound === 'refused') {
      if (hook) await hooks.noteDelivery(hook.id, 'refused a delivery without a valid signature or token');
      throw new WebhookAuthError();
    }
    const from = { organizationId: hook.organizationId, projectId: hook.projectId, source: `${hook.kind ? 'chat' : 'webhook'}:${hook.id}`, origin: 'external' as const, hops: 0 };
    try {
      const events: Array<{ event: ProjectEvent; duplicate: boolean }> = [];
      if (!inbound) {
        events.push(await this.ingestProjectEvent(from, { type: hook.type, key: webhookDeliveryKey(delivery.headers, delivery.raw),
          payload: parseWebhookBody(delivery.raw, delivery.contentType) }));
      } else {
        const links = new ChatLinks(this.deps.store);
        // Discord takes its answer in the delivery's response, seen only by the sender; the others are posted to.
        const privately = (text: string) => { inbound.answer = { status: 200, body: { type: 4, data: { content: text, flags: 64 } } }; };
        for (const mention of inbound.mentions) {
          // Someone who linked their chat account asks as themselves, if they
          // may start tasks here; anyone else only as a guest the bot allows.
          const link = await links.find(hook.id, mention.author.id);
          if (link && !allows(await this.personCapabilities(link.userId, project!), 'task:create')) {
            const told = await this.chatReplies?.refuse(hook, mention, link.userId, hook.kind !== 'discord');
            if (hook.kind === 'discord') privately(told ?? 'Your account can’t start tasks in this project.');
            continue;
          }
          if (!link && !hooks.admits(hook, mention.author.id)) {
            await hooks.noteAsking(hook.id, { id: mention.author.id, ...(mention.author.name ? { name: mention.author.name } : {}), text: mention.text });
            const told = await this.chatReplies?.decline(hook, mention, hook.kind !== 'discord');
            if (hook.kind === 'discord') privately(told ?? 'Not allowed yet.');
            continue;
          }
          // A reply to the bot's own message belongs to the thread that message answered.
          const thread = mention.thread ? (await this.deps.store.kvGet(chatThreadKey(hook.id, mention.thread))) ?? mention.thread : undefined;
          const { key, url, private: _private, ...payload } = { ...mention, ...(thread ? { thread } : {}) };
          // The subject is the conversation, so a run started by a mention hears the replies in its thread.
          const subject = `${from.source}/${mention.channel.id}/${thread ?? key}`;
          events.push(await this.ingestProjectEvent({ ...from, ...(link ? { actsAs: link.userId } : {}) },
            { type: 'chat.mention', key, subject, payload: { ...payload, ...(url ? { url } : {}) } }));
        }
      }
      if (events.length || !inbound?.answer) await hooks.noteDelivery(hook.id);
      return { ...(inbound?.answer ? { answer: inbound.answer } : {}), events };
    } catch (error) {
      await hooks.noteDelivery(hook.id, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  /** Cancel a task's triggers: disarm it and keep it as an editable draft. */
  async cancelTrigger(token: string, taskId: string): Promise<TaskRecord> {
    const task = (await this.deps.store.getTask(taskId));
    (await this.require(token, 'edit_task', { projectId: task?.projectId, taskId }));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    (await this.disarmToDraft(task));
    return (await this.deps.store.getTask(taskId))!;
  }

  /**
   * Archive or unarchive a logical task, every attempt of it (POST
   * /api/tasks/:id/archive). Archiving only puts it out of the active lists:
   * a started task keeps running. A task that never started — a draft, a task
   * waiting for its trigger, a repeatable series — is a stored form, archived
   * the same way; one that waits for a trigger is disarmed back to a draft
   * first (as Cancel trigger does), since put away it should start nothing.
   * Unarchiving never re-arms: it comes back as the draft it was put away as.
   */
  async setArchived(token: string, taskId: string, archived: boolean): Promise<{ archived: boolean; disarmed: string[] }> {
    const task = (await this.deps.store.getTask(taskId));
    (await this.require(token, 'edit_task', { projectId: task?.projectId ?? '__missing__', taskId }));
    if (!task) throw new NotFoundError('no such task');
    const disarmed: string[] = [];
    if (archived) {
      for (const attempt of (await this.deps.store.attemptsOf(task.id))) {
        if (attempt.params?.triggerState !== 'armed') continue;
        (await this.disarmToDraft(attempt));
        disarmed.push(attempt.id);
      }
    }
    (await this.deps.store.setTaskArchived(taskId, archived));
    return { archived, disarmed };
  }

  /** Take a task off the trigger dispatcher and make it a draft again, its triggers kept. */
  private async disarmToDraft(task: TaskRecord): Promise<void> {
    const taskId = task.id;
    this.armer?.disarm(taskId);
    // Drop dispatcher bookkeeping along with the armed state. Keeping
    // `triggerLastFiredAt` while disarming meant a task paused for days and then
    // re-queued looked, to `catchUpCron`, like a task that had missed an
    // occurrence — so it fired once immediately on being re-queued. Pausing is
    // not missing: a task that was deliberately not armed has nothing to catch up.
    const { triggerState: _s, triggerLastFiredAt: _f, triggerPending: _p, ...rest } = task.params as Record<string, unknown>;
    // Disarmed by hand: authorizing it again leaves it so (`rearmWithdrawn`).
    if ((rest._authorization as { armedWhenWithdrawn?: boolean } | undefined)?.armedWhenWithdrawn) {
      const { armedWhenWithdrawn: _a, ...authorization } = rest._authorization as Record<string, unknown>;
      rest._authorization = authorization;
    }
    (await this.deps.store.updateTaskParams(taskId, { ...rest, draft: true } as any));
  }

  /**
   * Edit a waiting (armed) task in place — its workflow hasn't started, so its
   * stored params (including its triggers) are freely editable, exactly like a
   * draft. `keepArmed` re-arms with the new triggers (Save); otherwise it disarms
   * back to a draft (Return to draft). Removing all triggers also drops it to a draft.
   */
  async updateArmedParams(
    token: string,
    taskId: string,
    params: Record<string, unknown>,
    opts: { replace?: boolean; keepArmed?: boolean; allowAttenuation?: boolean; acceptAttenuation?: boolean | string[] } = {},
  ): Promise<TaskRecord> {
    const task = (await this.deps.store.getTask(taskId));
    const caller = (await this.require(token, 'edit_task', { projectId: task?.projectId, taskId }));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    // A draft stays a draft until it is run. Saving one never arms its triggers
    // or makes it a series: auto-save of a draft with Repeatable ticked used to,
    // mid-edit, because the gateway sends a repeatable task here with keepArmed.
    const keepArmed = opts.keepArmed !== false && !task.params?.draft;
    if (params.paymentPolicy !== undefined)
      params = { ...params, paymentPolicy: withPolicyCurrency(params.paymentPolicy, (await resolvePaymentPolicy(this.deps.store, task.projectId, taskId)).currency) };
    // A fork of an Authorizer acts with (up to) its authorization and spends within
    // its pool, so its own payment policy only narrows the Authorizer's.
    const editorPerson = (await this.humanBehind(caller, taskId));
    const forkOf = (await forkedAvatar(this.deps.store, task.projectId,
      params['agent:do'] ?? task.params?.['agent:do'], editorPerson));
    if (params.paymentPolicy !== undefined && !samePaymentPolicy(params.paymentPolicy, (task.params as any).paymentPolicy)) {
      if (!forkOf) (await this.require(token, 'manage_payments', { projectId: task.projectId, taskId }));
      (await validatePaymentPolicy(this.deps.store, task.projectId, (await this.deps.store.getProject(task.projectId))!.organizationId ?? 'org_personal', params.paymentPolicy));
    }
    this.assertBranchParams(params);
    // Who decides its requests (wiki features/task-authorizer): checked when it changes.
    if (params[AUTHORIZER_FIELD] !== undefined && params[AUTHORIZER_FIELD] !== null
      && !isDeepStrictEqual(params[AUTHORIZER_FIELD], task.params?.[AUTHORIZER_FIELD]))
      params = { ...params, [AUTHORIZER_FIELD]: await this.assertAuthorizerSetting(token, caller, params[AUTHORIZER_FIELD], task) };
    // Platform metadata is written by the platform only, exactly as at creation
    // (PL-2) — a legacy task with no stored `_authorization` would otherwise
    // adopt the caller's.
    params = stripPlatformMetadata({ ...params });
    const project = (await this.deps.store.getProject(task.projectId));
    if (project) this.assertProfilesVisible(params.profiles, project);
    if (project) (await this.normalizeTaskComputer(project, params));
    // Editing params can introduce a `resumeFrom` pointer at another task, so
    // the same source-side conversation check as createTask applies here, and
    // edited triggers the same dependency check.
    (await this.validateAndAuthorizeResumeSources(token, params, task.projectId));
    (await this.authorizeDependencies(token, params));
    // Refused, not authorized, first; then before anything is written.
    if (!unstarted(task)) throw new TaskStartedError('This task has already started');
    const promptFiles = (await this.taskPromptFiles(task.projectId, params));
    if (promptFiles.length) params.files = promptFiles;
    const { archived, profiles, priority, template, judge, _authorization } = task.params;
    const meta = {
      paymentPolicy: (task.params as any).paymentPolicy,
      ...(archived !== undefined ? { archived } : {}),
      ...(template !== undefined ? { template } : {}),
      // What the project's Authorizer does changes only when an edit says so
      // (`judge: false` takes the role away).
      ...(judge !== undefined ? { judge } : {}),
      ...(profiles !== undefined ? { profiles } : {}),
      ...(priority !== undefined ? { priority } : {}),
      // Platform metadata is never form content, so a full-form save keeps all
      // of it: the pinned GitHub account, provenance, and a pending approval
      // (`_awaitingApproval`), whose loss turned a task waiting for approval
      // back into a draft when its form was merely opened (pramana#132).
      ...Object.fromEntries(Object.entries(task.params).filter(([key]) => key.startsWith('_'))),
    };
    const base: Record<string, unknown> = opts.replace ? { ...meta, ...params } : { ...task.params, ...params };
    // Who set its max price: kept while the price is, its editor's once it changes.
    const priceOf = (value: unknown) => { try { return normalizeComputer(value)?.maxPriceMicrosPerHour; } catch { return undefined; } };
    const priceBy = maxPriceSetter({ price: priceOf(task.params?.computer), setter: task.params?.[MAX_PRICE_BY_PARAM] as MaxPriceSetter | undefined },
      priceOf(base.computer), await this.priceSetter(caller));
    if (priceBy) base[MAX_PRICE_BY_PARAM] = priceBy;
    else delete base[MAX_PRICE_BY_PARAM];
    // Kept as stored, read as it is now (a judge saved before 2026-12-02 named retired duties).
    if (params.judge === undefined && base.judge) base.judge = storedJudge(base.judge);
    if (project) (await this.assertAvatarSetting(caller, project, base, taskId));
    assertCoordinatorSetting(base, task.workflow, task.parentTaskId);
    // The project's Authorizer: what it does decides who approves the project's
    // requests, which needs what changing its settings does (src/platform/judge.ts).
    const judgeBefore = (await projectJudge(this.deps.store, task.projectId));
    const wasJudge = judgeBefore?.task.id === taskId ? judgeBefore : undefined;
    // An autonomous project's Authorizer from before the store does all of it until an edit says otherwise.
    const keepsLegacy = !!wasJudge?.legacy && base.judge === undefined;
    const duties = keepsLegacy ? wasJudge!.duties : project ? (await this.assertJudgeSetting(project, base, taskId)) : undefined;
    const mayRoute = (await this.maySetRoutes(token, task.projectId));
    if (wasJudge?.active && !mayRoute && !isDeepStrictEqual(duties ?? null, wasJudge.duties))
      throw new CapabilityError('Changing what the project’s Authorizer does needs project:settings:write');
    // Still the platform's role text, or now someone's own (wiki features/coordinator § Role prompt).
    const rolePrompt = !task.parentTaskId ? coordinatorRoleMarker(base, String(base.prompt ?? ''), task.params?.[ROLE_PROMPT_PARAM]) : undefined;
    if (rolePrompt) base[ROLE_PROMPT_PARAM] = rolePrompt; else delete base[ROLE_PROMPT_PARAM];
    // Validate the edited triggers before anything is written: a rejected edit
    // (a cycle, a dangling or self dependency) must leave the task as it was,
    // still armed. Saving first left it un-armed with the bad triggers stored,
    // and the reconcile sweep then failed it as "never started".
    if (opts.keepArmed !== false && hasActiveTriggers(base)) {
      const candidate = { ...task, params: { ...base, triggerState: 'armed' } } as TaskRecord;
      const errs = (await this.armer?.validationErrors?.(candidate)) ?? (await validateTriggers(normalizeTriggers(base)));
      if (errs.length) throw new Error(`invalid trigger(s): ${errs.join('; ')}`);
      (await this.assertDependenciesReachable(candidate));
    }
    // An edit never disarms by accident: an armed task or a series that this
    // edit would leave with nothing to stay armed on is refused, saying what
    // to do, unless it asked to return to a draft (keepArmed: false). Silently
    // drafting it (an auto-save between removing a trigger and adding its
    // replacement) left it a draft for good, saved as "Saved".
    if (keepArmed && (task.params?.triggerState === 'armed' || isSeries(task.params))
      && !hasActiveTriggers(base) && !base.repeatable) {
      throw new WouldDisarmError(isSeries(task.params)
        ? 'Not saved: without Repeatable or a trigger it would stop being a series and become a draft. Keep Repeatable or a trigger, or return it to a draft on purpose (Return to draft; keepArmed: false).'
        : 'Not saved: it would have no trigger left, so it could not stay armed and would become a draft. Keep or add a trigger, or return it to a draft on purpose (Return to draft; keepArmed: false).');
    }
    const start = this.resolveStart(task.workflow, task.workflowVersion,
      (await this.deps.store.getProject(task.projectId))?.organizationId);
    const confirmerField = start?.manifest.params.find((f) => f.type === 'confirmer');
    if (confirmerField) {
      let confirmer = Object.prototype.hasOwnProperty.call(params, confirmerField.name)
        ? params[confirmerField.name]
        : undefined;
      // Full-form replacement is sparse: a field reset to its inherited default
      // is intentionally omitted. The logical task also owns an effective confirmer
      // snapshot shared by all attempts, so refresh that snapshot from the current
      // defaults instead of leaving a previously autosaved partial value behind.
      if (confirmer === undefined && opts.replace && start) {
        if (project) confirmer = (await this.resolveTaskField(start.manifest, project, params as ValueMap, confirmerField.name));
      }
      if (confirmer !== undefined) {
        (await this.deps.store.setIntentConfirmer(task.intentId ?? task.id, confirmerField.name, confirmer));
      }
    }
    (await this.prepareForkWorld(task.projectId, base, task.params));
    (await this.pinForkFiles(task.id, base));
    // Authorization is platform metadata, never a workflow-form field. A draft
    // that now forks an Authorizer starts from all of the Authorizer's authorization
    // (an authorization edit may then lower it), which also puts it in the
    // Authorizer's budget pool before its payment policy counts.
    if (_authorization !== undefined) base._authorization = _authorization;
    if (forkOf && (base._authorization as { principal?: string } | undefined)?.principal !== avatarPrincipal(forkOf.id)) {
      const granted = (await this.avatarGrant(forkOf, task.projectId));
      base._authorization = { ...granted, ...this.calledFor(granted.principal, editorPerson) };
      if (forkOf.githubAccountId) base._githubAccountId = forkOf.githubAccountId;
    }
    delete base.triggerState; // lifecycle flags are managed below, never taken from the form
    delete base.draft;
    // Each agent's own authority follows its (possibly edited) spec. Only a task
    // that stays a draft may keep an over-broad request for later acceptance.
    if (project && start) {
      const { _agentAuthorization: _prior, ...overrides } = base;
      const resolved = await this.resolveTaskParams(start.manifest, project, stripPlatformMetadata({ ...overrides }) as ValueMap);
      const group = (await this.deps.store.attemptGroup(taskId));
      if (confirmerField && group?.confirmer !== undefined) resolved[confirmerField.name] = group.confirmer;
      const { specs, fromDefaults } = this.agentSpecsOf(start.manifest, { ...resolved, ...calledAgentFields(base) }, base);
      const staysDraft = !keepArmed || !(base.repeatable || hasActiveTriggers(base));
      base._agentAuthorization = (await this.nextAgentAuthorizations(token, caller, { ...task, params: { ...task.params, ...base } as any }, specs, {
        mayAttenuate: staysDraft && opts.allowAttenuation === true, accept: opts.acceptAttenuation, fromDefaults,
      }));
    }
    // An automatic title follows the (edited) prompt (SPEC §10; wiki
    // features/task-titles) — through every edit, an emptied prompt too
    // ("Task"). A manual one stays: someone named it. Written with the
    // params, so an edit refused there renames nothing.
    // A title with `{{…}}` becomes the run title of an event trigger the edit
    // gives it, and the task is named otherwise (taskNaming).
    const naming = taskNaming(task.titleManual === false ? undefined : task.title, base, task, (await this.titleForkSource(base)));
    if (naming.triggers) base.triggers = naming.triggers;
    // A budget raised is given from the editor's approval budget when limited (wiki features/approval-budgets).
    const budgetChanged = !forkOf && params.paymentPolicy !== undefined && !samePaymentPolicy(params.paymentPolicy, task.params.paymentPolicy);
    const nextPolicy = params.paymentPolicy;
    const write = async (params: Record<string, unknown>) => {
      const save = async () => {
        (await this.writeUnstartedParams(taskId, params));
        if (naming.title !== task.title || naming.manual !== (task.titleManual !== false))
          (await this.deps.store.setTaskTitle(taskId, naming.title, naming.manual));
      };
      if (budgetChanged) await this.budgetEdit(token, task, nextPolicy, save); else await save();
    };
    // No longer the project's Authorizer: its routes go back as they were, and Task defaults stop naming it.
    if (wasJudge && !duties) {
      (await removeJudge(this.deps.store, task.projectId, taskId));
      await forgetJudgeAsAuthorizer(this.deps.store, task).catch(() => undefined);
    }
    // A cron/recurring trigger forces the series flag on (mirrors createTask).
    if (forcesRepeatable(normalizeTriggers(base))) base.repeatable = true;
    // A repeatable series stays a series when saved: persist, then arm it if it
    // has triggers (each fire spawns a run) or leave it as a manual template.
    if (base.repeatable && keepArmed) {
      (await write(base));
      if (hasActiveTriggers(base)) return (await this.armStoredTask(taskId));
      this.armer?.disarm(taskId);
      return (await this.deps.store.getTask(taskId))!;
    }
    if (keepArmed && hasActiveTriggers(base)) {
      (await write({ ...base, triggerState: 'armed' }));
      return (await this.armStoredTask(taskId)); // re-validate + re-arm (disarm old, arm new)
    }
    (await write({ ...base, draft: true }));
    this.armer?.disarm(taskId);
    // Made the judge by this edit, or an autonomous project's from before, adopted.
    if (duties && !keepsLegacy && (!wasJudge || wasJudge.legacy)) {
      const saved = (await this.deps.store.getTask(taskId))!;
      (await recordJudge(this.deps.store, task.projectId, saved, !!wasJudge?.legacy || (mayRoute && judgeAuthorized(saved))));
    }
    // Approving, it names itself the Authorizer in Task defaults; switched to not approving, it stops (features/task-authorizer).
    if (duties) await this.syncJudgeAuthorizer(task.projectId, taskId);
    return (await this.deps.store.getTask(taskId))!;
  }

  /**
   * Write the params of a task that has not started, unless its trigger fired
   * since it was read: its params are then the running workflow's, and the
   * edit is refused rather than written under it (#805). The fire takes the
   * same lock (fireTriggeredTask), so one of the two always sees the other.
   */
  private async writeUnstartedParams(taskId: string, params: Record<string, unknown>): Promise<void> {
    (await this.deps.store.transaction(async () => {
      (await this.deps.store.lockTask(taskId));
      if (!unstarted((await this.deps.store.taskMetadata(taskId)))) throw new TaskStartedError('This task has already started');
      (await this.deps.store.updateTaskParams(taskId, params as TaskRecord['params']));
    }));
  }

  async getTaskView(
    token: string,
    taskId: string,
    opts?: { live?: boolean },
  ): Promise<TaskView | undefined> {
    const rec = await this.deps.store.taskMetadataAsync(taskId);
    const viewer = (await this.require(token, 'get_task', { projectId: rec?.projectId, taskId }));
    const snapshot = () => this.deps.store.taskSnapshotAsync(taskId);
    // Cosmetic notes and the queue-time effective agent snapshot live outside the
    // workflow history, so mirror both onto whichever view we return. Keeping the
    // agent snapshot platform-side avoids changing immutable workflow replay payloads.
    const enrich = async (view: TaskView | undefined): Promise<TaskView | undefined> => {
      if (!view) return view;
      view = await this.deps.store.withPendingReviewInfoAsync(taskId, view);
      // A list built before tavya's own files were left out (wiki incidents/lessons).
      const reviewInfo = cleanedReviewFiles(view.reviewInfo);
      if (reviewInfo !== view.reviewInfo) view = { ...view, reviewInfo };
      view = await withSpendResolutions(this.deps.store, taskId, view);
      view = await withReviewArtifacts(this.deps.store, taskId, view);
      if (computerResizable(view) && !(view.editableParams ?? []).includes('computer'))
        view = { ...view, editableParams: [...(view.editableParams ?? []), 'computer'] };
      // Long-running mode (wiki features/long-running): the platform's, switchable until the task ends.
      if (rec && !rec.params?.draft) {
        if (longRunningOn(rec.params as Record<string, unknown>)) view = { ...view, longRunning: true };
        if (!['done', 'cancelled'].includes(view.status) && !(view.editableParams ?? []).includes('longRunning'))
          view = { ...view, editableParams: [...(view.editableParams ?? []), 'longRunning'] };
      }
      if (computerResizable(view)) {
        const computerChange = await this.computerChange(taskId).catch(() => undefined);
        if (computerChange) view = { ...view, computerChange };
      }
      // The computer's last measured usage and the largest disk its account
      // allows: the usage meter and the Out of disk action (wiki features/computers).
      const usage = await this.computerUsage(taskId, view.outOfDisk).catch(() => undefined);
      if (usage) view = { ...view, usage };
      // Where its computer is, and a cloud machine or disk held while the
      // task does not work (Free computer).
      if (rec && !rec.params?.draft) {
        const held = await this.deps.store.worldStateSnapshot(taskId).catch(() => undefined);
        const world = held && ['ready', 'parked', 'degraded'].includes(held.state) ? await this.deps.store.currentWorld(taskId) : undefined;
        if (world && held && isRemoteWorldKind(world.kind)) {
          const machine = worldMachine(world.meta);
          view = { ...view, runsOn: { provider: world.kind, ...(world.meta?.funding === 'managed' ? { managed: true } : {}),
            ...(machine ? { machine } : {}), ...(typeof world.meta?.routed === 'string' ? { routed: world.meta.routed } : {}),
            ...(autoReason(world.meta) ? { auto: autoReason(world.meta) } : {}) } };
          // Stopped because its last save failed (world/save-failure.ts): why, for its Free computer.
          const failed = await saveFailure(this.deps.store, world).catch(() => undefined);
          if (view.status !== 'active')
            view = { ...view, heldComputer: { provider: world.kind, state: held.state as 'ready' | 'parked' | 'degraded',
              ...(failed ? { saveFailed: { error: failed.error, at: failed.at } } : {}) } };
        }
      }
      if (await this.deps.store.kvGet(`project-transfer-history:${taskId}`)) {
        const { world, worldPath, worldAvailable, worldDesktop, worldProvider, ...history } = view;
        view = history;
      }
      view = await this.withLiveWait(taskId, view);
      const rawAgents = await this.deps.store.kvGetAsync(agentSnapshotKey(taskId));
      let agents: Record<string, AgentSpec> | undefined;
      try { const parsed = rawAgents ? JSON.parse(rawAgents) : undefined;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) agents = parsed;
      } catch { /* Same malformed-snapshot fallback as readAgentSnapshot. */ }
      const task = await this.deps.store.taskMetadataAsync(taskId);
      const group = await this.deps.store.attemptCommitAsync(taskId);
      const childWaits = await machineWaits(this.deps.store).catch(() => new Map<string, MachineWait>());
      const subTaskSummaries = await Promise.all((await this.deps.store.childTaskSummaries(taskId)).map(async (child) =>
        child.lastView ? { ...child, lastView: await this.withLiveWait(child.id, child.lastView, childWaits) } : child));
      const forkSummaries = await this.deps.store.forkTaskSummaries(taskId);
      const forkSourceSummaries = await this.deps.store.forkSourceTaskSummaries(taskId);
      const accepted = (await this.acceptedAction(taskId, view));
      const pending = parsePending(await this.deps.store.kvGet(pendingMessagesKey(taskId)));
      const parentTaskId = view.parentTaskId ?? task?.parentTaskId;
      let parent = parentTaskId ? await this.deps.store.taskMetadataAsync(parentTaskId) : undefined;
      // A parent elsewhere is named only to a caller who may read it.
      if (parent && parent.projectId !== task?.projectId)
        parent = await this.require(token, 'get_task', { projectId: parent.projectId, taskId: parent.id }).then(() => parent, () => undefined);
      const creator = await this.taskCreatorView(token, task);
      // Its to-do list, as this reader sees it (wiki features/task-status): on
      // the view, so every re-read the page makes (events, change notices) keeps it current.
      // (A viewer the token check did not name reads it without "mine" or its Reviews.)
      const todos = await (async () => task && this.todos.list(taskId, viewer ? this.todoCaller(viewer, taskId) : undefined, { ...view, subTaskSummaries },
        await this.todoAsks(token, viewer, task, view)))()
        .catch(() => undefined);
      // Its bookmarks (wiki features/bookmarks), likewise kept current by every re-read.
      const bookmarks = await this.bookmarks.list(taskId, { ...(viewer ? { caller: this.bookmarkCaller(viewer, taskId) } : {}), view }).catch(() => []);
      const mayBookmark = !!task && (await this.authz.check(token, 'task:conversation:message', { projectId: task.projectId, taskId })).ok;
      // The task's title is its record's: a rename never reaches its workflow,
      // whose view keeps the title it started with (wiki features/task-titles).
      const mayEdit = !!task && (await this.authz.check(token, 'task:edit', { projectId: task.projectId, taskId })).ok;
      return {
        ...view,
        ...(task ? { title: task.title } : {}),
        ...(mayEdit ? { mayEdit: true as const } : {}),
        ...(creator ? { creator } : {}),
        ...(todos && (todos.items.length || todos.reviewsForYou.length) ? { todos } : {}),
        ...(bookmarks.length ? { bookmarks } : {}),
        ...(mayBookmark ? { mayBookmark: true as const } : {}),
        ...(subTaskSummaries.length ? { subTaskSummaries } : {}),
        ...(forkSummaries.length ? { forkSummaries } : {}),
        ...(forkSourceSummaries.length ? { forkSourceSummaries } : {}),
        ...(parent ? { parentTask: { id: parent.id, ...(parent.num != null ? { num: parent.num } : {}), title: parent.title,
          // A pull request of its task (SPEC §11.1) is part of it, not a sub-task.
          ...(task && pullRequestOf(task) ? { pullRequest: pullRequestOf(task)!.checkout } : {}) } } : {}),
        notes: task?.notes,
        ...(agents ? { agents } : {}),
        ...(task ? { stageTransitions: (await this.availableStageTransitions(task, view, group)) } : {}),
        actions: this.messageActions(view, task),
        ...this.waitingOnFollowUps(view, task),
        ...(pending.length ? { pendingMessages: pendingForView(pending, viewer.principal) } : {}),
        ...((await this.deps.store.kvGet(`project-transfer-history:${taskId}`))
          ? { actions: [], stageTransitions: [] } : {}),
        ...(accepted ? { acceptedAction: accepted, status: 'active' as const, waitingFor: undefined,
          actions: this.lifecycleActions(view, task).filter((action) => !ACCEPTED_ACTIONS.has(action.name)) } : {}),
      };
    };
    // Snapshot-first (the default). The workflow persists `lastView` to the store on
    // every change via the `publishView` activity AND pushes a `view.updated` event
    // over the bus/WebSocket in the same call — so the stored snapshot is kept fresh
    // push-style and any open UI refetches the instant it changes. Serving it directly
    // avoids a live workflow `query('view')`, which on a sticky-cache miss forces the
    // worker to replay the whole (never-trimmed) history — seconds of latency, paid on
    // *every* drawer open and once per row on the task list. `opts.live` opts back into
    // the authoritative query for the few callers that must not read a lagging snapshot
    // (post-`updateParams` responses, review-action resolution). We also fall through to
    // a live query when there is no snapshot yet (a brand-new task, pre-first-publish).
    const snap = await snapshot();
    // A draft, a task waiting for its trigger or a repeatable series has no
    // execution to ask: none is the answer, and the console opens its form.
    if (!snap && unstarted(rec)) return undefined;
    // softwareDev@1.0.0 could persist "waiting for account" immediately before
    // scheduling a turn, then clear it only in workflow memory after the grant.
    // It cannot add a publish at that point without breaking replay. Treat that
    // one legacy shape as stale-prone and query its authoritative live state;
    // current workflows carry agentTurn and remain snapshot-fast.
    const legacyAccountWait =
      rec?.workflowVersion === '1.0.0' &&
      snap?.waitingFor?.kind === 'account' &&
      !snap.agentTurn;
    if (snap && !opts?.live && !legacyAccountWait) return enrich(snap);
    // Live path — bound it: a wedged workflow (e.g. stuck in a workflow-task-failure
    // loop) makes a query hang without rejecting, which would otherwise freeze the
    // caller. Fall back fast to whatever snapshot we have.
    try {
      // Async snapshot reads may overlap a lifecycle replacement. Resolve the
      // currently pinned run immediately before querying, not the earlier record.
      const current = await this.deps.store.taskMetadataAsync(taskId);
      const q = (await this.workflowHandle(taskId, current ?? null)).query('view') as Promise<TaskView>;
      q.catch(() => undefined); // swallow the late rejection if we time out first
      const view = await withTimeout(q, QUERY_TIMEOUT_MS);
      return enrich((view as TaskView) ?? await snapshot());
    } catch {
      return enrich(await snapshot());
    }
  }

  /** Lifecycle mutations must not act on `lastView`: publishing that snapshot is
   * an activity, so the deterministic workflow can already be in the next stage
   * while the store still shows the previous one. A stale read here can hold,
   * terminate, or restore the wrong stage. Terminal projections can precede
   * execution closure during cleanup; replacement waits for that separately.
   * Every active/waiting mutation requires the authoritative query and fails
   * closed when it cannot be obtained. */
  private async transitionSourceView(task: TaskRecord): Promise<TaskView> {
    const snapshot = task.lastView;
    if (!snapshot) throw new Error('task has no lifecycle state yet');
    if (['done', 'cancelled', 'failed'].includes(snapshot.status)) return (await this.deps.store.withPendingReviewInfo(task.id, snapshot));
    try {
      const query = (await this.workflowHandle(task.id)).query('view') as Promise<TaskView>;
      query.catch(() => undefined);
      const view = await withTimeout(query, QUERY_TIMEOUT_MS);
      if (!view || typeof view !== 'object' || !view.stage || !view.status)
        throw new Error('the workflow returned no lifecycle view');
      return (await this.deps.store.withPendingReviewInfo(task.id, view));
    } catch (error) {
      throw new Error(`Cannot move ${task.title}: the live workflow stage is unavailable (${unwrapCause(error)}). Try again once the worker is healthy.`);
    }
  }

  /** Drawer-only projection for an unqueued attempt, which has no workflow view. */
  async getDraftView(
    token: string,
    taskId: string,
    group?: { committedAttemptId?: string },
  ): Promise<TaskView | undefined> {
    (await this.require(token, 'get_task'));
    const record = (await this.deps.store.getTask(taskId));
    if (!record?.params?.draft) return undefined;
    return (await this.projectDraftView(record, group, token));
  }

  async getDraftViewAsync(token: string, taskId: string): Promise<TaskView | undefined> {
    (await this.require(token, 'get_task'));
    const record = await this.deps.store.taskMetadataAsync(taskId);
    (await this.require(token, 'get_task', { projectId: record?.projectId, taskId }));
    return record?.params?.draft ? (await this.projectDraftView(record, {}, token)) : undefined;
  }

  /**
   * GET /api/tasks/:id/params — a task's form as stored: its prompt, triggers
   * and every other field, for anyone who may read the task. The read twin of
   * PATCH …/params, and the only read of a task that has not started: an
   * armed task or a series has no view (GET /api/tasks/:id answers null), so
   * an agent could not read the prompt it was asked to change (pramana#137).
   * `edit` says in plain words what an edit does to it.
   */
  async taskParams(token: string, taskId: string): Promise<TaskParamsView> {
    const record = await this.deps.store.taskMetadataAsync(taskId);
    (await this.require(token, 'get_task', { projectId: record?.projectId, taskId }));
    if (!record) throw new NotFoundError(`No task ${taskId}`);
    const stored = (record.params ?? {}) as Record<string, unknown>;
    const state: TaskParamsView['state'] = stored.draft ? 'draft' : stored.triggerState === 'armed' ? 'armed'
      : isSeries(stored) ? 'series' : 'started';
    // Lifecycle flags and platform metadata are not form content: an edit never takes them.
    const { draft: _d, triggerState: _s, triggerLastFiredAt: _f, triggerPending: _p, ...form } = stored;
    const params = stripPlatformMetadata({ ...form });
    const inFlight = [...(record.lastView?.editableParams ?? [])];
    const patch = `PATCH /api/tasks/${taskId}/params {"params": {"prompt": "…"}}`;
    const edit = state === 'armed'
      ? `Waiting for its trigger. ${patch} changes only the fields you send; it stays armed with its triggers. It returns to a draft only with keepArmed: false.`
      : state === 'series'
        ? `A repeatable series. ${patch} changes only the fields you send, for its future runs; it stays a series with its triggers. It returns to a draft only with keepArmed: false.`
        : state === 'draft'
          ? `A draft. ${patch} changes only the fields you send; it stays a draft until someone runs it.`
          : `Started: its prompt is the start of its conversation and no longer changes; tell its agent instead (message_agent).${
            inFlight.length ? ` These can still change with PATCH /api/tasks/${taskId}/params: ${inFlight.join(', ')}.` : ''}`;
    const effective = await this.effectiveTaskParams(record, state === 'started').catch((error) => {
      console.warn(`[karmax] ${taskId}: could not resolve its effective parameters:`, error instanceof Error ? error.message : error);
      return undefined;
    });
    return { taskId, ...(record.num != null ? { num: record.num } : {}), title: record.title, workflow: record.workflow,
      projectId: record.projectId, state, params, editable: state === 'started' ? inFlight : 'all', edit,
      ...(effective ? { effective } : {}) };
  }

  /**
   * What each of a task's fields is in its run and where it comes from
   * (src/platform/effective-params.ts): a started task's values from its start
   * record — taken when it first started and kept by every later run, else the
   * input its first Temporal run started with — each traced to the layer that gives it now
   * (the resolver a task starting now uses, resolveTaskParams), or `start`
   * when the defaults have changed since. A task not started yet, or whose
   * start record is gone, shows what it would get now.
   */
  private async effectiveTaskParams(record: TaskRecord, started: boolean): Promise<EffectiveTaskParams | undefined> {
    const project = await this.deps.store.getProject(record.projectId);
    const manifest = project && this.resolveStart(record.workflow, record.workflowVersion, project.organizationId)?.manifest;
    if (!project || !manifest) return undefined;
    const { profiles: _p, draft: _d, archived: _a, triggers: _t, triggerState: _ts, images: _i, files: _f, _authorization: _auth,
      _discardProgress: _dp, _workflowRunId: _run, ...stored } = record.params as Record<string, unknown>;
    const own = stripPlatformMetadata({ ...stored }) as ValueMap;
    const getSettings = async (scope: string, workflow: string) => (await this.deps.store.getSettings(scope, workflow));
    const projectValues = await projectSettingsFor(getSettings, project, manifest.name);
    const organizationValues = await globalSettingsFor(getSettings, manifest.name, project.organizationId);
    // A started task stores the branches it resolved (buildStart), so they
    // are its own only where they differ from what it would inherit.
    const branchKeys = ['base', 'target', 'repoBranches'];
    const inheriting = Object.fromEntries(Object.entries(own).filter(([key]) => !branchKeys.includes(key)));
    const resolve = (values: ValueMap) => this.resolveTaskParams(manifest, project, values)
      .catch(() => resolveParamsLayers(manifest, [values, projectValues, organizationValues]));
    const inherited = await resolve(inheriting);
    const now = Object.keys(inheriting).length === Object.keys(own).length ? inherited : await resolve(own);
    const sourceOwn = { ...own };
    for (const key of branchKeys)
      if (isSet(own[key]) && sameValue({ name: key, type: 'branch' } as FieldSpec, own[key], inherited[key])) delete sourceOwn[key];
    // The Computer is the execution policy layered with the task's own: a task
    // starting now gets the policy as it is now; one with its own Computer has
    // it over the Computer it started on (effectiveTaskConfig).
    const computerField = manifest.params.find((field) => field.type === 'computer');
    const sources: Record<string, Exclude<ParamSource, 'start'>> = {};
    if (computerField) {
      now[computerField.name] = computerOf(ownComputerSet(own[computerField.name])
        ? await this.deps.store.effectiveTaskConfig(project, record.id)
        : await this.deps.store.effectiveProjectConfig(project));
      const organizationPolicy = await this.deps.store.getOrganizationExecutionPolicy(project.organizationId ?? 'org_personal');
      sources[computerField.name] = ownComputerSet(own[computerField.name]) ? 'task'
        : Object.keys(computerOf(project.config)).length ? 'project'
          : Object.keys(computerOf(organizationPolicy)).length ? 'organization' : 'default';
    }
    // Agents: the task's own harness, else the role's Agent profile.
    for (const field of manifest.params.filter((candidate) => candidate.type === 'agent' && candidate.role)) {
      const role = field.role!;
      if ((own[field.name] as Partial<AgentSpec> | undefined)?.provider) { sources[field.name] = 'task'; continue; }
      const [projectProfile, organizationProfile] = await Promise.all([
        this.deps.store.getProfile(projectProfileId(project.id, role)),
        this.deps.store.getProfile(organizationProfileId(project.organizationId ?? 'org_personal', role))]);
      sources[field.name] = projectProfile ? 'project' : organizationProfile ? 'organization' : 'default';
      if (!(now[field.name] as Partial<AgentSpec> | undefined)?.provider) {
        const { profile } = await this.defaultAgent(role, project);
        const provider = (profile?.provider ?? this.deps.defaultAgentProvider ?? defaultProvider().provider) as Provider;
        now[field.name] = { ...(now[field.name] as object | undefined), provider, model: profile?.model ?? defaultModel(provider) };
      }
    }
    let run = started ? await this.runParamValues(record.id, manifest) : undefined;
    // An agent's value is what it runs as now: its snapshot follows every retune.
    const agents = started ? await this.readAgentSnapshot(record.id) : undefined;
    const ranAs = Object.fromEntries(manifest.params.filter((field) => field.type === 'agent' && field.role && agents?.[field.role])
      .map((field) => [field.name, agents![field.role!]]));
    if (run || Object.keys(ranAs).length) run = { ...run, ...ranAs };
    const effective = effectiveParams(manifest, { own: sourceOwn, project: projectValues, organization: organizationValues, now, sources }, run);
    for (const [name, spec] of Object.entries(ranAs)) if (effective.fields[name]) effective.fields[name]!.value = spec;
    return effective;
  }

  /** A started task's run values: its start record, else what its first
   *  Temporal run started with (tasks started before start records), else none.
   *  Only read: the record is written when a run starts (buildStart). */
  private async runParamValues(taskId: string, manifest: WorkflowManifest): Promise<ValueMap | undefined> {
    const start = await this.deps.store.taskStart(taskId);
    if (start) return start.values as ValueMap;
    const input = await firstRunInput(this.deps.client, taskId);
    return input ? inputParamValues(manifest, input) : undefined;
  }

  private async projectDraftView(record: TaskRecord, group?: { committedAttemptId?: string }, token?: string): Promise<TaskView> {
    const creator = token ? await this.taskCreatorView(token, record) : undefined;
    const view: TaskView = {
      taskId: record.id,
      title: record.title,
      workflow: record.workflow,
      stage: 'setup',
      status: 'waiting',
      notes: record.notes,
      messages: record.params.prompt
        ? [{ id: 'draft-prompt', role: 'user', text: String(record.params.prompt), ts: record.createdAt }]
        : [],
      actions: [],
      state: { draft: true },
      updatedAt: record.createdAt,
      ...(creator ? { creator } : {}),
    };
    view.stageTransitions = (await this.availableStageTransitions(record, view, group));
    return view;
  }

  async listTasks(token: string, projectId: string): Promise<TaskRecord[]> {
    (await this.require(token, 'list_tasks', { projectId }));
    return this.deps.store.listTasksAsync(projectId);
  }

  /**
   * Why a turn waits for a model login changes after it asked (the quota
   * scheduler decides, holds it back, or finds every login's quota used), and
   * the view the workflow published only says what it was told then. So a
   * waiting view takes the coordinator's current answer. Executions that
   * recorded only "account" get their reason this way too.
   */
  /**
   * What a waiting task waits for now, which its published view may not know:
   * a machine (its runner lease is queued, whichever activity or request
   * asked for it; src/world/machine-wait.ts), else a model login's current
   * reason (withLiveAccountWait). `waits`: every machine wait, read once for a list.
   */
  async withLiveWait<V extends Pick<TaskView, 'status' | 'waitingFor'>>(taskId: string, view: V,
    waits?: Map<string, MachineWait>): Promise<V> {
    const machine = (waits ?? await machineWaits(this.deps.store).catch(() => undefined))?.get(taskId);
    const shown = withMachineWait(view, machine);
    if (shown !== view) return shown;
    // Its world comes back from its checkpoint (src/world/restoring.ts): the
    // task's own page says so; a list row's "working" already does.
    if (!waits) {
      const restoring = withRestoringWait(view, await restoringWait(this.deps.store, taskId).catch(() => undefined));
      if (restoring !== view) return restoring;
    }
    return this.withLiveAccountWait(taskId, view);
  }

  /**
   * Say `text` in the conversation of a task stopped Out of disk, which the
   * message resumes: tavya grew its disk, or is moving it to a bigger one
   * (WorldLifecycleManager.resumeOutOfDisk). False for any other task, which
   * is not woken for it.
   */
  async resumeOutOfDisk(taskId: string, text: string): Promise<boolean> {
    const view = (await this.deps.store.taskMetadataAsync(taskId))?.lastView;
    if (!view || view.status !== 'blocked' || !(view.outOfDisk || isOutOfDiskEscalation(view.error))) return false;
    await this.deliverWorkflowMessage(taskId, text);
    return true;
  }

  async withLiveAccountWait<V extends Pick<TaskView, 'waitingFor'>>(taskId: string, view: V): Promise<V> {
    if (view.waitingFor?.kind !== 'account') return view;
    try {
      const lease = await withTimeout(this.deps.client.workflow.getHandle(accountCoordinatorId())
        .query(QRY_ACCOUNT_LEASE, { taskId }) as Promise<AccountLeaseAnswer>, 500);
      if (!lease.waiting) return view;
      // The coordinator's answer replaces the published one whole: a stale
      // "Held until 14:20" must not survive into a wait for quota, nor its time.
      const { detail: _detail, earliestResetAt: _reset, until: _until, reason: _reason, untilReset: _untilReset, ...rest } = view.waitingFor;
      return { ...view, waitingFor: { ...rest,
        // Whose account is missing: an OpenCode model's vendor, not the harness.
        ...(lease.need ? { provider: lease.need.provider } : {}),
        ...(lease.reason ? { reason: lease.reason } : {}),
        ...(lease.detail ? { detail: lease.detail } : {}),
        ...(lease.earliestResetAt !== undefined ? { earliestResetAt: lease.earliestResetAt } : {}),
        ...(lease.heldUntil !== undefined ? { until: lease.heldUntil } : {}),
        ...(lease.untilReset ? { untilReset: true } : {}),
      } };
    } catch {
      // A coordinator outage must not block reading the task.
      return view;
    }
  }

  async listTaskSummaries(token: string, projectId: string): Promise<TaskRecord[]> {
    (await this.require(token, 'list_tasks', { projectId }));
    return this.deps.store.listTasksAsync(projectId, false);
  }

  async taskSummaryPage(token: string, projectId: string, options: { includeArchived?: boolean; limit?: number; offset?: number }) {
    (await this.require(token, 'list_tasks', { projectId }));
    return this.deps.store.taskSummaryPage(projectId, options);
  }

  /** Create an editable, unqueued alternate by cloning an existing attempt.
   *
   * `fork`: its main agent starts from a point of a conversation instead (Fork
   * from here → New attempt, `forkTaskAgent` with `attempt`): that agent, the
   * message to send and its attachments, and the files of that point — through
   * the same code as a forked task (`prepareForkWorld`, `pinForkFiles`).
   * Everything else is the source attempt's, as for any new attempt, and its
   * Notes are the task's (wiki features/fork-from-here § As a new task or a new attempt). */
  async addAttempt(token: string, sourceTaskId: string, fork?: { agent: Partial<AgentSpec>; prompt: string;
    images?: ImageRef[]; files?: FileRef[]; base?: string; target?: string }): Promise<TaskRecord> {
    await this.require(token, 'task:edit', { taskId: sourceTaskId });
    const source = (await this.deps.store.getTask(sourceTaskId));
    const caller = (await this.require(token, 'create_task', { projectId: source?.projectId, taskId: sourceTaskId }));
    if (!source) throw new NotFoundError(`no task ${sourceTaskId}`);
    (await this.assertStoredGrantQueueable(token, caller, source));
    const group = (await this.deps.store.attemptGroup(sourceTaskId));
    if (!group) throw new ConflictError('task has no attempt group');
    if (group.committedAttemptId) throw new ConflictError('no more attempts can be added after an attempt enters Merge');
    const { archived: _archived, draft: _draft, triggers: _triggers, triggerState: _triggerState,
      repeatable: _repeatable, runOf: _runOf, ...workflowParams } = source.params;
    // A max price goes with it only when someone is recorded as setting it
    // (with who): one nobody is (from before `_maxPriceBy`) may be a quote
    // the console saved or a resize re-priced, and stranded pramana #231's
    // third attempt behind its first one's $0.357/h (2026-12-13).
    if (!workflowParams[MAX_PRICE_BY_PARAM] && workflowParams.computer) {
      const computer = withoutMaxPrice(workflowParams.computer);
      if (computer) workflowParams.computer = computer;
      else delete workflowParams.computer;
    }
    if (fork) (await this.forkAttemptParams(token, source.projectId, workflowParams, fork));
    const start = this.resolveStart(source.workflow, source.workflowVersion,
      (await this.deps.store.getProject(source.projectId))?.organizationId);
    const confirmerField = start?.manifest.params.find((f) => f.type === 'confirmer');
    if (confirmerField && group.confirmer !== undefined) workflowParams[confirmerField.name] = group.confirmer;
    let attempt = (await this.deps.store.createTask({
      projectId: source.projectId,
      listId: source.listId,
      title: source.title,
      titleManual: source.titleManual !== false,
      workflow: source.workflow,
      workflowVersion: source.workflowVersion,
      params: { ...workflowParams, draft: true, archived: false },
      parentTaskId: source.parentTaskId,
      intentId: group.intentId,
      createdBy: await this.taskCreator(caller, source.projectId),
      ...(await this.creationVia(caller)),
      assignee: source.assignee,
      delegate: source.delegate,
      confirmationPolicy: source.confirmationPolicy,
    }));
    attempt = (await this.inheritTaskDelegation(source, attempt));
    (await this.persistTaskCredentialPolicies(attempt));
    if (source.notes) (await this.deps.store.setTaskNotes(attempt.id, source.notes));
    if (source.tags?.length) (await this.deps.store.setTaskTags(attempt.id, source.tags));
    // Its Notes are its task's, one page every attempt shares (`tasks/<num>/notes`):
    // nothing is copied, which would write over its siblings' memory.
    if (fork) (await this.pinForkFiles(attempt.id, workflowParams));
    // If the former principal is cancelled/failed, the new draft naturally takes over.
    (await this.deps.store.electPrincipal(group.intentId));
    return (await this.deps.store.getTask(attempt.id))!;
  }

  /** A new attempt's params (copied from its source attempt) made to start
   *  from a fork point: its main agent, what it is sent, and where its files
   *  come from, as `createTask` prepares a forked task's. */
  private async forkAttemptParams(token: string, projectId: string, params: ValueMap,
    fork: NonNullable<Parameters<KarmaxApi['addAttempt']>[2]>): Promise<void> {
    const key = params['agent:unified'] && !params['agent:do'] ? 'agent:unified' : 'agent:do';
    // The source attempt's own settings of its agent stay (its tools, its
    // authority); which agent runs and what it resumes are the fork's.
    const { resumeFrom: _from, provider: _provider, model: _model, effort: _effort, ...settings } = (params[key] ?? {}) as Partial<AgentSpec>;
    params[key] = { ...settings, ...fork.agent } as unknown as ValueMap[string];
    params.prompt = fork.prompt;
    delete params.images;
    delete params.files;
    if (fork.images?.length) params.images = fork.images as unknown as ValueMap[string];
    if (fork.files?.length) params.files = fork.files as unknown as ValueMap[string];
    // It starts from the files of its point (`prepareForkWorld` picks its base),
    // not where its source attempt started.
    if (fork.agent.resumeFrom?.taskId) {
      delete params.base;
      delete params.repoBranches;
    }
    if (fork.base) params.base = fork.base;
    if (fork.target) params.target = fork.target;
    (await this.validateAndAuthorizeResumeSources(token, params, projectId));
    (await this.prepareForkWorld(projectId, params));
    const promptFiles = (await this.taskPromptFiles(projectId, params));
    if (promptFiles.length) params.files = promptFiles as unknown as ValueMap[string];
  }

  async setPrincipalAttempt(token: string, taskId: string) {
    const task = (await this.deps.store.getTask(taskId));
    (await this.require(token, 'edit_task', { projectId: task?.projectId, taskId }));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    (await this.deps.store.setPrincipalAttempt(taskId));
    return (await this.deps.store.attemptGroup(taskId));
  }

  private async attemptsReachMerge(task: TaskRecord): Promise<boolean> {
    return !!this.resolveStart(task.workflow, task.workflowVersion,
      (await this.deps.store.getProject(task.projectId))?.organizationId)?.manifest.stages?.some((stage) => stage.key === 'merge');
  }

  async attemptGroup(token: string, taskId: string) {
    const task = (await this.deps.store.getTask(taskId));
    (await this.require(token, 'get_task', { projectId: task?.projectId, taskId }));
    const group = (await this.deps.store.attemptGroup(taskId));
    if (!group) return group;
    return {
      ...group,
      otherAttemptsChoiceAvailable: !!task && (await this.attemptsReachMerge(task)),
      otherAttemptsDefault: (await this.deps.store.otherAttemptsDefault(taskId)),
      canSaveOtherAttemptsDefault: (await this.authz.check(token, 'project:settings:write', { projectId: task?.projectId })).ok,
      attempts: (await __asyncCollections.map(group.attempts, async (attempt) => attempt.params.draft
        ? { ...attempt, lastView: (await this.getDraftView(token, attempt.id, group)) }
        : attempt.lastView
          ? { ...attempt, lastView: {
              ...attempt.lastView,
              actions: this.lifecycleActions(attempt.lastView, attempt),
              stageTransitions: (await this.availableStageTransitions(attempt, attempt.lastView, group)),
            } }
          : attempt)),
    };
  }

  /** The agent conversation that can supply input to a cross-cutting hold. */
  private humanHoldRole(view: TaskView): AgentRole | undefined {
    if (
      view.status !== 'waiting'
      || view.waitingFor?.kind !== 'human'
      || !view.state?.humanPauseOrigin
    ) return undefined;
    const origin = view.state.humanPauseOrigin as Stage;
    const hasTranscript = (role: AgentRole) =>
      !!view.transcripts?.some((transcript) => transcript.role === role);
    if (origin === 'do' || origin === 'review') return 'do';
    if (origin === 'merge' && hasTranscript('merge')) return 'merge';
    // A hold can land in a stage whose own agent never ran — pausing during
    // `merge` while the task is still queued for its slot is the ordinary case,
    // and it leaves no merge transcript to talk to. Resolving to `undefined`
    // there made the task inert: `lifecycleActions` strips `followUp` and
    // splices nothing back, so a task carrying hours of Do context offered no
    // conversation at all and Cancel was the only way out. Do always exists
    // once a task has done any work, and it owns the context a follow-up about
    // the pending merge is actually about.
    return hasTranscript('do') ? 'do' : undefined;
  }

  /**
   * Back-compatible action projection for holds created by pre-1.7 workflows.
   * A displayed action must either release the hold or be a deliberate non-waking
   * edit; roles prevents an unrelated, stale conversation from accepting input.
   */
  private lifecycleActions(view: TaskView, task?: TaskRecord): TaskView['actions'] {
    const actions = withoutCoordinatorCancel(view.actions, task);
    // A confirmed proposal lands on its own; a message carries the work on in
    // a new task (wiki features/continue-after-confirm).
    if (task && continuesInNewTask(task, view) && !actions.some((action) => action.name === 'followUp'))
      actions.push(CONTINUE_ACTION());
    // software-dev's infrastructure path deliberately remains in its public
    // stage while it backs off, and its retry signal can wake that timer early.
    // The workflow used to advertise Retry only after the outage exhausted every
    // backoff and escalated, making its already-supported early recovery signal
    // unreachable from the UI (task #5). Project it here instead of changing the
    // deterministic workflow so already-running version-pinned executions are
    // repaired too. Match the workflow-owned retry message narrowly: an ordinary
    // Do error must not acquire a control that has no corresponding parked wait.
    const infrastructureBackoff = RECOVERABLE_WORKFLOWS.has(view.workflow)
      && (view.status === 'active' || view.status === 'waiting')
      && view.waitingFor?.kind !== 'human'
      && view.error?.startsWith('infrastructure: ')
      && / — retrying .+ in \d+s \(\d+\/\d+\)$/.test(view.error);
    if (infrastructureBackoff && !actions.some((action) => action.name === 'retry'))
      actions.unshift(RETRY_ACTION());
    // A wait for a credential or its quota resumes by itself, but only a person
    // knows they just topped up credits or that a limit lifted early: the button
    // checks the logins again. Nothing failed, so it is not "Retry". A turn the
    // quota scheduler holds back has usable logins, so checking them changes
    // nothing; its control is Run now (pramana#137 showed a useless Retry).
    // Nor does it help a turn the scheduler is placing or that waits for a free slot.
    const accountReason = view.waitingFor?.reason;
    if (view.status === 'waiting' && view.waitingFor?.kind === 'account' && view.waitingFor.provider
      && !view.waitingFor.detail?.startsWith('Held') && accountReason !== 'held' && accountReason !== 'planning' && accountReason !== 'slot'
      && !actions.some((action) => action.name === 'retry'))
      actions.unshift({ ...RETRY_ACTION(), label: 'Check again' });

    const origin = view.state?.humanPauseOrigin as Stage | undefined;
    if (view.status !== 'waiting' || view.waitingFor?.kind !== 'human' || !origin)
      return actions;
    const role = this.humanHoldRole(view);
    const heldActions = actions
      .filter((action) => action.name !== 'followUp' && (action.name !== 'confirm' || origin === 'review'));
    if (role) heldActions.splice(origin === 'review' ? 1 : 0, 0, FOLLOW_UP_ACTION(role));
    return heldActions;
  }

  /** Honest action set for the short replacement-start window before first publish. */
  private resumedActions(actions: TaskView['actions'], stage: Stage): TaskView['actions'] {
    const allowed = stage === 'do'
      ? new Set(['openPr', 'followUp', 'setTarget', 'cancel'])
      : stage === 'review'
        ? new Set(['confirm', 'followUp', 'setTarget', 'cancel'])
        : stage === 'escalated'
          ? new Set(['retry', 'followUp', 'cancel'])
          : new Set(['cancel']);
    return actions.filter((action) => allowed.has(action.name));
  }

  /** Resolve/Escalated are stack frames around a failed public operation, not
   * restartable pipeline positions. Historical views did not persist that
   * operation, so Do is the conservative replacement destination: it preserves
   * the branch and conversation without pretending to replay a lost closure. */
  private safeRecoveryStage(stage: Stage): Stage {
    return stage === 'resolve' || stage === 'escalated' ? 'do' : stage;
  }

  /** The single transition policy shared by the selected task header, every
   * attempt row, and the mutation endpoint. */
  private async availableStageTransitions(
    task: TaskRecord,
    view: TaskView,
    knownGroup?: { committedAttemptId?: string },
  ): Promise<StageTransition[]> {
    const group = knownGroup ?? (await this.deps.store.attemptGroup(task.id));
    const jayadratha = !!group?.committedAttemptId;
    const resumable = task.workflow === 'software-dev' || task.workflow === 'goal';
    const origin = view.state?.humanPauseOrigin as Stage | undefined;
    const cancelledFrom = view.state?.cancelledFrom as Stage | undefined;
    const manuallyDoneFrom = view.state?.manuallyDoneFrom as Stage | 'draft' | 'human' | undefined;
    const result: StageTransition[] = [];
    const add = (move: StageTransition) => {
      if (!result.some((candidate) => candidate.target === move.target)) result.push(move);
    };
    // A permanent co-ordinator never finishes: Retire, a deliberate move to
    // Cancelled, stands where Done would, and its Cancel is gone (wiki
    // features/coordinator § Retiring).
    const retire: StageTransition | undefined = !task.params.draft && coordinatorSetting(task.params)
      ? { target: RETIRE_TARGET, label: retireLabel(await this.isProjectCeo(task)), danger: true,
        description: 'Stop it for good: no more check-ins or waking on messages; its sub-tasks stop too, tasks it created keep running.' }
      : undefined;

    if (task.params.draft) {
      add({ target: 'do', label: 'Run task', description: 'Start this draft.' });
      add({ target: 'done', label: 'Done', description: 'Mark this draft done without running it.' });
      return result;
    }
    if (view.status === 'done') {
      if (manuallyDoneFrom) {
        const terminalSnapshot = manuallyDoneFrom === 'cancelled' || manuallyDoneFrom === 'failed';
        if (resumable || terminalSnapshot || manuallyDoneFrom === 'draft' || manuallyDoneFrom === 'human') {
          const restore = manuallyDoneFrom === 'draft' || manuallyDoneFrom === 'human' || terminalSnapshot
            ? manuallyDoneFrom
            : this.safeRecoveryStage(manuallyDoneFrom);
          add({
            target: restore,
            label: restore === 'draft' ? 'Back to Draft' : `Restore ${stageName(restore)}`,
            description: restore === manuallyDoneFrom
              ? 'Undo the manual completion and restore its prior stage and prerequisites.'
              : `The prior ${stageName(manuallyDoneFrom)} frame cannot be replayed safely; recover the preserved work in ${stageName(restore)}.`,
          });
        }
      }
      return result; // natural completion is immutable
    }
    if (view.status === 'cancelled') {
      if (resumable && cancelledFrom && cancelledFrom !== 'cancelled') {
        const restore = this.safeRecoveryStage(cancelledFrom);
        add({
          target: restore,
          label: `Restore ${stageName(restore)}`,
          description: restore === cancelledFrom
            ? 'Recreate the stage prerequisites, then resume where this attempt was cancelled.'
            : `The cancelled ${stageName(cancelledFrom)} frame cannot be replayed safely; recover the preserved work in ${stageName(restore)}.`,
        });
      }
      if (!jayadratha) add({ target: 'draft', label: 'Draft', description: 'Discard progress and make this attempt editable again.', danger: true });
      add({ target: 'done', label: 'Done', description: 'Mark this cancelled attempt done manually.' });
      return result;
    }
    if (view.status === 'failed') {
      // Past the point of no return, Retry is how the rest of a partly landed
      // proposal still lands; only discarding it is unsafe.
      if (resumable)
        add({ target: 'do', label: 'Retry', description: 'Recover the preserved work and retry the task.' });
      if (!jayadratha && !view.pointOfNoReturnPassed)
        add({ target: 'draft', label: 'Draft', description: 'Discard failed progress and start over later.', danger: true });
      if (retire) { if (!view.pointOfNoReturnPassed) add(retire); }
      else add({ target: 'done', label: 'Done', description: 'Stop treating this failure as active work.' });
      return result;
    }

    // The workflow publishes this interlock immediately before invoking an
    // activity that may atomically land a reviewed head. Its external outcome
    // is unknowable until the activity returns, so no replacement is safe here.
    if (view.state?.lifecycleTransitionBlocked) return result;

    // Once any participant has landed, workflow reconciliation is the only safe
    // continuation. A synthetic hold/Done/cancel could strand a partial saga.
    if (view.pointOfNoReturnPassed) return result;

    if (origin) {
      add({ target: origin, label: `Resume ${stageName(origin)}`, description: 'Leave the human hold and resume the originating stage.' });
    // Resolve is an internal recovery frame rather than a resumable public
    // pipeline position: restarting merely at "resolve" loses the failed
    // operation it was repairing. Do not advertise a transition we cannot
    // restore faithfully.
    } else if (resumable && view.stage !== 'escalated' && view.stage !== 'resolve' && view.waitingFor?.kind !== 'human') {
      add({ target: 'human', label: 'Waiting for human input', description: 'Stop current activity and hold this attempt for a person.' });
    }
    if (resumable && (view.stage === 'pr' || view.stage === 'review' || view.stage === 'merge') && !origin)
      add({
        target: 'do',
        label: 'Back to Working',
        description: view.stage === 'merge'
          ? 'Return the pending pull request to the agent for repair; preserved intent authorization is revalidated automatically unless the repair changes scope.'
          : view.stage === 'review'
            ? 'Return the proposal to the agent for repair; the current head approval lapses and the repaired proposal returns through Review.'
            : 'Stop proposal publication and return the preserved branch to the agent.',
      });
    if (!jayadratha && !view.pointOfNoReturnPassed)
      add({ target: 'draft', label: 'Draft', description: 'Discard all execution progress and make the attempt editable.', danger: true });
    add(retire ?? { target: 'done', label: 'Done', description: 'Stop all activity and mark this attempt done manually.' });
    return result;
  }

  /** Retire a permanent co-ordinator: cancel it, exactly as Cancel would (its
   * sub-tasks and open pull requests with it). A project's CEO is replaced
   * at once by a new CEO draft, as boot would replace it, so the project
   * shows a CEO to start (wiki features/coordinator § Retiring). */
  private async retireCoordinator(token: string, caller: ScopedToken, task: TaskRecord): Promise<TaskView> {
    const ceo = await this.isProjectCeo(task);
    await this.deliverSignal('signal_task', token, task.id, SIG.cancel);
    if (ceo) {
      (await this.deps.store.kvSet(retiredCeoKey(task.id), task.projectId));
      const userId = caller.humanSubject?.userId;
      await ensureCeo({ api: this, store: this.deps.store, tokens: this.deps.tokens }, task.projectId,
        { retired: task.id, ...(userId ? { createdBy: { kind: 'user' as const, userId } } : {}) })
        .catch((error) => console.warn(`[karmax] could not give ${task.projectId} a new CEO:`, error instanceof Error ? error.message : error));
    }
    return (await this.getTaskView(token, task.id, { live: true }))!;
  }

  /** A retired CEO restored (Restore Working) is its project's CEO again,
   * while the draft that replaced it is still untouched: a retirement undone. */
  private async reinstateRetiredCeo(task: TaskRecord): Promise<void> {
    const key = retiredCeoKey(task.id);
    if ((await this.deps.store.kvGet(key)) !== task.projectId) return;
    (await this.deps.store.kvDelete(key));
    const current = await this.deps.store.kvGet(CEO_KEY(task.projectId));
    if (current?.startsWith('creating:')) return;
    const replacement = current ? await this.deps.store.getTask(current) : undefined;
    // Someone has started, or written to, the CEO that replaced it: that one stays.
    const kept = replacement && replacement.lastView?.status !== 'cancelled' && !(await untouchedCeoDraft(this.deps.store, replacement));
    if (kept || !(await this.deps.store.kvCompareAndSet(CEO_KEY(task.projectId), current, task.id))) return;
    if (replacement?.params?.draft) (await this.deps.store.deleteTask(replacement.id));
  }

  /** Whether the task is its project's CEO (src/platform/ceo.ts), not just any co-ordinator. */
  private async isProjectCeo(task: Pick<TaskRecord, 'id' | 'projectId'>): Promise<boolean> {
    return (await this.deps.store.kvGet(CEO_KEY(task.projectId))) === task.id;
  }

  private async transitionCheckpoint(
    view: TaskView,
    resumeStage: Stage,
    pausedForHuman = false,
    humanWait?: { audience: string[]; detail: string },
    reviewConfirmed = false,
  ): Promise<TaskRecoveryCheckpoint> {
    const saved = view.state?.transitionCheckpoint as TaskRecoveryCheckpoint | undefined;
    const viewWorld = (view.world ?? view.state?.recoveryWorld) as WorldHandle | undefined;
    const recoverableWorld = view.status === 'cancelled'
      && (await this.deps.store.worldState(view.taskId)) === 'released'
      ? undefined
      : viewWorld;
    const source = saved ?? {
      // v1.22 cancellation suspends rather than destroys its world. Historical
      // cancelled views may have no handle, in which case Setup reconstructs as
      // before; when the handle exists it is the authoritative preserved state.
      world: recoverableWorld,
      messages: view.messages,
      transcripts: view.transcripts,
      reviewInfo: view.reviewInfo,
      prs: view.prs?.map((pr) => ({ ...pr })),
      seen: typeof view.state?.turnsSeen === 'number' ? view.state.turnsSeen : view.messages.length,
      target: view.targetBranch,
      // Carry multi-PR Review approvals across a replacement execution so a human
      // is not asked to re-approve branches nothing has touched. Each is still
      // pinned to the head it was given at, so a moved branch lapses regardless.
      ...(view.checkouts?.some((checkout) => checkout.approved)
        ? { checkoutApprovals: Object.fromEntries(view.checkouts.filter((c) => c.approved && c.head).map((c) => [c.name, c.head!])) }
        : {}),
      ...(view.landing ? { landing: { ...view.landing, authorizedHeads: { ...(view.landing.authorizedHeads ?? {}) } } } : {}),
    };
    const {
      humanWait: savedHumanWait,
      reviewConfirmed: _savedReviewConfirmed,
      pausedForHuman: _savedPausedForHuman,
      ...stableSource
    } = source;
    const held = humanWait ?? savedHumanWait ?? (view.waitingFor?.kind === 'human'
      ? {
          audience: view.waitingFor.audience?.length ? [...view.waitingFor.audience] : ['@creator'],
          detail: view.waitingFor.detail ?? `Paused during ${resumeStage}`,
        }
      : { audience: ['@creator'], detail: `Paused during ${resumeStage}` });
    const preservesHeldQuestion = pausedForHuman
      || Boolean(view.state?.humanPauseOrigin && view.waitingFor?.kind === 'human');
    // A lifecycle replacement is a new Temporal history, not a new agent
    // conversation. Resume the Do provider session when its credential home can
    // be leased again; the copied transcript remains the provider-independent
    // fallback when it cannot.
    const session = source.session ?? ((await this.deps.store.kvGet(`session:${view.taskId}:do`)) || undefined);
    let sessionHome = source.sessionHome;
    if (!sessionHome) {
      try {
        const meta = JSON.parse((await this.deps.store.kvGet(`sessionmeta:${view.taskId}:do`)) ?? '{}');
        sessionHome = typeof meta.home === 'string' ? meta.home || '(profile)' : undefined;
      } catch {
        /* malformed legacy metadata: the transcript still preserves context */
      }
    }
    return {
      ...stableSource,
      ...(session ? { session } : {}),
      ...(sessionHome ? { sessionHome } : {}),
      messages: source.messages.map((message) => ({ ...message })),
      transcripts: source.transcripts?.map((transcript) => ({
        ...transcript,
        messages: transcript.messages.map((message) => ({ ...message })),
      })),
      // A saved checkpoint predates the current human hold. Prefer the live PR
      // refs so a recovered Review/Merge can authorize the exact opened heads.
      prs: (view.prs ?? source.prs)?.map((pr) => ({ ...pr })),
      // The task's own pull requests (v1.30): without them the replacement
      // would take them for sub-tasks (pramana#102).
      ...((view.shipments ?? source.shipments)?.length
        ? { shipments: (view.shipments ?? source.shipments)!.map((shipment) => ({ ...shipment })) } : {}),
      ...(view.landing ? { landing: { ...view.landing, authorizedHeads: { ...(view.landing.authorizedHeads ?? {}) } } } : {}),
      ...(view.pointOfNoReturnPassed ? { pointOfNoReturnPassed: true } : {}),
      resumeStage,
      // A deliberate Landing → Do move is an integration repair, not a fresh
      // proposal. Keep intent authorization but require automated review of the
      // changed head before it can be re-admitted to the landing queue.
      ...(resumeStage === 'do' && (view.stage === 'merge' || view.stage === 'escalated')
        && view.landing?.authorization === 'authorized'
        ? {
            repairValidationPending: true,
            landing: {
              ...view.landing,
              validation: 'failed' as const,
              provider: 'ejected' as const,
              detail: view.landing.detail ?? 'Returned from Landing for repair.',
            },
          }
        : {}),
      ...(pausedForHuman ? { pausedForHuman: true } : {}),
      ...(preservesHeldQuestion ? { humanWait: { audience: [...held.audience], detail: held.detail } } : {}),
      ...(reviewConfirmed ? { reviewConfirmed: true } : {}),
    };
  }

  /**
   * The view with the question an agent escalated said in its conversation, as
   * its own message (wiki features/message-forms § Where a question lives).
   * Held only in the wait, the question — and any form in it — vanished once
   * the wait ended or another ask replaced it (#1060); in the conversation it
   * stays, and shows as answered once it is. Nothing is added when the agent's
   * last message already says it. The agent has seen what it wrote: a message
   * past `turnsSeen` is one it has not read, and would wake it.
   */
  private withAgentQuestion(task: TaskRecord, view: TaskView, callerRole: string | undefined, text: string, audience: string[])
    : { view: TaskView; role: AgentRole; message: Message } | undefined {
    const role: AgentRole = callerRole && callerRole !== 'do' && view.transcripts?.some((t) => t.role === callerRole)
      ? callerRole as AgentRole : 'do';
    const said = role === 'do' ? view.messages : view.transcripts?.find((t) => t.role === role)?.messages ?? [];
    if (said.findLast((m) => m.role === 'agent')?.text.trim() === text.trim()) return undefined;
    const message: Message = { id: `ask-${randomUUID()}`, role: 'agent', text, ts: Date.now(), asks: true,
      ...(this.sharedConversation(task) ? { author: MAIN_AGENT, to: audience } : {}) };
    const next = this.withConversationMessage(view, role, message);
    const seen = view.state?.turnsSeen;
    if (role === 'do' && typeof seen === 'number' && seen >= view.messages.length)
      next.state = { ...view.state, turnsSeen: next.messages.length };
    return { view: next, role, message };
  }

  /** Clone a view and append one accepted message to exactly one agent transcript. */
  private withConversationMessage(view: TaskView, role: AgentRole, message: Message): TaskView {
    const messages = view.messages.map((candidate) => ({ ...candidate }));
    if (role === 'do' && !messages.some((candidate) => candidate.id === message.id))
      messages.push({ ...message });
    const transcripts = view.transcripts?.map((transcript) => ({
      ...transcript,
      messages: transcript.messages.map((candidate) => ({ ...candidate })),
    })) ?? [];
    let transcript = transcripts.find((candidate) => candidate.role === role);
    if (!transcript) {
      transcript = {
        role,
        label: role === 'do' ? 'Agent' : role === 'merge' ? 'Merge agent' : role === 'resolve' ? 'Resolve agent' : 'Confirm agent',
        messages: [],
      };
      transcripts.push(transcript);
    }
    if (!transcript.messages.some((candidate) => candidate.id === message.id))
      transcript.messages.push({ ...message });
    return { ...view, messages, transcripts };
  }

  /** Stop every execution-owned source of activity before replacing or
   * terminalizing a run. Coordinator cancellation is explicit because workflow
   * termination cannot run deterministic finally blocks. */
  private async stopTaskActivity(
    task: TaskRecord,
    view: TaskView,
    reason: string,
    disposition: 'replace' | 'cancel' | 'discard' = 'replace',
    gracefulTimeoutMs = 30_000,
  ): Promise<string[]> {
    const minor = Number(String(task.workflowVersion ?? '').split('.')[1] ?? 0);
    const graceful = minor >= 22 && disposition !== 'discard';
    // Act on a handle bound to the run resolved now: `task` may predate a
    // continue-as-new that moved the pin, and a run that continues as new
    // between resolving and signalling answers not-found. Then resolve the
    // live run again and stop that one (WF-3/WF-4). Returns every run it
    // acted on, the last being the one stopped.
    const attempted: string[] = [];
    for (let attempt = 1; ; attempt++) {
      const runId = (await this.currentRunId(task.id));
      if (runId) attempted.push(runId);
      const handle = this.deps.client.workflow.getHandle(task.id, runId);
      let closed = false;
      let stoppedGracefully = false;
      if (graceful && typeof (handle as any).result === 'function') {
        if (disposition === 'replace') {
          (await this.deps.store.kvSet(lifecycleReplacementKey(task.id), JSON.stringify({
            ...(runId ? { runId } : {}),
            requestedAt: Date.now(),
          })));
        }
        try {
          await handle.signal(disposition === 'cancel' ? 'cancel' : 'prepareLifecycleReplacement');
          await withTimeout(Promise.resolve((handle as any).result()), gracefulTimeoutMs);
          stoppedGracefully = true;
        } catch (error) {
          // A wedged/older execution still has the bounded termination fallback.
          closed = error instanceof WorkflowNotFoundError;
        }
      }
      if (!stoppedGracefully && !closed) {
        await handle.terminate(reason).catch((error: unknown) => {
          if (!(error instanceof WorkflowNotFoundError)) throw error;
          closed = true;
        });
      }
      if (!closed || !runId || (await this.currentRunId(task.id)) === runId) break;
      if (attempt === 3)
        throw new Error(`${task.title} kept continuing as new while it was being stopped; try again.`);
    }
    await this.withdrawCoordinatorClaims(task, view);
    return attempted;
  }

  /** Withdraw what a stopped run still holds in the coordinators: queued or
   * granted agent turns, account leases and merge-queue places. A run that
   * ended without running its own cleanup (terminated, failed) leaves them
   * behind, and the merge queue's dead-holder check cannot tell that run from
   * its replacement, which shares the task id. */
  private async withdrawCoordinatorClaims(task: TaskRecord, view: TaskView): Promise<void> {
    // Do not trust only the projected turn: pre-1.7 account waits did not expose
    // their turnId, and a stale snapshot can lag a just-enqueued agent request.
    // Query both coordinators and withdraw every request owned by this task.
    const turnIds = new Set<string>(view.agentTurn?.turnId ? [view.agentTurn.turnId] : []);
    await Promise.all([
      this.deps.client.workflow.getHandle(agentQueueId()).query(QRY_AGENT_QUEUE)
        .then((queue: any) => {
          for (const item of [...(queue?.queue ?? []), ...(queue?.current ?? [])])
            if (item?.taskId === task.id && item?.turnId) turnIds.add(String(item.turnId));
        })
        .catch(() => undefined),
      this.deps.client.workflow.getHandle(accountCoordinatorId()).query(QRY_ACCOUNT_TASK_LEASES, task.id)
        .then((ids: unknown) => {
          if (Array.isArray(ids)) for (const id of ids) if (id) turnIds.add(String(id));
        })
        .catch(() => undefined),
    ]);

    const signals: Promise<unknown>[] = [];
    for (const turnId of turnIds) {
      signals.push(this.deps.client.workflow.getHandle(agentQueueId()).signal(SIG_CANCEL_AGENT, { taskId: task.id, turnId }));
      signals.push(this.deps.client.workflow.getHandle(accountCoordinatorId()).signal(SIG_CANCEL_ACCOUNT, { taskId: task.id, turnId }));
    }
    const world = (view.world ?? view.state?.recoveryWorld) as WorldHandle | undefined;
    const rememberedDomain = typeof view.state?.mergeDomain === 'string' ? view.state.mergeDomain : undefined;
    // A GitHub landing leases one domain per participant repository, which the
    // world alone does not name; the run publishes every domain it holds.
    const publishedDomains = Array.isArray(view.state?.mergeDomains)
      ? view.state.mergeDomains.filter((domain): domain is string => typeof domain === 'string')
      : [];
    const domains = [...publishedDomains, ...(world
      ? [...mergeQueueDomains(world, view.targetBranch ?? world.target ?? 'main', task.projectId), ...(rememberedDomain ? [rememberedDomain] : [])]
      : view.stage === 'merge'
        ? [rememberedDomain ?? mergeQueueDomains(undefined, view.targetBranch ?? 'main', task.projectId)[0]!]
        : rememberedDomain
          ? [rememberedDomain]
          : [])];
    for (const domain of [...new Set(domains)]) {
      signals.push(this.deps.client.workflow.signalWithStart(MERGE_QUEUE_WORKFLOW, {
        workflowId: mergeQueueId(domain),
        taskQueue: this.deps.taskQueue,
        args: [{ domain }],
        signal: SIG_CANCEL_MERGE,
        signalArgs: [{ taskId: task.id }],
      }));
    }
    await Promise.all(signals.map((signal) => signal.catch(() => undefined)));
  }

  /** Setup can be terminated before a WorldHandle containing `worldLeaseId` is
   * ever published. Reclaim by durable task ownership instead of relying on an
   * in-memory activity finally block that may never run after failover. */
  private async releaseTaskRunnerLeases(taskId: string): Promise<void> {
    for (const lease of (await this.deps.store.worldLeasesForTask(taskId))) {
      if (this.deps.runners) (await this.deps.runners.release(String(lease.id), 'unknown'));
      else (await this.deps.store.releaseWorldLease(String(lease.id)));
    }
  }

  /** Cancellation publishes its terminal view before saving/parking the world.
   * ALLOW_DUPLICATE only permits reuse of a CLOSED Temporal execution. Never
   * terminate that cleanup or use TERMINATE_EXISTING: either could interrupt the
   * checkpoint, and an overlapping request could target a newer recovery run.
   * Poll describe rather than result(), which long-polls and follows run chains.
   */
  private async waitForTerminalCleanup(task: TaskRecord, view: TaskView): Promise<void> {
    if (!['done', 'cancelled', 'failed'].includes(view.status)) return;
    const deadline = Date.now() + TERMINAL_CLEANUP_TIMEOUT_MS;
    let handle = await this.workflowHandle(task.id, task);
    let pinned = false;
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0)
        throw new Error('This task is still finishing cleanup. Try again shortly.');
      let execution;
      try {
        execution = await withTimeout<WorkflowExecutionDescription>(handle.describe(), Math.min(remaining, QUERY_TIMEOUT_MS));
      } catch (error) {
        // Deleted/expired history cannot still own this workflow id.
        if (error instanceof WorkflowNotFoundError) return;
        throw new Error(`Cannot verify that this task has finished cleanup (${unwrapCause(error)}). Try again shortly.`);
      }
      if (execution.status.name !== 'RUNNING') return;
      if (!pinned) {
        // Legacy tasks need an id-only lookup once. Subsequent polls must never
        // switch to a concurrent replacement after the original run closes.
        handle = this.deps.client.workflow.getHandle(task.id, execution.runId);
        pinned = true;
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(250, remaining)));
    }
  }

  private async startTransitionReplacement(
    task: TaskRecord,
    view: TaskView,
    resumeStage: Stage,
    pausedForHuman = false,
    humanWait?: { audience: string[]; detail: string },
    reviewConfirmed = false,
  ): Promise<TaskView> {
    await this.waitForTerminalCleanup(task, view);
    const { startType, input, version } = await this.buildStart(task, true);
    input.recovery = (await this.transitionCheckpoint(view, resumeStage, pausedForHuman, humanWait, reviewConfirmed));
    const started = await withTimeout(this.deps.client.workflow.start(startType, {
      taskQueue: this.deps.taskQueue,
      workflowId: task.id,
      workflowTaskTimeout: TASK_WORKFLOW_TASK_TIMEOUT,
      workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
      args: [input],
    }), START_TIMEOUT_MS);
    (await this.deps.store.setTaskWorkflowVersion(task.id, version));
    (await this.deps.store.setTaskExecutionWorkflow(task.id, task.workflow));
    const runId = (started as any)?.firstExecutionRunId ?? (started as any)?.runId;
    (await this.deps.store.patchTaskParams(task.id, {
      archived: false,
      draft: false,
      ...(typeof runId === 'string' && runId ? { _workflowRunId: runId } : {}),
    }));
    // The new run is now durable and its run id (when available) is pinned. Its
    // first view may race this platform-side projection, but neither belongs to
    // the stopped run, so the old-run terminal suppression is no longer needed.
    (await this.deps.store.kvDelete(lifecycleReplacementKey(task.id)));
    const {
      manuallyDoneFrom: _manuallyDoneFrom,
      manuallyDoneView: _manuallyDoneView,
      transitionCheckpoint: _transitionCheckpoint,
      humanPauseOrigin: _humanPauseOrigin,
      cancelledFrom: _cancelledFrom,
      restoringTo: _restoringTo,
      ...priorState
    } = view.state;
    const restoringProposal = !pausedForHuman && ['pr', 'review', 'merge'].includes(resumeStage);
    const initialStage: Stage = restoringProposal ? 'pr' : resumeStage;
    const starting: TaskView = {
      ...view,
      stage: initialStage,
      status: pausedForHuman ? 'waiting' : 'active',
      actions: pausedForHuman ? this.lifecycleActions(view) : this.resumedActions(view.actions, initialStage),
      waitingFor: pausedForHuman
        ? {
            kind: 'human',
            audience: input.recovery.humanWait?.audience ?? ['@creator'],
            detail: input.recovery.humanWait?.detail ?? `Paused during ${resumeStage}`,
          }
        : undefined,
      agentTurn: undefined,
      error: undefined,
      state: {
        ...priorState,
        cancelled: false,
        ...(pausedForHuman ? { humanPauseOrigin: resumeStage } : {}),
        ...(restoringProposal ? { restoringTo: resumeStage } : {}),
        recoveryWorld: input.recovery.world,
      },
      updatedAt: Date.now(),
    };
    (await this.deps.store.saveView(task.id, starting));
    return {
      ...starting,
      actions: this.lifecycleActions(starting, task),
      stageTransitions: (await this.availableStageTransitions((await this.deps.store.getTask(task.id))!, starting)),
    };
  }

  /** Move one attempt to an explicitly advertised lifecycle destination. */
  async moveTaskStage(token: string, taskId: string, target: string): Promise<TaskView> {
    const task = (await this.deps.store.getTask(taskId));
    const caller = (await this.require(token, 'signal_task', { projectId: task?.projectId, taskId }));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    const view = task.params.draft ? (await this.getDraftView(token, taskId)) : await this.transitionSourceView(task);
    if (!view) throw new Error('task has no lifecycle state yet');
    const move = (await this.availableStageTransitions(task, view)).find((candidate) => candidate.target === target);
    if (!move) throw new Error(`cannot move this attempt from ${stageName(view.stage)} to ${stageName(target)}`);
    // Stopping a permanent co-ordinator — retiring it, or discarding its run
    // to Draft — is a person's decision: an agent reads text it did not write,
    // and one call would silently stop a whole project's co-ordination.
    // (A move to Cancelled from a manual Done is a restore, not a retirement.)
    const stopping = view.status !== 'cancelled' && view.status !== 'done' && (target === RETIRE_TARGET || target === 'draft');
    if (caller.kind === 'agent' && stopping && !task.params.draft && coordinatorSetting(task.params))
      throw new CapabilityError(RETIRE_NEEDS_PERSON);
    if (stopping && target === RETIRE_TARGET) return this.retireCoordinator(token, caller, task);

    if (task.params.draft && target === 'do') {
      await this.queueTask(token, taskId);
      return (await this.getTaskView(token, taskId, { live: true }))!;
    }

    if (target === 'done') {
      const from = task.params.draft ? 'draft' : view.state?.humanPauseOrigin ? 'human' : view.stage;
      const checkpoint = task.params.draft ? undefined : (await this.transitionCheckpoint(view, view.stage));
      if (!task.params.draft && !['done', 'cancelled', 'failed'].includes(view.status)) {
        // Stop the run as a replacement, not a cancellation: cancellation
        // cleanup closes open pull requests, silently dropping work the person
        // just declared done (task #395). No successor run follows.
        const runs = await this.stopTaskActivity(task, view, 'Task marked done manually', 'replace');
        (await this.deps.store.kvDelete(lifecycleReplacementKey(task.id)));
        // No successor run will supersede the late publications of the runs
        // the stop reached, including one that continued as new under it.
        for (const runId of runs) (await this.deps.store.retireViewRun(task.id, runId));
      }
      if (task.params.draft) (await this.deps.store.clearDraft(taskId));
      // WF-32: `view` predates the stop. The stored view is newer for its PRs:
      // the stopped run's last publication, or what GitHub's webhook recorded.
      const stored = (await this.deps.store.getTask(taskId))?.lastView;
      const done: TaskView = {
        ...withPullRequestStates(view, stored),
        stage: 'done',
        status: 'done',
        waitingFor: undefined,
        agentTurn: undefined,
        actions: [],
        state: {
          ...view.state,
          draft: false,
          manuallyDoneFrom: from,
          ...(checkpoint ? { transitionCheckpoint: checkpoint } : {}),
          ...(['cancelled', 'failed'].includes(view.status) ? { manuallyDoneView: view } : {}),
        },
        updatedAt: Date.now(),
      };
      (await this.deps.store.saveView(taskId, done));
      // The stopped run's last view was a lifecycle replacement, which never
      // settles a child, so its parent hears about this Done from here.
      await notifyChildSettlement(this.deps.store, this.deps.client, done)
        .catch((error) => console.warn(`[karmax] could not tell the parent that ${taskId} is done:`, error));
      return { ...done, stageTransitions: (await this.availableStageTransitions((await this.deps.store.getTask(taskId))!, done)) };
    }

    const manuallyDoneFrom = view.state?.manuallyDoneFrom as Stage | 'draft' | 'human' | undefined;
    if (view.status === 'done' && manuallyDoneFrom === 'draft' && target === 'draft') {
      (await this.deps.store.updateTaskParams(taskId, { ...task.params, draft: true, archived: false }));
      return (await this.getDraftView(token, taskId))!;
    }
    if (view.status === 'done' && (target === 'cancelled' || target === 'failed')) {
      const previous = view.state?.manuallyDoneView as TaskView | undefined;
      if (!previous || previous.stage !== target) throw new Error(`the prior ${target} state is unavailable`);
      const restored = { ...previous, updatedAt: Date.now() };
      (await this.deps.store.saveView(taskId, restored));
      (await this.deps.store.updateTaskParams(taskId, { ...task.params, archived: false }));
      return { ...restored, stageTransitions: (await this.availableStageTransitions((await this.deps.store.getTask(taskId))!, restored)) };
    }
    if (view.status === 'done' && manuallyDoneFrom === 'human' && target === 'human') {
      const checkpoint = view.state?.transitionCheckpoint as TaskRecoveryCheckpoint | undefined;
      const origin = checkpoint?.resumeStage;
      if (!origin) throw new Error('the prior human hold origin is unavailable');
      return this.startTransitionReplacement(task, view, origin, true);
    }

    if (target === 'draft') {
      await this.waitForTerminalCleanup(task, view);
      const stopped = ['done', 'cancelled', 'failed'].includes(view.status) ? undefined
        : await this.stopTaskActivity(task, view, 'Task moved back to Draft', 'discard');
      const world = (view.world ?? view.state?.recoveryWorld) as WorldHandle | undefined;
      if (world && this.deps.worlds) {
        const opened = await this.deps.worlds.open(world).catch(() => undefined);
        await opened?.destroy().catch(() => undefined);
      }
      (await this.deps.store.kvDelete(`attempt-choice:${taskId}`));
      (await this.deps.store.updateTaskParams(taskId, {
        ...task.params,
        draft: true,
        archived: false,
        _discardProgress: true,
      }));
      const runId = stopped?.at(-1) ?? (await this.deps.store.taskMetadata(taskId))?.params?._workflowRunId;
      if (typeof runId === 'string' && runId) (await this.deps.store.swapTaskRun(taskId, runId, ''));
      (await this.deps.store.electPrincipal(task.intentId ?? task.id));
      return (await this.getDraftView(token, taskId))!;
    }

    if (view.state?.humanPauseOrigin === target) {
      await (await this.workflowHandle(taskId)).signal(SIG.retry);
      return (await this.getTaskView(token, taskId, { live: true }))!;
    }

    if (view.status === 'failed' && target === 'do') {
      await this.recoverFailedTask(taskId);
      return (await this.getTaskView(token, taskId))!;
    }

    if (!['done', 'cancelled', 'failed'].includes(view.status))
      await this.stopTaskActivity(task, view, target === 'human' ? 'Task paused for human input' : `Task moved to ${target}`);
    const resumeStage = target === 'human' ? view.stage : target as Stage;
    const resumed = await this.startTransitionReplacement(task, view, resumeStage, target === 'human');
    if (view.status === 'cancelled') await this.reinstateRetiredCeo(task);
    return resumed;
  }

  /**
   * Pause the calling task at its exact current stage and route a concrete
   * question to selected humans. Task-scoped callers may only escalate
   * themselves; this makes the capability safe to grant to every agent role.
   */
  async escalateToHuman(
    token: string,
    args: { taskId?: string; audience: string[]; message: string; urgency?: Urgency; replaces?: string },
  ): Promise<TaskView> {
    const caller = (await this.require(token, 'escalate_to_human'));
    args = { ...args, audience: canonicalSelectors(args.audience) };
    // A form nobody would be shown is refused here, saying why (wiki features/message-forms).
    assertMessageForms(String(args.message ?? ''));
    // The question it replaces: checked first, closed (as of now, so it points at this one)
    // once this one is valid, before the escalation stops the asking agent's turn and its
    // token with it: nothing after asking may still need it (#1494: #1456's `replaces` at
    // 20:39 was never recorded).
    // A replaced question stays open until the one replacing it is asked (conversationAsks).
    // A reworded copy is the same ask to the person's devices: it keeps the one it replaces' ring key.
    const replaces = args.replaces;
    if (replaces) await this.withdrawAsk(token, replaces, { replaced: true }, { check: true });
    const ringAsk = replaces ? await this.replacedAskRingKey(caller, replaces) : undefined;
    return this.escalateToHumanAsked(token, caller, { ...args, ...(ringAsk ? { ringAsk } : {}),
      ...(replaces ? { beforeAsking: async () => { await this.withdrawAsk(token, replaces, { replaced: true }, { at: Date.now() }); } } : {}) });
  }

  /** The ring key (askRingKey) of the question an escalation replaces: its own escalation's, else its words'. */
  private async replacedAskRingKey(caller: ScopedToken, itemId: string): Promise<string | undefined> {
    const taskId = caller.taskId !== '*' ? caller.taskId : undefined;
    const messageId = /^(?:form|question):(.+?)(?::\d+)?$/.exec(itemId)?.[1];
    if (!taskId || !messageId) return undefined;
    const view = await this.deps.store.taskSnapshotAsync(taskId).catch(() => undefined);
    const text = view?.messages?.find((message) => message.id === messageId)?.text;
    if (typeof text !== 'string') return undefined;
    const escalation = (await this.deps.store.eventsOfType(taskId, 'task.escalated')).findLast((event) => event.payload?.detail === text);
    return typeof escalation?.payload?.ask === 'string' && escalation.payload.ask ? escalation.payload.ask : askRingKey(text);
  }

  private async escalateToHumanAsked(
    token: string,
    caller: ScopedToken,
    args: { taskId?: string; audience: string[]; message: string; urgency?: Urgency; ringAsk?: string;
      /** Run once the ask is valid, before anything stops the asking turn (and its token). */
      beforeAsking?: () => Promise<void> },
  ): Promise<TaskView> {
    const taskId = args.taskId ?? (caller.taskId !== '*' ? caller.taskId : undefined);
    if (!taskId) throw new Error('taskId is required for a non-task caller');
    const task = (await this.deps.store.getTask(taskId));
    // Another of the task's agents (a helper called in with @, the Responder, a
    // Reviewer) asking people does not hold the task the main agent is driving:
    // it asks them in the conversation, and their reply calls it back.
    if (task && caller.taskId === taskId && caller.participant && caller.participant !== MAIN_AGENT && this.sharedConversation(task)
      && task.lastView?.waitingFor?.kind !== 'responder') {
      if (!args.audience?.length) throw new ValidationError(unnamedAudienceError(await this.escalationTargets(task), !!task.parentTaskId));
      const audience = args.audience;
      const posted = await this.postTaskMessage(token, taskId, { text: args.message, to: audience,
        ...(args.urgency ? { urgency: args.urgency } : {}) });
      return { ...(task.lastView as TaskView), asked: posted.notified, ...(posted.reached ? { reached: posted.reached } : {}),
        note: `Asked ${posted.notified.join(', ')} in the conversation. End your turn; their reply calls you back.${posted.note ? ` ${posted.note}` : ''}` } as TaskView;
    }
    // A task agent escalates its own task's requests, and those its sub-tasks
    // routed to it (it is their default audience).
    // …and a task waiting on its decision (a Review, or a landing hold, of a task it created).
    if (caller.taskId !== '*' && caller.taskId !== taskId && task?.parentTaskId !== caller.taskId
      && !reviewedBy(task?.lastView, caller.taskId))
      throw new CapabilityError('a task agent may only escalate its own task, a request from its sub-task, or a task waiting on its decision');
    if (caller.taskId === '*' || caller.taskId === taskId)
      (await this.require(token, 'escalate_to_human', { projectId: task?.projectId, taskId }));
    if (!task) throw new Error(`no task ${taskId}`);
    const view = await this.transitionSourceView(task);
    // Escalating a request the task is already waiting on redirects it: the
    // same wait, asking other people (software-dev ≥1.27). Anything else is the
    // historical lifecycle move that stops the work and holds for input.
    const waitingOn = view.waitingFor?.kind;
    const redirect = this.sharedConversation(task) && (waitingOn === 'human' || waitingOn === 'parent' || waitingOn === 'responder');
    // A parent adding its note to its sub-task's requests through it: they go
    // to these people with it, and a sub-task still at work keeps working.
    const passing = caller.taskId !== '*' && caller.taskId !== taskId ? await this.subTaskAsks(task, caller.taskId) : undefined;
    if (!redirect && !passing?.count && !(await this.availableStageTransitions(task, view)).some((move) => move.target === 'human'))
      throw new Error(`cannot request human input from ${stageName(view.stage)}`);

    const audience = [...new Set((args.audience ?? []).map((selector) => String(selector).trim()).filter(Boolean))];
    // An ask a person must answer names them. A default here once sent a
    // sub-task's question past its parent to the top of its creator chain (#533);
    // what an agent can answer goes to the task's ordinary route instead.
    if (!audience.length) throw new ValidationError(unnamedAudienceError(await this.escalationTargets(task), !!task.parentTaskId));
    if (audience.length > 32) throw new Error('at most 32 audience selectors may be used');
    const avatarRecipients: import('../domain/types.js').Avatar[] = [];
    const initiatingUserId = (await this.deps.store.taskPersonUserId(task.id));
    // A parent passing on its sub-task's requests names Authorizers to decide
    // them (passOnSubTaskAsks), not to answer a question.
    const passingOn = !!passing?.count;
    for (const selector of audience) {
      if (selector.startsWith('avatar:')) {
        avatarRecipients.push((await this.routedAvatar(task, selector, initiatingUserId, passingOn ? 'decide' : 'responder')));
        continue;
      }
      if (!(await this.deps.store.humanAudience(task.id, [selector])).length)
        throw new Error(`Human route ${selector} does not resolve to a human in this organization`);
    }
    const detail = String(args.message ?? '').trim();
    if (!detail) throw new Error('message is required');
    if ([...detail].length > 4_000) throw new Error('message must be at most 4000 characters');
    await args.beforeAsking?.();

    let held: TaskView;
    if (!redirect && passing?.count) {
      await this.passOnSubTaskAsks(token, task, passing, audience, { taskId: caller.taskId, note: detail, at: Date.now() });
      return { ...view, note: `Passed ${passing.count === 1 ? 'its request' : `its ${passing.count} requests`} on to ${audience.join(', ')}.` } as TaskView;
    }
    if (redirect) {
      // The task's own agent rewording the question: its new words are said in
      // the conversation too (once, waking nobody), as the first asking was.
      const message: Message | undefined = caller.taskId === taskId ? { id: `ask-${randomUUID()}`, role: 'agent', text: detail, ts: Date.now(),
        author: caller.participant && isParticipantKey(caller.participant) ? caller.participant : MAIN_AGENT, to: audience } : undefined;
      await (await this.workflowHandle(taskId)).signal('reroute', { audience: audience.filter((selector) => !selector.startsWith('avatar:')).length
        ? audience : [...audience, '@creator'], detail, ...(message ? { message } : {}) });
      held = { ...view, waitingFor: { ...view.waitingFor!, kind: 'human', audience, detail } };
      // A sub-task's question passed on to people no longer waits on its parent,
      // which would otherwise keep being prompted to answer it (#454).
      if (waitingOn === 'parent' && task.parentTaskId) {
        try {
          await (await this.workflowHandle(task.parentTaskId)).signal(SIG.subtaskRedirected, { childTaskId: task.id });
        } catch { /* the parent is gone: nothing waits on it */ }
      }
    } else {
      await this.stopTaskActivity(task, view, `Escalated to ${audience.join(', ')}`);
      const asked = caller.taskId === taskId ? this.withAgentQuestion(task, view, caller.role, detail, audience) : undefined;
      held = await this.startTransitionReplacement(task, asked?.view ?? view, view.stage, true, { audience, detail });
      if (asked) await this.publishConversationMessage(taskId, asked.role, asked.message);
    }
    const requestedBy = caller.taskId !== '*'
      ? `task-agent:${caller.taskId}:${caller.profileId}`
      : caller.principal;
    const event = {
      taskId,
      type: 'task.escalated',
      ts: Date.now(),
      payload: { audience, detail, requestedBy, originStage: view.stage,
        urgency: normalizeUrgency(args.urgency, DEFAULT_URGENCY.escalated), ...(args.ringAsk ? { ask: args.ringAsk } : {}) },
    };
    const seq = (await this.deps.store.appendEvent(event));
    this.deps.bus?.emit({ ...event, seq });
    const people = audience.filter((selector) => !selector.startsWith('avatar:'));
    const reach = people.length ? await this.alertReaches(task, people, event.payload.urgency) : undefined;
    if (reach) held = { ...held, reached: reach.reached, ...(reach.note ? { note: reach.note } : {}) } as TaskView;
    // The asking agent's turn stopped inside this call, so it never reads this result:
    // what reached whom is told on its next turn (runAgentTurn's reach notice).
    if (reach?.reached.length && caller.taskId === taskId)
      await this.deps.store.kvSet(askReachNoticeKey(taskId, caller.participant ?? caller.role ?? MAIN_AGENT),
        askReachNotice(event.ts, reach.reached, reach.note)).catch(() => undefined);
    // After the escalation, so its approvals are the people's ask (one actionable row per task).
    if (passing?.count) await this.passOnSubTaskAsks(token, task, passing, audience, { taskId: caller.taskId, note: detail, at: Date.now() });
    if (task.parentTaskId && caller.taskId === taskId) await this.noteInParent(task, audience, detail);
    for (const avatar of passingOn ? [] : avatarRecipients) {
      await this.callAvatar(avatar, 'responder', `${avatar.name}: respond to task #${task.num ?? task.id}`,
        `The agent working on task #${task.num ?? task.id} (${JSON.stringify(task.title)}) asked for your intervention:

${untrustedBlock('request from the agent', detail)}

When ready, call signal_task for task id ${task.id} with signal "followUp" and the concrete guidance or decision in text. Address role "${caller.role ?? 'do'}" when relevant. Then briefly report what you sent.`,
        { taskId: task.id, type: 'avatar.response-dispatch-failed', payload: { avatarId: avatar.id } });
    }
    return held;
  }

  /** The Avatar an `avatar:<task id>` route names, refused unless the person
   * `task` acts for may call it here. */
  private async routedAvatar(task: TaskRecord, selector: string, initiatingUserId: string | undefined, role: AvatarRole): Promise<Avatar> {
    const avatar = (await this.deps.store.getAvatar(selector.slice(7)));
    // The organization's Authorizer decides requests for every project of it.
    const reaches = avatar?.projectId === task.projectId
      || (role === 'decide' && !!avatar && (await organizationJudge(this.deps.store, task.projectId))?.id === avatar.id);
    if (!avatar || !reaches || !(await avatarEnabled(this.deps.store, avatar)))
      throw new ValidationError(`Authorizer route ${selector} is not available in this project`);
    if (!(await avatarCallableBy(this.deps.store, avatar, initiatingUserId)))
      throw new CapabilityError(await notCallableReason(this.deps.store, avatar, initiatingUserId));
    if (!avatarAllows(avatar, role))
      throw new ValidationError(`Authorizer ${JSON.stringify(avatar.name)} can't be called in as ${AVATAR_ROLE_LABELS[role]}`);
    return avatar;
  }

  /** Call an Avatar in for task `failure.taskId`: a task whose agent forks it
   * (and so acts with its authority) to do `prompt`, and finishes when its
   * agent has (nothing to review: what it decided is done). It is made with a
   * token of its own for the asking task, judged as the person that task acts
   * for: the asking turn's token may be gone already (an ask ends the turn),
   * and need not reach the Authorizer's project (the organization's Authorizer decides
   * for its other projects). A failure is recorded on `failure.taskId`.
   *
   * A call to decide a request (`subject`) runs without a computer when its
   * model can (decidesWithoutComputer): it only uses tavya's platform tools,
   * so it starts in seconds and no full sandbox account can stop it (#1208).
   * It keeps the irreversible capabilities a computerless task holds back:
   * its authority is the Authorizer's either way, and an approver must hold what
   * it grants. The call is recorded until its task ends (settleAvatarCalls),
   * so a request it left undecided is never left pending with nobody asked. */
  private async callAvatar(avatar: Avatar, role: AvatarRole, title: string, prompt: string,
    failure: { taskId: string; type: string; payload: Record<string, unknown> },
    opts: {
      /** Judged as this person instead of the one the asking task acts for: a
       * person's own Authorizer deciding for their personal items. */
      person?: string;
      /** The request it decides: followed until decided (settleAvatarCalls). */
      subject?: AvatarCallSubject;
      /** The call made again (2) after one that failed: on the project's computer. */
      attempt?: number;
    } = {}): Promise<boolean> {
    const attempt = opts.attempt ?? 1;
    const computerless = role === 'decide' && attempt === 1 && decidesWithoutComputer(avatar, opts.subject);
    // A decision ends in one sentence the asking task's cards and agent show (task #1205).
    const decides = role === 'decide' ? opts.subject : undefined;
    try {
      // The task it is about, by id and with its project: its #number alone means another task in the Authorizer's project.
      const about = await this.deps.store.getTask(failure.taskId);
      const asked = [prompt, ...(about ? [askingTaskLine(about, avatar.projectId)] : []),
        ...(decides ? [AVATAR_REASON_ASK] : [])].join('\n\n');
      const { token } = await this.deps.tokens.mint({ taskId: failure.taskId, profileId: 'do', role: MAIN_AGENT,
        principal: 'system:avatar-call', projectId: avatar.projectId, organizationId: avatar.organizationId,
        ceiling: AVATAR_CALL_CAPABILITIES, grantorCaps: AVATAR_CALL_CAPABILITIES, ttlMs: 60_000 });
      const fork = await this.createTask(token, {
        projectId: avatar.projectId, workflow: 'just-do', title, prompt: asked,
        params: { 'agent:do': { ...avatar.runtime, resumeFrom: { taskId: avatar.id, role: MAIN_AGENT } }, confirm: { layers: [] },
          ...(computerless ? { computer: { provider: NO_COMPUTER } } : {}) },
        ...(computerless ? { keepIrreversible: [...IRREVERSIBLE_CAPABILITIES] } : {}),
      }, undefined, { avatarRole: role, ...(opts.person ? { person: opts.person } : {}) });
      if (opts.subject && role === 'decide') {
        const call: AvatarCall = { forkTaskId: fork.id, avatarId: avatar.id, role, title, prompt, failure,
          ...(opts.person ? { person: opts.person } : {}), subject: opts.subject, organizationId: avatar.organizationId,
          attempt, computerless, at: Date.now() };
        await this.deps.store.kvSet(avatarCallKey(fork.id), JSON.stringify(call));
      }
      // Its card links the task it decides in (avatar-decisions.ts).
      if (decides) await this.noteAvatarCall({ requestId: decides.id, avatarId: avatar.id, taskId: fork.id, forTaskId: failure.taskId });
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failed = { taskId: failure.taskId, type: failure.type, ts: Date.now(),
        payload: { ...failure.payload, error: message } };
      const seq = (await this.deps.store.appendEvent(failed));
      this.deps.bus?.emit({ ...failed, seq });
      // The card says it could not decide; people decide, as they always could.
      if (decides) await this.noteAvatarCall({ requestId: decides.id, avatarId: avatar.id, forTaskId: failure.taskId, error: message });
      return false;
    }
  }

  private avatarCallSweep?: Promise<number>;
  /**
   * Follow every decide call whose task has ended (wiki features/avatars §
   * Calling one in): its request decided, withdrawn or ignored is forgotten; a
   * task that failed calls the Authorizer once more (on a computer this time);
   * otherwise the request goes to the people who can decide it and the asking
   * task records `avatar.decision-missing`. Run by the reconcile sweep (src/main.ts),
   * after it settles workflows that failed without publishing. Returns how many
   * calls it followed up.
   */
  async settleAvatarCalls(): Promise<number> {
    // One at a time: two sweeps must not both call again or both ask people.
    return this.avatarCallSweep ??= this.settleAvatarCallsOnce().finally(() => { this.avatarCallSweep = undefined; });
  }

  private async settleAvatarCallsOnce(): Promise<number> {
    let followed = 0;
    for (const entry of await this.deps.store.kvEntries(AVATAR_CALL_PREFIX)) {
      let call: AvatarCall;
      try { call = JSON.parse(entry.value) as AvatarCall; } catch { await this.deps.store.kvDelete(entry.key); continue; }
      const fork = await this.deps.store.getTask(call.forkTaskId);
      const status = fork?.lastView?.status;
      const end: AvatarCallEnd | undefined = !fork ? 'missing'
        : status === 'done' || status === 'cancelled' || status === 'failed' ? status : undefined;
      if (!end) continue;
      try {
        const next = afterAvatarCall(call, end, await this.avatarCallOpen(call));
        if (next !== 'forget') followed++;
        if (next === 'call-again') {
          const avatar = await this.deps.store.getAvatar(call.avatarId);
          const event = { taskId: call.failure.taskId, type: 'avatar.call-repeated', ts: Date.now(),
            payload: { subject: call.subject, avatarId: call.avatarId, forkTaskId: call.forkTaskId, error: fork?.lastView?.error ?? null } };
          const seq = await this.deps.store.appendEvent(event);
          this.deps.bus?.emit({ ...event, seq });
          const called = !!avatar && await this.callAvatar(avatar, 'decide', call.title, call.prompt, call.failure,
            { ...(call.person ? { person: call.person } : {}), subject: call.subject, attempt: call.attempt + 1 });
          if (!called) await this.leaveAvatarRequestToPeople(call, end, fork?.lastView?.error);
        } else if (next === 'people') {
          await this.leaveAvatarRequestToPeople(call, end, fork?.lastView?.error);
        }
      } catch (error) {
        // Tried again at the next sweep.
        console.warn(`[karmax] could not follow up Authorizer call ${call.forkTaskId}:`, error);
        continue;
      }
      await this.deps.store.kvDelete(entry.key);
    }
    return followed;
  }

  /** Whether the request a call decides still waits for a decision: open, not ignored. */
  private async avatarCallOpen(call: AvatarCall): Promise<boolean> {
    const kinds = subjectKinds(call.subject);
    return (await taskRequests(this.deps.store, call.organizationId, call.failure.taskId))
      .some((request) => kinds.includes(request.kind) && request.id === call.subject.id && request.state === 'open');
  }

  /**
   * The Authorizer did not decide: the request goes to the people who can, as the
   * console's summon sends it (the lowest level that can grant it all, else
   * the owners, else everyone eligible), and they are notified. Requests that
   * asked people beside the Authorizer from the start (vault credentials, apps, a
   * person's own items) already wait on them; an app's question is left to
   * its people as the Authorizer's "defer" would. The asking task records why.
   */
  private async leaveAvatarRequestToPeople(call: AvatarCall, end: AvatarCallEnd, error?: string): Promise<void> {
    const task = await this.deps.store.getTask(call.failure.taskId);
    let audience: string[] = [];
    if (task && call.subject.kind === 'authorization') audience = await this.summonForAuthorization(task, call);
    else if (task && call.subject.kind === 'permission') audience = await this.summonForPermission(task, call);
    else if (task && call.subject.kind === 'elicitation' && this.deps.broker)
      await new McpElicitations({ store: this.deps.store, broker: this.deps.broker, authorization: this.deps.authorization,
        emit: async (event) => { const seq = await this.deps.store.appendEvent(event); this.deps.bus?.emit({ ...event, seq }); } })
        .leaveToPeople(task.id, call.subject.id);
    const event = { taskId: call.failure.taskId, type: 'avatar.decision-missing', ts: Date.now(),
      payload: { subject: call.subject, avatarId: call.avatarId, forkTaskId: call.forkTaskId, ended: end, attempts: call.attempt,
        ...(error ? { error } : {}), ...(audience.length ? { audience } : {}) } };
    // Its card says the Authorizer didn't decide, keeping the link (avatar-decisions.ts).
    await markAvatarCallEnded(this.deps.store, { taskId: call.failure.taskId, requestId: call.subject.id }).catch(() => false);
    const seq = await this.deps.store.appendEvent(event);
    this.deps.bus?.emit({ ...event, seq });
  }

  /** Remember an Authorizer call on its request, and tell the asking task's open pages. */
  private async noteAvatarCall(call: Parameters<typeof recordAvatarCall>[1]): Promise<void> {
    try {
      await recordAvatarCall(this.deps.store, call);
      const event = { taskId: call.forTaskId, type: 'avatar.decision-called', ts: Date.now(),
        payload: { requestId: call.requestId, avatarId: call.avatarId, ...(call.taskId ? { decisionTaskId: call.taskId } : {}),
          ...(call.error ? { error: call.error } : {}) } };
      const seq = await this.deps.store.appendEvent(event);
      this.deps.bus?.emit({ ...event, seq });
    } catch (error) {
      console.warn('[avatar] could not record a call on its request:', error instanceof Error ? error.message : String(error));
    }
  }

  /** An authorization request the Authorizer left: to the summon, notified. */
  private async summonForAuthorization(task: TaskRecord, call: AvatarCall): Promise<string[]> {
    const service = new AuthorizationRequests(this.deps.store, call.organizationId);
    const request = (await service.requests({ status: 'pending' })).find((candidate) => candidate.id === call.subject.id);
    if (!request) return [];
    const eligible = await this.authorizationGrantorIds(request.projectId, call.organizationId, request.authorization, request.credentialGrants ?? []);
    const { special, summon } = await this.summonable(request.projectId, call.organizationId, eligible);
    const recipients = special.find((candidate) => candidate.selector === summon)?.eligibleUserIds ?? [];
    if (!summon || !recipients.length) return [];
    const routed = await service.addRecipients(request.id, [summon], recipients);
    if (!routed) return [];
    const event = { taskId: task.id, type: 'authorization.approval-requested', ts: Date.now(), payload: {
      requestId: routed.id, ask: (await this.authorizationAskOf(routed, task, { it: true })).question,
      recipients, audience: routed.audience, authorization: routed.authorization, missingCapabilities: routed.missingCapabilities,
      urgency: normalizeUrgency(undefined, DEFAULT_URGENCY['approval-requested']) } };
    const seq = (await this.deps.store.appendEvent(event));
    this.deps.bus?.emit({ ...event, seq });
    return [summon];
  }

  /** A permission request the Authorizer left: to the summon of those who hold it all, notified. */
  private async summonForPermission(task: TaskRecord, call: AvatarCall): Promise<string[]> {
    const service = new PermissionRequests(this.deps.store, call.organizationId);
    const request = (await service.requests({ taskId: task.id, status: 'pending' })).find((candidate) => candidate.id === call.subject.id);
    if (!request) return [];
    const grantors = await this.permissionGrantors(task, call.organizationId, request.capabilities, request.projectIds ?? [], request.baseAuthorization);
    // summonable's order: the lowest level that can grant it, then the owners, then everyone eligible.
    const summon = grantors.special[0];
    if (!summon?.eligibleUserIds.length) return [];
    const routed = await service.addRecipients(request.id, [summon.selector], summon.eligibleUserIds);
    if (!routed) return [];
    const event = { taskId: task.id, type: 'permission.approval-requested', ts: Date.now(), payload: {
      requestId: routed.id, ask: (await this.permissionAskOf(routed, 'its agent')).question, role: routed.role,
      capabilities: routed.capabilities, projectIds: routed.projectIds, audience: routed.audience, recipients: summon.eligibleUserIds,
      avatarRecipients: routed.avatarRecipients, taskRecipients: routed.taskRecipients, reason: routed.reason, requestedBy: routed.requestedBy,
      urgency: DEFAULT_URGENCY['approval-requested'] } };
    const seq = (await this.deps.store.appendEvent(event));
    this.deps.bus?.emit({ ...event, seq });
    return [summon.selector];
  }

  /**
   * The project's Authorizer for an app's question (MCP elicitation) whose
   * account lets it decide (wiki features/mcp-elicitation § Answer policy):
   * the judge that approves requests, callable by the asking task's creator,
   * and — for a project's account — holding its maintainers' authority. A
   * person's account is theirs to delegate: their policy says so. `call`
   * starts a fork of it that reads the card and answers it through
   * POST /api/tasks/:id/elicitations/:id, as the Authorizer.
   */
  elicitationAvatar(token: string, taskId: string, account: Pick<ServiceConnection, 'ownerId' | 'ownerProjectId' | 'label'>):
    { judge(): Promise<string | undefined>; call(record: McpElicitation): Promise<boolean> } {
    let chosen: Avatar | undefined;
    return {
      judge: async () => {
        const task = await this.deps.store.getTask(taskId);
        if (!task) return undefined;
        // A person's account: the Authorizer they chose for their own items in this
        // organization, never the project's or organization's (wiki features/personal-items).
        const organizationId = account.ownerProjectId ? undefined : (await this.deps.store.getProject(task.projectId))?.organizationId;
        const avatar = account.ownerProjectId || !account.ownerId
          ? await this.decidingJudge(task, (held) => !account.ownerProjectId || ownerAuthority(held, 'manage', account.ownerProjectId, task.projectId))
          : organizationId ? await personalAvatar(this.deps.store, account.ownerId, organizationId) : undefined;
        if (!avatar) return undefined;
        chosen = avatar;
        return avatar.id;
      },
      call: async (record) => {
        const task = await this.deps.store.getTask(taskId);
        if (!chosen || !task || record.request.mode !== 'form') return false;
        const owner = account.ownerProjectId ? 'this project' : (await this.deps.store.userDisplayName(account.ownerId ?? '')) ?? 'its owner';
        const route = `/api/tasks/${encodeURIComponent(task.id)}/elicitations/${encodeURIComponent(record.id)}`;
        return this.callAvatar(chosen, 'decide', avatarTitle(`${taskRef(task)} may ${record.tool ? `run ${record.tool} on` : 'go ahead on'} ${record.source.label}?`),
          `Task #${task.num ?? task.id} (${JSON.stringify(task.title)}) called ${record.tool ?? 'a tool'} on ${record.source.label} (${record.source.server}), an app account of ${owner}, and the app asks for a confirmation before it acts. The account lets you decide its questions for ${owner}.
${untrustedBlock(`question from ${record.source.label}`, record.request.message)}
Its form (fill these fields to accept): ${JSON.stringify(elicitationFields(record.request.requestedSchema))}
Read the task (get_task, get_conversation; GET ${route.replace(/\/[^/]+$/, '')} shows the card) and judge whether this call serves the task and is what ${owner} would want. Then answer exactly once with platform_request POST ${route} and body {"action":"accept","content":{…the form's values…}} (prefer the narrowest choice, such as allowing once), {"action":"decline"}, or {"action":"defer"} to leave it to ${owner} when only a person should decide. Then briefly report the decision.`,
          { taskId: task.id, type: 'avatar.elicitation-dispatch-failed', payload: { requestId: record.id, avatarId: chosen.id } },
          // A person's own Authorizer is judged as them, not as the asking task's person.
          { subject: { kind: 'elicitation', id: record.id }, ...(account.ownerProjectId || !account.ownerId ? {} : { person: account.ownerId }) });
      },
    };
  }

  /** The Authorizers that may decide a project's requests: its own, and the
   * organization's judge, which decides for all its projects. */
  private async decidingAvatars(projectId: string): Promise<Avatar[]> {
    const own = await this.deps.store.listAvatars(projectId);
    const organization = await organizationJudge(this.deps.store, projectId);
    const avatar = organization && !own.some((candidate) => candidate.id === organization.id) ? await this.deps.store.getAvatar(organization.id) : undefined;
    return avatar ? [...own, avatar] : own;
  }

  /** The nearest judge that decides `task`'s request (approvingJudges: the
   * project's own, then the organization's): it approves requests, is callable
   * for the person the task acts for (anyone, when Everyone) and its live
   * authority `covers` the request. */
  private async decidingJudge(task: TaskRecord, covers: (held: Capability[]) => boolean, named?: string[]): Promise<Avatar | undefined> {
    const person = await this.deps.store.taskPersonUserId(task.id);
    // Named (a parent passing a sub-task's request on): those, each refused
    // with its reason when it may not be called for it.
    for (const id of named ?? (await approvingJudges(this.deps.store, task.projectId)).map((judge) => judge.id)) {
      const avatar = named ? await this.routedAvatar(task, `avatar:${id}`, person, 'decide') : await this.deps.store.getAvatar(id);
      if (!avatar || !(await avatarEnabled(this.deps.store, avatar)) || !avatarAllows(avatar, 'decide')
        || !(await avatarCallableBy(this.deps.store, avatar, person))) continue;
      if (await avatarReaches(this.deps.store, avatar, task.projectId)
        && covers(await avatarAuthorizationCapabilities(this.deps.store, this.deps.authorization, avatar, task.projectId))) return avatar;
    }
    return undefined;
  }

  /** A vault request goes to the project's Authorizer (src/platform/judge.ts), when
   * it approves requests and may decide it — approving needs read authority over the item: the
   * organization's (`credential:reveal`, an organization's Authorizer), or for an
   * item the project owns, its Project maintainer (a project's Authorizer; see
   * owner-authority.ts). A fork of it decides through
   * POST /api/vault/requests/:id/resolve. People are still told, as for any
   * request; whoever answers first decides. */
  async routeCredentialRequest(token: string, request: CredentialAccessRequest, named?: string[]): Promise<void> {
    // Routed by the task's Authorizer field to people only, or approved at once: no
    // Authorizer is called. To Authorizers it names: those. None could: as before.
    const byField = request.authorizerRoute;
    if (!named && byField && !byField.fallback) {
      const avatars = byField.auto ? [] : byField.asked.filter((selector) => selector.startsWith('avatar:')).map((selector) => selector.slice(7));
      if (!avatars.length) return;
      named = avatars;
    }
    const task = (await this.deps.store.getTask(request.taskId));
    // A credential not in the vault yet, or one reported broken, is for the
    // agent to create or fix itself (the wiki's autonomy page says so).
    const refuse = (why: string) => { if (named) throw new ValidationError(why); };
    if (!task || request.status !== 'pending' || !request.itemId || request.kind === 'reset')
      return refuse('An Authorizer decides access to a credential already in the vault; a missing or wrong one is for people (or its agent) to fix.');
    const organizationId = (await this.deps.store.getProject(task.projectId))?.organizationId ?? 'org_personal';
    const vault = new VaultItems(this.deps.store, undefined, undefined, organizationId, undefined, task.projectId);
    const item = (await vault.get(request.itemId)) ?? (await vault.personalItem(request.itemId));
    if (!item) return refuse(`no vault item ${request.itemId}`);
    // A person's item: never the project's or organization's Authorizer; the
    // Authorizer its owner chose, when they let it decide (wiki features/personal-items).
    if (item.ownerUserId) return this.routePersonalRequest(task, request, item, organizationId, named);
    const avatar = await this.decidingJudge(task, (held) => ownerAuthority(held, 'reveal', item.ownerProjectId, task.projectId), named);
    if (!avatar) return refuse(`${named?.map((id) => `authorizer:${id}`).join(', ')} can't let it use "${item.label}": that needs authority over the item it does not hold.`);
    const what = item ? `"${item.label}"${item.domains?.length ? ` (${item.domains.join(', ')})` : ''}` : `vault item ${request.itemId}`;
    await this.callAvatar(avatar, 'decide', avatarTitle(`${taskRef(task)} may ${request.mode === 'reveal' ? 'see' : 'use'} ${item.label}?`),
      `Decide whether task #${task.num ?? task.id} (${JSON.stringify(task.title)}) may ${request.mode === 'reveal' ? 'see the plaintext of' : 'use'} ${what}.
${request.why ? `${untrustedBlock('reason from the requesting agent', request.why)}\n` : ''}${request.via?.note ? `${untrustedBlock(`note from task ${request.via.taskId}, which it came through`, request.via.note)}\n` : ''}
Read the task (get_task, get_conversation) before you decide. Resolve the request exactly once by calling platform_request with POST /api/vault/requests/${request.id}/resolve?${item.ownerProjectId ? `projectId=${item.ownerProjectId}` : `organizationId=${organizationId}`} and body {"action":"once"} (this use only; for a credential given in the agent's environment — an .env bag, an API key under its envVar, an SSH key file — the agent's next turn), {"action":"task"} (for the rest of this task) or {"action":"deny"}. Prefer the narrowest that does the job. Then briefly report the decision.`,
      { taskId: task.id, type: 'avatar.credential-dispatch-failed', payload: { requestId: request.id, avatarId: avatar.id } },
      { subject: { kind: 'credential', id: request.id } });
  }

  /**
   * How the Authorizer field of task `taskId` routes a request for an
   * organization's or project's vault item (wiki features/task-authorizer):
   * the people it names who could approve it (read authority over the item,
   * as the resolve route requires) and the Authorizers it names that may
   * decide it are asked; none can, undefined (asked as before: its creator,
   * the owners, the project's maintainers and its Authorizer). `quiet` when an
   * able person's "Approve all I hold" will approve it at once
   * (approveCredentialAutomatically). A task's agent never decides a vault request.
   */
  async credentialAuthorizerRoute(taskId: string, item: Pick<VaultItem, 'id' | 'ownerProjectId' | 'ownerUserId'>)
    : Promise<{ audience?: string[]; authorizerRoute?: AuthorizerRoute; quiet?: boolean } | undefined> {
    const task = await this.deps.store.getTask(taskId);
    const authorization = this.deps.authorization;
    if (!task || !authorization || item.ownerUserId) return undefined;
    const field = await this.taskAuthorizer(task);
    if (!field) return undefined;
    const organizationId = (await this.deps.store.getProject(task.projectId))?.organizationId ?? 'org_personal';
    const nominees = await authorizerNominees(this.deps.store, task, field);
    const users = await __asyncCollections.filter([...nominees.users.keys()], async (userId) =>
      ownerAuthority(await authorization.capabilities(`user:${userId}`, task.projectId, organizationId), 'reveal', item.ownerProjectId, task.projectId));
    const avatars: string[] = [];
    for (const id of nominees.avatars) {
      const able = await this.decidingJudge(task, (held) => ownerAuthority(held, 'reveal', item.ownerProjectId, task.projectId), [id]).catch(() => undefined);
      if (able) avatars.push(able.id);
    }
    const routed = await this.routeByAuthorizer(field, nominees, { users, tasks: [], avatars },
      await this.deps.store.taskPersonUserId(task.id), organizationId);
    if (routed.route.fallback) return { authorizerRoute: routed.route };
    return { audience: routed.route.asked, authorizerRoute: routed.route, ...(routed.auto ? { quiet: true } : {}) };
  }

  /** A request for a person's item goes to the Authorizer its owner chose for
   * their personal items here, when the item lets it decide; else it waits
   * for the owner, who is asked either way. Named Authorizers (a parent passing
   * it on) decide only if one of them is that Authorizer. */
  private async routePersonalRequest(task: TaskRecord, request: CredentialAccessRequest, item: VaultItem,
    organizationId: string, named?: string[]): Promise<void> {
    const owner = item.ownerUserId!;
    const ownerName = (await this.deps.store.userDisplayName(owner)) ?? 'its owner';
    const refuse = (why: string) => { if (named) throw new ValidationError(why); };
    const avatar = normalizeSharing(item.sharing).decides === 'avatar' ? await personalAvatar(this.deps.store, owner, organizationId) : undefined;
    if (!avatar || (named && !named.includes(avatar.id)))
      return refuse(`"${item.label}" is ${possessive(ownerName)}: only ${ownerName}${avatar ? ` or their Authorizer ${JSON.stringify(avatar.name)}` : ''} decides it.`);
    const requester = await this.deps.store.taskPersonUserId(task.id);
    const ask = personalAskText({ requester: requester ? (await this.deps.store.userDisplayName(requester)) ?? undefined : undefined,
      taskNum: task.num ?? task.id, owner: ownerName, label: item.label, what: item.type === 'login' ? 'login' : undefined,
      mode: request.mode, ownTask: false });
    await this.callAvatar(avatar, 'decide', avatarTitle(ask),
      `${ask}
You decide for ${ownerName}: "${item.label}"${item.domains?.length ? ` (${item.domains.join(', ')})` : ''} is their personal ${item.type}. Task #${task.num ?? task.id} (${JSON.stringify(task.title)}) asks to ${request.mode === 'reveal' ? 'see its plaintext' : 'use it'}.
${request.why ? `${untrustedBlock('reason from the requesting agent', request.why)}
` : ''}${request.via?.note ? `${untrustedBlock(`note from task ${request.via.taskId}, which it came through`, request.via.note)}
` : ''}
Read the task (get_task, get_conversation) and judge whether ${ownerName} would want this. Resolve the request exactly once by calling platform_request with POST /api/vault/requests/${request.id}/resolve?organizationId=${organizationId} and body {"action":"once"} (this use only; for a credential given in the agent's environment — an .env bag, an API key under its envVar, an SSH key file — the agent's next turn), {"action":"task"} (for the rest of this task), {"action":"always"} (always for this person's tasks) or {"action":"deny"}. Prefer the narrowest that does the job; if only ${ownerName} should decide, do nothing and say so. Then briefly report the decision.`,
      { taskId: task.id, type: 'avatar.credential-dispatch-failed', payload: { requestId: request.id, avatarId: avatar.id } },
      { person: owner, subject: { kind: 'credential', id: request.id } });
  }

  /**
   * A payment on a person's card that asks them (wiki features/personal-items
   * § Cards): it asks its owner alone — their inbox — and, when the card lets
   * their Authorizer decide, the Authorizer they chose for this organization, called
   * for them (judged as the owner, so the asking person need not be able to
   * call it). The organization's and the project's Authorizer are never asked.
   */
  /**
   * A task asks to browse through a person's computer (wiki
   * features/browsing-relay § Who it serves): the task's person's own relay
   * when it asks before their tasks use it, or another member's visible one.
   * The ask goes to its owner alone (and their Authorizer, when they let it decide).
   */
  async requestRelay(taskId: string, args: { owner?: string; why?: string; online?: (userId: string) => boolean }):
    Promise<{ status: 'allowed' | 'pending'; requestId?: string; message: string; online?: boolean }> {
    const store = this.deps.store;
    const task = await store.getTask(taskId);
    if (!task) throw new NotFoundError(`task ${taskId} not found`);
    const project = await store.getProject(task.projectId);
    const organizationId = project?.organizationId ?? 'org_personal';
    const person = await store.taskPersonUserId(taskId);
    if (!person) throw new ValidationError('This task acts for nobody, so no one’s computer carries its browsing.');
    if (!(await organizationAllowsRelays(store, organizationId))) throw new ValidationError('This organization turned off browsing through people’s computers.');
    const owner = args.owner || person;
    const ownerName = (await store.userDisplayName(owner)) ?? undefined;
    if (!(await store.hasOrganizationMembershipAsync(organizationId, owner)))
      throw new NotFoundError(`${ownerName ?? owner} is not in this task’s organization`);
    const { sharing } = await relaySettings(store, owner);
    if (!sharingShows(sharing, owner, person)) throw new NotFoundError(`${ownerName ? possessive(ownerName) : 'That'} relay is not one this task can ask for`);
    const granted = (await relayGrant(store, taskId))?.owner === owner;
    if (granted || sharingAllows(sharing, owner, person, 'use')) {
      const online = args.online?.(owner) ?? true;
      if (online) return { status: 'allowed', online, message: `${ownerName ? possessive(ownerName) : 'The'} computer already serves this task, and is online.` };
      // Allowed but offline: ask its owner to turn it on (wiki features/browsing-relay § Asking for it). It ticks itself when it comes online.
      return this.askRelayOnline(taskId, { task, organizationId, owner, person, ownerName, why: args.why });
    }
    const { request, created } = await openRelayRequest(store, { taskId, projectId: task.projectId, organizationId, owner, requester: person,
      ...(args.why ? { why: args.why } : {}) });
    if (created) {
      const ask = await personalRequestTitle(store, taskId, 'use', owner, 'computer to browse');
      const audience = [`user:${owner}`];
      const event = { taskId, type: 'relay.approval-requested', ts: Date.now(), payload: { requestId: request.id, ownerUserId: owner, audience, ask } };
      const seq = await store.appendEvent(event);
      this.deps.bus?.emit({ ...event, seq });
      const avatar = sharing.decides === 'avatar' ? await personalAvatar(store, owner, organizationId) : undefined;
      if (avatar) {
        const route = `/api/relay/requests/${encodeURIComponent(request.id)}`;
        const quoted = [untrustedBlock('title of the asking task', task.title), untrustedBlock('reason from the requesting agent', args.why)].filter(Boolean).join('\n');
        await this.callAvatar(avatar, 'decide', avatarTitle(ask),
          `${ask}
You decide for ${ownerName ?? 'its owner'}: their computer’s relay lets tasks’ browsers reach sites through their home connection, so the sites see their IP address and the agent’s actions look like theirs. Task #${task.num ?? task.id} asks to use it.
${quoted ? `${quoted}\n` : ''}
Read the task (get_task, get_conversation) and judge whether ${ownerName ?? 'they'} would want this. Decide exactly once with platform_request: POST ${route}/allow with body {} (this task only) or {"always": true} (this person's tasks from now on), or POST ${route}/deny with body {}. Prefer the narrowest that does the job; if only ${ownerName ?? 'they'} should decide, do nothing and say so. Then briefly report the decision.`,
          { taskId, type: 'avatar.relay-dispatch-failed', payload: { requestId: request.id, avatarId: avatar.id } },
          { person: owner, subject: { kind: 'relay', id: request.id } });
      }
    }
    return { status: 'pending', requestId: request.id,
      message: `Asked ${owner === person ? 'the task’s person' : ownerName ?? 'its owner'} to let this task browse through their computer; it starts once they allow it.` };
  }

  /** A "Turn on browsing through your computer" step for the relay's owner: theirs alone to do, it ticks itself when the relay comes online. */
  private async askRelayOnline(taskId: string, args: { task: TaskRecord; organizationId: string; owner: string; person: string; ownerName?: string; why?: string }):
    Promise<{ status: 'pending'; requestId: string; message: string; online: false }> {
    const store = this.deps.store;
    const { request, created } = await openRelayRequest(store, { taskId, projectId: args.task.projectId, organizationId: args.organizationId,
      owner: args.owner, requester: args.person, want: 'online', ...(args.why ? { why: args.why } : {}) });
    if (created) {
      const ask = relayOnlineTitle(args.owner === args.person ? undefined : args.ownerName);
      const event = { taskId, type: 'relay.approval-requested', ts: Date.now(),
        payload: { requestId: request.id, ownerUserId: args.owner, audience: [`user:${args.owner}`], ask, want: 'online' } };
      const seq = await store.appendEvent(event);
      this.deps.bus?.emit({ ...event, seq });
    }
    const whose = args.owner === args.person ? 'the task’s person' : args.ownerName ?? 'its owner';
    return { status: 'pending', requestId: request.id, online: false,
      message: `${args.owner === args.person ? 'Their' : `${args.ownerName ? possessive(args.ownerName) : 'That'}`} computer is offline. Asked ${whose} to turn it on: `
        + 'the step ticks itself and this task resumes by itself the moment it is online. End your turn now (or pause with minutes to give up after a while); do not ask again in a message.' };
  }

  /** The relay's owner turned it on: the ask's event (its inbox item goes, open pages re-read). */
  async relayAskSettled(request: RelayRequest): Promise<void> {
    const event = { taskId: request.taskId, type: 'relay.approval-resolved', ts: Date.now(),
      payload: { requestId: request.id, ownerUserId: request.owner, action: 'online', by: `user:${request.owner}` } };
    const seq = await this.deps.store.appendEvent(event);
    this.deps.bus?.emit({ ...event, seq });
  }

  /**
   * What the browsing relay tells a task's agent (its relay dropped, moved or
   * is back; wiki features/browsing-relay § Telling agents): mid-turn, at once;
   * `wake` (it waits on the relay), now, waking it in Do; otherwise a note on
   * its next turn, never a wake of its own.
   */
  async relayNotice(taskId: string, text: string, opts: { wake: boolean }): Promise<void> {
    const task = await this.deps.store.getTask(taskId);
    const view = task?.lastView;
    if (!task || ['done', 'cancelled', 'failed'].includes(view?.status ?? '')) return;
    const working = view?.stage === 'do' && view.agentTurn?.state === 'running';
    if ((working || (opts.wake && view?.stage === 'do')) && (await this.resumeAfterCredentialDecision(taskId, text)).resumed) return;
    await this.todos.addAskNotice(taskId, text);
  }

  /** The owner's (or their Authorizer's) answer to a relay request: this task, always this person's tasks, no, or Ignore. */
  async decideRelayRequest(caller: ScopedToken, id: string, action: 'task' | 'always' | 'deny' | 'dismiss', reason?: unknown): Promise<RelayRequest> {
    const store = this.deps.store;
    const request = await relayRequest(store, id);
    if (!request) throw new NotFoundError(`no relay request ${id}`);
    const decider = await personalDecider(store, caller, request.owner, request.organizationId);
    const { sharing } = await relaySettings(store, request.owner);
    if (decider !== 'owner' && !(decider === 'avatar' && sharing.decides === 'avatar' && action !== 'dismiss'))
      throw new CapabilityError(await ownerOnlyText(store, request.owner, 'computer', 'browsing through'));
    if (request.status !== 'pending') return request;
    if (request.want === 'online' && action !== 'dismiss')
      throw new ValidationError('This step ticks itself when your computer’s relay comes online: turn it on in the tavya app, or run `tavya relay`.');
    const by = decidingPrincipal(caller);
    const next = await resolveRelayRequest(store, request, action, by);
    // The Authorizer called in for it: what it decided, and its one sentence, on the card (avatar-decisions.ts).
    if (action !== 'dismiss') await recordAvatarDecision(store, caller, { taskId: request.taskId, requestId: id }, action, reason).catch(() => false);
    if (action === 'always' && request.requester)
      await store.kvSet(`relay:settings:${request.owner}`, JSON.stringify({ sharing: sharingAlwaysFor(sharing, request.owner, request.requester, 'use') }));
    const type = action === 'dismiss' ? 'relay.approval-dismissed' : 'relay.approval-resolved';
    const event = { taskId: request.taskId, type, ts: Date.now(), payload: { requestId: id, ownerUserId: request.owner, action, by } };
    const seq = await store.appendEvent(event);
    this.deps.bus?.emit({ ...event, seq });
    if (request.want === 'online') {
      // Put aside: a task waiting on it resumes its agent (never slides to Review); otherwise the agent reads it next turn.
      const who = (await store.userDisplayName(request.owner)) ?? 'The person';
      await this.relayNotice(request.taskId, `${who} put aside "${relayOnlineTitle()}" without turning it on. Carry on without their computer, or ask again later if you still need it.`, { wake: true });
      await this.connectionsChanged(request.taskId).catch(() => undefined);
    }
    return next;
  }

  async routePersonalSpend(request: { id: string; taskId: string; organizationId: string; amount: number; currency: string;
    merchant?: string | null; why?: string | null }, card: { id: string; scopeId?: string; label: string; cap: number; sharing?: unknown }):
    Promise<{ audience: string[]; avatarId?: string }> {
    const store = this.deps.store;
    const owner = card.scopeId!;
    const task = await store.getTask(request.taskId);
    if (!task) return { audience: [] };
    const ask = await personalSpendAsk(store, request, card);
    const audience = [`user:${owner}`];
    const event = { taskId: task.id, type: 'spend.approval-requested', ts: Date.now(),
      payload: { requestId: request.id, cardId: card.id, ownerUserId: owner, audience, amount: request.amount, currency: request.currency, ask } };
    const seq = await store.appendEvent(event);
    this.deps.bus?.emit({ ...event, seq });
    if (normalizeSharing(card.sharing).decides !== 'avatar') return { audience };
    const avatar = await personalAvatar(store, owner, request.organizationId);
    if (!avatar) return { audience };
    const ownerName = (await store.userDisplayName(owner)) ?? 'its owner';
    const route = `/api/payments/requests/${encodeURIComponent(request.id)}`;
    // tavya's words name no text an agent chose: the task's title, the
    // merchant and the reason are quoted, fenced, as material to judge.
    const quoted = [untrustedBlock('title of the asking task', task.title), untrustedBlock('merchant named by the requesting agent', request.merchant ?? undefined),
      untrustedBlock('reason from the requesting agent', request.why ?? undefined)].filter(Boolean).join('\n');
    await this.callAvatar(avatar, 'decide', avatarTitle(ask),
      `${await personalSpendAsk(store, request, card, { merchant: false })}
You decide for ${ownerName}: “${card.label}” is their own payment card. Task #${task.num ?? task.id} asks to pay with it.
${quoted ? `${quoted}\n` : ''}
Read the task (get_task, get_conversation) and judge whether ${ownerName} would want this payment. Decide exactly once with platform_request: POST ${route}/approve with body {} (this payment only) or {"always": true} (this person's tasks may pay with it within their budgets from now on), or POST ${route}/deny with body {}. Prefer the narrowest that does the job; if only ${ownerName} should decide, do nothing and say so. Then briefly report the decision.`,
      { taskId: task.id, type: 'avatar.spend-dispatch-failed', payload: { requestId: request.id, avatarId: avatar.id } },
      { person: owner, subject: { kind: 'spend', id: request.id } });
    return { audience, avatarId: avatar.id };
  }

  /**
   * A spend waiting for approval on an organization's or project's card (wiki
   * features/task-authorizer, features/approval-budgets): of those the task's
   * Authorizer field names, the people who may approve it (`payment:write` where
   * the card is) are asked — their inbox — and the Authorizers who may, whose
   * approval budget covers it, are called to decide. `auto`: the person the task
   * acts for, opted in to "Approve all I hold", whose approval budget someone set
   * and covers it: the caller approves it as them at once (and announces it if
   * that fails). None can, or no field: undefined, and it waits on the task's card
   * for anyone with `payment:write`, as before.
   */
  async routeSpendByAuthorizer(request: { id: string; taskId: string; projectId: string; organizationId: string; amount: number; currency: string;
    merchant?: string | null; why?: string | null; participant?: string | null },
    card: { id: string; scope: string; scopeId?: string; label: string }): Promise<{ audience: string[]; authorizerRoute: AuthorizerRoute; auto?: string } | undefined> {
    const store = this.deps.store;
    const authorization = this.deps.authorization;
    const task = await store.getTask(request.taskId);
    if (!task || !authorization) return undefined;
    const field = await this.taskAuthorizer(task);
    if (!field) return undefined;
    const organizationId = (await store.getProject(task.projectId))?.organizationId ?? 'org_personal';
    const nominees = await authorizerNominees(store, task, field);
    const cardProject = card.scope === 'project' ? card.scopeId : undefined;
    const users = await __asyncCollections.filter([...nominees.users.keys()], async (userId) =>
      allows(await authorization.capabilities(`user:${userId}`, cardProject ?? task.projectId, organizationId), 'payment:write'));
    const budgets = this.budgets();
    const fits = async (principal: string, explicitOnly = false) => {
      const pool = approvalPool(principal)!;
      const state = await budgets.poolState(organizationId, pool);
      if (state.left === null) return !explicitOnly;
      if (state.currency !== request.currency.toLowerCase()) return false;
      const covered = await budgets.requesterCovers(request);
      const inFamily = pool.startsWith('task:') && (await store.paymentBudgetFamily(pool.slice(5))).taskIds.includes(request.taskId);
      return state.left >= (inFamily ? request.amount : request.amount - covered);
    };
    const avatars: Avatar[] = [];
    for (const id of nominees.avatars) {
      const able = await this.decidingJudge(task, (held) => allows(held, 'payment:write'), [id]).catch(() => undefined);
      if (able && await fits(`avatar:${able.id}`)) avatars.push(able);
    }
    const person = await store.taskPersonUserId(task.id);
    const auto = person && users.includes(person) && (await autoApprovesNow(store, person, organizationId))
      && (await fits(`user:${person}`, true)) ? person : undefined;
    const asked = [...users.map((id) => `user:${id}`), ...avatars.map((avatar) => `avatar:${avatar.id}`)];
    const route: AuthorizerRoute = auto ? { field, asked: [`user:${auto}`] } : asked.length ? { field, asked } : { field, asked: [], fallback: true };
    await store.kvSet(`spend-authorizer-route:${request.id}`, JSON.stringify(route));
    if (auto) return { audience: [], authorizerRoute: route, auto };
    if (!asked.length) return undefined;
    return { audience: await this.announceSpend(request, card, route, users.map((id) => `user:${id}`), avatars), authorizerRoute: route };
  }

  /** Ask for a spend: the people's inbox, and each Authorizer called to decide it. */
  async announceSpend(request: { id: string; taskId: string; amount: number; currency: string; merchant?: string | null; why?: string | null },
    card: { id: string; label: string }, route: AuthorizerRoute | undefined, audience: string[], avatars: Avatar[] = [], extra: Record<string, unknown> = {}): Promise<string[]> {
    const store = this.deps.store;
    const task = await store.getTask(request.taskId);
    if (!task) return [];
    const amount = `${(request.amount / 100).toFixed(2)} ${request.currency.toUpperCase()}`;
    const ask = `${taskRef(task)} may pay ${amount}${request.merchant ? ` to ${request.merchant}` : ''} with “${card.label}”?`;
    if (audience.length) {
      const event = { taskId: task.id, type: 'spend.approval-requested', ts: Date.now(),
        payload: { requestId: request.id, cardId: card.id, audience, amount: request.amount, currency: request.currency, ask: extra.ask ?? ask,
          ...(route ? { authorizerRoute: route } : {}), ...extra } };
      const seq = await store.appendEvent(event);
      this.deps.bus?.emit({ ...event, seq });
    }
    const organizationId = (await store.getProject(task.projectId))?.organizationId ?? 'org_personal';
    for (const avatar of avatars) {
      const state = await this.budgets().poolState(organizationId, `task:${avatar.id}`);
      const route = `/api/payments/requests/${encodeURIComponent(request.id)}`;
      const quoted = [untrustedBlock('title of the asking task', task.title), untrustedBlock('merchant named by the requesting agent', request.merchant ?? undefined),
        untrustedBlock('reason from the requesting agent', request.why ?? undefined)].filter(Boolean).join('\n');
      await this.callAvatar(avatar, 'decide', avatarTitle(ask),
        `${ask}
You decide as this task's Authorizer. It is over the task's budget: approving draws the part beyond it from your approval budget${state.left === null ? '' : `, which has ${money(state.left, state.currency)} left`}.
${quoted ? `${quoted}\n` : ''}
Read the task (get_task, get_conversation) and judge whether this payment is worth it for what the task is doing. Decide exactly once with platform_request: POST ${route}/approve with body {}, or POST ${route}/deny with body {}. If only a person should decide, do nothing and say so. Then briefly report the decision.`,
        { taskId: task.id, type: 'avatar.spend-dispatch-failed', payload: { requestId: request.id, avatarId: avatar.id } },
        { subject: { kind: 'spend', id: request.id } });
    }
    return audience;
  }

  /**
   * An approver's approval budget could not cover a spend (wiki
   * features/approval-budgets § Past the pool): the request keeps waiting, and
   * goes on to whoever may top that approver up, as an ask that names the
   * shortfall. Once per request and approver.
   */
  async routeApprovalShortfall(request: { id: string; taskId: string; organizationId: string; amount: number; currency: string; merchant?: string | null; why?: string | null },
    card: { id: string; label: string }, short: ApprovalShortfall): Promise<{ audience: string[]; text: string }> {
    const store = this.deps.store;
    const name = (await decisionMaker(store, short.approver))?.label ?? 'Its approver';
    const text = shortfallText(name, short);
    await store.kvSet(`spend-short:${request.id}`, JSON.stringify({ ...short, text, at: Date.now() }));
    const once = `spend-short-routed:${request.id}:${short.pool}`;
    if (await store.kvGet(once)) return { audience: [], text };
    await store.kvSet(once, String(Date.now()));
    const audience = (await this.approvalToppers(request.organizationId, short.pool)).filter((principal) => principal !== short.pool);
    const task = await store.getTask(request.taskId);
    const amount = `${(request.amount / 100).toFixed(2)} ${request.currency.toUpperCase()}`;
    const ask = `${task ? taskRef(task) : 'A task'} may pay ${amount}${request.merchant ? ` to ${request.merchant}` : ''} with “${card.label}”? ${text}.`;
    await this.announceSpend(request, card, undefined, audience, [], { ask, approvalShort: { ...short, text } });
    await store.appendAudit({ principalId: short.approver, action: 'payment.approval.short', scopeKey: `organization:${request.organizationId}`,
      detail: { requestId: request.id, pool: short.pool, left: short.left, cost: short.cost, shortfall: short.shortfall, audience } });
    return { audience, text };
  }

  /** The people who may top up `pool`: payment authority over its scope (the organization; an agent's project), and a personal Authorizer's own person. */
  async approvalToppers(organizationId: string, pool: string): Promise<string[]> {
    const store = this.deps.store;
    if (pool.startsWith('user:')) return this.engine.holders(organizationId, [{ capabilities: ['payment:write'] }]);
    const task = await store.getTask(pool.slice(5));
    if (!task) return [];
    const holders = await this.engine.holders(organizationId, [{ capabilities: ['payment:write'], projectId: task.projectId }]);
    const avatar = await store.getAvatar(task.id);
    return [...new Set([...holders, ...(avatar?.ownerUserId && !avatar.duties ? [`user:${avatar.ownerUserId}`] : [])])];
  }

  /** Whether `caller` may top up (or remove) `principal`'s approval budget in `organizationId`. */
  private async mayTopUp(caller: ScopedToken, token: string, organizationId: string, principal: string): Promise<{ pool: string }> {
    const store = this.deps.store;
    const pool = approvalPool(principal);
    if (!pool) throw new ValidationError(`${principal} has no approval budget`);
    if (pool.startsWith('user:')) {
      if (!(await store.hasOrganizationMembershipAsync(organizationId, pool.slice(5)))) throw new NotFoundError('not a member of that organization');
      await this.require(token, 'manage_payments', { organizationId });
      return { pool };
    }
    const task = await store.getTask(pool.slice(5));
    const project = task ? await store.getProject(task.projectId) : undefined;
    if (!task || (project?.organizationId ?? 'org_personal') !== organizationId) throw new NotFoundError(`no ${principal} in that organization`);
    if ((await this.checkTool(token, 'manage_payments', { projectId: task.projectId, taskId: task.id })).ok) return { pool };
    const avatar = await store.getAvatar(task.id);
    if (avatar?.ownerUserId && !avatar.duties && caller.kind === 'human' && caller.humanSubject?.userId === avatar.ownerUserId) return { pool };
    throw new CapabilityError('Topping up an approval budget needs payment authority over it (payment:write).');
  }

  private async verifiedCaller(token: string): Promise<ScopedToken> {
    const caller = await this.deps.tokens.verify(token);
    if (!caller) throw new CapabilityError('invalid or expired token');
    return caller;
  }

  /** POST /api/organizations/:id/approval-budgets/:principal/top-up {amount}. */
  async topUpApprovalBudget(token: string, organizationId: string, principal: string, amount: unknown) {
    const caller = await this.verifiedCaller(token);
    await this.mayTopUp(caller, token, organizationId, principal);
    const state = await this.budgets().topUp(organizationId, principal, Number(amount), decidingPrincipal(caller));
    await this.deps.store.appendAudit({ principalId: decidingPrincipal(caller), action: 'payment.approval-budget.top-up',
      scopeKey: `organization:${organizationId}`, detail: { principal, amount: Number(amount), left: state.left } });
    return this.approvalBudgetView(caller, token, organizationId, principal);
  }

  /** DELETE /api/organizations/:id/approval-budgets/:principal: a person unlimited again. */
  async removeApprovalBudget(token: string, organizationId: string, principal: string) {
    const caller = await this.verifiedCaller(token);
    await this.mayTopUp(caller, token, organizationId, principal);
    await this.budgets().removeBudget(organizationId, principal, decidingPrincipal(caller));
    await this.deps.store.appendAudit({ principalId: decidingPrincipal(caller), action: 'payment.approval-budget.removed',
      scopeKey: `organization:${organizationId}`, detail: { principal } });
    return this.approvalBudgetView(caller, token, organizationId, principal);
  }

  /**
   * What the pill shows for each principal (GET /api/organizations/:id/approval-budgets?principals=…):
   * left, original, tone and when it was topped up; `unlimited` shows no pill.
   * Agents of other organizations, and unknown principals, are left out.
   */
  async approvalBudgets(token: string, organizationId: string, principals: string[]) {
    const caller = await this.verifiedCaller(token);
    const out: Record<string, unknown> = {};
    for (const principal of [...new Set(principals)].slice(0, 200)) {
      const view = await this.approvalBudgetView(caller, token, organizationId, principal).catch(() => undefined);
      if (view) out[principal] = view;
    }
    return out;
  }

  private async approvalBudgetView(caller: ScopedToken, token: string, organizationId: string, principal: string) {
    const store = this.deps.store;
    const pool = approvalPool(principal);
    if (!pool) return undefined;
    if (pool.startsWith('task:')) {
      const task = await store.getTask(pool.slice(5));
      if (!task || ((await store.getProject(task.projectId))?.organizationId ?? 'org_personal') !== organizationId) return undefined;
    } else if (!(await store.hasOrganizationMembershipAsync(organizationId, pool.slice(5)))) return undefined;
    const state = await this.budgets().poolState(organizationId, pool);
    const canTopUp = await this.mayTopUp(caller, token, organizationId, principal).then(() => true, () => false);
    const by = state.toppedUpBy ? (await decisionMaker(store, state.toppedUpBy))?.label : undefined;
    if (state.left === null) return { principal, pool, unlimited: true as const, currency: state.currency, ...(state.exempt ? { exempt: true } : {}), canTopUp };
    return { principal, pool, left: state.left, original: state.original, currency: state.currency, tone: approvalPillTone(state.left, state.original),
      ...(state.toppedUpAt ? { toppedUpAt: state.toppedUpAt } : {}), ...(by ? { toppedUpBy: by } : {}),
      // An Owner's budget limits only what is approved for them automatically.
      ...(state.exempt ? { exempt: true, automaticOnly: true } : {}), canTopUp };
  }

  /** GET /api/organizations/:id/approval-budgets/:principal: its pill and its audit trail (the principal itself, or who reads payments). */
  async approvalBudgetTrail(token: string, organizationId: string, principal: string) {
    const caller = await this.verifiedCaller(token);
    const store = this.deps.store;
    const view = await this.approvalBudgetView(caller, token, organizationId, principal);
    if (!view) throw new NotFoundError(`no approval budget for ${principal}`);
    const own = approvalPool(decidingPrincipal(caller)) === view.pool;
    const projectId = view.pool.startsWith('task:') ? (await store.getTask(view.pool.slice(5)))?.projectId : undefined;
    if (!own && !(await this.checkTool(token, 'list_payments', projectId ? { projectId } : { organizationId })).ok)
      throw new CapabilityError('Its history needs payment:read.');
    const entries = [];
    for (const entry of await this.budgets().poolTrail(organizationId, view.pool)) {
      const task = entry.taskId ? await store.getTask(entry.taskId) : undefined;
      entries.push({ ...entry, ...(entry.by ? { byLabel: (await decisionMaker(store, entry.by))?.label ?? entry.by } : {}),
        ...(entry.counterpart ? { counterpartLabel: (await decisionMaker(store, entry.counterpart.startsWith('task:') ? await this.poolPrincipal(entry.counterpart) : entry.counterpart))?.label } : {}),
        ...(task ? { task: { id: task.id, ...(task.num != null ? { num: task.num } : {}), title: task.title, projectId: task.projectId } } : {}) });
    }
    return { ...view, trail: entries };
  }

  /** A `task:` pool as people know it: its Authorizer, else its task. */
  private async poolPrincipal(pool: string): Promise<string> {
    const id = pool.slice(5);
    return (await this.deps.store.getAvatar(id)) ? `avatar:${id}` : pool;
  }

  /** A task's app connection request goes to the project's Authorizer, when it
   * approves requests and the Authorizer may manage the project's accounts (Project
   * maintainer: owner-authority.ts): it may connect it as the project's own
   * account, decline it, or leave it to people (a sign-in only a person can
   * complete). People are still told; whoever answers first decides. */
  async routeConnectionRequest(token: string, connection: ServiceConnection, named?: string[]): Promise<void> {
    const refuse = (why: string) => { if (named) throw new ValidationError(why); };
    if (connection.status !== 'requested' || connection.ownerId || connection.ownerProjectId || !connection.taskId)
      return refuse('An Authorizer decides a new app request only: one being signed in, or a person’s account, is for people.');
    const task = (await this.deps.store.getTask(connection.taskId));
    if (!task) return;
    // A request for people's own accounts: each owner decides, or the Authorizer
    // they chose — never the project's or organization's (wiki features/personal-items).
    if (connection.offers?.length) return this.routePersonalConnection(task, connection, named);
    const avatar = await this.decidingJudge(task, (held) => ownerAuthority(held, 'manage', task.projectId, task.projectId), named);
    if (!avatar) return refuse(`${named?.map((id) => `authorizer:${id}`).join(', ')} can't connect ${connection.label}: that needs a Project maintainer’s authority it does not hold.`);
    const app = connection.mcp ? `the MCP server ${JSON.stringify(connection.label)} (${connection.mcp.url})` : `the app ${JSON.stringify(connection.toolkit)} (Composio)`;
    const q = `?projectId=${task.projectId}`;
    await this.callAvatar(avatar, 'decide', avatarTitle(`${taskRef(task)} may connect ${connection.label}?`),
      `Task #${task.num ?? task.id} (${JSON.stringify(task.title)}) asks to use ${app} through an app connection.
${connection.why ? `${untrustedBlock('reason from the requesting agent', connection.why)}\n` : ''}${connection.via?.note ? `${untrustedBlock(`note from task ${connection.via.taskId}, which it came through`, connection.via.note)}\n` : ''}
Read the task (get_task, get_conversation) before you decide. Then do one of these with platform_request:
- Connect it as this project's own account (only this project's tasks can use it; its maintainers manage it): POST /api/connections/connect${q} with body ${JSON.stringify({ id: connection.id, ownerProjectId: task.projectId })}. If the answer has a "url", the account needs a sign-in: complete it in your browser with an account this project holds (for an MCP sign-in, then POST /api/connections/${connection.id}/callback${q} with the "state" and "code" of the page it returns to); if only a person can sign in, leave the request to people.
- Decline it: POST /api/connections/${connection.id}/disconnect${q} with body {}.
Prefer declining what the task does not need. Then briefly report the decision.`,
      { taskId: task.id, type: 'avatar.connection-dispatch-failed', payload: { connectionId: connection.id, avatarId: avatar.id } },
      { subject: { kind: 'connection', id: connection.id } });
  }

  /** A task's request for people's own app accounts goes to the Authorizer each
   * owner chose for their personal items here, for accounts that let it
   * decide; the owners are asked either way. Named Authorizers (a parent passing
   * it on) decide only if they are such an Authorizer. */
  private async routePersonalConnection(task: TaskRecord, connection: ServiceConnection, named?: string[]): Promise<void> {
    const store = this.deps.store;
    const organizationId = connection.organizationId;
    const accounts = (await Promise.all((connection.offers ?? []).map(async (id) => {
      const raw = await store.kvGet(CONNECTION_PREFIX + id);
      try { return raw ? JSON.parse(raw) as ServiceConnection : undefined; } catch { return undefined; }
    }))).filter((account): account is ServiceConnection => !!account?.ownerId && account.organizationId === organizationId);
    const requester = await store.taskPersonUserId(task.id);
    const requesterName = requester ? (await store.userDisplayName(requester)) ?? undefined : undefined;
    let called = 0;
    for (const account of accounts) {
      const owner = account.ownerId!;
      const avatar = accountSharing(account).decides === 'avatar' ? await personalAvatar(store, owner, organizationId) : undefined;
      if (!avatar || (named && !named.includes(avatar.id))) continue;
      const ownerName = (await store.userDisplayName(owner)) ?? 'its owner';
      const ask = personalAskText({ requester: requesterName, taskNum: task.num ?? task.id, owner: ownerName, label: account.label,
        what: 'account', ownTask: requester === owner });
      const route = `/api/connections/${connection.id}/allow?organizationId=${organizationId}`;
      called++;
      await this.callAvatar(avatar, 'decide', avatarTitle(ask),
        `${ask}
You decide for ${ownerName}: "${account.label}" (${account.mcp ? `the MCP server ${account.mcp.url}` : `the app ${account.toolkit}, through Composio`}) is their own app account. Task #${task.num ?? task.id} (${JSON.stringify(task.title)}) asks to use it.
${connection.why ? `${untrustedBlock('reason from the requesting agent', connection.why)}
` : ''}${connection.via?.note ? `${untrustedBlock(`note from task ${connection.via.taskId}, which it came through`, connection.via.note)}
` : ''}
Read the task (get_task, get_conversation) and judge whether ${ownerName} would want this. Decide exactly once by calling platform_request with POST ${route} and body {"account":"${account.id}","action":"task"} (for this task), {"account":"${account.id}","action":"always"} (for every task of ${requester === owner ? 'theirs' : `${requesterName ?? 'this person'}'s`}) or {"account":"${account.id}","action":"deny"}. Prefer the narrowest that does the job; if only ${ownerName} should decide, do nothing and say so. Then briefly report the decision.`,
        { taskId: task.id, type: 'avatar.connection-dispatch-failed', payload: { connectionId: connection.id, avatarId: avatar.id } },
        { person: owner, subject: { kind: 'connection', id: connection.id } });
    }
    if (!called && named) throw new ValidationError(`${connection.label} asks for people's own accounts: only their owners or the Authorizers they chose decide.`);
  }

  /** Ask selected people, teams, or owner-configured Avatars to add exact
   * capabilities and/or project scope to this task. The deciding principal must independently hold
   * every capability it grants. */
  async requestPermission(
    token: string,
    args: { capabilities?: string[]; projectIds?: string[]; taskId?: string; audience?: string[]; reason: string; urgency?: Urgency },
  ): Promise<{ status: 'granted' | 'needs_approval'; requestId?: string; capabilities: string[]; projectIds?: string[]; audience?: string[];
    /** Everyone who could grant it, nearest first. */
    canGrant?: string[];
    /** Approved at once under a person's "Approve all I hold" (wiki features/task-authorizer). */
    approvedAutomatically?: boolean }> {
    const caller = (await this.require(token, 'request_permission'));
    args = { ...args, audience: canonicalSelectors(args.audience) };
    if (args.taskId) return this.requestHeldAuthorization(token, args.taskId, args);
    if (caller.taskId === '*') throw new Error('this endpoint requires a task-agent token');
    const task = (await this.deps.store.getTask(caller.taskId));
    (await this.require(token, 'request_permission', { projectId: task?.projectId, taskId: caller.taskId }));
    if (!task) throw new Error(`no task ${caller.taskId}`);
    const project = (await this.deps.store.getProject(task.projectId));
    if (!project?.organizationId) throw new Error('task project has no organization');

    const capabilities = [...new Set((args.capabilities ?? []).map(exactCapability))];
    if (args.projectIds !== undefined && (!Array.isArray(args.projectIds)
      || args.projectIds.some((id) => typeof id !== 'string' || !id.trim())))
      throw new ValidationError('projectIds must be an array of nonempty project IDs');
    const requestedProjects = [...new Set((args.projectIds ?? []).map((id) => String(id).trim()).filter(Boolean))];
    if (requestedProjects.length > 32) throw new ValidationError('at most 32 projects may be requested');
    // A request grants what it names: with neither, it would ask a person to approve nothing.
    if (!capabilities.length && !requestedProjects.length)
      throw new ValidationError('Name what to add: capabilities, projectIds, or both.');
    for (const id of requestedProjects) {
      if ((await this.deps.store.getProject(id))?.organizationId !== project.organizationId)
        throw new ValidationError('requested projects must exist in the task organization');
    }
    const projectIds = requestedProjects.filter((id) => caller.projectId ? caller.projectId !== id
      : caller.projectIds?.length ? !caller.projectIds.includes(id) : false);
    const baseAuthorization = projectIds.length ? (await this.taskGrants(task)).authorization : undefined;
    if (projectIds.length && (!baseAuthorization || baseAuthorization.scope !== 'projects'))
      throw new ValidationError('project expansion requires a task with selected-project authorization');
    // A fork of an Authorizer works within the Authorizer's authorization; a task an
    // Authorizer only approved (stored `principal: avatar:<id>`, task #1307) asks
    // like any other.
    if (projectIds.length && caller.principal.startsWith('avatar:') && !(await this.onlyApprovedBy(task, caller)))
      throw new ValidationError('update the Authorizer’s authorization before expanding its project access');
    if (capabilities.length > 32) throw new Error('at most 32 capabilities may be requested');
    const missing = capabilities.filter((capability) => !allows(caller.caps, capability));
    if (!missing.length && !projectIds.length) return { status: 'granted', capabilities };

    let audience = [...new Set((args.audience ?? []).map((selector) => String(selector).trim()).filter(Boolean))];
    // The task's Authorizer field (wiki features/task-authorizer): those it names
    // who can grant it are asked; none can, everyone who can (as before the field).
    const field = await this.taskAuthorizer(task);
    const nominees = field ? await authorizerNominees(this.deps.store, task, field) : undefined;
    const grantors = await this.permissionGrantors(task, project.organizationId,
      projectIds.length ? capabilities : missing, projectIds, baseAuthorization, nominees?.tasks ?? []);
    const person = (await this.deps.store.taskPersonUserId(task.id));
    const routed = field && nominees ? await this.routeByAuthorizer(field, nominees, {
      users: grantors.users.map((user) => user.id), tasks: grantors.nominatedTasks ?? [], avatars: grantors.avatars.map((avatar) => avatar.id),
    }, person, project.organizationId) : undefined;
    if (routed?.auto) audience = [`user:${routed.auto}`];
    else if (routed?.route.asked.length) audience = [...new Set([...audience, ...routed.route.asked])];
    // What a task without a computer held back is its person's to give back:
    // its creator, when they hold it (wiki features/computerless-tasks).
    if (!audience.length && !projectIds.length && (await this.heldBackForCreator(task, project.organizationId, missing))) audience = ['@creator'];
    // No audience: the nearest who can grant it (permissionGrantors), else the creator.
    if (!audience.length) audience = [grantors.default ?? '@creator'];
    // A sub-task's parent at work that cannot grant it either: it comes through
    // the parent, whose agent may decline it (sub-task-asks.ts).
    const parentVia = await viaParent(this.deps.store, task);
    const via = parentVia && !grantors.tasks.some((grantor) => grantor.taskId === parentVia.taskId) ? parentVia : undefined;
    if (audience.length > 32) throw new Error('at most 32 audience selectors may be used');
    const recipients = new Set<string>();
    const avatarRecipients = new Set<string>();
    const taskRecipients = new Set<string>();
    const initiatingUserId = person;
    for (const selector of audience) {
      if (selector.startsWith('task:')) {
        if (!grantors.tasks.some((grantor) => grantor.selector === selector) && !(grantors.nominatedTasks ?? []).includes(selector.slice(5)))
          throw new CapabilityError(`${selector} cannot grant this: only a task this one acts for, or its Authorizer, which holds it, can`);
        taskRecipients.add(selector.slice(5));
        continue;
      }
      if (selector.startsWith('avatar:')) {
        avatarRecipients.add((await this.routedAvatar(task, selector, initiatingUserId, 'decide')).id);
        continue;
      }
      const resolved = (await this.deps.store.humanAudience(task.id, [selector]));
      if (!resolved.length) throw new Error(`Human route ${selector} does not resolve to a human in this organization`);
      resolved.forEach((userId) => recipients.add(userId));
    }
    const service = new PermissionRequests(this.deps.store, project.organizationId);
    const role = (await this.callerRole(caller));
    const prior = new Set((await service.requests({ taskId: task.id, status: 'pending' })).map((request) => request.id));
    const request = (await service.request({
      taskId: task.id,
      projectId: task.projectId,
      role,
      capabilities: projectIds.length ? capabilities : missing,
      ...(projectIds.length ? { projectIds, baseAuthorization } : {}),
      audience,
      recipients: [...recipients],
      avatarRecipients: [...avatarRecipients],
      taskRecipients: [...taskRecipients, ...(via ? [via.taskId] : [])],
      ...(via ? { via } : {}),
      ...(routed ? { authorizerRoute: routed.route } : {}),
      reason: args.reason,
      requestedBy: `task-agent:${task.id}:${caller.profileId}`,
    }));
    if (!prior.has(request.id)) {
      // A person's "Approve all I hold" (wiki features/task-authorizer) approves it at
      // once, as them, and tells nobody; if it cannot (they lost it meanwhile), it
      // waits for them like any request.
      const autoUser = routed?.auto && this.autoApprovesPermission(request.capabilities) ? routed.auto : undefined;
      const announce = async () => {
        const event = {
          taskId: task.id,
          type: 'permission.approval-requested',
          ts: Date.now(),
          payload: {
            requestId: request.id,
            // What it grants, for the inbox and notifications, whose row already names the task.
            ask: (await this.permissionAskOf(request, 'its agent')).question,
            role: request.role,
            capabilities: request.capabilities,
            projectIds: request.projectIds,
            audience: request.audience,
            recipients: request.recipients,
            avatarRecipients: request.avatarRecipients,
            taskRecipients: request.taskRecipients,
            ...(request.via ? { via: request.via } : {}),
            reason: request.reason,
            requestedBy: request.requestedBy,
            // An approval blocks the agent on a person, so it is high by default —
            // the agent may raise it further for something genuinely time-critical.
            urgency: normalizeUrgency(args.urgency, DEFAULT_URGENCY['approval-requested']),
          },
        };
        const seq = (await this.deps.store.appendEvent(event));
        this.deps.bus?.emit({ ...event, seq });
      };
      if (!autoUser) await announce();
      // A scoped token is immutable. End the requesting turn and park the exact
      // workflow stage so an approval can wake this role in a fresh turn whose
      // normally minted token includes the durable extension.
      const view = await this.transitionSourceView(task);
      if (!['done', 'cancelled', 'failed'].includes(view.status)) {
        await this.stopTaskActivity(task, view, `Waiting for permission approval ${request.id}`);
        await this.startTransitionReplacement(task, view, view.stage, true, {
          audience: request.audience,
          detail: `${(await this.permissionAskOf(request, taskAgent(task))).question} — ${request.reason}`,
        });
      }
      const approved = autoUser ? await this.autoApprovePermission(request, task, autoUser, project.organizationId) : false;
      if (approved) return { status: 'granted', requestId: request.id, capabilities: request.capabilities,
        ...(request.projectIds?.length ? { projectIds: request.projectIds } : {}), audience: request.audience,
        approvedAutomatically: true };
      if (autoUser) await announce();
      for (const grantorId of taskRecipients) await this.askTaskToGrant(grantorId, task, request, project.organizationId);
      if (request.via) await this.tellParentOf(task.id, { permission: request, organizationId: project.organizationId });
      await this.askAvatarsToDecide(token, task, request, project.organizationId, [...avatarRecipients]);
    }
    return {
      status: 'needs_approval',
      requestId: request.id,
      capabilities: request.capabilities,
      ...(request.projectIds?.length ? { projectIds: request.projectIds } : {}),
      audience: request.audience,
      canGrant: grantorSelectors(grantors),
    };
  }

  /**
   * The task's Authorizer field as it applies now (wiki features/task-authorizer),
   * or undefined for a task without one (started before it existed): it routes
   * as it always did. A task not started yet reads Task defaults now.
   */
  async taskAuthorizer(task: TaskRecord): Promise<string[] | undefined> {
    return taskAuthorizerField(this.deps.store, task, async () => {
      const project = await this.deps.store.getProject(task.projectId);
      const start = project ? this.resolveStart(task.workflow, (await this.workflowPinFor(task.projectId, task.workflow)), project.organizationId) : undefined;
      if (!project || !start?.manifest.params.some((field) => field.name === AUTHORIZER_FIELD)) return [...AUTHORIZER_DEFAULT];
      return (await this.resolveTaskParams(start.manifest, project, {}))[AUTHORIZER_FIELD];
    });
  }

  /**
   * How the Authorizer field routes one request: of those it names (`nominees`),
   * the ones who can grant it (`able`, each kind as the request's own rule
   * found them) are asked; none can, it goes to everyone who can (`fallback`).
   * `auto`: the person whose "Approve all I hold" approves it at once — an able
   * person the task acts for, who opted in where the organization allows it.
   * Never a person the task does not act for: nobody else's opt-in can be
   * borrowed by naming them.
   */
  private async routeByAuthorizer(field: string[], nominees: Nominees, able: { users: string[]; tasks: string[]; avatars: string[] },
    person: string | undefined, organizationId: string): Promise<{ route: AuthorizerRoute; auto?: string }> {
    const users = [...nominees.users.keys()];
    const ableUsers = users.filter((id) => able.users.includes(id));
    const ableTasks = nominees.tasks.filter((id) => able.tasks.includes(id));
    const ableAvatars = nominees.avatars.filter((id) => able.avatars.includes(id));
    const asked = [...ableUsers.map((id) => `user:${id}`), ...ableTasks.map((id) => `task:${id}`), ...ableAvatars.map((id) => `avatar:${id}`)];
    if (person && ableUsers.includes(person) && (await autoApprovesNow(this.deps.store, person, organizationId)))
      return { route: { field, asked: [`user:${person}`] }, auto: person };
    if (asked.length) return { route: { field, asked } };
    const unable = [...users.map((id) => `user:${id}`), ...nominees.tasks.map((id) => `task:${id}`), ...nominees.avatars.map((id) => `avatar:${id}`)];
    return { route: { field, asked: [], fallback: true, ...(unable.length ? { unable } : {}) } };
  }

  /** What "Approve all I hold" may approve in a permission request: everything
   *  but spending authority (cards, payments), which stays a person's click. */
  private autoApprovesPermission(capabilities: Capability[]): boolean {
    return capabilities.every((capability) => !capability.startsWith('use-card:') && !capability.startsWith('payment:'));
  }

  /** A short-lived token of a person, holding what they hold in the task's project now: how
   *  their "Approve all I hold" decides, through the same checks as their click. */
  async autoApproverToken(userId: string, task: TaskRecord, organizationId: string): Promise<string | undefined> {
    if (!this.deps.authorization) return undefined;
    const caps = await this.deps.authorization.capabilities(`user:${userId}`, task.projectId, organizationId);
    return (await this.deps.tokens.mintPrincipal(`user:${userId}`, caps, task.projectId, 60_000, organizationId)).token;
  }

  /**
   * Approve a permission request at once as `userId` under their "Approve all
   * I hold": re-checked now (their opt-in, the organization's switch, the task
   * acting for them), then decided exactly as their click would be — so it
   * never grants beyond what they hold. Recorded as theirs, marked automatic
   * on the request, audited, and listed for them with a Revoke. False when it
   * did not (the request then waits for them as any request does).
   */
  private async autoApprovePermission(request: PermissionRequest, task: TaskRecord, userId: string, organizationId: string): Promise<boolean> {
    if (!(await this.autoApprovalStillApplies(task, userId, organizationId))) return false;
    const token = await this.autoApproverToken(userId, task, organizationId);
    if (!token) return false;
    try {
      await this.applyPermissionDecision(token, { organizationId, requestId: request.id, action: 'approve' });
    } catch {
      return false;
    } finally { await this.deps.tokens.revoke(token).catch(() => undefined); }
    const at = Date.now();
    await new PermissionRequests(this.deps.store, organizationId).markAuto(request.id, { userId, at });
    await this.noteAutoApproval({ kind: 'permission', requestId: request.id, taskId: task.id, projectId: task.projectId, organizationId,
      userId, at, what: (await this.permissionAskOf(request, 'its agent')).grant });
    return true;
  }

  /** Whether `userId`'s "Approve all I hold" still applies to `task` now: they opted in, the
   *  organization allows it, and the task acts for them. Read at every request. */
  async autoApprovalStillApplies(task: TaskRecord, userId: string, organizationId: string): Promise<boolean> {
    return autoApprovalApplies(this.deps.store, task, userId, organizationId);
  }

  /** Keep an automatic approval: the person's list, and the audit log. No notification. */
  async noteAutoApproval(record: AutoApproval): Promise<void> {
    await noteAutoApproval(this.deps.store, record);
  }

  /** Whether `caller`, a turn acting as an Authorizer, is the main agent of a task
   * that Authorizer approved (its stored authorization names it) without forking it. */
  private async onlyApprovedBy(task: TaskRecord, caller: ScopedToken): Promise<boolean> {
    const stored = (task.params?._authorization as { principal?: string } | undefined)?.principal;
    if (stored !== caller.principal || (await this.callerRole(caller)) !== MAIN_AGENT) return false;
    return !(await forkedAvatar(this.deps.store, task.projectId, task.params?.['agent:do'], (await this.deps.store.taskPersonUserId(task.id))));
  }

  /**
   * Take back a request made with `request_permission` that is no longer
   * needed: a task's own permission request (only that task's agents may), or
   * an authorization request for a task held for it (whoever may route it: its
   * creator). It leaves every inbox and can no longer be approved; a request
   * already decided is returned as it is, and nothing granted is revoked.
   */
  async withdrawPermissionRequest(token: string, input: { requestId: string; reason?: string; organizationId?: string })
    : Promise<PermissionRequest | AuthorizationRequest> {
    const caller = (await this.require(token, 'withdraw_permission_request'));
    const callerTask = caller.taskId !== '*' ? (await this.deps.store.getTask(caller.taskId)) : undefined;
    const organizationId = input.organizationId
      || (callerTask && (await this.deps.store.getProject(callerTask.projectId))?.organizationId);
    if (!organizationId) throw new ValidationError('organizationId is required');
    const reason = String(input.reason ?? '').trim() || 'No longer needed';
    if ([...reason].length > 4_000) throw new ValidationError('reason must be at most 4000 characters');
    const emit = async (event: { taskId: string; type: string; ts: number; payload: Record<string, unknown> }) => {
      const seq = (await this.deps.store.appendEvent(event));
      this.deps.bus?.emit({ ...event, seq });
    };

    const permissions = new PermissionRequests(this.deps.store, organizationId);
    const permission = (await permissions.requests()).find((candidate) => candidate.id === input.requestId);
    if (permission) {
      (await this.require(token, 'withdraw_permission_request', { projectId: permission.projectId, taskId: permission.taskId, organizationId }));
      if (caller.taskId !== permission.taskId) throw new CapabilityError('only the task that asked can withdraw its permission request');
      if (permission.status !== 'pending') return permission;
      const withdrawn = (await permissions.withdraw(permission.id, decidingPrincipal(caller), reason));
      if (withdrawn.status !== 'withdrawn') return withdrawn;
      await emit({ taskId: withdrawn.taskId, type: 'permission.approval-resolved', ts: Date.now(),
        payload: { requestId: withdrawn.id, action: 'withdraw', resolvedBy: withdrawn.withdrawn?.by, reason } });
      await this.tellGrantorsDecided(withdrawn);
      // Another of the task's agents took back what this one asked for, and
      // this one may be waiting for the answer: it hears that none is coming.
      const role = (await this.callerRole(caller));
      if (role !== withdrawn.role)
        await this.resumeAfterCredentialDecision(withdrawn.taskId, `[${BRAND} permission decision]\n\n`
          + `Your request for ${[...withdrawn.capabilities, ...(withdrawn.projectIds ?? []).map((id) => `project ${id}`)].join(', ')} `
          + `was withdrawn by this task's ${role} agent, so nobody will decide it.\n`
          + `${untrustedBlock('its reason', reason)}\nContinue without it, or ask again if you still need it.`, withdrawn.role);
      return withdrawn;
    }

    const authorizations = new AuthorizationRequests(this.deps.store, organizationId);
    const authorization = (await authorizations.requests()).find((candidate) => candidate.id === input.requestId);
    if (!authorization) throw new NotFoundError(`no permission request ${input.requestId}`);
    (await this.require(token, 'withdraw_permission_request', { projectId: authorization.projectId, organizationId }));
    const target = (await this.deps.store.getTask(authorization.target.taskId));
    if (!target || !(await this.routesAuthorizationOf(caller, target)))
      throw new CapabilityError('only the task creator can withdraw its authorization request');
    if (authorization.status !== 'pending') return authorization;
    const withdrawn = (await authorizations.withdraw(authorization.id, decidingPrincipal(caller), reason));
    if (!withdrawn) {
      const now = (await authorizations.requests()).find((candidate) => candidate.id === authorization.id)!;
      if (now.status !== 'pending') return now;
      throw new ValidationError('a decision on this request is already in progress');
    }
    // A draft waiting for it to start is a draft again, as after a denial.
    (await this.releaseApprovalWait(withdrawn));
    await emit({ taskId: target.id, type: 'authorization.approval-resolved', ts: Date.now(),
      payload: { requestId: withdrawn.id, action: 'withdraw', resolvedBy: withdrawn.withdrawn?.by, reason } });
    return withdrawn;
  }

  /** The agent role a token acts as, as a permission request records it. */
  private async callerRole(caller: ScopedToken): Promise<string> {
    return caller.role
      ?? (await this.deps.store.getProfile(caller.profileId))?.role
      ?? caller.profileId.replace(/-default$/, '');
  }

  /** Whoever created a task routes its authorization request (and may take it
   * back): an agent for a task it created, a person — or an agent acting for
   * that person — for the person's own. */
  private async routesAuthorizationOf(caller: ScopedToken, task: TaskRecord): Promise<boolean> {
    if (caller.taskId !== '*' && task.createdBy?.kind === 'task-agent' && task.createdBy.taskId === caller.taskId) return true;
    // A project's CEO is the project's, not its creator's: anyone who may start
    // tasks there may ask for it to be started (wiki features/coordinator § CEOs).
    if (task.params?.coordinator && task.params?.draft && (await this.deps.store.kvGet(CEO_KEY(task.projectId))) === task.id) return true;
    const userId = caller.humanSubject?.userId;
    return !!userId && (await this.deps.store.taskCreatorUserId(task.id)) === userId;
  }

  /** What a permission request grants, in words (src/domain/permission-ask.ts):
   * its projects by name, at the level of the task's authority, and its
   * capabilities. `ids` adds each project's id, for an agent that must act on it. */
  private async permissionAskOf(request: Pick<PermissionRequest, 'capabilities' | 'projectIds' | 'baseAuthorization' | 'projectId'>,
    agent: string, options: { ids?: boolean } = {}): Promise<PermissionAsk> {
    const projects = await Promise.all((request.projectIds ?? []).map(async (id) => {
      const name = (await this.deps.store.getProject(id))?.name;
      return name ? (options.ids ? `${name} (${id})` : name) : id;
    }));
    const levelId = projects.length ? request.baseAuthorization?.level : undefined;
    const level = levelId && levelId !== DELEGATED_PROFILE
      ? (await this.deps.authorization?.profile(levelId, request.projectId).catch(() => undefined))?.name ?? levelId
      : undefined;
    return permissionAsk({ agent, capabilities: request.capabilities, projects, ...(level ? { level } : {}) });
  }

  /** What an authorization request grants, in words (src/domain/permission-ask.ts),
   * and who asked: the agent that did, not whoever it acts for. `it`: for an
   * event, whose notification already names the task. Task numbers are per
   * project, so an asking task elsewhere is named with its project, and only to
   * a reader (`token`) who may read it. */
  private async authorizationAskOf(request: Pick<AuthorizationRequest, 'authorization' | 'credentialGrants' | 'missingCapabilities'
    | 'target' | 'requestedBy' | 'askedBy' | 'projectId' | 'organizationId'>, task: TaskRecord | undefined,
  options: { token?: string; it?: boolean } = {}): Promise<NonNullable<AuthorizationRequest['ask']>> {
    const { level: levelId, scope } = request.authorization;
    const projects = scope !== 'projects' ? []
      : await Promise.all((request.authorization.projectIds ?? []).map(async (id) => (await this.deps.store.getProject(id))?.name ?? id));
    const level = levelId && levelId !== DELEGATED_PROFILE ? { id: levelId, name:
      (await this.deps.authorization?.profile(levelId, request.projectId).catch(() => undefined))?.name ?? levelId } : undefined;
    let by: string | undefined, asker: { taskId: string; label: string } | undefined;
    if (request.target.queueAfterApproval) {
      // Requests from before askedBy name only the authority: a task an agent
      // created was asked for by that agent (routesAuthorizationOf).
      const askingTaskId = principalTaskId(request.askedBy ?? request.requestedBy)
        ?? (!request.askedBy && task?.createdBy?.kind === 'task-agent' ? task.createdBy.taskId : undefined);
      const source = askingTaskId ? await this.deps.store.taskMetadataAsync(askingTaskId) : undefined;
      if (!askingTaskId) by = (await decisionMaker(this.deps.store, request.askedBy ?? request.requestedBy))?.label;
      else if (source?.num != null && source.projectId === request.projectId) asker = { taskId: source.id, label: `#${source.num}` };
      else if (source?.num != null && options.token
        && await this.requireAsPerson(options.token, 'get_task', { projectId: source.projectId, taskId: source.id }).then(() => true, () => false))
        asker = { taskId: source.id, label: `${(await this.deps.store.getProject(source.projectId))?.name ?? ''} #${source.num}`.trim() };
      if (askingTaskId) by = asker ? `${asker.label}'s agent` : 'another task\'s agent';
    }
    const participant = request.target.participant;
    const named = task?.num != null ? `#${task.num}` : 'this task';
    const credentials = [...(request.credentialGrants ?? []), ...request.missingCapabilities]
      .filter((capability) => capability.startsWith('use-credential:'));
    const ask = authorizationAsk({
      ...(request.target.queueAfterApproval ? { start: by ? { by } : {} } : {}),
      task: options.it ? 'it' : named,
      agent: `${options.it ? 'its' : `${named}'s`} ${participant ? participantLabel(participant, taskAgentKeys(task)) : 'agent'}`,
      ...(level ? { level } : {}), scope, projects, credentials, missingCapabilities: request.missingCapabilities,
      ...(scope === 'organization' ? { organization: (await this.deps.store.getOrganization(request.organizationId))?.name } : {}),
    });
    return { ...ask, ...(asker ? { asker } : {}) };
  }

  /** Call each Authorizer to decide a permission request. */
  private async askAvatarsToDecide(token: string, task: TaskRecord, request: PermissionRequest, organizationId: string, avatarIds: string[]) {
    for (const avatarId of avatarIds) {
      const avatar = (await this.deps.store.getAvatar(avatarId))!;
      const ask = await this.permissionAskOf(request, taskAgent(task), { ids: true });
      await this.callAvatar(avatar, 'decide', avatarTitle(ask.question),
        `Decide whether to approve or deny permission request ${request.id} for task #${task.num ?? task.id}: ${ask.question}

${ask.detail}${request.projectIds?.length ? '\nIn those projects the task acts with its existing authority.' : ''}
${untrustedBlock('reason from the requesting agent', request.reason)}
${request.via?.note ? `${untrustedBlock(`note from task ${request.via.taskId}, which it came through`, request.via.note)}\n` : ''}
Resolve the request exactly once by calling platform_request with POST /api/permission-requests/${request.id}/resolve?organizationId=${organizationId} and body {"action":"approve"} or {"action":"deny"}. Then briefly report the decision.`,
        { taskId: task.id, type: 'avatar.authorization-dispatch-failed', payload: { requestId: request.id, avatarId } },
        { subject: { kind: 'permission', id: request.id } });
    }
  }

  /** A sub-task's requests through its parent `parentId` that still wait (sub-task-asks.ts). */
  private async subTaskAsks(task: TaskRecord, parentId: string) {
    const organizationId = (await this.deps.store.getProject(task.projectId))?.organizationId;
    if (!organizationId) return undefined;
    const permissions = (await new PermissionRequests(this.deps.store, organizationId).requests({ taskId: task.id, status: 'pending' }))
      .filter((request) => request.via?.taskId === parentId);
    const credentials = (await new VaultItems(this.deps.store, this.deps.broker, undefined, organizationId).requests({ taskId: task.id, status: 'pending' }))
      .filter((request) => request.via?.taskId === parentId);
    const connections = await connectionRequestsVia(this.deps.store, task.id, parentId);
    return { organizationId, permissions, credentials, connections, count: permissions.length + credentials.length + connections.length };
  }

  /** Address a sub-task's requests through its parent to the people (and, for
   * permissions, Authorizers) the parent named, with its note. */
  private async passOnSubTaskAsks(token: string, task: TaskRecord, asks: NonNullable<Awaited<ReturnType<KarmaxApi['subTaskAsks']>>>,
    audience: string[], via: Via) {
    const people = audience.filter((selector) => !selector.startsWith('avatar:'));
    const recipients = people.length ? await this.deps.store.humanAudience(task.id, people) : [];
    const avatarIds = audience.filter((selector) => selector.startsWith('avatar:')).map((selector) => selector.slice(7));
    if (!recipients.length && !avatarIds.length && (asks.credentials.length || asks.connections.length))
      throw new ValidationError('Name the people or an Authorizer to pass its requests on to.');
    // An Authorizer named decides its credential and app requests too; one it
    // cannot decide is refused, saying why (the parent then names people).
    if (avatarIds.length) {
      for (const pending of asks.credentials) await this.routeCredentialRequest(token, { ...pending, via }, avatarIds);
      for (const pending of asks.connections) await this.routeConnectionRequest(token, { ...pending, via }, avatarIds);
    }
    const service = new PermissionRequests(this.deps.store, asks.organizationId);
    for (const pending of asks.permissions) {
      const request = await service.passOn(pending.id, { audience, recipients, avatarRecipients: avatarIds, via });
      const event = { taskId: task.id, type: 'permission.approval-requested', ts: via.at, payload: {
        requestId: request.id, ask: (await this.permissionAskOf(request, 'its agent')).question, role: request.role, capabilities: request.capabilities, projectIds: request.projectIds,
        audience: request.audience, recipients: request.recipients, avatarRecipients: request.avatarRecipients,
        taskRecipients: request.taskRecipients, reason: request.reason, requestedBy: request.requestedBy, via,
        urgency: DEFAULT_URGENCY['approval-requested'] } };
      const seq = (await this.deps.store.appendEvent(event));
      this.deps.bus?.emit({ ...event, seq });
      await this.askAvatarsToDecide(token, task, request, asks.organizationId, avatarIds);
    }
    const vault = new VaultItems(this.deps.store, this.deps.broker, undefined, asks.organizationId);
    if (people.length) {
      for (const pending of asks.credentials) await vault.passOn(pending.id, people, via);
      for (const pending of asks.connections) await passOnConnectionRequest(this.deps.store, pending.id, people, via);
    }
  }

  /** Tell a sub-task's parent's agent of a request that came through it
   * (sub-task-asks.ts): what is asked, and how to add context or decline it. */
  async tellParentOf(childId: string, ask: { credential: CredentialAccessRequest; label: string } | { connection: ServiceConnection }
    | { permission: PermissionRequest; organizationId: string }) {
    const child = await this.deps.store.getTask(childId);
    const request = 'credential' in ask ? ask.credential : 'connection' in ask ? ask.connection : ask.permission;
    if (!child || !request.via) return;
    const text = 'credential' in ask
      ? throughYouText(child, { why: ask.credential.why,
        what: ask.credential.kind === 'reset' ? `to fix the credential "${ask.label}", which it reports wrong`
          : `for the credential "${ask.label}"${ask.credential.mode === 'reveal' ? ' (to see it)' : ''}`,
        decline: `platform_request(POST, "/api/vault/requests/${ask.credential.id}/resolve", {"action": "deny"})` })
      : 'connection' in ask
        ? throughYouText(child, { what: `to connect ${ask.connection.label}`, why: ask.connection.why,
          decline: `platform_request(POST, "/api/connections/${ask.connection.id}/disconnect")` })
        : throughYouText(child, { why: ask.permission.reason,
          what: `for permission to ${(await this.permissionAskOf(ask.permission, 'its agent', { ids: true })).grant}`,
          decline: `platform_request(POST, "/api/permission-requests/${ask.permission.id}/resolve?organizationId=${ask.organizationId}", {"action": "deny"})` });
    await this.tellTask(request.via.taskId, child, text, { type: 'subtask.parent-unreachable',
      payload: { requestId: request.id, parentTaskId: request.via.taskId } });
  }

  /** The parent a new credential or connection request of `taskId` comes through, if any (sub-task-asks.ts). */
  async viaParent(taskId: string): Promise<Via | undefined> {
    return viaParent(this.deps.store, await this.deps.store.getTask(taskId));
  }

  /** Tell a task's agent that a task acting for it asks for what it holds,
   *  and how to decide. Its reply is the decision, not a message. */
  private async askTaskToGrant(grantorId: string, task: TaskRecord, request: PermissionRequest, organizationId: string) {
    const asked = (await this.permissionAskOf(request, taskAgent(task), { ids: true })).grant;
    const resolve = `/api/permission-requests/${request.id}/resolve?organizationId=${organizationId}`;
    const text = `Task #${task.num ?? task.id} "${task.title}" (${task.id}) asks you for permission to ${asked}, which you hold. `
      + `Grant it if its work needs it: platform_request(POST, "${resolve}", {"action": "approve"}), `
      + `or {"action": "deny"}.\n${untrustedBlock('its reason', request.reason)}`;
    await this.tellTask(grantorId, task, text, { type: 'permission.grantor-unreachable', payload: { requestId: request.id, grantorTaskId: grantorId } });
  }

  /** A request that is no longer pending, as a 409 that says how it ended and
   * who ended it ("…was already denied by Task #1064's agent"). */
  private async alreadyDecided(kind: 'permission' | 'authorization',
    request: { id: string; status: string; resolution?: { by: string }; withdrawn?: { by?: string } }): Promise<ConflictError> {
    return new ConflictError(`${kind} request ${request.id} was already ${await decidedText(this.deps.store, request)}; nothing to do`);
  }

  /**
   * Once a permission request is decided (or taken back), every other task
   * asked to grant or decline it hears so, in its conversation: the ask it was
   * sent is stale. The note calls nobody (`to: []`), so a task's agent is not
   * woken for it; it reads it with the ask on its next turn, and a decision it
   * still attempts is answered "already denied by …" (alreadyDecided). Tasks
   * without a shared conversation (before software-dev 1.27) cannot take a
   * note that calls nobody, and are left to that answer.
   */
  private async tellGrantorsDecided(request: PermissionRequest): Promise<void> {
    const decider = principalTaskId(request.resolution?.by ?? request.withdrawn?.by);
    const asked = (await this.permissionAskOf(request, 'its agent', { ids: true })).grant;
    const requester = await this.deps.store.getTask(request.taskId);
    const text = `Task #${requester?.num ?? request.taskId}'s request ${request.id} for permission to ${asked} was already `
      + `${await decidedText(this.deps.store, request)}. Nothing to do: do not approve or deny it.`;
    for (const taskId of request.taskRecipients ?? []) {
      if (taskId === decider) continue;
      const target = await this.deps.store.getTask(taskId);
      if (!target || !this.sharedConversation(target) || ['done', 'cancelled', 'failed'].includes(target.lastView?.status ?? '')) continue;
      const message: Message = { id: `n${randomUUID()}`, role: 'user', to: [], text, ts: Date.now() };
      try {
        await (await this.workflowHandle(taskId)).signal(SIG.followUp, message);
        (await this.publishConversationMessage(taskId, MAIN_AGENT, message));
      } catch { /* the task is gone: nobody is left to tell */ }
    }
  }

  /** Say `text` to a task's main agent as `from` (a task acting for it), calling
   *  it. A failure is recorded on `from` as `failure`. */
  private async tellTask(taskId: string, from: TaskRecord, text: string, failure: { type: string; payload: Record<string, unknown> }) {
    const target = await this.deps.store.getTask(taskId);
    if (!target) return;
    try {
      if (this.sharedConversation(target)) {
        const message: Message = { id: `u${randomUUID()}`, role: 'user', author: `task:${from.id}`,
          authorLabel: `Task #${from.num ?? from.id}`, text, ts: Date.now() };
        await (await this.workflowHandle(target.id)).signal(SIG.followUp, message);
        await this.publishConversationMessage(target.id, MAIN_AGENT, message);
      } else await this.deliverWorkflowMessage(target.id, text);
    } catch (error) {
      const failed = { taskId: from.id, type: failure.type, ts: Date.now(),
        payload: { ...failure.payload, error: error instanceof Error ? error.message : String(error) } };
      const seq = (await this.deps.store.appendEvent(failed));
      this.deps.bus?.emit({ ...failed, seq });
    }
  }

  /** Who can grant a task agent what it asks for (`GET /api/agent/escalation-targets?capabilities=`). */
  /** Whether every capability asked for is one the task held back for having
   * no computer, and its creator — a person — holds them all. */
  private async heldBackForCreator(task: TaskRecord, organizationId: string, capabilities: Capability[]): Promise<boolean> {
    const held = (task.params?._authorization as { heldBack?: Capability[] } | undefined)?.heldBack ?? [];
    if (!held.length || !capabilities.length || !capabilities.every((capability) => allows(held, capability))) return false;
    const creator = await this.deps.store.taskCreatorUserId(task.id);
    if (!creator || !this.deps.authorization) return false;
    const caps = await this.deps.authorization.capabilities(`user:${creator}`, task.projectId, organizationId);
    return capabilities.every((capability) => allows(caps, capability));
  }

  async permissionGrantorsFor(token: string, input: { capabilities?: string[]; projectIds?: string[] }): Promise<PermissionGrantors & { missing: Capability[] }> {
    const caller = (await this.require(token, 'request_permission'));
    if (caller.taskId === '*') throw new Error('this endpoint requires a task-agent token');
    const task = (await this.deps.store.getTask(caller.taskId));
    if (!task) throw new NotFoundError(`no task ${caller.taskId}`);
    const organizationId = (await this.deps.store.getProject(task.projectId))?.organizationId;
    if (!organizationId) throw new Error('task project has no organization');
    const capabilities = [...new Set((input.capabilities ?? []).map(exactCapability))];
    const projectIds = [...new Set(input.projectIds ?? [])].filter((id) => caller.projectId ? caller.projectId !== id
      : caller.projectIds?.length ? !caller.projectIds.includes(id) : false);
    const missing = projectIds.length ? capabilities : capabilities.filter((capability) => !allows(caller.caps, capability));
    const baseAuthorization = projectIds.length ? (await this.taskGrants(task)).authorization : undefined;
    // Shown in the documented form (`authorizer:<id>`); read back in any.
    return { ...documentedGrantors(await this.permissionGrantors(task, organizationId, missing, projectIds, baseAuthorization)), missing };
  }

  /**
   * Who can grant a task what it asks for, nearest first (SPEC §8.2). First
   * the tasks it acts for — its parent, or the task that created it, and theirs
   * in turn — that are still working and hold it all throughout the scope
   * asked for; then the people (as summon groups, teams and individuals) and
   * Avatars who hold it. `default` is whom a request naming no audience asks:
   * the nearest such task, else the lowest level of people that can.
   */
  private async permissionGrantors(task: TaskRecord, organizationId: string, capabilities: Capability[],
    projectIds: string[], baseAuthorization?: AuthorizationSelection, nominated: string[] = []): Promise<PermissionGrantors> {
    const taskCaps = delegatedFromParent(task) ? (await taskAuthorityNow(this.deps.store, this.deps.authorization, task)).capabilities
      : (task.params?._authorization as { capabilities?: string[] } | undefined)?.capabilities ?? [];
    const required = projectIds.length ? [...taskCaps, ...capabilities] : capabilities;
    const scope = [...new Set([...(baseAuthorization?.projectIds ?? (await this.taskGrants(task)).authorization?.projectIds ?? [task.projectId]), ...projectIds])];
    const authorization = this.deps.authorization;
    const tasks: PermissionGrantors['tasks'] = [];
    const seen = new Set([task.id]);
    // A working task of the organization that holds it all throughout the scope: its agent can grant it.
    const taskHolds = async (candidate: TaskRecord) => {
      if (['done', 'cancelled', 'failed'].includes(candidate.lastView?.status ?? '')) return false;
      if ((await this.deps.store.getProject(candidate.projectId))?.organizationId !== organizationId) return false;
      const held = await taskAuthorityNow(this.deps.store, authorization, candidate);
      const reaches = held.scope === 'organization' || held.scope === 'global' ? true
        : scope.every((id) => (held.scope === 'projects' ? held.projectIds ?? [] : [candidate.projectId]).includes(id));
      return reaches && required.every((capability) => allows(held.capabilities, capability));
    };
    for (let next = delegatorOf(task); next && !seen.has(next); ) {
      seen.add(next);
      const candidate = await this.deps.store.getTask(next);
      if (!candidate) break;
      next = delegatorOf(candidate);
      if (await taskHolds(candidate))
        tasks.push({ taskId: candidate.id, ...(candidate.num ? { num: candidate.num } : {}), title: candidate.title, selector: `task:${candidate.id}` });
    }
    // The task's Authorizer field may name a task outside its chain (wiki features/task-authorizer).
    const nominatedTasks: string[] = [];
    for (const id of nominated) {
      if (id === task.id) continue;
      if (tasks.some((grantor) => grantor.taskId === id)) { nominatedTasks.push(id); continue; }
      const candidate = await this.deps.store.getTask(id);
      if (candidate && (await taskHolds(candidate))) nominatedTasks.push(id);
    }
    if (!authorization) return { tasks, users: [], teams: [], special: [], avatars: [], nominatedTasks, ...(tasks[0] ? { default: tasks[0].selector } : {}) };
    const holdsAll = async (held: (projectId: string) => Promise<Capability[]>) => {
      for (const projectId of scope) {
        const caps = await held(projectId);
        if (!required.every((capability) => allows(caps, capability))) return false;
      }
      return true;
    };
    const members = (await this.deps.store.listOrganizationMemberships(organizationId)).map((member) => member.userId);
    const eligible = await __asyncCollections.filter(members, (userId) =>
      holdsAll((projectId) => authorization.capabilities(`user:${userId}`, projectId, organizationId)));
    const eligibleSet = new Set(eligible);
    const users = await __asyncCollections.map(eligible, async (id) => {
      const name = (await this.deps.store.userDisplayName(id));
      return { id, selector: `user:${id}`, ...(name ? { name } : {}) };
    });
    const teams = (await __asyncCollections.map((await this.deps.store.listTeams(organizationId, task.projectId)), async (team) => ({
      id: team.id, name: team.name, slug: team.slug, selector: `@team:${team.slug}`,
      eligibleUserIds: (await this.deps.store.listTeamMemberships(team.id)).map((member) => member.userId).filter((id) => eligibleSet.has(id)) })))
      .filter((team) => team.eligibleUserIds.length);
    const person = (await this.deps.store.taskPersonUserId(task.id));
    const avatars = (await __asyncCollections.filter((await this.decidingAvatars(task.projectId)), async (avatar) =>
      (await avatarEnabled(this.deps.store, avatar)) && avatarAllows(avatar, 'decide')
        && (await avatarCallableBy(this.deps.store, avatar, person))
        // Its own scope reaches them all: it holds nothing where it does not (task #1307).
        && (await __asyncCollections.every(scope, (projectId) => avatarReaches(this.deps.store, avatar, projectId)))
        && (await holdsAll((projectId) => avatarAuthorizationCapabilities(this.deps.store, authorization, avatar, projectId)))))
      .map((avatar) => ({ id: avatar.id, name: avatar.name, selector: `avatar:${avatar.id}` }));
    const { special, summon } = await this.summonable(task.projectId, organizationId, eligible);
    // Nobody is summoned where the project's Authorizer approves requests: it decides what it can.
    const nearest = tasks[0]?.selector
      ?? (await judgeRoute(this.deps.store, task.projectId, avatars.map((avatar) => avatar.id))) ?? summon;
    return { tasks, users, teams, special, avatars, nominatedTasks, ...(nearest ? { default: nearest } : {}) };
  }

  async authorizationEscalationTargets(
    token: string,
    input: { projectId: string; authorization: AuthorizationSelection; credentialGrants?: Capability[] },
  ): Promise<{
    projectId: string;
    authorization: AuthorizationSelection;
    requestedCapabilities: Capability[];
    missingCapabilities: Capability[];
    /** The missing vault credentials, named for people. */
    credentials: Array<{ capability: Capability; label: string }>;
    users: Array<{ id: string; selector: string }>;
    teams: Array<{ id: string; name: string; slug: string; selector: string; eligibleUserIds: string[] }>;
    special: Array<{ selector: string; eligibleUserIds: string[] }>;
    avatars: Array<{ id: string; name: string; selector: string }>;
    /** Whom "Alert" asks: the lowest level audience that can grant it all. */
    summon?: string;
  }> {
    const caller = (await this.require(token, 'create_task', { projectId: input.projectId }));
    const project = (await this.deps.store.getProject(input.projectId));
    if (!project?.organizationId) throw new NotFoundError('project organization not found');
    const authorization = this.deps.authorization;
    if (!authorization) throw new Error('authorization service is unavailable');
    const credentialGrants = [...new Set((input.credentialGrants ?? []).map(String))];
    const invalid = credentialGrants.find((grant) => !grant.startsWith('use-credential:'));
    if (invalid) throw new ValidationError(`credentialGrants entries must be use-credential:… capabilities (got ${invalid})`);
    const levelCapabilities = (await authorization.requestedCapabilities(input.projectId, input.authorization));
    const requestedCapabilities = [...levelCapabilities, ...credentialGrants.filter((grant) => !levelCapabilities.includes(grant))];
    const missingCredentials = credentialGrants.filter((grant) => !canGrantCredential(caller.caps, grant));
    const missingCapabilities = [...(caller.kind === 'human'
      ? (await authorization.missingCapabilities(caller.principal, input.projectId, input.authorization))
      : levelCapabilities.filter((capability) => !allows(caller.caps, capability))), ...missingCredentials];
    const canGrantAll = (caps: Capability[]) => credentialGrants.every((grant) => canGrantCredential(caps, grant));
    const eligibleUserIds = await this.authorizationGrantorIds(input.projectId, project.organizationId, input.authorization, credentialGrants);
    const users = eligibleUserIds.map((id) => ({ id, selector: `user:${id}` }));
    const eligible = new Set(eligibleUserIds);
    const teams = (await __asyncCollections.map((await this.deps.store.listTeams(project.organizationId, input.projectId)), async (team) => ({ ...team, eligibleUserIds: (await this.deps.store.listTeamMemberships(team.id))
        .map((member) => member.userId).filter((id) => eligible.has(id)) })))
      .filter((team) => team.eligibleUserIds.length)
      .map((team) => ({ id: team.id, name: team.name, slug: team.slug,
        selector: `@team:${team.slug}`, eligibleUserIds: team.eligibleUserIds }));
    // An agent asks for the person its task acts for; their Avatar access
    // decides which Avatars it may call.
    const initiatingUserId = (await this.humanBehind(caller));
    const avatars = (await __asyncCollections.filter((await __asyncCollections.filter((await this.decidingAvatars(input.projectId)), async (avatar) => (await avatarEnabled(this.deps.store, avatar)) && avatarAllows(avatar, 'decide')
        && (await avatarCallableBy(this.deps.store, avatar, initiatingUserId)))), async (avatar) => {
        // Its own scope reaches all that is asked (task #1307).
        if (!(await avatarReachesSelection(this.deps.store, avatar, input.authorization, input.projectId))) return false;
        const effective = (await avatarAuthorizationCapabilities(this.deps.store, authorization, avatar, input.projectId));
        return allows(effective, 'task:create') && canGrantAll(effective)
          && levelCapabilities.every((capability) => allows(effective, capability));
      }))
      .map((avatar) => ({ id: avatar.id, name: avatar.name, selector: `avatar:${avatar.id}` }));
    const { special, summon } = await this.summonable(project.id, project.organizationId, eligibleUserIds);
    // Names only for a caller who may see the vault's item list.
    const vault = allows(caller.caps, 'credential:read') ? new VaultItems(this.deps.store, undefined, undefined, project.organizationId) : undefined;
    const credentials = await __asyncCollections.map(missingCredentials, async (capability) => {
      const [, kind, ...rest] = capability.split(':');
      const target = rest.join(':');
      const label = kind === 'item' ? (await vault?.get(target))?.label : undefined;
      return { capability, label: label ?? (kind === 'tag' ? `#${target}` : target) };
    });
    return {
      projectId: input.projectId, authorization: input.authorization,
      requestedCapabilities, missingCapabilities, credentials, users, teams, special, avatars,
      ...(summon ? { summon } : {}),
    };
  }

  /** The members who could grant `authorization` (and its vault credentials)
   * to a task of `projectId` themselves: they may make tasks there and hold it all. */
  private async authorizationGrantorIds(projectId: string, organizationId: string, selection: AuthorizationSelection,
    credentialGrants: Capability[]): Promise<string[]> {
    const authorization = this.deps.authorization;
    if (!authorization) return [];
    const memberIds = (await this.deps.store.listOrganizationMemberships(organizationId)).map((member) => member.userId);
    return __asyncCollections.filter(memberIds, async (userId) => {
      const held = (await authorization.capabilities(`user:${userId}`, projectId, organizationId));
      return allows(held, 'task:create') && credentialGrants.every((grant) => canGrantCredential(held, grant))
        && (await authorization.canGrantSelection(`user:${userId}`, projectId, selection));
    });
  }

  /**
   * Group audiences that can grant something, given who individually can.
   * A level audience (`@maintainers` < `@admins` < `@superadmins`) is offered
   * when someone at exactly that level can grant it, and "summon" is the lowest
   * such level, so "Alert @admins" never stands for a lone Super-administrator.
   * Owners, then everyone eligible, are the fallback. Each selector routes only
   * to its eligible members.
   */
  private async summonable(projectId: string, organizationId: string, eligibleUserIds: string[]): Promise<{
    special: Array<{ selector: string; eligibleUserIds: string[] }>; summon?: string;
  }> {
    const eligible = new Set(eligibleUserIds);
    const special: Array<{ selector: string; eligibleUserIds: string[] }> = [];
    const levels = await __asyncCollections.map(LEVEL_AUDIENCES, async ({ selector }) =>
      ({ selector, members: (await this.deps.store.projectAudience(projectId, [selector])).filter((id) => eligible.has(id)) }));
    levels.forEach(({ selector, members }, index) => {
      const above = new Set(levels.slice(index + 1).flatMap((level) => level.members));
      if (members.some((id) => !above.has(id))) special.push({ selector, eligibleUserIds: members });
    });
    const owners = (await this.deps.store.listOrganizationMemberships(organizationId))
      .filter((member) => member.role === 'owner' && eligible.has(member.userId)).map((member) => member.userId);
    const summon = special[0]?.selector ?? (owners.length ? '@owners' : eligibleUserIds.length ? '@all' : undefined);
    if (owners.length) special.push({ selector: '@owners', eligibleUserIds: owners });
    if (eligibleUserIds.length) special.push({ selector: '@all', eligibleUserIds });
    return { special, ...(summon ? { summon } : {}) };
  }

  /**
   * Ask for what a task you created is held for (`createTask` with
   * `holdForAuthorization`): the level and credentials it asked for that you
   * could not grant — the task's own, else those of the first of its other
   * agents. The asking agent keeps working; a held draft starts once approved.
   */
  private async requestHeldAuthorization(token: string, taskId: string, args: { audience?: string[]; reason: string }) {
    const task = (await this.deps.store.getTask(taskId));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    type Held = { profileAttenuated?: boolean; attenuationAccepted?: boolean; missingCredentialGrants?: string[] };
    const isHeld = (entry?: Held) => !!entry && !!(entry.profileAttenuated || entry.missingCredentialGrants?.length) && !entry.attenuationAccepted;
    const own = task.params?._authorization as Held | undefined;
    const other = isHeld(own) ? undefined
      : Object.entries(this.storedAgentAuthorizations(task)).find(([, entry]) => isHeld(entry));
    const authorization = isHeld(own) ? (await this.taskGrants(task)).authorization
      : other ? other[1].requested.authorization ?? selectionOf(other[1], task.projectId) : undefined;
    if (!authorization) throw new ValidationError('this task already has the authorization it asked for');
    const request = (await this.requestAuthorization(token, {
      projectId: task.projectId,
      target: { kind: 'task', taskId, ...(other ? { participant: other[0] } : {}), ...(task.params?.draft ? { queueAfterApproval: true } : {}) },
      authorization,
      credentialGrants: (isHeld(own) ? own : other?.[1])?.missingCredentialGrants,
      audience: args.audience ?? [],
      reason: args.reason,
    }));
    return { status: 'needs_approval' as const, requestId: request.id, capabilities: request.missingCapabilities, audience: request.audience };
  }

  async requestAuthorization(
    token: string,
    input: {
      projectId: string;
      target: { kind: 'task'; taskId: string; participant?: string; queueAfterApproval?: boolean };
      authorization: AuthorizationSelection;
      /** Vault credentials to add on approval. */
      credentialGrants?: Capability[];
      audience: string[];
      reason?: string;
    },
  ): Promise<AuthorizationRequest> {
    input = { ...input, audience: canonicalSelectors(input.audience) };
    // A request for one of the task's agents (not its main agent) names it.
    if (input.target.kind === 'task' && input.target.participant !== undefined) {
      if (!isParticipantKey(input.target.participant)) throw new ValidationError('target.participant must name one of the task\'s agents');
      if (input.target.participant === MAIN_AGENT) delete input.target.participant;
    }
    const caller = (await this.require(token, 'create_task', { projectId: input.projectId }));
    const project = (await this.deps.store.getProject(input.projectId));
    if (!project?.organizationId) throw new NotFoundError('project organization not found');
    if ((input.target as { kind?: string }).kind !== 'task') throw new ValidationError('target.kind must be task');
    const targetTask = (await this.deps.store.getTask(input.target.taskId));
    if (!targetTask || targetTask.projectId !== input.projectId) throw new NotFoundError('task not found in this project');
    if (['done', 'cancelled'].includes(targetTask.lastView?.status ?? ''))
      throw new ValidationError('this task has finished');
    if (!(await this.routesAuthorizationOf(caller, targetTask)))
      throw new CapabilityError('only the task creator can route its authorization request');
    // The project's Authorizer is never run: approval grants it, and it decides from then on.
    if (targetTask.params?.judge && input.target.queueAfterApproval) input.target = { ...input.target, queueAfterApproval: false };
    const credentialGrants = input.credentialGrants?.length ? [...new Set(input.credentialGrants.map(String))] : undefined;
    const targets = (await this.authorizationEscalationTargets(token, {
      projectId: input.projectId, authorization: input.authorization, credentialGrants,
    }));
    if (!targets.missingCapabilities.length)
      throw new ValidationError('you already have the requested authorization');
    const eligibleUsers = new Set(targets.users.map((user) => user.id));
    const eligibleAvatars = new Set(targets.avatars.map((avatar) => avatar.id));
    let audience = [...new Set((input.audience ?? []).map(String).map((value) => value.trim()).filter(Boolean))];
    // No audience: the held task's Authorizer field (wiki features/task-authorizer) —
    // those it names who can grant it all; none can, everyone who can, as before.
    // A task's agent never decides an authorization request: a `task:` it names cannot.
    const field = audience.length ? undefined : await this.taskAuthorizer(targetTask);
    const nominees = field ? await authorizerNominees(this.deps.store, targetTask, field) : undefined;
    const routed = field && nominees ? await this.routeByAuthorizer(field, nominees,
      { users: targets.users.map((user) => user.id), tasks: [], avatars: targets.avatars.map((avatar) => avatar.id) },
      await this.deps.store.taskPersonUserId(targetTask.id), project.organizationId) : undefined;
    if (routed?.auto) audience = [`user:${routed.auto}`];
    else if (routed?.route.asked.length) audience = routed.route.asked;
    // Still none: the project's Authorizer when it approves requests and can grant
    // it all, else summon the lowest level that can, as the console offers first.
    const autonomous = audience.length ? undefined
      : await judgeRoute(this.deps.store, input.projectId, targets.avatars.map((avatar) => avatar.id));
    if (!audience.length && (autonomous ?? targets.summon)) audience.push((autonomous ?? targets.summon)!);
    if (!audience.length || audience.length > 32) throw new ValidationError('choose between 1 and 32 eligible recipients');
    const recipients = new Set<string>();
    const avatarRecipients = new Set<string>();
    for (const selector of audience) {
      if (selector.startsWith('user:')) {
        const id = selector.slice(5);
        if (!eligibleUsers.has(id)) throw new CapabilityError(`${selector} cannot grant the complete requested authorization`);
        recipients.add(id);
      } else if (selector.startsWith('avatar:')) {
        const id = selector.slice(7);
        if (input.target.taskId === id)
          throw new CapabilityError('an Authorizer cannot grant authorization to itself');
        if (!eligibleAvatars.has(id)) throw new CapabilityError(`${selector} cannot grant the complete requested authorization`);
        avatarRecipients.add(id);
      } else if (selector.startsWith('@team:')) {
        const team = targets.teams.find((candidate) => candidate.selector === selector);
        if (!team) throw new CapabilityError(`${selector} has no member who can grant the complete requested authorization`);
        team.eligibleUserIds.forEach((id) => recipients.add(id));
      } else {
        const special = targets.special.find((candidate) => candidate.selector === selector);
        if (!special) throw new CapabilityError(`${selector} has no member who can grant the complete requested authorization`);
        special.eligibleUserIds.forEach((id) => recipients.add(id));
      }
    }
    const service = new AuthorizationRequests(this.deps.store, project.organizationId);
    const participant = input.target.participant;
    const existing = (await service.requests({ status: 'pending', taskId: input.target.taskId }))
      .find((request) => request.target.participant === participant);
    // A repeated click must not fan out duplicate Avatar decision tasks or route
    // a second audience that is not recorded on the durable request.
    if (existing) return existing;
    const credentialNames = targets.credentials.map((credential) => credential.label);
    const request = (await service.request({
      projectId: input.projectId, target: input.target, authorization: input.authorization,
      ...(credentialGrants ? { credentialGrants } : {}),
      capabilities: targets.requestedCapabilities, missingCapabilities: targets.missingCapabilities,
      audience, recipients: [...recipients], avatarRecipients: [...avatarRecipients],
      ...(routed ? { authorizerRoute: routed.route } : {}),
      reason: String(input.reason ?? '').trim() || `Grant ${input.authorization.level} authorization`
        + `${credentialNames.length ? ` with ${credentialNames.join(', ')}` : ''} to this task.`,
      requestedBy: caller.principal,
      askedBy: decidingPrincipal(caller),
    }));
    // Asked to run once approved: it is no longer a draft to anyone looking at
    // it, but a numbered task waiting for approval (task #716).
    if (input.target.queueAfterApproval && (await this.deps.store.getTask(input.target.taskId))?.params?.draft) {
      (await this.deps.store.patchTaskParams(input.target.taskId, { _awaitingApproval: request.id }));
      (await this.deps.store.numberTask(input.target.taskId));
    }
    // A person's "Approve all I hold" approves it at once, as them, and tells nobody.
    if (routed?.auto && (await this.autoApproveAuthorization(request, targetTask, routed.auto, project.organizationId)))
      return (await service.requests()).find((candidate) => candidate.id === request.id) ?? request;
    const event = { taskId: input.target.taskId, type: 'authorization.approval-requested', ts: Date.now(), payload: {
      requestId: request.id,
      // What it grants, for the inbox and notifications, whose row already names the task.
      ask: (await this.authorizationAskOf(request, targetTask, { it: true })).question,
      recipients: request.recipients, audience: request.audience,
      authorization: request.authorization, missingCapabilities: request.missingCapabilities,
      urgency: normalizeUrgency(undefined, DEFAULT_URGENCY['approval-requested']),
    } };
    const seq = (await this.deps.store.appendEvent(event));
    this.deps.bus?.emit({ ...event, seq });
    for (const avatarId of avatarRecipients) {
      const avatar = (await this.deps.store.getAvatar(avatarId))!;
      await this.callAvatar(avatar, 'decide', avatarTitle((await this.authorizationAskOf(request, targetTask)).question),
        `Decide whether to approve or deny authorization request ${request.id}.\n\nTarget: task ${input.target.taskId}\nRequested authorization: ${input.authorization.level} (${input.authorization.scope})${credentialNames.length ? ` with vault credentials ${credentialNames.join(', ')}` : ''}\nMissing capabilities: ${request.missingCapabilities.join(', ')}\n${untrustedBlock('reason from the requester', request.reason)}\n\nResolve the request exactly once by calling platform_request with POST /api/authorization-requests/${request.id}/resolve?organizationId=${project.organizationId} and body {"action":"approve"} or {"action":"deny"}. Then briefly report the decision.`,
        { taskId: input.target.taskId, type: 'avatar.authorization-dispatch-failed', payload: { requestId: request.id, avatarId } },
        { subject: { kind: 'authorization', id: request.id } });
    }
    return request;
  }

  /** Approve a held task's authorization request at once as `userId` under their
   *  "Approve all I hold", as their click would (autoApprovePermission). Its
   *  vault credentials too only when they hold them all; else it waits for them. */
  private async autoApproveAuthorization(request: AuthorizationRequest, task: TaskRecord, userId: string, organizationId: string): Promise<boolean> {
    if (!(await this.autoApprovalStillApplies(task, userId, organizationId))) return false;
    if ((request.credentialGrants ?? []).some((grant) => grant.startsWith('use-card:'))) return false;
    const token = await this.autoApproverToken(userId, task, organizationId);
    if (!token) return false;
    try {
      await this.resolveAuthorizationRequest(token, { organizationId, requestId: request.id, action: 'approve' });
    } catch {
      return false;
    } finally { await this.deps.tokens.revoke(token).catch(() => undefined); }
    const at = Date.now();
    await new AuthorizationRequests(this.deps.store, organizationId).markAuto(request.id, { userId, at });
    await this.noteAutoApproval({ kind: 'authorization', requestId: request.id, taskId: task.id, projectId: task.projectId, organizationId,
      userId, at, what: (await this.authorizationAskOf(request, task, { it: true })).question });
    return true;
  }

  /** An agent that created a task waiting for approval learns of a denial at
   * once, from that task, as from any other task's agent: else it would only
   * find a draft where it expected work. A person sees it among their drafts. */
  private async tellCreatorDenied(request: AuthorizationRequest, deniedBy: string): Promise<void> {
    if (request.target.kind !== 'task' || !request.target.queueAfterApproval) return;
    const task = (await this.deps.store.getTask(request.target.taskId));
    const creator = task?.createdBy?.kind === 'task-agent' ? task.createdBy : undefined;
    const creatorTask = creator && (await this.deps.store.getTask(creator.taskId));
    if (!task || !creator || !creatorTask || ['done', 'cancelled', 'failed'].includes(creatorTask.lastView?.status ?? '')) return;
    const maker = await decisionMaker(this.deps.store, deniedBy, requestRef(request));
    const by = maker ? makerWords(maker) : 'Someone';
    const asked = [`${request.authorization.level} authorization`,
      ...(request.credentialGrants?.length ? [`${request.credentialGrants.length} vault credential${request.credentialGrants.length > 1 ? 's' : ''}`] : [])];
    const message: Message = { id: `u${randomUUID()}`, role: 'user', author: `task:${task.id}`,
      authorLabel: `Task #${task.num ?? task.id}`, ts: Date.now(),
      text: `${by} denied the ${asked.join(' and ')} that task ${task.id} ("${task.title}") waited for, so it did not start. `
        + 'It is a draft again: ask for less, or run it with only what you can grant '
        + `(PATCH /api/tasks/${task.id}/authorization with acceptAttenuation: true, then queue_task), or delete it.` };
    try {
      await (await this.workflowHandle(creatorTask.id)).signal(SIG.followUp, message, creator.role ?? MAIN_AGENT);
      (await this.publishConversationMessage(creatorTask.id, creator.role ?? MAIN_AGENT, message));
    } catch { /* the creating task is gone: nobody is left to tell */ }
  }

  /** End a task's wait for this request (approved or denied). */
  private async releaseApprovalWait(request: AuthorizationRequest): Promise<void> {
    if (request.target.kind !== 'task') return;
    const task = (await this.deps.store.getTask(request.target.taskId));
    if (task?.params?._awaitingApproval === request.id)
      (await this.deps.store.patchTaskParams(task.id, { _awaitingApproval: null }));
  }

  async listAuthorizationRequests(
    token: string,
    input: { organizationId: string; status?: AuthorizationRequest['status']; taskId?: string },
  ): Promise<AuthorizationRequest[]> {
    const task = input.taskId ? ((await this.deps.store.getTask(input.taskId)) ?? undefined) : undefined;
    if (!task) throw new ValidationError('taskId is required');
    const caller = (await this.require(token, 'task:read', { projectId: task.projectId, organizationId: input.organizationId,
      ...(input.taskId ? { taskId: input.taskId } : {}) }));
    return __asyncCollections.map(await new AuthorizationRequests(this.deps.store, input.organizationId).requests(input),
      async (request) => ({ ...(await withDecisionMaker(this.deps.store, request)),
        ...(request.status === 'pending' ? { ask: await this.authorizationAskOf(request, task, { token }) } : {}),
        ...(await this.authorizationDecisionView(token, caller, request)) }));
  }

  /**
   * Who may decide something, in words ("Ada Owner or Grace Admin"): the
   * organization's members who now hold every capability of any one of
   * `alternatives` — in its project, else organization-wide. For a refusal
   * that names who can (task #1093).
   */
  async holdersText(organizationId: string,
    alternatives: Array<{ capabilities: Capability[]; projectId?: string }>): Promise<string | undefined> {
    const authorization = this.deps.authorization;
    if (!authorization) return undefined;
    const members = (await this.deps.store.listOrganizationMemberships(organizationId)).map((member) => member.userId);
    const holders = await __asyncCollections.filter(members, async (userId) => {
      for (const { capabilities, projectId } of alternatives) {
        const held = (await authorization.capabilities(`user:${userId}`, projectId, organizationId));
        if (capabilities.every((capability) => allows(held, capability))) return true;
      }
      return false;
    });
    return decidersText(this.deps.store, holders.map((id) => `user:${id}`));
  }

  /** The people (and routed Authorizers) who could grant an authorization request now. */
  private async authorizationDeciders(request: AuthorizationRequest): Promise<string[]> {
    const authorization = this.deps.authorization;
    if (!authorization) return request.recipients.map((id) => `user:${id}`);
    const members = (await this.deps.store.listOrganizationMemberships(request.organizationId)).map((member) => member.userId);
    const eligible = await __asyncCollections.filter(members, async (userId) => {
      const held = (await authorization.capabilities(`user:${userId}`, request.projectId, request.organizationId));
      return allows(held, 'task:create') && (request.credentialGrants ?? []).every((grant) => canGrantCredential(held, grant))
        && (await authorization.canGrantSelection(`user:${userId}`, request.projectId, request.authorization).catch(() => false));
    });
    return [...eligible.map((id) => `user:${id}`), ...(request.avatarRecipients ?? []).map((id) => `avatar:${id}`)];
  }

  /**
   * Who may decide an authorization request (task #1093): as for a permission
   * request (assertMayDecidePermission), anyone who could grant the whole of
   * it directly — the level at its scope and every vault credential — may
   * approve or deny it; those it was routed to may also deny or ignore it.
   * The task it is for never decides it. Refusals name who can decide.
   */
  private async assertMayDecideAuthorization(token: string, caller: ScopedToken, request: AuthorizationRequest,
    organizationId: string, action: 'approve' | 'deny' | 'dismiss'): Promise<void> {
    const who = async () => {
      const names = await decidersText(this.deps.store, await this.authorizationDeciders(request));
      return names ? ` ${names} can.` : ' Nobody in this organization holds it all yet.';
    };
    if (caller.kind === 'agent' && caller.taskId === request.target.taskId)
      throw new CapabilityError(`A task cannot decide its own authorization request.${await who()}`);
    if (action !== 'approve' && this.routedTo(caller, request)) return;
    let complete = false;
    try {
      const grantorCaps = (await this.authorizationGrantorCaps(token, caller, request.authorization, organizationId));
      const granted = (await this.deps.authorization?.taskGrant(caller.principal, request.projectId, request.authorization, grantorCaps));
      complete = !!granted && !granted.attenuated
        && (request.credentialGrants ?? []).every((grant) => canGrantCredential(caller.caps, grant));
    } catch (error) {
      if (!(error instanceof CapabilityError)) throw error;
    }
    if (!complete) throw new CapabilityError(`You cannot ${action === 'approve' ? 'grant' : 'decide'} this: `
      + `it needs ${request.authorization.level} authorization${request.credentialGrants?.length ? ' and its vault credentials' : ''}, which you do not hold in full.${await who()}`);
  }

  /** An authorization request as its GET route shows it to `caller`. */
  private async authorizationDecisionView(token: string, caller: ScopedToken, request: AuthorizationRequest)
    : Promise<{ mayApprove?: boolean; mayDeny?: boolean; waitingOn?: string }> {
    if (request.status !== 'pending') return {};
    const may = (verb: 'approve' | 'deny') => this.mayDecide(token, caller, { type: 'authorization', request, organizationId: request.organizationId, verb });
    const mayApprove = await may('approve');
    const mayDeny = mayApprove || await may('deny');
    const waitingOn = mayApprove ? undefined : await decidersText(this.deps.store, await this.authorizationDeciders(request));
    return { mayApprove, mayDeny, ...(waitingOn ? { waitingOn } : {}) };
  }

  async resolveAuthorizationRequest(
    token: string,
    input: { organizationId: string; requestId: string; action: 'approve' | 'deny' | 'dismiss';
      /** An Authorizer's one-sentence reason (avatar-decisions.ts); ignored from anyone else. */
      reason?: unknown },
  ): Promise<AuthorizationRequest & { queued?: boolean }> {
    const service = new AuthorizationRequests(this.deps.store, input.organizationId);
    const request = (await service.requests()).find((candidate) => candidate.id === input.requestId);
    if (!request) throw new NotFoundError(`no authorization request ${input.requestId}`);
    const caller = (await this.require(token, 'task:read', { projectId: request.projectId, organizationId: input.organizationId }));
    if (request.status !== 'pending') throw await this.alreadyDecided('authorization', request);
    const decider = decidingPrincipal(caller);
    // Anyone whose authority covers it may decide, whoever it was routed to (task #1093).
    (await this.requireDecide(token, caller, { type: 'authorization', request, organizationId: input.organizationId, verb: input.action }));
    if (input.action === 'dismiss') {
      const dismissed = (await service.dismiss(request.id, decider));
      const event = { taskId: request.target.taskId,
        type: 'authorization.approval-dismissed', ts: Date.now(), payload: { requestId: request.id } };
      const seq = (await this.deps.store.appendEvent(event));
      this.deps.bus?.emit({ ...event, seq });
      return dismissed;
    }
    let queued = false;
    let claimId: string | undefined;
    if (input.action === 'approve') {
      claimId = await service.claim(request.id, input.action, decider);
      const group = (await this.deps.store.attemptGroup(request.target.taskId));
      const attempts = group?.attempts?.length ? group.attempts : [(await this.deps.store.getTask(request.target.taskId))!];
      const participant = request.target.participant;
      for (const attempt of attempts) {
        if (!participant) {
          await this.setTaskAuthorization(token, attempt.id, request.authorization, request.credentialGrants, undefined,
            { acceptAttenuation: false, preserveCredentialGrants: true });
          continue;
        }
        // One agent's own authority: the approver grants exactly the requested
        // level; the rest of that agent's request (vault, payments) is kept.
        const current = (await this.deps.store.getTask(attempt.id))!;
        const requested = this.storedAgentAuthorizations(current)[participant]?.requested ?? {};
        await this.applyAgentAuthority(token, caller, current, participant,
          { ...requested, authorization: request.authorization }, { acceptAttenuation: false });
      }
      if (request.target.queueAfterApproval) {
        (await this.releaseApprovalWait(request));
        for (const attempt of attempts) if ((await this.deps.store.getTask(attempt.id))?.params?.draft)
          await this.queueTask(token, attempt.id);
        queued = true;
      }
    }
    const resolved = (await service.resolve(request.id, input.action, decider, claimId));
    await recordAvatarDecision(this.deps.store, caller, requestRef(request), input.action, input.reason).catch(() => false);
    // Denied: the task goes back to being a draft its creator can change or run
    // with less, and an agent that created it is told so.
    if (input.action === 'deny') {
      (await this.releaseApprovalWait(request));
      (await this.tellCreatorDenied(request, decider));
    }
    const event = { taskId: request.target.taskId, type: 'authorization.approval-resolved', ts: Date.now(), payload: {
      requestId: request.id, action: input.action, resolvedBy: decider, queued,
    } };
    const seq = (await this.deps.store.appendEvent(event));
    this.deps.bus?.emit({ ...event, seq });
    return { ...resolved, ...(queued ? { queued } : {}) };
  }

  async listPermissionRequests(
    token: string,
    input: { organizationId: string; taskId: string; status?: PermissionRequest['status'] },
  ): Promise<PermissionRequest[]> {
    const task = (await this.deps.store.getTask(input.taskId));
    const project = task && (await this.deps.store.getProject(task.projectId));
    const caller = (await this.require(token, 'task:read', {
      taskId: input.taskId,
      projectId: task?.projectId,
      organizationId: input.organizationId,
    }));
    if (!task || project?.organizationId !== input.organizationId) return [];
    const summary = (record: TaskRecord) => ({ id: record.id, ...(record.num != null ? { num: record.num } : {}),
      title: record.title, projectId: record.projectId });
    return __asyncCollections.map(await new PermissionRequests(this.deps.store, input.organizationId)
      .requests({ taskId: input.taskId, status: input.status }), async (request) => {
        const grantors = (await __asyncCollections.map(request.taskRecipients ?? [], (id) => this.deps.store.getTask(id)))
          .filter((record): record is TaskRecord => !!record);
        return { ...(await withDecisionMaker(this.deps.store, request)), task: summary(task),
          ask: await this.permissionAskOf(request, taskAgent(task)),
          ...(await this.permissionDecisionView(token, caller, request, task, input.organizationId)),
          ...(grantors.length ? { grantorTasks: grantors.map(summary) } : {}) };
      });
  }

  /** A task's requests for GitHub access to a repository its creator cannot see. */
  async listRepositoryAccessRequests(token: string, input: { organizationId: string; taskId: string }): Promise<RepositoryAccessRequest[]> {
    const task = (await this.deps.store.getTask(input.taskId));
    const project = task && (await this.deps.store.getProject(task.projectId));
    (await this.require(token, 'task:read', { taskId: input.taskId, projectId: task?.projectId, organizationId: input.organizationId }));
    if (!task || project?.organizationId !== input.organizationId || !this.deps.githubApp) return [];
    const summary = { id: task.id, ...(task.num != null ? { num: task.num } : {}), title: task.title, projectId: task.projectId };
    const caller = (await this.deps.tokens.verify(token))!;
    const reader = await this.authz.principalOf(caller, token);
    return __asyncCollections.map(await this.repositoryAccess().requests(input.organizationId, { taskId: task.id }), async (request) => {
      if (request.status !== 'pending') return { ...request, task: summary };
      // Its buttons, by the rule the to-do list reads too (src/platform/authz/rules/requests.ts).
      const decision = await this.authz.authorize(reader, { kind: 'decide-request', type: 'repository-access', verb: 'approve',
        organizationId: input.organizationId, request } as never);
      return { ...request, task: summary, mayApprove: decision.allow, mayDeny: decision.allow,
        ...(!decision.allow && decision.whoCanGrantText ? { waitingOn: decision.whoCanGrantText } : {}) };
    });
  }

  /** A repository's GitHub admin decides; approval gives access and retries the task. */
  async resolveRepositoryAccessRequest(token: string,
    input: { organizationId: string; requestId: string; action: 'approve' | 'deny' | 'dismiss' }): Promise<RepositoryAccessRequest & { retried?: boolean }> {
    const request = (await this.repositoryAccess().requests(input.organizationId)).find((candidate) => candidate.id === input.requestId);
    if (!request) throw new NotFoundError(`no GitHub access request ${input.requestId}`);
    const caller = (await this.require(token, 'task:read', { taskId: request.taskId, projectId: request.projectId, organizationId: input.organizationId }));
    const userId = caller.humanSubject?.userId;
    if (!userId) throw new CapabilityError('a person who is an admin of the repository on GitHub decides this request');
    try {
      if (input.action === 'dismiss') return await this.repositoryAccess().dismiss({ ...input, userId });
      return await this.repositoryAccess().resolve({ ...input, action: input.action, userId });
    } catch (error) {
      if (!(error instanceof AccessRequestError)) throw error;
      if (error.status === 403) throw new CapabilityError(error.message);
      if (error.status === 404) throw new NotFoundError(error.message);
      throw new ValidationError(error.message);
    }
  }

  private repositoryAccess(): RepositoryAccessRequests {
    if (!this.deps.githubApp) throw new ValidationError('Connect GitHub in organization settings, then try again.');
    return new RepositoryAccessRequests({ store: this.deps.store, githubApp: this.deps.githubApp,
      emit: (event) => this.deps.bus?.emit(event),
      retry: async (taskId) => (await this.workflowHandle(taskId)).signal(SIG.retry) });
  }

  /** The grants a task acts with (task-authority.ts `taskGrants`): a sub-task's are its parent's. */
  private taskGrants(task: TaskRecord): ReturnType<typeof taskGrants> {
    return taskGrants(this.deps.store, this.deps.authorization, task);
  }

  async resolvePermissionRequest(
    token: string,
    input: { organizationId: string; requestId: string; action: 'approve' | 'deny' | 'dismiss';
      /** An Authorizer's one-sentence reason (avatar-decisions.ts); ignored from anyone else. */
      reason?: unknown },
  ): Promise<PermissionRequest & { resume: Awaited<ReturnType<KarmaxApi['resumeAfterCredentialDecision']>> }> {
    return this.applyPermissionDecision(token, input);
  }

  private async applyPermissionDecision(
    token: string,
    input: { organizationId: string; requestId: string; action: 'approve' | 'deny' | 'dismiss'; reason?: unknown },
  ): Promise<PermissionRequest & { resume: Awaited<ReturnType<KarmaxApi['resumeAfterCredentialDecision']>> }> {
    const service = new PermissionRequests(this.deps.store, input.organizationId);
    const request = (await service.requests()).find((candidate) => candidate.id === input.requestId);
    if (!request) throw new NotFoundError(`no permission request ${input.requestId}`);
    const task = (await this.deps.store.getTask(request.taskId));
    const caller = (await this.require(token, 'task:read', {
      taskId: request.taskId,
      projectId: request.projectId,
      organizationId: input.organizationId,
    }));
    // Decided already: say so, and by whom, before anything about the caller
    // (a late grantor was told "belongs to another project", preq_mwzzs9mwfe0322d123).
    if (request.status !== 'pending') throw await this.alreadyDecided('permission', request);
    // Approval widens scope before the request is marked resolved; the durable
    // claim keeps every other decision out meanwhile, on any gateway replica.
    const claim = (await service.claim(request.id));
    if (!claim) throw new ConflictError('permission request decision is already in progress');
    try {
      // Decided while this one waited for the claim.
      const current = (await service.requests({ taskId: request.taskId })).find((candidate) => candidate.id === request.id);
      if (current && current.status !== 'pending') throw await this.alreadyDecided('permission', current);
      // Anyone whose authority covers it may decide, whoever it was routed to (task #1093).
      (await this.requireDecide(token, caller, { type: 'permission', request, task, organizationId: input.organizationId, verb: input.action }));
      return await this.decidePermission(token, input, service, request, task, caller, claim);
    } finally {
      (await service.release(request.id, claim));
    }
  }

  /**
   * What deciding a permission request takes: every capability it asks for
   * (with the task's own, when it widens the task to more projects) in every
   * project the task will then reach. The same as granting it directly.
   */
  private async permissionDecisionScope(task: TaskRecord | undefined, request: PermissionRequest, organizationId: string)
    : Promise<{ projects: string[]; capabilities: Capability[]; expands: boolean }> {
    const grants = task ? (await this.taskGrants(task)).authorization : undefined;
    if (request.projectIds?.length && task) {
      const delegated = delegatedFromParent(task);
      const existingCaps = [
        ...(delegated ? (await taskAuthorityNow(this.deps.store, this.deps.authorization, task)).capabilities
          : (task.params?._authorization as { capabilities?: string[] })?.capabilities ?? []),
        ...(await new PermissionRequests(this.deps.store, organizationId).extensionCaps(task.id)),
        ...(await new VaultItems(this.deps.store, this.deps.broker, undefined, organizationId).extensionCaps(task.id)),
      ];
      const base = grants?.scope === 'projects' ? grants.projectIds ?? [] : request.baseAuthorization?.projectIds ?? [task.projectId];
      return { projects: [...new Set([...base, ...approvedProjectsOf(task), ...request.projectIds])],
        capabilities: [...new Set([...existingCaps, ...request.capabilities])], expands: true };
    }
    return { projects: grants?.projectIds?.length ? grants.projectIds : [request.projectId], capabilities: request.capabilities, expands: false };
  }

  /** What a project access request widens: the task's authorization as it
   * is now, which must still be the one it was asked against. */
  private async currentScopeBase(task: TaskRecord | undefined, request: PermissionRequest): Promise<AuthorizationSelection | undefined> {
    if (!request.projectIds?.length) return undefined;
    if (!task || !this.deps.authorization) throw new ValidationError('task authorization is unavailable');
    const current = (await this.taskGrants(task)).authorization;
    if (!current || current.scope !== 'projects'
      || !delegatedFromParent(task) && JSON.stringify(current) !== JSON.stringify(request.baseAuthorization))
      throw new ValidationError('task authorization changed; submit a new project access request');
    return current;
  }

  /** Whether the caller holds `capability` in `projectId` now: a person by
   * their live grants there (#1081), and in the task's own project within what
   * their token carries; an agent by its own token (never its person's). */
  private async decisionHolds(token: string, caller: ScopedToken, capability: Capability, projectId: string,
    organizationId: string, { taskId, perProject }: { taskId?: string; perProject: boolean }): Promise<{ ok: boolean; reason?: string }> {
    const human = caller.kind === 'human' && caller.principal.startsWith('user:') && this.deps.authorization;
    if (human && !allows((await this.deps.authorization!.capabilities(caller.principal, projectId, organizationId)), capability))
      return { ok: false, reason: 'permission denied' };
    // The browser's token is narrowed to the page's project: across several,
    // a person's grants in each are what count.
    if (human && perProject) return { ok: true };
    // The task's id goes only with its own project: paired with another of its
    // projects it read as "task belongs to another project" (preq_mwzzs9mwfe0322d123).
    return this.authz.check(token, capability, { ...(taskId ? { taskId } : {}), projectId, organizationId });
  }

  /** Whom a permission request may be decided by now, as recorded principals, nearest first. */
  private async permissionDeciders(task: TaskRecord | undefined, request: PermissionRequest, organizationId: string): Promise<string[]> {
    if (!task) return request.recipients.map((id) => `user:${id}`);
    const scope = await this.permissionDecisionScope(task, request, organizationId);
    const grantors = await this.permissionGrantors(task, organizationId, request.capabilities,
      scope.expands ? request.projectIds ?? [] : [], request.baseAuthorization);
    return [...grantors.users.map((user) => user.selector),
      ...grantors.tasks.map((grantor) => `task-agent:${grantor.taskId}:${MAIN_AGENT}`),
      ...grantors.avatars.map((avatar) => avatar.selector)];
  }

  /** Whether the caller is one of those a request was routed to. */
  private routedTo(caller: ScopedToken, request: { recipients: string[]; avatarRecipients?: string[]; taskRecipients?: string[] }): boolean {
    if (caller.kind === 'agent' && caller.principal.startsWith('avatar:'))
      return (request.avatarRecipients ?? []).includes(caller.principal.slice(7));
    if (caller.kind === 'agent') return caller.taskId !== '*' && (request.taskRecipients ?? []).includes(caller.taskId);
    return !!caller.humanSubject?.userId && request.recipients.includes(caller.humanSubject.userId);
  }

  /**
   * Who may decide a permission request (task #1093). Routing decides who is
   * told, not who may decide: anyone whose authority now covers what it asks,
   * at the scope asked — a person, an Authorizer or a task's agent, exactly as if
   * they granted it directly (with #1071's cross-project rule and #1081's live
   * delegations) — may approve or deny it. Those it was routed to may also
   * deny or ignore it: saying no never widens anything, and a sub-task's
   * parent that cannot grant it is asked to decline it. A task's own agents
   * never decide its requests. Refusals name who can decide.
   */
  private async assertMayDecidePermission(token: string, caller: ScopedToken, request: PermissionRequest,
    task: TaskRecord | undefined, organizationId: string, action: 'approve' | 'deny' | 'dismiss'): Promise<void> {
    const who = async () => {
      const names = await decidersText(this.deps.store, await this.permissionDeciders(task, request, organizationId));
      return names ? ` ${names} can.` : ' Nobody in this organization holds it yet.';
    };
    if (caller.kind === 'agent' && caller.taskId === request.taskId)
      throw new CapabilityError(`A task's own agents cannot decide its permission requests.${await who()}`);
    if (action !== 'approve' && this.routedTo(caller, request)) return;
    // Already granted by other means: approving only closes it.
    const satisfied = action === 'approve' && !!task && (await this.permissionRequestSatisfied(task, request));
    if (satisfied && this.routedTo(caller, request)) return;
    // A stale project request says so before anything about the caller.
    if (action === 'approve' && !satisfied) (await this.currentScopeBase(task, request));
    const scope = await this.permissionDecisionScope(task, request, organizationId);
    const perProject = scope.expands || scope.projects.length > 1;
    for (const projectId of scope.projects) for (const capability of scope.capabilities) {
      const held = await this.decisionHolds(token, caller, capability, projectId, organizationId,
        { perProject, ...(!scope.expands && projectId === request.projectId ? { taskId: request.taskId } : {}) });
      if (held.ok) continue;
      const project = (await this.deps.store.getProject(projectId))?.name ?? projectId;
      throw new CapabilityError(`You cannot ${action === 'approve' ? 'grant' : 'decide'} this: it needs ${capability} in ${project}`
        + ` (${held.reason ?? 'permission denied'}).${await who()}`);
    }
    // Approving re-makes the task's permission from the approver's bearer, with
    // the task's own GitHub account (keptGithubAccount): an agent may carry it
    // only as that task's, never its own instead.
    if (action !== 'approve' || satisfied || !task || !request.projectIds?.length) return;
    // Only re-making it from the approver's bearer can move its account; widening its person's keeps it.
    if (!(await this.approverActsForPerson(caller, task))) return;
    const kept = this.keptGithubAccount(task);
    if (!kept.githubAccountId || !(await this.deps.tokens.githubAccountRefusal(caller, { taskId: task.id,
      externalIdentities: { githubAccountId: kept.githubAccountId }, keepsGithubAccountOf: kept.keepsGithubAccountOf }))) return;
    const people = await decidersText(this.deps.store,
      (await this.permissionDeciders(task, request, organizationId)).filter((principal) => principal.startsWith('user:')));
    throw new CapabilityError(`You cannot grant this: approving it as an agent would move ${task.num ? `#${task.num}` : 'the task'}`
      + ` to another GitHub account than its own.${people ? ` ${people} can.` : ' A person who holds this access can.'}`);
  }

  /** A request as its GET route shows it to `caller`: whether they may
   * approve or deny it, and else whom it waits on. */
  private async permissionDecisionView(token: string, caller: ScopedToken, request: PermissionRequest,
    task: TaskRecord | undefined, organizationId: string): Promise<{ mayApprove?: boolean; mayDeny?: boolean; waitingOn?: string }> {
    if (request.status !== 'pending') return {};
    const may = (verb: 'approve' | 'deny') => this.mayDecide(token, caller, { type: 'permission', request, task, organizationId, verb })
      .catch((error) => {
        // Stale: its button answers why, as it would for anyone.
        if (error instanceof ValidationError) return true;
        throw error;
      });
    const mayApprove = await may('approve');
    const mayDeny = mayApprove || await may('deny');
    const waitingOn = mayApprove ? undefined : await decidersText(this.deps.store, await this.permissionDeciders(task, request, organizationId));
    return { mayApprove, mayDeny, ...(waitingOn ? { waitingOn } : {}) };
  }

  private async decidePermission(
    token: string,
    input: { organizationId: string; requestId: string; action: 'approve' | 'deny' | 'dismiss'; reason?: unknown },
    service: PermissionRequests, request: PermissionRequest, task: TaskRecord | undefined, caller: ScopedToken, claim: string,
  ): Promise<PermissionRequest & { resume: Awaited<ReturnType<KarmaxApi['resumeAfterCredentialDecision']>> }> {
    if (input.action === 'dismiss') {
      const dismissed = (await service.dismiss(request.id, decidingPrincipal(caller), claim));
      const event = { taskId: request.taskId, type: 'permission.approval-dismissed',
        ts: Date.now(), payload: { requestId: request.id } };
      const seq = (await this.deps.store.appendEvent(event));
      this.deps.bus?.emit({ ...event, seq });
      return { ...dismissed, resume: { resumed: false, reason: 'Dismissed without notifying the agent' } };
    }
    // Who may decide was settled by assertMayDecidePermission, under this claim.
    if (input.action === 'approve' && !(task && (await this.permissionRequestSatisfied(task, request)))) {
      // A sub-task acts with its parent's authority as it is now, so its base
      // moves with the parent's: what is approved for it is these projects.
      const delegated = !!task && delegatedFromParent(task);
      if (request.projectIds?.length) {
        if (!task || !this.deps.authorization) throw new ValidationError('task authorization is unavailable');
        const current = (await this.currentScopeBase(task, request))!;
        const expanded = { ...current, projectIds: [...new Set([...(current.projectIds ?? []), ...request.projectIds])] };
        (await this.deps.authorization.requestedCapabilities(task.projectId, expanded));
        // Someone not acting for the task's person (an Authorizer, another person)
        // widens the person's grant; it stays their task (task #1307).
        if (!(await this.approverActsForPerson(caller, task)))
          await this.approveProjectsForPerson(task, request, caller, input.organizationId);
        else if (delegated) await this.addSubTaskProjects(token, caller, task, input.organizationId, request.projectIds);
        else await this.setTaskAuthorization(token, request.taskId, expanded, undefined, undefined,
          { acceptAttenuation: false, preserveCredentialGrants: true });
      }
    }
    return this.finishPermissionDecision(service, request, input.action, decidingPrincipal(caller),
      input.action === 'approve' && !!task && (await this.permissionRequestSatisfied(task, request)), claim, { caller, reason: input.reason });
  }

  /**
   * A task authorized by a bearer that acts for no person — an Authorizer's fork
   * approving its authorization request — goes on acting for the person it
   * did (task #1307): their delegation, widened to the scope approved
   * (`TokenAuthority.widenDelegation`). The grant is the approver's
   * (`principal`, bounded by the Authorizer every turn: `authorizingAvatar`);
   * whose task it is — for Sign out everywhere, personal items, its GitHub
   * account, its sub-tasks — does not change. Undefined when the caller acts
   * for someone (they delegate themselves) or the task acted for no one.
   */
  private async keepPersonOf(caller: ScopedToken, delegationId: string | undefined,
    scope: { projectId?: string; projectIds?: string[]; organizationId?: string }) {
    if (caller.humanSubject || !delegationId) return undefined;
    return this.deps.tokens.widenDelegation(delegationId, scope, { principal: decidingPrincipal(caller) }).catch(() => undefined);
  }

  /** Whether `caller` acts for the person `task` acts for (Store.taskPersonUserId): that person, or an agent acting for them. */
  private async approverActsForPerson(caller: ScopedToken, task: TaskRecord): Promise<boolean> {
    const userId = caller.humanSubject?.userId;
    return !!userId && userId === (await this.deps.store.taskPersonUserId(task.id));
  }

  /**
   * Project access approved by someone who does not act for the task's person
   * — an Authorizer (its fork acts for no person), or another person — widens the
   * task's grant to those projects and leaves whose task it is alone (task
   * #1307). Before, the approval re-made the task's authorization from the
   * approver's bearer: an Authorizer's left it acting for nobody's delegation
   * (`principal: avatar:<id>`), so Sign out everywhere no longer stopped it,
   * its sub-tasks lost its person and GitHub account, and its person's live
   * authority no longer bounded it; another person's made it theirs.
   *
   * What it records: the projects (`approvedProjectIds`; a sub-task's also
   * join `addedProjectIds`), which its turns reach with its own level and
   * capabilities — the approver held them all there
   * (`assertMayDecidePermission`), and the approval stands, as an approved
   * capability does; and its person's delegation widened to reach them
   * (`TokenAuthority.widenDelegation`), linked to the one it widens. Its
   * turns hold, in those projects, what was approved rather than what the
   * person holds there (`personBound.beyondProjects`).
   */
  private async approveProjectsForPerson(task: TaskRecord, request: PermissionRequest, caller: ScopedToken,
    organizationId: string): Promise<void> {
    const projectIds = request.projectIds ?? [];
    const stored = task.params._authorization as { delegationId?: string; approvedProjectIds?: string[]; addedProjectIds?: string[] };
    const delegated = delegatedFromParent(task);
    const authorization = { ...stored, approvedProjectIds: [...new Set([...stored.approvedProjectIds ?? [], ...projectIds])],
      ...(delegated ? { addedProjectIds: [...new Set([...stored.addedProjectIds ?? [], ...projectIds])] } : {}) };
    let delegationId = stored.delegationId;
    if (delegationId) {
      const reach = tokenScopeOf((await baseTaskAuthority(this.deps.store, this.deps.authorization,
        { ...task, params: { ...task.params, _authorization: authorization } })), task.projectId, organizationId);
      if (reach.projectIds?.length && !(await this.deps.tokens.delegationCovers(delegationId, reach))) {
        const widened = await this.deps.tokens.widenDelegation(delegationId,
          { projectIds: reach.projectIds, ...(reach.organizationId ? { organizationId: reach.organizationId } : {}) },
          { principal: decidingPrincipal(caller), requestId: request.id }).catch(() => undefined);
        if (!widened) throw new ValidationError(`${task.num ? `#${task.num}` : 'This task'} no longer acts for the person who authorized it,`
          + ' so nothing can be added to its permission. Someone who may work in its project can authorize it again (Parameters → Authorization).');
        delegationId = widened.id;
      }
    }
    (await this.deps.store.patchTaskParams(task.id, { _authorization: { ...authorization, ...(delegationId ? { delegationId } : {}) } }));
  }

  /**
   * Approving more projects for a sub-task adds them to it alone
   * (`addedProjectIds`, task-authority.ts): it goes on acting with its
   * parent's authority, across those projects too. Its human delegation
   * becomes the approver's, reaching them all, as a task's does when its own
   * authorization is widened (`setTaskAuthorization`).
   */
  private async addSubTaskProjects(token: string, caller: ScopedToken, task: TaskRecord, organizationId: string,
    projectIds: string[]): Promise<void> {
    const stored = task.params._authorization as { addedProjectIds?: string[] };
    const authorization = { ...stored, addedProjectIds: [...new Set([...stored.addedProjectIds ?? [], ...projectIds])] };
    const scope = (await baseTaskAuthority(this.deps.store, this.deps.authorization,
      { ...task, params: { ...task.params, _authorization: authorization } }));
    const kept = this.keptGithubAccount(task);
    const account = kept.githubAccountId ? kept : (await this.newTaskGithubAccount(caller));
    const delegation = (await this.delegateTaskHuman(token, caller, { taskId: task.id,
      ...tokenScopeOf(scope, task.projectId, organizationId),
      ...(account.githubAccountId ? { externalIdentities: { githubAccountId: account.githubAccountId } } : {}),
      githubAccountChosenByPerson: account.chosenByPerson, keepsGithubAccountOf: kept.keepsGithubAccountOf }));
    (await this.deps.store.patchTaskParams(task.id, { _authorization: { ...authorization,
      ...(delegation ? { delegationId: delegation.id } : {}) } }));
  }

  /** Only reconcile from the persisted grant, never from the requested level,
   * and only what the task's turns can use: the projects must be within the
   * human delegation it carries too (`delegationReachesProjects`). */
  private async permissionRequestSatisfied(task: TaskRecord, request: PermissionRequest): Promise<boolean> {
    if (!(await this.grantSatisfies(task, request))) return false;
    return !request.projectIds?.length || this.delegationReachesProjects(task, request.projectIds);
  }

  /**
   * Whether a task's next turn can act in `projectIds` for the person it acts
   * for: the human delegation its stored authorization carries (none: it acts
   * for no one's, e.g. an Authorizer approved it), else for a sub-task the
   * parent's it is derived again from (`delegationReaching`), reaches them.
   * Its stored grant alone said so for #1269 (task #1307): a request it filed
   * again for its lost projects would have been closed as already granted,
   * and nothing re-made the delegation.
   */
  private async delegationReachesProjects(task: TaskRecord, projectIds: string[]): Promise<boolean> {
    const organizationId = (await this.deps.store.getProject(task.projectId))?.organizationId ?? 'org_personal';
    const reaches = async (record: TaskRecord | undefined) => {
      const delegationId = (record?.params?._authorization as { delegationId?: string } | undefined)?.delegationId;
      if (!delegationId) return undefined;
      const scope = { projectIds: [...new Set([task.projectId, ...projectIds])], organizationId };
      return this.deps.tokens.delegationCovers(delegationId, scope);
    };
    const own = await reaches(task);
    if (own !== false) return true;
    return delegatedFromParent(task) && task.parentTaskId ? (await reaches(await this.deps.store.getTask(task.parentTaskId))) === true : false;
  }

  private async grantSatisfies(task: TaskRecord, request: PermissionRequest): Promise<boolean> {
    const service = new PermissionRequests(this.deps.store,
      (await this.deps.store.getProject(task.projectId))?.organizationId ?? 'org_personal');
    if (delegatedFromParent(task)) {
      // A sub-task holds what its parent holds now, across the projects added for it.
      const held = (await baseTaskAuthority(this.deps.store, this.deps.authorization, task));
      const caps = [...held.capabilities, ...(await service.extensionCaps(task.id, request.role))];
      if (!request.capabilities.every((cap) => allows(caps, cap))) return false;
      return !request.projectIds?.length || held.scope === 'organization' || held.scope === 'global'
        || request.projectIds.every((id) => (held.scope === 'projects' ? held.projectIds ?? [] : [task.projectId]).includes(id));
    }
    const authorization = task.params?._authorization as { capabilities?: Capability[] } | undefined;
    if (!authorization?.capabilities) return false;
    const caps = [...authorization.capabilities, ...(await service.extensionCaps(task.id, request.role))];
    if (!request.capabilities.every((cap) => allows(caps, cap))) return false;
    if (!request.projectIds?.length) return true;
    const current = (await this.taskGrants(task)).authorization;
    if (!current || !this.deps.authorization || !request.baseAuthorization) return false;
    const projects = [...new Set([...(request.baseAuthorization.projectIds ?? [task.projectId]), ...request.projectIds])];
    const reach = [...current.projectIds ?? [], ...approvedProjectsOf(task)];
    if (current.scope === 'projects' && !projects.every((id) => reach.includes(id))) return false;
    // Scope-only asks promise the original authorization across the added projects.
    try {
      const required = (await this.deps.authorization.requestedCapabilities(task.projectId,
        { ...request.baseAuthorization, scope: 'projects', projectIds: projects }));
      return required.every((cap) => allows(authorization.capabilities!, cap));
    } catch {
      // An obsolete profile or deleted project must not block an unrelated edit.
      return false;
    }
  }

  private async finishPermissionDecision(
    service: PermissionRequests, request: PermissionRequest, action: 'approve' | 'deny',
    principal: string, alreadyAuthorized = false, claim?: string,
    /** Who decided, and an Authorizer's reason (avatar-decisions.ts). */
    decision?: { caller: ScopedToken; reason?: unknown },
  ): Promise<PermissionRequest & { resume: Awaited<ReturnType<KarmaxApi['resumeAfterCredentialDecision']>> }> {
    const resolved = (await service.resolve(request.id, { action, by: principal, alreadyAuthorized, claim }));
    if (decision) await recordAvatarDecision(this.deps.store, decision.caller, requestRef(request), action, decision.reason).catch(() => false);
    const maker = await decisionMaker(this.deps.store, principal, requestRef(request));
    const by = maker && makerWords(maker);
    const decided = `${action === 'approve' ? 'Approved' : 'Denied'}${by ? ` by ${by}` : ''}`;
    const granted = (await this.permissionAskOf(resolved, 'its agent', { ids: true })).grant;
    const message = action === 'approve'
      ? `[${BRAND} permission decision]\n\n${decided}: this task's ${resolved.role} agent may now ${granted}. Retry the blocked operation now; a newly scoped token will carry the grant.`
      : `[${BRAND} permission decision]\n\n${decided}: this task's ${resolved.role} agent may not ${granted}. Do not request these permissions again; continue without them or explain why the task cannot proceed.`;
    const resume = await this.resumeAfterCredentialDecision(request.taskId, message, request.role);
    await this.tellGrantorsDecided(resolved);
    const event = {
      taskId: request.taskId,
      type: 'permission.approval-resolved',
      ts: Date.now(),
      payload: {
        requestId: request.id,
        role: request.role,
        capabilities: request.capabilities,
        projectIds: request.projectIds,
        action,
        resolvedBy: principal,
        resumed: resume.resumed,
      },
    };
    const seq = (await this.deps.store.appendEvent(event));
    this.deps.bus?.emit({ ...event, seq });
    return { ...resolved, resume };
  }

  /**
   * Can the caller merge this task's pull requests, and if not, who can? The
   * merge is made as a consenting person with GitHub merge access: whoever
   * confirms it, else the task's creator. `blocked` means confirming now would
   * stop at Merge until one of `audience` authorizes it, so the console offers
   * to redirect the Review to them instead (POST /api/tasks/:id/escalate).
   * Advisory, like every GitHub permission read before the merge itself.
   */
  async mergeEligibility(token: string, taskId: string): Promise<{
    taskId: string; required: boolean; repositories: string[];
    pullRequests: Array<{ slug: string; number: number; url: string }>;
    canMerge: boolean; blocked: boolean; eligibleUserIds: string[]; audience: string[]; detail?: string;
  }> {
    const task = (await this.deps.store.getTask(taskId));
    const caller = (await this.require(token, 'task:read', { projectId: task?.projectId, taskId }));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    const project = (await this.deps.store.getProject(task.projectId));
    if (!project) throw new NotFoundError(`no project ${task.projectId}`);
    const view = task.lastView;
    const pullRequests = (view?.prs?.length ? view.prs : view?.pr ? [view.pr] : []).filter((pr) => pr.state === 'open' && !pr.merged);
    const effective = (await this.deps.store.effectiveProjectConfig(project));
    const policy = String(this.deps.hosted && landsByPushOnTavya(effective.repos) ? 'push' : task.params?.remote ?? effective.remote ?? 'none');
    const none = { taskId, required: false, repositories: [], pullRequests: [], canMerge: true, blocked: false, eligibleUserIds: [], audience: [] };
    if (!pullRequests.length && policy !== 'pr') return none;
    const wiki = (await this.deps.store.projectWiki(project.id))?.repository;
    const repositories = pullRequests.length ? [...new Set(pullRequests.map((pr) => pr.slug))] : [...new Set([
      ...(await this.deps.store.listProjectRepositories(project.id)).map((linked) => `${linked.repository.owner}/${linked.repository.name}`),
      ...(wiki ? [`${wiki.owner}/${wiki.name}`] : []),
    ])];
    const shown = pullRequests.map(({ slug, number, url }) => ({ slug, number, url }));
    if (!repositories.length) return { ...none, required: true };
    const github = this.deps.githubApp;
    if (!github) return { ...none, required: true, repositories, pullRequests: shown, canMerge: false,
      detail: 'GitHub is not connected for this organization.' };
    // The creator merges with the account pinned when the task was created.
    const creator = (await this.deps.store.taskCreatorUserId(task.id));
    const pinned = typeof task.params?._githubAccountId === 'string' ? task.params._githubAccountId : undefined;
    // Someone who linked no GitHub account but whom tavya lets land work on the
    // target has the App merge for them (`appLanding` in mergeGithubPrs); anyone
    // who linked one is judged by GitHub. Pull requests from forks still need a
    // GitHub user.
    const target = view?.targetBranch || (typeof task.params?.target === 'string' ? task.params.target : '') || 'main';
    const fromFork = (view?.prs ?? []).some((pr) => pr.state === 'open' && !pr.merged && pr.headRepository);
    const landsThroughApp = async (userId: string) => {
      if (fromFork || !this.deps.authorization) return false;
      if ((await github.activeUserAccountId(userId).catch(() => undefined))
        || (typeof github.hasLinkedUserAccount === 'function' && (await github.hasLinkedUserAccount(userId)))) return false;
      return allows((await this.deps.authorization.capabilitiesAsync(`user:${userId}`, project.id, project.organizationId)), `merge-into:${target}`);
    };
    const mayMerge = async (userId: string, accountId?: string) =>
      (await canMergeAll(github, userId, repositories, accountId)) || (await landsThroughApp(userId));
    const creatorCanMerge = Boolean(creator && (await mayMerge(creator, pinned)));
    const callerUserId = caller.humanSubject?.userId;
    const canMerge = callerUserId && callerUserId === creator ? creatorCanMerge
      : Boolean(callerUserId && (await mayMerge(callerUserId)));
    const eligibleUserIds = (await mergeCapableUsers(github, (await this.deps.store.humanAudience(task.id, ['@project'])), repositories));
    return { taskId, required: true, repositories, pullRequests: shown, canMerge,
      blocked: !canMerge && !creatorCanMerge, eligibleUserIds, audience: eligibleUserIds.map((id) => `user:${id}`) };
  }

  /** Discover only the people and teams that can receive an escalation for the
   * calling task. Kept behind the same narrow capability so Merge/Confirm and
   * custom roles do not need broad organization-directory access. */
  async humanEscalationTargets(token: string): Promise<EscalationTargets> {
    const caller = (await this.require(token, 'escalate_to_human'));
    if (caller.taskId === '*') throw new Error('this endpoint requires a task-agent token');
    const task = (await this.deps.store.getTask(caller.taskId));
    (await this.require(token, 'escalate_to_human', { projectId: task?.projectId, taskId: caller.taskId }));
    if (!task) throw new Error(`no task ${caller.taskId}`);
    const targets = await this.escalationTargets(task);
    return { ...targets, avatars: targets.avatars.map((avatar) => ({ ...avatar, selector: documentedSelector(avatar.selector) })) };
  }

  private async escalationTargets(task: TaskRecord): Promise<EscalationTargets> {
    const project = (await this.deps.store.getProject(task.projectId));
    if (!project?.organizationId) throw new Error('task project has no organization');

    const projectUsers = (await this.deps.store.humanAudience(task.id, ['@project']));
    const users = (await __asyncCollections.map(projectUsers, async (id) => {
      const name = (await this.deps.store.userDisplayName(id));
      return { id, selector: `user:${id}`, ...(name ? { name } : {}) };
    }));
    const teams = (await __asyncCollections.filter((await this.deps.store.listTeams(project.organizationId, project.id)), async (team) => (await this.deps.store.listTeamMemberships(team.id))
        .some((member) => projectUsers.includes(member.userId))))
      .map((team) => ({ id: team.id, name: team.name, slug: team.slug, selector: `@team:${team.slug}` }));
    const descriptions: Record<string, string> = {
      '@creator': 'The human who initiated this task (following its parent chain).',
      ...Object.fromEntries(LEVEL_AUDIENCES.map((audience) => [audience.selector, audience.description])),
      '@owners': 'Organization owners.',
      '@project': 'Everyone with access to this project.',
      '@all': 'Every member of this organization.',
    };
    const special = (await __asyncCollections.filter(Object.entries(descriptions), async ([selector]) => (await this.deps.store.humanAudience(task.id, [selector])).length > 0))
      .map(([selector, description]) => ({ selector, description }));
    const person = (await this.deps.store.taskPersonUserId(task.id));
    const avatars = (await __asyncCollections.filter((await this.deps.store.listAvatars(task.projectId)), async (avatar) => (await avatarEnabled(this.deps.store, avatar))
        && (avatarAllows(avatar, 'responder') || avatarAllows(avatar, 'confirm') || avatarAllows(avatar, 'decide'))
        && (await avatarCallableBy(this.deps.store, avatar, person))))
      .map((avatar) => ({ id: avatar.id, name: avatar.name, selector: `avatar:${avatar.id}` }));
    return { taskId: task.id, users, teams, special, avatars };
  }

  /** Resolve the human-facing project-local number (#100) without guessing ids. */
  async findTask(token: string, projectId: string, num: number): Promise<TaskRecord | undefined> {
    (await this.require(token, 'find_task', { projectId }));
    const pointer = await this.deps.store.taskPointerByNumAsync(projectId, num);
    return pointer ? this.deps.store.getTaskAsync(pointer.id) : undefined;
  }

  /** Every durable agent conversation attached to a task, including sessions. */
  async listTaskAgents(token: string, taskId: string): Promise<Array<{ role: string; label: string; session?: string; provider?: string; messageCount: number }>> {
    const task = (await this.deps.store.getTask(taskId));
    (await this.require(token, 'list_agents', { projectId: task?.projectId, taskId }));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    const view = await this.getTaskView(token, taskId);
    // One conversation with several agents: each agent, with what it said.
    const transcripts = view?.participants
      ? view.participants.map((p) => ({ role: p.key, label: p.label,
        messages: (view.messages ?? []).filter((m) => m.role === 'agent' && (m.author ?? MAIN_AGENT) === p.key) }))
      : view?.transcripts?.length
      ? view.transcripts
      : [{ role: 'do', label: 'Agent', messages: view?.messages ?? [] }];
    return (await __asyncCollections.map(transcripts, async (t) => {
      const session = (await this.deps.store.kvGet(`session:${taskId}:${t.role}`)) || undefined;
      let provider: string | undefined;
      try { provider = JSON.parse((await this.deps.store.kvGet(`sessionmeta:${taskId}:${t.role}`)) ?? '{}').provider; } catch { /* legacy */ }
      return { role: t.role, label: t.label, session, provider, messageCount: t.messages.length };
    }));
  }

  // ─── Notes (wiki features/long-running) ───────────────────────────────────────

  /** The task a Notes call names: its id, or its number in the caller's project. */
  private async notesTask(token: string, key: string): Promise<TaskRecord> {
    const named = String(key ?? '').trim();
    if (!named) throw new ValidationError('Name the task: its number or id.');
    if (!/^#?\d+$/.test(named)) {
      const task = await this.deps.store.getTask(named);
      if (!task) throw new NotFoundError(`There is no task ${named}`);
      return task;
    }
    const caller = await this.deps.tokens.verify(token);
    const projectId = caller?.taskId && caller.taskId !== '*' ? (await this.deps.store.getTask(caller.taskId))?.projectId : caller?.projectId;
    if (!projectId) throw new ValidationError(`Task #${named.replace(/^#/, '')}: name it by its id.`);
    const task = await projectTaskByKey(this.deps.store, projectId, named);
    if (!task) throw new NotFoundError(`There is no task #${named.replace(/^#/, '')} in this project`);
    return task;
  }

  /** Where an agent's Notes page of a task is: by the task's number (shared
   *  by its attempts), else its id; the main agent's, or a called-in agent's. */
  private async notesPlace(task: TaskRecord, agent: string = MAIN_AGENT): Promise<{ key: string; path: string; projectId: string; agent: string }> {
    const pointer = await this.deps.store.taskPointerAsync(task.id);
    const key = pointer?.num != null ? String(pointer.num) : task.id;
    return { key, path: notesPath(key, agent), projectId: task.projectId, agent };
  }

  /** Whose Notes a request means: the agent it names (`do`, `agent-1`), else
   *  the caller's own when it is an agent of this task called in with @, else
   *  the main agent's. The Responder and Reviewers keep none, so theirs is the main page. */
  private async notesAgentFor(token: string, task: TaskRecord, named?: string): Promise<string> {
    if (named !== undefined && named.trim()) {
      const agent = notesAgent(named.trim());
      if (!agent) throw new ValidationError(`${named} keeps no working memory: name the main agent (do) or an agent called in (agent-1, …).`);
      return agent;
    }
    const caller = await this.deps.tokens.verify(token);
    const own = caller?.participant && caller.participant !== MAIN_AGENT ? notesAgent(caller.participant) : undefined;
    if (!own || !caller?.taskId) return MAIN_AGENT;
    const attempts = new Set((await this.deps.store.attemptsOf(task.id).catch(() => [task])).map((t) => t.id));
    return attempts.has(caller.taskId) ? own : MAIN_AGENT;
  }

  /** The Notes pages a task has: the main agent's (always listed) and each
   *  called-in agent's that exists, in agent order. */
  private notesPages(projectId: string, key: string): Array<{ agent: string; label: string; path: string }> {
    const root = wikiRoot(this.deps.contentDir ?? paths().content, 'project', projectId);
    const folder = listWiki(root, path.posix.dirname(notesPath(key)));
    const agents = new Set<string>([MAIN_AGENT]);
    for (const entry of folder.children ?? []) {
      const agent = entry.kind !== 'section' ? notesPageAgent(entry.path) : undefined;
      if (agent) agents.add(agent);
    }
    const order = (agent: string) => agent === MAIN_AGENT ? 0 : Number(agent.slice(6));
    return [...agents].sort((a, b) => order(a) - order(b))
      .map((agent) => ({ agent, label: participantLabel(agent), path: notesPath(key, agent) }));
  }

  /**
   * A task's Notes: the page `tasks/<num>/notes` of its project wiki as the
   * main wiki has it (never a task branch's copy). Read as any wiki page is:
   * `project:read`. `revision` is what a full rewrite names (`baseRevision`).
   */
  async taskNotes(token: string, key: string, opts: { agent?: string } = {}): Promise<{ taskId: string; projectId: string; path: string; label: string;
    agent: string; content: string; revision: string; exists: boolean; longRunning: boolean; labels?: string[];
    pages: Array<{ agent: string; label: string; path: string }> }> {
    const task = await this.notesTask(token, key);
    const place = await this.notesPlace(task, await this.notesAgentFor(token, task, opts.agent));
    const read = await this.readWikiResolved(token, 'project', place.projectId, place.path, { mainline: true });
    const page = 'page' in read ? read.page as { content: string; revision?: string; labels?: string[]; kind?: string } : undefined;
    const exists = !!page && page.kind !== undefined;
    const listed = this.notesPages(place.projectId, place.key);
    if (!listed.some((page) => page.agent === place.agent)) listed.push({ agent: place.agent, label: participantLabel(place.agent), path: place.path });
    // Named as the conversation names them: "Agent 0" beside an Agent 1.
    const agents = [...taskAgentKeys(task), ...listed.map((page) => page.agent)];
    const pages = listed.map((page) => ({ ...page, label: participantLabel(page.agent, agents) }));
    return { taskId: task.id, projectId: place.projectId, path: place.path, label: taskLabel(place.key), agent: place.agent,
      content: exists ? pageBodyOf(page!.content) : '', revision: exists ? page!.revision ?? '' : '', exists,
      longRunning: longRunningOn(task.params as Record<string, unknown> | undefined), ...(page?.labels ? { labels: page.labels } : {}), pages };
  }

  /**
   * Write a task's Notes straight to the main wiki (no pull request; the
   * wiki's Git history keeps every version). `edits` replace text in the
   * Notes as they are now, each `old` found exactly once; `content` replaces
   * them whole and must name the `baseRevision` it read ('' for none yet),
   * so a person's edit and the agent's never silently overwrite each other
   * (409). Written by anyone who may edit the project wiki (`skill:write`).
   * Someone other than the task's own agent: its agent hears of it next turn.
   */
  async saveTaskNotes(token: string, key: string, args: { content?: string; edits?: Array<{ old: string; new: string }>; baseRevision?: string;
    /** Whose page (`do`, `agent-1`); absent: the caller's own (an agent called in), else the main agent's. */
    agent?: string }) {
    const task = await this.notesTask(token, key);
    const place = await this.notesPlace(task, await this.notesAgentFor(token, task, args.agent));
    if (args.content === undefined && !args.edits?.length) throw new ValidationError('Send content (the whole working memory) or edits ([{old, new}]).');
    if (args.content !== undefined && args.edits?.length) throw new ValidationError('Send content or edits, not both.');
    if (args.content !== undefined && args.baseRevision === undefined)
      throw Object.assign(new ValidationError('Replacing the whole working memory needs baseRevision: the revision you read (read_working_memory gives it; "" when it is empty). Or send edits, which apply to it as it is now.'), { status: 409 });
    for (let attempt = 0; ; attempt++) {
      const current = await this.taskNotes(token, task.id, { agent: place.agent });
      let body = args.content ?? current.content;
      for (const edit of args.edits ?? []) {
        const old = String(edit?.old ?? '');
        if (!old) throw new ValidationError('Each edit needs the text to replace (old).');
        const at = body.indexOf(old);
        if (at < 0) throw new ValidationError(`Not found in the working memory: ${JSON.stringify(old.slice(0, 80))}. read_working_memory shows it as it is now.`);
        if (body.indexOf(old, at + 1) >= 0) throw new ValidationError(`Found more than once in the working memory: ${JSON.stringify(old.slice(0, 80))}. Include more of its surroundings.`);
        body = body.slice(0, at) + String(edit.new ?? '') + body.slice(at + old.length);
      }
      if (body.length > NOTES_MAX_CHARS) throw new ValidationError(`Working memory may be at most ${NOTES_MAX_CHARS} characters (this is ${body.length}): keep what a fresh session needs; finished threads can go (search_history finds them).`);
      const content = notesPageContent({ task: place.key, title: task.title, body, labels: current.labels, agent: place.agent });
      try {
        const page = await this.saveWikiPageResolved(token, 'project', place.projectId,
          { path: place.path, content, kind: 'memory', baseRevision: args.content !== undefined ? args.baseRevision! : current.revision }, { mainline: true });
        await this.deps.store.kvSet(notesWrittenKey(task.id, place.agent), String(Date.now()));
        // Anyone but the page's own agent — a person, another task, or another
        // agent of this one — is someone its agent hears about on its next turn.
        const caller = await this.deps.tokens.verify(token);
        const attempts = new Set((await this.deps.store.attemptsOf(task.id).catch(() => [task])).map((t) => t.id));
        const writer = caller?.participant ?? (caller?.role && caller.role !== 'do' ? caller.role : MAIN_AGENT);
        const ownAgent = !!caller?.taskId && attempts.has(caller.taskId)
          && (place.agent === MAIN_AGENT ? !notesAgent(writer) || notesAgent(writer) === MAIN_AGENT : writer === place.agent);
        if (!ownAgent) {
          const who = caller?.principal?.startsWith('user:') && !(caller?.taskId && attempts.has(caller.taskId))
            ? await this.deps.store.userDisplayName(caller.principal.slice(5)).catch(() => undefined)
            : caller?.taskId && attempts.has(caller.taskId) ? participantLabel(writer, taskAgentKeys(task)) : undefined;
          await this.deps.store.kvSet(notesNoticeKey(task.id, place.agent), who || 'Someone');
        }
        // Open task pages re-read their Notes card (live updates).
        const event = { taskId: task.id, type: 'notes.updated', ts: Date.now(),
          payload: { path: place.path, agent: place.agent, revision: (page as { revision?: string }).revision, chars: body.length } };
        const seq = await this.deps.store.appendEvent(event);
        this.deps.bus?.emit({ ...event, seq });
        return { path: place.path, revision: (page as { revision?: string }).revision ?? '', chars: body.length };
      } catch (error) {
        // Edits apply to what is there now: read it again once.
        if (error instanceof WikiConflict && args.content === undefined && attempt === 0) continue;
        throw error;
      }
    }
  }

  async taskConversation(token: string, taskId: string, role = 'do'): Promise<{ role: string; session?: string; messages: Message[] }> {
    const task = (await this.deps.store.getTask(taskId));
    (await this.require(token, 'get_conversation', { projectId: task?.projectId, taskId }));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    const session = (await this.deps.store.kvGet(`session:${taskId}:${role}`)) || undefined;
    const view = await this.getTaskView(token, taskId);
    // A task that has not begun (a draft, one armed on its trigger, a series)
    // has no view: no agent has said or read anything, so its conversation is
    // empty, as listTaskAgents counts it — not a failure.
    if (!view) return { role, session, messages: [] };
    // A shared conversation is the same thread for every agent, read as that agent reads it.
    if (view.participants) return { role, session,
      messages: conversationFor(view.messages, isParticipantKey(role) ? role : MAIN_AGENT, participantLabels(view.participants.map((p) => p.key))).map((m) => ({ ...m })) };
    const transcript = role === 'do' ? undefined : view.transcripts?.find((t) => t.role === role);
    return { role, session, messages: (transcript?.messages ?? view.messages).map((m) => ({ ...m })) };
  }

  /** The conversation a forked agent began with: each task of its fork lineage
   * whose conversation the caller may read, oldest first, cut where the next
   * one branched off it — when that fork's first turn copied the session
   * (`session.forked`), or, before that turn, when it was made. A lineage stops
   * at a fork that failed, a source that is gone, or one the caller may not
   * read (what came before it would be read through it). */
  async taskForkHistory(token: string, taskId: string, role = 'do'): Promise<InheritedConversation[]> {
    const task = (await this.deps.store.getTask(taskId));
    (await this.require(token, 'get_conversation', { projectId: task?.projectId, taskId }));
    const out: InheritedConversation[] = [];
    const seen = new Set([taskId]);
    let child = task, childRole = role;
    while (child && out.length < FORK_HISTORY_DEPTH) {
      const params = child.params as Record<string, unknown>;
      const spec = (childRole === MAIN_AGENT ? params['agent:do'] ?? params['agent:unified'] : params[`agent:${childRole}`]) as AgentSpec | undefined;
      const from = spec?.resumeFrom;
      if (!from?.taskId || seen.has(from.taskId)) break;
      seen.add(from.taskId);
      const source = (await this.deps.store.getTask(from.taskId));
      if (!source) break;
      // As forking judged it: a person by their own grants in the source's project.
      const readable = await Promise.all((['get_conversation', 'list_events'] as const).map((capability) =>
        this.requireAsPerson(token, capability, { projectId: source.projectId, taskId: source.id }).then(() => true, (error) => {
          if (error instanceof CapabilityError) return false;
          throw error;
        })));
      if (readable.includes(false)) break;
      const forks = (await this.deps.store.eventsOfType(child.id, ['session.forked', 'session.fork-failed']))
        .filter((event) => (event.payload as { from?: { taskId?: string } }).from?.taskId === source.id
          && [undefined, childRole].includes((event.payload as { role?: string }).role));
      if (forks[0]?.type === 'session.fork-failed') break;
      const sourceRole = forkSourceRole(from, childRole);
      const view = (await this.deps.store.taskSnapshotAsync(source.id));
      // A fork at a message: what its agent was given, whenever it was made.
      const conversation = from.at ? forkConversation(view, sourceRole) : undefined;
      const point = conversation && forkCut(conversation.messages, from.at!, conversation.agent);
      if (conversation && !point?.last) break;
      const until = point?.last?.ts ?? forks[0]?.ts ?? child.createdAt;
      const shared = !!view?.participants?.length;
      const transcript = shared || sourceRole === MAIN_AGENT ? undefined : view?.transcripts?.find((t) => t.role === sourceRole);
      const all = transcript?.messages ?? (shared || sourceRole === MAIN_AGENT ? view?.messages ?? [] : []);
      // Transcripts from before workflows stamped wall-clock time number their
      // messages instead: they are kept until the first one stamped after the fork.
      const cut = all.findIndex((message) => Number(message.ts) > 100_000_000_000 && Number(message.ts) > until);
      const messages = point ? point.kept : cut < 0 ? all : all.slice(0, cut);
      const mine = (event: { role?: string }) => shared || event.role === sourceRole;
      const window = stepWindow({ limit: FORK_HISTORY_STEPS,
        ...(await this.deps.store.newestStepsUntil(source.id, FORK_HISTORY_STEPS, until, shared ? undefined : sourceRole)) });
      const events = [...(await this.deps.store.eventsBySeq(source.id, window.seqs)),
        ...(await this.deps.store.conversationEvents(source.id, CONVERSATION_EVENTS, until))
          .filter((event) => mine(event.payload as { role?: string }))].sort((a, b) => a.seq - b.seq);
      const { num, attempt, projectId } = await this.deps.store.taskPointerAsync(source.id) ?? { ...source, attempt: undefined };
      // The source's own bookmarks among what the fork heard: shown there, read-only.
      const kept = new Set(messages.map((message) => message.id));
      const bookmarked = ((await this.deps.store.bookmarkedMessageIds([source.id])).get(source.id) ?? [])
        .filter((mark) => mark.role === (shared ? 'do' : sourceRole) && kept.has(mark.messageId)).map((mark) => mark.messageId);
      out.unshift({ taskId: source.id, projectId, ...(num != null ? { num } : {}), ...(attempt ? { attempt } : {}), title: source.title, role: sourceRole, until,
        ...(shared ? { shared, participants: view!.participants } : {}), messages, events, turns: window.turns,
        ...(bookmarked.length ? { bookmarks: bookmarked } : {}) });
      child = source;
      childRole = sourceRole;
    }
    return out;
  }

  /** The task this task's main agent forks, as its automatic title names it
   *  ("Fork of #3: Its title"); undefined when it forks none, or that one is gone. */
  private async titleForkSource(params: Record<string, unknown> | undefined): Promise<ForkSource | undefined> {
    const id = forkSourceId(params);
    const source = id ? await this.deps.store.getTask(id) : undefined;
    return source ? { num: source.num ?? null, title: source.title } : undefined;
  }

  /**
   * Rename a task, at any stage (wiki features/task-titles): the title becomes
   * manual, and nothing renames it again. An empty title gives it back its
   * automatic one, which an unstarted task's prompt keeps following. Every
   * attempt of the task is renamed. It touches neither the prompt nor the
   * agents: a running task is not told.
   */
  async renameTask(token: string, taskId: string, rawTitle: unknown): Promise<TaskRecord> {
    const task = (await this.deps.store.getTask(taskId));
    (await this.require(token, 'edit_task', { projectId: task?.projectId, taskId }));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    if (rawTitle !== null && rawTitle !== undefined && typeof rawTitle !== 'string') throw new ValidationError('title must be a string');
    const given = givenTaskTitle(rawTitle);
    const attempts = ((await this.deps.store.attemptGroup(task.intentId ?? task.id))?.attempts ?? []).filter((attempt) => attempt.projectId === task.projectId);
    for (const attempt of attempts.length ? attempts : [task]) {
      // One with `{{…}}` on a task an event starts titles its runs (taskNaming).
      const naming = taskNaming(given, attempt.params, attempt, (await this.titleForkSource(attempt.params)), true);
      if (naming.triggers) {
        (await this.deps.store.updateTaskParams(attempt.id, { ...attempt.params, triggers: naming.triggers }));
        // An armed one fires with what it now says.
        if (attempt.params?.triggerState === 'armed') (await this.armer?.arm((await this.deps.store.getTask(attempt.id))!));
      }
      (await this.deps.store.setTaskTitle(attempt.id, naming.title, naming.manual));
    }
    // Open pages hear of it from the gateway's change notice; a running task's
    // view takes its title from here (getTaskView), never from its workflow.
    return (await this.deps.store.getTask(taskId))!;
  }

  /** Branch a source agent into an independent task/session; the source is never mutated.
   *
   * `reauthorize` starts the fork from the grants the source task ended with —
   * its authorization level/scope (including any mid-task elevation a human
   * approved), its vault credentials (granted at creation, approved while it
   * ran, or stored by it) with their policies, and the capabilities its agent
   * was approved for (`endedTaskGrants`) — instead of the project default. The forked conversation usually continues the same work,
   * so without it every credential the source was approved for is asked again.
   * The grants go through `createTask`'s ordinary checks: the caller cannot hand
   * the fork more than it could grant a fresh task, so an over-broad source
   * fails loudly rather than silently attenuating. */
  async forkTaskAgent(token: string, args: { taskId: string; role?: string; title?: string; message?: string;
    /** A message of the source's conversation: fork the agent as it was at the
     * end of the turn that said it or, for anyone else's message, as it was
     * before it, and send that message again (`message` replaces its text). */
    at?: string;
    /** Save it as a draft to edit and queue, rather than starting it. */
    draft?: boolean;
    /** A new attempt of the source task (`addAttempt`) rather than a new task:
     * it keeps the task's title, settings and grants (wiki features/fork-from-here § As a new attempt). */
    attempt?: boolean;
    base?: string; target?: string; authorizationProfile?: string; reauthorize?: boolean; provider?: Provider; model?: string;
    effort?: AgentSpec['effort'] }): Promise<TaskRecord & { fork?: ForkNote }> {
    const source = (await this.deps.store.getTask(args.taskId));
    (await this.require(token, 'fork_agent', { projectId: source?.projectId, taskId: args.taskId }));
    if (!source) throw new NotFoundError(`no task ${args.taskId}`);
    const role = args.role ?? 'do';
    if (!(await this.deps.store.kvGet(`session:${args.taskId}:${role}`)) && !(await this.getTaskView(token, args.taskId))?.messages?.length)
      throw new ConflictError(`the ${role} agent has no conversation to fork`);
    const cut = args.at === undefined ? undefined : (await this.sourceCut({ taskId: args.taskId, role, at: String(args.at) })).cut;
    const resend = cut?.resend;
    const prompt = args.message ?? resend?.text ?? '';
    if (!args.draft && !prompt.trim() && !resend?.images?.length && !resend?.files?.length)
      throw new ValidationError('a fork needs a message, unless it is a draft');
    if (args.attempt && (args.title !== undefined || args.authorizationProfile || args.reauthorize))
      throw new ValidationError('a new attempt keeps its task’s title and grants: leave out title, authorizationProfile and reauthorize');
    const resumeFrom = cut && !cut.last ? await this.beforeFirstMessage(source, role)
      : { taskId: args.taskId, role, ...(cut ? { at: String(args.at) } : {}) };
    const previous = args.reauthorize ? (await endedTaskGrants(this.deps.store, this.deps.authorization, source)) : undefined;
    // The agent of that turn (or, for a whole fork, the one that last ran the
    // session), which alone can take its session as it is; the caller may
    // choose another, whose own settings these would not be.
    const ran = resumeFrom?.taskId ? await this.forkSourceAgent(resumeFrom) : undefined;
    const agent = {
      ...(ran && (!args.provider || args.provider === ran.provider) ? ran : {}),
      ...(args.provider ? { provider: args.provider } : {}),
      ...(args.model ? { model: args.model } : {}),
      ...(args.effort ? { effort: args.effort } : {}),
      ...(resumeFrom ? { resumeFrom } : {}),
    };
    const created = args.attempt ? await this.forkedAttempt(token, args.taskId, { agent, prompt,
      ...(resend?.images?.length ? { images: resend.images } : {}), ...(resend?.files?.length ? { files: resend.files } : {}),
      ...(args.base || args.target ? { base: args.base ?? args.target } : {}), ...(args.target ? { target: args.target } : {}) }, !args.draft)
      : await this.createTask(token, {
      projectId: source.projectId,
      // Unnamed, it is "Fork of #3: Its title" (derivedTaskTitle), as its form shows.
      ...(args.title !== undefined ? { title: args.title } : {}),
      workflow: 'software-dev',
      ...(args.draft ? { draft: true } : {}),
      ...(resend?.images?.length ? { images: resend.images } : {}),
      ...(resend?.files?.length ? { files: resend.files } : {}),
      params: {
        prompt,
        ...(args.target ? { target: args.target } : {}),
        // Existing callers use target as a combined base/target override.
        // The new base field can override that legacy shorthand independently.
        ...(args.base || args.target ? { base: args.base ?? args.target } : {}),
        ...(Object.keys(agent).length ? { 'agent:do': agent } : {}),
      } as ValueMap,
      // An explicit profile is the caller's choice; the source's selection only
      // fills in when none was named.
      ...(args.authorizationProfile ? { authorizationProfile: args.authorizationProfile }
        : previous?.authorization ? { authorization: previous.authorization } : {}),
      ...(previous ? { credentialGrants: previous.credentialGrants, credentialPolicies: previous.credentialPolicies,
        permissionGrants: previous.permissionGrants } : {}),
    });
    if (!cut) return created;
    const start = created.params._forkWorld as ForkWorldSource | undefined;
    return { ...created, fork: {
      ...(cut.last ? { after: cut.last.id } : {}),
      ...(cut.skipped.length ? { skipped: cut.skipped.map((message) => message.id) } : {}),
      ...(start?.files && start.base === created.params.base ? { files: start.files } : {}),
    } };
  }

  /** A new attempt of `taskId` starting from a fork point; queued at once
   *  unless it is to be a draft, as a forked task is. */
  private async forkedAttempt(token: string, taskId: string, fork: NonNullable<Parameters<KarmaxApi['addAttempt']>[2]>,
    queue: boolean): Promise<TaskRecord> {
    const attempt = await this.addAttempt(token, taskId, fork);
    if (!queue) return attempt;
    (await this.queueTask(token, attempt.id));
    return (await this.deps.store.getTask(attempt.id))!;
  }

  /** The Notes of the agent the main agent of `fork` resumes from — the
   *  source's main agent, or one called into it (`resumeFrom.role`) — as they
   *  stood at its fork point (`copyNotesToFork`): its memory becomes the
   *  fork's main agent's. */
  private async copyForkSourceNotes(token: string, fork: TaskRecord): Promise<void> {
    const params = fork.params as Record<string, unknown>;
    const from = ((params['agent:do'] ?? params['agent:unified']) as Partial<AgentSpec> | undefined)?.resumeFrom;
    await this.copyAgentSourceNotes(token, fork, from, MAIN_AGENT);
  }

  /** Agent `to` of `task` resumes from `from` (a fork, or an agent called in
   *  as one): its Notes start as the forked agent's, as they stood at the fork point. */
  private async copyAgentSourceNotes(token: string, task: TaskRecord, from: AgentSpec['resumeFrom'] | undefined, to: string): Promise<void> {
    if (!from?.taskId) return;
    try {
      const source = await this.deps.store.getTask(from.taskId);
      if (!source) return;
      const role = from.role ?? MAIN_AGENT;
      const until = from.at ? await this.forkPointTime(from.taskId, role, (await this.sourceCut({ taskId: from.taskId, role, at: from.at })).cut) : undefined;
      await this.copyNotesToFork(token, source, task, until, { from: notesAgent(role) ?? MAIN_AGENT, to });
    } catch (error) {
      console.warn(`[karmax] ${task.id}: could not copy the Notes of ${from.taskId}:`, error instanceof Error ? error.message : error);
    }
  }

  /** A fork starts from a copy of its source's Notes (wiki features/long-running):
   *  they are its agent's memory as much as its session is. As they stood at
   *  its fork point (`until`, ms; absent: now) — never what was written after
   *  (wiki features/fork-from-here § One rule): the current page when nothing
   *  was written since, else the version the wiki's Git history holds, else
   *  none. Its own page from then on. Best effort: a caller who may not write
   *  the wiki forks without them, and the fork's agent writes its own. */
  private async copyNotesToFork(token: string, source: TaskRecord, fork: TaskRecord, until?: number,
    agents: { from: string; to: string } = { from: MAIN_AGENT, to: MAIN_AGENT }): Promise<void> {
    try {
      const notes = await this.taskNotes(token, source.id, { agent: agents.from });
      if (!notes.exists) return;
      let body = notes.content;
      const written = Number(await this.deps.store.kvGet(notesWrittenKey(source.id, agents.from))) || 0;
      if (until !== undefined && written > until) {
        const then = wikiPageAt(ensureProjectWikiRepository(this.deps.contentDir ?? paths().content, notes.projectId), notes.path, until);
        body = then === undefined ? '' : pageBodyOf(then);
      }
      if (!body.trim()) return;
      await this.saveTaskNotes(token, fork.id, { content: body, baseRevision: '', agent: agents.to });
      // Not an edit its agent must hear about: they are where it starts.
      await this.deps.store.kvDelete(notesNoticeKey(fork.id, agents.to));
    } catch (error) {
      console.warn(`[karmax] ${fork.id}: could not copy the Notes of ${source.id}:`, error instanceof Error ? error.message : error);
    }
  }

  /** When a fork's source stood where the fork is cut: when the first message
   *  it does not keep arrived (absent: nothing after the cut, so now). */
  private async forkPointTime(taskId: string, role: string, cut: ForkCut): Promise<number | undefined> {
    const { messages } = await sourceConversation(this.deps.store, taskId, role);
    const last = cut.kept.at(-1);
    const next = last ? messages[messages.findIndex((message) => message.id === last.id) + 1] : messages[0];
    return next ? next.ts : undefined;
  }

  /** What a task's agent had before its own first message: nothing, or, when
   * the task is itself a fork, its source as it was when it forked. */
  private async beforeFirstMessage(task: TaskRecord, role: string): Promise<AgentSpec['resumeFrom'] | undefined> {
    const params = task.params as Record<string, unknown>;
    const spec = (role === MAIN_AGENT ? params['agent:do'] ?? params['agent:unified'] : params[`agent:${role}`]) as Partial<AgentSpec> | undefined;
    const from = spec?.resumeFrom;
    if (!from?.taskId || from.at) return from;
    const forked = (await this.deps.store.eventsOfType(task.id, 'session.forked'))
      .find((event) => [undefined, role].includes((event.payload as { role?: string }).role));
    const sourceRole = forkSourceRole(from, role);
    const { messages, agent } = forkConversation(await this.deps.store.taskSnapshotAsync(from.taskId), sourceRole);
    const last = messages.filter((message) => message.role === 'agent' && (message.author ?? MAIN_AGENT) === agent
      && message.ts <= (forked?.ts ?? task.createdAt)).at(-1);
    return last ? { ...from, role: sourceRole, at: last.id } : undefined;
  }

  /** The grants a task ended with (`endedTaskGrants`): what "Re-authorize
   * previous grants?" starts a fork from. */
  async taskEndedGrants(token: string, taskId: string): Promise<Awaited<ReturnType<typeof endedTaskGrants>>> {
    const task = (await this.deps.store.getTask(taskId));
    (await this.require(token, 'get_task', { projectId: task?.projectId, taskId }));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    return endedTaskGrants(this.deps.store, this.deps.authorization, task);
  }

  async taskTiming(token: string, taskId: string) {
    const task = (await this.deps.store.getTask(taskId));
    (await this.require(token, 'list_events', { projectId: task?.projectId, taskId }));
    if (!(await timingEnabled(this.deps.store))) throw new FeatureOffError('Timing is off for this installation');
    return timingReport((await this.deps.store.eventsOfType(taskId, 'timing')).map(e => e.payload as unknown as import('../timing/index.js').TimingRow));
  }

  /** What a task has cost to run so far: its agents' tokens per model, priced
   * at list (API-equivalent dollars, whichever login or key paid), and its
   * computer's time with what tavya booked for it. */
  async taskUsage(token: string, taskId: string) {
    const task = (await this.deps.store.getTask(taskId));
    (await this.require(token, 'list_events', { projectId: task?.projectId, taskId }));
    const organizationId = task ? (await this.deps.store.getProject(task.projectId))?.organizationId ?? 'org_personal' : 'org_personal';
    const { taskUsageSummary } = await import('./insights-usage.js');
    return { taskId, ...taskUsageSummary(await this.deps.store.taskUsageRows(organizationId, taskId)) };
  }

  async taskEvents(token: string, taskId: string, since = 0, limit?: number) {
    const task = (await this.deps.store.getTask(taskId));
    (await this.require(token, 'list_events', { projectId: task?.projectId, taskId }));
    return (await this.deps.store.eventsSince(taskId, since, limit, !(await timingEnabled(this.deps.store))));
  }

  /** The newest `limit` steps of a task's agents, with what else its
   * conversation is drawn from and the newest turns not given in full (earlier
   * turns began by `turnsFrom`: `taskTurns`); with `turn`, only that turn's
   * steps before event `before`. */
  async taskSteps(token: string, taskId: string, { limit, turn, before }: { limit: number; turn?: string; before?: number }) {
    const task = (await this.deps.store.getTask(taskId));
    (await this.require(token, 'list_events', { projectId: task?.projectId, taskId }));
    const store = this.deps.store;
    if (turn !== undefined) {
      const { seqs, ...window } = stepWindow({ newest: await store.stepsOfTurn(taskId, turn, limit, before), limit });
      return { ...window, turnsFrom: 0, events: await store.eventsBySeq(taskId, seqs) };
    }
    const read = await store.newestSteps(taskId, limit);
    const newestTurns = await store.agentTurns(taskId, limit);
    // Those of the steps were read with them: they come last, and count.
    const { seqs, ...window } = stepWindow({ ...read, turns: [...newestTurns, ...read.turns], limit });
    const [steps, others] = await Promise.all([store.eventsBySeq(taskId, seqs), store.conversationEvents(taskId, CONVERSATION_EVENTS)]);
    return { ...window, turnsFrom: newestTurns.length < limit ? 0 : newestTurns.at(-1)!.startedAt,
      events: [...steps, ...others].sort((a, b) => a.seq - b.seq) };
  }

  /** The newest `limit` turns begun by time `before` (inclusive: several may
   * have begun at once), for a page reading messages from before `turnsFrom`. */
  async taskTurns(token: string, taskId: string, limit: number, before: number, after?: number) {
    const task = (await this.deps.store.getTask(taskId));
    (await this.require(token, 'list_events', { projectId: task?.projectId, taskId }));
    // `after`: those overlapping a stretch of the conversation (messages read
    // around one far back); turnsFrom then says nothing of earlier ones.
    if (after !== undefined) return { turns: await this.deps.store.agentTurnsBetween(taskId, after, before, limit), turnsFrom: 0 };
    const turns = await this.deps.store.agentTurns(taskId, limit, before);
    return { turns, turnsFrom: turns.length < limit ? 0 : turns.at(-1)!.startedAt };
  }

  /** Resolve an Actions request: the calling task, which it is recorded on,
   * and the repository it acts on. A repository of the task's own project
   * comes first (the only one there, when none is named); a name found nowhere
   * in it is looked up in every project the caller is authorized in. Naming a
   * repository grants nothing: the capability is checked in a project the
   * repository is attached to. Nor does it reveal anything: one in projects
   * the caller cannot read answers exactly as one that does not exist. */
  private async githubActionsTask(token: string, tool: 'list_github_actions_workflows' | 'list_github_actions_runs' | 'inspect_github_actions_run'
    | 'manage_github_actions_run' | 'dispatch_github_actions_workflow', repositoryRef?: string, taskId?: string) {
    const caller = (await this.require(token, tool));
    if (caller.kind === 'agent' && taskId && taskId !== caller.taskId)
      throw new CapabilityError('GitHub Actions requests must use the calling task');
    const callingTaskId = caller.kind === 'agent' ? caller.taskId : taskId ?? caller.taskId;
    if (!callingTaskId || callingTaskId === '*') throw new CapabilityError('taskId is required for GitHub Actions requests');
    const task = (await this.deps.store.getTask(callingTaskId));
    if (!task) throw new NotFoundError('calling task not found');
    const selector = repositoryRef?.trim();
    // Naming no repository asks about the task's own project. An agent's task
    // is its own; anyone else must reach the task they name.
    if (!selector || caller.kind !== 'agent') (await this.require(token, tool, { projectId: task.projectId, taskId: task.id }));
    if (!this.deps.githubApp) throw new Error('Connect GitHub in organization settings, then try again.');

    const projectName = async (id: string) => `${JSON.stringify((await this.deps.store.getProject(id))?.name ?? id)} (${id})`;
    const listed = (repositories: Repository[]) => repositories.map((entry) => `${entry.owner}/${entry.name} (${entry.id})`).join(', ');
    const own = (await this.deps.store.listProjectRepositories(task.projectId)).map((entry) => entry.repository)
      .filter((entry) => entry.provider === 'github' && entry.gitConnectionId && (!selector
        || [entry.id, entry.name, `${entry.owner}/${entry.name}`].some((value) => value.toLowerCase() === selector.toLowerCase())));
    if (!selector && !own.length) throw new ConflictError(`Project ${await projectName(task.projectId)} has no GitHub repository connected through the GitHub App. `
      + 'To use a repository of another project you are authorized in, name it with repository, as owner/name.');
    const matches = own.length || !selector ? own
      : (await this.deps.store.githubRepositoriesNamed(selector, caller.organizationId));

    const organizationId = (await this.deps.store.projectOrganizationAsync(task.projectId));
    const allowed: Array<{ repository: Repository; projectId: string }> = [];
    let refusal: CapabilityError | undefined;
    for (const repository of matches) {
      // The task's own project first, so a shared repository stays its own.
      const projectIds = (await this.deps.store.projectIdsForRepository(repository.id))
        .sort((a, b) => Number(b === task.projectId) - Number(a === task.projectId));
      for (const projectId of projectIds) {
        try {
          (await this.requireAsPerson(token, tool, { projectId }));
          allowed.push({ repository, projectId });
          break;
        } catch (error) {
          if (!(error instanceof CapabilityError)) throw error;
          // Another organization's repository is never confirmed to exist, nor
          // one in a project the caller cannot read.
          if (refusal || repository.organizationId !== organizationId) continue;
          const readable = await this.requireAsPerson(token, 'project:read', { projectId }).then(() => true, (denied) => {
            if (denied instanceof CapabilityError) return false;
            throw denied;
          });
          if (readable) refusal = new CapabilityError(`${TOOL_CAPABILITY[tool]} on ${repository.owner}/${repository.name} is refused in its project `
            + `${await projectName(projectId)}: ${error.message}.`);
        }
      }
    }
    // Installation-wide authority reaches other organizations, after the task's.
    const home = allowed.filter((entry) => entry.repository.organizationId === organizationId);
    const found = home.length ? home : allowed;
    if (found.length > 1) throw new ConflictError(`${selector ? `${JSON.stringify(selector)} could be any of these GitHub repositories`
      : `Project ${await projectName(task.projectId)} has several GitHub repositories`}: ${listed(found.map((entry) => entry.repository))}. `
      + 'Say which one with repository, as owner/name or by its id.');
    if (!found.length) throw refusal ?? new NotFoundError('repository is not attached to the calling task’s project');
    const { repository, projectId } = found[0]!;
    return { task, projectId, repository, api: (await this.deps.githubApp.actions(repository)) };
  }

  private async githubActionsEvent(taskId: string, type: string, payload: Record<string, unknown>): Promise<void> {
    const event = { taskId, type, ts: Date.now(), payload };
    const seq = (await this.deps.store.appendEvent(event));
    this.deps.bus?.emit({ ...event, seq });
  }

  async listGithubActionsRuns(token: string, input: { taskId?: string; repository?: string; branch?: string; event?: string;
    status?: GithubActionsStatus; workflow?: string | number; page?: number; perPage?: number }) {
    const { task, projectId, repository, api } = (await this.githubActionsTask(token, 'list_github_actions_runs', input.repository, input.taskId));
    const result = await api.listRuns(`${repository.owner}/${repository.name}`, input);
    (await this.githubActionsEvent(task.id, 'github.actions.runs-read', {
      projectId, repositoryId: repository.id, slug: `${repository.owner}/${repository.name}`,
      page: result.page, returned: result.runs.length,
      ...(input.branch ? { branch: input.branch } : {}), ...(input.workflow ? { workflow: input.workflow } : {}),
    }));
    return result;
  }

  async listGithubActionsWorkflows(token: string, input: { taskId?: string; repository?: string; page?: number; perPage?: number }) {
    const { task, projectId, repository, api } = (await this.githubActionsTask(token, 'list_github_actions_workflows', input.repository, input.taskId));
    const result = await api.listWorkflows(`${repository.owner}/${repository.name}`, input);
    (await this.githubActionsEvent(task.id, 'github.actions.workflows-read', {
      projectId, repositoryId: repository.id, page: result.page, returned: result.workflows.length,
    }));
    return result;
  }

  async inspectGithubActionsRun(token: string, input: { taskId?: string; repository?: string; runId: number } & GithubActionsInspectOptions) {
    const { task, projectId, repository, api } = (await this.githubActionsTask(token, 'inspect_github_actions_run', input.repository, input.taskId));
    const { repository: _repository, taskId: _taskId, runId, ...options } = input;
    const result = await api.inspectRun(`${repository.owner}/${repository.name}`, runId, options);
    (await this.githubActionsEvent(task.id, 'github.actions.run-inspected', {
      projectId, repositoryId: repository.id, slug: `${repository.owner}/${repository.name}`, runId,
      view: input.view ?? 'failure', attempt: input.attempt, jobId: input.jobId, page: input.page,
    }));
    return result;
  }

  async manageGithubActionsRun(token: string, input: {
    taskId?: string; repository?: string; runId: number; action: 'rerun-failed' | 'rerun' | 'cancel';
  }) {
    if (!['rerun-failed', 'rerun', 'cancel'].includes(input.action))
      throw new Error('action must be rerun-failed, rerun, or cancel');
    const { task, projectId, repository, api } = (await this.githubActionsTask(token, 'manage_github_actions_run', input.repository, input.taskId));
    const slug = `${repository.owner}/${repository.name}`;
    const result = input.action === 'cancel'
      ? await api.cancel(slug, input.runId)
      : await api.rerun(slug, input.runId, input.action === 'rerun-failed');
    (await this.githubActionsEvent(task.id, 'github.actions.run-operated', {
      projectId, repositoryId: repository.id, slug, runId: input.runId, action: input.action,
    }));
    return result;
  }

  private githubRestMade?: GithubRest;
  /** The github tool (wiki features/github-tool), and the Git gateway's policy it shares. */
  get githubRest(): GithubRest {
    return this.githubRestMade ??= new GithubRest({ store: this.deps.store, access: this.githubGitAccess,
      ...(this.deps.githubApp ? { app: this.deps.githubApp } : {}), emit: (event) => this.deps.bus?.emit(event) });
  }
  private githubGitAccessMade?: GithubGitAccess;
  get githubGitAccess(): GithubGitAccess {
    return this.githubGitAccessMade ??= new GithubGitAccess({ store: this.deps.store,
      caller: async (token) => { const record = await this.deps.tokens.verify(token); return record ? { record, apiToken: token } : undefined; },
      check: async (token, capability, scope) => (await this.authz.check(token, capability, scope)).ok,
      githubToken: async (repository, access) => {
        if (!this.deps.githubApp) throw new Error('this installation has no GitHub App');
        return (await this.deps.githubApp.gatewayToken(repository, access)).token;
      },
      emit: (event) => this.deps.bus?.emit(event) });
  }

  /** One GitHub REST call through the github tool's allowlist and tavya's authorization. */
  async githubRequest(token: string, input: { method: string; path: string; body?: unknown }): Promise<{ status: number; body: unknown }> {
    return this.githubRest.call(token, input);
  }

  async dispatchGithubActionsWorkflow(token: string, input: {
    taskId?: string; repository?: string; workflow: string | number; ref: string;
    inputs?: Record<string, string | number | boolean>;
  }) {
    const { task, projectId, repository, api } = (await this.githubActionsTask(token, 'dispatch_github_actions_workflow', input.repository, input.taskId));
    const slug = `${repository.owner}/${repository.name}`;
    const ref = `refs/heads/${repository.defaultBranch}`;
    if (input.ref !== repository.defaultBranch && input.ref !== ref)
      throw new CapabilityError('workflow dispatch requires the repository default branch');
    const result = await api.dispatch(slug, input.workflow, ref, input.inputs);
    (await this.githubActionsEvent(task.id, 'github.actions.workflow-dispatched', {
      projectId, repositoryId: repository.id, slug, workflow: input.workflow, ref: input.ref,
      inputNames: Object.keys(input.inputs ?? {}).sort(),
    }));
    return result;
  }

  // ─── Search & organization (task search / views) ─────────────────────────────
  // A *view* is a saved *query*: every list surface (including the default one) is the
  // result of evaluating a `TaskQuery` — free text + structured filters + sort + group —
  // against the project's tasks. The evaluator is pure (src/domain/search.ts); it runs
  // over asynchronously loaded pages carrying compact status and hydrated tags.
  // Only explicit conversation filters request historical message payloads.

  /**
   * Evaluate a query against a project's tasks. `query` may be a raw query string
   * (the search box / a saved view's serialized form) or an already-structured
   * `TaskQuery`. Returns the filtered+sorted list, optional groups, and total.
   */
  async searchTasks(token: string, projectId: string, query: string | TaskQuery, now = Date.now()): Promise<EvalResult> {
    const caller = (await this.require(token, 'search_tasks', { projectId }));
    return this.searchAuthorizedTasks(projectId, query, caller.principal, now);
  }

  /** Evaluate a search for a principal already authorized for `task:read` in
   *  `projectId`. Global console search authorizes a browser session's projects
   *  directly rather than minting a token for each (UI-18/RQ-14). */
  async searchAuthorizedTasks(projectId: string, query: string | TaskQuery, principalId: string, now = Date.now()): Promise<EvalResult> {
    const project = (await this.deps.store.getProject(projectId)) ?? { id: projectId, name: projectId } as Project;
    return (await this.evaluateProjects([project], query, principalId, now, 'project')).result;
  }

  /**
   * Search every project of an organization the token can read (the agent and
   * MCP path; a browser session's projects are authorized by the gateway and
   * passed to `searchAuthorizedOrganization`). Projects the caller cannot read
   * are skipped, exactly as global search skips them.
   */
  async searchOrganizationTasks(token: string, organizationId: string, query: string | TaskQuery,
    page: { limit?: number; offset?: number } = {}, now = Date.now()) {
    const { readable, principal } = await this.readableOrganizationProjects(token, organizationId);
    return this.searchAuthorizedOrganization(readable, query, principal, page, now);
  }

  /** How many tasks a query finds in each of an organization's projects (the sidebar's For me numbers). */
  async countOrganizationTasks(token: string, organizationId: string, query: string | TaskQuery, now = Date.now()) {
    const { readable, principal } = await this.readableOrganizationProjects(token, organizationId);
    return this.countAuthorizedOrganization(readable, query, principal, now);
  }

  /** The projects of an organization a token may search, and who it searches as. */
  private async readableOrganizationProjects(token: string, organizationId: string) {
    if (!(await this.deps.store.getOrganization(organizationId))) throw new NotFoundError(`no such organization ${organizationId}`);
    const caller = await this.deps.tokens.verify(token);
    if (!caller) throw new CapabilityError('unauthorized');
    const all = await this.deps.store.listOrganizationProjects(organizationId);
    const readable: Project[] = [];
    for (const project of all) {
      const scope = { projectId: project.id, organizationId };
      if ((await this.authz.check(token, 'project:read', scope)).ok && (await this.authz.check(token, 'task:read', scope)).ok)
        readable.push(project);
    }
    // An empty list is an answer only to a caller who may read the organization's
    // tasks: inside its own organization, or with installation-wide authority.
    if (!readable.length && !(caller.organizationId === organizationId && allows(caller.caps, 'task:read'))
      && !(await this.authz.check(token, 'task:read', { organizationId })).ok)
      throw new CapabilityError(`denied: task:read in no project of organization ${organizationId}`);
    return { readable, principal: caller.principal };
  }

  /** One query's rows counted per project, over already-authorized projects; the rows are never sent. */
  async countAuthorizedOrganization(projects: Project[], query: string | TaskQuery, principalId: string, now = Date.now()) {
    const { result, ceos } = await this.evaluateProjects(projects, query, principalId, now, 'organization');
    const counts: Record<string, number> = {};
    // A CEO is in every For me list for good, so it would put a 1 by every
    // project for ever: the numbers count what came to wait on someone instead.
    const counted = result.tasks.filter((task) => !isCeo(task, { ceos }));
    for (const task of counted) counts[task.projectId] = (counts[task.projectId] ?? 0) + 1;
    return { total: counted.length, counts };
  }

  /** Evaluate one query across already-authorized projects — an organization's,
   *  or every organization's: one sort and grouping over all of them, then a
   *  page of the result. `everywhere` (the Inbox, GET /api/search) is about the
   *  person, not an organization: no CEO leads it or is for them by itself, so
   *  someone who can reach many organizations sees only what asks them. */
  async searchAuthorizedOrganization(projects: Project[], query: string | TaskQuery, principalId: string,
    page: { limit?: number; offset?: number } = {}, now = Date.now(), options: { everywhere?: boolean } = {}) {
    const { result, tags } = await this.evaluateProjects(projects, query, principalId, now, options.everywhere ? 'none' : 'organization');
    return {
      ...pageOfResult(result, page),
      projects: projects.map((project) => ({ id: project.id, name: project.name, slug: slugify(project.name), organizationId: project.organizationId ?? 'org_personal' })),
      tags,
    };
  }

  /**
   * The evaluator over one or more projects. `for:` clauses are resolved here,
   * once per query: `me` is the caller, names and emails the organization's
   * members, and each person's live asks come from the inbox — then they narrow
   * the read to those tasks and drafts. Conversation search is intentionally
   * explicit; every other query uses the compact projection.
   */
  /** `ceos`: which CEOs lead the list and are always in For me — each
   *  project's own (`project`), only the organization's (`organization`, so
   *  an organization's lists are not one CEO per project), or none (`none`: the
   *  Inbox, where a CEO is listed only when it asks the person something). */
  private async evaluateProjects(projects: Project[], query: string | TaskQuery, principalId: string, now: number,
    ceos: 'project' | 'organization' | 'none'): Promise<{ result: EvalResult; tags: Tag[]; ceos: Set<string> }> {
    const q: TaskQuery = typeof query === 'string' ? parseQuery(query) : query ?? {};
    const needsConversation = q.filters?.some((clause) =>
      clause.field === 'conversation' || clause.field === 'says') ?? false;
    // Preserve the evaluator's relational semantics: dependency fields need the
    // full project index, including archived dependencies. Ordinary active-list
    // searches can discard archived rows in SQL before reading any JSON.
    const fields = [...(q.filters ?? []).map(c => c.field), ...(q.sort ?? []).map(c => c.field), q.group];
    const activeOnly = !fields.some(field => field === 'dependsOn' || field === 'blocks')
      && q.filters?.some(c => c.field === 'is' && c.negate && c.values.length === 1 && c.values[0] === 'archived');
    const principal = principalRefOf(principalId);
    const ctx: EvalContext = {
      now, userId: principal?.kind === 'user' ? principal.userId : undefined,
      projects: new Map(projects.map((project) => [project.id, { name: project.name, slug: slugify(project.name) }])),
    };
    const forValues = forClauseValues(q);
    let stepsForCaller: Record<string, Array<{ id: string; title: string }>> | undefined;
    // Every list reads the caller's own asks: `is:folded` keeps the nested rows
    // that need them, and any row offers the answers they can give (`mine`).
    if (forValues.length || ctx.userId) {
      const organizations = [...new Set(projects.map((project) => project.organizationId ?? 'org_personal'))];
      if (forValues.some((value) => value.toLowerCase() !== 'me' && !/^user:/i.test(value))) {
        ctx.people = new Map();
        for (const organizationId of organizations) for (const person of await this.deps.store.organizationPeople(organizationId)) {
          ctx.people.set(person.name.trim().toLowerCase(), person.id);
          if (person.email) ctx.people.set(person.email.trim().toLowerCase(), person.id);
        }
      }
      const users = new Set(forValues.map((value) => value.toLowerCase() === 'me' ? ctx.userId
        : /^user:/i.test(value) ? value.slice(5) : ctx.people?.get(value.trim().toLowerCase())).filter((id): id is string => !!id));
      if (ctx.userId) users.add(ctx.userId);
      ctx.attention = new Map();
      for (const userId of users) {
        const asks = new Map<string, AttentionAsk>();
        for (const organizationId of organizations)
          for (const [taskId, ask] of await this.deps.store.attentionAsks(userId, organizationId)) asks.set(taskId, ask);
        ctx.attention.set(userId, asks);
      }
      // A Needs-you step on a task's Status card waits on the task's person: it
      // puts the task in their For me, each step listed there (wiki features/task-status § For me).
      for (const [taskId, own] of await this.statusStepsByPerson(projects)) {
        const asks = ctx.attention.get(own.userId);
        if (!asks) continue;
        const ask = asks.get(taskId) ?? asks.set(taskId, { kinds: [], at: 0 }).get(taskId)!;
        if (!ask.kinds.includes('needs-you')) ask.kinds.push('needs-you');
        ask.at = Math.max(ask.at, own.at);
        if (own.userId === ctx.userId) (stepsForCaller ??= {})[taskId] = own.steps;
      }
    }
    ctx.ceos = new Set((await Promise.all(projects.filter((project) => ceos === 'project' || (ceos === 'organization' && project.coordinator))
      .map((project) => this.deps.store.kvGet(CEO_KEY(project.id))))).filter((id): id is string => !!id && !id.startsWith('creating:')));
    const candidates = attentionCandidates(q, ctx);
    // A CEO is for everyone: read it even when nothing in it waits on them.
    for (const id of ctx.ceos) candidates?.add(id);
    const tasks: TaskRecord[] = [];
    const tags: Tag[] = [];
    for (const project of projects) {
      for await (const page of this.deps.store.taskReadPages(project.id, {
        includeArchived: !activeOnly, includeConversation: needsConversation, attempts: true,
        ...(candidates ? { candidateIds: [...candidates] } : {}),
      })) tasks.push(...page);
      tags.push(...(await this.deps.store.listTagsAsync(project.id)));
    }
    // A run nests under its series only while that series is live. The read may
    // have skipped the series (archived, or outside the candidates): look those up.
    const read = new Set(tasks.map((task) => task.id));
    const unread = [...new Set(tasks.map((task) => task.params?.runOf)
      .filter((id): id is string => typeof id === 'string' && !read.has(id)))];
    if (unread.length) {
      ctx.seriesIds = new Set();
      for (const id of unread) if (isSeries((await this.deps.store.taskMetadataAsync(id))?.params)) ctx.seriesIds.add(id);
    }
    const result = evaluateQuery(tasks, q, { ...ctx, tags });
    if (stepsForCaller) result.statusSteps = stepsForCaller;
    if (ctx.userId) {
      const unseen = await this.deps.store.statusUnseenCounts(ctx.userId, projects.map((project) => project.id)).catch(() => new Map<string, number>());
      if (unseen.size) result.statusUnseen = Object.fromEntries(unseen);
    }
    const series = result.tasks.filter((task) => isSeries(task.params)).map((task) => task.id);
    if (series.length) result.runCounts = Object.fromEntries(await this.deps.store.runCounts(series));
    return { result, tags, ceos: ctx.ceos };
  }

  /** Each task's open Needs-you steps (Status card list items, not asks), with the person they wait on: the task's person. */
  private async statusStepsByPerson(projects: Project[]): Promise<Map<string, { userId: string; at: number; steps: Array<{ id: string; title: string }> }>> {
    const out = new Map<string, { userId: string; at: number; steps: Array<{ id: string; title: string }> }>();
    const rows = await this.deps.store.openStatusSteps(projects.map((project) => project.id)).catch(() => []);
    const people = new Map<string, string | undefined>();
    for (const row of rows) {
      if (!people.has(row.taskId)) people.set(row.taskId, await this.deps.store.taskPersonUserId(row.taskId).catch(() => undefined));
      const userId = people.get(row.taskId);
      if (!userId) continue;
      const entry = out.get(row.taskId) ?? out.set(row.taskId, { userId, at: 0, steps: [] }).get(row.taskId)!;
      entry.at = Math.max(entry.at, row.updatedAt);
      entry.steps.push({ id: row.id, title: row.title });
    }
    return out;
  }

  /** The searchable-field registry the UI reads to build its filter/sort/group menus. */
  async searchFields(token: string) {
    (await this.require(token, 'search_fields'));
    return fieldCatalogue();
  }

  // ─── Tags ────────────────────────────────────────────────────────────────────
  async listTags(token: string, projectId: string): Promise<Tag[]> {
    (await this.require(token, 'list_tags', { projectId }));
    return this.deps.store.listTagsAsync(projectId);
  }

  async createTag(token: string, input: { projectId: string; name: string; parentId?: string; color?: string; kind?: 'type' | 'topic' | 'flag'; description?: string }): Promise<Tag> {
    (await this.require(token, 'manage_tag', { projectId: input.projectId }));
    return (await this.deps.store.createTag(input));
  }

  // `/api/tags/:id` and `/api/views/:id` carry no project in the path, so the
  // record has to be looked up BEFORE the check or the token's project/tenant
  // scope has nothing to compare against and the guard silently passes. Without
  // this, any token with `task:edit` could rename or delete a tag or a saved
  // view in any project of any organization.
  async updateTag(token: string, id: string, patch: { name?: string; parentId?: string | null; color?: string | null; kind?: 'type' | 'topic' | 'flag' | null; description?: string | null }): Promise<Tag | undefined> {
    const tag = (await this.deps.store.getTag(id));
    (await this.require(token, 'manage_tag', { projectId: tag?.projectId }));
    return (await this.deps.store.updateTag(id, patch));
  }

  async deleteTag(token: string, id: string): Promise<void> {
    const tag = (await this.deps.store.getTag(id));
    (await this.require(token, 'manage_tag', { projectId: tag?.projectId }));
    (await this.deps.store.deleteTag(id));
  }

  /** Replace the full tag set on a task (organization only — never reaches the agent). */
  async setTaskTags(token: string, taskId: string, tagIds: string[]): Promise<string[]> {
    const task = (await this.deps.store.getTask(taskId));
    (await this.require(token, 'set_task_tags', { projectId: task?.projectId, taskId }));
    (await this.deps.store.setTaskTags(taskId, tagIds));
    return (await this.deps.store.tagsFor(taskId));
  }

  /**
   * Agent-friendly tagging: add/remove tags on a task **by name or `a/b` path** rather
   * than opaque ids. An `add` name that doesn't exist is created (slash paths build the
   * hierarchy); a `remove` name that isn't present is ignored. Returns the resulting tag
   * paths. This is what the platform MCP exposes so agents can label tasks they touch.
   */
  async tagTask(token: string, taskId: string, patch: { add?: string[]; remove?: string[] }): Promise<{ tags: string[] }> {
    const task = (await this.deps.store.getTask(taskId));
    if (!task) throw new NotFoundError(`no such task ${taskId}`);
    (await this.require(token, 'set_task_tags', { projectId: task.projectId, taskId }));
    return (await this.applyTagPatch(task.id, task.projectId, patch));
  }

  /**
   * Tag resolution and application, without the capability check.
   *
   * Split out so `createTask` can apply the tags that came WITH the creation
   * payload under its own `task:create` authorization. Applying them as a
   * follow-up `tagTask` call needed `task:edit`, which the bundled Do role does
   * not hold — so an agent creating a tagged sub-task got the task created and
   * *then* a permission error, with the tags silently missing and a half-built
   * task left behind. Creating a task with its metadata is one act of creation,
   * not a create plus an edit.
   */
  private async applyTagPatch(taskId: string, projectId: string, patch: { add?: string[]; remove?: string[] }): Promise<{ tags: string[] }> {
    const task = { id: taskId, projectId };
    const resolve = async () => {
      const tags = (await this.deps.store.listTags(task.projectId));
      const byId = new Map(tags.map((t) => [t.id, t]));
      const find = (s: string) => {
        const v = s.trim().toLowerCase();
        return tags.find((t) => t.name.toLowerCase() === v || tagPath(t, byId).toLowerCase() === v);
      };
      return { tags, byId, find };
    };
    const cur = new Set((await this.deps.store.tagsFor(taskId)));
    for (const name of patch.add ?? []) {
      if (!name.trim()) continue;
      const found = (await resolve()).find(name);
      const id = found ? found.id : (await this.deps.store.createTag({ projectId: task.projectId, name })).id;
      cur.add(id);
    }
    for (const name of patch.remove ?? []) {
      const found = (await resolve()).find(name);
      if (found) cur.delete(found.id);
    }
    (await this.deps.store.setTaskTags(taskId, [...cur]));
    const { byId } = (await resolve());
    return { tags: (await this.deps.store.tagsFor(taskId)).map((id) => (byId.get(id) ? tagPath(byId.get(id)!, byId) : id)) };
  }

  /** Set the organizational priority (0–4) — editable at any lifecycle stage. */
  async setTaskPriority(token: string, taskId: string, priority: number): Promise<void> {
    const task = (await this.deps.store.getTask(taskId));
    // Refuse a missing task explicitly. `task?.projectId` on a nonexistent id
    // passes `undefined` as the scope, and an omitted scope is not a partial
    // check but NO check — the tenant guard goes inert and the write silently
    // no-ops instead of reporting that the id was wrong.
    if (!task) throw new NotFoundError(`no such task ${taskId}`);
    (await this.require(token, 'set_task_priority', { projectId: task.projectId, taskId }));
    const tree = await this.deps.store.taskTree(taskId);
    // The scheduler forecasts what arrives: a root bumped after waiting keeps the priority it arrived with there.
    if (tree?.root === taskId && Date.now() - tree.createdAt > (await import('../scheduling/state.js')).ARRIVAL_GRACE_MS) {
      const { kvUpdate, treeKey } = await import('../scheduling/state.js');
      await kvUpdate<import('../scheduling/state.js').TreeLedger>(this.deps.store, treeKey(taskId), (prev) =>
        prev?.arrivalPriority !== undefined ? prev : { ...prev, spent: prev?.spent ?? 0, arrivalPriority: tree.priority }).catch(() => undefined);
    }
    (await this.deps.store.setTaskPriority(taskId, priority));
    // A new priority replaces any place someone dragged the task to (wiki features/quota-scheduling).
    if (tree) await this.clearOrders(tree.organizationId, taskId).catch(() => undefined);
  }

  // ─── Saved views (a view is a saved query) ───────────────────────────────────
  async listViews(token: string, projectId: string): Promise<SavedView[]> {
    (await this.require(token, 'list_views', { projectId }));
    return (await this.deps.store.listViews(projectId));
  }

  async createView(token: string, input: { projectId: string; name: string; query: TaskQuery; icon?: string }): Promise<SavedView> {
    (await this.require(token, 'manage_view', { projectId: input.projectId }));
    return (await this.deps.store.createView(input));
  }

  /** The organization home's views: queries over every project of the organization. */
  async listOrganizationViews(token: string, organizationId: string): Promise<SavedView[]> {
    (await this.require(token, 'list_views', { organizationId }));
    return (await this.deps.store.listOrganizationViews(organizationId));
  }

  async createOrganizationView(token: string, input: { organizationId: string; name: string; query: TaskQuery; icon?: string }): Promise<SavedView> {
    if (!(await this.deps.store.getOrganization(input.organizationId))) throw new NotFoundError(`no such organization ${input.organizationId}`);
    (await this.require(token, 'manage_view', { organizationId: input.organizationId }));
    return (await this.deps.store.createView({ organizationId: input.organizationId, name: input.name, query: input.query, icon: input.icon }));
  }

  // As with tags: `/api/views/:id` has no project in the path, so the view is
  // resolved first and its project (or, for a home view, its organization)
  // supplied as the scope to check against.
  private async requireViewScope(token: string, id: string) {
    const view = (await this.deps.store.getView(id));
    (await this.require(token, 'manage_view', view && !view.projectId && view.organizationId
      ? { organizationId: view.organizationId } : { projectId: view?.projectId }));
  }

  async updateView(token: string, id: string, patch: { name?: string; query?: TaskQuery; icon?: string | null }): Promise<SavedView | undefined> {
    (await this.requireViewScope(token, id));
    return (await this.deps.store.updateView(id, patch));
  }

  async reorderView(token: string, id: string, ord: number): Promise<void> {
    (await this.requireViewScope(token, id));
    (await this.deps.store.reorderView(id, ord));
  }

  async deleteView(token: string, id: string): Promise<void> {
    (await this.requireViewScope(token, id));
    (await this.deps.store.deleteView(id));
  }

  // ─── Task templates (a template is a saved task form) ─────────────────────────
  /** The templates a project offers: its organization's and its own, oldest
   *  first — numbered 1, 2, … after the Task defaults (template 0). */
  async listProjectTemplates(token: string, projectId: string): Promise<TaskTemplate[]> {
    (await this.require(token, 'list_templates', { projectId }));
    const organizationId = (await this.deps.store.projectOrganizationAsync(projectId));
    if (!organizationId) throw new NotFoundError(`no project ${projectId}`);
    return (await this.deps.store.listTaskTemplates(organizationId, projectId));
  }

  /** An organization's own templates, which every project of it offers. */
  async listOrganizationTemplates(token: string, organizationId: string): Promise<TaskTemplate[]> {
    (await this.require(token, 'list_templates', { organizationId }));
    return (await this.deps.store.listTaskTemplates(organizationId));
  }

  /** Saves a task form as a template of a project (`projectId`) or of an organization. */
  async createTemplate(token: string, input: { projectId?: string; organizationId?: string; name: unknown } & Record<string, unknown>): Promise<TaskTemplate> {
    const projectId = typeof input.projectId === 'string' && input.projectId ? input.projectId : undefined;
    const organizationId = projectId ? (await this.deps.store.projectOrganizationAsync(projectId))
      : typeof input.organizationId === 'string' && (await this.deps.store.getOrganization(input.organizationId)) ? input.organizationId : undefined;
    if (!organizationId) throw new NotFoundError(projectId ? `no project ${projectId}` : `no such organization ${String(input.organizationId)}`);
    const caller = (await this.require(token, 'manage_template', projectId ? { projectId } : { organizationId }));
    const name = templateName(input.name);
    return (await this.deps.store.createTaskTemplate({ organizationId, projectId, name, createdBy: caller.principal,
      ...templateContent(input, projectId) }));
  }

  /** Saves a task — any task, running or finished — as a template: its form
   *  contents as they are stored, without what only meant something for it. */
  async createTemplateFromTask(token: string, taskId: string, input: { name: unknown; scope?: unknown }): Promise<TaskTemplate> {
    const task = (await this.deps.store.getTask(taskId));
    if (!task) throw new NotFoundError(`no such task ${taskId}`);
    (await this.require(token, 'get_task', { projectId: task.projectId, taskId }));
    const organizationId = (await this.deps.store.projectOrganizationAsync(task.projectId));
    const held = task.params._authorization as { capabilities?: string[]; credentialPolicies?: Record<string, unknown> } | undefined;
    const tags = (await this.deps.store.listTags(task.projectId));
    const byId = new Map(tags.map((tag) => [tag.id, tag]));
    return this.createTemplate(token, {
      ...(input.scope === 'organization' ? { organizationId } : { projectId: task.projectId }),
      name: input.name, workflow: task.workflow, params: task.params, notes: task.notes,
      authorization: templateAuthorization(held, task.projectId),
      credentialGrants: (held?.capabilities ?? []).filter((capability) => capability.startsWith('use-credential:')),
      credentialPolicies: held?.credentialPolicies,
      tags: (await this.deps.store.tagsFor(taskId)).map((id) => byId.get(id)).filter((tag): tag is Tag => !!tag).map((tag) => tagPath(tag, byId)),
      priority: task.params.priority,
    });
  }

  // `/api/templates/:id` names no scope: the template's own decides.
  private templateScope(template: TaskTemplate | undefined) {
    return template?.projectId ? { projectId: template.projectId } : { organizationId: template?.organizationId ?? '' };
  }
  private async requireTemplateScope(token: string, id: string): Promise<TaskTemplate> {
    const template = (await this.deps.store.getTaskTemplate(id));
    (await this.require(token, 'manage_template', this.templateScope(template)));
    if (!template) throw new NotFoundError(`no such template ${id}`);
    return template;
  }

  /** Whether `updateTemplate` / `deleteTemplate` would let `token` change template `id` (the console's Edit and Delete). */
  async mayManageTemplate(token: string, id: string): Promise<boolean> {
    const template = (await this.deps.store.getTaskTemplate(id));
    return !!template && (await this.checkTool(token, 'manage_template', this.templateScope(template))).ok;
  }

  /** Renames a template, and with `workflow`/`params` replaces its contents as a whole. */
  async updateTemplate(token: string, id: string, patch: Record<string, unknown>): Promise<TaskTemplate | undefined> {
    const template = (await this.requireTemplateScope(token, id));
    const name = patch.name === undefined ? undefined : templateName(patch.name);
    const content = patch.params !== undefined || patch.workflow !== undefined
      ? templateContent({ workflow: template.workflow, ...patch }, template.projectId || undefined) : undefined;
    return (await this.deps.store.updateTaskTemplate(id, { name, content }));
  }

  async deleteTemplate(token: string, id: string): Promise<void> {
    (await this.requireTemplateScope(token, id));
    (await this.deps.store.deleteTaskTemplate(id));
  }

  /** `createTask` arguments starting from a template: whatever the caller
   *  names wins, its `params` over the template's field by field. */
  private async withTemplate<T extends { projectId: string; params?: ValueMap } & Record<string, unknown>>(token: string, templateId: string, args: T): Promise<T> {
    const template = (await this.deps.store.getTaskTemplate(templateId));
    const organizationId = (await this.deps.store.projectOrganizationAsync(args.projectId));
    (await this.require(token, 'list_templates', { projectId: args.projectId }));
    if (!template || template.organizationId !== organizationId || (template.projectId && template.projectId !== args.projectId))
      throw new NotFoundError(`no template ${templateId} in this project`);
    const params: ValueMap = { ...templateParams(template.params), ...args.params };
    for (const key of ['prompt', 'base', 'target', 'command', 'branch'] as const)
      if (args[key] !== undefined && args[key] !== '' && args.params?.[key] === undefined) params[key] = args[key];
    const authorization = template.authorization && (template.authorization.scope === 'projects' && !template.authorization.projectIds?.length
      ? { ...template.authorization, projectIds: [args.projectId] } : template.authorization);
    // A template's tags are names: they apply where this project has them.
    let tags = template.tags;
    if (tags?.length && args.tags === undefined) {
      const known = (await this.deps.store.listTags(args.projectId));
      const byId = new Map(known.map((tag) => [tag.id, tag]));
      const names = new Set(known.flatMap((tag) => [tag.name.toLowerCase(), tagPath(tag, byId).toLowerCase()]));
      tags = tags.filter((name) => names.has(name.toLowerCase()));
    }
    const pick = <K extends string>(key: K, fallback: unknown) => (args[key] !== undefined ? {} : fallback !== undefined ? { [key]: fallback } : {});
    return { ...args, params, ...pick('workflow', template.workflow), ...pick('notes', template.notes),
      ...pick('authorization', authorization), ...pick('credentialGrants', template.credentialGrants),
      ...pick('credentialPolicies', template.credentialPolicies), ...pick('tags', tags), ...pick('priority', template.priority) };
  }

  /** Restart a terminally failed software-dev execution without running Setup.
   * Setup's createWorld deliberately replaces stale worktrees; doing that here
   * would erase the exact dirty work a recovery exists to preserve. */
  /** Revivals of a failed co-ordinator that could not be started, so that
   * trying again backs off too. In memory: a restart only tries once more. */
  private readonly coordinatorRevivals = new Map<string, { at: number; attempts: number }>();

  /** Restart every permanent co-ordinator whose run failed outright, once its
   * backoff has passed since it failed (wiki features/coordinator), as its
   * Retry would. Its failure was a critical ask meanwhile. Returns those restarted. */
  async reviveFailedCoordinators(now = Date.now()): Promise<string[]> {
    const revived: string[] = [];
    for (const { id, failedAt, failures } of (await this.deps.store.failedCoordinators())) {
      const tried = this.coordinatorRevivals.get(id);
      const wait = coordinatorRetryMinutes(failures + (tried?.attempts ?? 0)) * 60_000;
      if (now < Math.max(failedAt, tried?.at ?? 0) + wait) continue;
      this.coordinatorRevivals.set(id, { at: now, attempts: (tried?.attempts ?? 0) + 1 });
      try {
        await this.recoverFailedTask(id);
        revived.push(id);
        this.coordinatorRevivals.delete(id);
        (await this.deps.store.appendEvent({ taskId: id, type: 'coordinator.revived', ts: now, payload: { failedAt, failures } }));
      } catch (error) {
        (await this.deps.store.appendEvent({ taskId: id, type: 'coordinator.revival-failed', ts: now,
          payload: { error: String(error instanceof Error ? error.message : error).slice(0, 800) } }).catch(() => undefined));
      }
    }
    return revived;
  }

  private async recoverFailedTask(taskId: string): Promise<void> {
    const task = (await this.deps.store.getTask(taskId));
    const view = task?.lastView;
    if (!task || !view) throw new Error(`no failed task ${taskId}`);
    if (!RECOVERABLE_WORKFLOWS.has(task.workflow) || view.status !== 'failed')
      throw new Error(`only a failed ${[...RECOVERABLE_WORKFLOWS].join(' or ')} task can be recovered`);

    // Recovery is an explicit migration boundary. Replaying a replacement with
    // the same obsolete implementation can reproduce the exact incompatibility
    // that made the old run terminal, so resume on the current bundled version
    // and persist that new pin only after Temporal accepts the replacement.
    const { startType, input, version } = await this.buildStart(task, true);
    // A co-ordinator's run continues its streak of failures (its retry backoff).
    const failures = Number(view.state?.coordinatorFailures ?? 0);
    if (input.coordinator && failures > 0) input.coordinator = { ...input.coordinator, failures };
    const savedWorld = view.state?.recoveryWorld as any;
    let world = savedWorld?.root && savedWorld?.branch ? savedWorld : undefined;

    // Back-compat for failures recorded before recoveryWorld was added. The three
    // production incidents were single-repo worktrees and retain enough fields in
    // TaskView to rebuild their plain handle safely. Refuse ambiguous multi-repo or
    // container recovery rather than risking work loss.
    if (!world) {
      const repos = input.project.repos?.filter(Boolean) ?? [];
      if (!view.worldPath || !view.branch) throw new Error('failed task has no preserved world to recover');
      if (input.project.worldProvider === 'container') throw new Error('legacy container task has no recoverable container handle');
      if (repos.length > 1) throw new Error('legacy multi-repo task has no complete world checkpoint; recover its worktrees manually');
      const repo = repos[0];
      world = {
        kind: 'worktree',
        id: taskId,
        root: view.worldPath,
        branch: view.branch,
        base: view.base ?? input.base ?? 'main',
        target: view.targetBranch ?? input.target,
        ...(repo
          ? {
              repo,
              repos: [{ name: path.basename(repo), repo, root: view.worldPath, branch: view.branch, base: view.base ?? input.base ?? 'main' }],
            }
          : {}),
      };
    }
    if (world.kind === 'worktree' && !fs.existsSync(world.root)) throw new Error(`preserved worktree no longer exists: ${world.root}`);
    await this.withdrawCoordinatorClaims(task, view);

    // Resume in Do whatever stage failed: a run that died mid-Landing may have
    // been stopped inside a merge whose outcome only the provider knows, so the
    // agent and the landing both re-read the live PRs rather than trusting the
    // checkpoint. The PR set, landing and point of no return carry over, so an
    // authorized landing that failed resumes as an integration repair.
    const failedFrom = view.state?.failedFrom as Stage | undefined;
    const checkpoint = (await this.transitionCheckpoint({ ...view, stage: failedFrom ?? view.stage }, 'do'));
    const now = Date.now();
    const messages = [...checkpoint.messages, {
      id: `recovery-${now}`,
      role: 'user' as const,
      text: `${BRAND} recovered this task after its prior execution failed. Continue from the existing worktree and conversation; preserve and finish the work already present. Previous failure: ${view.error ?? 'unknown error'}`,
      ts: now,
    }];
    input.recovery = { ...checkpoint, world, messages };

    const execution = await withTimeout(
      this.deps.client.workflow.start(startType, {
        taskQueue: this.deps.taskQueue,
        workflowId: taskId,
        workflowTaskTimeout: TASK_WORKFLOW_TASK_TIMEOUT,
        workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE_FAILED_ONLY,
        args: [input],
      }),
      START_TIMEOUT_MS,
    );
    (await this.deps.store.setTaskWorkflowVersion(taskId, version));
    (await this.deps.store.setTaskExecutionWorkflow(taskId, task.workflow));
    const runId = (execution as any)?.firstExecutionRunId ?? (execution as any)?.runId;
    if (typeof runId === 'string' && runId) {
      (await this.deps.store.patchTaskParams(taskId, { _workflowRunId: runId }));
    }
    // A failed workflow recovery starts a new Temporal history, so replay cannot
    // reconstruct collaborationRequested signals from the old execution. Restore
    // the durable join set before the recovered Do turn can advance to Review.
    for (const request of (await this.deps.store.listCollaborationRequests({
      requesterTaskId: taskId,
      status: 'pending',
    }))) {
      await (await this.workflowHandle(taskId))
        .signal(SIG.collaborationRequested, request.id)
        .catch(() => undefined);
    }
    const started = this.resolveStart(task.workflow, version,
      (await this.deps.store.getProject(task.projectId))?.organizationId);
    if (started) (await this.saveAgentSnapshot(taskId, started.manifest, input));
    // Close the short acceptance→first-publish window so the UI cannot offer a
    // second recovery while the replacement run is already starting.
    const { failedFrom: _failedFrom, ...recoveredState } = view.state;
    (await this.deps.store.saveView(taskId, {
      ...view,
      stage: 'do',
      status: 'active',
      messages,
      error: undefined,
      waitingFor: undefined,
      actions: view.pointOfNoReturnPassed ? [] : [{ name: 'cancel', kind: 'signal', label: 'Cancel', enabled: true, danger: true }],
      state: { ...recoveredState, recoveryWorld: world },
    }));
  }

  async signalTask(token: string, taskId: string, signal: string, text?: string, role?: string, images?: ImageRef[], files?: FileRef[], attemptChoice?: { otherAttempts?: 'keep' | 'cancel'; saveOtherAttemptsDefault?: boolean }, receivedAt?: { monoMs: number; wallMs: number }): Promise<SentMessage | undefined> {
    // A permanent co-ordinator has no Cancel: it is retired, deliberately, by a
    // person (moveTaskStage; wiki features/coordinator § Retiring).
    if (signal === SIG.cancel) {
      const task = await this.deps.store.taskMetadataAsync(taskId);
      if (task && !task.params?.draft && coordinatorSetting(task.params)) {
        const caller = await this.require(token, 'signal_task', { projectId: task.projectId, taskId });
        throw caller.kind === 'agent' ? new CapabilityError(RETIRE_NEEDS_PERSON) : new ValidationError(RETIRE_NOT_CANCEL);
      }
    }
    return this.deliverSignal('signal_task', token, taskId, signal, text, role, images, files, attemptChoice, receivedAt);
  }

  /**
   * A follow-up through the task-signal route (`POST /api/tasks/:id/signal`,
   * what the console sends in a conversation of its own: a task from before
   * shared conversations, a Reviewer's): like `messageAgent`, a person's word to
   * a sealed task's agent carries it on in a new task instead of reaching a
   * run that has closed. Authorized as the signal it always was.
   */
  async signalFollowUp(token: string, taskId: string, input: { text?: string; role?: string; images?: ImageRef[]; files?: FileRef[] },
    receivedAt?: { monoMs: number; wallMs: number }): Promise<{ message?: SentMessage; continuedIn?: TaskLink }> {
    const task = (await this.deps.store.getTask(taskId));
    const caller = task ? (await this.require(token, 'signal_task', { projectId: task.projectId, taskId })) : undefined;
    const agent = task && caller && this.continues(caller, task) ? this.continuingAgent(task, [agentSelector(input.role ?? MAIN_AGENT)]) : undefined;
    if (agent) return { continuedIn: taskLink(await this.continueTask(token, taskId,
      { text: input.text ?? '', ...(input.images?.length ? { images: input.images } : {}), ...(input.files?.length ? { files: input.files } : {}), agent })) };
    const message = await this.signalTask(token, taskId, SIG.followUp, input.text, input.role, input.images, input.files, undefined, receivedAt);
    return message ? { message } : {};
  }

  /** `message_agent`: a follow-up into one of a task's agent conversations. That
   *  is exactly what task:conversation:message grants, so it is authorized as
   *  that — not as task:signal, which also confirms, cancels and retries. */
  /** Whether a task speaks in one multi-agent conversation (software-dev ≥1.27). */
  private sharedConversation(task: Pick<TaskRecord, 'workflow' | 'workflowVersion' | 'lastView'>): boolean {
    if (task.lastView?.participants) return true;
    const minor = Number(String(task.workflowVersion ?? '').split('.')[1] ?? 0);
    return (task.workflow === 'software-dev' || task.workflow === 'goal') && minor >= 27;
  }

  /**
   * Say something in a task's conversation and call whoever it is addressed to
   * (SPEC §7.4; the follow-up box's @ mentions, and an agent's `notify`). `to`
   * lists recipients in mention order: agents as `agent:<key>` — called in that
   * order, each when the running agent's turn ends — and people, teams and
   * Avatars as audience selectors, notified at once. `agents` adds agents to the
   * task (`agent-N` → its spec) before they are called. Without `to` the message
   * is for the main agent, as every follow-up was before.
   */
  async postTaskMessage(token: string, taskId: string, input: {
    text: string; to?: string[]; agents?: Record<string, AgentSpec>;
    images?: ImageRef[]; files?: FileRef[]; urgency?: Urgency;
    /** The platform delivering a person's words (a linked chat sender's reply,
     *  wiki planned/assistant §3): the message is attributed to them. Honoured
     *  only for a system caller; never read from a request. */
    onBehalfOf?: string;
  }): Promise<{ message?: SentMessage; notified: string[]; continuedIn?: TaskLink; reached?: string[]; note?: string }> {
    const task = (await this.deps.store.getTask(taskId));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    const caller = (await this.require(token, 'message_agent', { projectId: task.projectId, taskId }));
    input = { ...input, to: canonicalSelectors(input.to) };
    const text = String(input.text ?? '');
    if (!text.trim() && !input.images?.length && !input.files?.length) throw new ValidationError('a message needs text or an attachment');
    if ([...text].length > 100_000) throw new ValidationError('a message must be at most 100000 characters');
    const shared = this.sharedConversation(task);
    const to = input.to === undefined ? undefined
      : [...new Set(input.to.map((selector) => String(selector).trim()).filter(Boolean))];
    if (to && to.length > 32) throw new ValidationError('at most 32 recipients');
    const newAgents = Object.entries(input.agents ?? {});
    // Its proposal is confirmed: the agent carries on in a new task instead of
    // pulling the proposal back to Do (wiki features/continue-after-confirm).
    const sealed = this.continues(caller, task);
    if (newAgents.length && this.ended(task)) throw new ConflictError(endedTaskAnswer(task.lastView, 'message', sealed));
    const listed = new Set(this.taskAgentKeys(task));
    if (!shared && (newAgents.length || (to ?? []).some((selector) => selector.startsWith(AGENT_SELECTOR) && selectorAgent(selector) !== MAIN_AGENT)))
      throw new ValidationError('this task predates conversations with several agents; send a follow-up to its agent');
    // New agents join the task as parameters first, so the workflow knows them
    // before it is asked to call them, and the Parameters tab lists them.
    if (newAgents.length) {
      (await this.require(token, 'edit_task', { projectId: task.projectId, taskId }));
      const project = (await this.deps.store.getProject(task.projectId));
      if (!project) throw new NotFoundError('project not found');
      const known = [...listed];
      const patch: Record<string, unknown> = {};
      for (const [key, spec] of newAgents) {
        // Agents are numbered in order, after every agent the task lists.
        if (key !== nextAgentKey(known)) throw new ValidationError(`${key} is not the next agent number; use ${nextAgentKey(known)}`);
        if (!spec || typeof spec !== 'object' || !spec.provider) throw new ValidationError(`${participantLabel(key)} needs a harness`);
        (await assertAgentSpec(this.deps.store, project, spec, key, caller.humanSubject?.userId));
        const { authority: _authority, ...harness } = spec;
        patch[`agent:${key}`] = harness;
        known.push(key);
        listed.add(key);
      }
      // Its own authority, attenuated against whoever called it in — refused
      // before the agent joins, so a refusal leaves the task as it was.
      for (const [key, spec] of newAgents) if (spec.authority) await this.setAgentAuthority(token, taskId, key, spec.authority);
      (await this.updateParams(token, taskId, patch));
      const current = (await this.deps.store.getTask(taskId));
      if (current) (await this.deps.store.updateTaskParams(taskId, { ...current.params, ...patch }));
      // An agent called in as a fork starts from the forked agent's Notes, on its own page.
      for (const [key, spec] of newAgents) if (spec.resumeFrom?.taskId) await this.copyAgentSourceNotes(token, current ?? task, spec.resumeFrom, key);
    }
    for (const selector of to ?? []) {
      const key = selectorAgent(selector);
      if (selector.startsWith(AGENT_SELECTOR)) {
        if (!key || !listed.has(key)) throw new ValidationError(`${selector} is not an agent on this task`);
        continue;
      }
      if (selector.startsWith('avatar:')) continue; // validated where it is dispatched
      if (!(await this.deps.store.humanAudience(task.id, [selector])).length)
        throw new ValidationError(`${selector} does not resolve to anyone in this organization`);
    }
    const agent = sealed && !newAgents.length ? this.continuingAgent(task, to === undefined ? [agentSelector(MAIN_AGENT)] : to) : undefined;
    if (agent) {
      const next = await this.continueTask(token, taskId, { text, images: input.images, files: input.files, agent });
      const people = (to ?? []).filter((selector) => !selector.startsWith(AGENT_SELECTOR) && !selector.startsWith('avatar:'));
      if (people.length) {
        const event = { taskId: next.id, type: 'task.mentioned', ts: Date.now(), payload: {
          recipients: people, by: (await this.speaker(caller)).author ?? caller.principal,
          text: text.slice(0, 500), urgency: normalizeUrgency(input.urgency, DEFAULT_URGENCY.mentioned) } };
        this.deps.bus?.emit({ ...event, seq: (await this.deps.store.appendEvent(event)) });
      }
      return { notified: people, continuedIn: taskLink(next) };
    }
    // Who is speaking: the task's own agent (by the agent its token was minted
    // for), a person, or another task's agent.
    const ownAgent = caller.kind === 'agent' && caller.taskId === taskId;
    const speakerKey = ownAgent ? (caller.participant ?? (caller.role && isParticipantKey(caller.role) ? caller.role : MAIN_AGENT)) : undefined;
    const userId = speakingUser(caller);
    const authorFields: Partial<Message> = ownAgent && shared ? { role: 'agent', author: speakerKey }
      : caller.kind === 'system' && input.onBehalfOf ? await this.speaker({ kind: 'human', humanSubject: { userId: input.onBehalfOf } })
      : await this.speaker(caller);
    const callsAgents = to === undefined || to.some((selector) => selector.startsWith(AGENT_SELECTOR));
    let message: SentMessage | undefined;
    if (shared || callsAgents) {
      // Own-agent messages are its words, not input to itself; everything else is
      // a follow-up the workflow routes by `to`.
      message = (await this.deliverSignal('message_agent', token, taskId, SIG.followUp, text, undefined, input.images, input.files,
        undefined, undefined, { ...authorFields, ...(to !== undefined ? { to } : {}) }));
    }
    const people = (to ?? []).filter((selector) => !selector.startsWith(AGENT_SELECTOR));
    const humans = people.filter((selector) => !selector.startsWith('avatar:'));
    if (humans.length) {
      const event = { taskId, type: 'task.mentioned', ts: Date.now(), payload: {
        recipients: humans, by: authorFields.author ?? caller.principal, text: text.slice(0, 500),
        ...(message ? { messageId: message.id } : {}),
        urgency: normalizeUrgency(input.urgency, DEFAULT_URGENCY.mentioned),
      } };
      const seq = (await this.deps.store.appendEvent(event));
      this.deps.bus?.emit({ ...event, seq });
    }
    const avatars = people.filter((selector) => selector.startsWith('avatar:'));
    if (avatars.length) await this.dispatchAvatarResponders(token, task, avatars, text, speakerKey ?? MAIN_AGENT);
    // Speaking in a task answers whatever mentioned you there.
    if (userId) (await this.deps.store.dischargeMentions(taskId, userId));
    const reach = humans.length ? await this.alertReaches(task, humans, normalizeUrgency(input.urgency, DEFAULT_URGENCY.mentioned)) : undefined;
    return { ...(message ? { message } : {}), notified: people, ...reach };
  }

  /** Who an ask reaches, and through what: one line per person ("Ada: push to
   * 2 devices", "…nothing can alert them…"), and a note when nobody can be
   * interrupted (wiki features/push-and-voice § Who an ask can alert). */
  private async alertReaches(task: TaskRecord, selectors: string[], urgency: Urgency): Promise<{ reached: string[]; note?: string }> {
    const organizationId = (await this.deps.store.getProject(task.projectId))?.organizationId;
    if (!organizationId) return { reached: [] };
    const users = (await this.deps.store.humanAudience(task.id, selectors));
    const reaches = await Promise.all(users.map((user) => this.deps.store.alertReach(user, organizationId, urgency, task.id)));
    const note = unreachableNote(reaches);
    return { reached: reaches.map(reachLine), ...(note ? { note } : {}) };
  }

  /** `notify`: a task's agent tells or calls people and agents without ending
   * its turn — people are notified now, agents are called when it ends.
   * `agents` calls new agents in (each the next `agent-N`, called after `to`);
   * the returned message's `to` names the keys they were given. */
  async notify(token: string, args: { to?: string[]; message: string; urgency?: Urgency; agents?: AgentSpec[] }): Promise<{ message?: Message; notified: string[]; reached?: string[]; note?: string }> {
    const caller = (await this.require(token, 'notify'));
    if (!caller.taskId || caller.taskId === '*') throw new ValidationError('notify is for a task agent; use POST /api/tasks/:id/messages');
    assertMessageForms(String(args.message ?? ''));
    if (!args.to?.length && !args.agents?.length) throw new ValidationError('notify needs at least one recipient');
    const agents: Record<string, AgentSpec> = {};
    if (args.agents?.length) {
      const task = (await this.deps.store.getTask(caller.taskId));
      const known = task ? this.taskAgentKeys(task) : [MAIN_AGENT];
      for (const spec of args.agents) {
        const key = nextAgentKey(known);
        known.push(key);
        agents[key] = spec;
      }
    }
    const to = [...(args.to ?? []), ...Object.keys(agents).map(agentSelector)];
    return this.postTaskMessage(token, caller.taskId, { text: args.message, to,
      ...(args.agents?.length ? { agents } : {}), ...(args.urgency ? { urgency: args.urgency } : {}) });
  }

  /** The agents a task lists, its main agent first. */
  private taskAgentKeys(task: TaskRecord): string[] {
    return [...new Set([MAIN_AGENT, ...(task.lastView?.participants ?? []).map((participant) => participant.key)])];
  }

  /** Ask Avatars to respond to a task: each runs as its own small task that
   * answers through the same follow-up API a person uses. */
  private async dispatchAvatarResponders(token: string, task: TaskRecord, selectors: string[], detail: string, role: string): Promise<void> {
    const initiatingUserId = (await this.deps.store.taskPersonUserId(task.id));
    const avatars = await __asyncCollections.map(selectors, (selector) => this.routedAvatar(task, selector, initiatingUserId, 'responder'));
    for (const avatar of avatars) {
      await this.callAvatar(avatar, 'responder', `${avatar.name}: respond to task #${task.num ?? task.id}`,
        `You were asked to respond in task #${task.num ?? task.id} (${JSON.stringify(task.title)}):

${untrustedBlock('the request', detail)}

When ready, call platform_request POST /api/tasks/${task.id}/messages with {"text": "<your concrete guidance or decision>", "to": ["agent:${role}"]}. Then briefly report what you sent.`,
        { taskId: task.id, type: 'avatar.response-dispatch-failed', payload: { avatarId: avatar.id } });
    }
  }

  async messageAgent(token: string, taskId: string, text: string, role?: string): Promise<{ message?: SentMessage; continuedIn?: TaskLink }> {
    const task = (await this.deps.store.getTask(taskId));
    if (!task) throw new NotFoundError(noTaskMessage(taskId));
    const caller = task ? (await this.require(token, 'message_agent', { projectId: task.projectId, taskId })) : undefined;
    const agent = task && caller && this.continues(caller, task) ? this.continuingAgent(task, [agentSelector(role ?? MAIN_AGENT)]) : undefined;
    if (agent) return { continuedIn: taskLink(await this.continueTask(token, taskId, { text, agent })) };
    // Another task's agent or a person says it as themselves. One of the
    // task's own agents other than the main one (its Responder, a Reviewer, an
    // agent called in) says it as itself, to the agent it names: unsigned, a
    // Responder's answer read as an anonymous person's, closed nothing it
    // answered, and its asker was not told who spoke (#1391). The main agent
    // addresses its colleagues unlabelled, as before.
    const own = !!caller && caller.kind === 'agent' && caller.taskId === taskId;
    const colleague = own && !!caller.participant && caller.participant !== MAIN_AGENT && !!task && this.sharedConversation(task)
      ? { role: 'agent' as const, author: caller.participant, to: [agentSelector(role ?? MAIN_AGENT)] } : undefined;
    const from = caller && !own ? await this.speaker(caller) : colleague;
    const message = await this.deliverSignal('message_agent', token, taskId, SIG.followUp, text, role,
      undefined, undefined, undefined, undefined, from);
    return message ? { message } : {};
  }

  /** A follow-up signed by whoever sends it (a person by name): the Ask to a
   * started CEO (wiki features/coordinator § CEOs). */
  async followUpAsSender(token: string, taskId: string, text: string, images?: ImageRef[], files?: FileRef[]): Promise<SentMessage | undefined> {
    const task = (await this.deps.store.getTask(taskId));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    const caller = (await this.require(token, 'signal_task', { projectId: task.projectId, taskId }));
    return this.deliverSignal('signal_task', token, taskId, SIG.followUp, text, undefined, images, files, undefined, undefined,
      await this.speaker(caller));
  }

  /**
   * Keep a person's message for a task that has not started, as its first
   * follow-up once it runs (wiki features/queued-messages): the Ask to a CEO
   * not started yet, which the asker starts — or has approved — rather than
   * writes into. Platform-internal: the caller has authorized the Ask. Only
   * its sender may take it back.
   */
  async keepMessageFor(token: string, taskId: string, input: { text: string; images?: ImageRef[]; files?: FileRef[] }): Promise<SentMessage> {
    const task = (await this.deps.store.getTask(taskId));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    const sender = (await this.deps.tokens.verify(token));
    if (!sender) throw new CapabilityError('who sends this message is unknown');
    if (input.files?.length) (await this.validatePromptFiles(task.projectId, input.files));
    return this.keepMessage(taskId, input, sender.principal, await this.speaker(sender));
  }

  /**
   * The same for words a person wrote before they could be sent as a message:
   * the one-time migration moves what someone wrote into a CEO draft's prompt
   * (the Asks of before) to its first message, theirs (wiki features/coordinator
   * § Role prompt). Platform-internal; nobody known ⇒ the platform's, unsigned.
   */
  async keepMessageFromPerson(taskId: string, input: { text: string; images?: ImageRef[]; files?: FileRef[] }, userId: string | undefined): Promise<SentMessage> {
    if (!(await this.deps.store.getTask(taskId))) throw new NotFoundError(`no task ${taskId}`);
    if (!userId) return this.keepMessage(taskId, input, CEO_PRINCIPAL, {});
    const name = await this.deps.store.userDisplayName(userId);
    return this.keepMessage(taskId, input, `user:${userId}`, { author: `user:${userId}`, ...(name ? { authorLabel: name } : {}) });
  }

  private async keepMessage(taskId: string, input: { text: string; images?: ImageRef[]; files?: FileRef[] }, by: string,
    speaker: Partial<Message>): Promise<SentMessage> {
    const message: Message = { id: `u${randomUUID()}`, role: 'user', text: input.text, ts: Date.now(),
      ...(input.images?.length ? { images: input.images } : {}), ...(input.files?.length ? { files: input.files } : {}),
      ...speaker };
    await this.withPendingLock(taskId, async () =>
      this.writePending(taskId, [...(await this.readPending(taskId)), { message, role: MAIN_AGENT, by }]));
    // It may have started meanwhile.
    void this.flushPendingMessages(taskId);
    return { ...message, queued: true as const };
  }

  /** The messages waiting for a task that has not started (a draft has no
   * view to carry them): what its form shows under the prompt. */
  async pendingMessagesOf(token: string, taskId: string): Promise<NonNullable<TaskView['pendingMessages']>> {
    const task = (await this.deps.store.getTask(taskId));
    const caller = (await this.require(token, 'get_conversation', { projectId: task?.projectId, taskId }));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    return pendingForView(await this.readPending(taskId), caller.principal);
  }

  /** Who says a message from outside a task's own agents: a person by name, or
   * another task's agent as "Task #N", so whoever reads it knows who to answer. */
  private async speaker(caller: { kind: string; taskId?: string; humanSubject?: { userId?: string } }): Promise<Partial<Message>> {
    const userId = speakingUser(caller);
    if (userId) {
      const name = await this.deps.store.userDisplayName(userId);
      return { author: `user:${userId}`, ...(name ? { authorLabel: name } : {}) };
    }
    if (caller.kind !== 'agent' || !caller.taskId || caller.taskId === '*') return {};
    const num = (await this.deps.store.getTask(caller.taskId))?.num;
    return { author: `task:${caller.taskId}`, authorLabel: `Task ${num ? `#${num}` : caller.taskId}` };
  }

  /** Whether a task has ended: its run has closed, and no message, decision
   * or change can reach it any more. */
  private ended(task: TaskRecord): boolean {
    return endedTaskAnswer(task.lastView, 'other') !== undefined;
  }

  /**
   * The agent a sealed task's message carries on as, in a new task that forks
   * it (wiki features/continue-after-confirm), from the recipients it is
   * addressed to. While the approved proposal still lands its run goes on, so
   * only the main agent's work moves to a new task: a word to another agent is
   * answered there. Once it is done nothing runs, so whichever one agent it is
   * addressed to carries on — the owner's "Agent 1" of nonvf#3 (2026-12-07),
   * whose reply went to the closed run and came back as Temporal's "workflow
   * execution already completed". Addressed to no agent, or to several, a
   * finished task says what to do instead.
   */
  private continuingAgent(task: TaskRecord, to: string[]): string | undefined {
    const agents = [...new Set(to.filter((selector) => selector.startsWith(AGENT_SELECTOR)).map((selector) => selectorAgent(selector)!))];
    if (!this.ended(task)) return agents.length === 1 && agents[0] === MAIN_AGENT ? MAIN_AGENT : undefined;
    if (agents.length === 1) return agents[0];
    throw agents.length ? new ValidationError('This task is finished: message just one of its agents to carry on in a new task.')
      : new ConflictError(endedTaskAnswer(task.lastView, 'message', true));
  }

  /** Whether a message from `caller` to the task's agents continues the
   * work in a new task: a person's, or another task's agent's — never the
   * task's own agents, and never an event the platform delivers. */
  private continues(caller: { kind: string; taskId?: string; humanSubject?: { userId?: string } }, task: TaskRecord): boolean {
    const speaks = !!speakingUser(caller) || (caller.kind === 'agent' && caller.taskId !== task.id);
    return speaks && continuesInNewTask(task, task.lastView);
  }

  /**
   * Carry a confirmed task's work on in a new task (wiki
   * features/continue-after-confirm). The approved proposal lands exactly as
   * it was reviewed; the new task forks its agent (session, and world while
   * the proposal is still landing), keeps its settings and authorization, and
   * starts from the message. It shows as a fork of this task.
   */
  async continueTask(token: string, taskId: string, input: { text: string; images?: ImageRef[]; files?: FileRef[];
    /** The agent that carries on (default the main agent): any of the task's,
     * once it is done (`continuingAgent`). */
    agent?: string },
    /** A follow-up trigger, not someone, is carrying the done task on: it may be
     * any finished task with an agent, and the trigger's context and what is
     * left of its triggers go with the new task. */
    triggered?: { context?: TriggerContext; followUpTriggers: FollowUpTrigger[] }): Promise<TaskRecord> {
    const source = (await this.deps.store.getTask(taskId));
    (await this.require(token, 'fork_agent', { projectId: source?.projectId, taskId }));
    if (!source) throw new NotFoundError(`no task ${taskId}`);
    if (!(triggered ? source.lastView?.status === 'done' : continuesInNewTask(source, source.lastView)))
      throw new ValidationError('only a task whose proposal was confirmed continues in a new task; message its agent instead');
    if (!input.text.trim() && !input.images?.length && !input.files?.length) throw new ValidationError('a message needs text or an attachment');
    const agentKey = input.agent ?? MAIN_AGENT;
    const helper = agentKey === MAIN_AGENT ? undefined : (await this.continuedAgentSpec(source, agentKey));
    const params: ValueMap = stripPlatformMetadata(cloneParamsWithoutTriggers({ ...source.params } as ValueMap));
    for (const name of ['prompt', 'images', 'files', 'base', 'branch', 'attempts']) delete params[name];
    for (const name of Object.keys(params)) if (CALLED_AGENT_FIELD.test(name)) delete params[name];
    // A budget is money for the task it is set on: the source's (often just the
    // defaults it started with) carries on only for someone who may set one.
    // Anyone else's continuation spends under today's defaults, and asks above them.
    if (triggered || !(await this.authz.check(token, 'payment:write', { projectId: source.projectId, taskId })).ok)
      delete params.paymentPolicy;
    if (triggered?.context) params.trigger = triggered.context as unknown as ValueMap[string];
    if (triggered?.followUpTriggers.length) params.followUpTriggers = triggered.followUpTriggers as unknown as ValueMap[string];
    // A task that holds a key of its series (one task per key, for good) is
    // carried on as a run of that series still, and takes the key along.
    const holdsKeys = (await this.deps.store.keyedRunsOfTask(taskId)).length > 0;
    if (holdsKeys && source.params?.runOf) params.runOf = source.params.runOf as ValueMap[string];
    const series = holdsKeys && typeof source.params?.runOf === 'string' ? (await this.deps.store.getTask(source.params.runOf)) : undefined;
    if (series) {
      // Who reviews a series' runs and answers them is the series' to say, and
      // a finished run cannot be edited: so a key's task carries on routed as
      // its series is now, not as it was when it first started (#891's runs
      // went to a person long after the series was switched to its agent).
      for (const route of [(await this.confirmerFieldOf(source)), (await this.responderFieldOf(source))]) {
        if (!route) continue;
        const name = route.field.name;
        if (series.params[name] === undefined) delete params[name];
        else params[name] = structuredClone(series.params[name]) as ValueMap[string];
      }
    }
    const field = params['agent:do'] === undefined && params['agent:unified'] !== undefined ? 'agent:unified' : 'agent:do';
    // The agent carrying on is the new task's main agent: its harness, model
    // and effort, its own session, and the authority it held.
    const { resumeFrom: _previous, ...agent } = (helper ?? params[field] ?? {}) as Partial<AgentSpec>;
    params[field] = { ...agent, resumeFrom: { taskId, role: agentKey } };
    params.prompt = input.text;
    const previous = (await endedTaskGrants(this.deps.store, this.deps.authorization, source, agentKey));
    const continued = await this.createTask(token, {
      projectId: source.projectId,
      workflow: source.workflow,
      params,
      ...(input.images?.length ? { images: input.images } : {}),
      ...(input.files?.length ? { files: input.files } : {}),
      ...(previous.authorization ? { authorization: previous.authorization } : {}),
      credentialGrants: previous.credentialGrants,
      credentialPolicies: previous.credentialPolicies,
      permissionGrants: previous.permissionGrants,
      ...(triggered && source.createdBy ? { createdBy: source.createdBy } : {}),
    }, undefined, { maxPriceFrom: { price: inheritedComputer(source.params)?.maxPriceMicrosPerHour,
      setter: source.params?.[MAX_PRICE_BY_PARAM] as MaxPriceSetter | undefined } });
    if (holdsKeys) (await this.deps.store.moveKeyedRuns(taskId, continued.id));
    return continued;
  }

  /** The harness, model and effort another of a task's agents ran with: as
   * its conversation lists it (what ran), else as the task's parameters set it.
   * Refused for a key that is no agent of the task. */
  private async continuedAgentSpec(task: TaskRecord, key: string): Promise<Partial<AgentSpec>> {
    const listed = task.lastView?.participants?.find((participant) => participant.key === key)?.spec as Partial<AgentSpec> | undefined;
    const spec = listed ?? (await this.taskAgentSpecs(task)).specs.get(key)
      ?? (task.params?.[`agent:${key}`] as Partial<AgentSpec> | undefined);
    if (!spec && !(await this.deps.store.kvGet(`session:${task.id}:${key}`)))
      throw new ValidationError(`${participantLabel(key)} is not an agent of this task`);
    const { resumeFrom: _resumeFrom, authority: _authority, ...harness } = (spec ?? {}) as Partial<AgentSpec> & { authority?: unknown };
    return harness;
  }

  // ─── One task per key (EventTrigger concurrency mode `continue`) ──────────
  // wiki features/events-and-automations § Keys. A series that keeps one task
  // per key says which task holds each; whoever understands the cause corrects
  // the grouping: a key given to another key's task (merged), or freed so its
  // next event starts a task of its own (split).

  private async keyedSeries(token: string, seriesId: string, write: boolean): Promise<{ series: TaskRecord; caller: ScopedToken }> {
    const series = (await this.deps.store.getTask(seriesId));
    // A run of the series may correct its series' keys: it is the one that knows.
    const verified = (await this.deps.tokens.verify(token));
    const callerTask = verified?.taskId && verified.taskId !== '*' ? (await this.deps.store.taskMetadata(verified.taskId)) : undefined;
    const ownSeries = !!series && callerTask?.params?.runOf === series.id;
    const caller = (await this.require(token, write && !ownSeries ? 'edit_task' : 'get_task', { projectId: series?.projectId ?? '__missing__', taskId: ownSeries ? callerTask!.id : seriesId }));
    if (!series) throw new NotFoundError(`no task ${seriesId}`);
    return { series, caller };
  }

  /** The keys a series keeps a task for, newest first, each with its task's state. */
  async listKeyedRuns(token: string, seriesId: string): Promise<Array<KeyedRun & { task?: { id: string; number?: number; title: string; status: string } }>> {
    (await this.keyedSeries(token, seriesId, false));
    const runs = (await this.deps.store.listKeyedRuns(seriesId));
    return Promise.all(runs.map(async (run) => {
      const task = run.taskId ? (await this.deps.store.taskMetadata(run.taskId)) : undefined;
      return { ...run, ...(task ? { task: { id: task.id, ...(task.num !== undefined ? { number: task.num } : {}), title: task.title, status: task.lastView?.status ?? 'active' } } : {}) };
    }));
  }

  /** Give a key to a task of the series (merge it into that task's work). */
  async assignKeyedRun(token: string, seriesId: string, key: string, taskId: string): Promise<KeyedRun> {
    const { series } = (await this.keyedSeries(token, seriesId, true));
    const task = (await this.deps.store.taskMetadata(taskId));
    if (!task || task.projectId !== series.projectId) throw new NotFoundError(`no task ${taskId} in this project`);
    if (task.lastView?.status === 'cancelled') throw new ValidationError('a cancelled task cannot hold a key');
    if (typeof key !== 'string' || !key || key.length > 300) throw new ValidationError('name the key');
    const existing = (await this.deps.store.keyedRun(seriesId, key));
    return this.deps.store.saveKeyedRun({ seriesId, key, projectId: series.projectId,
      organizationId: (await this.deps.store.getProject(series.projectId))?.organizationId ?? 'org_personal',
      taskId, state: 'run', seen: existing?.seen ?? 1, reason: existing?.taskId && existing.taskId !== taskId ? `moved from ${existing.taskId}` : existing?.reason });
  }

  /** Free a key (split it off its task): its next event starts a task of its own. */
  async releaseKeyedRun(token: string, seriesId: string, key: string): Promise<{ released: boolean }> {
    (await this.keyedSeries(token, seriesId, true));
    return { released: (await this.deps.store.deleteKeyedRun(seriesId, key)) };
  }

  /**
   * Stop one of a task's agents, like Ctrl+C in a terminal (software-dev ≥1.27):
   * its turn ends now — working, or still waiting for a credential, host
   * capacity, a retry or people — and an agent only queued does not run. The
   * task goes on: the next agent runs, the stage it interrupted resumes, and a
   * stopped main agent waits for the next message.
   */
  async stopAgent(token: string, taskId: string, key: string): Promise<{ stopped: string }> {
    const task = (await this.deps.store.getTask(taskId));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    const caller = (await this.require(token, 'stop_agent', { projectId: task.projectId, taskId }));
    if (!this.sharedConversation(task)) throw new ValidationError('this task predates stopping one agent; cancel the task instead');
    const participant = task.lastView?.participants?.find((candidate) => candidate.key === key);
    if (!participant) throw new ValidationError(`${key} is not an agent on this task`);
    if (participant.state === 'idle') throw new ValidationError(`${participantLabel(key, taskAgentKeys(task))} is not working`);
    const ownAgent = caller.kind === 'agent' && caller.taskId === taskId ? (caller.participant ?? MAIN_AGENT) : undefined;
    const from = ownAgent ? { author: `agent:${ownAgent}`, authorLabel: participantLabel(ownAgent, taskAgentKeys(task)) } : await this.speaker(caller);
    const by = from.author ?? caller.principal;
    const byLabel = from.authorLabel;
    await (await this.workflowHandle(taskId, task)).signal('stopAgent', { key, by, ...(byLabel ? { byLabel } : {}) });
    (await this.deps.store.appendEvent({ taskId, type: 'task.agent-stopped', ts: Date.now(), payload: { participant: key, state: participant.state, by } }));
    return { stopped: key };
  }

  /**
   * A decision the workflow accepted but has not acted on yet. Temporal accepts
   * a signal at once; the workflow acts on it at its next workflow task, which
   * for a long history evicted from the worker's cache waits on a replay
   * (pramana#111: 31 s per attempt, two minutes in all). Until the workflow
   * publishes its next view, the stored one still offers the button.
   */
  private async acceptedAction(taskId: string, view: TaskView | undefined): Promise<TaskView['acceptedAction']> {
    if (!view) return undefined;
    const raw = (await this.deps.store.kvGet(acceptedActionKey(taskId)));
    if (!raw) return undefined;
    try {
      const accepted = JSON.parse(raw) as { name?: unknown; at?: unknown; view?: unknown };
      if (accepted.view !== view.updatedAt || typeof accepted.name !== 'string' || typeof accepted.at !== 'number') return undefined;
      return view.actions?.some((action) => action.name === accepted.name) ? { name: accepted.name, at: accepted.at } : undefined;
    } catch { return undefined; }
  }

  /** A task stopped because its run asked for a pull request on repositories
   * tavya hosts: its input predates 5c242ab3 (tavya-error 5b7a123b7e52ac15,
   * tavya.io 2026-11-14), and a run replays the input it started with, so its
   * Retry failed the same way forever. The project lands by push now. */
  private async staleTavyaPullRequestPolicy(task: TaskRecord): Promise<boolean> {
    const view = task.lastView;
    if (!this.deps.hosted || view?.status !== 'blocked') return false;
    const said = `${view.error ?? ''}\n${view.waitingFor?.detail ?? ''}`;
    if (!/no repository in this world has a GitHub origin remote|none of this task's repositories is on GitHub/.test(said)) return false;
    const project = (await this.deps.store.getProject(task.projectId));
    return !!project && landsByPushOnTavya((await this.deps.store.effectiveProjectConfig(project)).repos);
  }

  private async deliverSignal(tool: 'signal_task' | 'message_agent', token: string, taskId: string, signal: string, text?: string, role?: string, images?: ImageRef[], files?: FileRef[], attemptChoice?: { otherAttempts?: 'keep' | 'cancel'; saveOtherAttemptsDefault?: boolean }, receivedAt?: { monoMs: number; wallMs: number },
    /** Shared-conversation fields of a follow-up: who says it and to whom. */
    addressed?: Partial<Pick<Message, 'role' | 'author' | 'authorLabel' | 'to'>>): Promise<SentMessage | undefined> {
    receivedAt ??= (await timingEnabled(this.deps.store)) ? { monoMs: performance.now(), wallMs: Date.now() } : undefined;
    const scopedTask = (await this.deps.store.getTask(taskId));
    const caller = (await this.require(token, tool, { projectId: scopedTask?.projectId, taskId }));
    // Only a task's own workflow, and only with what a task takes from people
    // and agents. Every workflow shares one namespace: a coordinator id has no
    // project to scope-check, and internal signals (grants, sub-task replies,
    // collaboration) carry payloads whose absence wedges the receiver.
    if (!scopedTask) throw new NotFoundError(noTaskMessage(taskId));
    if (!PUBLIC_TASK_SIGNALS.has(signal)
      && !scopedTask.lastView?.actions?.some((action) => action.kind === 'signal' && action.name === signal))
      throw new ValidationError(`signal "${signal}" cannot be sent to a task`);
    // A blank follow-up would resume the agent on an empty message.
    if (signal === SIG.followUp && !text?.trim() && !images?.length && !files?.length)
      throw new ValidationError('a follow-up needs text or an attachment');
    if (files?.length) (await this.validatePromptFiles(scopedTask.projectId, files));
    if (attemptChoice?.otherAttempts !== undefined && !['keep', 'cancel'].includes(attemptChoice.otherAttempts))
      throw new ValidationError('otherAttempts must be keep or cancel');
    if (attemptChoice?.saveOtherAttemptsDefault) {
      (await this.require(token, 'project:settings:write', { projectId: scopedTask?.projectId, taskId }));
      if (!attemptChoice.otherAttempts) throw new ValidationError('choose keep or cancel before saving a default');
    }
    // A run stopped on a pull request its project can no longer have: started
    // again from Working, as moving it back there does, before a Retry or a
    // message reaches it (staleTavyaPullRequestPolicy).
    if ((signal === SIG.retry || signal === SIG.followUp) && (await this.staleTavyaPullRequestPolicy(scopedTask))) {
      const view = await this.transitionSourceView(scopedTask);
      await this.stopTaskActivity(scopedTask, view, 'Started again to land by push on repositories tavya hosts');
      await this.startTransitionReplacement(scopedTask, view, 'do');
      if (signal === SIG.retry) return undefined;
    }
    if (signal === SIG.followUp) {
      const message: Message = { id: `u${randomUUID()}`, role: 'user', text: text ?? '', ts: Date.now(),
        ...(images?.length ? { images } : {}), ...(files?.length ? { files } : {}), ...addressed };
      return this.sendOrQueueFollowUp(scopedTask, role, message, caller, receivedAt);
    }
    const heldView = scopedTask?.lastView;
    // The same decision again, before the workflow has acted on the first one
    // (a reload still showed its button): it is already decided.
    if ((await this.acceptedAction(taskId, heldView))?.name === signal) return undefined;
    if (signal === SIG.retry && scopedTask && heldView?.status === 'waiting'
      && heldView.waitingFor?.kind === 'account' && heldView.waitingFor.provider) {
      // The coordinator grants the parked turn as soon as a credential is usable
      // again; the workflow itself has nothing to retry.
      await this.deps.refreshCredentialHealth?.(scopedTask, heldView.waitingFor.provider, { includeExhausted: true });
      return undefined;
    }
    if (signal === SIG.retry && scopedTask && heldView?.stage === 'escalated'
      && heldView.status === 'blocked') {
      const credentialFailure = heldView.error?.match(/No usable\s+([^\s]+)\s+credential\b.*needs attention/i);
      if (credentialFailure) {
        // Retry explicitly permits another provider attempt, including credentials
        // with no usage endpoint. Await the quarantine update before signalling;
        // a failed update must not silently retry against the same denial.
        await this.deps.refreshCredentialHealth?.(scopedTask, credentialFailure[1]);
      }
    }
    const heldOrigin =
      heldView?.status === 'waiting'
      && heldView.waitingFor?.kind === 'human'
      && heldView.state?.humanPauseOrigin
        ? heldView.state.humanPauseOrigin as Stage
        : undefined;
    if (signal === SIG.confirm && heldOrigin && heldOrigin !== 'review')
      throw new Error(`this is a hold on ${stageName(heldOrigin)}, not a Review decision; resume it or send the relevant agent a follow-up`);
    // A Review confirmation is a reviewer's decision. A Confirm-role agent
    // records its verdict with `confirm_decision` in its own turn; any other
    // agent may send this signal only when its authorization carries
    // `review:approve` (maintainer and above — not the default developer
    // profile), because the workflow parks on the same `confirmed` flag
    // whichever layer is playing and the signal would pre-satisfy the human one.
    if (signal === SIG.confirm && caller.kind === 'agent' && !allows(caller.caps, 'review:approve'))
      throw new CapabilityError('confirming a Review gate needs review:approve (a maintainer-level authorization); an agent reviewing a task records its verdict with confirm_decision');
    // A Reviewer agent is deciding: Confirm would approve the step after it
    // unseen. Wait for its verdict, or stop it and decide.
    if (signal === SIG.confirm && heldView?.stage === 'review' && ((heldView.waitingFor?.kind === 'confirm' && !heldView.waitingFor.reviewerTask)
      || heldView.participants?.some((participant) => participant.role === 'confirm' && participant.state !== 'idle')))
      throw new ValidationError('a Reviewer agent is reviewing this proposal; wait for its verdict, or stop it to decide yourself');
    if (signal === SIG.openPr && heldOrigin && heldOrigin !== 'do')
      throw new Error(`this is a hold on ${stageName(heldOrigin)}, not a proposal waiting to be opened`);
    const attemptGroup = scopedTask && (await this.deps.store.attemptGroup(taskId));
    const confirmsProposal = signal === SIG.confirm || (signal === SIG.openPr && !!caller.humanSubject);
    const needsAttemptChoice = confirmsProposal && scopedTask && (await this.attemptsReachMerge(scopedTask)) && attemptGroup && !attemptGroup.committedAttemptId
      && attemptGroup.attempts.some((a) => a.id !== taskId && !['done', 'cancelled', 'failed'].includes(a.lastView?.status ?? ''));
    if (needsAttemptChoice && (await this.deps.store.otherAttemptsDefault(taskId)) === 'ask' && !attemptChoice?.otherAttempts)
      throw new ValidationError('Choose whether to keep or cancel the other attempts when confirming this proposal.');
    if ((signal === SIG.confirm || signal === SIG.openPr)
      && scopedTask?.lastView?.waitingFor?.kind === 'human') {
      // Who may answer a task waiting on people is the engine's `confirmation` rule
      // (src/platform/authz/rules/requests.ts), as the to-do list and explain show
      // it: one of the people the wait names, whatever another's rank (task #1093);
      // the human is the verified subject, not the token's grantor principal. An
      // agent authorized with `review:approve` (maintainer and above) stands in
      // for the person its task works for, so only where they would; a
      // developer-level agent does not. A refusal says whose it is.
      const userId = caller.humanSubject?.userId;
      const project = await this.deps.store.getProject(scopedTask.projectId).catch(() => undefined);
      const decision = await this.confirmationDecision(token, caller, scopedTask, project?.organizationId ?? 'org_personal',
        signal === SIG.openPr ? 'openPr' : 'confirm', 'confirmation.decide');
      if (!decision.allow) throw new CapabilityError(await this.authz.refusal(await this.authz.principalOf(caller, token), decision));
      // Opening a proposal defers its confirmation until Review is ready.
      // Only a direct Confirm decision is journalled at this point.
      if (signal === SIG.confirm) {
        (await recordHumanConfirmation(this.deps.store, taskId, userId ?? caller.principal, decidingPrincipal(caller)));
      }
    } else if (signal === SIG.confirm && scopedTask?.confirmationPolicy) {
      const userId = caller.humanSubject?.userId;
      if (!userId) throw new CapabilityError('only an explicitly targeted human can satisfy this confirmation policy');
      const vote = (await this.deps.store.voteConfirmation(taskId, userId));
      if (!vote.authorized) {
        // Named reviewers are a choice of people, not of rank (task #1093).
        const who = await decidersText(this.deps.store, (await this.deps.store.reviewAudienceOf(taskId)).map((id) => `user:${id}`));
        throw new CapabilityError(who ? `Only ${who} can confirm this task: they are its reviewers.` : 'you are not a reviewer for this task');
      }
      (await this.deps.store.appendEvent({ taskId, type: 'task.confirmation-voted', ts: Date.now(),
        payload: { userId, votes: vote.votes, required: vote.required, satisfied: vote.satisfied } }));
      if (!vote.satisfied) return;
    }
    const chosenOtherAttempts = attemptChoice?.otherAttempts ?? (needsAttemptChoice ? (await this.deps.store.otherAttemptsDefault(taskId)) : undefined);
    if (confirmsProposal && scopedTask && (chosenOtherAttempts === 'keep' || chosenOtherAttempts === 'cancel')) {
      (await this.deps.store.kvSet(`attempt-choice:${taskId}`, chosenOtherAttempts));
      if (attemptChoice?.saveOtherAttemptsDefault) {
        // A project's first settings row must keep what it inherited from its config.
        const project = (await this.deps.store.getProject(scopedTask.projectId));
        const defaults = (await this.deps.store.getSettings(scopedTask.projectId, '__common__'))
          ?? (project ? splitSharedSettings('software-dev', (await projectSettingsFor(async (scope, workflow) => (await this.deps.store.getSettings(scope, workflow)), project, 'software-dev'))).shared : {});
        (await this.deps.store.setSettings(scopedTask.projectId, '__common__', { ...defaults, otherAttempts: chosenOtherAttempts }));
      }
    }
    // Setup is the one stage where the projected view has no WorldHandle yet.
    // A plain signal used to wait behind the five-minute createWorld activity,
    // leaving both the task and its runner slot visibly stuck. Give cooperative
    // cancellation a short chance, then terminate the old execution and reclaim
    // every capacity lease it acquired before publishing a handle. This also
    // repairs already-running pre-fix workflow versions after deployment.
    if (signal === SIG.cancel && scopedTask && heldView?.stage === 'setup'
      && !['done', 'cancelled', 'failed'].includes(heldView.status)) {
      await this.stopTaskActivity(scopedTask, heldView, 'Setup cancellation did not stop', 'cancel', 5_000);
      (await this.releaseTaskRunnerLeases(taskId));
      const latest = (await this.deps.store.getTask(taskId))?.lastView ?? heldView;
      if (!['done', 'cancelled', 'failed'].includes(latest.status)) {
        (await this.saveSettledView(taskId, {
          ...latest,
          stage: 'cancelled',
          status: 'cancelled',
          waitingFor: undefined,
          actions: [],
          state: { ...latest.state, cancelled: true, cancelledFrom: 'setup' },
        }));
      }
      return;
    }

    const terminal = (await this.deps.store.getTask(taskId))?.lastView;
    if (terminal?.status === 'failed' && RECOVERABLE_WORKFLOWS.has(terminal.workflow)) {
      if (signal === SIG.retry) {
        await this.recoverFailedTask(taskId);
        return;
      }
      if (signal === SIG.cancel) {
        if (terminal.pointOfNoReturnPassed) throw new Error('cannot cancel a task after its merge point of no return');
        (await this.saveSettledView(taskId, {
          ...terminal,
          stage: 'cancelled',
          status: 'cancelled',
          waitingFor: undefined,
          actions: [],
          state: { ...terminal.state, cancelled: true },
        }));
        return;
      }
    }

    // Retry is also the explicit migration boundary for Landing failures parked
    // in a historical pre-1.21 execution. Retrying that pin would reproduce its
    // task-scalar landing model. Replace it with current participant admission
    // while retaining the world, PRs, task intent, and Do conversation.
    const retryMinor = Number(String(scopedTask?.workflowVersion ?? '').split('.')[1] ?? 0);
    if (signal === SIG.retry
      && scopedTask?.workflow === 'software-dev'
      && retryMinor >= 16
      && retryMinor < 21
      && heldView?.stage === 'escalated'
      && heldView.status === 'blocked'
      && !heldView.pointOfNoReturnPassed
      && heldView.landing?.authorization === 'authorized') {
      const now = Date.now();
      const message: Message = {
        id: `landing-upgrade-${now}`,
        role: 'user',
        text: `${BRAND} upgraded this attempt to the current fair Landing protocol after its prior automated landing step failed. Continue from the existing worktree and this same Do conversation. Preserve the task context, inspect the current proposal, make only necessary fixes, verify it, and call open_pr again. The repaired proposal owns no landing slot and will request landing again at the back; live repository policy decides whether fresh approval is required. Previous failure: ${heldView.error ?? 'unknown landing failure'}`,
        ts: now,
      };
      const nextView = this.withConversationMessage(heldView, 'do', message);
      await this.stopTaskActivity(scopedTask, heldView, 'Retrying authorized Landing failure on same-Do protocol');
      await this.startTransitionReplacement(scopedTask, nextView, 'do');
      (await this.publishConversationMessage(taskId, 'do', message));
      return message;
    }


    // Confirming a Review-origin hold approves that preserved Review exactly
    // once. Current workflows already opened the PR before Review, so they resume
    // at Merge; historical post-Review-PR versions retain their recorded route.
    if (signal === SIG.confirm && scopedTask && heldView && heldOrigin === 'review') {
      await this.stopTaskActivity(scopedTask, heldView, 'Human confirmed the Review held for input');
      const minor = Number(String(scopedTask.workflowVersion ?? '').split('.')[1] ?? 0);
      // Current replacement workflows reopen/reconcile the proposal first and
      // apply this one approval only if every PR identity and head still match.
      await this.startTransitionReplacement(
        scopedTask,
        heldView,
        minor >= 12 ? 'review' : 'pr',
        false,
        undefined,
        true,
      );
      return;
    }

    // A pre-v1.21 execution may already be parked at an exceptional Landing
    // confirmation (provider permission, policy intervention, or the bounded
    // repair retry gate). Confirm is a safe replacement boundary here too: the
    // vote has been journalled above, and the checkpoint carries the exact PRs,
    // intent authorization, worktree, and Do session into participant Landing.
    // When the old wait exhausted its repair budget, this click explicitly
    // authorizes another batch, so consume that decision by resetting the count.
    const landingConfirmMinor = Number(String(scopedTask?.workflowVersion ?? '').split('.')[1] ?? 0);
    if (signal === SIG.confirm
      && scopedTask?.workflow === 'software-dev'
      && landingConfirmMinor >= 16
      && landingConfirmMinor < 21
      && heldView?.stage === 'merge'
      && heldView.status === 'waiting'
      && heldView.waitingFor?.kind === 'human'
      && heldView.landing?.authorization === 'authorized'
      && !heldOrigin) {
      const migratingView = (heldView.landing.repairAttempts ?? 0) >= 5
        ? { ...heldView, landing: { ...heldView.landing, repairAttempts: 0 } }
        : heldView;
      await this.stopTaskActivity(scopedTask, heldView, 'Landing confirmed; upgrading to per-participant provider/fallback Landing');
      await this.startTransitionReplacement(scopedTask, migratingView, 'merge');
      return;
    }

    // Executions on pre-v1.21 Landing protocols already parked at their
    // ordinary Review gate must not continue into a separate integration-agent
    // path. The
    // confirmation above has already been authorized and journalled, so replace
    // the old execution at the exact Review -> Landing boundary. This preserves
    // its PR/head checkpoint, consumes the one human decision exactly once, and
    // lets the latest workflow reconstruct intent authorization before requesting
    // provider-owned or fair fallback landing. Older versions did not journal durable
    // intent authorization, so they retain their historical semantics.
    const scopedMinor = Number(String(scopedTask?.workflowVersion ?? '').split('.')[1] ?? 0);
    if (signal === SIG.confirm
      && scopedTask?.workflow === 'software-dev'
      && scopedMinor >= 16
      && scopedMinor < 21
      && heldView?.stage === 'review'
      && heldView.status === 'waiting'
      && heldView.waitingFor?.kind === 'human'
      && !heldOrigin) {
      await this.stopTaskActivity(scopedTask, heldView, 'Review confirmed; upgrading to per-participant provider/fallback Landing');
      await this.startTransitionReplacement(scopedTask, heldView, 'merge');
      return;
    }

    const handle = (await this.workflowHandle(taskId));
    try {
      if (signal === SIG.openPr && caller.humanSubject) {
        // The same verified reviewer may defer confirmation whether acting
        // through a browser or a delegated agent. task:signal was checked above;
        // Review revalidates the selected reviewer before accepting this intent.
        await handle.signal(signal, { userId: caller.humanSubject.userId });
      } else {
        await handle.signal(signal);
        // Interrupt expensive waiting-world maintenance after Temporal accepts
        // cancellation, without waiting for the workflow's next publication.
        // Who asked, so their own cancellation is not news to them (the inbox).
        if (signal === SIG.cancel) {
          const by = speakingUser(caller);
          await this.deps.store.appendEvent({ taskId, type: 'task.cancel-requested', ts: Date.now(), payload: by ? { by } : {} });
        }
      }
      if (ACCEPTED_ACTIONS.has(signal)) {
        // Who acted, and whether a person did (wiki features/attention): an agent standing in is not a person stepping in.
        const person = speakingUser(caller);
        await this.deps.store.appendEvent({ taskId, type: 'task.transition-requested', ts: Date.now(),
          payload: { signal, by: decidingPrincipal(caller), ...(person ? { person: `user:${person}` } : {}) } });
        // Against the view it answered: any later publication supersedes it.
        if (heldView) (await this.deps.store.kvSet(acceptedActionKey(taskId),
          JSON.stringify({ name: signal, at: Date.now(), view: heldView.updatedAt })));
      }
    } catch (e) {
      // Cancellation is idempotent at the task API boundary. The drawer can be
      // acting on a view published immediately before the workflow closes, in
      // which case Temporal reports the closed execution as "not found". Settle
      // a stale non-terminal snapshot locally (the closed workflow can no longer
      // publish one), but preserve an already-terminal result such as `done`.
      // Other signals must still report stale/invalid actions.
      if (signal === SIG.cancel && e instanceof WorkflowNotFoundError) {
        const task = (await this.deps.store.getTask(taskId));
        if (!task) throw e;
        const view = task.lastView;
        if (view && !['done', 'cancelled', 'failed'].includes(view.status)) {
          (await this.saveSettledView(taskId, {
            ...view,
            stage: 'cancelled',
            status: 'cancelled',
            actions: [],
            state: { ...view.state, cancelled: true },
            waitingFor: undefined,
          }));
        }
        return;
      }
      throw e;
    }
    return undefined;
  }

  /** The actions a task's page and API callers see: the workflow's, and a
   * follow-up kept for later while the task is between stages that take
   * messages (wiki features/queued-messages). */
  private messageActions(view: TaskView, task?: TaskRecord): TaskView['actions'] {
    const actions = this.projectedActions(view, task);
    if (!task || actions.some((action) => action.name === 'followUp') || !this.queuesMessages(task, view)) return actions;
    const cancel = actions.findIndex((action) => action.name === 'cancel' || action.name === 'finish');
    const queued = QUEUED_FOLLOW_UP_ACTION();
    return cancel < 0 ? [...actions, queued] : [...actions.slice(0, cancel), queued, ...actions.slice(cancel)];
  }

  private projectedActions(view: TaskView, task?: TaskRecord): TaskView['actions'] {
    return view.status === 'failed' && RECOVERABLE_WORKFLOWS.has(view.workflow)
      ? withoutCoordinatorCancel(FAILED_RECOVERY_ACTIONS(view.pointOfNoReturnPassed), task)
      : this.lifecycleActions(view, task);
  }

  /** A task with an agent that is still going: a message can wait for it. */
  private queuesMessages(task: TaskRecord, view: TaskView | undefined): boolean {
    return QUEUEING_WORKFLOWS.has(task.workflow) && !task.params?.command && acceptsQueuedMessages(view);
  }

  /** The follow-up the task takes now in `role`'s conversation, if any. */
  private openFollowUp(task: TaskRecord, view: TaskView | undefined, role: string): TaskView['actions'][number] | undefined {
    if (!view) return undefined;
    const followUp = this.projectedActions(view, task).find((action) => action.name === 'followUp');
    return followUp && (!followUp.roles?.length || followUp.roles.includes(role as AgentRole)) ? followUp : undefined;
  }

  /** A timed pause on a task with follow-up triggers is a wait for them: say which. */
  private waitingOnFollowUps(view: TaskView, task: TaskRecord | undefined): Pick<TaskView, 'waitingFor'> | undefined {
    const waiting = view.waitingFor;
    const triggers = normalizeFollowUpTriggers(task?.params).filter((trigger) => !trigger.whileRunning);
    if (view.status !== 'waiting' || waiting?.kind !== 'timer' || waiting.summary || !triggers.length) return undefined;
    return { waitingFor: { ...waiting, summary: `Waiting for ${followUpTriggerSummary(triggers)}` } };
  }

  /** Serialize every change to one task's queue (and its delivery) in this process. */
  private pendingLocks = new Map<string, Promise<unknown>>();
  private withPendingLock<T>(taskId: string, work: () => Promise<T>): Promise<T> {
    const prior = this.pendingLocks.get(taskId) ?? Promise.resolve();
    const next = prior.then(work, work);
    const settled = next.catch(() => undefined);
    this.pendingLocks.set(taskId, settled);
    void settled.then(() => { if (this.pendingLocks.get(taskId) === settled) this.pendingLocks.delete(taskId); });
    return next;
  }

  private async readPending(taskId: string): Promise<PendingMessage[]> {
    return parsePending(await this.deps.store.kvGet(pendingMessagesKey(taskId)));
  }

  private async writePending(taskId: string, queue: PendingMessage[], continued: Array<{ messageId: string; task: TaskLink }> = []): Promise<void> {
    if (queue.length) (await this.deps.store.kvSet(pendingMessagesKey(taskId), JSON.stringify(queue)));
    else (await this.deps.store.kvDelete(pendingMessagesKey(taskId)));
    // Every open page shows the queue as it is now.
    const event = { taskId, type: 'conversation.pending', ts: Date.now(), payload: { pending: pendingForView(queue), ...(continued.length ? { continued } : {}) } };
    const seq = (await this.deps.store.appendEvent(event));
    this.deps.bus?.emit({ ...event, seq });
  }

  /**
   * Deliver a follow-up now if the task takes one, else keep it until it can
   * (wiki features/queued-messages). Messages already waiting go first, so the
   * agent reads everything in the order it was said.
   */
  private async sendOrQueueFollowUp(task: TaskRecord, role: string | undefined, message: Message, caller: ScopedToken,
    receivedAt?: { monoMs: number; wallMs: number }): Promise<SentMessage> {
    const conversation = role ?? MAIN_AGENT;
    // Only the decision is serialized with the queue: a message the task
    // takes now is handed over at once, never behind another's delivery.
    const decided = await this.withPendingLock(task.id, async (): Promise<{ send: TaskRecord } | { queued: SentMessage }> => {
      const current = (await this.deps.store.getTask(task.id)) ?? task;
      const queue = await this.readPending(task.id);
      const view = current.lastView;
      // A task that has ended takes no message: its run is closed, and the
      // engine's own answer is no answer for a person (nonvf#3, 2026-12-07).
      // One its people may carry on says how (Continue); else Fork from here.
      if (view && view.status !== 'failed' && this.ended(current))
        throw new ConflictError(endedTaskAnswer(view, 'message', continuesInNewTask(current, view)));
      const offered = !!view && this.projectedActions(view, current).some((action) => action.name === 'followUp');
      const queues = conversation === MAIN_AGENT && this.queuesMessages(current, view);
      // The task takes it now (behind any message still kept, which go first).
      // A follow-up offered only to another agent (a hold on Merge) says so.
      if (offered && !(queues && queue.length)) return { send: current };
      if (!queues) {
        if (QUEUEING_WORKFLOWS.has(current.workflow) && !current.params?.command && !acceptsQueuedMessages(view))
          throw new ConflictError(endedTaskAnswer(view, 'message') ?? 'this task has finished and takes no more messages');
        // Another agent's conversation, or a workflow without an agent: as before.
        return { send: current };
      }
      // A person's authority goes with it, for a Continue it may become.
      const authority = speakingUser(caller)
        ? { authority: { caps: caller.caps, ...(caller.organizationId ? { organizationId: caller.organizationId } : {}) } } : {};
      (await this.writePending(task.id, [...queue, { message, role: conversation, by: caller.principal, ...authority }]));
      return { queued: { ...message, queued: true as const } };
    });
    // A person's reply to a Status item (its quote at the head): they follow
    // that item from now on (wiki features/task-status § Seen). Their message
    // matters more than the mark: a failure to record it never refuses it.
    const replier = speakingUser(caller);
    if (replier) await this.todos.followReply(task.id, replier, message.text, message.ts).catch(() => undefined);
    if ('send' in decided) return this.dispatchFollowUp(decided.send, role, message, receivedAt);
    // It may have become ready while this was written.
    void this.flushPendingMessages(task.id);
    return decided.queued;
  }

  /** Deliver the messages kept for a task while it takes them, oldest first. */
  async flushPendingMessages(taskId: string): Promise<void> {
    let continuation: { task: TaskRecord; rest: PendingMessage[] } | undefined;
    await this.withPendingLock(taskId, async () => {
      let queue = await this.readPending(taskId);
      const before = queue.length;
      const continued: Array<{ messageId: string; task: TaskLink }> = [];
      while (queue.length) {
        const task = (await this.deps.store.getTask(taskId));
        // Done: no message can reach this task any more, so a trigger's goes
        // first, ahead of any person's left waiting, and forks it.
        const followUpFor = (entry: PendingMessage) => task && this.openFollowUp(task, task.lastView, entry.role);
        const waiting = !followUpFor(queue[0]!) && task?.lastView?.status === 'done' ? queue.find((entry) => entry.fromTrigger) : undefined;
        const next = waiting ?? queue[0]!;
        const followUp = followUpFor(next);
        const done = task?.lastView?.status === 'done';
        if (!task || (!followUp && !(next.fromTrigger && done))) break;
        if (next.fromTrigger && followUp?.label === CONTINUE_ACTION().label && !done) break; // Still landing.
        try {
          if (next.fromTrigger && done) {
            const created = await this.forkFromFollowUp(task, next);
            continued.push({ messageId: next.message.id, task: taskLink(created) });
            continuation = { task: created, rest: queue.filter((entry) => entry !== next) };
            queue = [];
            break;
          }
          if (followUp!.label === CONTINUE_ACTION().label) {
            // Confirmed meanwhile: the message carries the work on in a new
            // task, as it would have had it been sent now (wiki
            // features/continue-after-confirm). Whatever was said after it goes
            // there too, in order.
            const created = await this.continueAsSender(task, next);
            if (!created) break;
            continued.push({ messageId: next.message.id, task: taskLink(created) });
            continuation = { task: created, rest: queue.filter((entry) => entry !== next) };
            queue = [];
            break;
          }
          await this.dispatchFollowUp(task, next.role === MAIN_AGENT ? undefined : next.role, next.message);
        } catch (error) {
          console.warn(`[karmax] could not deliver a queued message to ${taskId}:`, error);
          // A done task's view never changes again, so nothing else would try this fork again.
          if (next.fromTrigger && task.lastView?.status === 'done') this.retryForkLater(taskId);
          break;
        }
        queue = queue.filter((entry) => entry !== next);
      }
      if (queue.length !== before) await this.writePending(taskId, queue, continued);
    }).catch((error) => console.warn(`[karmax] queued messages of ${taskId}:`, error));
    if (continuation?.rest.length) {
      const { task, rest } = continuation;
      await this.withPendingLock(task.id, async () =>
        this.writePending(task.id, [...(await this.readPending(task.id)), ...rest]))
        .catch((error) => console.warn(`[karmax] could not carry queued messages on to ${task.id}:`, error));
      void this.flushPendingMessages(task.id);
    }
  }

  private forkRetries = new Map<string, number>();
  /** A fork that could not be created (the engine was down, say) is tried again
   *  a few times, then waits for the next boot's flush of every kept queue. */
  private retryForkLater(taskId: string): void {
    const attempts = (this.forkRetries.get(taskId) ?? 0) + 1;
    if (attempts > 6) { this.forkRetries.delete(taskId); return; }
    this.forkRetries.set(taskId, attempts);
    setTimeout(() => void this.flushPendingMessages(taskId), attempts * 60_000).unref?.();
  }

  /** A trigger fired at a done task: its agent carries on in a new task, with
   *  the task's authority (it was checked when the trigger was set) and without
   *  its budget (money is per task; a fork spends under the current defaults).
   *  What is left of the triggers moves to the fork, so a chain of them keeps
   *  to one line of work instead of branching off the original every time. */
  private async forkFromFollowUp(task: TaskRecord, entry: PendingMessage): Promise<TaskRecord> {
    const { token } = await this.deps.tokens.mintPrincipal('system:triggers', ['*'], undefined, 10 * 60_000);
    try {
      const fork = await this.continueTask(token, task.id, { text: entry.message.text }, {
        ...(entry.fromTrigger?.context ? { context: entry.fromTrigger.context } : {}),
        followUpTriggers: normalizeFollowUpTriggers(task.params),
      });
      (await this.deps.store.updateFollowUpTriggers(task.id, () => [], { clearPending: true }));
      (await this.armer?.armFollowUps?.((await this.deps.store.getTask(task.id))!));
      this.forkRetries.delete(task.id);
      return fork;
    } finally { await this.deps.tokens.revoke(token).catch(() => undefined); }
  }

  /** Continue a confirmed task from a kept message, as its sender: with what
   * they could do when they sent it, less anything they have lost since. Only a
   * person's message continues; anyone else's stays kept. */
  private async continueAsSender(task: TaskRecord, entry: PendingMessage): Promise<TaskRecord | undefined> {
    if (!entry.authority || !entry.by.startsWith('user:') || !this.deps.authorization) return undefined;
    const organizationId = entry.authority.organizationId ?? (await this.deps.store.getProject(task.projectId))?.organizationId;
    const now = await this.deps.authorization.capabilitiesAsync(entry.by, task.projectId, organizationId);
    const caps = entry.authority.caps.filter((cap) => allows(now, cap));
    const { token } = await this.deps.tokens.mintPrincipal(entry.by, caps, task.projectId, 10 * 60_000, organizationId);
    try {
      const { message } = entry;
      return await this.continueTask(token, task.id, { text: message.text,
        ...(message.images?.length ? { images: message.images } : {}), ...(message.files?.length ? { files: message.files } : {}) });
    } finally { await this.deps.tokens.revoke(token).catch(() => undefined); }
  }

  private async flushAllPendingMessages(): Promise<void> {
    for (const { key } of (await this.deps.store.kvEntries(PENDING_MESSAGES_PREFIX)))
      await this.flushPendingMessages(key.slice(PENDING_MESSAGES_PREFIX.length));
  }

  /** Take back a message that has not been delivered yet. Only its sender may. */
  async unsendMessage(token: string, taskId: string, messageId: string): Promise<{ message: Message; role: string }> {
    const task = (await this.deps.store.getTask(taskId));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    const caller = (await this.require(token, 'message_agent', { projectId: task.projectId, taskId }));
    return this.withPendingLock(taskId, async () => {
      const queue = await this.readPending(taskId);
      const entry = queue.find((candidate) => candidate.message.id === messageId);
      if (!entry) throw new NotFoundError('that message was already delivered');
      if (entry.by !== caller.principal) throw new CapabilityError('only its sender can take back a message');
      (await this.writePending(taskId, queue.filter((candidate) => candidate !== entry)));
      return { message: entry.message, role: entry.role };
    });
  }

  /** Hand a follow-up to the task: the one path for a message sent at once
   * and for one kept until the task could take it. */
  private async dispatchFollowUp(task: TaskRecord, role: string | undefined, followUp: Message,
    receivedAt?: { monoMs: number; wallMs: number }): Promise<Message> {
    const taskId = task.id;
    const view = task.lastView;
    if (view?.status === 'failed' && RECOVERABLE_WORKFLOWS.has(view.workflow)) {
      const messages = view.messages.map((m) => ({ ...m }));
      const transcripts = view.transcripts?.map((t) => ({ ...t, messages: t.messages.map((m) => ({ ...m })) }));
      const target = role && role !== 'do' ? transcripts?.find((t) => t.role === role)?.messages : messages;
      (target ?? messages).push(followUp);
      (await this.deps.store.saveView(taskId, { ...view, messages, transcripts, actions: FAILED_RECOVERY_ACTIONS(view.pointOfNoReturnPassed) }));
      (await this.publishConversationMessage(taskId, role, followUp));
      return followUp;
    }
    const heldOrigin = view?.status === 'waiting' && view.waitingFor?.kind === 'human' && view.state?.humanPauseOrigin
      ? view.state.humanPauseOrigin as Stage : undefined;
    // A cross-cutting human hold is not a second decision gate. Supplying agent
    // input releases it immediately. Replacing from the persisted checkpoint
    // also repairs already-parked v1.5/v1.6 executions whose hold condition only
    // listened for Retry.
    // In a shared conversation a message for other agents or people is not the
    // main agent's input: the workflow's hold calls them and keeps holding.
    const forMainAgent = !followUp.to || followUp.to.includes(`${AGENT_SELECTOR}${MAIN_AGENT}`);
    if (view && heldOrigin && forMainAgent) {
      const holdRole = this.humanHoldRole(view);
      if (!holdRole)
        throw new Error(`the ${stageName(heldOrigin)} hold has no agent conversation to follow up; use Resume ${stageName(heldOrigin)}`);
      if (role && role !== holdRole)
        throw new Error(`this hold is waiting on the ${holdRole} agent, not ${role}; send the follow-up to ${holdRole} or resume ${stageName(heldOrigin)}`);
      const nextView = this.withConversationMessage(view, holdRole, followUp);
      await this.stopTaskActivity(task, view, `Human supplied input for the ${stageName(heldOrigin)} hold`);
      // Review feedback has its normal meaning: return the task to Do. A Merge
      // hold can also deliberately fall back to Do when the current explicit-PR
      // workflow has no Merge agent; resume the conversation that actually
      // received the message, not a mechanical stage that cannot consume it.
      const resumeStage = heldOrigin === 'review' || (heldOrigin === 'merge' && holdRole === 'do')
        ? 'do'
        : heldOrigin;
      await this.startTransitionReplacement(task, nextView, resumeStage);
      (await this.publishConversationMessage(taskId, holdRole, followUp));
      return followUp;
    }
    const handle = (await this.workflowHandle(taskId));
    // `role` (the addressed agent) is optional — single-agent workflows ignore it
    // and route every follow-up to their sole conversation.
    const trace = (await installationTiming(this.deps.store, { taskId, requestIds: [`${taskId}:${followUp.id}`] }, async row => {
      (await this.deps.store.appendEvent({ taskId, type: 'timing', ts: row.wallMs, payload: { ...row } }));
    }));
    (await trace.mark('request.received', { requestId: `${taskId}:${followUp.id}` }, receivedAt));
    await trace.measure('workflow.dispatch', () => handle.signal(SIG.followUp, followUp, role));
    // A signal mutates workflow memory immediately, but workflows deliberately
    // publish their full cached view only at lifecycle boundaries. Journal the
    // accepted message separately so every open conversation can render it
    // mid-turn without changing replay-sensitive workflow command histories.
    (await this.publishConversationMessage(taskId, role, followUp));
    return followUp;
  }

  private async publishConversationMessage(taskId: string, role: string | undefined, message: Message): Promise<void> {
    const event = {
      taskId,
      type: 'conversation.message',
      ts: message.ts,
      payload: { role: role ?? 'do', message },
    };
    const seq = (await this.deps.store.appendEvent(event));
    this.deps.bus?.emit({ ...event, seq });
  }

  private async routeCollaborationEvent(event: {
    taskId: string;
    type: string;
    ts: number;
    payload: unknown;
    seq?: number;
  }): Promise<void> {
    let settled: CollaborationRequest[] = [];
    if (event.type === 'push.branch') {
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      settled = (await this.deps.store.settleCollaborationRequests(event.taskId, 'completed', {
        branch: payload.branch,
        repos: payload.repos,
        eventSeq: event.seq,
      }, event.seq));
    } else if (event.type === 'view.updated') {
      const payload = (event.payload ?? {}) as { stage?: unknown; status?: unknown };
      const current = typeof payload.stage === 'string' && typeof payload.status === 'string'
        ? undefined : (await this.deps.store.getTask(event.taskId))?.lastView;
      const issue = collaborationTargetIssueFromViewEvent(event.payload, current);
      if (issue) {
        settled = (await this.deps.store.settleCollaborationRequests(event.taskId, 'failed', {
          reason: issue.result,
          eventSeq: event.seq,
        }, event.seq));
      }
    }
    for (const request of settled) await this.notifyCollaborationRequest(request);
  }

  private async notifyCollaborationRequest(request: CollaborationRequest, attempt = 0): Promise<void> {
    if (request.status === 'pending' || request.notifiedAt) return;
    const target = (await this.deps.store.getTask(request.targetTaskId));
    const label = target?.num ? `#${target.num}` : request.targetTaskId;
    const result = request.result ?? {};
    const text = request.status === 'completed'
      ? [
          `[Collaboration request ${request.id} completed]`,
          `Task ${label} published branch ${String(result.branch ?? '(unknown)')}.`,
          `Call import_task_branch with source_task_id "${request.targetTaskId}" when you are ready to consume it.`,
        ].join('\n\n')
      : [
          `[Collaboration request ${request.id} failed]`,
          `Task ${label} did not publish its branch: ${String(result.reason ?? 'unknown failure')}.`,
          'Continue with another approach or send a new request after the target task is recoverable.',
        ].join('\n\n');
    const now = Date.now();
    const message: Message = { id: `collab-${request.id}`, role: 'user', text, ts: now };
    const handle = this.deps.client.workflow.getHandle(request.requesterTaskId);
    try {
      await handle.signal(SIG.collaborationSettled, request.id, message);
    } catch {
      this.scheduleCollaborationNotification(request.id, attempt + 1);
      return;
    }
    try {
      // Temporal accepts unknown signal names and buffers them, so success from
      // collaborationSettled alone does not prove an older workflow consumed it.
      // Also send the ordinary message signal; collaboration-aware workflows
      // deduplicate by message id, while older ones still receive the update.
      await handle.signal(SIG.followUp, message, 'do');
    } catch {
      this.scheduleCollaborationNotification(request.id, attempt + 1);
      return;
    }
    (await this.publishConversationMessage(request.requesterTaskId, 'do', message));
    (await this.deps.store.markCollaborationRequestNotified(request.id));
    this.collaborationNotificationRetries.delete(request.id);
  }

  private scheduleCollaborationNotification(requestId: string, attempt: number): void {
    if (this.collaborationNotificationRetries.has(requestId)) return;
    this.collaborationNotificationRetries.set(requestId, attempt);
    // Nothing awaits this timer: a failure anywhere in it (the database
    // restarting, a signal refused) schedules the next attempt, never escapes.
    // Re-sending is safe: the requester deduplicates by message id.
    const timer = setTimeout(() => {
      this.collaborationNotificationRetries.delete(requestId);
      void (async () => {
        const request = (await this.deps.store.getCollaborationRequest(requestId));
        if (request && request.status !== 'pending' && !request.notifiedAt)
          await this.notifyCollaborationRequest(request, attempt);
      })().catch(() => this.scheduleCollaborationNotification(requestId, attempt + 1));
    }, Math.min(30_000, 500 * 2 ** Math.min(attempt, 6)));
    timer.unref?.();
  }

  private async reconcileCollaborationRequests(): Promise<void> {
    for (const request of (await this.deps.store.listCollaborationRequests({ status: 'pending' }))) {
      const relevant = (await this.deps.store.eventsSince(request.targetTaskId, request.afterSeq))
        .find((event) => event.type === 'push.branch'
          || (event.type === 'view.updated'
            && collaborationTargetIssueFromViewEvent(event.payload)));
      if (relevant) {
        await this.routeCollaborationEvent(relevant);
        continue;
      }
      const issue = collaborationTargetIssue(
        (await this.deps.store.getTask(request.targetTaskId))?.lastView,
        'pending',
      );
      if (issue) {
        const settled = (await this.deps.store.settleCollaborationRequests(request.targetTaskId, 'failed', {
          reason: issue.result,
        }));
        for (const item of settled) await this.notifyCollaborationRequest(item);
      }
    }
    for (const status of ['completed', 'failed'] as const) {
      for (const request of (await this.deps.store.listCollaborationRequests({ status, unnotified: true })))
        await this.notifyCollaborationRequest(request);
    }
  }

  async setTarget(token: string, taskId: string, branch: string): Promise<boolean> {
    const task = (await this.deps.store.getTask(taskId));
    (await this.require(token, 'edit_task', { projectId: task?.projectId, taskId }));
    this.assertBranchParams({ target: branch });
    let accepted: boolean;
    try {
      accepted = (await (await this.workflowHandle(taskId)).executeUpdate('setTarget', { args: [branch] })) as boolean;
    } catch {
      return false;
    }
    if (accepted) (await this.persistAcceptedTarget(taskId, branch));
    return accepted;
  }

  async setTaskPaymentPolicy(token: string, taskId: string, value: unknown): Promise<void> {
    const task = (await this.deps.store.getTask(taskId));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    value = (await this.checkedTaskPaymentPolicy(token, task, value));
    await this.budgetEdit(token, task, value, async () => { (await this.deps.store.patchTaskParams(taskId, { paymentPolicy: value })); });
  }

  /** A permission engine-free BudgetService for approval budgets (no rail is touched). */
  budgets(): BudgetService {
    return new BudgetService(this.deps.store, new PaymentRegistry());
  }

  /** Apply a task's budget change, given from the editor's approval budget when limited, and recorded on the task's pool. */
  private async budgetEdit(token: string, task: TaskRecord, next: unknown, apply: () => Promise<void>, opts: { dryRun?: boolean } = {}): Promise<void> {
    const caller = await this.deps.tokens.verify(token).catch(() => undefined);
    const before = await resolvePaymentPolicy(this.deps.store, task.projectId, task.id);
    const after = next as PaymentPolicy;
    const organizationId = (await this.deps.store.getProject(task.projectId))?.organizationId ?? 'org_personal';
    await this.budgets().budgetEdited(organizationId, task, before.budget, after.budget ?? null, after.currency ?? before.currency,
      caller ? decidingPrincipal(caller) : 'system:unknown', apply, opts);
  }

  /** A task's new cards and budget, checked: who may set them, and that they exist. */
  private async checkedTaskPaymentPolicy(token: string, task: TaskRecord, value: unknown): Promise<unknown> {
    (await this.require(token, 'manage_payments', { projectId: task.projectId, taskId: task.id }));
    // An Authorizer's budget is its forks' pool: it is topped up after it ran too.
    if (!task.params?.avatar && ['done', 'cancelled', 'failed'].includes(task.lastView?.status ?? ''))
      throw new Error('Payments are read-only after a task finishes');
    value = withPolicyCurrency(value, (await resolvePaymentPolicy(this.deps.store, task.projectId, task.id)).currency);
    (await validatePaymentPolicy(this.deps.store, task.projectId, (await this.deps.store.getProject(task.projectId))!.organizationId ?? 'org_personal', value));
    // Refused now, before anything is applied, when the editor's approval budget can't give the raise.
    await this.budgetEdit(token, task, value, async () => {}, { dryRun: true });
    return value;
  }

  /**
   * Apply an in-flight param edit (SPEC §4.5/§5.5) via the workflow's validated
   * `updateParams` update. Throws with the validator's reason if any field isn't
   * editable now (frozen after queue, or past the point of no return) — the
   * workflow validator is the single source of truth, so the gateway needn't
   * re-derive the window.
   */
  async updateParams(token: string, taskId: string, patch: Record<string, unknown>,
    options: { acceptAttenuation?: boolean | string[]; replace?: boolean; priceAsGiven?: boolean } = {}): Promise<{ applied: string[]; note?: string }> {
    const task = (await this.deps.store.getTask(taskId));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    const caller = (await this.require(token, 'edit_task', { projectId: task.projectId, taskId }));
    // Replacing every param is how a draft's or an armed task's form saves; one
    // arriving here was sent before the task started (#805).
    if (options.replace) throw new TaskStartedError('This task has already started');
    patch = colonAgentKeys(stripPlatformMetadata({ ...patch }));
    // Cards and budget are the task's, not the workflow's. A policy equal to the
    // one in force (a form sends it back whole) is no edit; a change needs
    // payment authority, checked before anything else is applied.
    let paymentPolicy: unknown;
    if (Object.hasOwn(patch, 'paymentPolicy')) {
      const current = (await resolvePaymentPolicy(this.deps.store, task.projectId, taskId));
      if (!samePaymentPolicy(withPolicyCurrency(patch.paymentPolicy, current.currency), current))
        paymentPolicy = (await this.checkedTaskPaymentPolicy(token, task, patch.paymentPolicy));
      delete patch.paymentPolicy;
    }
    // Not the workflow's and not frozen by it: they matter most after it has ended.
    let followUpTriggers: FollowUpTrigger[] | undefined;
    if (Object.hasOwn(patch, 'followUpTriggers')) {
      (await this.assertMayFollowUp(token, caller, task));
      followUpTriggers = await this.checkedFollowUpTriggers(patch.followUpTriggers, task.projectId, taskId);
      delete patch.followUpTriggers;
    }
    // Long-running mode (wiki features/long-running) is read by each turn from
    // the stored params, never by the workflow: switchable while the task runs.
    let longRunning: boolean | undefined;
    if (Object.hasOwn(patch, 'longRunning')) {
      if (typeof patch.longRunning !== 'boolean') throw new ValidationError('longRunning is true or false');
      if (['done', 'cancelled'].includes(task.lastView?.status ?? '')) throw new ValidationError('This task has ended: its mode no longer changes');
      longRunning = patch.longRunning;
      delete patch.longRunning;
    }
    this.assertBranchParams(patch);
    // A permanent co-ordinator's interval changes at any time; being one doesn't.
    const coordinatorEdit = Object.hasOwn(patch, 'coordinator');
    if (coordinatorEdit) {
      if (!coordinatorSetting(task.params)) throw new ValidationError("Only a task queued as a permanent co-ordinator has a check-in interval");
      const setting = normalizeCoordinatorSetting(patch.coordinator);
      if (!setting) throw new ValidationError("A permanent co-ordinator stays one: retire it to stop it (its stage menu's Retire)");
      patch.coordinator = setting;
    }
    // A running task may resize its computer, not swap it for another one.
    const project = (await this.deps.store.getProject(task.projectId));
    const computerBefore = project && Object.prototype.hasOwnProperty.call(patch, 'computer')
      ? (await this.deps.store.effectiveTaskConfig(project, taskId)) : undefined;
    let priceBy: MaxPriceSetter | undefined;
    if (project && computerBefore) {
      if (!computerResizable(task.lastView)) throw new ValidationError('this task\'s computer can\'t be resized: the task has ended');
      try { assertInFlightComputerEdit(computerOf(computerBefore), normalizeComputer(patch.computer) ?? {}); }
      catch (error) { throw new ValidationError(error instanceof Error ? error.message : String(error)); }
      // What never changes in flight can't be dropped either: an edit replaces
      // the task's Computer whole, and one naming only a provider and sizes made
      // a desktop task's next machine headless (#1001).
      let own: ComputerSpec = {};
      try { own = normalizeComputer(task.params?.computer) ?? {}; } catch { own = {}; }
      const next: ComputerSpec = { ...(own.flavor ? { flavor: own.flavor } : {}), ...(own.network ? { network: own.network } : {}),
        ...(await this.taskComputer(project, { computer: patch.computer })) };
      // Its max price (wiki features/compute-routing § Max price) is what
      // someone set, so an edit that names none keeps it as it is — a resize
      // never re-prices it — and only null clears it. A size it can't buy
      // stops the task for a person with Allow / Run on (#1297).
      const cleared = (patch.computer as { maxPriceMicrosPerHour?: unknown } | null)?.maxPriceMicrosPerHour === null;
      if (next.maxPriceMicrosPerHour == null && own.maxPriceMicrosPerHour != null && !options.priceAsGiven && !cleared)
        next.maxPriceMicrosPerHour = own.maxPriceMicrosPerHour;
      patch.computer = Object.keys(next).length ? next : null;
      priceBy = maxPriceSetter({ price: own.maxPriceMicrosPerHour, setter: task.params?.[MAX_PRICE_BY_PARAM] as MaxPriceSetter | undefined },
        next.maxPriceMicrosPerHour, await this.priceSetter(caller));
    }
    // An in-flight edit can introduce a `resumeFrom` pointer at another task —
    // the same source-side conversation check as createTask/updateArmedParams.
    (await this.validateAndAuthorizeResumeSources(token, patch, task.projectId));
    // Human routes are the fields whose validity the deterministic sandbox cannot
    // judge: "does @qa resolve to a human here?" is a store question. Assert them
    // up front so a re-route can never park a gate or input pause invisibly.
    // Who reviews a task, and who answers its questions, is a reviewer's
    // decision: the Do agent holds task:edit for its own parameters, and without
    // this it could patch `confirm.layers` to `[]` and skip its own Review gate.
    // An agent whose authorization carries `review:approve` (maintainer and
    // above) may re-route, like the human it stands in for.
    const mayRoute = caller.kind !== 'agent' || allows(caller.caps, 'review:approve');
    const confirmer = (await this.confirmerFieldOf(task));
    if (confirmer && patch[confirmer.field.name] !== undefined) {
      if (!mayRoute) throw new CapabilityError('changing who reviews a task needs review:approve (a maintainer-level authorization)');
      (await this.assertHumanRoutes(task, confirmer.manifest, { [confirmer.field.name]: patch[confirmer.field.name] } as ValueMap));
    }
    const responder = (await this.responderFieldOf(task));
    if (responder && patch[responder.field.name] !== undefined) {
      if (!mayRoute) throw new CapabilityError('changing who answers a task\'s questions needs review:approve (a maintainer-level authorization)');
      (await this.assertHumanRoutes(task, responder.manifest, { [responder.field.name]: patch[responder.field.name] } as ValueMap));
    }
    // The re-routed agents' own authority is attenuated against this caller
    // BEFORE the workflow sees the route, so a refused grant changes nothing.
    const routeFields = { responder: responder?.field.name, confirm: confirmer?.field.name };
    const prior = this.storedAgentAuthorizations(task);
    const specs = agentSpecsByParticipant(patch, routeFields);
    const keysOf = (name: string) => [...new Set([...specs.keys(), ...Object.keys(prior)])].filter((key) =>
      name === routeFields.confirm ? key.startsWith('confirm') : name === routeFields.responder ? key === 'responder' : name === `agent:${key}`);
    const routed = Object.keys(patch).filter((name) => name === routeFields.confirm || name === routeFields.responder
      || CALLED_AGENT_FIELD.test(name));
    const computed = routed.length
      ? (await this.nextAgentAuthorizations(token, caller, task, specs,
        { keys: routed.flatMap(keysOf), mayAttenuate: false, accept: options.acceptAttenuation }))
      : undefined;
    try {
      // The workflow judges every other field's window; the Computer is the
      // platform's (computerResizable), so it never reaches a workflow — an
      // older one, started before the Computer existed, would refuse it.
      const { computer: _computer, ...workflowPatch } = patch;
      // A run that failed has no workflow to ask: its next run reads the params.
      if (task.lastView?.status === 'failed') delete workflowPatch.coordinator;
      const result = Object.keys(workflowPatch).length
        ? (await (await this.workflowHandle(taskId)).executeUpdate('updateParams', { args: [workflowPatch] })) as { applied: string[] }
        : { applied: [] as string[] };
      const applied = routed.filter((name) => result.applied.includes(name));
      if (computed && applied.length) {
        const current = this.storedAgentAuthorizations((await this.deps.store.getTask(taskId)) ?? task);
        for (const key of applied.flatMap(keysOf)) {
          if (computed[key]) current[key] = computed[key];
          else delete current[key];
        }
        (await this.deps.store.patchTaskParams(taskId, { _agentAuthorization: current }));
      }
      if (coordinatorEdit) {
        (await this.deps.store.patchTaskParams(taskId, { coordinator: patch.coordinator }));
        result.applied = [...new Set([...result.applied, 'coordinator'])];
      }
      // The workflow accepted the edit window; the Computer itself is read from
      // the task's params by whatever makes its next machine (runners.ts sweep,
      // checkpoint restore, a retry's world). A world made before machines were
      // recorded learns the size it was made at, so the sweep can see the change.
      if (computerBefore) {
        (await this.deps.store.patchTaskParams(taskId, { computer: patch.computer, [MAX_PRICE_BY_PARAM]: priceBy ?? null }));
        const world = (await this.deps.store.currentWorld(taskId));
        if (world && !world.meta?.computer && !LOCAL_WORLD_KINDS.includes(world.kind))
          (await this.deps.store.updateWorldMeta(world, { computer: machineShape(computerBefore) }).catch(() => undefined));
        result.applied = [...new Set([...result.applied, 'computer'])];
        // A VM world's disk grows now, under the running agent (vm/provider.ts).
        const resized = await this.resizeInPlace(taskId).catch(() => ({ inPlace: true, grown: undefined }));
        const grown = resized.grown;
        // A running world moves only once it parks, which a turn or a job wait
        // never does: tell the agent, unless it asked for the size itself.
        const change = caller.taskId === taskId ? undefined : await this.computerChange(taskId).catch(() => undefined);
        const live = (await this.deps.store.worldState(taskId)) === 'ready';
        if (change && !task.lastView?.outOfDisk && live)
          (await this.deliverWorkflowMessage(taskId, computerChangeNotice(change, resized.inPlace)).catch(() => undefined));
        else if (grown?.disk === 'grown' && live && caller.taskId !== taskId && !task.lastView?.outOfDisk)
          (await this.deliverWorkflowMessage(taskId, diskGrownNotice(grown.machine.diskGb)).catch(() => undefined));
        else if (grown?.restart && live && caller.taskId !== taskId && !task.lastView?.outOfDisk)
          (await this.deliverWorkflowMessage(taskId, diskAtStartNotice(grown.machine.diskGb)).catch(() => undefined));
      }
      if (longRunning !== undefined) {
        (await this.deps.store.patchTaskParams(taskId, { longRunning }));
        result.applied = [...result.applied, 'longRunning'];
        const event = { taskId, type: 'long-running.changed', ts: Date.now(), payload: { longRunning, by: caller.principal } };
        const seq = await this.deps.store.appendEvent(event);
        this.deps.bus?.emit({ ...event, seq });
        // How the mode works reaches a session that began without it once
        // (wiki features/long-running): the Do agent that switched itself on
        // reads it in this answer; anyone else's switch is told on its next turn.
        // Each agent that keeps Notes (the main one, those called in) is told
        // once, of its own page.
        const switcher = caller.taskId === taskId ? notesAgent(caller.participant ?? (caller.role && caller.role !== 'do' ? caller.role : MAIN_AGENT)) : undefined;
        for (const agent of new Set([MAIN_AGENT, ...this.taskAgentKeys(task).filter((key) => notesAgent(key)), ...(switcher ? [switcher] : [])])) {
          if (longRunning && agent === switcher) {
            const notes = await this.taskNotes(token, taskId, { agent }).catch(() => undefined);
            (result as { note?: string }).note = longRunningSwitchedText(!!notes && !notes.content.trim(),
              agent === MAIN_AGENT || !notes ? undefined : { agent, path: notes.path });
            (await this.deps.store.kvSet(longRunningToldKey(taskId, agent), String(Date.now())));
          } else (await this.deps.store.kvDelete(longRunningToldKey(taskId, agent)));
        }
      }
      // Read at each spend, so it applies from the next one.
      if (paymentPolicy !== undefined) {
        await this.budgetEdit(token, task, paymentPolicy, async () => { (await this.deps.store.patchTaskParams(taskId, { paymentPolicy })); });
        result.applied = [...result.applied, 'paymentPolicy'];
      }
      if (followUpTriggers) {
        (await this.saveFollowUpTriggers(taskId, followUpTriggers));
        result.applied = [...result.applied, 'followUpTriggers'];
      }
      (await this.updateAgentSnapshot(taskId, patch, result.applied));
      if (result.applied.includes('target') && typeof patch.target === 'string')
        (await this.persistAcceptedTarget(taskId, patch.target));
      // Unlike target (published in the live view) and agents (kept in their
      // effective snapshot), the Responder has no separate projection. Persist an
      // accepted route so refreshes and later edits show the route actually in play.
      // An agent called in with `@` likewise keeps its spec only in params.
      const persisted = applied.filter((name) => name !== routeFields.confirm);
      if (persisted.length) (await this.deps.store.patchTaskParams(taskId,
        Object.fromEntries(persisted.map((name) => [name, patch[name]]))));
      if (confirmer && result.applied.includes(confirmer.field.name))
        await this.shareConfirmerAcrossAttempts(task!, confirmer.field.name, patch[confirmer.field.name]);
      return result;
    } catch (e) {
      if (e instanceof EndedRunError) throw e;
      throw new Error(unwrapCause(e));
    }
  }

  /** What the account a world runs on allows: the one it was made on
   * (`meta.funding`), whatever the organization connected since. */
  private async worldLimits(world: { kind: string; meta?: Record<string, unknown> }, organizationId: string) {
    const scope = world.meta?.funding === 'managed' ? MANAGED_COMPUTE : organizationId;
    return (await this.deps.providerConnections?.limits?.(scope, world.kind)) ?? ({} as import('../domain/computer-limits.js').ComputerLimits);
  }

  /** Grow a running VM world's disk now (its CPU and memory follow at the next
   * start), recording what changed; undefined for providers that cannot. */
  private async resizeInPlace(taskId: string): Promise<{ inPlace: boolean;
    grown?: { disk: 'grown' | 'unchanged'; restart?: boolean; machine: { diskGb: number } } }> {
    const world = (await this.deps.store.currentWorld(taskId));
    const provider = world && this.deps.worlds ? (() => { try { return this.deps.worlds!.get(world.kind); } catch { return undefined; } })() : undefined;
    if (!world || !provider?.resize) return { inPlace: false };
    const change = await this.computerChange(taskId);
    // Another provider: the world moves at its next park instead.
    if (change?.provider) return { inPlace: false };
    // A parked one too, as Bigger disk does: a Retry right after Save then
    // wakes it on the bigger disk, not the full one (pramana#231).
    if (!['ready', 'parked'].includes((await this.deps.store.worldState(taskId)) ?? '') || !change?.to.diskGb
      || change.to.diskGb <= (change.from.diskGb ?? 0)) return { inPlace: true };
    return { inPlace: true, grown: await this.deps.worlds!.withOperation(taskId, async () => {
      const result = await provider.resize!(world as import('../world/types.js').WorldHandle, { ...change.from, diskGb: change.to.diskGb });
      (await this.deps.store.updateWorldMeta(world, { computer: { ...change.from, diskGb: change.to.diskGb }, machine: result.machine }));
      return result;
    }) };
  }

  /**
   * Grow a VM world's disk to `diskGb` now, whether it runs or is parked, and
   * record it (Bigger disk). True when it has that disk now; false when its
   * provider grows disks only at a start or through a move. An account with no
   * room refuses: a ValidationError naming why, unless the task is on "Any",
   * whose world then moves to an account with room at its next park.
   */
  private async growParkedOrRunningDisk(taskId: string, diskGb: number, any: boolean): Promise<boolean> {
    const world = await this.deps.store.currentWorld(taskId);
    if (!world || !['ready', 'parked'].includes((await this.deps.store.worldState(taskId)) ?? '') || diskGrowsAtStart(world.kind)) return false;
    let provider: import('../world/types.js').WorldProvider | undefined;
    try { provider = this.deps.worlds?.get(world.kind); } catch { provider = undefined; }
    if (!provider?.resize || !this.deps.worlds) return false;
    const recorded = (world.meta?.computer as MachineShape | undefined) ?? {};
    try {
      return await this.deps.worlds.withOperation(taskId, async () => {
        const result = await provider!.resize!(world as import('../world/types.js').WorldHandle, { ...recorded, diskGb });
        (await this.deps.store.updateWorldMeta(world, { computer: { ...recorded, diskGb }, machine: result.machine }));
        return result.machine.diskGb >= diskGb;
      });
    } catch (error) {
      if (any && capacityCause(error)) return false;
      throw new ValidationError(error instanceof Error ? error.message : String(error));
    }
  }

  /** A cloud task's last measured disk and memory, and the largest disk its
   * provider account allows. Undefined for a task with no cloud computer. */
  private async computerUsage(taskId: string, outOfDisk?: boolean): Promise<TaskView['usage']> {
    const raw = await this.deps.store.kvGet(`world-usage:${taskId}`);
    let reading: TaskView['usage'] | undefined;
    try { reading = raw ? JSON.parse(raw) : undefined; } catch { reading = undefined; }
    if (!reading && !outOfDisk) return undefined;
    // The task's metadata, not its conversation: a task view is read often.
    const task = await this.deps.store.taskMetadataAsync(taskId);
    const project = task && (await this.deps.store.getProject(task.projectId));
    // Where it runs now, on the account it was made on; before it has a
    // world, the provider its Computer names.
    const world = await this.deps.store.currentWorld(taskId);
    let provider: string | undefined;
    let maxDiskGb: number | undefined;
    if (project && world && isRemoteWorldKind(world.kind)) {
      provider = world.kind;
      maxDiskGb = (await this.worldLimits(world, project.organizationId ?? 'org_personal')).diskGb;
    } else if (project) {
      let own: ComputerSpec | undefined;
      try { own = normalizeComputer(task?.params?.computer); } catch { own = undefined; }
      provider = own?.provider ?? (await this.deps.store.effectiveProjectConfig(project)).worldProvider;
      maxDiskGb = provider ? (await this.deps.providerConnections?.limits?.(project.organizationId ?? 'org_personal', provider))?.diskGb : undefined;
    }
    return { at: reading?.at ?? 0, ...(provider ? { provider } : {}), ...(reading?.disk ? { disk: reading.disk } : {}),
      ...(reading?.memory ? { memory: reading.memory } : {}), ...(maxDiskGb != null ? { maxDiskGb } : {}) };
  }

  /**
   * Bigger disk (wiki features/computers): give a task's computer more disk, up
   * to its provider account's ceiling (the default). Only the disk changes. A
   * task stopped by its full disk is woken, and its agent told how to reach the
   * new size; at the ceiling there is nothing bigger to give.
   */
  async biggerDisk(token: string, taskId: string, requested?: number): Promise<{ diskGb: number; maxDiskGb: number; applied: string[] }> {
    const task = (await this.deps.store.getTask(taskId));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    const caller = (await this.require(token, 'edit_task', { projectId: task.projectId, taskId }));
    const project = (await this.deps.store.getProject(task.projectId));
    if (!project) throw new NotFoundError(`no project ${task.projectId}`);
    const config = await this.deps.store.effectiveTaskConfig(project, taskId);
    // The disk grows where the task runs (a world on "Any" stays put; more
    // than its account allows is a move, made from Parameters).
    const world = await this.deps.store.currentWorld(taskId);
    const provider = world && isRemoteWorldKind(world.kind) ? world.kind : config.worldProvider ?? 'worktree';
    const maxDiskGb = world && isRemoteWorldKind(world.kind)
      ? (await this.worldLimits(world, project.organizationId ?? 'org_personal')).diskGb
      : (await this.deps.providerConnections?.limits?.(project.organizationId ?? 'org_personal', provider))?.diskGb;
    if (maxDiskGb == null) throw new ValidationError('this task\'s computer has no provider disk to grow');
    const usage = await this.computerUsage(taskId, true).catch(() => undefined);
    const current = usage?.disk ? Math.round(usage.disk.totalMb / 1024) : config.resources?.diskGb;
    // What it needs, measured from what filled it (domain/disk-growth.ts), not
    // the account's ceiling: pramana#231 asked a Hetzner account with 384 GB of
    // volume space left for 1024 GB, which it refused.
    const data = current != null && requested == null ? await setupDataNeed(this.deps.store, task.projectId).catch(() => undefined) : undefined;
    const diskGb = requested ?? (current != null ? Math.min(maxDiskGb, outgrownDiskGb(current, data?.bytes ?? 0)) : maxDiskGb);
    if (!Number.isInteger(diskGb) || diskGb < 1) throw new ValidationError('Disk must be a whole number of GB');
    if (diskGb > maxDiskGb) throw new ValidationError(`Disk can be at most ${maxDiskGb} GB on this ${providerLabel(provider)} account`);
    if (current != null && diskGb <= current)
      throw new ValidationError(current >= maxDiskGb
        ? `This computer already has the largest disk this ${providerLabel(provider)} account allows (${maxDiskGb} GB)`
        : `This computer already has ${current} GB of disk`);
    const own = normalizeComputer(task.params.computer) ?? {};
    // A VM world's disk grows before anyone is told it did: a parked one too,
    // which waits for nothing but this (pramana#231: told "It now has 1024 GB,
    // grown in place", the agent woke on the full disk the sweep had not grown
    // yet, twice). An account with no room says so here, to the person asking;
    // on "Any" the world moves to an account that has room instead.
    const grownNow = await this.growParkedOrRunningDisk(taskId, diskGb, isAnyProvider(config.worldProvider));
    const { applied } = await this.updateParams(token, taskId, { computer: { ...own, diskGb } });
    // A stopped task waits for a message or a Retry; this message is both, and
    // says what changed. The agent asking for itself needs neither.
    if (task.lastView?.outOfDisk && caller.taskId !== taskId) {
      const world = await this.deps.store.currentWorld(taskId);
      const inPlace = grownNow || Boolean(world && diskGrowsAtStart(world.kind)
        && (() => { try { return this.deps.worlds?.get(world.kind).resize; } catch { return undefined; } })());
      (await this.deliverWorkflowMessage(taskId, world && inPlace && diskGrowsAtStart(world.kind)
        ? biggerDiskAtStartNotice(diskGb) : biggerDiskNotice(diskGb, current, inPlace)).catch(() => undefined));
    }
    return { diskGb, maxDiskGb, applied };
  }

  /**
   * Free a task's computer now (wiki features/computers): its world is
   * checkpointed and its machine and disk deleted at the provider, so it
   * counts against no limit and bills nothing until the task next runs (which
   * restores the checkpoint; Git-ignored files and processes do not come
   * back). A task that finished normally is just deleted. Not while it works.
   */
  /** The project's ready image on each provider its tasks used (Project Settings → Environment). */
  async readyImageStatus(token: string, projectId: string): Promise<{ images: import('../world/ready-images.js').ReadyImageStatus[] }> {
    if (!(await this.deps.store.getProject(projectId))) throw new NotFoundError(`no project ${projectId}`);
    (await this.require(token, 'project:settings:read', { projectId }));
    return { images: this.deps.readyImages ? await this.deps.readyImages.status(projectId) : [] };
  }

  /** Build the project's ready image again at the next sweep (within a minute), on `provider` or every provider it has one for. */
  async rebuildReadyImage(token: string, projectId: string, provider?: string): Promise<{ providers: string[] }> {
    if (!(await this.deps.store.getProject(projectId))) throw new NotFoundError(`no project ${projectId}`);
    (await this.require(token, 'project:settings:write', { projectId }));
    if (!this.deps.readyImages) throw new ValidationError('this installation keeps no ready images');
    const providers = await this.deps.readyImages.requestRebuild(projectId, provider);
    if (!providers.length) throw new ValidationError('No ready image to rebuild: a task must start first, on your own E2B account with Early access on.');
    return { providers };
  }

  async releaseComputer(token: string, taskId: string): Promise<{ state: 'hibernated' | 'released' }> {
    const task = (await this.deps.store.getTask(taskId));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    (await this.require(token, 'edit_task', { projectId: task.projectId, taskId }));
    if (!this.deps.worldLifecycle) throw new ValidationError('this installation cannot free computers');
    try { return await this.deps.worldLifecycle.release(taskId); }
    catch (error) { throw new ValidationError(error instanceof Error ? error.message : String(error)); }
  }

  /**
   * Bring a sub-task's project data into its parent's world now, before it is
   * confirmed, so the parent can test the merged work with it (its code comes
   * with import_task_branch). Its Confirm then delivers only what changed
   * since. Not while the sub-task works: its copy must hold still to be saved.
   */
  async deliverSubTaskData(token: string, taskId: string, options: { verify?: boolean } = {}): Promise<{ taken: import('../world/resources.js').ResourceRefresh[] }> {
    const task = (await this.deps.store.getTask(taskId));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    (await this.require(token, 'edit_task', { projectId: task.projectId, taskId }));
    if (!task.parentTaskId) throw new ValidationError('only a sub-task delivers data to a parent');
    if (task.lastView?.status === 'active') throw new ValidationError('the sub-task is working; ask again when it pauses or reaches Review');
    if (!this.deps.resources) throw new ValidationError('this installation has no project data');
    try { return { taken: await this.deps.resources.deliverNow(taskId, options.verify ? { verify: true } : {}) }; }
    catch (error) { throw new ValidationError(error instanceof Error ? error.message : String(error)); }
  }

  /**
   * What each task of an organization holds at its cloud providers — running,
   * parked or lost machines and their disks — in the projects the caller can
   * read: one place to see why a provider's limit is full, and what to free.
   */
  async listComputers(token: string, organizationId: string): Promise<{ computers: HeldComputer[] }> {
    if (!(await this.deps.store.getOrganization(organizationId))) throw new NotFoundError(`no such organization ${organizationId}`);
    const projects = await this.deps.store.listOrganizationProjects(organizationId);
    const readable: Project[] = [];
    for (const project of projects)
      if ((await this.authz.check(token, 'task:read', { projectId: project.id, organizationId })).ok) readable.push(project);
    if (!readable.length) {
      (await this.require(token, 'get_task', { organizationId }));
      return { computers: [] };
    }
    const names = new Map(readable.map((project) => [project.id, project.name]));
    const editable = new Map<string, boolean>();
    const computers: HeldComputer[] = [];
    for (const held of await this.deps.store.heldWorlds(readable.map((project) => project.id))) {
      if (!isRemoteWorldKind(held.handle.kind)) continue; // a host's own worktree holds nothing at a provider
      if (!editable.has(held.task.projectId))
        editable.set(held.task.projectId, (await this.authz.check(token, 'task:edit', { projectId: held.task.projectId, taskId: held.task.id })).ok);
      const machine = held.handle.meta?.computer as MachineShape | undefined;
      computers.push({
        taskId: held.task.id, ...(held.task.num != null ? { num: held.task.num } : {}),
        ...(held.task.attempt ? { attempt: held.task.attempt } : {}), title: held.task.title,
        projectId: held.task.projectId, projectName: names.get(held.task.projectId) ?? held.task.projectId,
        ...(held.task.status ? { taskStatus: held.task.status } : {}),
        provider: held.handle.kind, state: held.state as HeldComputer['state'], since: held.updatedAt,
        ...(machine ? { machine } : {}),
        releasable: held.task.status !== 'active' && (editable.get(held.task.projectId) ?? false),
      });
    }
    return { computers };
  }

  /** The machine a task's Computer asks for, when its world runs on another
   * (another size, or another provider the task itself chose). */
  private async computerChange(taskId: string): Promise<ComputerChange | undefined> {
    const world = (await this.deps.store.currentWorld(taskId));
    const task = world && (await this.deps.store.getTask(taskId));
    const project = task && (await this.deps.store.getProject(task.projectId));
    if (!world || !project) return undefined;
    // Auto's sizes are the world's own, raised when it ran out of memory (auto-size.ts).
    const config = (await sizedTaskConfig(this.deps.store, project, taskId, { world })).config;
    const to = machineShape(config);
    const from = (world.meta?.computer as MachineShape | undefined) ?? to;
    const target = await taskProvider(this.deps.store, taskId);
    let provider = target && target !== world.kind ? { from: world.kind, to: target } : undefined;
    // "Any" keeps a world where it runs until it asks for more than that
    // account allows: then it moves to whatever fits (compute-router.ts).
    if (!provider && !target && isAnyProvider(config.worldProvider) && isRemoteWorldKind(world.kind)) {
      try { assertComputerFits(to, await this.worldLimits(world, project.organizationId ?? 'org_personal'), world.kind); }
      catch { provider = { from: world.kind, to: ANY_PROVIDER }; }
    }
    return sameMachine(from, to) && !provider ? undefined : { from, to, ...(provider ? { provider } : {}) };
  }

  /** Keep the workflow's accepted destination, stored task snapshot, and durable
   * world handle coherent. The immutable base/baseSha deliberately do not move:
   * retargeting changes where work lands, not where its custody chain began. */
  private async persistAcceptedTarget(taskId: string, target: string): Promise<void> {
    const task = (await this.deps.store.getTask(taskId));
    // Repositories that shared the common target follow it, as their checkouts
    // do (unpinned); one with a target of its own keeps it.
    const repoBranches = normalizeRepoBranches(task?.params.repoBranches);
    if (task) (await this.deps.store.updateTaskParams(taskId, { ...task.params, target,
      ...(repoBranches ? { repoBranches: Object.fromEntries(Object.entries(repoBranches).map(([source, entry]) =>
        [source, entry.target === task.params.target ? { ...entry, target } : entry])) } : {}),
      [REPOSITORY_BRANCHES_RESOLVED_PARAM]: true }));
    const world = (await this.deps.store.currentWorld(taskId));
    if (world) (await this.deps.store.updateCurrentWorldTarget(taskId, target));
  }

  /** The task's Review-route field (if its workflow has one) with the manifest it came from. */
  private async confirmerFieldOf(task: TaskRecord): Promise<{ field: FieldSpec; manifest: WorkflowManifest } | undefined> {
    const organizationId = (await this.deps.store.getProject(task.projectId))?.organizationId;
    const start = this.resolveStart(task.workflow, task.workflowVersion, organizationId);
    const field = start?.manifest.params.find((f) => f.type === 'confirmer');
    return start && field ? { field, manifest: start.manifest } : undefined;
  }

  /** The task's ordinary-input route, resolved from its pinned workflow package. */
  private async responderFieldOf(task: TaskRecord): Promise<{ field: FieldSpec; manifest: WorkflowManifest } | undefined> {
    const organizationId = (await this.deps.store.getProject(task.projectId))?.organizationId;
    const start = this.resolveStart(task.workflow, task.workflowVersion, organizationId);
    const field = start?.manifest.params.find((f) => f.type === 'responder');
    return start && field ? { field, manifest: start.manifest } : undefined;
  }

  /**
   * A confirmer belongs to the LOGICAL task, not one attempt (activities/core.ts) —
   * sibling attempts must never review against divergent routes. So an accepted
   * in-flight re-route is written through to the shared intent snapshot and pushed
   * into every other live attempt. A sibling that rejects it has already passed its
   * own gate (or its point of no return); it keeps the route it actually used.
   */
  private async shareConfirmerAcrossAttempts(task: TaskRecord, field: string, confirmer: unknown): Promise<void> {
    (await this.deps.store.setIntentConfirmer(task.intentId ?? task.id, field, confirmer, { inFlight: true }));
    for (const sibling of (await this.deps.store.attemptGroup(task.intentId ?? task.id))?.attempts ?? []) {
      if (sibling.id === task.id || sibling.params?.draft) continue;
      try {
        await this.deps.client.workflow.getHandle(sibling.id).executeUpdate('updateParams', { args: [{ [field]: confirmer }] });
      } catch { /* already past its gate — it keeps the route it played */ }
    }
  }

  /**
   * Change the policy of a compatible running workflow without replacing its
   * Temporal execution. The workflow update is authoritative and validates the
   * lifecycle window; only after it accepts do we change the searchable record.
   */
  async changeWorkflow(
    token: string,
    taskId: string,
    workflow: string,
  ): Promise<{ workflow: 'software-dev' | 'goal'; task?: TaskRecord }> {
    const task = (await this.deps.store.getTask(taskId));
    (await this.require(token, 'edit_task', { projectId: task?.projectId, taskId }));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    // Goal is retired, so the one compatible switch left is a Goal task's way
    // back to Software Dev (asking for the mode a task already has is a no-op).
    if (RETIRED_WORKFLOWS.has(workflow) && task.workflow !== workflow) throw new Error(RETIRED_WORKFLOW_HINT);
    if (workflow !== 'software-dev' && workflow !== 'goal') {
      throw new Error('only Software Dev and Goal are compatible in-flight');
    }
    // A draft has no Temporal execution yet, so its workflow is ordinary editable
    // task metadata. Re-pin it to the target definition in place: identity, notes,
    // tags, authorization and sparse parameters all survive the form change.
    if (task.params?.draft) {
      const project = (await this.deps.store.getProject(task.projectId));
      const start = this.resolveStart(workflow, (await this.workflowPinFor(task.projectId, workflow)), project?.organizationId);
      if (!start) throw new Error(`workflow "${workflow}" is not available to this organization`);
      (await this.deps.store.setDraftWorkflow(taskId, workflow, start.manifest.version));
      return { workflow, task: (await this.deps.store.getTask(taskId))! };
    }
    try {
      const result = (await this.endedAware(taskId, this.deps.client.workflow.getHandle(taskId))
        .executeUpdate('changeWorkflow', { args: [workflow] })) as { workflow: 'software-dev' | 'goal' };
      (await this.deps.store.setTaskWorkflow(taskId, result.workflow));
      return result;
    } catch (e) {
      if (e instanceof EndedRunError) throw e;
      throw new Error(unwrapCause(e));
    }
  }

  /** Move a waiting task to the front of a merge queue. `domain` may be left
   * out: it is then the one queue the task waits in. */
  async reorderQueue(token: string, domain: string | undefined, taskId: string): Promise<void> {
    const task = (await this.deps.store.getTask(taskId));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    (await this.require(token, 'reorder_queue', { projectId: task.projectId, taskId }));
    const slot = await this.mergeQueueSlot(task, domain);
    if (!slot.waiting) return; // it holds the slot: already first
    await this.deps.client.workflow.getHandle(mergeQueueId(slot.domain)).signal(SIG_PRIORITIZE, { taskId });
  }

  /**
   * Reposition a queued task (drag-and-drop / move-to-bottom): place `taskId`
   * immediately before `beforeTaskId`, or at the end when no anchor is given.
   */
  async moveQueueItem(token: string, domain: string | undefined, taskId: string, beforeTaskId?: string): Promise<void> {
    const task = (await this.deps.store.getTask(taskId));
    if (!task) throw new NotFoundError(`no task ${taskId}`);
    (await this.require(token, 'reorder_queue', { projectId: task.projectId, taskId }));
    if (beforeTaskId && (await this.deps.store.getTask(beforeTaskId))?.projectId !== task.projectId)
      throw new CapabilityError('cannot reorder across project authorization boundaries');
    const slot = await this.mergeQueueSlot(task, domain);
    if (!slot.waiting) return; // the merging task keeps its slot
    await this.deps.client.workflow.getHandle(mergeQueueId(slot.domain)).signal(SIG_REORDER, { taskId, beforeTaskId });
  }

  /**
   * Where `task` is in a merge queue, asked of the queue's coordinator — the
   * one fact; a task view lags it and, under a GitHub fallback landing, lists
   * no domain while the task waits (tavya-error 74182cbb9ce13d59). Never starts
   * a coordinator, so a reorder cannot create one for an arbitrary string
   * (PL-5). A domain the task is not in is the caller's mistake: a 409 naming
   * the queues it does wait in. With no domain, the one it waits in.
   */
  private async mergeQueueSlot(task: TaskRecord, domain: string | undefined): Promise<{ domain: string; waiting: boolean }> {
    const membership = async (candidate: string): Promise<'waiting' | 'merging' | undefined> => {
      let view: { queue?: unknown; current?: unknown };
      try {
        view = (await this.deps.client.workflow.getHandle(mergeQueueId(candidate)).query(QRY_QUEUE)) as typeof view;
      } catch (error) {
        if (error instanceof WorkflowNotFoundError) return undefined;
        throw error;
      }
      if (view?.current === task.id) return 'merging';
      return Array.isArray(view?.queue) && view.queue.includes(task.id) ? 'waiting' : undefined;
    };
    if (domain) {
      const found = await membership(domain);
      if (found) return { domain, waiting: found === 'waiting' };
    }
    // Only to name where the task is: a candidate whose coordinator cannot answer is skipped.
    const named = (await Promise.all(mergeQueueCandidates(task).filter((candidate) => candidate !== domain)
      .map(async (candidate) => ({ candidate, found: await membership(candidate).catch(() => undefined) }))))
      .filter((entry) => entry.found);
    const list = (entries: typeof named) => entries.map((entry) => `"${entry.candidate}"`).join(', ');
    if (!domain) {
      const waiting = named.filter((entry) => entry.found === 'waiting');
      if (waiting.length === 1) return { domain: waiting[0]!.candidate, waiting: true };
      if (waiting.length > 1)
        throw new ValidationError(`task ${task.id} waits in several merge queues (${list(waiting)}): name one as domain`);
      if (named.length) return { domain: named[0]!.candidate, waiting: false }; // merging: already first
    }
    throw new ConflictError(domain
      ? `task ${task.id} is not in merge queue "${domain}"; ${named.length ? `it is in ${list(named)}` : 'it is not waiting in any merge queue'}`
      : `task ${task.id} is not waiting in any merge queue`);
  }

  async queueView(token: string, domain: string, projectId?: string): Promise<{ queue: string[]; current?: string }> {
    (await this.require(token, 'queue:read', projectId ? { projectId } : undefined));
    // A merge-queue domain spans whatever tasks were enqueued into it — other
    // projects', and other organizations' when they share a repository. Return
    // only the ids this token could read queue state for (its project, project
    // list or organization), narrowed to `projectId` when one is named.
    try {
      const view = (await this.deps.client.workflow.getHandle(mergeQueueId(domain)).query('queue')) as { queue: string[]; current?: string };
      const belongs = async (id: string | undefined) => {
        const task = id ? (await this.deps.store.taskMetadataAsync(id)) : undefined;
        if (!task || (projectId && task.projectId !== projectId)) return false;
        const organizationId = (await this.deps.store.getProject(task.projectId))?.organizationId ?? 'org_personal';
        return (await this.authz.check(token, 'queue:read', { projectId: task.projectId, taskId: task.id, organizationId })).ok;
      };
      return { queue: (await __asyncCollections.filter(view.queue, async (id) => (await belongs(id)))), ...((await belongs(view.current)) ? { current: view.current } : {}) };
    } catch {
      return { queue: [] };
    }
  }

  async agentQueueView(token: string, requestedOrganizationId?: string): Promise<{ capacity: number; queue: any[]; current: any[] }> {
    // The host agent-queue is a queue surface, not a task read: bind it to the
    // same `queue:read`/`queue:write` pair the gateway route uses, so a
    // maintainer (queue:*) is not refused by one layer and allowed by the other.
    const caller = (await this.require(token, 'queue:read', requestedOrganizationId
      ? { organizationId: requestedOrganizationId }
      : undefined));
    const organizationId = requestedOrganizationId
      ?? caller.organizationId
      ?? (caller.projectId ? (await this.deps.store.getProject(caller.projectId))?.organizationId : undefined);
    if (this.deps.store.hosted && !organizationId)
      throw new CapabilityError('hosted agent queues require an organization scope');
    if (organizationId && !requestedOrganizationId)
      (await this.require(token, 'queue:read', { organizationId }));
    if (this.deps.store.hosted) {
      const entitlements = (await this.deps.store.organizationEntitlements(organizationId!));
      const fallback = entitlements.agentRunAdmissionAllowed
        ? entitlements.maxActiveAgentRuns ?? 0
        : 0;
      try {
        return (await this.deps.client.workflow.getHandle(agentQueueId(organizationId)).query(QRY_AGENT_QUEUE)) as any;
      } catch {
        return { capacity: fallback, queue: [], current: [] };
      }
    }
    const saved = Number((await this.deps.store.getSettings('global', 'agent-queue'))?.capacity);
    const fallback = Number.isFinite(saved) && saved > 0 ? Math.floor(saved) : 3;
    try {
      return (await this.deps.client.workflow.getHandle(agentQueueId()).query(QRY_AGENT_QUEUE)) as any;
    } catch {
      return { capacity: fallback, queue: [], current: [] };
    }
  }

  async moveAgentQueueItem(token: string, turnId: string, beforeTurnId?: string,
    requestedOrganizationId?: string): Promise<void> {
    const caller = (await this.require(token, 'reorder_queue', requestedOrganizationId
      ? { organizationId: requestedOrganizationId }
      : undefined));
    const organizationId = requestedOrganizationId
      ?? caller.organizationId
      ?? (caller.projectId ? (await this.deps.store.getProject(caller.projectId))?.organizationId : undefined);
    if (this.deps.store.hosted && !organizationId)
      throw new CapabilityError('hosted agent queues require an organization scope');
    if (organizationId && !requestedOrganizationId)
      (await this.require(token, 'reorder_queue', { organizationId }));
    await this.deps.client.workflow.getHandle(agentQueueId(this.deps.store.hosted ? organizationId : undefined))
      .signal(SIG_REORDER, { turnId, beforeTurnId });
  }

  // ─── Quota scheduling (wiki features/quota-scheduling) ──────────────────────
  /** The organization a queue request is about, after checking the caller may use `capability` there. */
  private async queueOrganization(token: string, capability: 'queue:read' | 'reorder_queue', requested?: string): Promise<string> {
    const caller = (await this.require(token, capability, requested ? { organizationId: requested } : undefined));
    const organizationId = requested ?? caller.organizationId
      ?? (caller.projectId ? (await this.deps.store.getProject(caller.projectId))?.organizationId : undefined) ?? 'org_personal';
    if (!requested) (await this.require(token, capability, { organizationId }));
    return organizationId;
  }

  /**
   * Agent work in the order it gets model quota: running turns, then waiting
   * ones by the scheduler's rank (people's orders applied), each with why it
   * waits and until when. Only tasks the caller can read.
   */
  async schedulingQueue(token: string, requestedOrganizationId?: string): Promise<SchedulingQueueView> {
    const organizationId = await this.queueOrganization(token, 'queue:read', requestedOrganizationId);
    const { queueKey, orderKey, kvJson } = await import('../scheduling/state.js');
    const snapshot = await kvJson<import('../scheduling/planner.js').QueueSnapshot>(this.deps.store, queueKey(organizationId));
    const order = (await kvJson<import('../scheduling/order.js').OrderConstraint[]>(this.deps.store, orderKey(organizationId))) ?? [];
    const runNow = new Set(((await kvJson<import('../scheduling/state.js').RunNow[]>(this.deps.store,
      (await import('../scheduling/state.js')).runNowKey(organizationId))) ?? []).map((m) => m.root));
    let live: AccountQueueView | undefined;
    try {
      live = await withTimeout(this.deps.client.workflow.getHandle(accountCoordinatorId()).query(QRY_ACCOUNT_QUEUE) as Promise<AccountQueueView>, 1500);
    } catch { live = undefined; }
    const queued = live?.queue ?? snapshot?.waiting ?? [];
    const granted = live?.granted ?? snapshot?.running ?? [];
    const holds = new Map((live?.holds ?? []).map((h) => [`${h.taskId}:${h.turnId}`, h]));
    const planned = new Map((snapshot?.waiting ?? []).map((w, i) => [`${w.taskId}:${w.turnId}`, { ...w, index: i }]));
    const rows = new Map<string, SchedulingQueueTask | null>();
    const describe = async (taskId: string): Promise<SchedulingQueueTask | null> => {
      if (rows.has(taskId)) return rows.get(taskId)!;
      const tree = await this.deps.store.taskTree(taskId);
      const task = tree && tree.organizationId === organizationId ? await this.deps.store.taskMetadataAsync(taskId) : undefined;
      let row: SchedulingQueueTask | null = null;
      if (tree && task && (await this.authz.check(token, 'queue:read', { projectId: task.projectId, taskId, organizationId })).ok) {
        const root = tree.root === taskId ? task : await this.deps.store.taskMetadataAsync(tree.root);
        row = { taskId, root: tree.root, projectId: task.projectId, title: task.title, ...(task.num != null ? { num: task.num } : {}),
          ...(root && tree.root !== taskId ? { rootTitle: root.title, ...(root.num != null ? { rootNum: root.num } : {}) } : {}),
          priority: (await import('../scheduling/model.js')).schedulingPriority(tree.priority) };
      }
      rows.set(taskId, row);
      return row;
    };
    const pinsOf = (taskId: string, root: string) => order.filter((c) => c.above === taskId || c.below === taskId
      || (root === taskId && (c.above === root || c.below === root)));
    const running: SchedulingQueueView['running'] = [];
    for (const g of granted) {
      const row = await describe(g.taskId);
      if (row) running.push({ ...row, turnId: g.turnId, accountId: g.accountId, ...(g.grantedAt ? { since: g.grantedAt } : {}),
        ...(runNow.has(row.root) ? { runNow: true } : {}) });
    }
    const waiting: (SchedulingQueueView['waiting'][number] & { index: number })[] = [];
    for (const q of queued) {
      const row = await describe(q.taskId);
      if (!row) continue;
      const key = `${q.taskId}:${q.turnId}`;
      const plan = planned.get(key), hold = holds.get(key);
      const status = hold?.status ?? plan?.status ?? 'next';
      const until = hold?.until ?? plan?.until;
      const untilReset = hold ? hold.untilReset : plan?.untilReset;
      const pins = pinsOf(q.taskId, row.root).map((c) => ({ above: c.above, below: c.below, ...(c.by ? { by: c.by } : {}) }));
      waiting.push({ ...row, turnId: q.turnId, status: status === 'admit' ? 'next' : status, ...(until !== undefined ? { until } : {}),
        ...(untilReset && status === 'held' ? { untilReset: true as const } : {}),
        ...(pins.length ? { pins } : {}), ...(runNow.has(row.root) ? { runNow: true } : {}), index: plan?.index ?? Number.MAX_SAFE_INTEGER });
    }
    waiting.sort((a, b) => a.index - b.index);
    return { organizationId, ...(snapshot ? { plannedAt: snapshot.at } : {}), running,
      waiting: waiting.map(({ index: _index, ...w }) => w) };
  }

  /**
   * Places a task between two rows of the queue ("after this one, before that
   * one"). Roots order among roots; a sub-task only among its own tree's tasks.
   * The scheduler then moves its own ranks as little as possible to keep every
   * such order (order.ts). An order lasts until either task is gone.
   */
  async placeInQueue(token: string, input: { taskId: string; above?: string; below?: string; organizationId?: string }): Promise<void> {
    const organizationId = await this.queueOrganization(token, 'reorder_queue', input.organizationId);
    const tree = await this.deps.store.taskTree(input.taskId);
    if (!tree || tree.organizationId !== organizationId) throw new NotFoundError(`no such task ${input.taskId}`);
    const task = await this.deps.store.taskMetadataAsync(input.taskId);
    (await this.require(token, 'reorder_queue', { projectId: task!.projectId, taskId: input.taskId, organizationId }));
    const isRoot = tree.root === input.taskId;
    for (const neighbour of [input.above, input.below]) {
      if (!neighbour) continue;
      const other = await this.deps.store.taskTree(neighbour);
      if (!other || other.organizationId !== organizationId) throw new NotFoundError(`no such task ${neighbour}`);
      if (isRoot ? other.root !== neighbour : other.root !== tree.root || neighbour === tree.root)
        throw new ValidationError(isRoot ? 'a task can only be placed among other tasks, not among sub-tasks'
          : 'a sub-task can only be placed among its own task\'s sub-tasks');
      const meta = await this.deps.store.taskMetadataAsync(neighbour);
      (await this.require(token, 'queue:read', { projectId: meta!.projectId, taskId: neighbour, organizationId }));
    }
    const { placeItem } = await import('../scheduling/order.js');
    const { kvUpdate, orderKey } = await import('../scheduling/state.js');
    const by = (await this.deps.tokens.verify(token))?.principal;
    await kvUpdate<import('../scheduling/order.js').OrderConstraint[]>(this.deps.store, orderKey(organizationId), (prev) =>
      placeItem(prev ?? [], input.taskId, { ...(input.above ? { above: input.above } : {}), ...(input.below ? { below: input.below } : {}) },
        Date.now(), by));
    await this.replanQuota();
  }

  /** Returns a task to the scheduler's own order. */
  async clearQueuePlacement(token: string, taskId: string, requestedOrganizationId?: string): Promise<void> {
    const organizationId = await this.queueOrganization(token, 'reorder_queue', requestedOrganizationId);
    const tree = await this.deps.store.taskTree(taskId);
    if (!tree || tree.organizationId !== organizationId) throw new NotFoundError(`no such task ${taskId}`);
    const task = await this.deps.store.taskMetadataAsync(taskId);
    (await this.require(token, 'reorder_queue', { projectId: task!.projectId, taskId, organizationId }));
    await this.clearOrders(organizationId, taskId);
  }

  private async clearOrders(organizationId: string, taskId: string): Promise<void> {
    const { clearItem } = await import('../scheduling/order.js');
    const { kvUpdate, orderKey } = await import('../scheduling/state.js');
    await kvUpdate<import('../scheduling/order.js').OrderConstraint[]>(this.deps.store, orderKey(organizationId), (prev) => {
      const next = clearItem(prev ?? [], taskId);
      return next.length ? next : undefined;
    });
    await this.replanQuota();
  }

  /**
   * Runs a task now: its tree's turns are no longer held back for
   * higher-priority work expected later (they still wait for a free slot and
   * never run past a limit). Lasts until the task is done or this is undone;
   * its priority is unchanged, so the forecast does not learn a false rush.
   */
  async runNow(token: string, taskId: string, requestedOrganizationId?: string): Promise<void> {
    const { organizationId, root } = await this.schedulingTask(token, taskId, requestedOrganizationId);
    const { kvUpdate, runNowKey } = await import('../scheduling/state.js');
    const by = (await this.deps.tokens.verify(token))?.principal;
    await kvUpdate<import('../scheduling/state.js').RunNow[]>(this.deps.store, runNowKey(organizationId), (prev) =>
      [...(prev ?? []).filter((m) => m.root !== root), { root, at: Date.now(), ...(by ? { by } : {}) }]);
    await this.replanQuota();
  }

  /** Lets the scheduler hold a task back again. */
  async cancelRunNow(token: string, taskId: string, requestedOrganizationId?: string): Promise<void> {
    const { organizationId, root } = await this.schedulingTask(token, taskId, requestedOrganizationId);
    const { kvUpdate, runNowKey } = await import('../scheduling/state.js');
    await kvUpdate<import('../scheduling/state.js').RunNow[]>(this.deps.store, runNowKey(organizationId), (prev) => {
      const next = (prev ?? []).filter((m) => m.root !== root);
      return next.length ? next : undefined;
    });
    await this.replanQuota();
  }

  /** A task of the queue the caller may change, and its tree's root. */
  private async schedulingTask(token: string, taskId: string, requestedOrganizationId?: string): Promise<{ organizationId: string; root: string }> {
    const organizationId = await this.queueOrganization(token, 'reorder_queue', requestedOrganizationId);
    const tree = await this.deps.store.taskTree(taskId);
    if (!tree || tree.organizationId !== organizationId) throw new NotFoundError(`no such task ${taskId}`);
    const task = await this.deps.store.taskMetadataAsync(taskId);
    (await this.require(token, 'reorder_queue', { projectId: task!.projectId, taskId, organizationId }));
    return { organizationId, root: tree.root };
  }

  /** Asks the account coordinator to plan again now (best effort: it also replans on its own). */
  private async replanQuota(): Promise<void> {
    await this.deps.client.workflow.getHandle(accountCoordinatorId()).signal(SIG_REPLAN_ACCOUNTS).catch(() => undefined);
  }

  /** Host-wide concurrent agent turns. Installation configuration, so it takes
   *  the same `settings:write` the `/api/settings/global/agent-queue` route that
   *  drives it is bound to — this used to be the one queue mutation with no
   *  token and no check at all. */
  async setAgentCapacity(token: string, capacity: number): Promise<void> {
    (await this.require(token, 'set_settings'));
    const value = Number.isFinite(capacity) && capacity > 0 ? Math.floor(capacity) : 3;
    await this.deps.client.workflow.signalWithStart(AGENT_QUEUE_WORKFLOW, {
      workflowId: agentQueueId(),
      taskQueue: this.deps.taskQueue,
      args: [{ capacity: value }],
      signal: SIG_SET_AGENT_CAPACITY,
      signalArgs: [{ capacity: value }],
    });
  }

  /** Save a skill organization-wide with `organization:wiki:write` (its index
   *  reaches every Resolve prompt in the organization, PL-12); otherwise into the
   *  caller's own project, so an agent without that authority still learns. */
  async saveSkill(token: string, args: { name: string; content: string }): Promise<{ path: string; scope: 'project' | 'organization' }> {
    const caller = (await this.require(token, 'save_skill'));
    const projectId = caller.projectId
      ?? (caller.taskId && caller.taskId !== '*' ? (await this.deps.store.getTask(caller.taskId))?.projectId : undefined);
    // Skills are tenant knowledge: an agent's saved resolution is indexed into
    // its own organization's Resolve prompts, never another tenant's.
    const organizationId = caller.organizationId
      ?? (projectId ? (await this.deps.store.getProject(projectId))?.organizationId : undefined)
      ?? 'org_personal';
    const contentDir = this.deps.contentDir ?? paths().content;
    let scope: 'project' | 'organization', skillsDir: string;
    if ((await this.authz.check(token, 'organization:wiki:write', { organizationId })).ok) {
      scope = 'organization';
      skillsDir = organizationSkillsDir(contentDir, organizationId);
    } else if (projectId && (await this.authz.check(token, 'skill:write', { projectId })).ok) {
      scope = 'project';
      skillsDir = projectSkillsDir(contentDir, projectId);
    } else throw new CapabilityError('save_skill saves to your task\'s project (needs skill:write there) or, with '
      + 'organization:wiki:write, to the whole organization; this caller has neither.');
    // Preserve namespacing subdirs (e.g. "resolve/<slug>" → resolve/<slug>.md,
    // which listResolveSkills indexes for the self-healing loop, §3.4). Sanitize each
    // path segment and drop any traversal (`..`) so a name can't escape the directory.
    const rel = args.name.split('/').map((s) => s.replace(/[^a-z0-9_-]/gi, '-')).filter((s) => s && s !== '-' && s !== '..').join('/') || 'skill';
    const file = path.join(skillsDir, `${rel}.md`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, args.content);
    return { path: file, scope };
  }

  /** Remove what the content directory holds for deleted tenants: each
   *  project's wiki, branch views, saved skills and its tasks' cached wiki
   *  copies, then the organization's wiki and skills. Idempotent, so a retried
   *  deletion finishes an interrupted one. Deletion calls it with the ids its
   *  fence resolved, while their metadata still exists. */
  async removeTenantContent(scope: { organizationId?: string; projectIds: string[] }): Promise<void> {
    const contentDir = this.deps.contentDir ?? paths().content;
    // Each id must name exactly one directory entry: an empty or dotted id
    // would widen the removal to a directory every tenant shares.
    for (const id of [...(scope.organizationId === undefined ? [] : [scope.organizationId]), ...scope.projectIds])
      if (!id || id === '.' || id === '..' || id !== path.basename(id) || id.includes('\\'))
        throw new Error(`refusing to remove content for tenant id ${JSON.stringify(id)}`);
    for (const projectId of scope.projectIds) {
      for (const task of (await this.deps.store.listTaskAttempts(projectId))) this.remoteWikiReadCache?.remove(task.id);
      await removeProjectWikiRepository(contentDir, projectId);
      await fs.promises.rm(projectSkillsDir(contentDir, projectId), { recursive: true, force: true });
    }
    if (scope.organizationId === undefined) return;
    await fs.promises.rm(wikiRoot(contentDir, 'organization', scope.organizationId), { recursive: true, force: true });
    await fs.promises.rm(organizationSkillsDir(contentDir, scope.organizationId), { recursive: true, force: true });
  }

  // ── Wiki (org/project skills, memories, prompts — SPEC §4.4 content) ──────
  // Reads need the scope's read capability. Project writes reuse `skill:write`:
  // authoring wiki content and saving a skill are the same authority, though
  // not the same store (`saveSkill` writes flat files under `<contentDir>/skills/`,
  // the wiki is the scoped, labelled store, SPEC §19.6). Organization content
  // reaches every task in the organization, so writing it — wiki pages and
  // organization-wide saved skills alike — takes `organization:wiki:write`, which
  // only an organization-wide grant of Project maintainer or above carries (PL-12).
  // All paths are traversal-checked inside src/wiki.

  private async requireOrganizationWikiWrite(token: string, organizationId: string) {
    const checked = (await this.authz.check(token, 'organization:wiki:write', { organizationId }));
    if (!checked.ok) throw new CapabilityError(checked.missing === 'organization:wiki:write'
      ? ORGANIZATION_WIKI_WRITE_DENIED : checked.reason ?? 'denied: organization:wiki:write');
    return checked.record!;
  }

  /** Whether the caller may edit this organization wiki entry: prompt-wide
   *  (`default`, `@builtin/*`) entries also need `organization:edit`. Drives
   *  the console's edit controls; writes are checked independently. */
  private async organizationWikiEntryWritable(token: string, organizationId: string, writable: boolean,
    entry: { path: string; labels?: string[] }): Promise<boolean> {
    if (!writable || !(entry.path.startsWith(`${BUILTIN_WIKI_PREFIX}/`) || isDefaultDelivered(entry))) return writable;
    return (await this.authz.check(token, 'organization:edit', { organizationId })).ok;
  }

  /**
   * A `default`-labelled organization page is inlined into every task prompt in
   * the organization, and an `@builtin/*` page replaces the built-in working
   * instructions for all of them. Writing (or un-labelling, moving, deleting)
   * such a page is administering the organization, not saving a skill — so it
   * needs `organization:edit`, which every Do agent's `skill:write` is not.
   */
  private async assertOrganizationWikiAuthority(token: string, organizationId: string,
    paths: Array<string | undefined>, entries: Array<{ labels?: string[] } | undefined>): Promise<void> {
    const privileged = paths.some((p) => p?.startsWith(`${BUILTIN_WIKI_PREFIX}/`))
      || entries.some((entry) => entry && isDefaultDelivered(entry));
    if (privileged) (await this.require(token, 'organization:edit', { organizationId }));
  }

  /** Resolve + authorize one wiki scope. Project wikis default to the caller
   * task's checkout; humans may explicitly select another task or branch. */
  private async wikiScope(
    token: string,
    scope: string,
    id: string,
    write: boolean,
    selector: { taskId?: string; branch?: string; mainline?: boolean } = {},
  ): Promise<{ root: string; branch?: string; taskId?: string; writable: boolean; principal: string }> {
    if (scope !== 'organization' && scope !== 'project') throw new Error('Memory scope must be organization or project');
    let caller;
    if (scope === 'project') {
      const project = (await this.deps.store.getProject(id));
      if (!project) throw new NotFoundError(`no project ${id}`);
      caller = (await this.require(token, write ? 'skill:write' : 'project:read', { projectId: id, organizationId: project.organizationId }));
      const canonical = ensureProjectWikiRepository(this.deps.contentDir ?? paths().content, id);
      // `mainline` (never from a request): the canonical wiki, also for a task
      // with a checkout of its own — a task's Notes (wiki features/long-running).
      const requestedTask = selector.mainline ? undefined : selector.taskId ?? (caller.taskId && caller.taskId !== '*' ? caller.taskId : undefined);
      if (requestedTask) {
        const task = (await this.deps.store.getTask(requestedTask));
        if ((!task || task.projectId !== id) && selector.taskId) throw new NotFoundError('That task is not in this project');
        const handle = task
          ? ((await this.deps.store.currentWorld(requestedTask)) ?? task.lastView?.world) as WorldHandle | undefined
          : undefined;
        const repo = handle ? worldRepos(handle).find((candidate) => candidate.role === 'project-wiki') : undefined;
        if (repo && fs.existsSync(repo.root))
          return { root: repo.root, branch: repo.branch, taskId: requestedTask, writable: true, principal: caller.principal };
        // Its branch, where the wiki repository has it: here (a world on this
        // host) or, asked of one task by name, on its remote (a cloud task's,
        // once published). Its own agent's reads stay on what is here.
        const branch = handle ? wikiBranchOf(handle) : undefined;
        const root = branch && (projectWikiBranches(canonical).includes(branch)
          || (selector.taskId && repo && await this.wikiRemoteHas(id, branch)))
          ? projectWikiBranchView(this.deps.contentDir ?? paths().content, id, branch) : undefined;
        if (root) {
          if (write && selector.taskId) throw new ValidationError(`${await this.taskWikiLabel(task!)}'s workspace is gone, so its Memory can only be read now`);
          return { root, branch, taskId: requestedTask, writable: false, principal: caller.principal };
        }
        if (selector.taskId) throw new NotFoundError(await this.taskWikiGone(task!));
      }
      if (selector.branch && selector.branch !== PROJECT_WIKI_BRANCH) {
        if (write) throw new ValidationError('Choose a task to edit a branch other than the default; a branch alone can only be read');
        if (!projectWikiBranches(canonical).includes(selector.branch) && !(await this.wikiRemoteHas(id, selector.branch)))
          throw new WikiBranchMissing(selector.branch);
        return { root: projectWikiBranchView(this.deps.contentDir ?? paths().content, id, selector.branch),
          branch: selector.branch, writable: false, principal: caller.principal };
      }
      return { root: canonical, branch: PROJECT_WIKI_BRANCH, writable: true, principal: caller.principal };
    } else {
      caller = write ? (await this.requireOrganizationWikiWrite(token, id)) : (await this.require(token, 'organization:read', { organizationId: id }));
      const writable = write || (await this.authz.check(token, 'organization:wiki:write', { organizationId: id })).ok;
      return { root: wikiRoot(this.deps.contentDir ?? paths().content, scope, id), writable, principal: caller.principal };
    }
  }

  /** One navigation call: a skill path returns the page; anything else lists
   *  the (sub)tree — the same call expands a TOC `[more…]` fold. The full tree
   *  also carries the `default`-labelled entries' bodies (inlined into every
   *  task) and `tocText`, the exact rendered table of contents agents receive
   *  (importance order, [more…] folds). The organization tree includes the
   *  built-ins, resolved through their on-disk overrides when edited. */
  async readWiki(token: string, scope: WikiScope, id: string, rel = '', selector: { taskId?: string; branch?: string } = {}) {
    const view = (await this.wikiScope(token, scope, id, false, selector));
    const root = view.root;
    const entryOf = ({ content: _c, files: _f, ...entry }: (typeof BUILTIN_WIKI_ENTRIES)[number]) => entry;
    const builtins = scope === 'organization' ? resolveBuiltins(root) : [];
    const builtin = builtins.find((b) => b.path === safeWikiPath(rel));
    const entryView = async (entry: { path: string; labels?: string[] }) => ({ branch: view.branch, taskId: view.taskId,
      writable: scope === 'organization' ? (await this.organizationWikiEntryWritable(token, id, view.writable, entry)) : view.writable });
    if (builtin) return { scope, id, path: builtin.path, page: builtin, view: (await entryView(builtin)) };
    const page = rel ? readWikiPage(root, rel) : undefined;
    if (page) return { scope, id, path: page.path, page, view: (await entryView(page)) };
    const toc = listWiki(root, rel);
    if (rel) return { scope, id, path: safeWikiPath(rel), toc, view: { branch: view.branch, taskId: view.taskId, writable: view.writable } };
    // `default` entries are inlined into every task's prompt (built-ins first).
    const unconditional = (await __asyncCollections.map([
      ...builtins
        .filter(isDefaultDelivered)
        .map((b) => ({ ...entryOf(b), body: parseFrontmatter(b.content).body.trim() || b.content })),
      ...collectDefaultPages(root, toc).map(({ files: _files, content: _content, ...rest }) => rest),
    ], async (entry) => scope === 'organization'
      ? { ...entry, writable: (await this.organizationWikiEntryWritable(token, id, view.writable, entry)) } : entry));
    toc.children = [...builtins.map(entryOf), ...(toc.children ?? [])];
    // The TOC lists every entry except the `default` ones inlined above (shown
    // in full as their own cards) — the same rendering agents get.
    const exclude = new Set(unconditional.map((u) => u.path));
    const tocText = renderWikiToc(toc, { scope, id, exclude });
    return { scope, id, path: '', toc, unconditional, tocText, view: { branch: view.branch, taskId: view.taskId, writable: view.writable } };
  }

  /** Rank pages, labels, and folders of one scope against a typed query — what
   *  the task-form wiki-reference dropdown searches. */
  async suggestWiki(token: string, scope: WikiScope, id: string, query: string, selector: { taskId?: string; branch?: string } = {}) {
    const root = (await this.wikiScope(token, scope, id, false, selector)).root;
    return { scope, id, query, suggestions: suggestWiki(root, query) };
  }

  /** Create (`create` guards against overwriting), update, or — via `prevPath`
   *  — rename an entry. `kind` picks SKILL.md vs MEMORY.md; passing one that
   *  differs from an existing entry's converts it (skill ⇄ memory) in place. */
  async saveWikiPage(
    token: string,
    scope: WikiScope,
    id: string,
    args: { path: string; content: string; kind?: 'skill' | 'memory'; create?: boolean; prevPath?: string; baseRevision?: string },
    selector: { taskId?: string; branch?: string; mainline?: boolean } = {},
  ) {
    const view = (await this.wikiScope(token, scope, id, true, selector));
    const root = view.root;
    const previousPath = args.prevPath ? safeWikiPath(args.prevPath) : undefined;
    const nextPath = safeWikiPath(args.path);
    if (scope === 'organization') {
      const baselinePath = previousPath ?? nextPath;
      const existing = readWikiPage(root, baselinePath)
        ?? resolveBuiltins(root).find((entry) => entry.path === baselinePath);
      (await this.assertOrganizationWikiAuthority(token, id, [nextPath, previousPath], [parseFrontmatter(args.content), existing]));
      if (existing && !(args.create && !previousPath))
        (await this.deps.store.recordOrganizationWikiVersion({
          organizationId: id,
          path: baselinePath,
          operation: 'baseline',
          kind: existing.kind,
          content: existing.content,
          principal: view.principal,
          ifEmpty: true,
        }));
    }
    if (previousPath && previousPath !== nextPath) moveWikiPage(root, previousPath, nextPath);
    const page = writeWikiPage(root, args.path, args.content, args.kind, { create: args.create,
      ...(args.baseRevision !== undefined ? { baseRevision: args.baseRevision } : {}) });
    // Scope the commit to the page(s) this edit touched. The canonical wiki root is
    // shared by every browser tab and every agent editing this project's wiki, so a
    // whole-tree `git add -A` attributed a concurrent editor's half-written page to
    // THIS commit (and left theirs empty, silently swallowed by the catch in
    // commitProjectWiki). A move also has to name the old path, or the removal of
    // the previous folder is left staged for whoever commits next.
    if (scope === 'project')
      commitProjectWiki(root, `wiki: update ${page.path}`,
        previousPath && previousPath !== nextPath ? [page.path, previousPath] : [page.path], view.principal);
    else {
      (await this.deps.store.recordOrganizationWikiVersion({ organizationId: id, path: page.path,
        operation: previousPath && previousPath !== nextPath ? 'move' : 'write', kind: page.kind,
        content: page.content, principal: view.principal,
        previousPath: previousPath && previousPath !== nextPath ? previousPath : undefined }));
      // In Git (inOrganizationWiki), by whoever made the edit.
      if (fs.existsSync(path.join(root, '.git')))
        commitProjectWiki(root, `wiki: ${previousPath && previousPath !== nextPath ? `move ${previousPath} to` : 'update'} ${page.path}`,
          previousPath && previousPath !== nextPath ? [page.path, previousPath] : [page.path], view.principal);
    }
    return page;
  }

  /**
   * Delete a wiki page, or (with `recursive`) a whole section.
   *
   * An organization wiki has no git history — `organization_wiki_versions` IS its
   * only undo. `readWikiPage` returns undefined for a *section*, so a section
   * delete used to record no baseline and a `delete` row with `content:
   * undefined`, while the filesystem removal is a recursive `rmSync`: one
   * `DELETE …/wiki/page?path=guides` destroyed the subtree unrecoverably.
   * Every page under the target is baselined and recorded before anything is
   * removed, and `recursive` is passed through deliberately so the wiki layer's
   * "this is a section, confirm" guard still stands for an unqualified call.
   */
  async deleteWikiPage(token: string, scope: WikiScope, id: string, rel: string,
    selector: { taskId?: string; branch?: string; recursive?: boolean } = {}) {
    const view = (await this.wikiScope(token, scope, id, true, selector));
    const root = view.root;
    const safe = safeWikiPath(rel);
    const doomed = this.wikiPagesUnder(root, safe);
    if (scope === 'organization') {
      (await this.assertOrganizationWikiAuthority(token, id, [safe], doomed.map((page) => parseFrontmatter(page.content))));
      for (const page of doomed)
        (await this.deps.store.recordOrganizationWikiVersion({
          organizationId: id,
          path: page.path,
          operation: 'baseline',
          kind: page.kind,
          content: page.content,
          principal: view.principal,
          ifEmpty: true,
        }));
    }
    const deleted = deleteWikiPage(root, rel, { recursive: selector.recursive });
    if (deleted && scope === 'project') commitProjectWiki(root, `wiki: delete ${safe}`, [safe], view.principal);
    if (deleted && scope === 'organization') {
      for (const page of doomed) (await this.deps.store.recordOrganizationWikiVersion({
        organizationId: id, path: page.path, operation: 'delete', kind: page.kind,
        content: page.content, principal: view.principal,
      }));
      if (fs.existsSync(path.join(root, '.git'))) commitProjectWiki(root, `wiki: delete ${safe}`, [safe], view.principal);
    }
    return { deleted, removed: doomed.map((page) => page.path) };
  }

  /** Every readable page at `rel` or beneath it (a page returns just itself). */
  private wikiPagesUnder(root: string, rel: string): { path: string; kind: 'skill' | 'memory'; content: string }[] {
    const page = readWikiPage(root, rel);
    if (page) return [{ path: page.path, kind: page.kind, content: page.content }];
    const out: { path: string; kind: 'skill' | 'memory'; content: string }[] = [];
    const walk = (entry: { path: string; kind: string; children?: any[] }) => {
      if (entry.kind === 'section') { for (const child of entry.children ?? []) walk(child); return; }
      const child = readWikiPage(root, entry.path);
      if (child) out.push({ path: child.path, kind: child.kind, content: child.content });
    };
    walk(listWiki(root, rel) as any);
    return out;
  }

  async searchWiki(token: string, scope: WikiScope, id: string, query: string, selector: { taskId?: string; branch?: string } = {}) {
    const root = (await this.wikiScope(token, scope, id, false, selector)).root;
    return { scope, id, query, hits: searchWiki(root, query) };
  }

  /** The branch picker's choices: the default branch, every attempt of a task
   * whose wiki checkout can still be opened (the shared rule:
   * task-branch-views.ts; listing hundreds of released ones buried the few
   * live ones), and the other branches. */
  async wikiViews(token: string, projectId: string) {
    const view = (await this.wikiScope(token, 'project', projectId, false));
    const branches = projectWikiBranches(view.root);
    const tasks = await listTaskBranchViews(this.deps.store, projectId, wikiViewOpens(branches));
    return { defaultBranch: PROJECT_WIKI_BRANCH, branches, tasks };
  }

  /** Which view of the project wiki a request opens (task-branch-views.ts).
   * `task` (+ `attempt`) names a task as `?task=` does and reads as its
   * `taskId`. `from=<task>` — a link that task wrote without naming a branch
   * — is that attempt's version until it lands, else the default branch:
   * resolved on every request, so a reload or a copied link follows the same
   * live rule. A read of an explicit task whose version is gone everywhere
   * (its world released, its branch on neither the canonical repository nor
   * its remote) shows the default branch and says so in plain words
   * (`gone`, `notice`) instead of failing. A named branch wins over all. */
  private async openWikiSelector<T extends WikiSelector>(token: string, scope: WikiScope, id: string, selector: T, write: boolean)
    : Promise<{ selector: Omit<T, 'from' | 'task' | 'attempt'>; gone?: true; notice?: string }> {
    const { from, task: key, attempt, ...rest } = selector;
    if (scope !== 'project') return { selector: rest };
    if (key && !rest.taskId && !rest.branch) {
      const named = await projectTaskByKey(this.deps.store, id, key, attempt);
      if (!named) {
        const asked = /^#?\d+$/.test(key.trim()) ? `#${key.trim().replace(/^#/, '')}` : key.trim();
        throw new NotFoundError(attempt !== undefined && await projectTaskByKey(this.deps.store, id, key)
          ? `Task ${asked} has no attempt ${attempt}` : `There is no task ${asked} in this project`);
      }
      rest.taskId = named.id;
    }
    if (rest.branch || (!rest.taskId && !from)) return { selector: rest };
    (await this.wikiScope(token, 'project', id, false));
    const opens = this.wikiVersionOpens(id);
    if (!rest.taskId) {
      const linked = await linkedTaskView(this.deps.store, id, from!, opens);
      return { selector: linked ? { ...rest, taskId: linked.id } : rest };
    }
    if (write) return { selector: rest };
    const task = await this.deps.store.getTask(rest.taskId);
    // Not this project's task: refused further on, as before.
    if (!task || task.projectId !== id || await taskBranchView(this.deps.store, task, opens)) return { selector: rest };
    return { selector: { ...rest, taskId: undefined }, gone: true,
      notice: `${await this.taskWikiGone(task)}; showing ${PROJECT_WIKI_BRANCH}` };
  }

  /** Whether one task's version of the project wiki still opens: the shared
   * rule (task-branch-views.ts), its branch looked for on the wiki's remote
   * too. */
  private wikiVersionOpens(projectId: string) {
    const canonical = ensureProjectWikiRepository(this.deps.contentDir ?? paths().content, projectId);
    return wikiViewOpens(projectWikiBranches(canonical), (branch) => this.wikiRemoteHas(projectId, branch));
  }

  /** Whether the project wiki's remote (its GitHub repository, or tavya's
   * own Git host) has `branch`, fetched into the canonical repository if so
   * (fetchProjectWikiBranch). A cloud task's wiki branch lives in its world
   * until it is published or its pull request opens, and then on the remote:
   * never in the canonical repository. Asked again after
   * WIKI_REMOTE_BRANCH_MS, so a branch pushed again shows its new commits. A
   * project whose wiki has no remote has nothing there. */
  private async wikiRemoteHas(projectId: string, branch: string): Promise<boolean> {
    const key = `${projectId}\u0000${branch}`;
    const known = this.wikiRemoteBranches.get(key);
    if (known && Date.now() - known.at < WIKI_REMOTE_BRANCH_MS) return known.has;
    const has = (async () => {
      const repository = (await this.deps.store.projectWiki(projectId))?.repository;
      if (!repository) return false;
      // Read as Files reads the wiki's repository: tavya's grant or the GitHub
      // App's where there is one, else (self-hosted) the host's own Git login.
      const target = { remote: repository.sshUrl, credential: await projectRepositoryCredential(this.deps.store,
        { hosted: this.deps.hosted, githubApp: this.deps.githubApp })(projectId, repository.sshUrl) };
      const root = ensureProjectWikiRepository(this.deps.contentDir ?? paths().content, projectId);
      return serializeProjectWikiOperation(root, () => fetchProjectWikiBranch(root, branch, target));
    })();
    if (this.wikiRemoteBranches.size >= 512) this.wikiRemoteBranches.delete(this.wikiRemoteBranches.keys().next().value!);
    this.wikiRemoteBranches.set(key, { at: Date.now(), has });
    has.catch(() => { if (this.wikiRemoteBranches.get(key)?.has === has) this.wikiRemoteBranches.delete(key); });
    return has;
  }

  /** How a task is named when its wiki version is talked about: `Task #123`, `Task #123 · attempt 2`. */
  private async taskWikiLabel(task: TaskRecord): Promise<string> {
    const attempts = (await this.deps.store.attemptSummary(task.id))?.attempts ?? 1;
    return `Task ${taskViewLabel(task.num, attempts > 1 ? task.attemptNumber ?? 1 : undefined)}`;
  }

  /** Why a task's version of the wiki cannot be read, in plain words. */
  private async taskWikiGone(task: TaskRecord): Promise<string> {
    const label = await this.taskWikiLabel(task);
    const handle = ((await this.deps.store.currentWorld(task.id)) ?? task.lastView?.world) as WorldHandle | undefined;
    if (!handle || !worldRepos(handle).some((repo) => repo.role === 'project-wiki')) return `${label} has no Memory changes`;
    if (taskLanded(task)) return `${label} has landed, so its Memory changes are on ${PROJECT_WIKI_BRANCH}`;
    return `${label}'s Memory branch no longer exists`;
  }

  async organizationWikiHistory(token: string, organizationId: string, rel?: string) {
    (await this.wikiScope(token, 'organization', organizationId, false));
    return { versions: (await this.deps.store.organizationWikiHistory(organizationId, rel ? safeWikiPath(rel) : undefined)) };
  }

  /** Provider-aware variants used at the HTTP/MCP edge. Local worlds stay on
   * the fast synchronous path; remote worlds are snapshotted through the World
   * interface so the same wiki operations see their live branch. */
  async readWikiResolved(token: string, scope: WikiScope, id: string, rel = '', asked: WikiSelector = {}) {
    const { selector, gone, notice } = await this.openWikiSelector(token, scope, id, asked, false);
    const said = <R extends { view?: object }>(read: R): R => (gone ? { ...read, view: { ...read.view, gone, notice } } : read);
    const remote = scope === 'project' && !asked.mainline ? await this.remoteWikiSnapshot(token, id, false, selector) : undefined;
    if (!remote) return said(await this.readWiki(token, scope, id, rel, selector));
    try {
      return said(this.readWikiFromRoot(scope, id, rel, remote.root, {
        branch: remote.repo.branch, taskId: remote.taskId, writable: true,
      }));
    } finally { await remote.release(); }
  }

  /** One file of a wiki (an image a page shows), from the same view its
   * pages are read in. Folders, Git internals and links out of the wiki are refused. */
  async readWikiFile(token: string, scope: WikiScope, id: string, rel: string,
    asked: WikiSelector = {}): Promise<{ name: string; data: Buffer }> {
    const { selector } = await this.openWikiSelector(token, scope, id, asked, false);
    const file = safeWikiPath(rel);
    if (!file || file.split('/').includes('.git')) throw new NotFoundError('Memory file not found');
    const remote = scope === 'project' ? await this.remoteWikiSnapshot(token, id, false, selector) : undefined;
    try {
      const root = remote?.root ?? (await this.wikiScope(token, scope, id, false, selector)).root;
      const realRoot = fs.realpathSync(root);
      let real: string;
      try { real = fs.realpathSync(path.join(root, file)); } catch { throw new NotFoundError('Memory file not found'); }
      if (!real.startsWith(realRoot + path.sep) || !fs.statSync(real).isFile()) throw new NotFoundError('Memory file not found');
      if (fs.statSync(real).size > 50 * 1024 * 1024) throw new Error('Memory file is too large to show here');
      return { name: path.basename(file), data: fs.readFileSync(real) };
    } finally { await remote?.release(); }
  }

  /**
   * A public project's or organization's wiki (wiki features/public-projects):
   * its canonical pages, read-only, for anyone — never a task's or a branch's
   * version. Undefined unless the engine's `public-read` allows it, for the
   * public principal; it never creates a wiki that is not there.
   */
  private async publicWikiRoot(scope: WikiScope, id: string): Promise<string | undefined> {
    const decision = await this.authz.authorize(PUBLIC_PRINCIPAL, { kind: PUBLIC_READ, ...(scope === 'organization' ? { what: 'organization-wiki' } : {}) },
      scope === 'project' ? { projectId: id } : { organizationId: id });
    return decision.allow ? wikiRoot(this.deps.contentDir ?? paths().content, scope, id) : undefined;
  }

  /** `readWiki` of a public wiki: a page, a section's contents, or the whole tree; undefined when it is not public. */
  async readPublicWiki(scope: WikiScope, id: string, rel = '') {
    const root = await this.publicWikiRoot(scope, id);
    if (!root) return undefined;
    const view = { ...(scope === 'project' ? { branch: PROJECT_WIKI_BRANCH } : {}), writable: false };
    if (!fs.existsSync(root)) return { scope, id, path: safeWikiPath(rel), toc: listWiki(root, rel), unconditional: [], tocText: '', view };
    return this.readWikiFromRoot(scope, id, rel, root, view);
  }

  /** One file of a public wiki (an image a page shows); undefined when it is not public or not there. */
  async readPublicWikiFile(scope: WikiScope, id: string, rel: string): Promise<{ name: string; data: Buffer } | undefined> {
    const root = await this.publicWikiRoot(scope, id);
    const file = safeWikiPath(rel);
    if (!root || !file || file.split('/').some((segment) => segment === '.git' || segment.startsWith('.'))) return undefined;
    try {
      const realRoot = fs.realpathSync(root);
      const real = fs.realpathSync(path.join(root, file));
      if (!real.startsWith(realRoot + path.sep) || !fs.statSync(real).isFile() || fs.statSync(real).size > 50 * 1024 * 1024) return undefined;
      return { name: path.basename(file), data: fs.readFileSync(real) };
    } catch { return undefined; }
  }

  /** Grep a public wiki; undefined when it is not public. */
  async searchPublicWiki(scope: WikiScope, id: string, query: string) {
    const root = await this.publicWikiRoot(scope, id);
    if (!root) return undefined;
    return { scope, id, query, hits: fs.existsSync(root) ? searchWiki(root, query) : [] };
  }

  /** Grep a wiki in the view asked for; `view` says which (a task's
   * version, a branch), and whether a task's version was gone. */
  async searchWikiResolved(token: string, scope: WikiScope, id: string, query: string, asked: WikiSelector = {}) {
    const { selector, gone, notice } = await this.openWikiSelector(token, scope, id, asked, false);
    const remote = scope === 'project' ? await this.remoteWikiSnapshot(token, id, false, selector) : undefined;
    if (!remote) {
      const view = await this.wikiScope(token, scope, id, false, selector);
      return { scope, id, query, hits: searchWiki(view.root, query), ...this.wikiViewSaid(scope, view, gone, notice) };
    }
    try { return { scope, id, query, hits: searchWiki(remote.root, query), ...this.wikiViewSaid(scope, { branch: remote.repo.branch, taskId: remote.taskId }) }; }
    finally { await remote.release(); }
  }

  async suggestWikiResolved(token: string, scope: WikiScope, id: string, query: string, asked: WikiSelector = {}) {
    const { selector, gone, notice } = await this.openWikiSelector(token, scope, id, asked, false);
    const remote = scope === 'project' ? await this.remoteWikiSnapshot(token, id, false, selector) : undefined;
    if (!remote) return { ...(await this.suggestWiki(token, scope, id, query, selector)), ...(gone ? { view: { gone, notice } } : {}) };
    try { return { scope, id, query, suggestions: suggestWiki(remote.root, query) }; }
    finally { await remote.release(); }
  }

  /** Which view a project wiki answer came from, for a reply that is not a page. */
  private wikiViewSaid(scope: WikiScope, view: { branch?: string; taskId?: string }, gone?: true, notice?: string) {
    if (scope !== 'project') return {};
    return { view: { ...(view.branch ? { branch: view.branch } : {}), ...(view.taskId ? { taskId: view.taskId } : {}),
      ...(gone ? { gone, notice } : {}) } };
  }

  async saveWikiPageResolved(token: string, scope: WikiScope, id: string,
    args: { path: string; content: string; kind?: 'skill' | 'memory'; create?: boolean; prevPath?: string; baseRevision?: string },
    asked: WikiSelector = {}) {
    const { selector } = await this.openWikiSelector(token, scope, id, asked, true);
    const remote = scope === 'project' && !asked.mainline ? await this.remoteWikiSnapshot(token, id, true, selector) : undefined;
    if (!remote) {
      if (scope === 'organization') return this.inOrganizationWiki(token, id, () => this.saveWikiPage(token, scope, id, args, selector));
      if (scope !== 'project') return (await this.saveWikiPage(token, scope, id, args, selector));
      const view = (await this.wikiScope(token, scope, id, true, selector));
      // The default branch is the user-facing canonical wiki. Publish that
      // commit immediately when the project owns a GitHub remote. Live task
      // checkouts stay on their task branch and land through Review/Merge.
      if (view.branch === PROJECT_WIKI_BRANCH && !view.taskId)
        return mutateAndPublishProjectWiki(view.root,
          async () => (await this.saveWikiPage(token, scope, id, args, selector)),
          () => this.projectWikiPublishTarget(id));
      return (await this.saveWikiPage(token, scope, id, args, selector));
    }
    try {
      if (args.prevPath && safeWikiPath(args.prevPath) !== safeWikiPath(args.path))
        moveWikiPage(remote.root, args.prevPath, args.path);
      const page = writeWikiPage(remote.root, args.path, args.content, args.kind, { create: args.create,
        ...(args.baseRevision !== undefined ? { baseRevision: args.baseRevision } : {}) });
      await remote.flush(`wiki: update ${page.path}`);
      return page;
    } finally { await remote.release(); }
  }

  async deleteWikiPageResolved(token: string, scope: WikiScope, id: string, rel: string,
    asked: WikiSelector & { recursive?: boolean } = {}) {
    const { selector } = await this.openWikiSelector(token, scope, id, asked, true);
    const remote = scope === 'project' ? await this.remoteWikiSnapshot(token, id, true, selector) : undefined;
    if (!remote) {
      if (scope === 'organization') return this.inOrganizationWiki(token, id, () => this.deleteWikiPage(token, scope, id, rel, selector));
      if (scope !== 'project') return (await this.deleteWikiPage(token, scope, id, rel, selector));
      const view = (await this.wikiScope(token, scope, id, true, selector));
      if (view.branch === PROJECT_WIKI_BRANCH && !view.taskId)
        return mutateAndPublishProjectWiki(view.root,
          async () => (await this.deleteWikiPage(token, scope, id, rel, selector)),
          () => this.projectWikiPublishTarget(id));
      return (await this.deleteWikiPage(token, scope, id, rel, selector));
    }
    try {
      const deleted = deleteWikiPage(remote.root, rel, { recursive: selector.recursive });
      if (deleted) await remote.flush(`wiki: delete ${safeWikiPath(rel)}`);
      return { deleted };
    } finally { await remote.release(); }
  }

  /** One edit of the organization wiki (wiki features/organization-wiki): in
   * its Git repository's lane, committed by the edit itself and published to
   * its repository on tavya before it is acknowledged. Refused before anything
   * is set up for a caller who may not write it. */
  private async inOrganizationWiki<T>(token: string, organizationId: string, mutation: () => Promise<T>): Promise<T> {
    await this.wikiScope(token, 'organization', organizationId, true);
    const root = await ensureOrganizationWiki(this.deps.store, this.deps.contentDir ?? paths().content, organizationId);
    return mutateAndPublishProjectWiki(root, mutation, () => organizationWikiPublishTarget(this.deps.store, organizationId));
  }

  /** The canonical wiki takes what was just pushed to its repository's
   * default branch from outside it (the Files page): fetched and merged in
   * its own lane, so the Wiki tab shows it at once. */
  async followProjectWikiRemote(projectId: string): Promise<void> {
    const target = await this.projectWikiPublishTarget(projectId);
    if (!target) return;
    const root = ensureProjectWikiRepository(this.deps.contentDir ?? paths().content, projectId);
    await mutateAndPublishProjectWiki(root, () => undefined, async () => target);
  }

  /** Resolve a fresh, repository-scoped credential (tavya's grant, or the
   * GitHub App's) for one canonical wiki publish. No linked remote means the
   * local repository remains authoritative. */
  private async projectWikiPublishTarget(projectId: string) {
    const repository = (await this.deps.store.projectWiki(projectId))?.repository;
    if (!repository) return undefined;
    return {
      remote: repository.sshUrl,
      credential: await repositoryBrokerCredentials(repository, this.deps.githubApp),
    };
  }

  private readWikiFromRoot(scope: WikiScope, id: string, rel: string, root: string,
    view: { branch?: string; taskId?: string; writable: boolean }) {
    const entryOf = ({ content: _c, files: _f, ...entry }: (typeof BUILTIN_WIKI_ENTRIES)[number]) => entry;
    const builtins = scope === 'organization' ? resolveBuiltins(root) : [];
    const builtin = builtins.find((b) => b.path === safeWikiPath(rel));
    if (builtin) return { scope, id, path: builtin.path, page: builtin, view };
    const page = rel ? readWikiPage(root, rel) : undefined;
    if (page) return { scope, id, path: page.path, page, view };
    const toc = listWiki(root, rel);
    if (rel) return { scope, id, path: safeWikiPath(rel), toc, view };
    const unconditional = [
      ...builtins.filter(isDefaultDelivered)
        .map((b) => ({ ...entryOf(b), body: parseFrontmatter(b.content).body.trim() || b.content })),
      ...collectDefaultPages(root, toc).map(({ files: _files, content: _content, ...rest }) => rest),
    ];
    toc.children = [...builtins.map(entryOf), ...(toc.children ?? [])];
    const exclude = new Set(unconditional.map((u) => u.path));
    return { scope, id, path: '', toc, unconditional,
      tocText: renderWikiToc(toc, { scope, id, exclude }), view };
  }

  private async remoteWikiSnapshot(token: string, projectId: string, write: boolean,
    selector: { taskId?: string; branch?: string }) {
    const project = (await this.deps.store.getProject(projectId));
    if (!project) throw new NotFoundError(`no project ${projectId}`);
    const caller = (await this.require(token, write ? 'skill:write' : 'project:read',
      { projectId, organizationId: project.organizationId }));
    const taskId = selector.taskId ?? (caller.taskId && caller.taskId !== '*' ? caller.taskId : undefined);
    if (!taskId || selector.branch) return undefined;
    const task = (await this.deps.store.getTask(taskId));
    if (!task || task.projectId !== projectId) {
      if (selector.taskId) throw new NotFoundError('That task is not in this project');
      return undefined;
    }
    const handle = ((await this.deps.store.currentWorld(taskId)) ?? task.lastView?.world) as WorldHandle | undefined;
    const repo = handle ? worldRepos(handle).find((candidate) => candidate.role === 'project-wiki') : undefined;
    if (!handle || !repo || fs.existsSync(repo.root)) return undefined;
    const prefix = path.posix.relative(handle.root.replace(/\\/g, '/'), repo.root.replace(/\\/g, '/'));
    if (prefix.startsWith('..')) throw new Error('project Memory is outside the task world');
    const copy = async (root: string) => {
      const access = await this.openCollaborationWorld(taskId, handle);
      try { await copyRemoteWiki(access.world, prefix, root); }
      finally { await access.release(); }
    };
    const readOnly = { flush: async () => { throw new Error('read-only Memory snapshot'); } };
    // The task's own agent edits this checkout with its shell and must read
    // back exactly what it wrote, so its reads stay live; everyone else
    // browsing the branch shares the cached copy. A world that is not running
    // is read from its last save (its commit plus the saved uncommitted
    // files): browsing never wakes a sandbox, nor fails on one the provider
    // has since deleted ("Paused sandbox not found").
    if (!write && caller.taskId !== taskId) {
      const state = await this.deps.store.worldState(handle.id);
      // A released world has nothing left to read: its branch is (wikiScope).
      if (state === undefined || state === 'released') return undefined;
      const running = state === 'ready';
      const saved = running || !this.deps.projectFiles ? undefined : await this.deps.store.latestWorldCheckpoint(handle.id);
      // Stopped with nothing saved: what it published, rather than waking it.
      // Only a world whose branch is nowhere else is opened to be read.
      if (!running && !saved && selector.taskId) {
        const branch = wikiBranchOf(handle);
        const canonical = ensureProjectWikiRepository(this.deps.contentDir ?? paths().content, projectId);
        if (projectWikiBranches(canonical).includes(branch) || await this.wikiRemoteHas(projectId, branch)) return undefined;
      }
      const fromSave = saved ? async (root: string) => {
        if (!(await this.deps.projectFiles!.copySavedCheckout(taskId, 'project-wiki', root))) await copy(root);
      } : undefined;
      const root = await this.remoteWikiReads.read(taskId, `${handle.id}:${handle.generation ?? 1}:${saved?.id ?? 'live'}`, fromSave ?? copy);
      return { root, repo, taskId, ...readOnly, release: async () => {} };
    }
    if (!write) {
      const contentDir = this.deps.contentDir ?? paths().content;
      fs.mkdirSync(contentDir, { recursive: true });
      const root = fs.mkdtempSync(path.join(contentDir, '.wiki-snapshot-'));
      try { await copy(root); }
      catch (error) { fs.rmSync(root, { recursive: true, force: true }); throw error; }
      return { root, repo, taskId, ...readOnly, release: async () => { fs.rmSync(root, { recursive: true, force: true }); } };
    }
    // A write edits the live checkout, so it works on a fresh copy of its own
    // and holds the world open until the edit is committed there.
    this.remoteWikiReads.invalidate(taskId);
    const access = await this.openCollaborationWorld(taskId, handle);
    const contentDir = this.deps.contentDir ?? paths().content;
    fs.mkdirSync(contentDir, { recursive: true });
    const root = fs.mkdtempSync(path.join(contentDir, '.wiki-snapshot-'));
    try {
      const before = new Set(await copyRemoteWiki(access.world, prefix, root));
      return {
        root, repo, taskId,
        flush: async (message: string) => {
          const after = wikiFiles(root);
          for (const old of before) if (!after.includes(old))
            await access.world.exec('rm', ['-rf', path.posix.join(repo.root, old)]);
          for (const rel of after) {
            const destination = prefix ? path.posix.join(prefix, rel) : rel;
            const value = fs.readFileSync(path.join(root, rel));
            if (access.world.writeFileBuffer) await access.world.writeFileBuffer(destination, value);
            else await access.world.writeFile(destination, value.toString('utf8'));
          }
          const added = await access.world.exec('git', ['add', '-A'], { cwd: repo.root });
          if (added.code !== 0) throw new Error(added.stderr || added.stdout);
          const committed = await access.world.exec('git', ['commit', '-q', '-m', message], { cwd: repo.root });
          if (committed.code !== 0 && !/nothing to commit/i.test(`${committed.stdout}${committed.stderr}`))
            throw new Error(committed.stderr || committed.stdout);
        },
        release: async () => {
          this.remoteWikiReads.invalidate(taskId);
          fs.rmSync(root, { recursive: true, force: true });
          await access.release();
        },
      };
    } catch (error) {
      fs.rmSync(root, { recursive: true, force: true });
      await access.release();
      throw error;
    }
  }

  /** Propose a workflow-repo edit through the dogfooded merge-only PR gate (§4.4). */
  async proposeWorkflowEdit(
    token: string,
    args: { projectId: string; title: string; repo: string; branch: string; target: string },
  ): Promise<TaskRecord> {
    const caller = (await this.require(token, 'edit_workflow', { projectId: args.projectId }));
    if (this.deps.hosted) throw new FeatureOffError('Workflow code editing is disabled in hosted deployments; built-ins change only with a platform release');
    const project = (await this.deps.store.getProject(args.projectId));
    if (!project) throw new NotFoundError(`no project ${args.projectId}`);
    const mergeOnly = MANIFESTS.find((m) => m.name === 'merge-only');
    if (!mergeOnly) throw new Error('bundled merge-only manifest is missing');
    const mergeOnlyVersion = mergeOnly.version;
    for (const [field, value] of Object.entries({ repo: args.repo, branch: args.branch, target: args.target }))
      if (typeof value !== 'string' || !value.trim()) throw new Error(`${field} is required`);
    // The merge lands with the project's git credentials: on a hosted cell the
    // repository must be one enrolled in this project, exactly as for a task.
    (await this.assertRepositoriesValid(mergeOnly, project, { repos: [args.repo] } as ValueMap));
    const authorization = this.deps.authorization
      ? (await this.deps.authorization.taskGrant(caller.principal, args.projectId, undefined, caller.caps))
      : { profileId: 'caller', capabilities: caller.caps, attenuated: false };
    let task = (await this.deps.store.createTask({
      projectId: args.projectId,
      title: args.title,
      workflow: 'merge-only',
      workflowVersion: mergeOnlyVersion,
      // Record the edit target for review. Activation requires a separate install.
      params: {
        prompt: args.title, branch: args.branch, target: args.target, repo: args.repo, workflowEdit: true,
        _authorization: { ...authorization, principal: caller.principal },
      },
      createdBy: await this.taskCreator(caller, project.id),
      ...(await this.creationVia(caller)),
    }));
    const workflowAccount = (await this.newTaskGithubAccount(caller));
    const workflowDelegation = (await this.deps.tokens.delegateHuman(token, {
      taskId: task.id, projectId: task.projectId, organizationId: project.organizationId,
      externalIdentities: workflowAccount.githubAccountId ? { githubAccountId: workflowAccount.githubAccountId } : caller.externalIdentities,
      githubAccountChosenByPerson: workflowAccount.chosenByPerson,
    }));
    if (workflowDelegation) {
      (await this.deps.store.updateTaskParams(task.id, { ...task.params,
        _authorization: { ...(task.params._authorization as object), delegationId: workflowDelegation.id },
        ...(workflowDelegation.externalIdentities?.githubAccountId
          ? { _githubAccountId: workflowDelegation.externalIdentities.githubAccountId } : {}) }));
      task = (await this.deps.store.getTask(task.id))!;
    }
    const input = {
      taskId: task.id,
      projectId: args.projectId,
      title: args.title,
      createdAt: task.createdAt,
      prompt: args.title,
      branch: args.branch,
      target: args.target,
      project: { ...(await this.deps.store.effectiveProjectConfig(project)), repos: [args.repo] },
      workflowEdit: true,
      grant: authorization.capabilities,
      grantPrincipal: caller.principal,
      delegationId: workflowDelegation?.id,
      authorizationProfile: authorization.profileId,
    } as TaskInput;
    try {
      await withTimeout(
        this.deps.client.workflow.start(pinnedType(WORKFLOW_TYPE['merge-only']!, mergeOnlyVersion), {
          taskQueue: this.deps.taskQueue,
          workflowId: task.id,
          workflowTaskTimeout: TASK_WORKFLOW_TASK_TIMEOUT,
          args: [input],
        }),
        START_TIMEOUT_MS,
      );
    } catch (e) {
      (await this.deps.store.deleteTask(task.id));
      throw new Error(
        `Could not start the workflow-edit task: the durable engine didn't accept it (${e instanceof Error ? e.message : String(e)}). ` +
        `Nothing was queued — check that Temporal is healthy and try again.`,
      );
    }
    const started = this.resolveStart(task.workflow, task.workflowVersion,
      (await this.deps.store.getProject(task.projectId))?.organizationId);
    if (started) (await this.saveAgentSnapshot(task.id, started.manifest, input));
    return task;
  }

  /** Installed + built-in workflows, with versions (§21d). */
  async listWorkflows(token: string, organizationId = 'org_personal'): Promise<WorkflowSummary[]> {
    (await this.require(token, 'list_workflows', { organizationId }));
    return this.deps.workflows?.list(organizationId) ?? [];
  }

  /**
   * Task-form parameter schemas for selectable workflows (§10.4). Includes
   * installed workflows when a manager is configured, else the built-ins — so
   * the New Task form can offer any registered workflow. Read-only, session-gated
   * by the gateway, so it takes no capability (matches the prior inline handler).
   */
  workflowSchemas(organizationId = 'org_personal'): { name: string; description: string; params: unknown; stages: unknown }[] {
    const taskSchemas = this.deps.workflows
      ? this.deps.workflows.schemas(organizationId)
      : MANIFESTS.filter((m) => m.kind !== 'coordinator').map((m) => ({ name: m.name, description: m.description, params: m.params, stages: m.stages }));
    const settingsOnly = MANIFESTS
      .filter((m) => m.kind === 'coordinator' && m.params.length)
      .map((m) => ({ name: m.name, description: m.description, params: m.params, stages: m.stages }));
    const schemas = [...taskSchemas, ...settingsOnly];
    if (!this.deps.hosted) return schemas;
    return schemas.map((schema) => ({
      ...schema,
      params: Array.isArray(schema.params) ? schema.params.map((raw) => {
        const field = raw as FieldSpec;
        if (field.name !== 'remote' || field.type !== 'select') return field;
        return {
          ...field,
          options: ['pr', 'push'],
          default: 'pr',
          help: 'How completed hosted repository work lands: pr — open the exact GitHub proposal before Review and land it under a confirming human’s GitHub authorization; push — advanced direct push without a pull request.',
        } satisfies FieldSpec;
      }) : schema.params,
    }));
  }

  /**
   * The event catalog for the event-trigger picker (SPEC §5): every workflow's
   * declared events + the core platform events, each with payload fields a filter
   * can match. Read-only, session-gated by the gateway (like workflowSchemas).
   */
  eventCatalog(): { type: string; description: string; fields: Record<string, string>; source: string }[] {
    return eventCatalog();
  }

  /**
   * Install a workflow from a git repo and roll the worker to serve it (§21d/§21e).
   * Requires a configured workflow manager; refuses to shadow a built-in name.
   */
  async installWorkflow(token: string, args: { url: string; ref?: string; name?: string }, organizationId = 'org_personal'): Promise<{ name: string; version: string }> {
    (await this.require(token, 'install_workflow', { organizationId }));
    if (this.deps.hosted) throw new FeatureOffError('External workflow code is disabled in hosted deployments');
    if (!this.deps.workflows) throw new FeatureOffError('workflow installation is not enabled on this server');
    return this.deps.workflows.install(args, organizationId);
  }
}

/** Can `caps` hand a vault credential grant to a task? Its own grant must
 * cover it, or it administers credentials (wiki plans/PLAN-passwords §6). */
function canGrantCredential(caps: Capability[], grant: Capability): boolean {
  return allows(caps, grant) || allows(caps, 'credential:write');
}

/** The level and scope an Avatar grants its forks. */
function avatarSelection(avatar: Avatar): AuthorizationSelection {
  return selectionOf(avatar.authorization, avatar.projectId);
}

/** What a fork acting for an Authorizer stores as its authorization: backed by
 * the Authorizer (`principal: avatar:<id>`), so it is attenuated live. */
type AvatarGrant = EffectiveAuthorization & { principal: string; profileAttenuated: false;
  credentialPolicies: VaultTaskPolicyOverrides };

/** Does `inner` reach no further than `outer`? */
function scopeWithin(inner: AuthorizationSelection, outer: AuthorizationSelection): boolean {
  if (outer.scope === 'global') return true;
  if (outer.scope === 'organization') return inner.scope !== 'global';
  return inner.scope === 'projects' && (inner.projectIds ?? []).every((id) => (outer.projectIds ?? []).includes(id));
}

/** The level and scope an effective package was minted from. */
function selectionOf(authorization: { level?: string; profileId?: string; scope?: AuthorizationSelection['scope']; projectIds?: string[] },
  projectId: string): AuthorizationSelection {
  const scope = authorization.scope ?? 'projects';
  return { level: authorization.level ?? authorization.profileId ?? 'developer', scope,
    ...(scope === 'projects' ? { projectIds: authorization.projectIds?.length ? authorization.projectIds : [projectId] } : {}) };
}

/** Does a stored authorization selection reach `projectId`? One without a
 * scope is the task's own project only. */
function authorizationReaches(held: Partial<AuthorizationSelection> | undefined, projectId: string, ownProjectId: string): boolean {
  return held?.scope === 'global' || held?.scope === 'organization'
    || (held?.scope === 'projects' ? !!held.projectIds?.includes(projectId) : projectId === ownProjectId);
}

/** A task as a link: where a message continued (`continuedIn`). */
export interface TaskLink { id: string; num?: number; title: string }

function taskLink(task: TaskRecord): TaskLink {
  return { id: task.id, ...(task.num != null ? { num: task.num } : {}), title: task.title };
}

function uniqueFileRefs(files: FileRef[]): FileRef[] {
  const seen = new Set<string>();
  return files.filter((file) => {
    const key = `${file?.id ?? ''}\0${file?.name ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const EXECUTION_POLICY_KEYS = ['worldProvider', 'runnerPoolId', 'resources', 'network', 'monthlyBudgetMicros', 'hibernateAfterMs', 'region'] as const;
function executionConfigOf(config: import('../domain/types.js').ProjectConfig): Partial<OrganizationExecutionPolicy> {
  return Object.fromEntries(EXECUTION_POLICY_KEYS.filter((key) => config[key] !== undefined).map((key) => [key, config[key]]));
}
function applyExecutionConfig(config: import('../domain/types.js').ProjectConfig, patch: Record<string, unknown>) {
  const next: Record<string, unknown> = { ...config };
  for (const key of EXECUTION_POLICY_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
    if (patch[key] == null) delete next[key];
    else next[key] = patch[key];
  }
  return next as import('../domain/types.js').ProjectConfig;
}

/** What a task stopped by its full disk is told when it gets a bigger one. */
function biggerDiskNotice(diskGb: number, fromGb: number | undefined, inPlace = false): string {
  // A VM world's disk grows where it is (vm/provider.ts): nothing moves.
  if (inPlace) return `[${BRAND} bigger disk] The disk was full. It now has ${diskGb} GB, grown in place: every file is where you left it, so carry on.`;
  return `[${BRAND} bigger disk] The disk was full. This task's computer now has a ${diskGb} GB disk${fromGb != null ? `; you are still on ${fromGb} GB` : ''}. `
    + 'You move to it when this task parks: end your turn with pause(3) without jobs (stop any job first). '
    + 'You resume with every tracked file and uncommitted change; Git-ignored files (dependencies, build output) and running processes do not carry over.';
}

/** A size or provider a task asks for while its world is still on the old one. */
type ComputerChange = { from: MachineShape; to: MachineShape; provider?: { from: string; to: string } };

/** What an agent is told when its task's Computer changes under it. */
function computerChangeNotice(change: ComputerChange, inPlace = false): string {
  if (change.provider) inPlace = false; // a move always goes through the checkpoint
  const where = (provider: string | undefined) => (!provider ? '' : isAnyProvider(provider)
    ? ' on whichever provider fits it (this one does not)' : ` on ${providerLabel(provider)}`);
  return `[${BRAND} computer change]\n\nThis task's computer is now ${describeMachine(change.to)}${where(change.provider?.to)}; `
    + `you are still on ${describeMachine(change.from)}${where(change.provider?.from)}. `
    + 'You move to it when this task parks: end your turn with pause(3) without jobs. A pause that waits on jobs keeps this machine, '
    + 'so first let them finish or stop them (stop_job); if one is running out of room, stopping it now is usually right. '
    + (inPlace
      ? 'Its disk keeps everything, Git-ignored files included; only running processes do not carry over.'
      : 'You resume with every tracked file and uncommitted change; Git-ignored files (dependencies, build output) and running processes do not carry over.');
}

/** A full disk that grows when the machine restarts (Agent37): the task parks for it, keeping every file. */
function biggerDiskAtStartNotice(diskGb: number): string {
  return `[${BRAND} bigger disk] The disk was full. It grows to ${diskGb} GB when this task's machine restarts: `
    + 'end your turn with pause(3) without jobs (stop any job first). Every file stays where you left it, Git-ignored ones included; running processes do not carry over.';
}

/** What an agent is told when its running computer's disk will grow at its next start. */
function diskAtStartNotice(diskGb: number): string {
  return `[${BRAND} computer change]\n\nThis task's disk becomes ${diskGb} GB when its machine next restarts: end your turn with `
    + 'pause(3) without jobs when you need the room. Every file stays where you left it; only running processes do not carry over.';
}

/** What an agent is told when its running computer's disk grew under it. */
function diskGrownNotice(diskGb: number): string {
  return `[${BRAND} computer change]\n\nThis task's disk is now ${diskGb} GB. It grew in place: nothing moved and nothing needs restarting.`;
}

/** A webhook delivery the hook could not authenticate. */
export class WebhookAuthError extends Error {
  code = 'unauthorized';
  status = 401;
  constructor() { super('webhook delivery needs a valid signature or token'); }
}

/** A JSON object stays as sent; a form becomes its fields; anything else is
 *  kept as `body` so a filter can still match it. */
function parseWebhookBody(raw: Buffer, contentType: string | undefined): Record<string, unknown> {
  const text = raw.toString('utf8');
  if (!text.trim()) return {};
  if (/application\/x-www-form-urlencoded/i.test(contentType ?? '')) return Object.fromEntries(new URLSearchParams(text));
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : { body: parsed };
  } catch {
    return { body: text };
  }
}

/** A task's machine or disk at a cloud provider (GET /api/organizations/:id/computers). */
export interface HeldComputer {
  taskId: string;
  num?: number;
  attempt?: number;
  title: string;
  projectId: string;
  projectName: string;
  taskStatus?: string;
  provider: string;
  /** ready: running (or its provider paused it); parked: stopped, disk kept; degraded: lost at its provider. */
  state: 'ready' | 'parked' | 'degraded';
  /** When its state last changed. */
  since: number;
  machine?: MachineShape;
  /** Whether the caller can free it now (POST /api/tasks/:taskId/release-computer). */
  releasable: boolean;
}

/** The person a caller speaks as in a conversation. An agent's token names the
 * person it acts for (its delegation), but what the agent says is its own: as
 * "Task #N", never as that person — else the reply goes back to them as a
 * mention, and their own mentions read as answered (pramana#113). */
function speakingUser(caller: { kind: string; humanSubject?: { userId?: string } }): string | undefined {
  return caller.kind === 'agent' ? undefined : caller.humanSubject?.userId;
}

/** A hook as people see it; a chat bot lists the people linked through it. */
export type WebhookView = IncomingWebhook & { linked?: Array<LinkedPerson & { name?: string }>; connectedBy?: string };

/** A person's linked chat account, with the bot it was made with. */
export type ChatLinkView = Omit<ChatLink, 'hookId' | 'projectId' | 'organizationId'> & { bot: { id: string; name: string; username?: string } };

/** How many files of a world's checkouts are not committed (what an import of its branch leaves behind). */
async function uncommittedFiles(world: import('../world/types.js').World): Promise<number> {
  let count = 0;
  for (const repo of worldRepos(world.handle)) {
    const status = await world.exec('git', ['status', '--porcelain'], { cwd: repo.root }).catch(() => undefined);
    if (status?.code === 0) count += status.stdout.split('\n').filter((line) => line.trim()).length;
  }
  return count;
}

/** Projects approved for a task beyond its own selection by someone not acting for its person
 * (`_authorization.approvedProjectIds`, KarmaxApi.approveProjectsForPerson). */
function approvedProjectsOf(task: Pick<TaskRecord, 'params'>): string[] {
  const approved = (task.params?._authorization as { approvedProjectIds?: unknown } | undefined)?.approvedProjectIds;
  return Array.isArray(approved) ? approved.filter((id): id is string => typeof id === 'string') : [];
}

/** The saved copies an item's attachments name (wiki features/task-status § Attachments). */
function savedAttachmentIds(item: Pick<TodoRow, 'attachments'> | undefined): string[] {
  return (item?.attachments ?? []).flatMap((attachment) => (attachment.kind === 'open' && attachment.artifact ? [attachment.artifact] : []));
}

/** "no task X", and for a #number what to pass instead (#1494: "2" meant the CEO, #2 of another project). */
export function noTaskMessage(taskId: string): string {
  return /^#?\d+$/.test(String(taskId).trim())
    ? `no task ${taskId}: task_id takes a task's id (task_…), not its #number. find_task(project_id, number) gives the id (for a task in another project, pass that project's id)`
    : `no task ${taskId}`;
}
