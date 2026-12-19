import { notPullRequestSql, pullRequestOf, type PullRequestOf } from '../domain/pull-requests.js';

/** A task as a list row or a notification names it. */
/** What names a task in its address (domain/console-links.ts taskPath): its
 *  number, which its attempts share, and which attempt it is unless the principal. */
export interface TaskNumber { num?: number; attempt?: number }
export interface TaskPointer extends TaskNumber { id: string; projectId: string }
/** A task row `t`'s TaskNumber, with the joins it needs; taskNumber() reads it. */
const TASK_NUMBER_SQL = 'COALESCE(t.num, root.num) AS num, CASE WHEN i.principalAttemptId<>t.id THEN t.attemptNumber END AS attempt';
const TASK_NUMBER_JOINS = 'LEFT JOIN tasks root ON root.id=t.intentId LEFT JOIN task_intents i ON i.id=t.intentId';
type TaskNumberRow = { num: number | null; attempt: number | null };
function taskNumber(row: TaskNumberRow): TaskNumber {
  return { ...(row.num != null ? { num: Number(row.num) } : {}), ...(row.attempt != null ? { attempt: Number(row.attempt) } : {}) };
}
export interface TaskHeader extends TaskNumber { id: string; title: string; projectId: string; status?: string; stage?: string;
  /** Set when the row is a pull request of its task (SPEC §11.1): the header is its task's. */
  pullRequest?: { taskId: string; checkout: string } }
import { scrubSecrets } from '../platform/error-reports.js';
import { CEO_PROJECT_NAME, LEGACY_CEO_PROJECT_NAME, RESERVED_PROJECT_SLUGS } from '../domain/coordinator.js';
import { forkSourceId, isDerivedTaskTitle, taskNaming } from '../domain/task-title.js';
import { STORE_TASKS } from '../domain/task-store.js';
import { parseTaskStart, startComputer, startParamsKey, type TaskStart } from '../domain/task-start.js';
import { ANY_PROVIDER, applyComputer, normalizeComputer, LOCAL_WORLD_KINDS, runsOnHost, defaultLoginSandboxes, type ComputerSpec,
  ownMaxPrice, unsetMaxPrices, withoutMaxPrice } from '../domain/computer.js';
/** The local world kinds as an SQL list (`NOT IN (…)`): constants, never input. */
const LOCAL_KINDS_SQL = LOCAL_WORLD_KINDS.map((kind) => `'${kind}'`).join(',');
import { AdmissionBackpressureError } from '../domain/admission-error.js';
import { ConflictError, ValidationError } from '../platform/errors.js';
import { utf8Tail } from '../util/utf8-tail.js';
import { sponsoredBy } from '../domain/automation-sponsor.js';
import * as __asyncCollections from '../util/async-collections.js';
import { DELEGATION_NO_EXPIRY } from '../domain/delegation-expiry.js';
import { alerts, askFirstLine, askRingKey, missedAlertKey, missedAlertPrefix, readMissedAlert, ringTime, type AlertReach, type MissedAlert } from '../domain/alert-reach.js';
import { isDelegationWithdrawal } from '../domain/escalation.js';
import { accountWaitNeedsPerson, LOGIN_WAIT_ALERT_DELAY_MS, LOGIN_WAIT_AUDIENCE } from '../domain/account-wait.js';
import { humanAudience, reviewAudience, runAudience, runAudienceAsync } from './task-audience.js';
import { credentialIds, taskSelectionTimes, decayVaultUsage, type VaultSelectionUsage, type VaultUsage } from '../util/vault-usage.js';
import { assertAccountNameAllowed, canonicalAccountName } from '../domain/account-names.js';
import { validGitBranch } from '../util/git-ref.js';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { isIP } from 'node:net';
import { sameRepository } from '../world/repository-identity.js';
import { hostedRepositoryUrl, landsByPushOnTavya, parseHostedUrl, type HostedRepositoryState } from '../domain/hosted-repository.js';
import { pinTarget, workingFolder, worldCheckoutNames } from '../domain/world-location.js';
import { CHECKED_JSON_COLUMNS, isPostgresTarget, jsonText, openSqlDatabase, storableJsonText, type SqlDatabase } from './sql.js';
import { watchAuthorityWrites } from './authorization-epoch.js';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { importSqliteDatabase, type SqliteImportResult } from './postgres-migration.js';
import { passEntryMetadata } from '../autonomy/pass-path.js';
import { COMMON_SETTINGS_WORKFLOW, SETTINGS_OWNED_PROJECT_CONFIG, SHARED_SETTING_NAMES, effectiveSettingsOwnedValue, isWorkflowSettings, settingsOwnedConfigValue,
  splitSettingsOwnedConfig, splitSharedSettings, type SettingsOwnedProjectConfig } from '../domain/shared-settings.js';
import {
  Project,
  ProjectConfig,
  TaskList,
  TaskRecord,
  TaskParams,
  AgentProfile,
  TaskView,
  AttentionAsk,
  TaskNeeds,
  ChildTaskSummary,
  ForkTaskSummary,
  ReviewInfo,
  ReviewAction,
  KarmaxEvent,
  Tag,
  SavedView,
  TaskTemplate,
  TaskQuery,
  Organization,
  OrganizationExecutionPolicy,
  OrganizationUsagePolicy,
  OrganizationMembership,
  OrganizationInvitation,
  AuthorizationSelection,
  Team,
  TeamMembership,
  ProjectMembership,
  PrincipalRef,
  TaskCreatedVia,
  ProjectPrincipalRef,
  ConfirmationPolicy,
  Avatar,
  AvatarAvailability,
  Repository,
  ProjectRepository,
  GitConnection,
  InboxItem,
  CredentialNotice,
  DeliveryPreferences,
  DeliveryChannel,
  PushSubscriptionInput,
  PushSubscriptionRecord,
  PushSend,
  PushSendRecord,
  PushSendKind,
  Urgency,
  OrganizationIdentityPolicy,
  WorldCheckpoint,
  RunnerPool,
  WorldProviderConnection,
  UsageEvent,
  PromotedArtifact,
  ExecutionRecord,
  ExecutionFrame,
  PreviewLease,
  WorldHandleRef,
  ResourceAttachment,
  ResourceRevision,
  FileActivityInput,
  ResourceLease,
  ResourceCandidate,
  StorageLocation,
  StorageLocationUsage,
  DEFAULT_URGENCY,
  PUSH_DEFAULT_URGENCIES,
  URGENCY_LEVELS,
  normalizeUrgency,
  urgencyRank,
} from '../domain/types.js';
import { resourceDriver } from '../domain/resource-drivers.js';
import { alertText, pushTag, tagTaskId, type AlertText } from '../domain/alert-text.js';
import { ALERT_RECEIPTS_MS, type AlertReceipt, type AlertReceiptInput } from '../domain/alert-receipts.js';
import {
  COMPUTE_MARKUP_MAX_PERCENT,
  COMPUTE_PACK,
  COMPUTE_PRICE_MULTIPLIER,
  computeChargeMicros,
  computeMultiplierAt,
  type ComputePriceChange,
  type CreditPricing,
  creditMultiplierAt,
  EntitlementError,
  isHostedPlanId,
  organizationEntitlements,
  prepaidExpiry,
  MAX_GIFTED_COMPUTE_PACKS,
  type HostedPlanId,
  type OrganizationEntitlements,
  usageChargeMicros,
} from '../domain/entitlements.js';
import { newId } from '../util/id.js';
import type { TaskTemplateContent } from '../domain/task-templates.js';
import type { RestartCause, RestartFailure } from '../domain/turn-admission.js';
import { TODO_TITLE_SPLIT, settledByTaskEnd, splitTodoText, type SeenMark, type TodoChange, type TodoRow } from '../domain/todos.js';
import { BookmarkLimitError, type BookmarkRow } from '../domain/bookmarks.js';
import { askClosuresKey, askDismissalsKey, askOpen, conversationAsks, readAskClosures, readAskDismissals, readAsksOpenFrom, waitSignature, withDismissals } from '../domain/task-asks.js';
import { normalizeFollowUpTriggers, taskUnstarted, type FollowUpTrigger } from '../domain/triggers.js';
import { EVENT_RETENTION_MS as PROJECT_EVENT_RETENTION_MS, EVENT_DISTINCT_VALUES, EVENT_OCCURRENCE_BYTES, EVENT_RECENT_OCCURRENCES,
  boundEventPayload, hasTemplate, valuesAtPath, type EventFollow, type EventOccurrence, type KeyedRun, type ProjectEvent, type ProjectEventClaim, type ProjectEventRecord,
  type ProjectEventClaimState } from '../domain/project-events.js';
import { paymentMerchantMatches } from '../util/payment-merchant.js';
import { previewHostname } from '../gateway/previews.js';
import { SETTLES_REQUESTS, settleTaskRequests, tasksWithOpenRequests } from '../platform/settled-requests.js';
import { OPEN_CONNECTION } from '../integrations/connection-requests.js';
import { ELICITATION_OPEN_FOR_MS } from '../platform/mcp-elicitations.js';
import { avatarOfTask } from '../platform/avatars.js';
import { reportError } from '../platform/error-reports.js';
import { withPullRequestStates } from '../integrations/github-pr.js';
import { lifecycleEventPayload } from '../domain/view-publication.js';
import { listState } from '../domain/list-state.js';
import { taskForkSourceIds } from '../domain/forks.js';
import { expiredVersions, loadFinishedHolds, loadVersionHolders, nothingToRestore, taskEnded, unreferencedCaptures, type FinishedHold } from './data-retention.js';
import { coordinatorSetting } from '../domain/coordinator.js';
import { agentHistoryArchive, type AgentHistoryArchive, type AgentHistoryRow } from './agent-histories.js';
import { noteExternalEffect } from './transaction-effects.js';
import { STEP_ID_MAX_BYTES, type AgentStep, type StepTurn } from '../domain/agent-steps.js';
import { WORLD_USAGE_TABLE, WORLD_USAGE_TABLES } from './world-usage.js';
import { READY_IMAGE_TABLES, READY_IMAGE_TABLE_NAMES } from './ready-images.js';
import { TASK_HISTORY_TABLE_NAMES, forgetHistorySteps, taskHistoryTables } from './task-history.js';
import { AGENT_STEP_TABLES, AGENT_STEP_TABLE_NAMES, POSTGRES_JSON_FUNCTION, countSteps, countTurns, eventTurns, mergeCountedSteps, postgresStepTriggers,
  sqliteStepTriggers, stepOf, turnOf } from './agent-steps.js';
import { ATTENTION_TABLES, ATTENTION_TABLE_NAMES } from './attention.js';
import { FILE_ACTIVITY_TABLE_NAMES, activityFeed, activityHead, changedUnder, deletePlaceFileRows, insertFileActivity, loggedVersions, migrateFileActivity, versionSeq, type FeedCursor } from './file-activity.js';
import { FILE_SHARE_TABLE_NAMES, migrateFileShares } from './file-shares.js';
import { DAV_TABLE_NAMES, migrateDav } from './dav.js';
import { DERIVE_TABLES, deleteOrganizationDerivatives } from './derivatives.js';
import { FILE_EVENT_TABLES, FILE_EVENT_TABLE_NAMES } from './file-events.js';
import { FILE_TRASH_TABLES, FILE_TRASH_TABLE_NAMES, deletePlaceTrashRows, leaveTrash } from './file-trash.js';
import { deletePlaceSearchRows, deleteProjectSearchRows, migrateFileSearch, migrateTextQueue } from './file-search.js';
import { FILE_UPLOAD_TABLES, deleteProjectFileUploads } from './file-uploads.js';
import { FILE_IMPORT_TABLES, deletePlaceImportRows, deleteProjectFileImports } from './file-imports.js';
import { LINK_UPLOAD_TABLES, deleteProjectLinkUploads } from './link-uploads.js';
import { FILE_ACTIVITY_ROWS_MAX, foldChanges, normalActivityPath, validActor } from '../domain/file-activity.js';
import { METRIC_TABLES, METRIC_TABLE_NAMES, METRIC_TASK_TABLE_NAMES } from './metrics.js';
import { REPOSITORY_USAGE_MARKER, REPOSITORY_USAGE_TABLES, REPOSITORY_USAGE_TABLE_NAMES, attachmentRepositoryBytes,
  checkRepositoryUsage, computeRepositoryUsage, countRepositoryFile, dropRepositoryUsage, locationRepositoryBytes, managedRepositoryBytesByAttachment,
  managedRepositoryBytesByProject } from './repository-usage.js';
import type { SiteAnalyticsCount, SiteAnalyticsRow, SiteVisitorMark } from '../domain/site-analytics.js';

/** How many dismissals a person's preferences keep (the newest). */
const MAX_DISMISSED = 500;
/** The order queued runner leases are admitted in: priority, then who asked
 * first (a caller that gave up at its deadline and asked again keeps its place). */
const QUEUE_ORDER = 'priority DESC, COALESCE(queuedSince, createdAt), createdAt';

// Shared by Store instances in this process, never by another gateway/worker.
const PROCESS_EVENT_ORIGIN = crypto.randomUUID();
function foreignRows(rows: any[]): { seqs: number[]; events: Array<KarmaxEvent & { seq: number }> } {
  return {
    seqs: rows.map(row => Number(row.seq)),
    events: rows.filter(row => row.origin !== PROCESS_EVENT_ORIGIN).map(row => ({
      seq: Number(row.seq), taskId: row.taskId, type: row.type, ts: Number(row.ts), payload: JSON.parse(row.payload),
    })),
  };
}

export type CollaborationRequestStatus = 'pending' | 'completed' | 'failed';

/** Where a person's delegations are looked for (`Store.revokePersonDelegations`). */
export type PersonDelegationScope = { organizationId?: string; projectId?: string } | 'everywhere';

export interface CollaborationRequest {
  id: string;
  requesterTaskId: string;
  targetTaskId: string;
  targetRole: string;
  action: 'publish_branch';
  status: CollaborationRequestStatus;
  afterSeq: number;
  createdAt: number;
  updatedAt: number;
  settledAt?: number;
  result?: Record<string, unknown>;
  notifiedAt?: number;
}

/**
 * Where a workflow publication sits in its task's history (WF-27): the
 * publishing run, the view's `updatedAt` (that run's history length, so
 * monotonic within the run) and the conversation revision it references.
 */
export interface ViewPublicationOrder {
  runId: string;
  seq: number;
  revision?: number;
}

type TaskSummaryRow = TaskNumberRow & { id: string; title: string; workflow: string; lastView: string | null };

/** A related task's list fields, without its conversation. `params` tells a
 * draft that never ran (a draft sub-task), which has no view of its own. */
function taskSummary(row: TaskSummaryRow, params?: string | Record<string, unknown>): ChildTaskSummary {
  const view = row.lastView ? JSON.parse(row.lastView) as TaskView : undefined;
  const fields = !view && params ? (typeof params === 'string' ? JSON.parse(params) : params) as Record<string, unknown> : undefined;
  return {
    id: row.id,
    ...taskNumber(row),
    title: row.title,
    workflow: row.workflow,
    ...(fields?.draft ? { lastView: { stage: 'setup', status: 'waiting',
      state: { draft: true, ...(fields._queuedAt ? { queued: true } : {}) } } } : {}),
    ...(view ? { lastView: {
      stage: view.stage,
      status: view.status,
      ...(view.waitingFor ? { waitingFor: view.waitingFor } : {}),
      ...(view.pointOfNoReturnPassed ? { pointOfNoReturnPassed: true } : {}),
      ...(view.state?.draft ? { state: { draft: true } } : {}),
    } } : {}),
  };
}

/** Conversation references are `${runId}:${revision}` (conversationPublisher):
 * does `stored` hold the same run's conversation at `reference`'s revision or later? */
function conversationSupersedes(stored: string, reference: string): boolean {
  const revision = (value: string) => {
    const at = value.lastIndexOf(':');
    const n = Number(value.slice(at + 1));
    return at > 0 && /^\d+$/.test(value.slice(at + 1)) && Number.isSafeInteger(n) ? { run: value.slice(0, at), n } : undefined;
  };
  const a = revision(stored), b = revision(reference);
  return Boolean(a && b && a.run === b.run && a.n >= b.n);
}

/** A task's accepted publication position plus the runs it has moved past. */
interface ViewOrderState { runId: string; seq: number; revision: number; retired: string[] }
/** Runs a task replaces are few; remember enough to outlast a straggler. */
const RETIRED_VIEW_RUNS = 16;

/**
 * Terminal statuses that auto-archive a task when it first reaches one (see
 * `Store.saveView`). Only fully-resolved outcomes — a failed task stays visible
 * because it usually needs attention.
 */
const AUTO_ARCHIVE_STATUS = new Set<string>(['done', 'cancelled']);

/**
 * Statuses after which `agent.output` rows may be pruned (`saveView`).
 *
 * Deliberately NOT `failed`, for the same reason `AUTO_ARCHIVE_STATUS` above is
 * not: a failed task is the one a human actually has to read. Pruning is only safe
 * because the full agent text has already been written into the view/transcripts —
 * and that premise fails exactly here. `src/platform/reconcile.ts` synthesizes a
 * `failed` view for any task whose Temporal execution died, so a boot-time
 * reconcile after a crash used to wipe the streamed output of every task that was
 * mid-flight, destroying the only record of what the agent was doing when it broke.
 */
const PRUNE_OUTPUT_STATUS = new Set<string>(['done', 'cancelled']);


/** Approval asks, the events that decide them, and the events that only silence
 * them (a person ignored the ask; the task still waits on it). As SQL lists. */
const sqlList = (types: string[]) => types.map((type) => `'${type}'`).join(', ');
const APPROVAL_ASK_TYPES = ['credential.approval-requested', 'permission.approval-requested',
  'authorization.approval-requested', 'connection.requested', 'repository-access.approval-requested', 'mcp.elicitation-requested',
  'spend.approval-requested', 'relay.approval-requested', 'environment.approval-requested'];
const APPROVAL_ASKS = sqlList(APPROVAL_ASK_TYPES);
const APPROVAL_DECISION_TYPES = ['credential.approval-resolved', 'connection.resolved',
  'permission.approval-resolved', 'authorization.approval-resolved', 'repository-access.approval-resolved', 'mcp.elicitation-resolved',
  'spend.approval-resolved', 'relay.approval-resolved', 'environment.approval-resolved'];
/** A relay request to turn a person's computer on (`want: online`, wiki
 * features/browsing-relay § Asking for it): a step they take, which ticks itself
 * when the relay comes online. Raised as `relay.approval-requested`, it is no
 * approval (nobody can grant it), so it lists as `needs-you` of its own, beside
 * any approval rather than in its place (pramana#292). As SQL, over events `e`. */
// COALESCE: an approval's event has no `want`, and `NOT (… AND NULL)` is NULL, which would leave it out.
const TURN_ON_ASK = "(e.type='relay.approval-requested' AND COALESCE(json_extract(e.payload, '$.want'), '')='online')";
const isTurnOnAsk = (ev: { type: string; payload: Record<string, unknown> }) => ev.type === 'relay.approval-requested' && ev.payload.want === 'online';
const APPROVAL_DISMISSAL_TYPES = ['credential.approval-dismissed', 'permission.approval-dismissed',
  'authorization.approval-dismissed', 'connection.dismissed', 'repository-access.approval-dismissed', 'mcp.elicitation-dismissed', 'relay.approval-dismissed', 'environment.approval-dismissed'];
const APPROVAL_DECISIONS = sqlList(APPROVAL_DECISION_TYPES);
const APPROVAL_DISMISSALS = sqlList(APPROVAL_DISMISSAL_TYPES);
const APPROVAL_SILENCERS = sqlList([...APPROVAL_DECISION_TYPES, ...APPROVAL_DISMISSAL_TYPES]);
/** An app connection's request that stopped asking (connected, declined, failed…), over events `r`: its record's status, announced as `connection.updated`. */
const CONNECTION_STOPPED_ASKING = `(r.type='connection.updated' AND COALESCE(json_extract(r.payload, '$.status'), '') NOT IN (${sqlList(OPEN_CONNECTION)}))`;

/**
 * Does an event type mean "a human is being asked to review this"? Such events
 * are routed to the review audience as an ACTIONABLE inbox item.
 *
 * The bar is a request, not the word "review". Event types are dotted
 * `namespace.action` paths, and the two earlier rules both spammed the inbox: a
 * substring match on `review` swept in every `preview.*` type, and matching any
 * `review` SEGMENT swept in `review.built` — which a task emits on every single
 * agent turn, so one task in review produced dozens of identical "review
 * requested" rows. Only a trailing `review-requested` (any separator) survives:
 * `software-dev.review-requested` and `review.requested` match, `review.built`,
 * `github.pr.review` and `preview.requested` do not.
 */
export const isReviewRequestEvent = (type: string): boolean =>
  !type.startsWith('github.') && /(^|-)review-requested$/.test(type.replace(/[._]/g, '-'));

/**
 * The metadata index. Temporal holds the authoritative live workflow state;
 * this store is the searchable index of projects/lists/tasks/profiles plus an
 * append-only event log that powers the live UI stream.
 */
/** The deletion-queue entry `WorldCheckpointService.collectGarbage` consumes. A
 * chunked (format 2) checkpoint carries what releasing its chunks needs. */
function checkpointGcEntry(worldId: string, checkpoint: WorldCheckpoint): string {
  return JSON.stringify({ worldId, objectKey: checkpoint.filesystemDelta!.objectKey,
    ...(checkpoint.filesystemDelta!.format === 2 ? { projectId: checkpoint.projectId, filesystemDelta: checkpoint.filesystemDelta } : {}) });
}

/**
 * PostgreSQL Store transactions run concurrently (READ COMMITTED); there is no
 * installation-wide write lock (`KARMAX_STORE_GLOBAL_LOCK=1` restores it for
 * one release). A compound read-modify-write protects its invariant itself:
 * a conditional UPDATE or a unique constraint when one statement suffices, a
 * row lock (`FOR UPDATE`, `lockTask`) for one row, or `db.lock` on the entity
 * that owns an invariant spanning rows. Advisory keys come before row locks,
 * in this order (a transaction may skip levels, never go back up):
 */
export const STORE_LOCK_ORDER = [
  'store-migration', // boot migrations
  'account-closure', 'account-names', // closing an account; organization and user names, unique across the installation
  'account:<userId>', // a user's preferences, closure and user-owned credentials
  'org:<orgId>', // organization administration: members, teams, policies, projects, repos, pools, locations, requests, vault index
  'world-lease:<orgId>', 'usage:<orgId>', 'storage:<orgId>', // admission against an organization's caps and quota
  'project:<projectId>', 'task-num:<projectId>', // project tags/views/members; task numbers and order
  'world:<worldId>', 'execution:<id>',
  'vault:<orgId>', // an organization's vault item index, credential requests and connector outbox
  'vault-keyring:<scope>', // creating or shredding a vault scope's keyring (vault-database.ts)
  'dav-locks:<projectId>', // one project's WebDAV locks (src/store/dav.ts)
  'kv:<key>', 'wiki:<orgId>:<path>', 'permission-requests:<orgId>:<taskId>', 'service-connections:<orgId>:<taskId>', // one value rewritten from its previous value
] as const;
// Row locks follow every advisory key. A refresh write-back (refresh-lease.ts)
// locks its credential_refresh_leases row FOR UPDATE, after the caller's keys
// (`vault:<orgId>`, `account:<userId>`) and before the vault's rows; taking or
// renewing a lease is one statement on that row alone, outside any transaction.
// The vault's (vault-database.ts): a write
// share-locks its scope's vault_keyrings row, then swaps vault_entries rows;
// rotating or shredding a scope (key rotation, organization deletion, account
// erasure) locks that keyring row FOR UPDATE first, so no write lands under a
// data key being retired. A scope with no keyring row has nothing to lock, so
// a shred and a write creating the keyring both take `vault-keyring:<scope>`;
// the write takes it only when it found no keyring row, so holds none of it.

/** Advisory lock namespaces registering in-flight seqs per table (PostgreSQL); see migrate(). */
const SEQ_KEYS = { events: 1802661240, audit_log: 1802661340, file_activity_batches: 1802661440 } as const;

/** What the retention sweep leaves of a revoked human delegation: nothing of
 * the person or what they allowed, only its task's id (`{"taskId":…}`; `{}` for
 * those purged before 2026-11-28), kept while that task exists so that its
 * revocation is never mistaken for a lapse and restored (delegation-restore.ts). */
const PURGED_DELEGATION = '{}';
const purgedDelegation = (json: string): boolean => {
  if (json === PURGED_DELEGATION) return true;
  try { return !(JSON.parse(json) as { humanUserId?: unknown }).humanUserId; } catch { return true; }
};
/** A row of `events`, and the event it stores. */
type EventRow = { seq: number; type: string; taskId: string; ts: number; payload: string };
const storedEvent = (row: EventRow): KarmaxEvent & { seq: number } =>
  ({ seq: row.seq, type: row.type, taskId: row.taskId, ts: row.ts, payload: JSON.parse(row.payload) });

/** A checkpoint's stored bytes: its write-time column, else (a row saved without it) its manifest's. */
const CHECKPOINT_DELTA_BYTES = `COALESCE(deltaBytes, CAST(json_extract(manifest, '$.filesystemDelta.bytes') AS INTEGER), 0)`;
/** How long a recount of an organization's repository totals serves later
 * refusals (Store.recountRepositoryUsage): a burst of refused uploads (restic
 * sends several at once and retries) costs one scan, not one each. */
export const RECOUNT_SERVES_MS = 5_000;

/** A quota check that would refuse on the running totals alone (Store.refusingOnlyWhenExact). */
class OverByTotals extends Error {
  constructor() { super('the storage totals say this does not fit; recount before refusing'); }
}

/** A person as the store knows them from sign-in: `emailVerified` once they proved they read that address. */
export interface PersonName { id: string; name: string; email?: string; emailVerified?: boolean }

/** A pool's row (wiki features/approval-budgets). `granted` is a person's: what they
 * were given in all (left = granted − live draws); null on an agent's row, whose pool
 * is its task budget. `original` is what was left right after the last top-up. */
export interface ApprovalBudgetRow {
  organizationId: string; principal: string; currency: string; granted: number | null;
  original: number; toppedUpAt: number; toppedUpBy?: string;
}
export interface ApprovalLedgerEntry {
  id: string; organizationId: string; principal: string;
  /** top-up (+, from `counterpart` when an agent or budgeted person gave it), give (−, to `counterpart`),
   *  set (a budget set from unlimited), unlimited (budget removed), budget (a task budget edit), migration. */
  kind: 'top-up' | 'give' | 'set' | 'unlimited' | 'budget' | 'migration';
  amount: number; currency: string; by?: string; counterpart?: string; note?: string; createdAt: number;
}

/** An approval row of For me as a needs read saw it (`Store.approvalRowsOf`). */
export interface ApprovalRowSeen { id: string; seq: number; requestId?: string }

export class Store {
  /** Compound service mutations must include their reads in this boundary. */
  transaction<T>(operation: () => Promise<T>): Promise<T> {
    return this.db.transaction(operation);
  }

  /** Entity locks held until the surrounding transaction ends (`SqlDatabase.lock`). */
  lock(...keys: string[]): Promise<void> { return this.db.lock(...keys); }

  /** Run `operation` once the surrounding transaction commits (now, outside
   * one), outside its context; a rollback drops it. How a service tells
   * listeners about a change: one told inside the transaction would see
   * uncommitted state, and every query it started would run on, and outlive,
   * the transaction's connection (tavya-error cb701a5d3ee7fe2e). */
  afterCommit(operation: () => unknown): void { this.db.afterCommit(operation); }

  /** Lock a task's row for a read-modify-write of it, or of anything only it
   * owns (its view, params, review info, inbox). Nothing on SQLite. */
  async lockTask(taskId: string): Promise<void> {
    if (!this.db.inTransaction()) throw new Error('lockTask() must run inside a transaction');
    if (this.db.dialect === 'postgres') await this.db.prepare('SELECT 1 FROM tasks WHERE id = ? FOR UPDATE').get(taskId);
  }

  /** Lock a logical task's attempt group (its `task_intents` row) for a
   * decision over its attempts. Lock attempt rows (`lockTask`) before it. */
  private async lockIntent(intentId: string): Promise<void> {
    if (this.db.dialect === 'postgres') await this.db.prepare('SELECT 1 FROM task_intents WHERE id = ? FOR UPDATE').get(intentId);
  }

  /** Lock a resource attachment's row: `update` to change what it owns (its
   * current revision, revisions, enabled state), `key share` to add a child
   * that depends on it (a revision, lease, candidate or checkpoint reference). */
  private async lockAttachment(id: string, mode: 'update' | 'key share'): Promise<void> {
    if (this.db.dialect === 'postgres')
      await this.db.prepare(`SELECT 1 FROM resource_attachments WHERE id = ? FOR ${mode === 'update' ? 'UPDATE' : 'KEY SHARE'}`).get(id);
  }

  /** Read a kv value this transaction will rewrite: other rewriters of `k`
   * wait until it commits. */
  async kvGetForUpdate(k: string): Promise<string | undefined> {
    if (!this.db.inTransaction()) throw new Error('kvGetForUpdate() must run inside a transaction');
    await this.db.lock(`kv:${k}`);
    return this.kvGet(k);
  }

  /** Lock an organization's administration (`org:<id>` in STORE_LOCK_ORDER). */
  private async lockOrganization(organizationId: string | undefined): Promise<void> {
    await this.db.lock(`org:${organizationId ?? 'org_personal'}`);
  }

  /** Lock the organization a team belongs to and return the team. */
  private async lockTeamOrganization(teamId: string): Promise<Team | undefined> {
    const team = await this.getTeam(teamId);
    if (team) await this.lockOrganization(team.organizationId);
    return team;
  }

  /** Lock the organization a project belongs to and return the project as of
   * holding it. A project transfer holds both organizations' locks, so a
   * project read under its organization's lock cannot move meanwhile. */
  private async lockProjectOrganization(projectId: string): Promise<Project | undefined> {
    for (;;) {
      const before = await this.getProject(projectId);
      if (!before) return undefined;
      await this.lockOrganization(before.organizationId);
      const after = await this.getProject(projectId);
      if (!after || (after.organizationId ?? 'org_personal') === (before.organizationId ?? 'org_personal')) return after;
    }
  }

  /** Lock a project's row: `update` to rewrite what it owns (its config,
   * services), `key share` to add a child that must not outlive it or move
   * with a transfer it missed. Nothing on SQLite. */
  async lockProjectRow(projectId: string, mode: 'update' | 'key share'): Promise<void> {
    if (this.db.dialect === 'postgres')
      await this.db.prepare(`SELECT 1 FROM projects WHERE id = ? FOR ${mode === 'update' ? 'UPDATE' : 'KEY SHARE'}`).get(projectId);
  }

  /** A project read with its row locked, for a rewrite of its config. */
  private async lockedProject(projectId: string): Promise<Project | undefined> {
    await this.lockProjectRow(projectId, 'update');
    return this.getProject(projectId);
  }

  /** ` FOR UPDATE` on PostgreSQL, for a SELECT whose row the transaction rewrites. */
  private get forUpdate(): string { return this.db.dialect === 'postgres' ? ' FOR UPDATE' : ''; }
  /** ` FOR KEY SHARE` on PostgreSQL, for the parent row a new child depends
   * on: its deletion (or a project transfer) waits for the child to commit. */
  private get forKeyShare(): string { return this.db.dialect === 'postgres' ? ' FOR KEY SHARE' : ''; }
   db!: SqlDatabase;
   hosted!: boolean;
  private userNames?: () => Array<PersonName> | Promise<Array<PersonName>>;
  /** The channels this installation delivers (main.ts: the dispatcher's adapters).
   * Unset (tests, scripts): every channel a person turned on is taken to deliver. */
  deliveryChannels?: ReadonlySet<DeliveryChannel>;
  /** Whether a desktop app's device is connected now (main.ts: its live /ws
   * sockets). Unset: every desktop device is taken to be reachable. */
  desktopOnline?: (deviceId: string) => boolean;
  /** Linked accounts whose open pages should read their linked asks again (#1596; main.ts: a personal `inbox` change notice). */
  linkedAsksChanged?: (userIds: string[]) => void;
  private organizationEntitlementListeners = new Set<(organizationId: string) => unknown>();
  private closeListeners = new Set<() => Promise<unknown> | unknown>();
  private recordedEventListeners = new Set<(event: KarmaxEvent & { seq: number }) => unknown>();
  private accessListeners = new Set<(scopeKey: string) => unknown>();

  constructor(private readonly dbPath = ':memory:', options: { hosted?: boolean } = {}) {
  }

  /** Hold this process's database pool to at most `max` connections (an app
   * draining beside its successor, wiki planned/deploy-drain). */
  limitConnections(max: number): void { this.db.limitConnections?.(max); }

  static async create(dbPath = ':memory:', options: { hosted?: boolean } = {}) {
    const instance = new Store(dbPath, options);
    await instance.initialize(dbPath, options);
    return instance;
  }

  private async initialize(dbPath = ':memory:', options: { hosted?: boolean } = {}) {

    this.hosted = options.hosted === true;
    if (dbPath !== ':memory:' && !isPostgresTarget(dbPath)) fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = watchAuthorityWrites(openSqlDatabase(dbPath));
    // busy_timeout first: waiting (up to 5s) on a locked database beats failing
    // the caller outright. tsx-watch restarts overlap the outgoing and incoming
    // app for a few seconds, and the newcomer's boot writes (migrations,
    // credential registration) must not instantly kill a long agent turn's
    // event append with "database is locked" (that error cost a merge-agent
    // turn mid-conflict-resolution — the 05f9802 postmortem).
    (await this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;'));
    (await this.migrate());
    (await this.migrateData());
    (await this.migrateConversations());
    (await this.migrateSavedViews());
    (await this.migrateSharedSettings());
    (await this.migrateSettingsOwnedConfig());
    (await this.migrateRunTitles());
    (await this.migrateMonthlyComputeGifts());
    (await this.paymentTransaction(async () => {
      if ((await this.kvGet('migration:unique-card-names'))) return;
      const rows = (await this.db.prepare(`SELECT c.id, c.label, c.scope, c.scopeId, p.organizationId
        FROM cards c LEFT JOIN projects p ON c.scope='project' AND c.scopeId=p.id ORDER BY c.createdAt, c.id`).all()) as any[];
      const seen = new Map<string, Set<string>>();
      for (const card of rows) {
        const org = card.scope === 'organization' ? card.scopeId : card.organizationId ?? 'org_personal';
        const names = seen.get(org) ?? new Set<string>();
        seen.set(org, names);
        const base = String(card.label).trim() || 'Card';
        let name = base, suffix = 2;
        while (names.has(name.toLowerCase())) name = `${base} (${suffix++})`;
        names.add(name.toLowerCase());
        if (name !== card.label) (await this.db.prepare('UPDATE cards SET label=? WHERE id=?').run(name, card.id));
      }
      (await this.kvSet('migration:unique-card-names', '1'));
    }));
  }

  /** Upgrade old snapshots in bounded pages before accepting traffic. The old
   * fields remain readable during imports; every new write uses the split form. */
  /** Once, when titles became manual or automatic: an unstarted task (a
   *  draft, a task armed on a trigger, a series) whose title is the one its
   *  params give it — by today's rule, the rule before 2026-11, or a fork's
   *  former "Fork of #3 do" — keeps following its prompt. Every other title is
   *  kept as it is, as someone's. */
  private async markAutomaticTitles(): Promise<void> {
    const rows = (await this.db.prepare(`SELECT id, title, params FROM tasks
      WHERE params LIKE '%"draft"%' OR params LIKE '%"triggerState"%' OR params LIKE '%"repeatable"%'`).all()) as Array<{ id: string; title: string; params: string }>;
    for (const row of rows) {
      let params: Record<string, unknown>;
      try { params = JSON.parse(row.params); } catch { continue; }
      if (!taskUnstarted(params)) continue;
      const sourceId = forkSourceId(params);
      const source = sourceId ? (await this.db.prepare('SELECT num, title FROM tasks WHERE id = ?').get(sourceId)) as { num?: number | null; title: string } | undefined : undefined;
      if (isDerivedTaskTitle(row.title, params, source)) (await this.db.prepare('UPDATE tasks SET titleManual = 0 WHERE id = ?').run(row.id));
    }
  }

  /** Once, when a title with `{{…}}` became the `title` of the event
   *  triggers that fill it (taskNaming, task #1397): a series or armed task
   *  saved with one moves it there and is named by its store item, else
   *  automatically; a run made by hand from a store item's series, which had
   *  no event to fill it, is named as the store item. */
  private async migrateRunTitles(): Promise<void> {
    return this.db.transaction(async () => {
      (await this.db.lock('store-migration'));
      if ((await this.kvGet('migration:run-titles'))) return;
      const rows = (await this.db.prepare(`SELECT id, title, params FROM tasks WHERE title LIKE '%{{%'`).all()) as Array<{ id: string; title: string; params: string }>;
      for (const row of rows) {
        let params: Record<string, unknown>;
        try { params = JSON.parse(row.params); } catch { continue; }
        if (!params || typeof params !== 'object' || !hasTemplate(row.title)) continue;
        if (taskUnstarted(params)) {
          const naming = taskNaming(row.title, params);
          if (!naming.triggers) continue;
          (await this.db.prepare('UPDATE tasks SET params = ? WHERE id = ? AND params = ?').run(jsonText({ ...params, triggers: naming.triggers }), row.id, row.params));
          (await this.db.prepare('UPDATE tasks SET title = ?, titleManual = ? WHERE id = ? AND title = ?').run(naming.title, naming.manual ? 1 : 0, row.id, row.title));
          continue;
        }
        const storeName = STORE_TASKS.find((entry) => entry.id === params.template)?.name;
        if (storeName) (await this.db.prepare('UPDATE tasks SET title = ? WHERE id = ? AND title = ?').run(storeName, row.id, row.title));
      }
      (await this.kvSet('migration:run-titles', '1'));
    });
  }

  private async migrateConversations(): Promise<void> {
    return this.db.transaction(async () => {
    (await this.db.lock('store-migration'));

    let cursor = '';
    for (;;) {
      const rows = (await this.db.prepare(`SELECT id, lastView FROM tasks
        WHERE id > ? AND lastView IS NOT NULL AND conversation IS NULL ORDER BY id LIMIT 100`)
        .all(cursor)) as Array<{ id: string; lastView: string }>;
      if (!rows.length) break;
      for (const row of rows) {
        cursor = row.id;
        const { messages, transcripts, ...status } = JSON.parse(row.lastView);
        // Conditional on the value read: a live writer's newer view wins.
        (await this.db.prepare('UPDATE tasks SET lastView=?, conversation=? WHERE id=? AND conversation IS NULL AND lastView=?')
          .run(jsonText(status), JSON.stringify({ messages: messages ?? [], transcripts }), row.id, row.lastView));
      }
    }
  
    });
  }

  /** The task list used to hide archived tasks unless a query mentioned them;
   * now a query means what it says (the Active view is `-is:archived`). Views
   * saved under the old rule get the clause they relied on, once. */
  private async migrateSavedViews(force = false): Promise<void> {
    return this.db.transaction(async () => {
    (await this.db.lock('store-migration'));
    const marker = 'migration:saved-views-explicit-archived';
    if (!force && await this.kvGet(marker)) return;
    const rows = (await this.db.prepare('SELECT id, query FROM saved_views').all()) as Array<{ id: string; query: string }>;
    for (const row of rows) {
      let query: TaskQuery;
      try { query = JSON.parse(row.query) as TaskQuery; } catch { continue; }
      if (!query || typeof query !== 'object') continue;
      const filters = Array.isArray(query.filters) ? query.filters : [];
      if (filters.some((c) => (c?.field === 'is' || c?.field === 'has')
        && Array.isArray(c.values) && c.values.some((v) => String(v).includes('archived')))) continue;
      const next = { ...query, filters: [...filters, { field: 'is', op: 'is', values: ['archived'], negate: true }] };
      (await this.db.prepare('UPDATE saved_views SET query=? WHERE id=? AND query=?').run(JSON.stringify(next), row.id, row.query));
    }
    (await this.kvSet(marker, '1'));
    });
  }

  /** Settings-owned project config (SETTINGS_OWNED_PROJECT_CONFIG: several
   * branches, remote policy, landing authority) leaves the stored config, once
   * (owner's decision, task #1323, wiki features/project-settings-home):
   * - The project's own row value wins where it has one: Task defaults showed
   *   it and every top-level task ran with it.
   * - A project with no settings row at all showed and used its config's
   *   `remote` as its own Task default: that value moves into a new row (with
   *   the base, target and copy globs the config gave it), unless it only
   *   repeats what the project inherits, which is dropped.
   * - Anything else is a copy Task defaults never showed (sub-tasks and some
   *   landing steps read it): dropped, so the project inherits.
   * Each project it changes is audited (`project.settings-moved`, old and new
   * value per field) and, when it moved any, one summary line is printed.
   * Re-running finds nothing to move. */
  private async migrateSettingsOwnedConfig(force = false): Promise<void> {
    const summary = await this.db.transaction(async () => {
    (await this.db.lock('store-migration'));
    const marker = 'migration:settings-owned-project-config:v2';
    if (!force && await this.kvGet(marker)) return undefined;
    const rows = (await this.db.prepare('SELECT id, organizationId, config FROM projects').all()) as Array<{ id: string; organizationId: string | null; config: string }>;
    const update = this.db.prepare('UPDATE projects SET config=? WHERE id=? AND config=?');
    const audit = this.db.prepare('INSERT INTO audit_log (ts, principalId, action, scopeKey, detail) VALUES (?, ?, ?, ?, ?)');
    const counts: Record<string, Record<string, number>> = {};
    let projects = 0;
    let changedForTasks = 0;
    for (const row of rows) {
      let config: Record<string, unknown>;
      try { config = JSON.parse(row.config) as Record<string, unknown>; } catch { continue; }
      if (!config || typeof config !== 'object' || Array.isArray(config)) continue;
      const { rest, owned } = splitSettingsOwnedConfig(config);
      if (Object.keys(rest).length === Object.keys(config).length) continue;
      const organizationId = row.organizationId ?? 'org_personal';
      const common = (await this.getSettings(row.id, COMMON_SETTINGS_WORKFLOW));
      const rowless = !common && !(await this.getSettings(row.id, 'software-dev'));
      const inherited = (await this.inheritedTaskDefaults(organizationId));
      const context = { hosted: process.env.KARMAX_DEPLOYMENT === 'hosted', landsByPush: landsByPushOnTavya(rest.repos as string[] | undefined) };
      const moved: Record<string, unknown> = {};
      const changes: Array<Record<string, unknown>> = [];
      for (const key of SETTINGS_OWNED_PROJECT_CONFIG) {
        if (owned[key] === undefined) continue;
        let value: unknown;
        try { value = settingsOwnedConfigValue(key, owned[key], false); } catch { value = undefined; }
        const own = common?.[key];
        const before = effectiveSettingsOwnedValue(key, value, context);
        const inheritedValue = effectiveSettingsOwnedValue(key, inherited[key], context);
        const outcome = own !== undefined ? 'row-wins'
          : key === 'remote' && rowless && value !== undefined && before !== inheritedValue ? 'moved-to-row' : 'dropped';
        if (outcome === 'moved-to-row') moved[key] = before;
        const after = outcome === 'row-wins' ? effectiveSettingsOwnedValue(key, own, context) : outcome === 'moved-to-row' ? before : inheritedValue;
        if (before !== after) changedForTasks++;
        changes.push({ key, config: owned[key], ...(own !== undefined ? { row: own } : {}), outcome, before, after });
        ((counts[key] ??= {})[outcome] = (counts[key][outcome] ?? 0) + 1);
      }
      if (Object.keys(moved).length) (await this.setSettings(row.id, COMMON_SETTINGS_WORKFLOW, { ...legacyTaskDefaults(rest), ...moved }));
      (await update.run(JSON.stringify(rest), row.id, row.config));
      (await audit.run(Date.now(), 'system:migration', 'project.settings-moved', `project:${row.id}`, JSON.stringify({
        migration: marker, projectId: row.id, organizationId, changes,
        ...(config.openGithubPr !== undefined ? { openGithubPr: config.openGithubPr } : {}) })));
      projects++;
    }
    (await this.kvSet(marker, '1'));
    return { projects, changedForTasks, counts };
    });
    // Said once, when it moved something; a database with nothing to move is quiet.
    if (!summary?.projects) return;
    const detail = Object.entries(summary.counts).map(([key, outcomes]) => `${key} ${Object.entries(outcomes).map(([outcome, n]) => `${n} ${outcome}`).join(', ')}`).join('; ');
    console.log(`[karmax] Task defaults are the one home of several branches, remote policy and landing authority: ${summary.projects} project config${summary.projects === 1 ? '' : 's'} moved${detail ? ` (${detail})` : ''}; ${summary.changedForTasks} value${summary.changedForTasks === 1 ? '' : 's'} sub-tasks get changed (audit: project.settings-moved).`);
  }

  /** Two settings-row repairs, once:
   * - The personal tenant read the installation's old `global` rows only while
   *   it had none of its own for that workflow, so its first save of one card
   *   silently dropped the rest (and payments, vault and authorization were
   *   enforced from different rows than the console showed). Copy each such
   *   row it lacks, so every reader sees the same values.
   * - Fields that moved into Task defaults left their old values in workflow
   *   rows, where they shadowed every later save (SHARED_SETTING_NAMES). Move
   *   them into each scope's shared row. Per field, software-dev's value wins —
   *   it is what the Task defaults form showed — then the shared row's, then
   *   the first other workflow's. */
  private async migrateSharedSettings(force = false): Promise<void> {
    return this.db.transaction(async () => {
    (await this.db.lock('store-migration'));
    const marker = 'migration:shared-settings-in-common';
    if (!force && await this.kvGet(marker)) return;
    const installationOnly = ['agent-queue', 'appearance', 'timing'];
    (await this.db.prepare(`INSERT INTO settings (scopeKey, workflow, json) SELECT 'organization:org_personal', workflow, json
      FROM settings WHERE scopeKey='global' AND workflow NOT IN (${installationOnly.map(() => '?').join(', ')})
      ON CONFLICT(scopeKey, workflow) DO NOTHING`).run(...installationOnly));
    const rows = (await this.db.prepare('SELECT scopeKey, workflow, json FROM settings ORDER BY scopeKey, workflow').all()) as Array<{ scopeKey: string; workflow: string; json: string }>;
    const scopes = new Map<string, Array<{ workflow: string; json: string; values: Record<string, unknown> }>>();
    for (const row of rows) {
      let values: Record<string, unknown>;
      try { values = JSON.parse(row.json) as Record<string, unknown>; } catch { continue; }
      if (!values || typeof values !== 'object' || Array.isArray(values)) continue;
      const list = scopes.get(row.scopeKey) ?? [];
      list.push({ workflow: row.workflow, json: row.json, values });
      scopes.set(row.scopeKey, list);
    }
    const update = this.db.prepare('UPDATE settings SET json=? WHERE scopeKey=? AND workflow=? AND json=?');
    for (const [scopeKey, list] of scopes) {
      const stale = list.filter((row) => isWorkflowSettings(row.workflow) && Object.keys(row.values).some((key) => SHARED_SETTING_NAMES.has(key)))
        .sort((a, b) => Number(b.workflow === 'software-dev') - Number(a.workflow === 'software-dev'));
      if (!stale.length) continue;
      const common = list.find((row) => row.workflow === COMMON_SETTINGS_WORKFLOW);
      const next: Record<string, unknown> = { ...(common?.values ?? {}) };
      for (const key of SHARED_SETTING_NAMES) {
        const primary = stale[0]!.workflow === 'software-dev' && stale[0]!.values[key] !== undefined ? stale[0]!.values[key] : undefined;
        if (primary !== undefined) next[key] = primary;
        else if (next[key] === undefined) {
          const other = stale.find((row) => row.values[key] !== undefined);
          if (other) next[key] = other.values[key];
        }
      }
      if (common) (await update.run(JSON.stringify(next), scopeKey, COMMON_SETTINGS_WORKFLOW, common.json));
      else (await this.db.prepare('INSERT INTO settings (scopeKey, workflow, json) VALUES (?, ?, ?) ON CONFLICT(scopeKey, workflow) DO NOTHING')
        .run(scopeKey, COMMON_SETTINGS_WORKFLOW, JSON.stringify(next)));
      for (const row of stale)
        (await update.run(JSON.stringify(splitSharedSettings(row.workflow, row.values).own), scopeKey, row.workflow, row.json));
    }
    (await this.kvSet(marker, '1'));
    });
  }

  /** The summaries of agents' steps and the triggers that keep them. Boot
   * counts nothing: a task from before them is only named pending, and is
   * counted when it is read or by `countPendingSteps`, whichever is first. */
  /** Gifted compute packs became one-time (owner, 2026-12-11; wiki
   * features/managed-compute § Gifted packs). Each monthly gift still in
   * force keeps this month's credit until the month ends, and at that reset
   * (the next UTC month's start) its amount is granted once as gifted $10
   * packs, expiring 12 months later; the monthly renewal stops there. The
   * amount is the gift's own unless MONTHLY_COMPUTE_GIFT_CONVERSIONS names
   * another (0: none). One audit row per organization
   * (`subscription.gift-compute-converted`) and one line with the counts.
   * Converted gifts have `endsAt`, so a second boot finds nothing to do. */
  async migrateMonthlyComputeGifts(now = Date.now(), conversions: Readonly<Record<string, number>> = MONTHLY_COMPUTE_GIFT_CONVERSIONS): Promise<{ organizations: number; packs: number } | undefined> {
    const summary = await this.db.transaction(async () => {
      (await this.db.lock('store-migration'));
      const rows = (await this.db.prepare('SELECT organizationId, packs, grantedBy, grantedAt FROM compute_pack_gifts WHERE endsAt IS NULL ORDER BY organizationId')
        .all()) as Array<{ organizationId: string; packs: number | string; grantedBy: string; grantedAt: number | string }>;
      if (!rows.length) return undefined;
      const date = new Date(now);
      const reset = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
      let packs = 0;
      for (const row of rows) {
        const monthly = Number(row.packs);
        const granted = Math.min(MAX_GIFTED_COMPUTE_PACKS, Math.max(0, Math.floor(conversions[row.organizationId] ?? monthly)));
        const gift = granted > 0 ? await this.grantComputeGift({ organizationId: row.organizationId, packs: granted, grantedBy: row.grantedBy,
          note: `Your monthly gift of ${monthly} $10 packs, once`, requestKey: 'monthly-gift-conversion', at: now, startsAt: reset }) : undefined;
        (await this.db.prepare('UPDATE compute_pack_gifts SET endsAt=? WHERE organizationId=? AND endsAt IS NULL').run(reset, row.organizationId));
        (await this.db.prepare('INSERT INTO audit_log (ts, principalId, action, scopeKey, detail) VALUES (?, ?, ?, ?, ?)').run(now, 'system:migration',
          'subscription.gift-compute-converted', `organization:${row.organizationId}`, JSON.stringify({
            monthlyPacks: monthly, monthlyGrantedBy: row.grantedBy, monthlyGrantedAt: Number(row.grantedAt), monthlyEndsAt: reset,
            grantedPacks: granted, ...(gift ? { giftId: gift.id, startsAt: reset, expiresAt: gift.expiresAt } : {}) })));
        this.notifyOrganizationEntitlementsChanged(row.organizationId);
        packs += granted;
      }
      return { organizations: rows.length, packs, reset };
    });
    if (!summary) return undefined;
    console.log(`[karmax] Gifted compute packs are one-time now: ${summary.organizations} monthly gift${summary.organizations === 1 ? '' : 's'} end on ${new Date(summary.reset).toISOString().slice(0, 10)}, replaced then by ${summary.packs} one-time $10 pack${summary.packs === 1 ? '' : 's'} (audit: subscription.gift-compute-converted).`);
    return { organizations: summary.organizations, packs: summary.packs };
  }

  private async migrateAgentSteps(): Promise<void> {
    await this.db.exec(AGENT_STEP_TABLES);
    // What each world used at most: Auto sizes new tasks from it (store/world-usage.ts).
    await this.db.exec(WORLD_USAGE_TABLES);
    // Each project's ready images and the plan of the next (store/ready-images.ts).
    await this.db.exec(READY_IMAGE_TABLES);
    if (this.db.dialect === 'postgres') {
      const { functions, triggers } = postgresStepTriggers();
      for (const sql of functions) await this.db.exec(sql);
      for (const [name, sql] of Object.entries(triggers))
        if (!(await this.db.prepare("SELECT 1 FROM pg_trigger WHERE tgrelid = 'events'::regclass AND tgname = ?").get(name))) await this.db.exec(sql);
    } else for (const sql of sqliteStepTriggers()) await this.db.prepare(sql).run();
    // After the triggers: what committed before them is listed, what comes after is recorded.
    if (await this.kvGet('migration:agent-steps')) return;
    await this.db.prepare('INSERT INTO agent_steps_pending (taskId) SELECT id FROM tasks WHERE 1 = 1 ON CONFLICT (taskId) DO NOTHING').run();
    await this.kvSet('migration:agent-steps', '1');
  }

  /**
   * tasks.params and "lastView" are read as jsonb by every task list and scan
   * on PostgreSQL. They are checked when written instead of tolerated when
   * read: a value jsonb refuses (a NUL or lone surrogate escape) fails its own
   * write, never every later scan. Writers write them through jsonText, which
   * never produces one. A trigger on those columns, not a CHECK: a CHECK runs on
   * every update of the row, so an update of `ord` re-parsed an 800 KB
   * "lastView" (0.005 → 3.8 ms a row; 0.29 ms at 68 KB), while this runs only
   * when the column is written (+4% on a 68 KB "lastView", +9% on 800 KB).
   * Created when missing (creating one waits for the table's writers); the
   * function is replaced in place. Old rows are checked once and written again
   * as jsonText would.
   */
  private async migrateJsonChecks(): Promise<void> {
    // Marked on SQLite too, which checks nothing: both backends seed the same
    // rows, as the SQLite → PostgreSQL import's row counts require.
    if (this.db.dialect !== 'postgres') {
      if (!(await this.kvGet('migration:tasks-json-checked'))) await this.kvSet('migration:tasks-json-checked', '1');
      return;
    }
    await this.db.exec(`CREATE OR REPLACE FUNCTION karmax_json_checked() RETURNS trigger LANGUAGE plpgsql AS '
      BEGIN
        IF TG_ARGV[0] = ''params'' THEN PERFORM NEW.params::jsonb; ELSE PERFORM NEW."lastView"::jsonb; END IF;
        RETURN NEW;
      END'`);
    for (const column of CHECKED_JSON_COLUMNS.tasks!) {
      const name = `tasks_${column.toLowerCase()}_json`;
      if (!(await this.db.prepare("SELECT 1 FROM pg_trigger WHERE tgrelid = 'tasks'::regclass AND tgname = ?").get(name)))
        await this.db.exec(`CREATE TRIGGER ${name} BEFORE INSERT OR UPDATE OF "${column}" ON tasks
          FOR EACH ROW EXECUTE FUNCTION karmax_json_checked('${column}')`);
    }
    if (await this.kvGet('migration:tasks-json-checked')) return;
    let rewritten = 0;
    const rows = (await this.db.prepare(`SELECT id, params, lastView FROM tasks
      WHERE strpos(params, '\\u') > 0 OR strpos(lastView, '\\u') > 0`).all()) as Array<{ id: string; params: string; lastView: string | null }>;
    for (const row of rows) for (const column of ['params', 'lastView'] as const) {
      const value = row[column];
      const stored = value == null ? value : storableJsonText(value);
      if (stored === value) continue;
      await this.db.prepare(`UPDATE tasks SET ${column} = ? WHERE id = ? AND ${column} = ?`).run(stored, row.id, value);
      rewritten++;
    }
    if (rewritten) console.warn(`[store] JSON of tasks: wrote ${rewritten} value${rewritten === 1 ? '' : 's'} jsonb refused (a NUL or lone surrogate escape) as jsonText writes them`);
    await this.kvSet('migration:tasks-json-checked', '1');
  }

  /** Summaries kept before their keys were bounded hold a step (Claude's
   * thinking signatures, ~2.5 KB) under its whole id, where later events of it
   * would be keyed by its digest: their tasks are counted again. Once, after
   * the triggers: what comes after them is keyed short. SQLite keys any length. */
  private async migrateBoundedStepKeys(): Promise<void> {
    if (await this.kvGet('migration:agent-steps-bounded-keys')) return;
    if (this.db.dialect === 'postgres') await this.db.prepare(`INSERT INTO agent_steps_pending (taskId) SELECT DISTINCT taskId FROM agent_steps
      WHERE octet_length(step) > ${STEP_ID_MAX_BYTES} OR octet_length(turn) > ${STEP_ID_MAX_BYTES} ON CONFLICT (taskId) DO NOTHING`).run();
    await this.kvSet('migration:agent-steps-bounded-keys', '1');
  }

  /** One-time data migrations. Legacy imports explicitly rerun them after copying rows. */
  private async migrateData(force = false) {
    return this.db.transaction(async () => {
    // Booting processes migrate one at a time; every rewrite below is
    // conditional on the value it read, so a concurrent live write wins.
    (await this.db.lock('store-migration'));
    const marker = process.env.KARMAX_DEPLOYMENT === 'hosted'
      ? 'migration:data-2026-09-26:hosted' : 'migration:data-2026-09-26';
    if (!force && await this.kvGet(marker)) return;

    // Early organization-policy builds expanded their infrastructure defaults
    // into every project. Those records accidentally became permanent project
    // overrides when execution policy later switched to sparse inheritance. In
    // particular, the old restricted-by-default network object made existing
    // projects silently lose general internet access even though the current
    // organization default is unrestricted. Match the complete legacy tuple so
    // a deliberately customized project policy is never mistaken for a default.
    // Every JSON.parse below is guarded and every write is conditional. This runs
    // on EVERY boot, so one malformed row (a truncated write, a hand-edited value)
    // would otherwise throw out of the constructor and make the install
    // unbootable — a migration that cannot skip a row it does not understand is a
    // liveness bug, not a correctness one. The vault loop already worked this way.
    const projects = (await this.db.prepare('SELECT id, config FROM projects').all()) as Array<{ id: string; config: string }>;
    for (const row of projects) {
      let config: Record<string, any>;
      try { config = JSON.parse(row.config) as Record<string, any>; } catch { continue; }
      if (!config || typeof config !== 'object') continue;
      let configChanged = false;
      const resources = config.resources;
      const network = config.network;
      const environment = config.environment;
      const legacyResources = resources && resources.cpu === 2 && resources.memoryMb === 2048
        && (resources.gpu === undefined || resources.gpu === 0)
        && Object.keys(resources).every((key) => ['cpu', 'memoryMb', 'gpu'].includes(key));
      const legacyNetwork = network?.unrestricted === false
        && Array.isArray(network.allowDomains) && network.allowDomains.length === 0
        && Array.isArray(network.allowCidrs) && network.allowCidrs.length === 0
        && Object.keys(network).every((key) => ['unrestricted', 'allowDomains', 'allowCidrs'].includes(key));
      const legacyEnvironment = environment && Object.keys(environment).length === 0;
      if (config.runnerPoolId === null && config.monthlyBudgetMicros === null
        && config.hibernateAfterMs === 7 * 24 * 60 * 60 * 1000
        && legacyResources && legacyNetwork && legacyEnvironment) {
        for (const key of ['runnerPoolId', 'resources', 'network', 'environment', 'monthlyBudgetMicros', 'hibernateAfterMs'])
          delete config[key];
        configChanged = true;
      }
      // A hosted world's local merge is not a durable delivery destination:
      // an explicit old `none` choice becomes `pr`. An absent one stays absent,
      // which effectiveProjectConfig reads as the hosted default (`pr`, or `push`
      // on repositories tavya hosts). Workflow inputs already recorded in
      // Temporal are unaffected; only new starts read this project/settings state.
      if (process.env.KARMAX_DEPLOYMENT === 'hosted' && config.remote === 'none') {
        config.remote = 'pr';
        configChanged = true;
      }
      // A `pr` stored on repositories tavya hosts was that default written down
      // (it was, until 2026-11-14): pull requests need GitHub, so it never
      // applied, but Task defaults showed it as the project's own choice. Absent,
      // the project opens pull requests again once its code moves to GitHub.
      if (process.env.KARMAX_DEPLOYMENT === 'hosted' && config.remote === 'pr' && landsByPushOnTavya(config.repos)) {
        delete config.remote;
        configChanged = true;
      }
      if (configChanged)
        (await this.db.prepare('UPDATE projects SET config=? WHERE id=? AND config=?').run(JSON.stringify(config), row.id, row.config));
    }

    if (process.env.KARMAX_DEPLOYMENT === 'hosted') {
      const settings: Array<{ scopeKey: string; workflow: string; json: string }> =
        (await this.db.prepare('SELECT scopeKey, workflow, json FROM settings').all()) as any;
      const update = this.db.prepare('UPDATE settings SET json=? WHERE scopeKey=? AND workflow=? AND json=?');
      for (const row of settings) {
        let values: Record<string, unknown>;
        try { values = JSON.parse(row.json) as Record<string, unknown>; } catch { continue; }
        if (!values || typeof values !== 'object' || values.remote !== 'none') continue;
        (await update.run(JSON.stringify({ ...values, remote: 'pr' }), row.scopeKey, row.workflow, row.json));
      }
    }

    // Migrate role-default capabilities while preserving user-configured turn caps.
    const rows = (await this.db.prepare("SELECT id, json FROM profiles WHERE id LIKE '%-default'").all()) as any[];
    for (const r of rows) {
      let p: any;
      try { p = JSON.parse(r.json); } catch { continue; }
      if (!p || typeof p !== 'object') continue;
      let profileChanged = false;
      const legacyDoCapabilities = ['create-sub-task', 'create-review-info', 'signal-completion', 'save-skill'];
      const modernDoCapabilities = [
        ...legacyDoCapabilities, 'task:read', 'task:event:read', 'task:git:publish', 'task:git:import',
        'task:conversation:read', 'task:conversation:fork', 'task:conversation:message',
      ];
      if (p.role === 'do' && Array.isArray(p.capabilities)
        && p.capabilities.length === legacyDoCapabilities.length
        && legacyDoCapabilities.every((capability) => p.capabilities.includes(capability))) {
        p.capabilities = modernDoCapabilities;
        profileChanged = true;
      }
      // Direct cross-world file inspection was replaced by durable Git handoff.
      // Migrate existing profiles so the removed capability does not strand their
      // collaboration access or remain as an unrecognized settings value.
      if (Array.isArray(p.capabilities) && p.capabilities.includes('task:world:read')) {
        p.capabilities = [...new Set(p.capabilities.filter((capability: string) => capability !== 'task:world:read')
          .concat(['task:git:publish', 'task:git:import']))];
        profileChanged = true;
      }
      // Only write when something actually changed: an unconditional UPDATE
      // rewrote every role-default profile row on every boot.
      if (profileChanged) (await this.db.prepare('UPDATE profiles SET json = ? WHERE id = ? AND json = ?').run(JSON.stringify(p), r.id, r.json));
    }

    // Older `pass`-connector mirrors stored `domains` as the entry's TOP FOLDER
    // (e.g. ['.wifi'] or ['services']) and no username — the pass-path metadata
    // parser landed after those items were first imported, and a plain re-sync
    // does not touch items the user has not re-selected. A folder name can never
    // match a page origin, so origin-checked blind fill (§5B) and domain grants
    // were impossible for every pre-existing mirrored login. Re-derive the real
    // domain/username from each item's pass path (its externalId) — deterministic,
    // secret-free (no `pass show`/GPG), and idempotent: a re-run derives the same
    // values already present and writes nothing. Conservative: an item that
    // already carries a real-looking domain is left untouched.
    const vaultRows = (await this.db.prepare("SELECT k, v FROM kv WHERE k LIKE 'vault:items:%'").all()) as Array<{ k: string; v: string }>;
    for (const vrow of vaultRows) {
      let items: any[];
      try { items = JSON.parse(vrow.v); } catch { continue; }
      if (!Array.isArray(items)) continue;
      let changed = false;
      for (const item of items) {
        if (item?.provenance?.source !== 'connector:pass') continue;
        const { domain, username } = passEntryMetadata(String(item.provenance.externalId ?? item.label ?? ''));
        const hasRealDomain = Array.isArray(item.domains)
          && item.domains.some((d: unknown) => typeof d === 'string' && d.includes('.') && !d.startsWith('.'));
        if (domain && !hasRealDomain) { item.domains = [domain]; changed = true; }
        if (username && !item.username) { item.username = username; changed = true; }
      }
      if (changed) (await this.db.prepare('UPDATE kv SET v=? WHERE k=? AND v=?').run(JSON.stringify(items), vrow.k, vrow.v));
    }

    // Tag `kind` used to be optional, surfaced as a "general" choice. That option is
    // gone — every tag is now type/topic/flag — so a kind-less row left behind by an
    // older build (or by an agent naming a tag through `tag_task`) is no longer
    // representable: the editor pre-selects `topic` and silently reclassifies it on
    // save, and kind-scoped sections (`group:tag-type`/`tag-topic`) bucket it under
    // Untagged. Adopt that same reading explicitly. Idempotent: creation now always
    // sets a kind, so a re-run matches nothing.
    (await this.db.prepare("UPDATE tags SET kind = 'topic' WHERE kind IS NULL OR kind = ''").run());

    // Before provider reconciliation, E2B cost was derived from runner-lease
    // wall time. Auto-paused sandboxes stop billing while those leases can remain
    // stale for days, so every such historical row is known-bad. Reconciled rows
    // carry their source explicitly and survive this idempotent cleanup.
    (await this.db.prepare(`DELETE FROM usage_events WHERE provider='e2b' AND kind='world.active'
      AND (metadata IS NULL OR json_extract(metadata, '$.source') IS NULL
        OR json_extract(metadata, '$.source') != 'provider-lifecycle')`).run());
    (await this.kvSet(marker, '1'));
  
    });
  }

  private async migrate() {
    return this.db.transaction(async () => {
    // Processes booting together must not race on catalog checks and DDL.
    (await this.db.lock('store-migration'));
    // Before any statement that reads a JSON column (they call it on PostgreSQL).
    if (this.db.dialect === 'postgres') await this.db.exec(POSTGRES_JSON_FUNCTION);

    (await this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY, organizationId TEXT, name TEXT NOT NULL, createdAt INTEGER NOT NULL, config TEXT NOT NULL,
        ord INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS task_lists (
        id TEXT PRIMARY KEY, projectId TEXT NOT NULL, name TEXT NOT NULL,
        createdAt INTEGER NOT NULL, ord INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, projectId TEXT NOT NULL, listId TEXT NOT NULL,
        title TEXT NOT NULL, workflow TEXT NOT NULL, workflowVersion TEXT NOT NULL,
        params TEXT NOT NULL, createdAt INTEGER NOT NULL, ord INTEGER NOT NULL,
        parentTaskId TEXT, lastView TEXT, completedAt INTEGER, statusChangedAt INTEGER, createdBy TEXT, assignee TEXT,
        delegate TEXT, confirmationPolicy TEXT, createdVia TEXT, titleManual INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS organizations (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL, plan TEXT NOT NULL DEFAULT 'free', createdAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS organization_aliases (
        slug TEXT PRIMARY KEY, organizationId TEXT NOT NULL, createdAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS organization_memberships (
        organizationId TEXT NOT NULL, userId TEXT NOT NULL, role TEXT NOT NULL,
        joinedAt INTEGER NOT NULL, PRIMARY KEY (organizationId, userId)
      );
      -- A person's preferences, wherever they sign in: their default
      -- organization, and what they dismissed (JSON array of keys).
      CREATE TABLE IF NOT EXISTS user_preferences (
        userId TEXT PRIMARY KEY, defaultOrganizationId TEXT, dismissed TEXT
      );
      CREATE TABLE IF NOT EXISTS policy_acceptances (
        id TEXT PRIMARY KEY, userId TEXT NOT NULL, email TEXT,
        organizationId TEXT, context TEXT NOT NULL, versionsJson TEXT NOT NULL,
        acceptedAt INTEGER NOT NULL, checkoutRequestReference TEXT,
        checkoutSessionReference TEXT, commercialTermsJson TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_policy_acceptances_user
        ON policy_acceptances(userId, acceptedAt);
      CREATE TABLE IF NOT EXISTS organization_invitations (
        id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, email TEXT NOT NULL,
        role TEXT NOT NULL, tokenHash TEXT NOT NULL UNIQUE, invitedBy TEXT NOT NULL,
        createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, acceptedAt INTEGER,
        authorizationJson TEXT
      );
      CREATE TABLE IF NOT EXISTS teams (
        id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, projectId TEXT,
        name TEXT NOT NULL, slug TEXT NOT NULL, createdAt INTEGER NOT NULL,
        UNIQUE (organizationId, projectId, slug)
      );
      CREATE TABLE IF NOT EXISTS team_memberships (
        teamId TEXT NOT NULL, userId TEXT NOT NULL, role TEXT NOT NULL,
        joinedAt INTEGER NOT NULL, PRIMARY KEY (teamId, userId)
      );
      CREATE TABLE IF NOT EXISTS team_aliases (
        teamId TEXT NOT NULL, organizationId TEXT NOT NULL, projectId TEXT,
        slug TEXT NOT NULL, createdAt INTEGER NOT NULL,
        PRIMARY KEY (teamId, slug)
      );
      CREATE TABLE IF NOT EXISTS project_memberships (
        projectId TEXT NOT NULL, principalKey TEXT NOT NULL, principal TEXT NOT NULL,
        role TEXT NOT NULL, joinedAt INTEGER NOT NULL, PRIMARY KEY (projectId, principalKey)
      );
      CREATE TABLE IF NOT EXISTS task_subscribers (
        taskId TEXT NOT NULL, principalKey TEXT NOT NULL, principal TEXT NOT NULL,
        createdAt INTEGER NOT NULL, PRIMARY KEY (taskId, principalKey)
      );
      CREATE TABLE IF NOT EXISTS task_confirmation (
        taskId TEXT PRIMARY KEY, cycle INTEGER NOT NULL, policy TEXT NOT NULL,
        createdAt INTEGER NOT NULL, satisfiedAt INTEGER
      );
      CREATE TABLE IF NOT EXISTS confirmation_votes (
        taskId TEXT NOT NULL, cycle INTEGER NOT NULL, userId TEXT NOT NULL,
        votedAt INTEGER NOT NULL, PRIMARY KEY (taskId, cycle, userId)
      );
      CREATE TABLE IF NOT EXISTS git_connections (
        id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, provider TEXT NOT NULL,
        installationId TEXT NOT NULL, accountLogin TEXT NOT NULL, accountType TEXT,
        createdAt INTEGER NOT NULL, suspendedAt INTEGER,
        UNIQUE (organizationId, provider, installationId)
      );
      CREATE TABLE IF NOT EXISTS repositories (
        id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, provider TEXT NOT NULL,
        providerId TEXT, owner TEXT NOT NULL, name TEXT NOT NULL, sshUrl TEXT NOT NULL,
        defaultBranch TEXT NOT NULL, private INTEGER NOT NULL, gitConnectionId TEXT,
        createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
        UNIQUE (organizationId, provider, owner, name)
      );
      CREATE TABLE IF NOT EXISTS project_repositories (
        projectId TEXT NOT NULL, repositoryId TEXT NOT NULL, baseBranch TEXT,
        targetBranch TEXT, ord INTEGER NOT NULL,
        PRIMARY KEY (projectId, repositoryId)
      );
      CREATE TABLE IF NOT EXISTS project_wikis (
        projectId TEXT PRIMARY KEY, repositoryId TEXT, createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS organization_wiki_versions (
        id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, path TEXT NOT NULL,
        version INTEGER NOT NULL, operation TEXT NOT NULL, kind TEXT,
        content TEXT, principal TEXT, previousPath TEXT, createdAt INTEGER NOT NULL,
        UNIQUE (organizationId, path, version)
      );
      CREATE TABLE IF NOT EXISTS repository_deploy_keys (
        repositoryId TEXT PRIMARY KEY, cloneKeyId TEXT NOT NULL, writeKeyId TEXT NOT NULL,
        cloneHandle TEXT NOT NULL, writeHandle TEXT NOT NULL, createdAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS github_webhook_deliveries (
        deliveryId TEXT PRIMARY KEY, event TEXT NOT NULL, receivedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS github_pr_observations (
        digest TEXT PRIMARY KEY, createdAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS github_install_states (
        tokenHash TEXT PRIMARY KEY, organizationId TEXT NOT NULL, userId TEXT NOT NULL,
        createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, usedAt INTEGER,
        returnTo TEXT, githubAccountId TEXT, githubLogin TEXT, selectAccount INTEGER, purpose TEXT, installationId TEXT
      );
      CREATE TABLE IF NOT EXISTS world_instances (
        worldId TEXT NOT NULL, generation INTEGER NOT NULL, handle TEXT NOT NULL,
        state TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
        PRIMARY KEY (worldId, generation)
      );
      CREATE TABLE IF NOT EXISTS world_checkpoints (
        id TEXT PRIMARY KEY, worldId TEXT NOT NULL, generation INTEGER NOT NULL,
        projectId TEXT NOT NULL, manifest TEXT NOT NULL, createdAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS resource_attachments (
        id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, projectId TEXT NOT NULL,
        name TEXT NOT NULL, driver TEXT NOT NULL, target TEXT NOT NULL,
        access TEXT NOT NULL, isolation TEXT NOT NULL, source TEXT NOT NULL,
        credentialHandles TEXT NOT NULL, currentRevisionId TEXT, publish TEXT NOT NULL,
        storageLocationId TEXT, enabled INTEGER NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
        onDemand INTEGER NOT NULL DEFAULT 0,
        UNIQUE(projectId, name)
      );
      CREATE TABLE IF NOT EXISTS resource_revisions (
        id TEXT PRIMARY KEY, attachmentId TEXT NOT NULL, parentRevisionId TEXT,
        engine TEXT NOT NULL, sealedRef TEXT NOT NULL, rootDigest TEXT NOT NULL,
        bytes INTEGER NOT NULL, files INTEGER, metadata TEXT, createdByTaskId TEXT,
        storageLocationId TEXT, createdAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS resource_leases (
        id TEXT PRIMARY KEY, attachmentId TEXT NOT NULL, revisionId TEXT,
        taskId TEXT NOT NULL, worldId TEXT NOT NULL, worldGeneration INTEGER NOT NULL,
        access TEXT NOT NULL, state TEXT NOT NULL, sealedDriverRef TEXT,
        createdAt INTEGER NOT NULL, expiresAt INTEGER, releasedAt INTEGER,
        UNIQUE(attachmentId, taskId, worldGeneration)
      );
      CREATE TABLE IF NOT EXISTS resource_snapshot_chunks (
        organizationId TEXT NOT NULL,
        chunkId TEXT NOT NULL,
        storageLocationId TEXT,
        refs INTEGER NOT NULL,
        bytes INTEGER NOT NULL,
        PRIMARY KEY(organizationId, chunkId)
      );
      CREATE TABLE IF NOT EXISTS hosted_repositories (
        repositoryId TEXT PRIMARY KEY, organizationId TEXT NOT NULL, head TEXT NOT NULL, refs TEXT NOT NULL,
        packs TEXT NOT NULL, bytes INTEGER NOT NULL, version INTEGER NOT NULL, updatedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS resource_repository_files (
        repository TEXT NOT NULL, attachmentId TEXT NOT NULL, organizationId TEXT NOT NULL, storageLocationId TEXT,
        kind TEXT NOT NULL, name TEXT NOT NULL, bytes INTEGER NOT NULL, content TEXT,
        createdAt INTEGER NOT NULL,
        PRIMARY KEY (repository, kind, name)
      );
      CREATE TABLE IF NOT EXISTS storage_locations (
        id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, name TEXT NOT NULL,
        kind TEXT NOT NULL, config TEXT NOT NULL, credentialHandle TEXT,
        isDefault INTEGER NOT NULL, status TEXT NOT NULL, lastCheckedAt INTEGER,
        lastError TEXT, quotaBytes INTEGER, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
        UNIQUE(organizationId, name)
      );
      CREATE TABLE IF NOT EXISTS storage_upload_reservations (
        uploadId TEXT PRIMARY KEY, organizationId TEXT NOT NULL, storageLocationId TEXT NOT NULL,
        bytes INTEGER NOT NULL, expiresAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS resource_candidates (
        id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, projectId TEXT NOT NULL,
        taskId TEXT NOT NULL, worldId TEXT NOT NULL, worldGeneration INTEGER NOT NULL,
        attachmentId TEXT NOT NULL UNIQUE, sourceKind TEXT NOT NULL, sourcePath TEXT,
        vaultItemId TEXT, vaultField TEXT, state TEXT NOT NULL, createdAt INTEGER NOT NULL,
        resolvedAt INTEGER, resolvedBy TEXT, error TEXT
      );
      CREATE TABLE IF NOT EXISTS runner_pools (
        id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, name TEXT NOT NULL,
        provider TEXT NOT NULL, region TEXT, mode TEXT NOT NULL, capacity TEXT NOT NULL,
        enabled INTEGER NOT NULL, createdAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS world_provider_connections (
        id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, provider TEXT NOT NULL,
        name TEXT NOT NULL, credentialHandle TEXT NOT NULL, config TEXT NOT NULL,
        enabled INTEGER NOT NULL, status TEXT NOT NULL, lastCheckedAt INTEGER,
        lastError TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, limits TEXT,
        UNIQUE(organizationId, provider)
      );
      CREATE TABLE IF NOT EXISTS world_leases (
        id TEXT PRIMARY KEY, runnerPoolId TEXT NOT NULL, organizationId TEXT NOT NULL,
        projectId TEXT NOT NULL, taskId TEXT NOT NULL, worldId TEXT NOT NULL,
        cpu INTEGER NOT NULL, memoryMb INTEGER NOT NULL, gpu INTEGER NOT NULL,
        priority INTEGER NOT NULL, state TEXT NOT NULL, createdAt INTEGER NOT NULL,
        acquiredAt INTEGER, releasedAt INTEGER, queuedSince INTEGER
      );
      CREATE TABLE IF NOT EXISTS service_usage_counts (
        meter TEXT NOT NULL, day TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (meter, day)
      );
      -- Web analytics of the public site (wiki features/site-analytics):
      -- counts only, by UTC day; kind is view | visitor | signup | crawl.
      CREATE TABLE IF NOT EXISTS site_analytics (
        day TEXT NOT NULL, kind TEXT NOT NULL, path TEXT NOT NULL, source TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, kind, path, source)
      );
      -- Who was already counted today: a hash under the day's salt, both
      -- deleted within 48 hours, so nothing follows a person across days.
      CREATE TABLE IF NOT EXISTS site_visitors (
        day TEXT NOT NULL, mark TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (day, mark, hash)
      );
      CREATE TABLE IF NOT EXISTS site_salts (day TEXT PRIMARY KEY, salt TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS usage_events (
        id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, projectId TEXT, taskId TEXT,
        worldId TEXT, provider TEXT NOT NULL, kind TEXT NOT NULL, quantity REAL NOT NULL,
        unit TEXT NOT NULL, costMicros INTEGER NOT NULL, startedAt INTEGER NOT NULL,
        endedAt INTEGER NOT NULL, metadata TEXT, fundingSource TEXT NOT NULL DEFAULT 'customer',
        costClassification TEXT NOT NULL DEFAULT 'none'
      );
      CREATE TABLE IF NOT EXISTS usage_admissions (
        id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, projectId TEXT NOT NULL, taskId TEXT NOT NULL,
        kind TEXT NOT NULL, provider TEXT NOT NULL, model TEXT, fundingSource TEXT NOT NULL,
        state TEXT NOT NULL, reservedCostMicros INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, releasedAt INTEGER,
        restartCause TEXT, restartFailure TEXT
      );
      CREATE TABLE IF NOT EXISTS compute_holds (
        id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, taskId TEXT, worldId TEXT, provider TEXT NOT NULL,
        purpose TEXT NOT NULL, activeMicrosPerHour INTEGER NOT NULL, diskMicrosPerHour INTEGER NOT NULL,
        startedAt INTEGER NOT NULL, endsAt INTEGER NOT NULL, closedAt INTEGER, amountMicros INTEGER
      );
      CREATE TABLE IF NOT EXISTS compute_topups (
        id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, state TEXT NOT NULL, creditMicros INTEGER NOT NULL,
        amountCents INTEGER NOT NULL, subscriptionId TEXT, transactionId TEXT, error TEXT,
        requestedAt INTEGER NOT NULL, settledAt INTEGER
      );
      -- A person's one free trial (wiki features/managed-compute § Trial): kept
      -- when the organization is deleted, so deleting one does not earn another.
      CREATE TABLE IF NOT EXISTS compute_trials (
        userId TEXT PRIMARY KEY, organizationId TEXT NOT NULL, creditMicros INTEGER NOT NULL,
        startsAt INTEGER NOT NULL, endsAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS compute_credit_months (
        organizationId TEXT NOT NULL, month TEXT NOT NULL, allowanceMicros INTEGER NOT NULL, drawnMicros INTEGER,
        PRIMARY KEY (organizationId, month)
      );
      -- What each closed month drew from each prepaid credit purchase (wiki
      -- features/managed-compute § Prepaid credit): the ledger behind every
      -- balance, expiry and liability figure.
      CREATE TABLE IF NOT EXISTS compute_credit_draws (
        organizationId TEXT NOT NULL, month TEXT NOT NULL, topUpId TEXT NOT NULL, drawnMicros INTEGER NOT NULL,
        PRIMARY KEY (organizationId, month, topUpId)
      );
      CREATE TABLE IF NOT EXISTS promoted_artifacts (
        id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, projectId TEXT NOT NULL,
        taskId TEXT NOT NULL, objectKey TEXT NOT NULL, sha256 TEXT NOT NULL,
        bytes INTEGER NOT NULL, mediaType TEXT NOT NULL, name TEXT NOT NULL,
        createdAt INTEGER NOT NULL, expiresAt INTEGER
      );
      CREATE TABLE IF NOT EXISTS conversation_exports (
        objectKey TEXT PRIMARY KEY, organizationId TEXT NOT NULL, projectId TEXT NOT NULL,
        taskId TEXT NOT NULL, role TEXT NOT NULL, exportId TEXT NOT NULL,
        bytes INTEGER NOT NULL, createdAt INTEGER NOT NULL, usedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_history_archives (
        id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, home TEXT NOT NULL, provider TEXT NOT NULL,
        session TEXT NOT NULL, files TEXT NOT NULL, bases TEXT NOT NULL, bytes INTEGER NOT NULL,
        storedBytes INTEGER NOT NULL, archivedAt INTEGER NOT NULL, restoredAt INTEGER,
        UNIQUE (home, session)
      );
      CREATE TABLE IF NOT EXISTS agent_history_uses (
        session TEXT PRIMARY KEY, usedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS object_tombstones (
        objectKey TEXT PRIMARY KEY, deletedAt INTEGER NOT NULL, purgeAfter INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_object_tombstones_due ON object_tombstones(purgeAfter);
      CREATE TABLE IF NOT EXISTS pending_object_writes (
        objectKey TEXT PRIMARY KEY, startedAt INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pending_object_writes_started ON pending_object_writes(startedAt);
      CREATE TABLE IF NOT EXISTS executions (
        id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, projectId TEXT NOT NULL,
        taskId TEXT NOT NULL, worldId TEXT NOT NULL, generation INTEGER NOT NULL,
        kind TEXT NOT NULL, label TEXT NOT NULL, command TEXT, server INTEGER NOT NULL,
        openUrls TEXT NOT NULL, state TEXT NOT NULL, startedAt INTEGER NOT NULL,
        heartbeatAt INTEGER NOT NULL, endedAt INTEGER, exitCode INTEGER, runnerLeaseId TEXT
      );
      CREATE TABLE IF NOT EXISTS execution_frames (
        executionId TEXT NOT NULL, seq INTEGER NOT NULL, ts INTEGER NOT NULL,
        stream TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (executionId, seq)
      );
      CREATE TABLE IF NOT EXISTS preview_leases (
        id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, projectId TEXT NOT NULL,
        taskId TEXT NOT NULL, worldId TEXT NOT NULL, generation INTEGER NOT NULL,
        port INTEGER NOT NULL, public INTEGER NOT NULL, tokenHash TEXT, runnerLeaseId TEXT,
        provider TEXT NOT NULL, createdBy TEXT NOT NULL, createdAt INTEGER NOT NULL,
        expiresAt INTEGER NOT NULL, revokedAt INTEGER, hostname TEXT, tlsRequestedAt INTEGER
      );
      CREATE TABLE IF NOT EXISTS inbox (
        id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, userId TEXT NOT NULL,
        eventSeq INTEGER NOT NULL, taskId TEXT NOT NULL, kind TEXT NOT NULL,
        urgency INTEGER NOT NULL DEFAULT ${urgencyRank('normal')},
        unread INTEGER NOT NULL, actionable INTEGER NOT NULL, createdAt INTEGER NOT NULL,
        readAt INTEGER, subject TEXT, UNIQUE (userId, eventSeq, kind)
      );
      CREATE TABLE IF NOT EXISTS delivery_preferences (
        userId TEXT NOT NULL, organizationId TEXT NOT NULL, json TEXT NOT NULL,
        PRIMARY KEY (userId, organizationId)
      );
      CREATE TABLE IF NOT EXISTS delivery_outbox (
        id TEXT PRIMARY KEY, inboxId TEXT NOT NULL, channel TEXT NOT NULL,
        state TEXT NOT NULL, attempts INTEGER NOT NULL, nextAt INTEGER NOT NULL,
        claimedAt INTEGER, lastError TEXT, createdAt INTEGER NOT NULL, deliveredAt INTEGER,
        UNIQUE (inboxId, channel)
      );
      -- A person's devices receiving push: one row per browser subscription
      -- (kind web: endpoint = the push service URL) or phone app (kind fcm:
      -- endpoint = its FCM registration token, p256dh/auth empty), so a device
      -- that a second person subscribes moves to them.
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id TEXT PRIMARY KEY, userId TEXT NOT NULL, endpoint TEXT NOT NULL UNIQUE,
        p256dh TEXT NOT NULL, auth TEXT NOT NULL, label TEXT,
        createdAt INTEGER NOT NULL, lastPushedAt INTEGER,
        kind TEXT NOT NULL DEFAULT 'web', platform TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions(userId);
      -- The last ring (push, email, Slack) each person got about each task, and
      -- which ask it was about, so the same ask rings at most once in
      -- RING_INTERVAL_MS (another ask after RING_FLOOR_MS) unless it got louder;
      -- a held ring is sent when the hold ends (\`at\` may be ahead). Neither the
      -- outbox nor the inbox keeps it: a repeat deletes the rows that went out
      -- and a superseding ask replaces the inbox row. Pruned after a day.
      CREATE TABLE IF NOT EXISTS alert_rings (
        userId TEXT NOT NULL, taskId TEXT NOT NULL, at INTEGER NOT NULL, urgency INTEGER NOT NULL, ask TEXT,
        PRIMARY KEY (userId, taskId)
      );
      CREATE INDEX IF NOT EXISTS idx_alert_rings_at ON alert_rings(at);
      -- Each push to each device and what its push service answered (wiki
      -- features/push-and-voice § Push log): kept 7 days, so "it never rang" can
      -- be told apart from "the push service took it". Erased with the person.
      CREATE TABLE IF NOT EXISTS push_sends (
        id TEXT PRIMARY KEY, userId TEXT NOT NULL, deviceId TEXT NOT NULL, at INTEGER NOT NULL,
        inboxId TEXT, taskId TEXT, test INTEGER NOT NULL DEFAULT 0,
        service TEXT NOT NULL, status INTEGER, outcome TEXT NOT NULL, detail TEXT,
        tag TEXT, urgency TEXT, kind TEXT, openedAt INTEGER, dismissedAt INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_push_sends_user ON push_sends(userId, at);
      CREATE INDEX IF NOT EXISTS idx_push_sends_at ON push_sends(at);
      -- What each alert did on each surface (wiki features/push-and-voice §
      -- Alerts reach the person, once; #1596): an urgent ask asked ('inbox' 'asked'), drawn in a
      -- page ('in-app'), sounded ('sound'), and each system notification ('popup'
      -- from a page, 'push' from a push) shown, closed (after closeMs) or opened.
      -- No ask text, no addresses: what metrics_report counts as asked vs shown.
      -- Kept 30 days; erased with the person (userId is who saw it).
      CREATE TABLE IF NOT EXISTS alert_receipts (
        id TEXT PRIMARY KEY, userId TEXT NOT NULL, organizationId TEXT, inboxId TEXT NOT NULL, urgency TEXT,
        surface TEXT NOT NULL, outcome TEXT NOT NULL, visible INTEGER, focused INTEGER, closeMs INTEGER, at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_alert_receipts_user ON alert_receipts(userId, at);
      CREATE INDEX IF NOT EXISTS idx_alert_receipts_inbox ON alert_receipts(inboxId);
      CREATE INDEX IF NOT EXISTS idx_alert_receipts_org ON alert_receipts(organizationId, at);
      -- Accounts one person holds, linked for alerts (#1596): each one's high and
      -- critical asks also alert the other (title and task link only). One row
      -- each way; either side's unlink deletes both. Erased with either person.
      CREATE TABLE IF NOT EXISTS account_links (
        userId TEXT NOT NULL, linkedUserId TEXT NOT NULL, createdAt INTEGER NOT NULL,
        PRIMARY KEY (userId, linkedUserId)
      );
      CREATE TABLE IF NOT EXISTS organization_identity_policy (
        organizationId TEXT PRIMARY KEY, oidcProviderId TEXT, verifiedDomains TEXT NOT NULL,
        enforceSso INTEGER NOT NULL, scimTokenId TEXT, scimTokenHash TEXT, updatedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS scoped_tokens (
        tokenHash TEXT PRIMARY KEY, tokenId TEXT NOT NULL UNIQUE, json TEXT NOT NULL,
        expiresAt INTEGER NOT NULL, revokedAt INTEGER, principal TEXT, organizationId TEXT
      );
      CREATE TABLE IF NOT EXISTS scoped_token_projects (
        tokenHash TEXT NOT NULL, projectId TEXT NOT NULL, PRIMARY KEY(tokenHash, projectId)
      );
      CREATE INDEX IF NOT EXISTS idx_scoped_token_projects_project ON scoped_token_projects(projectId, tokenHash);
      CREATE TABLE IF NOT EXISTS human_delegations (
        id TEXT PRIMARY KEY,
        json TEXT NOT NULL,
        expiresAt INTEGER NOT NULL,
        revokedAt INTEGER
      );
      CREATE TABLE IF NOT EXISTS task_intents (
        id TEXT PRIMARY KEY, principalAttemptId TEXT NOT NULL,
        committedAttemptId TEXT, confirmer TEXT, createdAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS profiles (
        id TEXT PRIMARY KEY, json TEXT NOT NULL
      );
      DROP TABLE IF EXISTS avatars;
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, taskId TEXT NOT NULL,
        type TEXT NOT NULL, ts INTEGER NOT NULL, payload TEXT NOT NULL, origin TEXT
      );
      -- Change notices (src/gateway/change-notices.ts) a gateway published, for
      -- the other gateways of this installation (an app draining beside its
      -- successor, wiki planned/deploy-drain). Short-lived: kept an hour.
      CREATE TABLE IF NOT EXISTS change_notices (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, origin TEXT NOT NULL, notice TEXT NOT NULL, at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS collaboration_requests (
        id TEXT PRIMARY KEY, requesterTaskId TEXT NOT NULL, targetTaskId TEXT NOT NULL,
        targetRole TEXT NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL,
        afterSeq INTEGER NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
        settledAt INTEGER, result TEXT, notifiedAt INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_collaboration_requests_target_status
        ON collaboration_requests(targetTaskId, status);
      CREATE INDEX IF NOT EXISTS idx_collaboration_requests_requester_status
        ON collaboration_requests(requesterTaskId, status);
      CREATE TABLE IF NOT EXISTS kv (
        k TEXT PRIMARY KEY, v TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS settings (
        scopeKey TEXT NOT NULL, workflow TEXT NOT NULL, json TEXT NOT NULL,
        PRIMARY KEY (scopeKey, workflow)
      );
      CREATE TABLE IF NOT EXISTS cards (
        id TEXT PRIMARY KEY, provider TEXT NOT NULL, scope TEXT NOT NULL,
        scopeId TEXT, label TEXT NOT NULL, cap INTEGER NOT NULL,
        available INTEGER NOT NULL, merchantLock TEXT, createdAt INTEGER NOT NULL,
        externalId TEXT, currency TEXT NOT NULL DEFAULT 'usd',
        status TEXT NOT NULL DEFAULT 'active', cardholderId TEXT, last4 TEXT, sharing TEXT, note TEXT, noteBy TEXT, noteAt INTEGER
      );
      CREATE TABLE IF NOT EXISTS payment_connections (
        organizationId TEXT NOT NULL, provider TEXT NOT NULL, accountId TEXT NOT NULL,
        status TEXT NOT NULL, livemode INTEGER NOT NULL, details TEXT NOT NULL,
        createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
        PRIMARY KEY (organizationId, provider), UNIQUE (provider, accountId)
      );
      CREATE TABLE IF NOT EXISTS payment_oauth_states (
        stateHash TEXT PRIMARY KEY, organizationId TEXT NOT NULL, userId TEXT,
        redirectUri TEXT NOT NULL, createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL,
        usedAt INTEGER
      );
      CREATE TABLE IF NOT EXISTS payment_spend_requests (
        id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, projectId TEXT NOT NULL,
        taskId TEXT NOT NULL, cardId TEXT, amount INTEGER NOT NULL, currency TEXT NOT NULL,
        merchant TEXT, why TEXT, status TEXT NOT NULL, reason TEXT, shortfall INTEGER,
        providerAuthorizationId TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
        expiresAt INTEGER NOT NULL, resolvedBy TEXT, participant TEXT
      );
      -- Approval budgets (wiki features/approval-budgets): a person's pool to
      -- approve spending beyond requesters' budgets (an agent's pool is its task
      -- budget; its row holds only what the colour is measured against).
      -- granted NULL: an agent's row, or a person's before any budget.
      CREATE TABLE IF NOT EXISTS approval_budgets (
        organizationId TEXT NOT NULL, principal TEXT NOT NULL, currency TEXT NOT NULL,
        granted INTEGER, original INTEGER NOT NULL, toppedUpAt INTEGER NOT NULL, toppedUpBy TEXT,
        PRIMARY KEY (organizationId, principal)
      );
      -- Its audit trail: every top-up, give, take-back and budget set (draws and
      -- refunds are read from the spend requests themselves).
      CREATE TABLE IF NOT EXISTS approval_budget_ledger (
        id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, principal TEXT NOT NULL, kind TEXT NOT NULL,
        amount INTEGER NOT NULL, currency TEXT NOT NULL, byPrincipal TEXT, counterpart TEXT,
        note TEXT, createdAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS payment_transactions (
        id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, projectId TEXT,
        taskId TEXT, cardId TEXT, spendRequestId TEXT, provider TEXT NOT NULL,
        providerId TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
        amount INTEGER NOT NULL, currency TEXT NOT NULL, merchant TEXT,
        raw TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
        UNIQUE (provider, providerId, kind)
      );
      CREATE TABLE IF NOT EXISTS payment_events (
        provider TEXT NOT NULL, eventId TEXT NOT NULL, organizationId TEXT,
        type TEXT NOT NULL, decision TEXT, createdAt INTEGER NOT NULL,
        PRIMARY KEY (provider, eventId)
      );
      -- Project event inbox (wiki features/events-and-automations):
      -- one row per outside occurrence, written before its sender is answered.
      -- (projectId, source, eventKey) collapses redeliveries; dispatchedAt marks
      -- rows the trigger dispatcher has offered to every armed task.
      CREATE TABLE IF NOT EXISTS project_events (
        id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, projectId TEXT NOT NULL,
        source TEXT NOT NULL, type TEXT NOT NULL, eventKey TEXT NOT NULL, subject TEXT,
        occurredAt INTEGER NOT NULL, receivedAt INTEGER NOT NULL, payload TEXT NOT NULL,
        origin TEXT NOT NULL, hops INTEGER NOT NULL, dispatchedAt INTEGER, actsAs TEXT,
        count INTEGER NOT NULL DEFAULT 1, lastSeenAt INTEGER, recent TEXT, distinctValues TEXT,
        dispatchedCount INTEGER NOT NULL DEFAULT 0,
        UNIQUE (projectId, source, eventKey)
      );
      -- A key's run (EventTrigger concurrency mode continue): the one task a
      -- series keeps for a rendered key, for good. taskId NULL = turned down.
      CREATE TABLE IF NOT EXISTS keyed_runs (
        seriesId TEXT NOT NULL, runKey TEXT NOT NULL, projectId TEXT NOT NULL, organizationId TEXT NOT NULL,
        taskId TEXT, state TEXT NOT NULL, reason TEXT, seen INTEGER NOT NULL DEFAULT 1, liveAt INTEGER,
        createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
        PRIMARY KEY (seriesId, runKey)
      );
      -- Retired: follows became params.followUpTriggers (2026-11). Rows from
      -- before are drained at boot (Store.drainLegacyTaskFollows); nothing writes it.
      CREATE TABLE IF NOT EXISTS task_follows (
        id TEXT PRIMARY KEY, taskId TEXT NOT NULL, projectId TEXT NOT NULL, filter TEXT NOT NULL,
        once INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL
      );
      -- Retired: automations organizations saved before the task store held
      -- only built-in tasks (2026-10-18). Kept so organization export and
      -- deletion still cover those rows; nothing reads or writes it otherwise.
      CREATE TABLE IF NOT EXISTS automation_templates (
        id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, name TEXT NOT NULL, summary TEXT NOT NULL,
        task TEXT NOT NULL, needs TEXT, createdBy TEXT, createdAt INTEGER NOT NULL
      );
      -- What one event did for one armed task: at most one run per pair.
      -- state: pending (a run is starting) | started | deferred | skipped.
      CREATE TABLE IF NOT EXISTS project_event_claims (
        eventId TEXT NOT NULL, taskId TEXT NOT NULL, state TEXT NOT NULL, reason TEXT,
        runId TEXT, concurrencyKey TEXT, receivedAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
        gated INTEGER NOT NULL DEFAULT 0,
        gateReason TEXT,
        PRIMARY KEY (eventId, taskId)
      );
      -- Hosted SaaS subscriptions are a separate ledger from agent spending
      -- cards/payment_connections above. Only verified provider events update
      -- plan, status, and seat quantities in this table.
      CREATE TABLE IF NOT EXISTS subscription_billing_accounts (
        organizationId TEXT PRIMARY KEY, provider TEXT NOT NULL, customerId TEXT UNIQUE,
        subscriptionId TEXT UNIQUE, plan TEXT NOT NULL, status TEXT NOT NULL,
        seats INTEGER NOT NULL, storagePacks INTEGER NOT NULL DEFAULT 0, itemsJson TEXT NOT NULL, currentPeriodEnd INTEGER,
        cancelAtPeriodEnd INTEGER NOT NULL, lastEventAt INTEGER NOT NULL,
        lastEventRank INTEGER NOT NULL DEFAULT 0,
        verifiedAt INTEGER, pastDueAt INTEGER, lastError TEXT,
        createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS subscription_gifts (
        organizationId TEXT PRIMARY KEY, plan TEXT NOT NULL, seats INTEGER,
        grantedBy TEXT NOT NULL, grantedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS storage_pack_gifts (
        organizationId TEXT PRIMARY KEY, packs INTEGER NOT NULL,
        grantedBy TEXT NOT NULL, grantedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS compute_pack_gifts (
        organizationId TEXT PRIMARY KEY, packs INTEGER NOT NULL,
        grantedBy TEXT NOT NULL, grantedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS compute_price_changes (
        organizationId TEXT NOT NULL, effectiveFrom INTEGER NOT NULL, markupPercent INTEGER,
        grantedBy TEXT NOT NULL, PRIMARY KEY (organizationId, effectiveFrom)
      );
      CREATE TABLE IF NOT EXISTS subscription_billing_checkouts (
        provider TEXT NOT NULL, checkoutId TEXT NOT NULL, organizationId TEXT NOT NULL,
        createdAt INTEGER NOT NULL, subscriptionId TEXT, state TEXT NOT NULL DEFAULT 'pending', PRIMARY KEY (provider, checkoutId)
      );
      CREATE TABLE IF NOT EXISTS subscription_billing_locks (
        organizationId TEXT PRIMARY KEY, requestKey TEXT NOT NULL,
        intentJson TEXT, providerReference TEXT NOT NULL, createdAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS subscription_billing_events (
        provider TEXT NOT NULL, eventId TEXT NOT NULL, type TEXT NOT NULL,
        createdAt INTEGER NOT NULL, processedAt INTEGER,
        PRIMARY KEY (provider, eventId)
      );
      CREATE TABLE IF NOT EXISTS subscription_billing_requests (
        requestKey TEXT PRIMARY KEY, organizationId TEXT NOT NULL, operation TEXT NOT NULL,
        requestHash TEXT NOT NULL, responseJson TEXT, createdAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tags (
        id TEXT PRIMARY KEY, projectId TEXT NOT NULL, name TEXT NOT NULL,
        parentId TEXT, color TEXT, kind TEXT, description TEXT, createdAt INTEGER NOT NULL
      );
      -- A task's to-do list (wiki features/task-status): rows keyed by an id the
      -- agent or the console picks. A deleted row stays (deletedAt) until the agent's
      -- next turn begins: told of it then (notice, by noticeBy) unless it is the agent's own,
      -- and a repeat of the delete meanwhile is known for one (§ One click).
      -- \`text\` holds the item's title; \`body\` its markdown; \`position\` its place in its group.
      -- It is the task's Status card now (wiki features/task-status): \`section\` (you | answers |
      -- info | work; \`owner\` kept for older readers), the work's \`status\`, an Info
      -- sub-section (\`grp\`), a blocked/dropped \`note\` and \`waitsOn\`; \`changedAt\` (what a
      -- reader sees changed: one who marked it before sees it Updated), \`sourceAt\` (when the agent wrote
      -- it: its message), \`seenAllAt\` (seen by everyone then: items finished before seen marks),
      -- \`task\` (the task that does a work item: its end closes it, § Work that ends by itself),
      -- \`attachments\` (JSON: what the agent attached, files by their saved copy, § Attachments).
      CREATE TABLE IF NOT EXISTS task_todos (
        taskId TEXT NOT NULL, id TEXT NOT NULL, text TEXT NOT NULL, body TEXT, position REAL, owner TEXT NOT NULL,
        done INTEGER NOT NULL DEFAULT 0, doneBy TEXT, doneAt INTEGER,
        createdBy TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
        deletedAt INTEGER, notice TEXT, noticeBy TEXT,
        section TEXT, status TEXT, grp TEXT, note TEXT, waitsOn TEXT, changedAt INTEGER, sourceAt INTEGER, seenAllAt INTEGER, task TEXT, attachments TEXT,
        PRIMARY KEY (taskId, id)
      );
      -- Who has seen which item of a task's Status card (per person, wiki features/task-status § Seen):
      -- \`at\` when, \`putAway\` 1 when they dismissed it for themselves, \`follow\` 1 when they
      -- replied to it since (its changes are news to them again). Short ids only in the key.
      CREATE TABLE IF NOT EXISTS task_status_seen (
        taskId TEXT NOT NULL, userId TEXT NOT NULL, itemId TEXT NOT NULL, at INTEGER NOT NULL, putAway INTEGER NOT NULL DEFAULT 0, follow INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (taskId, userId, itemId)
      );
      -- What a task waits on from people, from the requests' own records (src/platform/task-needs.ts):
      -- one row per task with an open request or Needs-you step, rewritten when one opens or closes.
      -- Every list row and the task header read it, so they say the same thing.
      CREATE TABLE IF NOT EXISTS task_needs (
        taskId TEXT PRIMARY KEY, projectId TEXT NOT NULL, organizationId TEXT NOT NULL,
        kinds TEXT NOT NULL, open INTEGER NOT NULL, urgency INTEGER NOT NULL, updatedAt INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_task_needs_org ON task_needs(organizationId);
      CREATE INDEX IF NOT EXISTS idx_task_needs_project ON task_needs(projectId);
      -- Bookmarked messages of a task's conversation (wiki features/bookmarks),
      -- shared with whoever reads the task; \`text\` is the message as it was pinned.
      CREATE TABLE IF NOT EXISTS task_bookmarks (
        taskId TEXT NOT NULL, role TEXT NOT NULL, messageId TEXT NOT NULL,
        messageRole TEXT NOT NULL, author TEXT, authorLabel TEXT NOT NULL, messageTs INTEGER NOT NULL, text TEXT NOT NULL,
        createdBy TEXT NOT NULL, createdAt INTEGER NOT NULL,
        PRIMARY KEY (taskId, role, messageId)
      );
      CREATE TABLE IF NOT EXISTS task_tags (
        taskId TEXT NOT NULL, tagId TEXT NOT NULL, PRIMARY KEY (taskId, tagId)
      );
      -- Autonomy (wiki features/autonomy): every change of a person's (later an organization's or
      -- project's) table, \`before\` and \`after\` as JSON, for the change history and Undo (revert to
      -- \`version - 1\` if nobody changed it since). \`by\`: who (user:<id>, or the task an agent acted in);
      -- \`via\`: profile | card | api | migration | extension | undo. The table itself lives in kv (autonomy-table:…).
      CREATE TABLE IF NOT EXISTS autonomy_changes (
        scope_kind TEXT NOT NULL, scope_id TEXT NOT NULL, version INTEGER NOT NULL,
        before TEXT, after TEXT NOT NULL, by TEXT NOT NULL, via TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (scope_kind, scope_id, version)
      );
      CREATE TABLE IF NOT EXISTS saved_views (
        id TEXT PRIMARY KEY, projectId TEXT NOT NULL, name TEXT NOT NULL,
        query TEXT NOT NULL, icon TEXT, ord INTEGER NOT NULL, createdAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS task_templates (
        id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, projectId TEXT NOT NULL, name TEXT NOT NULL,
        workflow TEXT NOT NULL, content TEXT NOT NULL, createdBy TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS authorization_profiles (
        scopeKey TEXT NOT NULL,
        id TEXT NOT NULL,
        json TEXT NOT NULL,
        PRIMARY KEY(scopeKey, id)
      );
      CREATE TABLE IF NOT EXISTS principal_grants (
        principalId TEXT NOT NULL,
        scopeKey TEXT NOT NULL,
        json TEXT NOT NULL,
        PRIMARY KEY(principalId, scopeKey)
      );
      CREATE TABLE IF NOT EXISTS audit_log (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        principalId TEXT NOT NULL,
        action TEXT NOT NULL,
        scopeKey TEXT NOT NULL,
        detail TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS attachment_scopes (
        attachmentId TEXT NOT NULL,
        projectId TEXT NOT NULL,
        PRIMARY KEY(attachmentId, projectId)
      );
      -- The credential vault on PostgreSQL (autonomy/vault-database.ts): ciphertext
      -- and wrapped data keys only, never a plaintext secret or the vault key.
      CREATE TABLE IF NOT EXISTS vault_entries (
        handle TEXT PRIMARY KEY, scope TEXT NOT NULL, blob TEXT NOT NULL,
        previous TEXT NOT NULL DEFAULT '[]', unresolved INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL, updatedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS vault_keyrings (
        scope TEXT PRIMARY KEY, ring TEXT NOT NULL, version INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS vault_kek_canaries (
        kek TEXT PRIMARY KEY, record TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS vault_quarantine (
        id TEXT PRIMARY KEY, handle TEXT, scope TEXT, record TEXT NOT NULL,
        reason TEXT NOT NULL, createdAt INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_vault_entries_scope ON vault_entries(scope);
      -- Who may refresh a stored OAuth credential now (autonomy/refresh-lease.ts):
      -- refresh tokens are single-use, so one refresh at a time across processes.
      CREATE TABLE IF NOT EXISTS credential_refresh_leases (
        credential TEXT PRIMARY KEY, holder TEXT NOT NULL, expiresAt INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(projectId);
      CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parentTaskId);
      CREATE INDEX IF NOT EXISTS idx_org_members_user ON organization_memberships(userId, organizationId);
      CREATE INDEX IF NOT EXISTS idx_project_members_principal ON project_memberships(principalKey, projectId);
      CREATE INDEX IF NOT EXISTS idx_inbox_user ON inbox(userId, unread, createdAt DESC);
      CREATE INDEX IF NOT EXISTS idx_inbox_task ON inbox(taskId, kind);
      CREATE INDEX IF NOT EXISTS idx_repositories_org ON repositories(organizationId, owner, name);
      CREATE INDEX IF NOT EXISTS idx_github_install_states_expiry ON github_install_states(expiresAt, usedAt);
      CREATE INDEX IF NOT EXISTS idx_github_pr_observations_created ON github_pr_observations(createdAt);
      CREATE INDEX IF NOT EXISTS idx_scoped_tokens_expiry ON scoped_tokens(expiresAt);
      CREATE INDEX IF NOT EXISTS idx_human_delegations_expiry ON human_delegations(expiresAt);
      CREATE INDEX IF NOT EXISTS idx_world_instances_current ON world_instances(worldId, generation DESC);
      CREATE INDEX IF NOT EXISTS idx_checkpoints_world ON world_checkpoints(worldId, createdAt DESC);
      CREATE INDEX IF NOT EXISTS idx_resource_attachments_project ON resource_attachments(projectId, createdAt);
      CREATE INDEX IF NOT EXISTS idx_resource_revisions_attachment ON resource_revisions(attachmentId, createdAt DESC);
      CREATE INDEX IF NOT EXISTS idx_resource_leases_world ON resource_leases(worldId, worldGeneration);
      CREATE INDEX IF NOT EXISTS idx_resource_candidates_task ON resource_candidates(taskId, state, createdAt);
      CREATE INDEX IF NOT EXISTS idx_storage_locations_org ON storage_locations(organizationId, isDefault DESC, createdAt);
      CREATE INDEX IF NOT EXISTS idx_storage_upload_expiry ON storage_upload_reservations(expiresAt);
      CREATE INDEX IF NOT EXISTS idx_runner_pools_org ON runner_pools(organizationId, enabled);
      CREATE INDEX IF NOT EXISTS idx_world_provider_connections_org ON world_provider_connections(organizationId, enabled);
      CREATE INDEX IF NOT EXISTS idx_world_leases_pool ON world_leases(runnerPoolId, state, priority DESC, createdAt);
      CREATE INDEX IF NOT EXISTS idx_usage_org_time ON usage_events(organizationId, startedAt);
      CREATE INDEX IF NOT EXISTS idx_usage_admissions_org ON usage_admissions(organizationId, kind, state, createdAt);
      CREATE INDEX IF NOT EXISTS idx_compute_holds_org ON compute_holds(organizationId, endsAt);
      CREATE INDEX IF NOT EXISTS idx_compute_topups_org ON compute_topups(organizationId, state, requestedAt);
      CREATE INDEX IF NOT EXISTS idx_usage_managed_task ON usage_events(taskId, fundingSource, kind, endedAt);
      CREATE INDEX IF NOT EXISTS idx_artifacts_task ON promoted_artifacts(taskId, createdAt);
      CREATE INDEX IF NOT EXISTS idx_conversation_exports_used ON conversation_exports(usedAt);
      CREATE INDEX IF NOT EXISTS idx_agent_history_archives_session ON agent_history_archives(session);
      CREATE INDEX IF NOT EXISTS idx_agent_history_archives_organization ON agent_history_archives(organizationId);
      CREATE INDEX IF NOT EXISTS idx_conversation_exports_project ON conversation_exports(projectId);
      CREATE INDEX IF NOT EXISTS idx_resource_repository_files_location ON resource_repository_files(storageLocationId);
      CREATE INDEX IF NOT EXISTS idx_resource_repository_files_organization ON resource_repository_files(organizationId);
      CREATE INDEX IF NOT EXISTS idx_hosted_repositories_organization ON hosted_repositories(organizationId);
      CREATE INDEX IF NOT EXISTS idx_resource_repository_files_attachment ON resource_repository_files(attachmentId);
      CREATE INDEX IF NOT EXISTS idx_executions_task ON executions(taskId, startedAt);
      CREATE INDEX IF NOT EXISTS idx_execution_frames ON execution_frames(executionId, seq);
      CREATE INDEX IF NOT EXISTS idx_preview_expiry ON preview_leases(expiresAt, revokedAt);
      CREATE INDEX IF NOT EXISTS idx_delivery_pending ON delivery_outbox(state, nextAt);
      CREATE INDEX IF NOT EXISTS idx_project_events_dispatch ON project_events(dispatchedAt, receivedAt);
      CREATE INDEX IF NOT EXISTS idx_task_follows_project ON task_follows(projectId);
      CREATE INDEX IF NOT EXISTS idx_automation_templates_org ON automation_templates(organizationId, createdAt);
      CREATE INDEX IF NOT EXISTS idx_task_follows_task ON task_follows(taskId);
      CREATE INDEX IF NOT EXISTS idx_project_events_project ON project_events(projectId, receivedAt);
      CREATE INDEX IF NOT EXISTS idx_project_events_received ON project_events(receivedAt);
      CREATE INDEX IF NOT EXISTS idx_project_event_claims_state ON project_event_claims(state, receivedAt);
      CREATE INDEX IF NOT EXISTS idx_project_event_claims_task ON project_event_claims(taskId, state, updatedAt);
      CREATE INDEX IF NOT EXISTS idx_events_task ON events(taskId, seq);
      CREATE INDEX IF NOT EXISTS idx_events_type ON events(type, taskId);
      CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts, seq);
      CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts, seq);
      CREATE INDEX IF NOT EXISTS idx_tags_project ON tags(projectId);
      CREATE INDEX IF NOT EXISTS idx_task_tags_tag ON task_tags(tagId);
      CREATE INDEX IF NOT EXISTS idx_saved_views_project ON saved_views(projectId);
      CREATE INDEX IF NOT EXISTS idx_task_templates_scope ON task_templates(organizationId, projectId);
      CREATE INDEX IF NOT EXISTS idx_payment_requests_task_status ON payment_spend_requests(taskId, status, createdAt);
      CREATE INDEX IF NOT EXISTS idx_payment_requests_org_status ON payment_spend_requests(organizationId, status, createdAt);
      CREATE INDEX IF NOT EXISTS idx_payment_transactions_org_time ON payment_transactions(organizationId, createdAt DESC);
      CREATE INDEX IF NOT EXISTS idx_subscription_billing_requests_org
        ON subscription_billing_requests(organizationId, createdAt);
    `));
    // The file activity log, opened files and file bookmarks (wiki planned/files-drive D2; down: FILE_ACTIVITY_DOWN). Before
    // the seq defaults below: its batches' seq is one of them.
    await migrateFileActivity(this.db, this);
    if (this.db.dialect === 'postgres') {
      await this.db.exec('CREATE INDEX IF NOT EXISTS idx_kv_key_c ON kv (k COLLATE "C")');
      // A seq (events, audit_log) is handed out at insert but becomes visible
      // at commit, so a lower seq can commit after a higher one. Every seq,
      // whoever inserts the row (the column default), is registered as a
      // transaction lock in pg_locks until its transaction ends: (ns + seq >> 31,
      // seq & 0x7fffffff), taken while holding the table's shared gate (ns - 1, 0).
      // A table's watermark is the newest seq allocated before the read, capped
      // below the lowest registered one; a gate holder without a registration is
      // mid-allocation, and the read retries (NULL after 200 ms). Bodies are
      // single-quoted: the statement splitter does not know dollar quotes.
      await this.db.exec(`CREATE OR REPLACE FUNCTION karmax_seq(tbl text, ns int) RETURNS bigint LANGUAGE plpgsql VOLATILE AS '
        DECLARE s bigint;
        BEGIN
          PERFORM pg_advisory_xact_lock_shared(ns - 1, 0);
          s := nextval(pg_get_serial_sequence(tbl, ''seq''));
          PERFORM pg_advisory_xact_lock_shared(ns + (s >> 31)::int, (s & 2147483647)::int);
          RETURN s;
        END'`);
      await this.db.exec(`CREATE OR REPLACE FUNCTION karmax_seq_watermark(tbl text, ns int) RETURNS bigint LANGUAGE plpgsql VOLATILE AS '
        DECLARE latest bigint; called boolean; inflight bigint; pending bigint;
        BEGIN
          FOR attempt IN 1..200 LOOP
            EXECUTE ''SELECT last_value, is_called FROM '' || pg_get_serial_sequence(tbl, ''seq'') INTO latest, called;
            IF NOT called THEN latest := latest - 1; END IF;
            WITH held AS MATERIALIZED (
              SELECT pid, classid::bigint AS k1, objid::bigint AS k2 FROM pg_locks
              WHERE locktype = ''advisory'' AND objsubid = 2 AND granted
                AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
                AND classid::bigint BETWEEN ns - 1 AND ns + 64)
            SELECT min(((k1 - ns) << 31) + k2) FILTER (WHERE k1 >= ns),
              count(*) FILTER (WHERE k1 = ns - 1 AND NOT EXISTS (SELECT 1 FROM held r WHERE r.pid = held.pid AND r.k1 >= ns))
            INTO inflight, pending FROM held;
            IF pending = 0 THEN RETURN least(latest, coalesce(inflight - 1, latest)); END IF;
            PERFORM pg_sleep(0.001);
          END LOOP;
          RETURN NULL;
        END'`);
      // Only when the default differs: ALTER TABLE takes an ACCESS EXCLUSIVE
      // lock, which waits behind any open reader of the table — a pg_dump
      // backup holds one for minutes — until the statement timeout fails the
      // boot (2026-11-08, during a deploy's pre-update backup).
      for (const [table, ns] of Object.entries(SEQ_KEYS)) {
        const current = (await this.db.prepare(`SELECT pg_get_expr(d.adbin, d.adrelid) AS expr FROM pg_attrdef d
          JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
          WHERE d.adrelid = ?::regclass AND a.attname = 'seq'`).get(table)) as { expr?: string } | undefined;
        if (current?.expr?.replace(/::text/g, '') === `karmax_seq('${table}', ${ns})`) continue;
        await this.db.exec(`ALTER TABLE ${table} ALTER COLUMN seq SET DEFAULT karmax_seq('${table}', ${ns})`);
      }
    }
    await this.migrateAgentSteps();
    await this.migrateJsonChecks();
    // People's attention (src/store/attention.ts): derived, rebuilt from events.
    await this.db.exec(ATTENTION_TABLES);
    // Files shared with people and by link (wiki planned/files-drive D11; down: revertFileShares).
    await migrateFileShares(this.db, this);
    // What took a deletion out of Trash, and Empty trash (wiki planned/files-drive D4; down: FILE_TRASH_DOWN).
    await this.db.exec(FILE_TRASH_TABLES);
    // Search in Files: the name index and file texts (wiki planned/files-drive D10; derived, down: FILE_SEARCH_DOWN).
    await migrateFileSearch(this.db);
    // Resumable uploads in progress (wiki features/project-files § Resumable uploads; down: FILE_UPLOAD_DOWN).
    await this.db.exec(FILE_UPLOAD_TABLES);
    // Thumbnails, previews and other files derived at write time (wiki planned/files-drive D10; down: DERIVE_DOWN).
    await this.db.exec(DERIVE_TABLES);
    // Search's texts on that queue, one queue for every extractor (C5b; down: revertTextQueue, which recreates file_text_jobs).
    await migrateTextQueue(this.db);
    // Imports from Google Drive and Dropbox (wiki features/project-files § Imports; down: FILE_IMPORT_DOWN).
    await this.db.exec(FILE_IMPORT_TABLES);
    // Versions that added files, waiting to be told as file.added events (wiki planned/files-drive Automations; down: FILE_EVENT_DOWN).
    await this.db.exec(FILE_EVENT_TABLES);
    // What upload-only links let in, a day (their rate limits; wiki features/project-files § Sharing; down: LINK_UPLOAD_DOWN).
    await this.db.exec(LINK_UPLOAD_TABLES);
    // WebDAV's locks and dead properties (wiki features/project-files § WebDAV; down: DAV_DOWN).
    await migrateDav(this.db);
    // Operational metrics (src/store/metrics.ts): rollups derived from events and usage.
    await this.db.exec(METRIC_TABLES);
    // Stored bytes per resource repository (src/store/repository-usage.ts): a running total of resource_repository_files.
    await this.migrateRepositoryUsage();
    await this.migrateBoundedStepKeys();
    if (!(await this.kvGet('migration:auto-computer-size'))) {
      await this.autoSizeStoredDefaults();
      await this.kvSet('migration:auto-computer-size', '1');
    }
    // A task's searchable history (wiki features/history-search): derived, indexed on demand.
    for (const sql of taskHistoryTables(this.db.dialect)) await (this.db.dialect === 'postgres' ? this.db.exec(sql) : this.db.prepare(sql).run());
    if (!(await this.kvGet('migration:unset-max-prices'))) {
      await this.clearUnsetMaxPrices();
      await this.kvSet('migration:unset-max-prices', '1');
    }
    if (!(await this.kvGet('migration:delegations-without-expiry'))) {
      await this.extendDelegationsWithoutExpiry();
      await this.kvSet('migration:delegations-without-expiry', '1');
    }
    if (!(await this.kvGet('migration:github-pr-observations'))) {
      await this.db.prepare(`DELETE FROM kv WHERE ${this.kvRangeKey()}>=? AND ${this.kvRangeKey()}<?`)
        .run('github:pr-observation:v1:', 'github:pr-observation:v1;');
      await this.kvSet('migration:github-pr-observations', '1');
    }
    // An installation belongs to a GitHub account, which may serve multiple
    // Tavya organizations. Rebuild the old inline UNIQUE constraint atomically;
    // IDs stay intact so repository links and cached credential handles survive.
    if (!(await this.kvGet('migration:shared-github-installations'))) {
      if (this.db.dialect === 'postgres') await this.db.exec('LOCK TABLE git_connections IN ACCESS EXCLUSIVE MODE');
      await this.db.exec(`
        CREATE TABLE git_connections_shared (
          id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, provider TEXT NOT NULL,
          installationId TEXT NOT NULL, accountLogin TEXT NOT NULL, accountType TEXT,
          createdAt INTEGER NOT NULL, suspendedAt INTEGER,
          UNIQUE (organizationId, provider, installationId)
        );
        INSERT INTO git_connections_shared SELECT id, organizationId, provider, installationId,
          accountLogin, accountType, createdAt, suspendedAt FROM git_connections;
        DROP TABLE git_connections;
        ALTER TABLE git_connections_shared RENAME TO git_connections;
        CREATE INDEX idx_git_connections_installation ON git_connections(provider, installationId);
      `);
      await this.kvSet('migration:shared-github-installations', '1');
    }
    // Organization names became a shared, case-insensitive account namespace
    // after organizations had already shipped. Old builds allowed duplicates,
    // so creating the index in the schema batch made those installs fail before
    // any compatibility migration could run. Preserve the oldest label and give
    // each later collision its already-unique slug; ids and every foreign-key-like
    // reference remain unchanged. Do the repair and index creation atomically so
    // a failed migration never leaves a partially renamed install.
    if (!(await this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_organizations_name_nocase'").get())) {
      (await this.db.exec('BEGIN IMMEDIATE'));
      try {
        const organizations = (await this.db.prepare(`SELECT id, name, slug, createdAt FROM organizations
          ORDER BY createdAt, id`).all()) as LegacyOrganizationNameRow[];
        const rename = this.db.prepare('UPDATE organizations SET name=? WHERE id=?');
        const originalNames = new Map(organizations.map((organization) => [organization.id, organization.name]));
        for (const organization of disambiguateLegacyOrganizationNames(organizations))
          if (organization.name !== originalNames.get(organization.id)) (await rename.run(organization.name, organization.id));
        (await this.db.exec(`CREATE UNIQUE INDEX idx_organizations_name_nocase
          ON organizations(name COLLATE NOCASE); COMMIT`));
      } catch (error) {
        (await this.db.exec('ROLLBACK'));
        throw error;
      }
    }
    // Free-form human notes, added after the initial schema. Guarded so existing
    // installs pick it up without a re-create.
    const eventCols = await this.db.prepare('PRAGMA table_info(events)').all() as { name: string }[];
    if (!eventCols.some(column => column.name === 'origin')) await this.db.exec('ALTER TABLE events ADD COLUMN origin TEXT');
    const providerCols = await this.db.prepare('PRAGMA table_info(world_provider_connections)').all() as { name: string }[];
    if (!providerCols.some(column => column.name === 'limits')) await this.db.exec('ALTER TABLE world_provider_connections ADD COLUMN limits TEXT');
    const preferenceCols = await this.db.prepare('PRAGMA table_info(user_preferences)').all() as { name: string }[];
    if (!preferenceCols.some(column => column.name === 'dismissed')) await this.db.exec('ALTER TABLE user_preferences ADD COLUMN dismissed TEXT');
    // Phone apps' native push devices (wiki features/phone-apps) beside browsers.
    const pushCols = await this.db.prepare('PRAGMA table_info(push_subscriptions)').all() as { name: string }[];
    if (!pushCols.some(column => column.name === 'kind')) {
      await this.db.exec("ALTER TABLE push_subscriptions ADD COLUMN kind TEXT NOT NULL DEFAULT 'web'");
      await this.db.exec('ALTER TABLE push_subscriptions ADD COLUMN platform TEXT');
    }
    // Which ask a ring was about (#1494): another ask on the task is not held for the same ask's 5 minutes.
    const ringCols = await this.db.prepare('PRAGMA table_info(alert_rings)').all() as { name: string }[];
    if (!ringCols.some(column => column.name === 'ask')) await this.db.exec('ALTER TABLE alert_rings ADD COLUMN ask TEXT');
    // What each push was (#1546): its notification's tag and level, a ring or the close of one, and whether it was tapped or swiped away.
    const sendCols = await this.db.prepare('PRAGMA table_info(push_sends)').all() as { name: string }[];
    for (const [name, type] of [['tag', 'TEXT'], ['urgency', 'TEXT'], ['kind', 'TEXT'], ['openedAt', 'INTEGER'], ['dismissedAt', 'INTEGER']] as const)
      if (!sendCols.some(column => column.name === name)) await this.db.exec(`ALTER TABLE push_sends ADD COLUMN ${name} ${type}`);
    // What a checkpoint stores, kept at write time for the quota check (task #1579; down: revertCheckpointDelta).
    await this.migrateCheckpointDelta();
    // The person's time zone, as their browser says (#1546: quiet hours are theirs).
    if (!preferenceCols.some(column => column.name === 'timeZone')) await this.db.exec('ALTER TABLE user_preferences ADD COLUMN timeZone TEXT');
    // To-do items got a title and a markdown body (wiki features/task-status):
    // an item from before keeps its text as its title, a long one is split.
    const todoCols = await this.db.prepare('PRAGMA table_info(task_todos)').all() as { name: string }[];
    if (!todoCols.some(column => column.name === 'body')) {
      await this.db.exec('ALTER TABLE task_todos ADD COLUMN body TEXT');
      for (const row of (await this.db.prepare(`SELECT taskId, id, text FROM task_todos WHERE LENGTH(text) > ${TODO_TITLE_SPLIT}`).all()) as Array<{ taskId: string; id: string; text: string }>) {
        const { title, body } = splitTodoText(String(row.text));
        await this.db.prepare('UPDATE task_todos SET text=?, body=? WHERE taskId=? AND id=?').run(title, body ?? null, row.taskId, row.id);
      }
    }
    if (!todoCols.some(column => column.name === 'position')) await this.db.exec('ALTER TABLE task_todos ADD COLUMN position REAL');
    // The to-do list became the Status card (wiki features/task-status § Migration):
    // "you" items are Needs you; the agent's are its work, done ones Done (and seen
    // by everyone as of when they were done, so a long list does not come back as
    // new), open ones Working.
    if (!todoCols.some(column => column.name === 'section')) {
      for (const column of ['section TEXT', 'status TEXT', 'grp TEXT', 'note TEXT', 'waitsOn TEXT', 'changedAt INTEGER', 'sourceAt INTEGER', 'seenAllAt INTEGER'])
        await this.db.exec(`ALTER TABLE task_todos ADD COLUMN ${column}`);
    }
    // The task that does a work item: its end closes the item (wiki features/task-status § Work that ends by itself).
    if (!todoCols.some(column => column.name === 'task')) await this.db.exec('ALTER TABLE task_todos ADD COLUMN task TEXT');
    await this.db.exec('CREATE INDEX IF NOT EXISTS idx_task_todos_task ON task_todos(task) WHERE task IS NOT NULL');
    // What the agent attached to an item (wiki features/task-status § Attachments).
    if (!todoCols.some(column => column.name === 'attachments')) await this.db.exec('ALTER TABLE task_todos ADD COLUMN attachments TEXT');
    // A reader who replied to an item follows it (wiki features/task-status § Seen).
    const seenCols = await this.db.prepare('PRAGMA table_info(task_status_seen)').all() as { name: string }[];
    if (!seenCols.some(column => column.name === 'follow')) await this.db.exec('ALTER TABLE task_status_seen ADD COLUMN follow INTEGER NOT NULL DEFAULT 0');
    await this.db.exec(`UPDATE task_todos SET
        section = CASE WHEN owner = 'you' THEN 'you' ELSE 'work' END,
        status = CASE WHEN owner = 'you' THEN NULL WHEN done = 1 THEN 'done' ELSE 'working' END,
        changedAt = updatedAt,
        seenAllAt = CASE WHEN done = 1 THEN COALESCE(doneAt, updatedAt) ELSE NULL END
      WHERE section IS NULL`);
    const repositoryCols = await this.db.prepare('PRAGMA table_info(repositories)').all() as { name: string }[];
    if (!repositoryCols.some(column => column.name === 'upstream')) await this.db.exec('ALTER TABLE repositories ADD COLUMN upstream TEXT');
    // The person a chat-started run acts as (src/integrations/chat-links.ts).
    const actsAsCols = await this.db.prepare('PRAGMA table_info(project_events)').all() as { name: string }[];
    if (!actsAsCols.some(column => column.name === 'actsAs')) await this.db.exec('ALTER TABLE project_events ADD COLUMN actsAs TEXT');
    const savedViewCols = await this.db.prepare('PRAGMA table_info(saved_views)').all() as { name: string }[];
    if (!savedViewCols.some(column => column.name === 'organizationId')) await this.db.exec('ALTER TABLE saved_views ADD COLUMN organizationId TEXT');
    await this.db.exec('CREATE INDEX IF NOT EXISTS idx_saved_views_organization ON saved_views(organizationId)');
    // A lease's place in its queue when its caller asked before and kept it (src/world/machine-wait.ts placeSince).
    const leaseCols = await this.db.prepare('PRAGMA table_info(world_leases)').all() as { name: string }[];
    if (!leaseCols.some(column => column.name === 'queuedSince')) await this.db.exec('ALTER TABLE world_leases ADD COLUMN queuedSince INTEGER');
    await this.db.exec('CREATE INDEX IF NOT EXISTS idx_world_leases_state ON world_leases(state, taskId)');
    // Counted events and gated claims (wiki features/events-and-automations).
    const projectEventCols = await this.db.prepare('PRAGMA table_info(project_events)').all() as { name: string }[];
    if (!projectEventCols.some(column => column.name === 'count')) {
      await this.db.exec('ALTER TABLE project_events ADD COLUMN count INTEGER NOT NULL DEFAULT 1');
      await this.db.exec('ALTER TABLE project_events ADD COLUMN lastSeenAt INTEGER');
      await this.db.exec('ALTER TABLE project_events ADD COLUMN recent TEXT');
      await this.db.exec('ALTER TABLE project_events ADD COLUMN distinctValues TEXT');
      // How many of its occurrences the dispatcher has been offered: all of them, for events from before.
      await this.db.exec('ALTER TABLE project_events ADD COLUMN dispatchedCount INTEGER NOT NULL DEFAULT 0');
      await this.db.exec('UPDATE project_events SET dispatchedCount=1 WHERE dispatchedAt IS NOT NULL');
    }
    const eventClaimCols = await this.db.prepare('PRAGMA table_info(project_event_claims)').all() as { name: string }[];
    if (!eventClaimCols.some(column => column.name === 'gated')) await this.db.exec('ALTER TABLE project_event_claims ADD COLUMN gated INTEGER NOT NULL DEFAULT 0');
    // What its gate said about a run it let start (a skip says it in \`reason\`).
    if (!eventClaimCols.some(column => column.name === 'gateReason')) await this.db.exec('ALTER TABLE project_event_claims ADD COLUMN gateReason TEXT');
    await this.db.exec('CREATE INDEX IF NOT EXISTS idx_keyed_runs_task ON keyed_runs(taskId)');
    const candidateCols = await this.db.prepare('PRAGMA table_info(resource_candidates)').all() as { name: string }[];
    if (!candidateCols.some(column => column.name === 'error')) await this.db.exec('ALTER TABLE resource_candidates ADD COLUMN error TEXT');
    const cols = (await this.db.prepare('PRAGMA table_info(tasks)').all()) as any[];
    const scopedTokenCols = await this.db.prepare('PRAGMA table_info(scoped_tokens)').all() as Array<{ name: string }>;
    if (!scopedTokenCols.some((column) => column.name === 'principal'))
      (await this.db.exec('ALTER TABLE scoped_tokens ADD COLUMN principal TEXT'));
    if (!scopedTokenCols.some((column) => column.name === 'organizationId'))
      (await this.db.exec('ALTER TABLE scoped_tokens ADD COLUMN organizationId TEXT'));
    (await this.db.exec(`CREATE INDEX IF NOT EXISTS idx_scoped_tokens_principal ON scoped_tokens(principal, revokedAt);
      CREATE INDEX IF NOT EXISTS idx_scoped_tokens_organization ON scoped_tokens(organizationId, revokedAt)`));
    for (const row of await this.db.prepare('SELECT tokenHash, json FROM scoped_tokens WHERE principal IS NULL').all() as Array<{ tokenHash: string; json: string }>) {
      let record: Record<string, unknown>;
      try { record = JSON.parse(row.json); } catch { continue; }
      (await this.db.prepare('UPDATE scoped_tokens SET principal=?, organizationId=? WHERE tokenHash=?')
        .run(typeof record.principal === 'string' ? record.principal : '',
          typeof record.organizationId === 'string' ? record.organizationId : null, row.tokenHash));
      for (const projectId of await this.scopedTokenProjectIds(record))
        (await this.db.prepare('INSERT OR IGNORE INTO scoped_token_projects(tokenHash,projectId) VALUES (?,?)')
          .run(row.tokenHash, projectId));
    }
    if (!cols.some((c) => c.name === 'completedAt')) {
      (await this.db.exec('ALTER TABLE tasks ADD COLUMN completedAt INTEGER'));
      (await this.db.exec(`UPDATE tasks SET completedAt=(SELECT MIN(e.ts) FROM events e
        WHERE e.taskId=tasks.id AND e.type='view.updated'
          AND json_extract(e.payload, '$.status')='done')
        WHERE EXISTS (SELECT 1 FROM events e WHERE e.taskId=tasks.id
          AND e.type='view.updated' AND json_extract(e.payload, '$.status')='done');
        UPDATE tasks SET completedAt=CAST(json_extract(lastView, '$.updatedAt') AS BIGINT)
        WHERE completedAt IS NULL AND json_extract(lastView, '$.status')='done'`));
    }
    (await this.db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_completed_at ON tasks(completedAt, projectId)'));
    if (!cols.some((c) => c.name === 'statusChangedAt')) {
      (await this.db.exec('ALTER TABLE tasks ADD COLUMN statusChangedAt INTEGER'));
      // The last lifecycle event whose stage, status or wait kind differs from
      // the one before it (an agent turn or a wait's detail re-ticks it too).
      (await this.db.exec(`WITH lifecycle AS (
          SELECT taskId, seq, ts, COALESCE(json_extract(payload, '$.stage'), '') || '|' || COALESCE(json_extract(payload, '$.status'), '')
            || '|' || COALESCE(json_extract(payload, '$.waitingFor'), '') AS state FROM events WHERE type='view.updated'),
        changes AS (
          SELECT taskId, ts, state, LAG(state) OVER (PARTITION BY taskId ORDER BY seq) AS previous FROM lifecycle),
        latest AS (
          SELECT taskId, MAX(ts) AS ts FROM changes WHERE previous IS NULL OR previous<>state GROUP BY taskId)
        UPDATE tasks SET statusChangedAt=latest.ts FROM latest WHERE latest.taskId=tasks.id`));
    }
    const projectCols = (await this.db.prepare('PRAGMA table_info(projects)').all()) as any[];
    const cardCols = (await this.db.prepare('PRAGMA table_info(cards)').all()) as { name: string }[];
    if (!cardCols.some((c) => c.name === 'externalId')) (await this.db.exec('ALTER TABLE cards ADD COLUMN externalId TEXT'));
    if (!cardCols.some((c) => c.name === 'currency')) (await this.db.exec("ALTER TABLE cards ADD COLUMN currency TEXT NOT NULL DEFAULT 'usd'"));
    if (!cardCols.some((c) => c.name === 'status')) (await this.db.exec("ALTER TABLE cards ADD COLUMN status TEXT NOT NULL DEFAULT 'active'"));
    if (!cardCols.some((c) => c.name === 'cardholderId')) (await this.db.exec('ALTER TABLE cards ADD COLUMN cardholderId TEXT'));
    if (!cardCols.some((c) => c.name === 'last4')) (await this.db.exec('ALTER TABLE cards ADD COLUMN last4 TEXT'));
    // A person's own card (scope 'user'): how its owner shares it (wiki features/personal-items § Cards).
    if (!cardCols.some((c) => c.name === 'sharing')) (await this.db.exec('ALTER TABLE cards ADD COLUMN sharing TEXT'));
    // Its owner's note to agents and approvers (wiki features/payments § Card notes).
    if (!cardCols.some((c) => c.name === 'note')) (await this.db.exec('ALTER TABLE cards ADD COLUMN note TEXT'));
    // Who wrote a card's note, and when: whoever decides reads it as that person's words (wiki features/payments § Card notes).
    if (!cardCols.some((c) => c.name === 'noteBy')) (await this.db.exec('ALTER TABLE cards ADD COLUMN noteBy TEXT'));
    if (!cardCols.some((c) => c.name === 'noteAt')) (await this.db.exec('ALTER TABLE cards ADD COLUMN noteAt INTEGER'));
    // Which of the task's agents asked: an agent's own budget counts only its spend.
    const spendCols = (await this.db.prepare('PRAGMA table_info(payment_spend_requests)').all()) as { name: string }[];
    if (!spendCols.some((c) => c.name === 'participant')) (await this.db.exec('ALTER TABLE payment_spend_requests ADD COLUMN participant TEXT'));
    // Whose approval budget an approval drew on, and how much of it the requester's own budget covered.
    if (!spendCols.some((c) => c.name === 'approvalPool')) (await this.db.exec('ALTER TABLE payment_spend_requests ADD COLUMN approvalPool TEXT'));
    if (!spendCols.some((c) => c.name === 'covered')) (await this.db.exec('ALTER TABLE payment_spend_requests ADD COLUMN covered INTEGER'));
    if (!spendCols.some((c) => c.name === 'approvedAt')) (await this.db.exec('ALTER TABLE payment_spend_requests ADD COLUMN approvedAt INTEGER'));
    (await this.db.exec('CREATE INDEX IF NOT EXISTS idx_payment_requests_pool ON payment_spend_requests(approvalPool, organizationId) WHERE approvalPool IS NOT NULL'));
    (await this.db.exec('CREATE INDEX IF NOT EXISTS idx_approval_budget_ledger ON approval_budget_ledger(organizationId, principal, createdAt)'));
    (await this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_cards_provider_external ON cards(provider, externalId) WHERE externalId IS NOT NULL'));
    // One inbox row per (user, task, kind): a notification is a LIVE ask, not a
    // copy of the event log. Older builds keyed rows by EVENT, so a task sitting
    // in review minted a fresh row on every lifecycle tick — the real install
    // reached 2,492 unread rows across 216 tasks. Collapse each group onto its
    // OLDEST row (the ask's true age) before the invariant becomes an index.
    if (!(await this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_inbox_live'").get())) {
      const duplicates = `SELECT id FROM (
        SELECT id, ROW_NUMBER() OVER (PARTITION BY userId, taskId, kind ORDER BY createdAt, id) AS duplicateRank
        FROM inbox
      ) ranked WHERE duplicateRank > 1`;
      (await this.db.exec(`DELETE FROM delivery_outbox WHERE inboxId IN (${duplicates});
        DELETE FROM inbox WHERE id IN (${duplicates});
        CREATE UNIQUE INDEX idx_inbox_live ON inbox(userId, taskId, kind);`));
    }
    // Urgency arrived after the inbox did. Existing asks are all "normal": the
    // column default backfills them, and nothing needs to guess a level for an
    // ask whose requester never had one to state.
    const inboxCols = (await this.db.prepare('PRAGMA table_info(inbox)').all()) as { name: string }[];
    if (!inboxCols.some((c) => c.name === 'urgency'))
      (await this.db.exec(`ALTER TABLE inbox ADD COLUMN urgency INTEGER NOT NULL DEFAULT ${urgencyRank('normal')}`));
    if (!inboxCols.some((c) => c.name === 'subject')) (await this.db.exec('ALTER TABLE inbox ADD COLUMN subject TEXT'));
    const invitationCols = (await this.db.prepare('PRAGMA table_info(organization_invitations)').all()) as any[];
    if (!invitationCols.some((c) => c.name === 'profileId')) (await this.db.exec('ALTER TABLE organization_invitations ADD COLUMN profileId TEXT'));
    if (!invitationCols.some((c) => c.name === 'authorizationJson')) (await this.db.exec('ALTER TABLE organization_invitations ADD COLUMN authorizationJson TEXT'));
    const previewCols = (await this.db.prepare('PRAGMA table_info(preview_leases)').all()) as any[];
    if (!previewCols.some((c) => c.name === 'hostname')) (await this.db.exec('ALTER TABLE preview_leases ADD COLUMN hostname TEXT'));
    if (!previewCols.some((c) => c.name === 'tlsRequestedAt')) (await this.db.exec('ALTER TABLE preview_leases ADD COLUMN tlsRequestedAt INTEGER'));
    const usageCols = (await this.db.prepare('PRAGMA table_info(usage_events)').all()) as { name: string }[];
    if (!usageCols.some((c) => c.name === 'fundingSource'))
      (await this.db.exec("ALTER TABLE usage_events ADD COLUMN fundingSource TEXT NOT NULL DEFAULT 'customer'"));
    if (!usageCols.some((c) => c.name === 'costClassification'))
      (await this.db.exec("ALTER TABLE usage_events ADD COLUMN costClassification TEXT NOT NULL DEFAULT 'none'"));
    // Self-healing on every boot (a rollback can write unclassified rows again),
    // but served by a partial index that holds only the rows still to repair,
    // so it no longer scans the whole usage ledger at each start (PS-5).
    (await this.db.exec("CREATE INDEX IF NOT EXISTS idx_usage_unclassified ON usage_events(id) WHERE costMicros>0 AND costClassification='none'"));
    (await this.db.exec("UPDATE usage_events SET costClassification='incurred' WHERE costMicros>0 AND costClassification='none'"));
    const computeHoldCols = (await this.db.prepare('PRAGMA table_info(compute_holds)').all()) as { name: string }[];
    if (!computeHoldCols.some((c) => c.name === 'amountMicros'))
      (await this.db.exec('ALTER TABLE compute_holds ADD COLUMN amountMicros INTEGER'));
    const usageAdmissionCols = (await this.db.prepare('PRAGMA table_info(usage_admissions)').all()) as { name: string }[];
    if (!usageAdmissionCols.some((c) => c.name === 'reservedCostMicros'))
      (await this.db.exec('ALTER TABLE usage_admissions ADD COLUMN reservedCostMicros INTEGER NOT NULL DEFAULT 0'));
    // Why a turn's attempt after the first ran (src/domain/turn-admission.ts restartCause).
    if (!usageAdmissionCols.some((c) => c.name === 'restartCause'))
      (await this.db.exec('ALTER TABLE usage_admissions ADD COLUMN restartCause TEXT'));
    // For a `failure` restart, what kind (src/domain/turn-admission.ts RestartFailure); older rows have none.
    if (!usageAdmissionCols.some((c) => c.name === 'restartFailure'))
      (await this.db.exec('ALTER TABLE usage_admissions ADD COLUMN restartFailure TEXT'));
    const githubStateCols = (await this.db.prepare('PRAGMA table_info(github_install_states)').all()) as { name: string }[];
    if (!githubStateCols.some((c) => c.name === 'returnTo'))
      (await this.db.exec('ALTER TABLE github_install_states ADD COLUMN returnTo TEXT'));
    if (!githubStateCols.some((c) => c.name === 'githubAccountId'))
      (await this.db.exec('ALTER TABLE github_install_states ADD COLUMN githubAccountId TEXT'));
    if (!githubStateCols.some((c) => c.name === 'githubLogin'))
      (await this.db.exec('ALTER TABLE github_install_states ADD COLUMN githubLogin TEXT'));
    if (!githubStateCols.some((c) => c.name === 'selectAccount'))
      (await this.db.exec('ALTER TABLE github_install_states ADD COLUMN selectAccount INTEGER'));
    if (!githubStateCols.some((c) => c.name === 'purpose'))
      (await this.db.exec('ALTER TABLE github_install_states ADD COLUMN purpose TEXT'));
    if (!githubStateCols.some((c) => c.name === 'installationId'))
      (await this.db.exec('ALTER TABLE github_install_states ADD COLUMN installationId TEXT'));
    const wikiVersionCols = (await this.db.prepare('PRAGMA table_info(organization_wiki_versions)').all()) as any[];
    if (!wikiVersionCols.some((c) => c.name === 'previousPath'))
      (await this.db.exec('ALTER TABLE organization_wiki_versions ADD COLUMN previousPath TEXT'));
    (await this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_preview_hostname ON preview_leases(hostname) WHERE hostname IS NOT NULL'));
    if (!projectCols.some((c) => c.name === 'organizationId')) (await this.db.exec('ALTER TABLE projects ADD COLUMN organizationId TEXT'));
    (await this.db.exec('CREATE INDEX IF NOT EXISTS idx_projects_org ON projects(organizationId)'));
    // Hand-picked sidebar order. Existing rows all land on 0, and `ORDER BY ord,
    // createdAt` then reproduces exactly the creation order they had before —
    // so no backfill pass is needed; the first drag densifies that organization.
    if (!projectCols.some((c) => c.name === 'ord')) (await this.db.exec('ALTER TABLE projects ADD COLUMN ord INTEGER NOT NULL DEFAULT 0'));
    if (!projectCols.some((c) => c.name === 'folder')) (await this.db.exec('ALTER TABLE projects ADD COLUMN folder TEXT'));
    // An organization's co-ordinator project (ensureOrganizationCoordinatorProject): one each.
    if (!projectCols.some((c) => c.name === 'coordinator')) (await this.db.exec('ALTER TABLE projects ADD COLUMN coordinator INTEGER NOT NULL DEFAULT 0'));
    // Public read-only browsing (wiki features/public-projects): a project's own opt-in, effective only while its organization allows it.
    if (!projectCols.some((c) => c.name === 'publicReadOnly')) (await this.db.exec('ALTER TABLE projects ADD COLUMN publicReadOnly INTEGER NOT NULL DEFAULT 0'));
    // Its data folders too ("Data too"): effective only while the project is public.
    if (!projectCols.some((c) => c.name === 'publicData')) (await this.db.exec('ALTER TABLE projects ADD COLUMN publicData INTEGER NOT NULL DEFAULT 0'));
    (await this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_coordinator ON projects(organizationId) WHERE coordinator = 1'));
    if (!cols.some((c) => c.name === 'credentialSelections')) (await this.db.exec('ALTER TABLE tasks ADD COLUMN credentialSelections TEXT'));
    if (!cols.some((c) => c.name === 'conversation')) (await this.db.exec('ALTER TABLE tasks ADD COLUMN conversation TEXT'));
    if (!cols.some((c) => c.name === 'conversationRef')) (await this.db.exec('ALTER TABLE tasks ADD COLUMN conversationRef TEXT'));
    if (!cols.some((c) => c.name === 'intentId')) (await this.db.exec('ALTER TABLE tasks ADD COLUMN intentId TEXT'));
    if (!cols.some((c) => c.name === 'attemptNumber')) (await this.db.exec('ALTER TABLE tasks ADD COLUMN attemptNumber INTEGER'));
    // Legacy rows become single-attempt intents. Alternate attempts already point
    // at their root intent and must never acquire an intent row of their own:
    // doing so makes the alternate look like a second top-level task after boot.
    (await this.db.exec(`
      UPDATE tasks SET intentId = id WHERE intentId IS NULL;
      UPDATE tasks SET attemptNumber = 1 WHERE attemptNumber IS NULL;
      INSERT OR IGNORE INTO task_intents (id, principalAttemptId, createdAt)
        SELECT id, id, createdAt FROM tasks WHERE id = intentId;
      DELETE FROM task_intents
        WHERE EXISTS (
          SELECT 1 FROM tasks
          WHERE tasks.id = task_intents.id AND tasks.intentId <> task_intents.id
        );
      CREATE INDEX IF NOT EXISTS idx_tasks_intent ON tasks(intentId, attemptNumber);
    `));
    if (!cols.some((c) => c.name === 'notes')) {
      (await this.db.exec('ALTER TABLE tasks ADD COLUMN notes TEXT'));
    }
    if (!cols.some((c) => c.name === 'createdBy')) (await this.db.exec('ALTER TABLE tasks ADD COLUMN createdBy TEXT'));
    if (!cols.some((c) => c.name === 'createdVia')) (await this.db.exec('ALTER TABLE tasks ADD COLUMN createdVia TEXT'));
    // Whether a title is someone's (wiki features/task-titles): every stored one
    // is, except an unstarted task's that is what its params name it now.
    if (!cols.some((c) => c.name === 'titleManual')) {
      (await this.db.exec('ALTER TABLE tasks ADD COLUMN titleManual INTEGER NOT NULL DEFAULT 1'));
      (await this.markAutomaticTitles());
    }
    if (!cols.some((c) => c.name === 'assignee')) (await this.db.exec('ALTER TABLE tasks ADD COLUMN assignee TEXT'));
    if (!cols.some((c) => c.name === 'delegate')) (await this.db.exec('ALTER TABLE tasks ADD COLUMN delegate TEXT'));
    if (!cols.some((c) => c.name === 'confirmationPolicy')) (await this.db.exec('ALTER TABLE tasks ADD COLUMN confirmationPolicy TEXT'));
    const organizationCols = (await this.db.prepare('PRAGMA table_info(organizations)').all()) as { name: string }[];
    if (!organizationCols.some((c) => c.name === 'plan'))
      (await this.db.exec("ALTER TABLE organizations ADD COLUMN plan TEXT NOT NULL DEFAULT 'free'"));
    if (!organizationCols.some((c) => c.name === 'nameVisibility'))
      (await this.db.exec("ALTER TABLE organizations ADD COLUMN nameVisibility TEXT NOT NULL DEFAULT 'members'"));
    if (!organizationCols.some((c) => c.name === 'storagePacks'))
      (await this.db.exec('ALTER TABLE organizations ADD COLUMN storagePacks INTEGER NOT NULL DEFAULT 0'));
    if (!organizationCols.some((c) => c.name === 'computePacks'))
      (await this.db.exec('ALTER TABLE organizations ADD COLUMN computePacks INTEGER NOT NULL DEFAULT 0'));
    if (!organizationCols.some((c) => c.name === 'seatLimit'))
      (await this.db.exec('ALTER TABLE organizations ADD COLUMN seatLimit INTEGER'));
    // Public read-only browsing (wiki features/public-projects): whether its projects may be made public, and its wiki.
    if (!organizationCols.some((c) => c.name === 'publicProjects'))
      (await this.db.exec('ALTER TABLE organizations ADD COLUMN publicProjects INTEGER NOT NULL DEFAULT 0'));
    if (!organizationCols.some((c) => c.name === 'publicWiki'))
      (await this.db.exec('ALTER TABLE organizations ADD COLUMN publicWiki INTEGER NOT NULL DEFAULT 0'));
    const giftCols = (await this.db.prepare('PRAGMA table_info(subscription_gifts)').all()) as { name: string }[];
    if (!giftCols.some((c) => c.name === 'seats'))
      (await this.db.exec('ALTER TABLE subscription_gifts ADD COLUMN seats INTEGER'));
    (await this.migrateGiftSeats());
    // Monthly compute gifts end at a month's start (migrateMonthlyComputeGifts).
    const computeGiftCols = (await this.db.prepare('PRAGMA table_info(compute_pack_gifts)').all()) as { name: string }[];
    if (!computeGiftCols.some((c) => c.name === 'endsAt'))
      (await this.db.exec('ALTER TABLE compute_pack_gifts ADD COLUMN endsAt INTEGER'));
    const policyAcceptanceCols = (await this.db.prepare('PRAGMA table_info(policy_acceptances)').all()) as { name: string }[];
    if (!policyAcceptanceCols.some((c) => c.name === 'organizationId'))
      (await this.db.exec('ALTER TABLE policy_acceptances ADD COLUMN organizationId TEXT'));
    if (!policyAcceptanceCols.some((c) => c.name === 'checkoutRequestReference'))
      (await this.db.exec('ALTER TABLE policy_acceptances ADD COLUMN checkoutRequestReference TEXT'));
    if (!policyAcceptanceCols.some((c) => c.name === 'checkoutSessionReference'))
      (await this.db.exec('ALTER TABLE policy_acceptances ADD COLUMN checkoutSessionReference TEXT'));
    (await this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_policy_acceptances_checkout_request
      ON policy_acceptances(organizationId, checkoutRequestReference)
      WHERE organizationId IS NOT NULL AND checkoutRequestReference IS NOT NULL`));
    const subscriptionBillingCols = (await this.db.prepare('PRAGMA table_info(subscription_billing_accounts)').all()) as { name: string }[];
    if (!subscriptionBillingCols.some((c) => c.name === 'pastDueAt'))
      (await this.db.exec('ALTER TABLE subscription_billing_accounts ADD COLUMN pastDueAt INTEGER'));
    if (!subscriptionBillingCols.some((c) => c.name === 'lastEventRank'))
      (await this.db.exec('ALTER TABLE subscription_billing_accounts ADD COLUMN lastEventRank INTEGER NOT NULL DEFAULT 0'));
    if (!subscriptionBillingCols.some((c) => c.name === 'storagePacks'))
      (await this.db.exec('ALTER TABLE subscription_billing_accounts ADD COLUMN storagePacks INTEGER NOT NULL DEFAULT 0'));
    if (!subscriptionBillingCols.some((c) => c.name === 'computePacks'))
      (await this.db.exec('ALTER TABLE subscription_billing_accounts ADD COLUMN computePacks INTEGER NOT NULL DEFAULT 0'));
    // Compute packs became one-time prepaid credit (wiki features/managed-compute
    // § Prepaid credit): a manual pack and an auto top-up are one kind of row;
    // credit bought from then on expires a year after it was paid for. Rows
    // from before keep no expiry (they were sold as lasting until used).
    const topUpCols = (await this.db.prepare('PRAGMA table_info(compute_topups)').all()) as { name: string }[];
    for (const [name, type] of [['kind', 'TEXT'], ['packs', 'INTEGER'], ['expiresAt', 'INTEGER'], ['requestKey', 'TEXT'],
      ['requestedBy', 'TEXT'], ['method', 'TEXT'], ['checkoutUrl', 'TEXT'], ['taxCents', 'INTEGER'], ['totalCents', 'INTEGER'],
      ['expiredMicros', 'INTEGER'], ['note', 'TEXT'], ['revokedAt', 'INTEGER'], ['revokedBy', 'TEXT']] as const)
      if (!topUpCols.some((c) => c.name === name)) (await this.db.exec(`ALTER TABLE compute_topups ADD COLUMN ${name} ${type}`));
    (await this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_compute_topups_request
      ON compute_topups(organizationId, requestKey) WHERE requestKey IS NOT NULL`));
    (await this.db.exec(`UPDATE subscription_billing_accounts SET lastEventRank=CASE status
      WHEN 'canceled' THEN 690 WHEN 'incomplete_expired' THEN 680
      WHEN 'unpaid' THEN 670 WHEN 'paused' THEN 660 WHEN 'incomplete' THEN 650
      WHEN 'past_due' THEN 640 WHEN 'active' THEN 630 WHEN 'trialing' THEN 620
      ELSE 610 END WHERE lastEventAt > 0 AND lastEventRank=0`));
    const tagCols = (await this.db.prepare('PRAGMA table_info(tags)').all()) as { name: string }[];
    if (!tagCols.some((c) => c.name === 'description')) (await this.db.exec('ALTER TABLE tags ADD COLUMN description TEXT'));
    const attachmentCols = (await this.db.prepare('PRAGMA table_info(resource_attachments)').all()) as { name: string }[];
    if (!attachmentCols.some((c) => c.name === 'storageLocationId'))
      (await this.db.exec('ALTER TABLE resource_attachments ADD COLUMN storageLocationId TEXT'));
    if (!attachmentCols.some((c) => c.name === 'onDemand'))
      (await this.db.exec('ALTER TABLE resource_attachments ADD COLUMN onDemand INTEGER NOT NULL DEFAULT 0'));
    const revisionCols = (await this.db.prepare('PRAGMA table_info(resource_revisions)').all()) as { name: string }[];
    if (!revisionCols.some((c) => c.name === 'storageLocationId'))
      (await this.db.exec('ALTER TABLE resource_revisions ADD COLUMN storageLocationId TEXT'));
    const chunkCols = (await this.db.prepare('PRAGMA table_info(resource_snapshot_chunks)').all()) as { name: string }[];
    if (!chunkCols.some((c) => c.name === 'storageLocationId'))
      (await this.db.exec('ALTER TABLE resource_snapshot_chunks ADD COLUMN storageLocationId TEXT'));

    // Existing installs become one personal organization. The fixed id makes the
    // migration idempotent and gives bootstrapping code a stable tenant to claim.
    const now = Date.now();
    (await this.db.prepare(`INSERT OR IGNORE INTO organizations (id, name, slug, kind, createdAt)
      VALUES ('org_personal', 'Personal', 'personal', 'personal', ?)`).run(now));
    // Early collaboration builds exposed decorative Billing and team Lead
    // labels that carried no distinct policy. Collapse them to the one behavior
    // they actually had before the simplified UI reads the rows.
    (await this.db.exec("UPDATE organization_memberships SET role='member' WHERE role='billing'"));
    (await this.db.exec("UPDATE organization_invitations SET role='member' WHERE role='billing'"));
    (await this.db.exec("UPDATE team_memberships SET role='member' WHERE role='lead'"));
    (await this.db.exec("UPDATE projects SET organizationId = 'org_personal' WHERE organizationId IS NULL"));
    // A software-dev@1.3 execution can switch its user-facing mode to Goal (and
    // back) without replacing the Temporal workflow. Keep the actual execution
    // definition separately so replay/version-retirement accounting stays true.
    if (!cols.some((c) => c.name === 'executionWorkflow')) {
      (await this.db.exec('ALTER TABLE tasks ADD COLUMN executionWorkflow TEXT'));
      (await this.db.exec('UPDATE tasks SET executionWorkflow = workflow WHERE executionWorkflow IS NULL'));
    }
    // Simple human-facing sequential id, numbered PER PROJECT (SPEC §10.6): each
    // project's queued tasks run #1, #2, … A separate integer alongside the opaque `id`
    // (which stays the Temporal workflowId and must never change). The per-project
    // unique index doubles as the migration marker: if it isn't present yet, we
    // (re)assign numbers per project in creation order — this both backfills fresh
    // installs and re-numbers any install that briefly had the earlier global scheme.
    if (!cols.some((c) => c.name === 'num')) (await this.db.exec('ALTER TABLE tasks ADD COLUMN num INTEGER'));
    const hasPerProjectIdx = (await this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_tasks_num_project'")
      .get());
    if (!hasPerProjectIdx) {
      (await this.db.exec('DROP INDEX IF EXISTS idx_tasks_num')); // retire the old global-unique index
      const projects = (await this.db.prepare('SELECT DISTINCT projectId FROM tasks').all()) as any[];
      const upd = this.db.prepare('UPDATE tasks SET num = ? WHERE id = ?');
      for (const { projectId } of projects) {
        // Queue time was not recorded by old schemas, so preserve creation order
        // for work that had started and leave never-queued drafts unnumbered.
        const rows = (await this.db
          .prepare(`SELECT root.id FROM tasks root
            WHERE root.projectId = ? AND root.id = root.intentId
              AND EXISTS (SELECT 1 FROM tasks attempt WHERE attempt.intentId = root.intentId
                AND COALESCE(json_extract(attempt.params, '$.draft'), 0) = 0)
            ORDER BY root.createdAt, root.rowid`)
          .all(projectId)) as any[];
        let n = 0;
        for (const r of rows) (await upd.run(++n, r.id));
      }
      (await this.db.exec('CREATE UNIQUE INDEX idx_tasks_num_project ON tasks(projectId, num)'));
    }
  
    });
  }

  /**
   * Allocate a task's per-project number atomically.
   *
   * A single UPDATE whose value is a MAX+1 subquery: SQLite evaluates it under
   * the statement's write lock, so two Store instances queuing into the same
   * database cannot read the same maximum. The read-then-insert version this
   * replaced computed MAX+1 in JS outside any transaction and could hand two
   * tasks the same number — which the `idx_tasks_num_project` unique index then
   * turns into a hard insert failure. `clearDraft` has always used this form;
   * this is the same statement, so the two allocation paths cannot diverge.
   */
  private async allocateTaskNum(projectId: string, taskId: string): Promise<number | undefined> {
    return this.db.transaction(async () => {
    // MAX(num)+1 reads a statement snapshot: concurrent allocations take turns.
    (await this.db.lock(`task-num:${projectId}`));

    (await this.db.prepare(`UPDATE tasks SET num = (
      SELECT COALESCE(MAX(num), 0) + 1 FROM tasks WHERE projectId = ?
    ) WHERE id = ? AND num IS NULL`).run(projectId, taskId));
    const row = (await this.db.prepare('SELECT num FROM tasks WHERE id = ?').get(taskId)) as any;
    return row?.num == null ? undefined : Number(row.num);
  
    });
  }

  // ─── Projects ──────────────────────────────────────────────────────────────

  /** A new project. Its `creator` becomes its owner in the same transaction
   * when they belong to its organization; one whose authority there comes from
   * a grant above it (the installation's operator) is not made a member, since
   * project members belong to the project's organization, and needs no
   * membership to reach it. */
  async createProject(name: string, requested: ProjectConfig = {}, organizationId = 'org_personal',
    options: { coordinator?: boolean; creator?: string } = {}): Promise<Project> {
    return this.db.transaction(async () => {
    // Slugs are unique per organization; transfers hold both organizations.
    (await this.lockOrganization(organizationId));

    if (!(await this.getOrganization(organizationId))) throw new Error(`no organization ${organizationId}`);
    const path = parseProjectPath(name);
    assertRoutableName('project', path.name);
    if (!options.coordinator) assertUnreservedProjectName(path.name);
    (await this.assertUniqueProjectName(organizationId, path.name));
    const { rest, owned } = splitSettingsOwnedConfig(requested as Record<string, unknown>);
    for (const [key, value] of Object.entries(owned)) settingsOwnedConfigValue(key as SettingsOwnedProjectConfig, value);
    const config = rest as ProjectConfig;
    validateProjectExecutionConfig(config);
    const ord = ((await this.db
      .prepare('SELECT COALESCE(MAX(ord), -1) AS m FROM projects WHERE organizationId = ?')
      .get(organizationId)) as any).m + 1;
    const p: Project = { id: newId('proj'), organizationId, name: path.name, createdAt: Date.now(), config, order: ord,
      ...(path.folder ? { folder: path.folder } : {}), ...(options.coordinator ? { coordinator: true as const } : {}) };
    (await this.db
      .prepare('INSERT INTO projects (id, organizationId, name, createdAt, config, ord, folder, coordinator) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(p.id, organizationId, p.name, p.createdAt, JSON.stringify(p.config), ord, p.folder ?? null, options.coordinator ? 1 : 0));
    (await this.writeSettingsOwnedConfig(p.id, owned, config));
    // every project gets a default task list
    (await this.createList(p.id, 'Tasks'));
    if (options.creator && (await this.organizationMembership(organizationId, options.creator)))
      (await this.setProjectMembership(p.id, { kind: 'user', userId: options.creator }, 'owner'));
    return p;
  
    });
  }

  async getProject(id: string): Promise<Project | undefined> {
    const r = (await this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id)) as any;
    return r ? rowToProject(r) : undefined;
  }

  async listProjects(): Promise<Project[]> {
    return ((await this.db.prepare('SELECT * FROM projects ORDER BY ord, createdAt').all()) as any[]).map(
      rowToProject,
    );
  }

  /** Projects a user's grants or memberships reach, directly or through a team
   *  or organization. Candidates only: authorization still decides each one. */
  async listProjectsReachableBy(userId: string): Promise<Project[]> {
    return (await this.readRows<any>(`SELECT p.* FROM projects p WHERE EXISTS (SELECT 1 FROM principal_grants g
        WHERE g.principalId=? AND (g.scopeKey='global' OR g.scopeKey='project:' || p.id
          OR g.scopeKey='organization:' || COALESCE(p.organizationId, 'org_personal')))
      OR EXISTS (SELECT 1 FROM project_memberships m WHERE m.projectId=p.id AND (m.principalKey=?
        OR m.principalKey IN (SELECT 'team:' || teamId FROM team_memberships WHERE userId=?)
        OR m.principalKey IN (SELECT 'organization:' || organizationId FROM organization_memberships WHERE userId=?)))
      ORDER BY p.ord, p.createdAt`, [`user:${userId}`, `user:${userId}`, userId, userId])).map(rowToProject);
  }

  /** The organization's co-ordinator project, if it has one yet. */
  async organizationCoordinatorProject(organizationId: string): Promise<Project | undefined> {
    const [row] = await this.readRows<any>('SELECT * FROM projects WHERE organizationId=? AND coordinator=1', [organizationId]);
    return row ? rowToProject(row) : undefined;
  }

  /** Give the organization its CEO project: the one it has; else the project
   * an organization-wide autonomy already runs from, or one already called by a
   * reserved name (both from before CEO projects were marked); else a new one.
   * One still called by its old name, "Co-ordinator", is renamed "CEO" (unless
   * another project already has that name). `created` says whether one was made. */
  async ensureOrganizationCoordinatorProject(organizationId: string): Promise<{ project: Project; created: boolean }> {
    return this.db.transaction(async () => {
      (await this.lockOrganization(organizationId));
      const renamed = async (project: Project): Promise<Project> => {
        if (project.name !== LEGACY_CEO_PROJECT_NAME) return project;
        const taken = (await this.listOrganizationProjects(organizationId))
          .some((other) => other.id !== project.id && slugify(other.name) === slugify(CEO_PROJECT_NAME));
        if (taken) return project;
        (await this.db.prepare('UPDATE projects SET name=? WHERE id=?').run(CEO_PROJECT_NAME, project.id));
        return { ...project, name: CEO_PROJECT_NAME };
      };
      const existing = await this.organizationCoordinatorProject(organizationId);
      if (existing) return { project: await renamed(existing), created: false };
      const projects = await this.listOrganizationProjects(organizationId);
      let adopt: Project | undefined;
      for (const project of projects) {
        const autonomy = await this.kvGet(`autonomy:project:${project.id}`);
        try { if (autonomy && JSON.parse(autonomy).scope === 'organization') { adopt = project; break; } } catch { /* not a record */ }
      }
      adopt ??= projects.find((project) => slugify(project.name) === slugify(CEO_PROJECT_NAME))
        ?? projects.find((project) => isReservedProjectName(project.name));
      if (adopt) {
        (await this.db.prepare('UPDATE projects SET coordinator=1 WHERE id=?').run(adopt.id));
        return { project: await renamed({ ...adopt, coordinator: true }), created: false };
      }
      return { project: await this.createProject(CEO_PROJECT_NAME, {}, organizationId, { coordinator: true }), created: true };
    });
  }

  /** One organization's projects, without reading any other tenant's rows. */
  async listOrganizationProjects(organizationId: string): Promise<Project[]> {
    return (await this.readRows<any>(`SELECT * FROM projects WHERE COALESCE(organizationId, 'org_personal')=?
      ORDER BY ord, createdAt`, [organizationId])).map(rowToProject);
  }

  async renameProject(id: string, name: string): Promise<Project> {
    return this.db.transaction(async () => {

    const existing = (await this.lockProjectOrganization(id));
    if (!existing) throw new Error(`no project ${id}`);
    const path = parseProjectPath(name);
    assertRoutableName('project', path.name);
    if (existing.coordinator && path.name !== existing.name) throw new Error(COORDINATOR_KEEPS_NAME);
    if (!existing.coordinator) assertUnreservedProjectName(path.name);
    (await this.assertUniqueProjectName(existing.organizationId ?? 'org_personal', path.name, id));
    (await this.db.prepare('UPDATE projects SET name = ?, folder = ? WHERE id = ?').run(path.name, path.folder ?? null, id));
    const { folder: _, ...rest } = existing;
    return { ...rest, name: path.name, ...(path.folder ? { folder: path.folder } : {}) };
  
    });
  }

  /** Project URLs use the leaf name only, so the leaf's slug must be unique in
   * its organization even when projects live in different sidebar folders. */
  private async assertUniqueProjectName(organizationId: string, name: string, exceptId?: string): Promise<void> {
    const wanted = slugify(name);
    const conflict = (await this.listProjects()).find((project) => project.id !== exceptId
      && (project.organizationId ?? 'org_personal') === organizationId && slugify(project.name) === wanted);
    if (conflict) throw new Error(`A project named "${name}" already exists in this organization.`);
  }

  /** Put a project in a sidebar folder ("Work/Clients"), or at the top level
   * when the path is empty. The folder needs no other existence: it appears in
   * the sidebar while a project names it and vanishes when the last one leaves. */
  async setProjectFolder(id: string, folder: string): Promise<Project> {
    return this.db.transaction(async () => {

    const existing = (await this.lockProjectOrganization(id));
    if (!existing) throw new Error(`no project ${id}`);
    const next = normalizeFolder(folder);
    (await this.db.prepare('UPDATE projects SET folder = ? WHERE id = ?').run(next ?? null, id));
    const { folder: _, ...rest } = existing;
    return next ? { ...rest, folder: next } : rest;
  
    });
  }

  /** Projects represented by one implicit sidebar folder, including its nested
   * folders. `id` anchors the lookup to an organization and must itself live in
   * the requested folder tree, so a caller cannot use a project from one part of
   * the sidebar to operate on an unrelated path. */
  async projectFolderProjects(id: string, folder: string): Promise<Project[]> {
    const anchor = (await this.getProject(id));
    if (!anchor) throw new Error(`no project ${id}`);
    const path = normalizeFolder(folder);
    if (!path) throw new Error('folder path is required');
    const inside = (candidate: Project) => candidate.folder === path || candidate.folder?.startsWith(`${path}/`);
    if (!inside(anchor)) throw new Error('project does not belong to this folder');
    const organizationId = anchor.organizationId ?? 'org_personal';
    return (await this.listProjects()).filter((project) =>
      (project.organizationId ?? 'org_personal') === organizationId && inside(project));
  }

  /** Rename one segment of an implicit sidebar folder and carry every nested
   * project with it in one transaction. A rename never silently merges two
   * existing trees; moving individual projects remains the drag-and-drop job. */
  async renameProjectFolder(id: string, folder: string, name: string): Promise<{ folder: string; projects: Project[] }> {
    return this.db.transaction(async () => {

    const source = normalizeFolder(folder);
    if (!source) throw new Error('folder path is required');
    const segment = String(name ?? '').trim();
    if (!segment) throw new Error('folder name is required');
    if (segment.includes('/')) throw new Error('folder name cannot contain "/"');
    (await this.lockProjectOrganization(id));
    const projects = (await this.projectFolderProjects(id, source));
    const cut = source.lastIndexOf('/');
    const parent = cut < 0 ? '' : source.slice(0, cut);
    const target = normalizeFolder([parent, segment].filter(Boolean).join('/'))!;
    if (target === source) return { folder: source, projects };

    const organizationId = projects[0]!.organizationId ?? 'org_personal';
    const affected = new Set(projects.map((project) => project.id));
    const conflicts = (await this.listProjects()).some((project) => {
      if (affected.has(project.id) || (project.organizationId ?? 'org_personal') !== organizationId) return false;
      return project.folder === target || project.folder?.startsWith(`${target}/`);
    });
    if (conflicts) throw new Error(`A folder named "${segment}" already exists here.`);

    const update = this.db.prepare('UPDATE projects SET folder = ? WHERE id = ?');
    (await this.db.exec('BEGIN IMMEDIATE'));
    try {
      const renamed = (await __asyncCollections.map(projects, async (project) => {
        const suffix = project.folder!.slice(source.length);
        const nextFolder = `${target}${suffix}`;
        (await update.run(nextFolder, project.id));
        return { ...project, folder: nextFolder };
      }));
      (await this.db.exec('COMMIT'));
      return { folder: target, projects: renamed };
    } catch (error) {
      (await this.db.exec('ROLLBACK'));
      throw error;
    }
  
    });
  }

  /** Move a project so it sits immediately before `beforeProjectId` in the sidebar,
   * or last when that is omitted/unknown. Only the moved project's own organization
   * is touched, and its rows are re-densified to 0…n-1 so repeated drags stay stable.
   * A drop can also carry the folder the project now sits in — position and folder
   * are one gesture, so they persist as one move. Returns that organization's
   * projects in their new order. */
  async reorderProject(id: string, beforeProjectId?: string, folder?: string): Promise<Project[]> {
    return this.db.transaction(async () => {

    let moving = (await this.lockProjectOrganization(id));
    if (!moving) throw new Error(`no project ${id}`);
    if (folder !== undefined) moving = (await this.setProjectFolder(id, folder));
    const organizationId = moving.organizationId ?? 'org_personal';
    const siblings = (await this.listProjects())
      .filter((p) => (p.organizationId ?? 'org_personal') === organizationId && p.id !== id);
    const at = beforeProjectId ? siblings.findIndex((p) => p.id === beforeProjectId) : -1;
    siblings.splice(at < 0 ? siblings.length : at, 0, moving);
    const upd = this.db.prepare('UPDATE projects SET ord = ? WHERE id = ?');
    return (await __asyncCollections.map(siblings, async (p, ord) => { (await upd.run(ord, p.id)); return { ...p, order: ord }; }));
  
    });
  }

  /** One organization-level execution policy. Provider-specific template/image
   * details stay with the provider connection; this is the provider-neutral
   * policy every project inherits. */
  /** The execution policy an organization has before it changes anything. */
  defaultOrganizationExecutionPolicy(): OrganizationExecutionPolicy {
    return {
      // Hosted: "Any" — tavya picks whichever connected or managed computer
      // fits and has room (src/world/compute-router.ts).
      worldProvider: process.env.KARMAX_DEPLOYMENT === 'hosted'
        ? process.env.KARMAX_CLOUD_WORLD_PROVIDER?.trim() || ANY_PROVIDER
        : 'worktree',
      // No CPU or memory: Auto sizes each task from what its project's recent
      // tasks used (wiki features/auto-computers). A size someone sets wins.
      resources: { gpu: 0 },
      // General-purpose coding agents need package registries, documentation,
      // web search, and arbitrary APIs. Restriction is an explicit hardening mode.
      network: { unrestricted: true },
      environment: { flavor: 'headless' },
      hibernateAfterMs: 7 * 24 * 60 * 60 * 1000,
    };
  }

  /** Organization policies saved before Auto (wiki features/auto-computers)
   * hold 2 CPU / 2 GB because saving any Computer default copied the old
   * default into them, not because anyone chose it (on tavya.io, all five
   * held exactly that, 2026-12-04). They become Auto. Stated trade-off: an
   * organization that really chose 2 CPU / 2 GB gets Auto and must choose again. */
  private async autoSizeStoredDefaults(): Promise<void> {
    for (const { key, value } of await this.kvEntries('organization-execution:')) {
      let saved: OrganizationExecutionPolicy;
      try { saved = JSON.parse(value) as OrganizationExecutionPolicy; } catch { continue; }
      if (saved.resources?.cpu !== 2 || saved.resources?.memoryMb !== 2048) continue;
      const { cpu: _cpu, memoryMb: _memoryMb, ...rest } = saved.resources;
      await this.kvSet(key, JSON.stringify({ ...saved, resources: rest }));
    }
  }

  async getOrganizationExecutionPolicy(organizationId: string): Promise<OrganizationExecutionPolicy> {
    if (!(await this.getOrganization(organizationId))) throw new Error(`no organization ${organizationId}`);
    const fallback = this.defaultOrganizationExecutionPolicy();
    const raw = (await this.kvGet(`organization-execution:${organizationId}`));
    if (!raw) return fallback;
    const saved = JSON.parse(raw) as OrganizationExecutionPolicy;
    return {
      ...fallback,
      ...saved,
      resources: { ...fallback.resources, ...saved.resources },
      network: saved.network ? { ...saved.network } : fallback.network,
      environment: { ...fallback.environment, ...saved.environment },
    };
  }

  async setOrganizationExecutionPolicy(organizationId: string, policy: OrganizationExecutionPolicy): Promise<OrganizationExecutionPolicy> {
    return this.db.transaction(async () => {
    (await this.lockOrganization(organizationId));

    if (!(await this.getOrganization(organizationId))) throw new Error(`no organization ${organizationId}`);
    const current = (await this.getOrganizationExecutionPolicy(organizationId));
    const next: OrganizationExecutionPolicy = {
      ...current, ...policy,
      resources: policy.resources ? { ...current.resources, ...policy.resources } : current.resources,
      network: policy.network ? { ...policy.network } : current.network,
      environment: policy.environment ? { ...current.environment, ...policy.environment } : current.environment,
    };
    validateProjectExecutionConfig(next as ProjectConfig);
    if (process.env.KARMAX_DEPLOYMENT === 'hosted' && runsOnHost(next.worldProvider ?? 'e2b'))
      throw new Error('hosted organizations require a remote world provider');
    for (const project of (await this.listProjects()).filter((candidate) => candidate.organizationId === organizationId)) {
      if (next.monthlyBudgetMicros != null && project.config.monthlyBudgetMicros != null
        && project.config.monthlyBudgetMicros > next.monthlyBudgetMicros)
        throw new Error(`project "${project.name}" has a cloud budget above the new organization budget`);
      const provider = project.config.worldProvider ?? next.worldProvider;
      const providerChanged = Boolean(project.config.worldProvider && project.config.worldProvider !== next.worldProvider);
      const runnerPoolId = project.config.runnerPoolId ?? (providerChanged ? undefined : next.runnerPoolId);
      if (runnerPoolId) {
        const pool = (await this.getRunnerPool(runnerPoolId));
        if (!pool || pool.organizationId !== organizationId || pool.provider !== provider)
          throw new Error(`project "${project.name}" would inherit an incompatible runner pool`);
      }
    }
    (await this.kvSet(`organization-execution:${organizationId}`, JSON.stringify(next)));
    return (await this.getOrganizationExecutionPolicy(organizationId));
  
    });
  }

  async getOrganizationUsagePolicy(organizationId: string): Promise<OrganizationUsagePolicy> {
    if (!(await this.getOrganization(organizationId))) throw new Error(`no organization ${organizationId}`);
    const planLimit = (await this.organizationEntitlements(organizationId)).maxActiveAgentRuns ?? 10_000;
    const fallback: Omit<OrganizationUsagePolicy, 'effectiveMaxActiveAgentTurns'> = {
      allowedModelProviders: [],
      allowedModels: [],
      maxAgentStartsPerMinute: this.hosted ? 60 : 10_000,
      maxRemoteStartsPerMinute: this.hosted ? 30 : 10_000,
      maxActiveWorlds: this.hosted ? planLimit : 10_000,
      maxLoginSandboxes: defaultLoginSandboxes(),
    };
    const raw = (await this.kvGet(`organization-usage-policy:${organizationId}`));
    let saved: Partial<OrganizationUsagePolicy> = {};
    if (raw) try { saved = JSON.parse(raw); } catch { saved = {}; }
    delete saved.effectiveMaxActiveAgentTurns;
    // Retired with the environment-keyed managed model rail (wiki features/model-gateways).
    delete (saved as Record<string, unknown>).managedModelProviders;
    delete (saved as Record<string, unknown>).managedSpendCapMicros;
    const ownerLimit = Number.isSafeInteger(saved.maxActiveAgentTurns) && saved.maxActiveAgentTurns! > 0
      ? saved.maxActiveAgentTurns : undefined;
    const effectiveAgentLimit = ownerLimit == null ? planLimit : Math.min(ownerLimit, planLimit);
    return { ...fallback, ...saved,
      allowedModelProviders: [...(saved.allowedModelProviders ?? [])],
      allowedModels: [...(saved.allowedModels ?? [])],
      ...(ownerLimit == null ? {} : { maxActiveAgentTurns: ownerLimit }),
      effectiveMaxActiveAgentTurns: effectiveAgentLimit,
      // Customer-funded hosted worlds use the same marketed concurrency number
      // as agent turns. Ignore legacy/custom saved values so there is no second
      // SaaS capacity product hiding behind the plan entitlement.
      maxActiveWorlds: this.hosted ? effectiveAgentLimit : (saved.maxActiveWorlds ?? fallback.maxActiveWorlds),
      // Bounds the strain on the installation's compute: an owner may lower it, never raise it on hosted.
      maxLoginSandboxes: this.hosted && Number.isSafeInteger(saved.maxLoginSandboxes)
        ? Math.min(saved.maxLoginSandboxes!, fallback.maxLoginSandboxes) : (saved.maxLoginSandboxes ?? fallback.maxLoginSandboxes),
    };
  }

  async setOrganizationUsagePolicy(organizationId: string, patch: Partial<OrganizationUsagePolicy>): Promise<OrganizationUsagePolicy> {
    return this.db.transaction(async () => {
    (await this.db.lock(`org:${organizationId}`, `world-lease:${organizationId}`));

    const current = (await this.getOrganizationUsagePolicy(organizationId));
    const effectivePatch = { ...patch };
    if (this.hosted) delete effectivePatch.maxActiveWorlds;
    const next = { ...current, ...effectivePatch } as OrganizationUsagePolicy;
    delete (next as Partial<OrganizationUsagePolicy>).effectiveMaxActiveAgentTurns;
    if (Object.prototype.hasOwnProperty.call(patch, 'maxActiveAgentTurns')
      && (patch as any).maxActiveAgentTurns == null) delete next.maxActiveAgentTurns;
    const normalized = (values: unknown, label: string): string[] => {
      if (!Array.isArray(values)) throw new Error(`${label} must be a list`);
      const out = [...new Set(values.map((value) => String(value).trim()).filter(Boolean))];
      if (out.some((value) => value.length > 160 || !/^[a-z0-9][a-z0-9._:/-]*$/i.test(value)))
        throw new Error(`${label} contains an invalid value`);
      return out;
    };
    next.allowedModelProviders = normalized(next.allowedModelProviders, 'allowed model providers');
    next.allowedModels = normalized(next.allowedModels, 'allowed models');
    for (const [key, value] of Object.entries({
      maxAgentStartsPerMinute: next.maxAgentStartsPerMinute,
      maxRemoteStartsPerMinute: next.maxRemoteStartsPerMinute,
      ...(!this.hosted ? { maxActiveWorlds: next.maxActiveWorlds } : {}),
      maxLoginSandboxes: next.maxLoginSandboxes,
    })) if (!Number.isSafeInteger(value) || value < 1 || value > 1_000_000) throw new Error(`${key} must be an integer from 1 to 1000000`);
    if (next.maxActiveAgentTurns != null && (!Number.isSafeInteger(next.maxActiveAgentTurns)
      || next.maxActiveAgentTurns < 1 || next.maxActiveAgentTurns > 1_000_000))
      throw new Error('maxActiveAgentTurns must be an integer from 1 to 1000000');
    const planLimit = (await this.organizationEntitlements(organizationId)).maxActiveAgentRuns;
    if (next.maxActiveAgentTurns != null && planLimit != null)
      next.maxActiveAgentTurns = Math.min(next.maxActiveAgentTurns, planLimit);
    const persisted: Partial<OrganizationUsagePolicy> = { ...next };
    delete persisted.effectiveMaxActiveAgentTurns;
    if (this.hosted) delete persisted.maxActiveWorlds;
    (await this.kvSet(`organization-usage-policy:${organizationId}`, JSON.stringify(persisted)));
    (await this.reconcileHostedUsageCapacity(organizationId));
    return (await this.getOrganizationUsagePolicy(organizationId));
  
    });
  }

  /** Effective config used by workflows and provider activities. Project values
   * are sparse overrides; nested resource/network objects remain atomic enough
   * that choosing "organization default" really removes project infrastructure. */
  async effectiveProjectConfig(project: Project | string): Promise<ProjectConfig> {
    const value = typeof project === 'string' ? (await this.getProject(project)) : project;
    if (!value) throw new Error(`no project ${project}`);
    const organization = (await this.getOrganizationExecutionPolicy(value.organizationId ?? 'org_personal'));
    const providerChanged = Boolean(value.config.worldProvider
      && value.config.worldProvider !== organization.worldProvider);
    const config: ProjectConfig = {
      ...organization,
      ...splitSettingsOwnedConfig(value.config as Record<string, unknown>).rest as ProjectConfig,
      // Several branches, remote policy and landing authority are Task defaults:
      // read from the settings rows, never from a config copy (SETTINGS_OWNED_PROJECT_CONFIG).
      ...(await this.projectTaskDefaults(value)),
      // A pool belongs to one provider. Selecting a different provider at the
      // project level therefore falls back to that provider's managed pool
      // unless the project explicitly selects a compatible pool of its own.
      runnerPoolId: value.config.runnerPoolId ?? (providerChanged ? undefined : organization.runnerPoolId),
      resources: { ...organization.resources, ...value.config.resources },
      network: value.config.network ? { ...value.config.network } : organization.network,
      environment: { ...organization.environment, ...value.config.environment },
    };
    // Hosted task worlds are disposable and GitHub is their durable development
    // authority. Historical projects/settings may still contain the old `none`
    // default, so resolve those as PR delivery without rewriting an in-flight
    // workflow's already-recorded input. Self-hosted projects retain local-only
    // delivery and its `none` default.
    // A project on repositories tavya hosts has no pull requests to open: it
    // lands by merging and pushing the target itself (world/hosted-git.ts).
    if (process.env.KARMAX_DEPLOYMENT === 'hosted' && landsByPushOnTavya(config.repos))
      config.remote = 'push';
    else if (process.env.KARMAX_DEPLOYMENT === 'hosted' && (config.remote === undefined || config.remote === 'none'))
      config.remote = 'pr';
    return config;
  }

  /** A task's effective execution config: its project's, with the Computer it
   * started on (its start record, domain/task-start.ts) and then its own
   * Computer (`params.computer`) layered on — so a Task defaults change after
   * it started never moves or resizes it. Every world creation, restore and
   * lifecycle decision for the task reads this.
   *
   * Its max price is the exception, read live (owner, 2026-12-18: never
   * enforce a max price nobody entered): the task's own when someone set it
   * there (`ownMaxPrice`), else its Task defaults' as they are now. The start
   * record's copy is never a limit, so removing or raising either takes
   * effect at the next route, restore or move. */
  async effectiveTaskConfig(project: Project | string, taskId: string, options: { asStarted?: boolean } = {}): Promise<ProjectConfig> {
    const config = (await this.effectiveProjectConfig(project));
    const params = (await this.getTask(taskId))?.params;
    let computer: ComputerSpec | undefined;
    // Validated when stored; a value that predates validation is ignored, never fatal.
    try { computer = normalizeComputer(params?.computer); } catch { computer = undefined; }
    // `asStarted: false`: what its Computer gives now, as for a task starting now.
    let started: ComputerSpec | undefined;
    try { started = options.asStarted === false ? undefined : normalizeComputer(startComputer(await this.taskStart(taskId))); }
    catch { started = undefined; }
    const effective = applyComputer(applyComputer(config, withoutMaxPrice(started)), withoutMaxPrice(computer));
    const price = ownMaxPrice(params) ?? config.maxPriceMicrosPerHour;
    const { maxPriceMicrosPerHour: _layered, ...rest } = effective;
    return price != null ? { ...rest, maxPriceMicrosPerHour: price } : rest;
  }

  /** The settings a task's first run started with (domain/task-start.ts). */
  async taskStart(taskId: string): Promise<TaskStart | undefined> {
    return parseTaskStart(await this.kvGet(startParamsKey(taskId)));
  }

  /** Record a task's start settings unless it already has them: written once,
   * at its first start, and never replaced by a later run's. Returns the record
   * the task keeps. */
  async claimTaskStart(taskId: string, values: Record<string, unknown>, from: NonNullable<TaskStart['from']>): Promise<TaskStart> {
    const record: TaskStart = { at: Date.now(), values, from };
    if (await this.kvClaim(startParamsKey(taskId), JSON.stringify(record))) return record;
    return (await this.taskStart(taskId)) ?? record;
  }

  async setProjectExecutionPolicy(id: string, override: Partial<Record<keyof OrganizationExecutionPolicy, unknown>>): Promise<Project> {
    return this.db.transaction(async () => {

    // The organization budget bounds project budgets: check it under its lock.
    (await this.lockProjectOrganization(id));
    const existing = (await this.lockedProject(id));
    if (!existing) throw new Error(`no project ${id}`);
    const config: Record<string, unknown> = { ...existing.config };
    for (const key of ['worldProvider', 'runnerPoolId', 'resources', 'network', 'environment', 'monthlyBudgetMicros', 'hibernateAfterMs', 'region', 'browseVia',
      'maxPriceMicrosPerHour'] as const) {
      if (!Object.prototype.hasOwnProperty.call(override, key)) continue;
      const value = override[key];
      if (value == null) delete config[key];
      else config[key] = value;
    }
    const candidate = { ...existing, config: config as ProjectConfig };
    const effective = (await this.effectiveProjectConfig(candidate));
    validateProjectExecutionConfig(effective);
    const organizationBudget = (await this.getOrganizationExecutionPolicy(existing.organizationId ?? 'org_personal')).monthlyBudgetMicros;
    if (organizationBudget != null && effective.monthlyBudgetMicros != null && effective.monthlyBudgetMicros > organizationBudget)
      throw new Error('project cloud budget cannot exceed the organization budget');
    if (process.env.KARMAX_DEPLOYMENT === 'hosted' && runsOnHost(effective.worldProvider ?? 'e2b'))
      throw new Error('hosted projects require a remote world provider');
    (await this.db.prepare('UPDATE projects SET config = ? WHERE id = ?').run(JSON.stringify(config), id));
    return candidate;
  
    });
  }

  async updateProjectConfig(id: string, config: ProjectConfig): Promise<Project> {
    return this.db.transaction(async () => {

    const existing = (await this.lockedProject(id));
    if (!existing) throw new Error(`no project ${id}`);
    const { rest, owned } = splitSettingsOwnedConfig(config as Record<string, unknown>);
    const merged = splitSettingsOwnedConfig({ ...existing.config, ...rest } as Record<string, unknown>).rest as ProjectConfig;
    validateProjectExecutionConfig(merged);
    if (process.env.KARMAX_DEPLOYMENT === 'hosted' && runsOnHost(merged.worldProvider ?? 'e2b'))
      throw new Error('hosted projects require a remote world provider');
    (await this.writeSettingsOwnedConfig(id, owned, merged));
    (await this.db.prepare('UPDATE projects SET config = ? WHERE id = ?').run(JSON.stringify(merged), id));
    // An unpinned resource or secret location is relative to the working folder,
    // which moves when the project gains a second repository or keeps only one:
    // pin each to the checkout it lies in now, so it stays where it is.
    const before = worldCheckoutNames(existing.config.repos ?? []);
    if (workingFolder(before) !== workingFolder(worldCheckoutNames(merged.repos ?? [])))
      for (const attachment of (await this.listResourceAttachments(id, true))) {
        const target = pinTarget(attachment.target, before);
        if (target !== attachment.target) (await this.updateResourceAttachment(attachment.id, { target }));
      }
    return { ...existing, config: merged };
  
    });
  }

  /** Delete project metadata after its workflows, worlds, leases, and objects
   * have been removed by the service layer. Billing rows are retained but
   * detached from deleted resource identifiers. */
  async deleteProject(id: string): Promise<void> {
    return this.db.transaction(async () => {

    // Creators of its children hold the project row FOR KEY SHARE: they either
    // committed (and are deleted below) or see no project.
    (await this.lockProjectOrganization(id));
    const project = (await this.lockedProject(id));
    if (!project) throw new Error('project not found');
    if (project.coordinator) throw new Error(COORDINATOR_UNDELETABLE);
    const tasks = (await selectRows(this.db, 'tasks', 'projectId=?', [id]));
    const taskIds = tasks.map((row) => String(row.id));
    const intentIds = tasks.map((row) => String(row.intentId)).filter(Boolean);
    const executionIds = ((await this.db.prepare('SELECT id FROM executions WHERE projectId=?').all(id)) as any[])
      .map((row) => String(row.id));
    const authorizationInboxIds = ((await this.db.prepare("SELECT id FROM inbox WHERE json_extract(subject, '$.projectId')=?").all(id)) as any[])
      .map((row) => String(row.id));
    const inboxIds = [...(await rowsFor(this.db, 'inbox', 'taskId', taskIds)).map((row) => String(row.id)), ...authorizationInboxIds];
    const teamIds = ((await this.db.prepare('SELECT id FROM teams WHERE projectId=?').all(id)) as any[])
      .map((row) => String(row.id));
    const scopeKey = `project:${id}`;
    (await this.db.exec('BEGIN IMMEDIATE'));
    try {
      (await this.revokeScopedTokens({ projectId: id }));
      (await this.revokeHumanDelegations({ projectId: id }));
      (await this.withdrawProjectFromTaskAuthorizations(id));
      (await deleteRows(this.db, 'delivery_outbox', 'inboxId', inboxIds));
      (await deleteRows(this.db, 'execution_frames', 'executionId', executionIds));
      (await deleteRows(this.db, 'team_memberships', 'teamId', teamIds));
      (await deleteRows(this.db, 'team_aliases', 'teamId', teamIds));
      (await deleteRows(this.db, 'task_subscribers', 'taskId', taskIds));
      (await deleteRows(this.db, 'task_confirmation', 'taskId', taskIds));
      (await deleteRows(this.db, 'confirmation_votes', 'taskId', taskIds));
      (await deleteRows(this.db, 'task_tags', 'taskId', taskIds));
      (await deleteRows(this.db, 'task_todos', 'taskId', taskIds));
      (await deleteRows(this.db, 'task_status_seen', 'taskId', taskIds));
      (await deleteRows(this.db, 'task_needs', 'taskId', taskIds));
      (await deleteRows(this.db, 'task_bookmarks', 'taskId', taskIds));
      for (const table of FILE_ACTIVITY_TABLE_NAMES) (await this.db.prepare(`DELETE FROM ${table} WHERE projectId=?`).run(id));
      for (const table of [...FILE_SHARE_TABLE_NAMES, ...FILE_TRASH_TABLE_NAMES, ...FILE_EVENT_TABLE_NAMES, ...DAV_TABLE_NAMES]) (await this.db.prepare(`DELETE FROM ${table} WHERE projectId=?`).run(id));
      await deleteProjectFileUploads(this.db, id);
      await deleteProjectLinkUploads(this.db, id);
      await deleteProjectFileImports(this.db, id);
      await deleteProjectSearchRows(this.db, [id]);
      (await deleteRows(this.db, 'collaboration_requests', 'requesterTaskId', taskIds));
      (await deleteRows(this.db, 'collaboration_requests', 'targetTaskId', taskIds));
      (await deleteRows(this.db, 'events', 'taskId', taskIds));
      for (const table of [...AGENT_STEP_TABLE_NAMES, ...ATTENTION_TABLE_NAMES, ...METRIC_TASK_TABLE_NAMES]) (await deleteRows(this.db, table, 'taskId', taskIds));
      (await this.db.prepare('DELETE FROM metric_days WHERE projectId=?').run(id));
      (await this.db.prepare('DELETE FROM metric_incidents WHERE projectId=?').run(id));
      (await deleteRows(this.db, WORLD_USAGE_TABLE, 'taskId', taskIds));
      for (const table of TASK_HISTORY_TABLE_NAMES) (await deleteRows(this.db, table, 'taskId', taskIds));
      (await deleteRows(this.db, 'world_instances', 'worldId', taskIds));
      (await deleteRows(this.db, 'task_intents', 'id', intentIds));
      (await this.db.prepare('DELETE FROM inbox WHERE taskId IN (SELECT id FROM tasks WHERE projectId=?)').run(id));
      (await deleteRows(this.db, 'inbox', 'id', authorizationInboxIds));
      (await this.db.prepare('DELETE FROM project_event_claims WHERE eventId IN (SELECT id FROM project_events WHERE projectId=?)').run(id));
      (await this.db.prepare('DELETE FROM project_events WHERE projectId=?').run(id));
      // Its ready images' snapshots are deleted at the provider by the sweep, which finds them by name (world/ready-images.ts).
      for (const table of READY_IMAGE_TABLE_NAMES) (await this.db.prepare(`DELETE FROM ${table} WHERE projectId=?`).run(id));
      (await this.db.prepare('DELETE FROM keyed_runs WHERE projectId=?').run(id));
      (await this.db.prepare('DELETE FROM task_follows WHERE projectId=?').run(id));
      // Incoming webhooks (src/integrations/incoming-webhooks.ts). CASE keeps
      // PostgreSQL from parsing every other kv value as JSON.
      (await this.db.prepare(`DELETE FROM kv WHERE k LIKE 'incoming-webhook:%'
        AND (CASE WHEN k LIKE 'incoming-webhook:%' THEN json_extract(v, '$.projectId') END)=?`).run(id));
      // Chat accounts linked through its bots, and open link offers (src/integrations/chat-links.ts).
      (await this.db.prepare(`DELETE FROM kv WHERE k LIKE 'chat-link%'
        AND (CASE WHEN k LIKE 'chat-link%' THEN json_extract(v, '$.projectId') END)=?`).run(id));
      (await this.db.prepare('DELETE FROM preview_leases WHERE projectId=?').run(id));
      (await this.db.prepare('DELETE FROM executions WHERE projectId=?').run(id));
      (await this.db.prepare('DELETE FROM promoted_artifacts WHERE projectId=?').run(id));
      (await this.db.prepare('DELETE FROM conversation_exports WHERE projectId=?').run(id));
      (await this.db.prepare('DELETE FROM world_leases WHERE projectId=?').run(id));
      (await this.db.prepare('DELETE FROM usage_admissions WHERE projectId=?').run(id));
      (await this.db.prepare('UPDATE usage_events SET projectId=NULL, taskId=NULL, worldId=NULL, metadata=NULL WHERE projectId=?').run(id));
      (await this.db.prepare('DELETE FROM settings WHERE scopeKey IN (?, ?)').run(id, `quick:${id}`));
      (await this.db.prepare('DELETE FROM cards WHERE scopeId=?').run(id));
      (await this.db.prepare('DELETE FROM authorization_profiles WHERE scopeKey=?').run(scopeKey));
      (await this.db.prepare('DELETE FROM principal_grants WHERE scopeKey=?').run(scopeKey));
      (await this.db.prepare('DELETE FROM audit_log WHERE scopeKey=?').run(scopeKey));
      (await this.db.prepare('DELETE FROM attachment_scopes WHERE projectId=?').run(id));
      const resourceIds = ((await this.db.prepare('SELECT id FROM resource_attachments WHERE projectId=?').all(id)) as any[])
        .map((row) => String(row.id));
      (await deleteRows(this.db, 'resource_leases', 'attachmentId', resourceIds));
      (await deleteRows(this.db, 'resource_revisions', 'attachmentId', resourceIds));
      (await this.db.prepare('DELETE FROM resource_candidates WHERE projectId=?').run(id));
      (await this.db.prepare('DELETE FROM resource_attachments WHERE projectId=?').run(id));
      (await this.deletePermissionRequestKv(project.organizationId, taskIds));
      (await this.deleteProjectKv([id], taskIds));
      for (const table of ['project_memberships', 'project_repositories', 'project_wikis', 'task_lists', 'tags', 'saved_views', 'task_templates', 'world_checkpoints'] as const)
        (await this.db.prepare(`DELETE FROM ${table} WHERE projectId=?`).run(id));
      (await deleteRows(this.db, 'teams', 'id', teamIds));
      (await deleteRows(this.db, 'tasks', 'id', taskIds));
      (await this.db.prepare('DELETE FROM projects WHERE id=?').run(id));
      (await this.db.exec('COMMIT'));
    } catch (error) {
      (await this.db.exec('ROLLBACK'));
      throw error;
    }
  
    });
  }

  // ─── Organizations, teams, and repository catalogue ───────────────────

  /**
   * Identity rows live in auth.db, while organizations live in karmax.db. The
   * gateway connects the two stores after both have run their own schema
   * migrations, giving every organization write the same cross-store guard.
   */
  connectUserNames(lookup: () => Array<PersonName> | Promise<Array<PersonName>>): void {
    this.userNames = lookup;
  }

  /** A person by id or by email address (case-insensitive): who a file is shared with. */
  async findPerson(by: { id?: string; email?: string }): Promise<PersonName | undefined> {
    const email = by.email?.trim().toLowerCase();
    return ((await this.userNames?.()) ?? []).find((user) => (by.id !== undefined && user.id === by.id)
      || (email !== undefined && String(user.email ?? '').toLowerCase() === email));
  }

  /** A person's current display name, for labelling what they said. */
  async userDisplayName(userId: string): Promise<string | undefined> {
    return (await this.userNames?.())?.find((candidate) => candidate.id === userId)?.name || undefined;
  }

  /** The members of an organization (every project member is one) with the
   *  names and emails a `for:<person>` search may name them by. */
  async organizationPeople(organizationId: string): Promise<Array<{ id: string; name: string; email?: string }>> {
    const ids = new Set((await this.listOrganizationMemberships(organizationId)).map((member) => member.userId));
    return ((await this.userNames?.()) ?? []).filter((user) => ids.has(user.id))
      .map((user) => ({ id: user.id, name: user.name, ...(user.email ? { email: user.email } : {}) }));
  }

  /**
   * Observe organization mutations that can change hosted admission. The store
   * owns the transactional billing/member write boundary; control-plane
   * services use this hook to reconcile derived durable coordinator state.
   */
  onOrganizationEntitlementsChanged(listener: (organizationId: string) => unknown): () => void {
    this.organizationEntitlementListeners.add(listener);
    return () => this.organizationEntitlementListeners.delete(listener);
  }

  /**
   * Observe every event this process records, once its row has committed. The
   * composition root forwards them onto the in-process bus, which makes a
   * recorded event reach local subscribers exactly as the event relay makes a
   * foreign one reach them: no writer has to remember to emit. Writers that
   * still emit by hand are harmless — the bus delivers each `seq` once.
   */
  onEventRecorded(listener: (event: KarmaxEvent & { seq: number }) => unknown): () => void {
    this.recordedEventListeners.add(listener);
    return () => this.recordedEventListeners.delete(listener);
  }

  /**
   * Observe committed changes to who may do what in an organization or project
   * (`organization:<id>` / `project:<id>`): memberships, teams, grants, role
   * profiles, and the repositories a project uses (its wiki and code
   * repositories). Things kept in step with tavya's access outside it, such as
   * GitHub collaborators on a project's repositories, follow this.
   */
  onAccessChanged(listener: (scopeKey: string) => unknown): () => void {
    this.accessListeners.add(listener);
    return () => this.accessListeners.delete(listener);
  }

  private notifyAccessChanged(scopeKey: string): void {
    if (!/^(?:organization|project):/.test(scopeKey)) return;
    for (const listener of this.accessListeners) this.db.afterCommit(() => listener(scopeKey));
  }

  private notifyOrganizationEntitlementsChanged(organizationId: string): void {
    // Notifications must observe committed state and must not inherit a closed
    // transaction context. Rollbacks discard the pending notifications.
    for (const listener of this.organizationEntitlementListeners) {
      this.db.afterCommit(() => listener(organizationId));
    }
  }

  /** Keep hosted customer-world admission aligned with plan/member concurrency.
   * Agent queues are reconciled by EntitlementQueueReconciler through the
   * notification above; world leases are store-owned and can refresh here. */
  private async reconcileHostedUsageCapacity(organizationId: string): Promise<void> {
    return this.db.transaction(async () => {
    (await this.db.lock(`world-lease:${organizationId}`));

    if (!this.hosted || !(await this.getOrganization(organizationId))) return;
    const activeWorlds = (await this.getOrganizationUsagePolicy(organizationId)).maxActiveWorlds;
    for (const pool of (await this.listRunnerPools(organizationId))) {
      // Only the capacity: an administrator's concurrent edit of the pool stands.
      if (pool.mode === 'customer' && !LOCAL_WORLD_KINDS.includes(pool.provider))
        (await this.db.prepare('UPDATE runner_pools SET capacity=? WHERE id=?').run(JSON.stringify({ ...pool.capacity, activeWorlds }), pool.id));
    }
    (await this.reconcileWorldLeaseCapacity(organizationId));
  
    });
  }

  /**
   * One-time bridge for installations that created users and organizations
   * before they shared an account-name namespace. A user's registered name wins;
   * a colliding organization keeps its identity and stable slug but adopts that
   * slug as its display name. The one valid overlap is a user's own personal
   * organization. Later writes go through the connected cross-store guards, so
   * this migration is deliberately marked complete instead of silently repairing
   * new corruption on every boot.
   */
  async migrateLegacyAccountNameCollisions(users: Array<{ id: string; name: string }>): Promise<number> {
    return this.db.transaction(async () => {

    (await this.db.lock('account-names'));
    const marker = 'migration:account-name-namespace-v1';
    if ((await this.db.prepare('SELECT 1 FROM kv WHERE k=?').get(marker))) return 0;
    let changed = 0;
    (await this.db.exec('BEGIN IMMEDIATE'));
    try {
      const usersByName = new Map<string, string>();
      for (const user of users) {
        const key = canonicalAccountName(user.name);
        const existing = usersByName.get(key);
        if (existing && existing !== user.id)
          throw new Error(`user name "${user.name.trim()}" is already used by another user`);
        usersByName.set(key, user.id);
      }
      const organizations = (await this.listOrganizations());
      const occupied = new Set([
        ...usersByName.keys(),
        ...organizations.map((organization) => canonicalAccountName(organization.name)),
      ]);
      for (const organization of organizations) {
        const userId = usersByName.get(canonicalAccountName(organization.name));
        if (!userId) continue;
        const isOwnersPersonalName = organization.kind === 'personal'
          && (await this.organizationMembership(organization.id, userId))?.role === 'owner';
        if (isOwnersPersonalName) continue;
        const base = organization.slug.trim() || 'organization';
        let candidate = base;
        for (let suffix = 2; occupied.has(canonicalAccountName(candidate)); suffix++)
          candidate = `${base}-${suffix}`;
        (await this.db.prepare('UPDATE organizations SET name=? WHERE id=?').run(candidate, organization.id));
        occupied.add(canonicalAccountName(candidate));
        changed++;
      }
      (await this.validateAccountNameNamespace(users));
      (await this.db.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').run(marker, String(Date.now())));
      (await this.db.exec('COMMIT'));
      return changed;
    } catch (error) {
      (await this.db.exec('ROLLBACK'));
      throw error;
    }
  
    });
  }

  private async assertOrganizationNameAvailable(name: string, options: {
    excludeOrganizationId?: string;
    allowUserId?: string;
    /** A boot migration copying an existing user name: never fail the boot over a reserved word. */
    existingName?: boolean;
  } = {}): Promise<string> {
    const value = name.trim();
    if (!value) throw new Error('organization name is required');
    if (!options.existingName) assertAccountNameAllowed(value);
    const key = canonicalAccountName(value);
    const organization = (await this.listOrganizations()).find((candidate) =>
      candidate.id !== options.excludeOrganizationId && canonicalAccountName(candidate.name) === key);
    if (organization) throw new Error(`name "${value}" is already used by an organization`);
    const user = (await this.userNames?.())?.find((candidate) =>
      candidate.id !== options.allowUserId && canonicalAccountName(candidate.name) === key);
    if (user) throw new Error(`name "${value}" is already used by a user`);
    return value;
  }

  async createOrganization(input: { name: string; slug?: string; kind?: Organization['kind']; ownerUserId?: string; maxOwned?: number }): Promise<Organization> {
    return this.db.transaction(async () => {
    (await this.db.lock('account-names', ...(input.ownerUserId ? [`account:${input.ownerUserId}`] : [])));

    if (input.ownerUserId && input.maxOwned != null) {
      const count = (await this.db.prepare("SELECT COUNT(*) AS n FROM organization_memberships WHERE userId=? AND role='owner'")
        .get(input.ownerUserId)) as { n: number };
      if (Number(count.n) >= input.maxOwned)
        throw Object.assign(new Error('organization limit reached'), { status: 429 });
    }
    assertRoutableName('organization', input.name, input.slug);
    const name = (await this.assertOrganizationNameAvailable(input.name,
      input.kind === 'personal' ? { allowUserId: input.ownerUserId } : undefined));
    const slug = (await uniqueSlug(input.slug ?? input.name, async (candidate) =>
      !!(await this.db.prepare('SELECT 1 FROM organizations WHERE slug = ?').get(candidate))
      || !!(await this.db.prepare('SELECT 1 FROM organization_aliases WHERE slug = ?').get(candidate))));
    const organization: Organization = {
      id: newId('org'), name, slug,
      kind: input.kind ?? 'team', plan: 'free', nameVisibility: 'members', createdAt: Date.now(),
    };
    (await this.db.prepare('INSERT INTO organizations (id, name, slug, kind, plan, createdAt) VALUES (?, ?, ?, ?, ?, ?)')
      .run(organization.id, organization.name, organization.slug, organization.kind, organization.plan, organization.createdAt));
    if (input.ownerUserId) (await this.setOrganizationMembership(organization.id, input.ownerUserId, 'owner'));
    return organization;
  
    });
  }

  async getOrganization(id: string): Promise<Organization | undefined> {
    const r = (await this.db.prepare('SELECT * FROM organizations WHERE id = ?').get(id)) as any;
    return r ? rowToOrganization(r) : undefined;
  }

  async organizationEntitlements(organizationId: string): Promise<OrganizationEntitlements> {
    const organization = (await this.getOrganization(organizationId));
    if (!organization) throw new Error(`no organization ${organizationId}`);
    return organizationEntitlements(organization.plan, this.hosted,
      (await this.listOrganizationMemberships(organizationId)).length, {
        storagePacks: organization.storagePacks ?? 0, giftedStoragePacks: (await this.storagePackGift(organizationId))?.packs ?? 0,
        computePacks: organization.computePacks ?? 0, giftedComputePacks: (await this.computePackGift(organizationId))?.packs ?? 0,
        seatLimit: organization.seatLimit ?? null,
      });
  }

  /** Gifted Teams from before gifts had seats cover the people they had
   * then: the seats their members hold, at least the one a Team includes. */
  async migrateGiftSeats(): Promise<void> {
    const rows = (await this.db.prepare("SELECT organizationId FROM subscription_gifts WHERE plan='team' AND seats IS NULL").all()) as { organizationId: string }[];
    for (const { organizationId } of rows) {
      const members = Number(((await this.db.prepare('SELECT COUNT(*) n FROM organization_memberships WHERE organizationId=?')
        .get(organizationId)) as any).n);
      (await this.db.prepare("UPDATE subscription_gifts SET seats=? WHERE organizationId=? AND plan='team' AND seats IS NULL")
        .run(Math.max(1, members), organizationId));
    }
  }

  /** Billing's seat boundary, beside setOrganizationPlan: how many people the
   * organization's Team covers when nothing bills a new one (a gifted Team and
   * the seats bought beside it), or null when anyone may join. */
  async setOrganizationSeatLimit(organizationId: string, seatLimit: number | null): Promise<void> {
    await this.db.transaction(async () => {
      if (seatLimit !== null && (!Number.isSafeInteger(seatLimit) || seatLimit < 1)) throw new Error('a seat limit must be a positive integer');
      (await this.db.prepare('UPDATE organizations SET seatLimit=? WHERE id=?').run(seatLimit, organizationId));
      this.notifyOrganizationEntitlementsChanged(organizationId);
    });
  }

  /** Storage packs the operator gifted, independent of billing. */
  async storagePackGift(organizationId: string): Promise<{ packs: number; grantedBy: string; grantedAt: number } | null> {
    return this.packGift('storage_pack_gifts', organizationId);
  }

  /** A monthly compute gift from before gifts were one-time (wiki
   * features/managed-compute § Gifted packs), while it still counts: until
   * `endsAt`, the start of the month whose one-time grant replaced it. */
  async computePackGift(organizationId: string, now = Date.now()): Promise<{ packs: number; grantedBy: string; grantedAt: number; endsAt?: number } | null> {
    const row = (await this.db.prepare('SELECT packs, grantedBy, grantedAt, endsAt FROM compute_pack_gifts WHERE organizationId=? AND (endsAt IS NULL OR endsAt>?)')
      .get(organizationId, now)) as { packs: number | string; grantedBy: string; grantedAt: number | string; endsAt: number | string | null } | undefined;
    return row ? { packs: Number(row.packs), grantedBy: row.grantedBy, grantedAt: Number(row.grantedAt),
      ...(row.endsAt != null ? { endsAt: Number(row.endsAt) } : {}) } : null;
  }

  private async packGift(table: 'storage_pack_gifts', organizationId: string) {
    const row = (await this.db.prepare(`SELECT packs, grantedBy, grantedAt FROM ${table} WHERE organizationId=?`)
      .get(organizationId)) as { packs: number | string; grantedBy: string; grantedAt: number | string } | undefined;
    return row ? { packs: Number(row.packs), grantedBy: row.grantedBy, grantedAt: Number(row.grantedAt) } : null;
  }

  /** The operator gifts `packs` $10 packs once (wiki features/managed-compute
   * § Gifted packs): prepaid credit like bought packs, with the same expiry
   * and place in the spend order, recorded as gifted (who, when, note), with
   * no charge. `startsAt` (default now) is when it counts from; a request key
   * makes a retry return the same gift. */
  async grantComputeGift(input: { organizationId: string; packs: number; grantedBy: string; note?: string; requestKey?: string;
    at?: number; startsAt?: number }): Promise<ComputeTopUp> {
    return this.db.transaction(async () => {
      const { organizationId, packs } = input;
      if (!Number.isSafeInteger(packs) || packs < 1 || packs > MAX_GIFTED_COMPUTE_PACKS)
        throw new Error(`gifted $10 packs must be a whole number from 1 to ${MAX_GIFTED_COMPUTE_PACKS}`);
      if (!(await this.getOrganization(organizationId))) throw new Error(`no organization ${organizationId}`);
      if (input.requestKey) {
        const prior = await this.computeTopUpByRequest(organizationId, input.requestKey);
        if (prior) return prior;
      }
      const at = input.at ?? Date.now(), startsAt = input.startsAt ?? at;
      const note = input.note?.trim().slice(0, 500) || null;
      const id = newId('gift');
      (await this.db.prepare(`INSERT INTO compute_topups (id, organizationId, state, creditMicros, amountCents, requestedAt, settledAt,
        kind, packs, expiresAt, requestKey, requestedBy, note) VALUES (?, ?, 'paid', ?, 0, ?, ?, 'gift', ?, ?, ?, ?, ?)`)
        .run(id, organizationId, packs * COMPUTE_PACK.creditMicros, at, startsAt, packs, prepaidExpiry(startsAt),
          input.requestKey ?? null, input.grantedBy, note));
      this.notifyOrganizationEntitlementsChanged(organizationId);
      return (await this.computeTopUps(organizationId)).find((row) => row.id === id)!;
    });
  }

  /** The operator takes a gift back: from `at` on it covers nothing, so it
   * loses only what it had left then; what it already paid for stays paid. */
  async removeComputeGift(organizationId: string, id: string, removedBy: string, at = Date.now()): Promise<ComputeTopUp> {
    return this.db.transaction(async () => {
      const gift = (await this.computeTopUps(organizationId)).find((row) => row.id === id && row.kind === 'gift');
      if (!gift) throw new Error('gift not found');
      if (gift.revokedAt === undefined) {
        (await this.db.lock(`usage:${organizationId}`));
        (await this.db.prepare("UPDATE compute_topups SET revokedAt=?, revokedBy=? WHERE id=? AND kind='gift' AND revokedAt IS NULL")
          .run(at, removedBy, id));
        this.notifyOrganizationEntitlementsChanged(organizationId);
      }
      return (await this.computeTopUps(organizationId)).find((row) => row.id === id)!;
    });
  }

  /** Start `userId`'s free trial in `organizationId`, unless that person has
   * had one (in any organization, even a deleted one). True when started. */
  async startComputeTrial(input: { userId: string; organizationId: string; creditMicros: number; startsAt: number; endsAt: number }): Promise<boolean> {
    const result = (await this.db.prepare(`INSERT INTO compute_trials (userId, organizationId, creditMicros, startsAt, endsAt)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(userId) DO NOTHING`)
      .run(input.userId, input.organizationId, input.creditMicros, input.startsAt, input.endsAt));
    const started = Number(result.changes ?? 0) > 0;
    if (started) this.notifyOrganizationEntitlementsChanged(input.organizationId);
    return started;
  }

  /** The free trial an organization's owner started in it, if any. */
  async computeTrial(organizationId: string): Promise<{ userId: string; creditMicros: number; startsAt: number; endsAt: number } | undefined> {
    const row = (await this.db.prepare('SELECT * FROM compute_trials WHERE organizationId=?').get(organizationId)) as Record<string, unknown> | undefined;
    return row ? { userId: String(row.userId), creditMicros: Number(row.creditMicros), startsAt: Number(row.startsAt), endsAt: Number(row.endsAt) } : undefined;
  }

  /** Gift `packs` storage packs (0 removes the gift). Billing's
   * SubscriptionBillingService.giftStoragePacks is the caller. */
  async setStoragePackGift(organizationId: string, packs: number, grantedBy: string): Promise<void> {
    await this.setPackGift('storage_pack_gifts', organizationId, packs, grantedBy);
  }

  /** The operator's changes to an organization's compute price, oldest
   * first (none: the default, COMPUTE_PRICE_MULTIPLIER). */
  async computePriceChanges(organizationId: string): Promise<ComputePriceChange[]> {
    return (await this.computePriceChangesByOrganization(organizationId)).get(organizationId) ?? [];
  }

  /** computePriceChanges of every organization (or one), by organization. */
  async computePriceChangesByOrganization(organizationId?: string): Promise<Map<string, ComputePriceChange[]>> {
    const rows = (await this.db.prepare(`SELECT organizationId, effectiveFrom, markupPercent FROM compute_price_changes
      ${organizationId ? 'WHERE organizationId=? ' : ''}ORDER BY organizationId, effectiveFrom`)
      .all(...(organizationId ? [organizationId] : []))) as Array<Record<string, unknown>>;
    const out = new Map<string, ComputePriceChange[]>();
    for (const row of rows) {
      const list = out.get(String(row.organizationId)) ?? [];
      list.push({ from: Number(row.effectiveFrom), markupPercent: row.markupPercent == null ? null : Number(row.markupPercent) });
      out.set(String(row.organizationId), list);
    }
    return out;
  }

  /** The organization's compute price now: its markup (null: the default),
   * the multiplier that makes, and who set it when. */
  async computePrice(organizationId: string, now = Date.now()): Promise<{ markupPercent: number | null; multiplier: number;
    defaultMarkupPercent: number; grantedBy?: string; grantedAt?: number }> {
    const row = (await this.db.prepare(`SELECT effectiveFrom, markupPercent, grantedBy FROM compute_price_changes
      WHERE organizationId=? AND effectiveFrom<=? ORDER BY effectiveFrom DESC LIMIT 1`).get(organizationId, now)) as Record<string, unknown> | undefined;
    const markupPercent = row?.markupPercent == null ? null : Number(row.markupPercent);
    return { markupPercent, multiplier: markupPercent == null ? COMPUTE_PRICE_MULTIPLIER : 1 + markupPercent / 100,
      defaultMarkupPercent: Math.round((COMPUTE_PRICE_MULTIPLIER - 1) * 100),
      ...(row ? { grantedBy: String(row.grantedBy), grantedAt: Number(row.effectiveFrom) } : {}) };
  }

  /** The multiplier on the organization's compute at `at`. */
  async computePriceMultiplier(organizationId: string, at = Date.now()): Promise<number> {
    return (await this.computePrice(organizationId, at)).multiplier;
  }

  /** When this installation began charging everything but its computers at
   * cost (passThroughMultiplier): the first boot of that release, recorded
   * once (startPassThroughPricing). Null before it: every charge at the
   * organization's compute multiplier, as before. Never changes once set. */
  async passThroughSince(): Promise<number | null> {
    if (this.passThroughSinceCache != null) return this.passThroughSinceCache;
    const value = Number(await this.kvGet(PASS_THROUGH_SINCE_KEY));
    if (Number.isFinite(value) && value > 0) this.passThroughSinceCache = value;
    return this.passThroughSinceCache;
  }
  private passThroughSinceCache: number | null = null;

  /** Record the cut-over to at-cost pass-through at `at`, once: a later boot
   * keeps the first. Audited when it is recorded. Returns when it took effect
   * and whether this call recorded it. */
  async startPassThroughPricing(at = Date.now(), detail: Record<string, unknown> = {}): Promise<{ since: number; recorded: boolean }> {
    const recorded = await this.kvClaim(PASS_THROUGH_SINCE_KEY, String(Math.round(at)));
    if (recorded) await this.appendAudit({ ts: at, principalId: 'system:boot', action: 'pricing.pass-through', detail: { since: Math.round(at), ...detail } });
    this.passThroughSinceCache = null;
    return { since: (await this.passThroughSince())!, recorded };
  }

  /** The prices of every organization (or one) charges are computed at. */
  async creditPricingByOrganization(organizationId?: string): Promise<{ since: number | null; pricing: (organizationId: string) => CreditPricing }> {
    const [changes, since] = await Promise.all([this.computePriceChangesByOrganization(organizationId), this.passThroughSince()]);
    return { since, pricing: (id) => ({ changes: changes.get(id) ?? [], passThroughSince: since }) };
  }

  /** The organization's prices charges are computed at. */
  async creditPricing(organizationId: string): Promise<CreditPricing> {
    return (await this.creditPricingByOrganization(organizationId)).pricing(organizationId);
  }

  /** Mark the organization's compute up by `markupPercent` from `at` on (null:
   * back to the default). Use before `at` keeps the price it had.
   * SubscriptionBillingService.setComputeMarkup is the caller. */
  async setComputeMarkup(organizationId: string, markupPercent: number | null, grantedBy: string, at = Date.now()): Promise<void> {
    await this.db.transaction(async () => {
      if (markupPercent !== null && (!Number.isSafeInteger(markupPercent) || markupPercent < 0 || markupPercent > COMPUTE_MARKUP_MAX_PERCENT))
        throw new Error(`compute markup must be a whole percent from 0 to ${COMPUTE_MARKUP_MAX_PERCENT}`);
      if (!(await this.getOrganization(organizationId))) throw new Error(`no organization ${organizationId}`);
      (await this.db.lock(`usage:${organizationId}`));
      const current = await this.computePrice(organizationId, at);
      if (current.markupPercent === markupPercent) return;
      // Nothing booked can be repriced: a change takes effect no earlier than the last one.
      const latest = Number(((await this.db.prepare('SELECT MAX(effectiveFrom) AS latest FROM compute_price_changes WHERE organizationId=?')
        .get(organizationId)) as { latest?: unknown } | undefined)?.latest ?? 0) || 0;
      (await this.db.prepare(`INSERT INTO compute_price_changes (organizationId, effectiveFrom, markupPercent, grantedBy)
        VALUES (?, ?, ?, ?) ON CONFLICT(organizationId, effectiveFrom) DO UPDATE SET markupPercent=excluded.markupPercent, grantedBy=excluded.grantedBy`)
        .run(organizationId, Math.max(at, latest), markupPercent, grantedBy));
      this.notifyOrganizationEntitlementsChanged(organizationId);
    });
  }

  private async setPackGift(table: 'storage_pack_gifts', organizationId: string, packs: number, grantedBy: string): Promise<void> {
    await this.db.transaction(async () => {
      if (!Number.isSafeInteger(packs) || packs < 0) throw new Error('gifted packs must be a non-negative integer');
      if (!(await this.getOrganization(organizationId))) throw new Error(`no organization ${organizationId}`);
      if (packs === 0) (await this.db.prepare(`DELETE FROM ${table} WHERE organizationId=?`).run(organizationId));
      else (await this.db.prepare(`INSERT INTO ${table} (organizationId, packs, grantedBy, grantedAt) VALUES (?, ?, ?, ?)
        ON CONFLICT(organizationId) DO UPDATE SET packs=excluded.packs, grantedBy=excluded.grantedBy, grantedAt=excluded.grantedAt`)
        .run(organizationId, packs, grantedBy, Date.now()));
      this.notifyOrganizationEntitlementsChanged(organizationId);
    });
  }

  /** Billing's storage-pack mutation boundary, beside setOrganizationPlan: the
   * count of packs a verified subscription carries (0 when it has none). */
  async setOrganizationStoragePacks(organizationId: string, storagePacks: number): Promise<Organization> {
    return this.db.transaction(async () => {
      if (!Number.isSafeInteger(storagePacks) || storagePacks < 0) throw new Error('storage packs must be a non-negative integer');
      if (!(await this.getOrganization(organizationId))) throw new Error(`no organization ${organizationId}`);
      (await this.db.prepare('UPDATE organizations SET storagePacks=? WHERE id=?').run(storagePacks, organizationId));
      this.notifyOrganizationEntitlementsChanged(organizationId);
      return (await this.getOrganization(organizationId))!;
    });
  }

  /** Billing's compute-pack mutation boundary, like setOrganizationStoragePacks. */
  async setOrganizationComputePacks(organizationId: string, computePacks: number): Promise<Organization> {
    return this.db.transaction(async () => {
      if (!Number.isSafeInteger(computePacks) || computePacks < 0) throw new Error('compute packs must be a non-negative integer');
      if (!(await this.getOrganization(organizationId))) throw new Error(`no organization ${organizationId}`);
      (await this.db.prepare('UPDATE organizations SET computePacks=? WHERE id=?').run(computePacks, organizationId));
      this.notifyOrganizationEntitlementsChanged(organizationId);
      return (await this.getOrganization(organizationId))!;
    });
  }

  /** The quota a storage location enforces. A hosted organization's managed
   * storage follows its plan, active users and packs; any other location keeps
   * its own configured quota (a private operator's cap, or none). */
  async storageLocationQuotaBytes(location: StorageLocation): Promise<number | undefined> {
    if (location.kind === 'managed' && this.hosted)
      return (await this.organizationEntitlements(location.organizationId)).storageQuotaBytes ?? undefined;
    return location.quotaBytes;
  }

  /** Billing's sole plan mutation boundary. Pricing and limits remain in the
   * domain catalog rather than being copied into billing-provider code. */
  async setOrganizationPlan(organizationId: string, plan: HostedPlanId): Promise<Organization> {
    return this.db.transaction(async () => {

    if (!isHostedPlanId(plan)) throw new Error(`unknown hosted plan ${String(plan)}`);
    (await this.db.lock(`org:${organizationId}`, `world-lease:${organizationId}`));
    if (!(await this.getOrganization(organizationId))) throw new Error(`no organization ${organizationId}`);
    (await this.db.prepare('UPDATE organizations SET plan=? WHERE id=?').run(plan, organizationId));
    (await this.reconcileHostedUsageCapacity(organizationId));
    this.notifyOrganizationEntitlementsChanged(organizationId);
    return (await this.getOrganization(organizationId))!;
  
    });
  }

  private async assertOrganizationMemberCapacity(organizationId: string, userId?: string): Promise<void> {
    if (!this.hosted || (userId && (await this.organizationMembership(organizationId, userId)))) return;
    const entitlements = (await this.organizationEntitlements(organizationId));
    const count = entitlements.currentMemberCount;
    if (entitlements.memberAdmissionAllowed) return;
    if (entitlements.maxMembers == null) {
      const seats = entitlements.seatLimit ?? 0;
      throw new EntitlementError(`All ${seats} seat${seats === 1 ? ' is' : 's are'} taken. An owner can add a seat in Plan & billing.`);
    }
    if (entitlements.overMemberLimit) {
      const extra = count - entitlements.maxMembers;
      throw new EntitlementError(
        `${entitlements.planName} allows ${entitlements.maxMembers} organization user${entitlements.maxMembers === 1 ? '' : 's'}, but this organization has ${count}. Remove ${extra} member${extra === 1 ? '' : 's'} in Settings → People & authorization, or restore Team in Plan & billing, before adding another person.`,
      );
    }
    throw new EntitlementError(
      `${entitlements.planName} allows ${entitlements.maxMembers} organization user${entitlements.maxMembers === 1 ? '' : 's'}. Upgrade the plan in Plan & billing before adding another person.`,
    );
  }

  async renameOrganization(id: string, name: string): Promise<Organization> {
    return this.db.transaction(async () => {
    (await this.db.lock('account-names', `org:${id}`));

    const existing = (await this.getOrganization(id));
    if (!existing) throw new Error(`no organization ${id}`);
    const personalOwner = existing.kind === 'personal'
      ? (await this.listOrganizationMemberships(id)).find((membership) => membership.role === 'owner')?.userId
      : undefined;
    const nextName = (await this.assertOrganizationNameAvailable(name,
      { excludeOrganizationId: id, allowUserId: personalOwner }));
    assertRoutableName('organization', nextName);
    // The URL follows the name. Every slug the organization has had stays its
    // own and keeps leading to it, so a bookmark or a link in an old email
    // still opens it, and no other organization can take over that address.
    const slug = slugify(nextName) === existing.slug ? existing.slug : (await uniqueSlug(nextName, async (candidate) =>
      !!(await this.db.prepare('SELECT 1 FROM organizations WHERE slug=? AND id<>?').get(candidate, id))
      || !!(await this.db.prepare('SELECT 1 FROM organization_aliases WHERE slug=? AND organizationId<>?').get(candidate, id))));
    if (slug !== existing.slug) {
      (await this.db.prepare('INSERT OR IGNORE INTO organization_aliases (slug, organizationId, createdAt) VALUES (?, ?, ?)')
        .run(existing.slug, id, Date.now()));
      (await this.db.prepare('DELETE FROM organization_aliases WHERE slug=?').run(slug));
    }
    (await this.db.prepare('UPDATE organizations SET name = ?, slug = ? WHERE id = ?').run(nextName, slug, id));
    return { ...existing, name: nextName, slug };
  
    });
  }

  /** The slugs these organizations had before a rename, newest first, for the
   * console to resolve an old URL to the organization it now names. */
  async withPreviousSlugs(organizations: Organization[]): Promise<Organization[]> {
    if (!organizations.length) return organizations;
    const rows = (await rowsFor(this.db, 'organization_aliases', 'organizationId', organizations.map((o) => o.id)));
    rows.sort((a, b) => Number(b.createdAt) - Number(a.createdAt));
    return organizations.map((organization) => {
      const previousSlugs = rows.filter((row) => row.organizationId === organization.id).map((row) => String(row.slug));
      return previousSlugs.length ? { ...organization, previousSlugs } : organization;
    });
  }

  async listOrganizations(userId?: string): Promise<Organization[]> {
    const rows = userId
      ? (await this.db.prepare(`SELECT o.* FROM organizations o JOIN organization_memberships m
          ON m.organizationId=o.id WHERE m.userId=? ORDER BY o.createdAt`).all(userId))
      : (await this.db.prepare('SELECT * FROM organizations ORDER BY createdAt').all());
    return (rows as any[]).map(rowToOrganization);
  }

  async setOrganizationNameVisibility(id: string, visibility: Organization['nameVisibility']): Promise<Organization> {
    return this.db.transaction(async () => {

    if (visibility !== 'members' && visibility !== 'public') throw new Error('nameVisibility must be members or public');
    if (!(await this.getOrganization(id))) throw new Error('organization not found');
    (await this.db.prepare('UPDATE organizations SET nameVisibility=? WHERE id=?').run(visibility, id));
    return (await this.getOrganization(id))!;
  
    });
  }

  /** Who may browse the organization without signing in (wiki features/public-projects):
   * `publicProjects` lets its projects opt in one by one; `publicWiki` shows its wiki too. */
  async setOrganizationPublicAccess(id: string, change: { publicProjects?: boolean; publicWiki?: boolean }): Promise<Organization> {
    return this.db.transaction(async () => {
      if (!(await this.getOrganization(id))) throw new Error('organization not found');
      if (change.publicProjects !== undefined)
        (await this.db.prepare('UPDATE organizations SET publicProjects=? WHERE id=?').run(change.publicProjects ? 1 : 0, id));
      if (change.publicWiki !== undefined)
        (await this.db.prepare('UPDATE organizations SET publicWiki=? WHERE id=?').run(change.publicWiki ? 1 : 0, id));
      return (await this.getOrganization(id))!;
    });
  }

  /** A project's own opt-in to public read-only browsing; it shows only while its organization allows public projects. */
  async setProjectPublicReadOnly(id: string, publicReadOnly: boolean): Promise<Project> {
    return this.db.transaction(async () => {
      const project = await this.getProject(id);
      if (!project) throw new Error('project not found');
      // The co-ordinator project holds the organization's own work (Ask, metrics, people's attention).
      if (publicReadOnly && project.coordinator) throw new Error(`The ${CEO_PROJECT_NAME} project cannot be made public.`);
      (await this.db.prepare('UPDATE projects SET publicReadOnly=? WHERE id=?').run(publicReadOnly ? 1 : 0, id));
      return (await this.getProject(id))!;
    });
  }

  /** "Data too": a public project's data folders are public as well; nothing while the project itself is not public. */
  async setProjectPublicData(id: string, publicData: boolean): Promise<Project> {
    return this.db.transaction(async () => {
      const project = await this.getProject(id);
      if (!project) throw new Error('project not found');
      if (publicData && project.coordinator) throw new Error(`The ${CEO_PROJECT_NAME} project cannot be made public.`);
      (await this.db.prepare('UPDATE projects SET publicData=? WHERE id=?').run(publicData ? 1 : 0, id));
      return (await this.getProject(id))!;
    });
  }

  /** An organization by its slug, or a slug it had before a rename. */
  async organizationBySlug(slug: string): Promise<Organization | undefined> {
    const [row] = await this.readRows<Record<string, unknown>>('SELECT * FROM organizations WHERE slug = ?', [slug]);
    if (row) return rowToOrganization(row);
    const [alias] = await this.readRows<{ organizationId: string }>('SELECT organizationId FROM organization_aliases WHERE slug = ?', [slug]);
    return alias ? this.getOrganization(String(alias.organizationId)) : undefined;
  }

  /** Discovery deliberately returns names only, never tenant settings. */
  async organizationDirectory(userId: string, operator = false): Promise<Array<{ id: string; name: string; accessible: boolean }>> {
    const memberships = new Set((await this.listOrganizations(userId)).map((organization) => organization.id));
    return (await this.listOrganizations())
      .filter((organization) => operator || memberships.has(organization.id) || organization.nameVisibility === 'public')
      .map((organization) => ({ id: organization.id, name: organization.name, accessible: operator || memberships.has(organization.id) }));
  }

  /** The unclaimed migration placeholder is not a real namespace reservation. */
  async organizationNameReservations(): Promise<Organization[]> {
    return (await __asyncCollections.filter((await this.listOrganizations()), async (organization) => organization.id !== 'org_personal'
      || (await this.listOrganizationMemberships(organization.id)).length > 0));
  }

  /** The workspace a person's neutral `/` route opens. Existing users predate
   * this preference, so initialize them lazily to the personal workspace they
   * own; joining or creating another organization must never change it. */
  async defaultOrganization(userId: string, operator = false): Promise<Organization | undefined> {
    return this.db.transaction(async () => {
    (await this.db.lock(`account:${userId}`));

    const row = (await this.db.prepare('SELECT defaultOrganizationId FROM user_preferences WHERE userId=?').get(userId)) as any;
    const organizations = (await this.listOrganizations(operator ? undefined : userId));
    const stored = organizations.find((organization) => organization.id === row?.defaultOrganizationId);
    if (stored) return stored;
    const fallback = (await __asyncCollections.find(organizations, async (organization) => organization.kind === 'personal'
      && (await this.organizationMembership(organization.id, userId))?.role === 'owner'))
      ?? organizations.find((organization) => organization.kind === 'personal')
      ?? organizations[0];
    if (fallback) (await this.setDefaultOrganization(userId, fallback.id, operator));
    return fallback;
  
    });
  }

  async setDefaultOrganization(userId: string, organizationId: string, operator = false): Promise<Organization> {
    return this.db.transaction(async () => {
    (await this.db.lock(`account:${userId}`));

    const organization = (await this.getOrganization(organizationId));
    if (!organization || (!operator && !(await this.organizationMembership(organizationId, userId))))
      throw new Error('default organization must be one of your organizations');
    (await this.db.prepare(`INSERT INTO user_preferences (userId, defaultOrganizationId) VALUES (?, ?)
      ON CONFLICT(userId) DO UPDATE SET defaultOrganizationId=excluded.defaultOrganizationId`)
      .run(userId, organizationId));
    return organization;
  
    });
  }

  /** What a person set for the console, on every device: what they dismissed
   *  (keys such as `task-store:<projectId>`). */
  async userPreferences(userId: string): Promise<{ dismissed: string[] }> {
    const row = (await this.db.prepare('SELECT dismissed FROM user_preferences WHERE userId=?').get(userId)) as { dismissed?: string | null } | undefined;
    return { dismissed: parseJsonOptional(row?.dismissed ?? undefined) as string[] | undefined ?? [] };
  }

  /** Dismiss or bring back keys; the newest {@link MAX_DISMISSED} are kept. */
  async updateUserPreferences(userId: string, change: { dismiss?: string[]; undismiss?: string[] }): Promise<{ dismissed: string[] }> {
    return this.db.transaction(async () => {
      (await this.db.lock(`account:${userId}`));
      const { dismissed } = await this.userPreferences(userId);
      const removed = new Set([...(change.dismiss ?? []), ...(change.undismiss ?? [])]);
      const next = [...dismissed.filter((key) => !removed.has(key)), ...new Set(change.dismiss ?? [])].slice(-MAX_DISMISSED);
      (await this.db.prepare(`INSERT INTO user_preferences (userId, dismissed) VALUES (?, ?)
        ON CONFLICT(userId) DO UPDATE SET dismissed=excluded.dismissed`).run(userId, JSON.stringify(next)));
      return { dismissed: next };
    });
  }

  /** Complete, secret-redacted tenant export. The table-oriented envelope is
   * intentionally stable, apart from declared redactions: future import/migration tools can retain
   * records they do not yet understand without flattening the task model. */
  async exportOrganization(organizationId: string): Promise<Record<string, unknown>> {
    const includeTiming = (await this.getSettings('global', 'timing'))?.enabled === true;
    const organization = (await this.getOrganization(organizationId));
    if (!organization) throw new Error('organization not found');
    const projectIds = ((await this.db.prepare('SELECT id FROM projects WHERE organizationId=?').all(organizationId)) as any[]).map((r) => String(r.id));
    const taskIds = (await rowsFor(this.db, 'tasks', 'projectId', projectIds)).map((r) => String(r.id));
    const teamIds = ((await this.db.prepare('SELECT id FROM teams WHERE organizationId=?').all(organizationId)) as any[]).map((r) => String(r.id));
    const repositoryIds = ((await this.db.prepare('SELECT id FROM repositories WHERE organizationId=?').all(organizationId)) as any[]).map((r) => String(r.id));
    const executionIds = ((await this.db.prepare('SELECT id FROM executions WHERE organizationId=?').all(organizationId)) as any[]).map((r) => String(r.id));
    const inboxIds = ((await this.db.prepare('SELECT id FROM inbox WHERE organizationId=?').all(organizationId)) as any[]).map((r) => String(r.id));
    const intentIds = (await rowsFor(this.db, 'tasks', 'projectId', projectIds)).map((r) => String(r.intentId)).filter(Boolean);
    const identityPolicy = (await this.getOrganizationIdentityPolicy(organizationId));
    const projectSettingKeys = [
      `organization:${organizationId}`, `quick:organization:${organizationId}`,
      ...projectIds, ...projectIds.map((id) => `quick:${id}`),
    ];
    const tables: Record<string, unknown[]> = {
      organization_memberships: (await selectRows(this.db, 'organization_memberships', 'organizationId=?', [organizationId])),
      organization_invitations: (await selectRows(this.db, 'organization_invitations', 'organizationId=?', [organizationId]))
        .map(({ tokenHash: _secret, ...row }) => row),
      teams: (await selectRows(this.db, 'teams', 'organizationId=?', [organizationId])),
      team_memberships: (await rowsFor(this.db, 'team_memberships', 'teamId', teamIds)),
      team_aliases: (await rowsFor(this.db, 'team_aliases', 'teamId', teamIds)),
      organization_aliases: (await selectRows(this.db, 'organization_aliases', 'organizationId=?', [organizationId])),
      projects: (await rowsFor(this.db, 'projects', 'id', projectIds)),
      resource_attachments: (await rowsFor(this.db, 'resource_attachments', 'projectId', projectIds))
        .map(({ credentialHandles: _handles, ...row }) => ({ ...row, credentialHandles: '[]' })),
      resource_revisions: (await rowsFor(this.db, 'resource_revisions', 'attachmentId',
        (await rowsFor(this.db, 'resource_attachments', 'projectId', projectIds)).map((row) => String(row.id))))
        .map(({ sealedRef: _sealedRef, ...row }) => row),
      resource_leases: (await rowsFor(this.db, 'resource_leases', 'taskId', taskIds))
        .map(({ sealedDriverRef: _sealed, ...row }) => row),
      resource_candidates: (await rowsFor(this.db, 'resource_candidates', 'taskId', taskIds))
        .map(({ vaultItemId: _item, vaultField: _field, ...row }) => row),
      storage_locations: (await selectRows(this.db, 'storage_locations', 'organizationId=?', [organizationId]))
        .map(({ credentialHandle: _credential, ...row }) => ({ ...row, credentialHandle: null })),
      project_memberships: (await rowsFor(this.db, 'project_memberships', 'projectId', projectIds)),
      task_lists: (await rowsFor(this.db, 'task_lists', 'projectId', projectIds)),
      tasks: (await rowsFor(this.db, 'tasks', 'projectId', projectIds)),
      task_intents: (await rowsFor(this.db, 'task_intents', 'id', intentIds)),
      task_subscribers: (await rowsFor(this.db, 'task_subscribers', 'taskId', taskIds)),
      task_confirmation: (await rowsFor(this.db, 'task_confirmation', 'taskId', taskIds)),
      confirmation_votes: (await rowsFor(this.db, 'confirmation_votes', 'taskId', taskIds)),
      collaboration_requests: [
        ...new Map([
          ...(await rowsFor(this.db, 'collaboration_requests', 'requesterTaskId', taskIds)),
          ...(await rowsFor(this.db, 'collaboration_requests', 'targetTaskId', taskIds)),
        ].map((row) => [String(row.id), row])).values(),
      ],
      events: (await rowsFor(this.db, 'events', 'taskId', taskIds)).filter(row => includeTiming || row.type !== 'timing'),
      tags: (await rowsFor(this.db, 'tags', 'projectId', projectIds)),
      task_tags: (await rowsFor(this.db, 'task_tags', 'taskId', taskIds)),
      task_todos: (await rowsFor(this.db, 'task_todos', 'taskId', taskIds)),
      task_status_seen: (await rowsFor(this.db, 'task_status_seen', 'taskId', taskIds)),
      task_bookmarks: (await rowsFor(this.db, 'task_bookmarks', 'taskId', taskIds)),
      // Files' own history and bookmarks (wiki planned/files-drive D2, D8); opened files are a person's, not the organization's.
      file_activity: (await rowsFor(this.db, 'file_activity', 'projectId', projectIds)),
      file_bookmarks: (await rowsFor(this.db, 'file_bookmarks', 'projectId', projectIds)),
      // Who files are shared with (links are secrets, left out like other credentials).
      file_grants: (await rowsFor(this.db, 'file_grants', 'projectId', projectIds)),
      file_trash_exits: (await rowsFor(this.db, 'file_trash_exits', 'projectId', projectIds)),
      file_trash_emptied: (await rowsFor(this.db, 'file_trash_emptied', 'projectId', projectIds)),
      saved_views: [...(await rowsFor(this.db, 'saved_views', 'projectId', projectIds)),
        ...(await selectRows(this.db, 'saved_views', "organizationId=? AND projectId=''", [organizationId]))],
      task_templates: (await selectRows(this.db, 'task_templates', 'organizationId=?', [organizationId])),
      git_connections: (await selectRows(this.db, 'git_connections', 'organizationId=?', [organizationId])),
      repositories: (await rowsFor(this.db, 'repositories', 'id', repositoryIds)),
      project_repositories: (await rowsFor(this.db, 'project_repositories', 'projectId', projectIds)),
      project_wikis: (await rowsFor(this.db, 'project_wikis', 'projectId', projectIds)),
      organization_wiki_versions: (await selectRows(this.db, 'organization_wiki_versions', 'organizationId=?', [organizationId])),
      // Public key IDs make external cleanup auditable; credential-broker handles
      // and private material never belong in an export.
      repository_deploy_keys: (await rowsFor(this.db, 'repository_deploy_keys', 'repositoryId', repositoryIds))
        .map(({ cloneHandle: _clone, writeHandle: _write, ...row }) => row),
      world_instances: (await rowsFor(this.db, 'world_instances', 'worldId', taskIds))
        .map(({ handle, ...row }) => ({ ...row, handle: redactWorldHandle(handle) })),
      world_checkpoints: (await rowsFor(this.db, 'world_checkpoints', 'projectId', projectIds)),
      runner_pools: (await selectRows(this.db, 'runner_pools', 'organizationId=?', [organizationId])),
      world_provider_connections: (await selectRows(this.db, 'world_provider_connections', 'organizationId=?', [organizationId]))
        .map(({ credentialHandle: _credential, ...row }) => row),
      world_leases: (await selectRows(this.db, 'world_leases', 'organizationId=?', [organizationId])),
      usage_events: (await selectRows(this.db, 'usage_events', 'organizationId=?', [organizationId])),
      usage_admissions: (await selectRows(this.db, 'usage_admissions', 'organizationId=?', [organizationId])),
      promoted_artifacts: (await selectRows(this.db, 'promoted_artifacts', 'organizationId=?', [organizationId])),
      conversation_exports: (await selectRows(this.db, 'conversation_exports', 'organizationId=?', [organizationId])),
      agent_history_archives: (await selectRows(this.db, 'agent_history_archives', 'organizationId=?', [organizationId])),
      resource_repository_files: (await selectRows(this.db, 'resource_repository_files', 'organizationId=?', [organizationId]))
        .map(({ content: _lock, ...row }) => row),
      hosted_repositories: (await selectRows(this.db, 'hosted_repositories', 'organizationId=?', [organizationId])),
      executions: (await selectRows(this.db, 'executions', 'organizationId=?', [organizationId])),
      execution_frames: (await rowsFor(this.db, 'execution_frames', 'executionId', executionIds)),
      preview_leases: (await selectRows(this.db, 'preview_leases', 'organizationId=?', [organizationId]))
        .map(({ tokenHash: _secret, ...row }) => row),
      inbox: (await selectRows(this.db, 'inbox', 'organizationId=?', [organizationId])),
      delivery_preferences: (await selectRows(this.db, 'delivery_preferences', 'organizationId=?', [organizationId])),
      delivery_outbox: (await rowsFor(this.db, 'delivery_outbox', 'inboxId', inboxIds)),
      settings: (await rowsFor(this.db, 'settings', 'scopeKey', projectSettingKeys)),
      cards: (await rowsFor(this.db, 'cards', 'scopeId', [organizationId, ...projectIds])),
      payment_connections: (await selectRows(this.db, 'payment_connections', 'organizationId=?', [organizationId])),
      payment_spend_requests: (await selectRows(this.db, 'payment_spend_requests', 'organizationId=?', [organizationId])),
      payment_transactions: (await selectRows(this.db, 'payment_transactions', 'organizationId=?', [organizationId])),
      payment_events: (await selectRows(this.db, 'payment_events', 'organizationId=?', [organizationId])),
      project_events: (await selectRows(this.db, 'project_events', 'organizationId=?', [organizationId])),
      keyed_runs: (await selectRows(this.db, 'keyed_runs', 'organizationId=?', [organizationId])),
      task_follows: (await rowsFor(this.db, 'task_follows', 'projectId', projectIds)),
      automation_templates: (await selectRows(this.db, 'automation_templates', 'organizationId=?', [organizationId])),
      project_event_claims: (await rowsFor(this.db, 'project_event_claims', 'eventId',
        ((await this.db.prepare('SELECT id FROM project_events WHERE organizationId=?').all(organizationId)) as Array<{ id: unknown }>).map((r) => String(r.id)))),
      subscription_gifts: (await selectRows(this.db, 'subscription_gifts', 'organizationId=?', [organizationId])),
      storage_pack_gifts: (await selectRows(this.db, 'storage_pack_gifts', 'organizationId=?', [organizationId])),
      compute_pack_gifts: (await selectRows(this.db, 'compute_pack_gifts', 'organizationId=?', [organizationId])),
      // Prepaid credit: packs bought and gifted, and what each month drew from them.
      compute_topups: (await selectRows(this.db, 'compute_topups', 'organizationId=?', [organizationId])),
      compute_credit_months: (await selectRows(this.db, 'compute_credit_months', 'organizationId=?', [organizationId])),
      compute_credit_draws: (await selectRows(this.db, 'compute_credit_draws', 'organizationId=?', [organizationId])),
      compute_price_changes: (await selectRows(this.db, 'compute_price_changes', 'organizationId=?', [organizationId])),
      subscription_billing_accounts: (await selectRows(this.db, 'subscription_billing_accounts', 'organizationId=?', [organizationId])),
      subscription_billing_checkouts: (await selectRows(this.db, 'subscription_billing_checkouts', 'organizationId=?', [organizationId])),
      subscription_billing_locks: (await selectRows(this.db, 'subscription_billing_locks', 'organizationId=?', [organizationId])),
      policy_acceptances: (await selectRows(this.db, 'policy_acceptances', 'organizationId=?', [organizationId])),
      authorization_profiles: (await rowsFor(this.db, 'authorization_profiles', 'scopeKey', [`organization:${organizationId}`, ...projectIds.map((id) => `project:${id}`)])),
      principal_grants: (await rowsFor(this.db, 'principal_grants', 'scopeKey', [`organization:${organizationId}`, ...projectIds.map((id) => `project:${id}`)])),
      audit_log: (await rowsFor(this.db, 'audit_log', 'scopeKey', [`organization:${organizationId}`, ...projectIds.map((id) => `project:${id}`)])),
      attachment_scopes: (await rowsFor(this.db, 'attachment_scopes', 'projectId', projectIds)),
    };
    return {
      format: 'karmax-organization-export',
      version: 1,
      exportedAt: new Date().toISOString(),
      security: {
        secretsIncluded: false,
        omitted: ['password hashes', 'session and API tokens', 'OAuth tokens and state',
          'credential values and handles', 'SCIM tokens', 'preview tokens',
          ...(!includeTiming ? ['response timing (installation disabled)'] : [])],
      },
      organization,
      executionPolicy: (await this.getOrganizationExecutionPolicy(organizationId)),
      usagePolicy: (await this.getOrganizationUsagePolicy(organizationId)),
      identityPolicy: { ...identityPolicy, scimTokenId: undefined },
      tables,
    };
  }

  /** A user-centered portability export. Unlike an organization export, this
   * follows only records that name the person directly: membership/access rows,
   * their tasks and notifications, and their own authorization history. It must
   * never become a shortcut for downloading every organization they belong to. */
  async exportUserData(userId: string, email?: string): Promise<Record<string, unknown>> {
    const includeTiming = (await this.getSettings('global', 'timing'))?.enabled === true;
    const principalId = `user:${userId}`;
    const memberships = (await selectRows(this.db, 'organization_memberships', 'userId=?', [userId]));
    const invitations = email
      ? (await selectRows(this.db, 'organization_invitations', 'lower(email)=lower(?) OR invitedBy IN (?,?)', [email, userId, principalId]))
      : (await selectRows(this.db, 'organization_invitations', 'invitedBy IN (?,?)', [userId, principalId]));
    const inbox = (await selectRows(this.db, 'inbox', 'userId=?', [userId]));
    const teamMemberships = (await selectRows(this.db, 'team_memberships', 'userId=?', [userId]));
    const teams = (await rowsFor(this.db, 'teams', 'id', teamMemberships.map((row) => String(row.teamId))));
    const projectMemberships = (await selectRows(this.db, 'project_memberships', 'principalKey=?', [principalId]));
    const wikiEdits = (await selectRows(this.db, 'organization_wiki_versions', 'principal IN (?,?)', [userId, principalId]));
    const previewLeases = (await selectRows(this.db, 'preview_leases', 'createdBy IN (?,?)', [userId, principalId]))
      .map(({ tokenHash: _tokenHash, ...row }) => row);
    const spendRequests = (await selectRows(this.db, 'payment_spend_requests', 'resolvedBy IN (?,?)', [userId, principalId]));
    const subscribedTaskIds = (await selectRows(this.db, 'task_subscribers', 'principalKey=?', [principalId]))
      .map((row) => String(row.taskId));
    const votes = (await selectRows(this.db, 'confirmation_votes', 'userId=?', [userId]));
    const directTaskIds = ((await this.db.prepare(`SELECT id FROM tasks WHERE
      (json_extract(createdBy, '$.kind')='user' AND json_extract(createdBy, '$.userId')=?) OR
      (json_extract(assignee, '$.kind')='user' AND json_extract(assignee, '$.userId')=?) OR
      (json_extract(delegate, '$.kind')='user' AND json_extract(delegate, '$.userId')=?)`).all(userId, userId, userId)) as any[])
      .map((row) => String(row.id));
    const taskIds = [...new Set([
      ...directTaskIds,
      ...subscribedTaskIds,
      ...votes.map((row) => String(row.taskId)),
      ...inbox.map((row) => String(row.taskId)),
    ])];
    const tasks = (await __asyncCollections.map(taskIds, async (id) => (await this.getTask(id)))).filter(Boolean) as TaskRecord[];
    const projectIds = [...new Set([
      ...tasks.map((task) => task.projectId),
      ...projectMemberships.map((row) => String(row.projectId)),
    ])];
    const projects = (await rowsFor(this.db, 'projects', 'id', projectIds));
    const projectById = new Map(projects.map((project) => [String(project.id), rowToProject(project)]));
    const organizationIds = [...new Set([
      ...memberships.map((row) => String(row.organizationId)),
      ...invitations.map((row) => String(row.organizationId)),
      ...teams.map((row) => String(row.organizationId)),
      ...projects.map((row) => String(row.organizationId)),
      ...inbox.map((row) => String(row.organizationId)),
      ...wikiEdits.map((row) => String(row.organizationId)),
      ...previewLeases.map((row) => String(row.organizationId)),
      ...spendRequests.map((row) => String(row.organizationId)),
    ])];
    const organizations = (await __asyncCollections.map(organizationIds, async (organizationId) => {
      const organization = (await this.getOrganization(organizationId));
      if (!organization) return undefined;
      const organizationProjectIds = new Set(projects
        .filter((project) => project.organizationId === organizationId).map((project) => String(project.id)));
      const organizationInbox = inbox.filter((row) => row.organizationId === organizationId);
      const deliveryRow = (await this.db.prepare('SELECT json FROM delivery_preferences WHERE userId=? AND organizationId=?')
        .get(userId, organizationId)) as any;
      return {
        organization,
        membership: memberships.find((row) => row.organizationId === organizationId) ?? null,
        invitations: invitations.filter((row) => row.organizationId === organizationId)
          .map(({ tokenHash: _tokenHash, ...row }) => row),
        teams: teamMemberships.flatMap((membership) => {
          const team = teams.find((candidate) => candidate.id === membership.teamId
            && candidate.organizationId === organizationId);
          return team ? [{ team: rowToTeam(team), membership }] : [];
        }),
        projectMemberships: projectMemberships.flatMap((membership) => {
          const project = projectById.get(String(membership.projectId));
          if (!project || project.organizationId !== organizationId) return [];
          return [{ project, membership: {
            projectId: membership.projectId,
            principal: parseJsonOptional<PrincipalRef>(membership.principal),
            role: membership.role,
            joinedAt: membership.joinedAt,
          } }];
        }),
        tasks: (await __asyncCollections.map(tasks.filter((task) => organizationProjectIds.has(task.projectId))
          .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id)), async (task) => ({
            project: projectById.get(task.projectId),
            task,
            events: (await this.eventsSince(task.id, 0, undefined, !includeTiming)),
            inbox: organizationInbox.filter((row) => row.taskId === task.id).map(rowToInbox),
            confirmationVotes: votes.filter((row) => row.taskId === task.id),
          }))),
        inbox: organizationInbox.map(rowToInbox),
        deliveryOutbox: (await rowsFor(this.db, 'delivery_outbox', 'inboxId',
          organizationInbox.map((row) => String(row.id)))),
        deliveryPreferences: deliveryRow ? JSON.parse(deliveryRow.json) : null,
        activity: {
          wikiEdits: wikiEdits.filter((row) => row.organizationId === organizationId),
          previews: previewLeases.filter((row) => row.organizationId === organizationId),
          spendDecisions: (await __asyncCollections.map(spendRequests.filter((row) => row.organizationId === organizationId), async (request) => ({
            request,
            transactions: (await selectRows(this.db, 'payment_transactions', 'spendRequestId=?', [request.id])),
          }))),
        },
      };
    })).filter(Boolean);
    const auditLog = (await selectRows(this.db, 'audit_log', 'principalId=?', [principalId]))
      .map((row) => ({ ...row, detail: parseJsonOptional(row.detail) ?? {} }));
    return {
      format: 'karmax-user-export',
      version: 1,
      exportedAt: new Date().toISOString(),
      // Export the stored preference without revalidating it under a member-only
      // scope: an operator may have selected an organization they do not belong to.
      preferences: { defaultOrganizationId: ((await this.db.prepare('SELECT defaultOrganizationId FROM user_preferences WHERE userId=?')
        .get(userId)) as { defaultOrganizationId: string } | undefined)?.defaultOrganizationId ?? (await this.defaultOrganization(userId))?.id ?? null,
        ...(await this.userPreferences(userId)) },
      // The devices receiving push, without their endpoint and keys (credentials, like tokens).
      pushDevices: (await this.listPushSubscriptions(userId)).map(({ id, kind, label, createdAt, lastPushedAt }) => ({ id, kind, label, createdAt, lastPushedAt })),
      // Their own payment cards (never the card details, which stay in the vault).
      paymentCards: await this.listUserCards(userId),
      // Their browsing relay (wiki features/browsing-relay): who it serves, the hosts tasks reached through it, asks for it.
      browsingRelay: await (await import('../platform/relays.js')).relayData(this, userId),
      security: {
        secretsIncluded: false,
        omitted: ['password hashes', 'session tokens', 'OAuth tokens and state', 'credential values and handles',
          ...(!includeTiming ? ['response timing (installation disabled)'] : [])],
      },
      organizations,
      authorization: {
        grants: (await this.listPrincipalGrants(principalId)),
        auditLog,
      },
    };
  }

  async projectResources(projectId: string): Promise<{ worlds: WorldHandleRef[]; objectKeys: string[];
    attachmentIds: string[]; leases: Array<{ id: string; provider: string }> }> {
    const taskIds = ((await this.db.prepare('SELECT id FROM tasks WHERE projectId=?').all(projectId)) as any[]).map((r) => String(r.id));
    const worlds: WorldHandleRef[] = [];
    for (const row of (await rowsFor(this.db, 'world_instances', 'worldId', taskIds))) {
      // A hibernated world's machine and disk were deleted when it hibernated:
      // only its checkpoint is left, which the checkpoints list below covers.
      if (row.state === 'released' || row.state === 'hibernated') continue;
      try { worlds.push(JSON.parse(row.handle) as WorldHandleRef); } catch {}
    }
    const objectKeys = new Set<string>();
    for (const row of (await this.db.prepare('SELECT manifest FROM world_checkpoints WHERE projectId=?').all(projectId)) as any[]) {
      // Chunked checkpoints are released through WorldCheckpointService.deleteProject.
      try { const checkpoint = JSON.parse(row.manifest) as WorldCheckpoint; if (checkpoint.filesystemDelta?.objectKey && checkpoint.filesystemDelta.format !== 2) objectKeys.add(checkpoint.filesystemDelta.objectKey); } catch {}
    }
    for (const row of (await this.db.prepare('SELECT objectKey FROM promoted_artifacts WHERE projectId=?').all(projectId)) as any[])
      objectKeys.add(String(row.objectKey));
    for (const row of (await this.db.prepare('SELECT objectKey FROM conversation_exports WHERE projectId=?').all(projectId)) as Array<{ objectKey: string }>)
      objectKeys.add(String(row.objectKey));
    const attachmentIds = ((await this.db.prepare('SELECT attachmentId FROM attachment_scopes WHERE projectId=?').all(projectId)) as any[])
      .map((row) => String(row.attachmentId));
    const leases = ((await this.db.prepare(`SELECT l.id, COALESCE(p.provider, 'unknown') provider
      FROM world_leases l LEFT JOIN runner_pools p ON p.id=l.runnerPoolId
      WHERE l.projectId=? AND l.state!='released'`).all(projectId)) as any[])
      .map((row) => ({ id: String(row.id), provider: String(row.provider) }));
    return { worlds, objectKeys: [...objectKeys], attachmentIds, leases };
  }

  /** The task worlds an organization's own `provider` account still runs: of
   * each world only its current generation (as currentWorld reads it; an older,
   * superseded one has no machine left), unless released or hibernated, and not
   * one made on managed compute, which stays on the installation's account. */
  async worldsOnOwnConnection(organizationId: string, provider: string): Promise<WorldHandleRef[]> {
    const taskIds = ((await this.db.prepare('SELECT t.id FROM tasks t JOIN projects p ON p.id=t.projectId WHERE p.organizationId=?')
      .all(organizationId)) as any[]).map((r) => String(r.id));
    const current = new Map<string, { generation: number; state: string; handle: string }>();
    for (const row of (await rowsFor(this.db, 'world_instances', 'worldId', taskIds))) {
      if (row.state === 'superseded') continue;
      const seen = current.get(row.worldId);
      if (!seen || Number(row.generation) > seen.generation)
        current.set(row.worldId, { generation: Number(row.generation), state: String(row.state), handle: String(row.handle) });
    }
    const worlds: WorldHandleRef[] = [];
    for (const row of current.values()) {
      if (row.state === 'released' || row.state === 'hibernated') continue;
      let handle: WorldHandleRef;
      try { handle = JSON.parse(row.handle) as WorldHandleRef; } catch { continue; }
      if ((handle.provider ?? handle.kind) === provider && handle.meta?.funding !== 'managed') worlds.push(handle);
    }
    return worlds;
  }

  async organizationResources(organizationId: string): Promise<{ worlds: WorldHandleRef[]; objectKeys: string[];
    attachmentIds: string[]; leases: Array<{ id: string; provider: string }> }> {
    const projectIds = ((await this.db.prepare('SELECT id FROM projects WHERE organizationId=?').all(organizationId)) as any[]).map((r) => String(r.id));
    const worlds: WorldHandleRef[] = [];
    const objectKeys = new Set<string>();
    const attachmentIds = new Set<string>();
    const leases = new Map<string, { id: string; provider: string }>();
    for (const projectId of projectIds) {
      const resources = (await this.projectResources(projectId));
      worlds.push(...resources.worlds);
      for (const key of resources.objectKeys) objectKeys.add(key);
      for (const id of resources.attachmentIds) attachmentIds.add(id);
      for (const lease of resources.leases) leases.set(lease.id, lease);
    }
    return { worlds, objectKeys: [...objectKeys], attachmentIds: [...attachmentIds], leases: [...leases.values()] };
  }

  /** Metadata deletion is one transaction and is called only after the gateway
   * has terminated workflows and removed provider/object/Git resources. */
  async deleteOrganization(organizationId: string): Promise<void> {
    return this.db.transaction(async () => {

    if (organizationId === 'org_personal') throw new Error('the installation personal organization cannot be deleted');
    // Organization children are created under its lock; project children hold
    // their project row FOR KEY SHARE.
    (await this.lockOrganization(organizationId));
    if (this.db.dialect === 'postgres')
      (await this.db.prepare('SELECT id FROM projects WHERE organizationId=? ORDER BY id FOR UPDATE').all(organizationId));
    if (!(await this.getOrganization(organizationId))) throw new Error('organization not found');
    const projectIds = ((await this.db.prepare('SELECT id FROM projects WHERE organizationId=?').all(organizationId)) as any[]).map((r) => String(r.id));
    const tasks = (await rowsFor(this.db, 'tasks', 'projectId', projectIds));
    const taskIds = tasks.map((r) => String(r.id));
    const intentIds = tasks.map((r) => String(r.intentId)).filter(Boolean);
    const teamIds = ((await this.db.prepare('SELECT id FROM teams WHERE organizationId=?').all(organizationId)) as any[]).map((r) => String(r.id));
    const repositoryIds = ((await this.db.prepare('SELECT id FROM repositories WHERE organizationId=?').all(organizationId)) as any[]).map((r) => String(r.id));
    const executionIds = ((await this.db.prepare('SELECT id FROM executions WHERE organizationId=?').all(organizationId)) as any[]).map((r) => String(r.id));
    const inboxIds = ((await this.db.prepare('SELECT id FROM inbox WHERE organizationId=?').all(organizationId)) as any[]).map((r) => String(r.id));
    const scopeKeys = [`organization:${organizationId}`, ...projectIds.map((id) => `project:${id}`)];
    const projectSettingKeys = [
      `organization:${organizationId}`, `quick:organization:${organizationId}`,
      ...projectIds, ...projectIds.map((id) => `quick:${id}`),
    ];
    (await this.db.exec('BEGIN IMMEDIATE'));
    try {
      (await this.revokeScopedTokens({ organizationId }));
      (await this.revokeHumanDelegations({ organizationId }));
      for (const projectId of projectIds) (await this.revokeScopedTokens({ projectId }));
      (await deleteRows(this.db, 'delivery_outbox', 'inboxId', inboxIds));
      (await deleteRows(this.db, 'execution_frames', 'executionId', executionIds));
      (await deleteRows(this.db, 'team_memberships', 'teamId', teamIds));
      (await deleteRows(this.db, 'team_aliases', 'teamId', teamIds));
      (await this.db.prepare('DELETE FROM organization_aliases WHERE organizationId=?').run(organizationId));
      (await deleteRows(this.db, 'repository_deploy_keys', 'repositoryId', repositoryIds));
      (await deleteRows(this.db, 'task_subscribers', 'taskId', taskIds));
      (await deleteRows(this.db, 'task_confirmation', 'taskId', taskIds));
      (await deleteRows(this.db, 'confirmation_votes', 'taskId', taskIds));
      (await deleteRows(this.db, 'task_tags', 'taskId', taskIds));
      (await deleteRows(this.db, 'task_todos', 'taskId', taskIds));
      (await deleteRows(this.db, 'task_status_seen', 'taskId', taskIds));
      (await deleteRows(this.db, 'task_needs', 'taskId', taskIds));
      (await deleteRows(this.db, 'task_bookmarks', 'taskId', taskIds));
      for (const table of FILE_ACTIVITY_TABLE_NAMES) (await deleteRows(this.db, table, 'projectId', projectIds));
      for (const table of [...FILE_SHARE_TABLE_NAMES, ...FILE_TRASH_TABLE_NAMES, ...FILE_EVENT_TABLE_NAMES, ...DAV_TABLE_NAMES]) (await deleteRows(this.db, table, 'projectId', projectIds));
      for (const projectId of projectIds) { await deleteProjectFileUploads(this.db, projectId); await deleteProjectLinkUploads(this.db, projectId); await deleteProjectFileImports(this.db, projectId); }
      await deleteProjectSearchRows(this.db, projectIds);
      // Its derived files' records; their objects are then unreferenced, and the reconciliation removes them.
      await deleteOrganizationDerivatives(this.db, organizationId);
      (await deleteRows(this.db, 'collaboration_requests', 'requesterTaskId', taskIds));
      (await deleteRows(this.db, 'collaboration_requests', 'targetTaskId', taskIds));
      (await deleteRows(this.db, 'events', 'taskId', taskIds));
      for (const table of [...AGENT_STEP_TABLE_NAMES, ...ATTENTION_TABLE_NAMES, ...METRIC_TASK_TABLE_NAMES]) (await deleteRows(this.db, table, 'taskId', taskIds));
      (await this.db.prepare('DELETE FROM metric_days WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM metric_incidents WHERE organizationId=?').run(organizationId));
      (await deleteRows(this.db, WORLD_USAGE_TABLE, 'taskId', taskIds));
      for (const table of TASK_HISTORY_TABLE_NAMES) (await deleteRows(this.db, table, 'taskId', taskIds));
      (await deleteRows(this.db, 'world_instances', 'worldId', taskIds));
      (await deleteRows(this.db, 'task_intents', 'id', intentIds));
      (await deleteRows(this.db, 'settings', 'scopeKey', projectSettingKeys));
      for (const table of READY_IMAGE_TABLE_NAMES) (await deleteRows(this.db, table, 'projectId', projectIds));
      (await deleteRows(this.db, 'cards', 'scopeId', [organizationId, ...projectIds]));
      (await this.db.prepare('DELETE FROM project_event_claims WHERE eventId IN (SELECT id FROM project_events WHERE organizationId=?)').run(organizationId));
      (await this.db.prepare('DELETE FROM project_events WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM keyed_runs WHERE organizationId=?').run(organizationId));
      (await deleteRows(this.db, 'task_follows', 'projectId', projectIds));
      (await this.db.prepare('DELETE FROM automation_templates WHERE organizationId=?').run(organizationId));
      (await this.db.prepare(`DELETE FROM kv WHERE k LIKE 'incoming-webhook:%'
        AND (CASE WHEN k LIKE 'incoming-webhook:%' THEN json_extract(v, '$.organizationId') END)=?`).run(organizationId));
      (await this.db.prepare(`DELETE FROM kv WHERE k LIKE 'chat-link%'
        AND (CASE WHEN k LIKE 'chat-link%' THEN json_extract(v, '$.organizationId') END)=?`).run(organizationId));
      (await this.db.prepare('DELETE FROM payment_events WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM payment_transactions WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM payment_spend_requests WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM payment_oauth_states WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM payment_connections WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM subscription_billing_requests WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM subscription_gifts WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM storage_pack_gifts WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM compute_pack_gifts WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM compute_price_changes WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM subscription_billing_accounts WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM subscription_billing_checkouts WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM subscription_billing_locks WHERE organizationId=?').run(organizationId));
      (await deleteRows(this.db, 'authorization_profiles', 'scopeKey', scopeKeys));
      (await deleteRows(this.db, 'principal_grants', 'scopeKey', scopeKeys));
      (await deleteRows(this.db, 'audit_log', 'scopeKey', scopeKeys));
      (await deleteRows(this.db, 'attachment_scopes', 'projectId', projectIds));
      (await this.deletePermissionRequestKv(organizationId, taskIds));
      (await this.deleteProjectKv(projectIds, taskIds));
      for (const table of ['project_memberships', 'project_repositories', 'project_wikis', 'task_lists', 'tags', 'saved_views', 'world_checkpoints'] as const)
        (await deleteRows(this.db, table, 'projectId', projectIds));
      (await this.db.prepare("DELETE FROM saved_views WHERE organizationId=? AND projectId=''").run(organizationId));
      (await this.db.prepare('DELETE FROM task_templates WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM preview_leases WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM executions WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM promoted_artifacts WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM conversation_exports WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM agent_history_archives WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM usage_events WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM usage_admissions WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM world_leases WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM runner_pools WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM world_provider_connections WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM resource_snapshot_chunks WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM resource_repository_files WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM resource_repository_usage WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM hosted_repositories WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM storage_upload_reservations WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM storage_locations WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM delivery_preferences WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM inbox WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM organization_identity_policy WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM organization_invitations WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM organization_memberships WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM organization_wiki_versions WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM git_connections WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM github_install_states WHERE organizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM kv WHERE k=?').run(`organization-execution:${organizationId}`));
      (await this.db.prepare('DELETE FROM kv WHERE k=?').run(`authorization:requests:${organizationId}`));
      (await this.db.prepare('DELETE FROM kv WHERE k=?').run(`avatars:organization:${organizationId}`));
      (await this.db.prepare('DELETE FROM kv WHERE k=?').run(`conversation-sharing:organization:${organizationId}`));
      (await this.db.prepare('DELETE FROM kv WHERE k=?').run(`early-access:organization:${organizationId}`));
      (await this.db.prepare('DELETE FROM kv WHERE k=?').run(`organization-usage-policy:${organizationId}`));
      (await this.db.prepare('DELETE FROM kv WHERE k IN (?, ?, ?)').run(
        `credpolicy:organization:${organizationId}`,
        `git:profiles:${organizationId}`,
        `git:default-profile:${organizationId}`,
      ));
      (await deleteRows(this.db, 'repositories', 'id', repositoryIds));
      (await deleteRows(this.db, 'teams', 'id', teamIds));
      (await deleteRows(this.db, 'tasks', 'id', taskIds));
      (await deleteRows(this.db, 'projects', 'id', projectIds));
      (await this.db.prepare('UPDATE user_preferences SET defaultOrganizationId=NULL WHERE defaultOrganizationId=?').run(organizationId));
      (await this.db.prepare('DELETE FROM organizations WHERE id=?').run(organizationId));
      (await this.db.exec('COMMIT'));
    } catch (error) {
      (await this.db.exec('ROLLBACK'));
      throw error;
    }
  
    });
  }

  /** Claim the migration-created personal tenant for the installation owner. */
  async claimPersonalOrganization(userId: string, name?: string): Promise<Organization> {
    return this.db.transaction(async () => {
    (await this.db.lock('account-names', `account:${userId}`, 'org:org_personal'));

    const organization = (await this.getOrganization('org_personal'))!;
    (await this.setOrganizationMembership(organization.id, userId, 'owner'));
    if (!(await this.db.prepare('SELECT 1 FROM user_preferences WHERE userId=? AND defaultOrganizationId IS NOT NULL').get(userId)))
      (await this.setDefaultOrganization(userId, organization.id));
    if (name && organization.name === 'Personal') {
      const next = (await this.assertOrganizationNameAvailable(name,
        { excludeOrganizationId: organization.id, allowUserId: userId }));
      (await this.db.prepare('UPDATE organizations SET name = ? WHERE id = ?').run(next, organization.id));
      return { ...organization, name: next };
    }
    return organization;
  
    });
  }

  /**
   * Boot migration for personal tenants created by the old "Name's workspace"
   * convention. Only recognizable generated labels are changed, so a person who
   * deliberately renamed their personal organization keeps that choice. All
   * updates are one transaction: a pre-existing namespace collision fails the
   * candidate boot without leaving a half-migrated deployment database.
   */
  async migratePersonalOrganizationNames(users: Array<{ id: string; name: string }>): Promise<number> {
    return this.db.transaction(async () => {
    (await this.db.lock('account-names'));

    const names = new Map(users.map((user) => [user.id, user.name.trim()]));
    const rows = (await this.db.prepare(`SELECT o.id, o.name, m.userId
      FROM organizations o
      JOIN organization_memberships m ON m.organizationId=o.id AND m.role='owner'
      WHERE o.kind='personal'
        AND m.userId = (SELECT firstOwner.userId FROM organization_memberships firstOwner
          WHERE firstOwner.organizationId=o.id AND firstOwner.role='owner'
          ORDER BY firstOwner.joinedAt, firstOwner.userId LIMIT 1)
      ORDER BY o.createdAt, m.joinedAt`).all()) as Array<{ id: string; name: string; userId: string }>;
    let changed = 0;
    (await this.db.exec('BEGIN IMMEDIATE'));
    try {
      for (const row of rows) {
        const userName = names.get(row.userId);
        if (!userName || row.name === userName) continue;
        if (!row.name.endsWith("'s workspace") && row.name !== 'Personal workspace') continue;
        const next = (await this.assertOrganizationNameAvailable(userName,
          { excludeOrganizationId: row.id, allowUserId: row.userId, existingName: true }));
        (await this.db.prepare('UPDATE organizations SET name=? WHERE id=?').run(next, row.id));
        changed++;
      }
      (await this.validateAccountNameNamespace(users));
      (await this.db.exec('COMMIT'));
      return changed;
    } catch (error) {
      (await this.db.exec('ROLLBACK'));
      throw error;
    }
  
    });
  }

  private async validateAccountNameNamespace(users: Array<{ id: string; name: string }>): Promise<void> {
    const seenUsers = new Map<string, string>();
    for (const user of users) {
      const key = canonicalAccountName(user.name);
      const existing = seenUsers.get(key);
      if (existing && existing !== user.id)
        throw new Error(`user name "${user.name.trim()}" is already used by another user`);
      seenUsers.set(key, user.id);
    }
    const seenOrganizations = new Map<string, string>();
    for (const organization of (await this.listOrganizations())) {
      const key = canonicalAccountName(organization.name);
      const existing = seenOrganizations.get(key);
      if (existing && existing !== organization.id)
        throw new Error(`organization name "${organization.name}" is already used by another organization`);
      seenOrganizations.set(key, organization.id);
      const userId = seenUsers.get(key);
      if (!userId) continue;
      const isOwnersPersonalName = organization.kind === 'personal'
        && (await this.organizationMembership(organization.id, userId))?.role === 'owner';
      if (!isOwnersPersonalName)
        throw new Error(`name "${organization.name}" is used by both a user and an organization`);
    }
  }

  async setOrganizationMembership(organizationId: string, userId: string, role: OrganizationMembership['role']): Promise<OrganizationMembership> {
    return this.db.transaction(async () => {
    // The member cap, the last owner and account closure are checked under
    // the locks every writer of them takes.
    (await this.db.lock(`account:${userId}`, `org:${organizationId}`));

    if (await this.kvGet(`account-closed:${userId}`)) throw new Error('account is closed');
    if (!(await this.getOrganization(organizationId))) throw new Error(`no organization ${organizationId}`);
    const existing = (await this.organizationMembership(organizationId, userId));
    (await this.assertOrganizationMemberCapacity(organizationId, userId));
    if (existing?.role === 'owner' && role !== 'owner') {
      const owners = Number(((await this.db.prepare("SELECT COUNT(*) n FROM organization_memberships WHERE organizationId=? AND role='owner'")
        .get(organizationId)) as any).n);
      if (owners <= 1) throw new Error('an organization must retain at least one owner');
    }
    const joinedAt = Date.now();
    (await this.db.prepare(`INSERT INTO organization_memberships (organizationId, userId, role, joinedAt)
      VALUES (?, ?, ?, ?) ON CONFLICT(organizationId, userId) DO UPDATE SET role=excluded.role`).run(organizationId, userId, role, joinedAt));
    this.notifyAccessChanged(`organization:${organizationId}`);
    if (!existing) {
      (await this.reconcileHostedUsageCapacity(organizationId));
      this.notifyOrganizationEntitlementsChanged(organizationId);
    }
    return { organizationId, userId, role, joinedAt };
  
    });
  }

  async organizationMembership(organizationId: string, userId: string): Promise<OrganizationMembership | undefined> {
    const r = (await this.db.prepare('SELECT * FROM organization_memberships WHERE organizationId=? AND userId=?').get(organizationId, userId)) as any;
    return r ? r as OrganizationMembership : undefined;
  }

  async listOrganizationMemberships(organizationId: string): Promise<OrganizationMembership[]> {
    return (await this.db.prepare('SELECT * FROM organization_memberships WHERE organizationId=? ORDER BY joinedAt').all(organizationId)) as any[];
  }

  async removeOrganizationMembership(organizationId: string, userId: string): Promise<void> {
    return this.db.transaction(async () => {
    (await this.lockOrganization(organizationId));

    const membership = (await this.organizationMembership(organizationId, userId));
    if (membership?.role === 'owner') {
      const owners = Number(((await this.db.prepare("SELECT COUNT(*) n FROM organization_memberships WHERE organizationId=? AND role='owner'").get(organizationId)) as any).n);
      if (owners <= 1) throw new Error('an organization must retain at least one owner');
    }
    (await this.db.prepare('DELETE FROM organization_memberships WHERE organizationId=? AND userId=?').run(organizationId, userId));
    (await this.db.prepare('UPDATE user_preferences SET defaultOrganizationId=NULL WHERE userId=? AND defaultOrganizationId=?').run(userId, organizationId));
    if (membership) {
      this.notifyAccessChanged(`organization:${organizationId}`);
      (await this.reconcileHostedUsageCapacity(organizationId));
      this.notifyOrganizationEntitlementsChanged(organizationId);
    }
  
    });
  }

  async getOrganizationIdentityPolicy(organizationId: string): Promise<OrganizationIdentityPolicy> {
    const row = (await this.db.prepare('SELECT * FROM organization_identity_policy WHERE organizationId=?').get(organizationId)) as any;
    return rowToOrganizationIdentityPolicy(organizationId, row);
  }

  async getOrganizationIdentityPolicyAsync(organizationId: string): Promise<OrganizationIdentityPolicy> {
    const [row] = await this.readRows<any>('SELECT * FROM organization_identity_policy WHERE organizationId=?', [organizationId]);
    return rowToOrganizationIdentityPolicy(organizationId, row);
  }

  async hasSignupAcceptanceAsync(userId: string): Promise<boolean> {
    return (await this.readRows("SELECT 1 FROM policy_acceptances WHERE userId=? AND context='signup' LIMIT 1", [userId])).length > 0;
  }

  async setOrganizationIdentityPolicy(input: { organizationId: string; oidcProviderId?: string;
    verifiedDomains?: string[]; enforceSso?: boolean }): Promise<OrganizationIdentityPolicy> {
    return this.db.transaction(async () => {
    (await this.lockOrganization(input.organizationId));

    if (!(await this.getOrganization(input.organizationId))) throw new Error('organization not found');
    const current = (await this.getOrganizationIdentityPolicy(input.organizationId));
    const verifiedDomains = (input.verifiedDomains ?? current.verifiedDomains).map((domain) => domain.trim().toLowerCase())
      .filter((domain) => /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain));
    const oidcProviderId = input.oidcProviderId ?? current.oidcProviderId;
    const enforceSso = input.enforceSso ?? current.enforceSso;
    if (enforceSso && !oidcProviderId) throw new Error('an OIDC provider is required before enforcing SSO');
    const updatedAt = Date.now();
    (await this.db.prepare(`INSERT INTO organization_identity_policy
      (organizationId, oidcProviderId, verifiedDomains, enforceSso, scimTokenId, scimTokenHash, updatedAt)
      VALUES (?, ?, ?, ?, ?, (SELECT scimTokenHash FROM organization_identity_policy WHERE organizationId=?), ?)
      ON CONFLICT(organizationId) DO UPDATE SET oidcProviderId=excluded.oidcProviderId,
      verifiedDomains=excluded.verifiedDomains, enforceSso=excluded.enforceSso, updatedAt=excluded.updatedAt`)
      .run(input.organizationId, oidcProviderId ?? null, JSON.stringify([...new Set(verifiedDomains)]), enforceSso ? 1 : 0,
        current.scimTokenId ?? null, input.organizationId, updatedAt));
    return (await this.getOrganizationIdentityPolicy(input.organizationId));
  
    });
  }

  async rotateScimToken(organizationId: string): Promise<{ token: string; policy: OrganizationIdentityPolicy }> {
    return this.db.transaction(async () => {

    if (!(await this.getOrganization(organizationId))) throw new Error('organization not found');
    const token = `ks_${crypto.randomBytes(32).toString('base64url')}`;
    const tokenId = newId('scim');
    const current = (await this.getOrganizationIdentityPolicy(organizationId));
    (await this.db.prepare(`INSERT INTO organization_identity_policy
      (organizationId, oidcProviderId, verifiedDomains, enforceSso, scimTokenId, scimTokenHash, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(organizationId) DO UPDATE SET
      scimTokenId=excluded.scimTokenId, scimTokenHash=excluded.scimTokenHash, updatedAt=excluded.updatedAt`)
      .run(organizationId, current.oidcProviderId ?? null, JSON.stringify(current.verifiedDomains), current.enforceSso ? 1 : 0,
        tokenId, sha256(token), Date.now()));
    return { token, policy: (await this.getOrganizationIdentityPolicy(organizationId)) };
  
    });
  }

  async verifyScimToken(organizationId: string, token: string): Promise<boolean> {
    const row = (await this.db.prepare('SELECT scimTokenHash FROM organization_identity_policy WHERE organizationId=?').get(organizationId)) as any;
    if (!row?.scimTokenHash || !token) return false;
    const actual = Buffer.from(sha256(token), 'hex');
    const expected = Buffer.from(row.scimTokenHash, 'hex');
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  }

  async deprovisionOrganizationUser(organizationId: string, userId: string): Promise<void> {
    return this.db.transaction(async () => {
    (await this.lockOrganization(organizationId));

    const projectIds = (await this.listProjects()).filter((project) => project.organizationId === organizationId).map((project) => project.id);
    const teamIds = (await this.listTeams(organizationId)).map((team) => team.id);
    (await this.db.exec('BEGIN IMMEDIATE'));
    try {
      for (const projectId of projectIds) {
        if ((await this.db.prepare('SELECT 1 FROM project_memberships WHERE projectId=? AND principalKey=?').get(projectId, `user:${userId}`)))
          (await this.removeProjectMembership(projectId, { kind: 'user', userId }));
      }
      (await this.removeOrganizationMembership(organizationId, userId));
      for (const teamId of teamIds) (await this.removeTeamMembership(teamId, userId));
      for (const projectId of projectIds)
        (await this.db.prepare('DELETE FROM principal_grants WHERE principalId=? AND scopeKey=?').run(`user:${userId}`, `project:${projectId}`));
      (await this.db.prepare('DELETE FROM principal_grants WHERE principalId=? AND scopeKey=?').run(`user:${userId}`, `organization:${organizationId}`));
      (await this.db.prepare('UPDATE scoped_tokens SET revokedAt=? WHERE principal=? AND revokedAt IS NULL')
        .run(Date.now(), `user:${userId}`));
      // Theirs in this organization only: elsewhere they still act.
      (await this.revokePersonDelegations(userId, { organizationId }));
      (await this.db.exec('COMMIT'));
    } catch (error) {
      (await this.db.exec('ROLLBACK'));
      throw error;
    }
  
    });
  }

  async createOrganizationInvitation(input: { organizationId: string; email: string; role?: OrganizationMembership['role']; profileId?: string;
    authorization?: AuthorizationSelection; invitedBy: string; ttlMs?: number }): Promise<{ invitation: OrganizationInvitation; token: string }> {
    return this.db.transaction(async () => {

    if (!(await this.getOrganization(input.organizationId))) throw new Error(`no organization ${input.organizationId}`);
    (await this.assertOrganizationMemberCapacity(input.organizationId));
    const token = `ki_${crypto.randomBytes(24).toString('base64url')}`;
    const invitation: OrganizationInvitation = {
      id: newId('invite'), organizationId: input.organizationId, email: input.email.trim().toLowerCase(),
      role: input.role ?? 'member', profileId: input.authorization?.level ?? input.profileId ?? 'developer',
      authorization: input.authorization, invitedBy: input.invitedBy, createdAt: Date.now(),
      expiresAt: Date.now() + (input.ttlMs ?? 7 * 24 * 60 * 60 * 1000),
    };
    (await this.db.prepare(`INSERT INTO organization_invitations
      (id, organizationId, email, role, profileId, tokenHash, invitedBy, createdAt, expiresAt, authorizationJson)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        invitation.id, invitation.organizationId, invitation.email, invitation.role,
        invitation.profileId ?? 'developer', sha256(token), invitation.invitedBy, invitation.createdAt, invitation.expiresAt,
        invitation.authorization ? JSON.stringify(invitation.authorization) : null,
      ));
    return { invitation, token };
  
    });
  }

  async acceptOrganizationInvitation(token: string, userId: string, email: string): Promise<OrganizationMembership & { profileId?: string; authorization?: AuthorizationSelection }> {
    return this.db.transaction(async () => {

    const invited = (await this.db.prepare('SELECT organizationId FROM organization_invitations WHERE tokenHash=?').get(sha256(token))) as
      { organizationId: string } | undefined;
    // One-time: the second of two concurrent accepts sees it used.
    if (invited) (await this.db.lock(`account:${userId}`, `org:${invited.organizationId}`));
    const r = (await this.db.prepare(`SELECT * FROM organization_invitations WHERE tokenHash=?${this.forUpdate}`).get(sha256(token))) as any;
    if (!r || r.acceptedAt) throw new Error('invitation is invalid or already used');
    if (r.expiresAt <= Date.now()) throw new Error('invitation has expired');
    if (String(r.email).toLowerCase() !== email.trim().toLowerCase()) throw new Error('invitation belongs to a different email address');
    const membership = (await this.setOrganizationMembership(r.organizationId, userId, r.role));
    (await this.db.prepare('UPDATE organization_invitations SET acceptedAt=? WHERE id=?').run(Date.now(), r.id));
    return { ...membership, profileId: r.profileId ?? 'developer',
      authorization: r.authorizationJson ? JSON.parse(r.authorizationJson) : undefined };
  
    });
  }

  /** Server-only seat preflight. The raw invitation token is hashed before the
   * lookup and never returned by list APIs. */
  async organizationInvitationForToken(token: string): Promise<{ organizationId: string; acceptedAt?: number; expiresAt: number } | undefined> {
    const row = (await this.db.prepare('SELECT organizationId, acceptedAt, expiresAt FROM organization_invitations WHERE tokenHash=?')
      .get(sha256(token))) as any;
    return row ? { organizationId: row.organizationId, acceptedAt: row.acceptedAt ?? undefined,
      expiresAt: Number(row.expiresAt) } : undefined;
  }

  async listOrganizationInvitations(organizationId: string): Promise<OrganizationInvitation[]> {
    return ((await this.db.prepare('SELECT * FROM organization_invitations WHERE organizationId=? ORDER BY createdAt DESC').all(organizationId)) as any[])
      .map((r) => ({ id: r.id, organizationId: r.organizationId, email: r.email, role: r.role, profileId: r.profileId ?? 'developer',
        authorization: r.authorizationJson ? JSON.parse(r.authorizationJson) : undefined, invitedBy: r.invitedBy,
        createdAt: r.createdAt, expiresAt: r.expiresAt, acceptedAt: r.acceptedAt ?? undefined }));
  }

  async createTeam(input: { organizationId: string; projectId?: string; name: string; slug?: string }): Promise<Team> {
    return this.db.transaction(async () => {
    (await this.lockOrganization(input.organizationId));

    const organization = (await this.getOrganization(input.organizationId));
    if (!organization) throw new Error(`no organization ${input.organizationId}`);
    if (input.projectId && (await this.getProject(input.projectId))?.organizationId !== organization.id) throw new Error('team project belongs to another organization');
    const name = input.name.trim();
    if (!name) throw new Error('team name is required');
    const slug = slugify(input.slug ?? input.name);
    // SQLite UNIQUE treats NULLs as distinct, so the table constraint alone
    // does not protect organization-wide teams (whose projectId is NULL). Make
    // creation idempotent and prevent double-click/network retries from drawing
    // the same team twice.
    const existing = (await this.db.prepare(`SELECT * FROM teams WHERE organizationId=?
      AND ((projectId IS NULL AND CAST(? AS TEXT) IS NULL) OR projectId=?) AND slug=? LIMIT 1`)
      .get(organization.id, input.projectId ?? null, input.projectId ?? null, slug)) as any;
    if (existing) return rowToTeam(existing);
    const team: Team = { id: newId('team'), organizationId: organization.id, projectId: input.projectId,
      name, slug, createdAt: Date.now() };
    (await this.db.prepare('INSERT INTO teams (id, organizationId, projectId, name, slug, createdAt) VALUES (?, ?, ?, ?, ?, ?)')
      .run(team.id, team.organizationId, team.projectId ?? null, team.name, team.slug, team.createdAt));
    return team;
  
    });
  }

  async listTeams(organizationId: string, projectId?: string): Promise<Team[]> {
    const rows = projectId
      ? (await this.db.prepare('SELECT * FROM teams WHERE organizationId=? AND (projectId IS NULL OR projectId=?) ORDER BY name, createdAt, rowid').all(organizationId, projectId))
      : (await this.db.prepare('SELECT * FROM teams WHERE organizationId=? ORDER BY name, createdAt, rowid').all(organizationId));
    // Deduplicate legacy organization-wide rows created before createTeam was
    // idempotent. Keep the oldest stable id so existing workflow routes remain
    // valid; hidden duplicates are harmless and can still resolve by id.
    const unique = new Map<string, Team>();
    for (const row of rows as any[]) {
      const team = rowToTeam(row);
      const key = `${team.projectId ?? ''}:${team.slug}`;
      if (!unique.has(key)) unique.set(key, team);
    }
    return [...unique.values()];
  }

  async getTeam(id: string): Promise<Team | undefined> {
    const r = (await this.db.prepare('SELECT * FROM teams WHERE id=?').get(id)) as any;
    return r ? rowToTeam(r) : undefined;
  }

  async updateTeam(id: string, input: { name: string }): Promise<Team> {
    return this.db.transaction(async () => {

    const team = (await this.lockTeamOrganization(id));
    if (!team) throw new Error('team not found');
    const name = input.name.trim();
    if (!name) throw new Error('team name is required');
    const slug = slugify(name);
    const conflict = (await this.db.prepare(`SELECT id FROM teams WHERE organizationId=? AND id<>?
      AND ((projectId IS NULL AND CAST(? AS TEXT) IS NULL) OR projectId=?) AND slug=? LIMIT 1`)
      .get(team.organizationId, team.id, team.projectId ?? null, team.projectId ?? null, slug)) as any;
    const aliasConflict = (await this.db.prepare(`SELECT teamId FROM team_aliases WHERE organizationId=? AND teamId<>?
      AND ((projectId IS NULL AND CAST(? AS TEXT) IS NULL) OR projectId=?) AND slug=? LIMIT 1`)
      .get(team.organizationId, team.id, team.projectId ?? null, team.projectId ?? null, slug)) as any;
    if (conflict || aliasConflict) throw new Error(`a team already uses @team:${slug}`);
    (await this.db.exec('BEGIN IMMEDIATE'));
    try {
      if (slug !== team.slug) (await this.db.prepare(`INSERT OR IGNORE INTO team_aliases
        (teamId, organizationId, projectId, slug, createdAt) VALUES (?, ?, ?, ?, ?)`)
        .run(team.id, team.organizationId, team.projectId ?? null, team.slug, Date.now()));
      (await this.db.prepare('UPDATE teams SET name=?, slug=? WHERE id=?').run(name, slug, team.id));
      (await this.db.exec('COMMIT'));
    } catch (error) {
      (await this.db.exec('ROLLBACK'));
      throw error;
    }
    return { ...team, name, slug };
  
    });
  }

  async deleteTeam(id: string): Promise<void> {
    return this.db.transaction(async () => {

    const team = (await this.lockTeamOrganization(id));
    if (!team) throw new Error('team not found');
    const selectors = [`team:${team.id}`, `@team:${team.slug}`,
      ...((await this.db.prepare('SELECT slug FROM team_aliases WHERE teamId=?').all(team.id)) as any[])
        .map((row) => `@team:${String(row.slug)}`)];
    const mentionsTeam = (json: string | null): boolean => {
      if (!json) return false;
      const contains = (value: unknown): boolean => typeof value === 'string'
        ? selectors.includes(value)
        : Array.isArray(value) ? value.some(contains)
          : value !== null && typeof value === 'object' && Object.values(value).some(contains);
      try { return contains(JSON.parse(json)); }
      catch { return selectors.some((selector) => json.includes(selector)); }
    };
    const projectUse = (await this.db.prepare('SELECT COUNT(*) count FROM project_memberships WHERE principalKey=?')
      .get(`team:${team.id}`)) as any;
    const projectIds = ((await this.db.prepare('SELECT id FROM projects WHERE organizationId=?').all(team.organizationId)) as any[])
      .map((row) => String(row.id));
    const settingScopes = new Set([`organization:${team.organizationId}`, `quick:organization:${team.organizationId}`,
      ...projectIds, ...projectIds.map((projectId) => `quick:${projectId}`)]);
    const settingUse = ((await this.db.prepare('SELECT scopeKey, json FROM settings').all()) as any[])
      .some((row) => settingScopes.has(String(row.scopeKey)) && mentionsTeam(String(row.json)));
    const unfinishedUse = ((await this.db.prepare(`SELECT params, lastView FROM tasks t JOIN projects p ON p.id=t.projectId
      WHERE p.organizationId=?`).all(team.organizationId)) as any[]).some((row) => {
        let done = false;
        try { done = ['done', 'failed', 'cancelled'].includes(String(JSON.parse(row.lastView ?? '{}').status)); } catch {}
        return !done && (mentionsTeam(row.params) || mentionsTeam(row.lastView));
      });
    if (Number(projectUse?.count ?? 0) || settingUse || unfinishedUse)
      throw new Error('This team is still used by project access or a workflow route. Remove those references before deleting it.');
    (await this.db.exec('BEGIN IMMEDIATE'));
    try {
      (await this.db.prepare('DELETE FROM task_subscribers WHERE principalKey=?').run(`team:${team.id}`));
      (await this.db.prepare('DELETE FROM team_memberships WHERE teamId=?').run(team.id));
      (await this.db.prepare('DELETE FROM team_aliases WHERE teamId=?').run(team.id));
      (await this.db.prepare('DELETE FROM teams WHERE id=?').run(team.id));
      (await this.db.exec('COMMIT'));
    } catch (error) {
      (await this.db.exec('ROLLBACK'));
      throw error;
    }
  
    });
  }

  private async teamByRoute(organizationId: string, projectId: string, slug: string): Promise<Team | undefined> {
    const current = (await this.db.prepare(`SELECT * FROM teams WHERE organizationId=? AND slug=? AND (projectId=? OR projectId IS NULL)
      ORDER BY CASE WHEN projectId=? THEN 0 ELSE 1 END, createdAt LIMIT 1`)
      .get(organizationId, slug, projectId, projectId)) as any;
    if (current) return rowToTeam(current);
    const alias = (await this.db.prepare(`SELECT t.* FROM team_aliases a JOIN teams t ON t.id=a.teamId
      WHERE a.organizationId=? AND a.slug=? AND (a.projectId=? OR a.projectId IS NULL)
      ORDER BY CASE WHEN a.projectId=? THEN 0 ELSE 1 END, a.createdAt DESC LIMIT 1`)
      .get(organizationId, slug, projectId, projectId)) as any;
    return alias ? rowToTeam(alias) : undefined;
  }

  async setTeamMembership(teamId: string, userId: string): Promise<TeamMembership> {
    return this.db.transaction(async () => {

    const team = (await this.lockTeamOrganization(teamId));
    if (!team) throw new Error(`no team ${teamId}`);
    if (!(await this.organizationMembership(team.organizationId, userId)))
      throw new ValidationError('a team member must belong to the organization');
    const joinedAt = Date.now();
    (await this.db.prepare(`INSERT INTO team_memberships (teamId, userId, role, joinedAt) VALUES (?, ?, ?, ?)
      ON CONFLICT(teamId, userId) DO UPDATE SET role=excluded.role`).run(teamId, userId, 'member', joinedAt));
    this.notifyAccessChanged(`organization:${team.organizationId}`);
    return { teamId, userId, role: 'member', joinedAt };
  
    });
  }

  async listTeamMemberships(teamId: string): Promise<TeamMembership[]> {
    return (await this.db.prepare('SELECT * FROM team_memberships WHERE teamId=? ORDER BY joinedAt').all(teamId)) as any[];
  }

  async removeTeamMembership(teamId: string, userId: string): Promise<void> {
    return this.db.transaction(async () => {

    const team = (await this.db.prepare('SELECT organizationId FROM teams WHERE id=?').get(teamId)) as { organizationId?: string } | undefined;
    (await this.db.prepare('DELETE FROM team_memberships WHERE teamId=? AND userId=?').run(teamId, userId));
    if (team?.organizationId) this.notifyAccessChanged(`organization:${team.organizationId}`);
  
    });
  }

  async setProjectMembership(projectId: string, principal: ProjectPrincipalRef, role: ProjectMembership['role']): Promise<ProjectMembership> {
    return this.db.transaction(async () => {

    const project = (await this.lockProjectOrganization(projectId));
    if (!project) throw new Error(`no project ${projectId}`);
    (await this.assertPrincipalInOrganization(principal, project.organizationId!));
    const key = principalKey(principal);
    const existing = (await this.db.prepare('SELECT role FROM project_memberships WHERE projectId=? AND principalKey=?').get(projectId, key)) as any;
    if (existing?.role === 'owner' && role !== 'owner') {
      const owners = Number(((await this.db.prepare("SELECT COUNT(*) n FROM project_memberships WHERE projectId=? AND role='owner'")
        .get(projectId)) as any).n);
      if (owners <= 1) throw new ConflictError('a project must retain at least one owner');
    }
    const joinedAt = Date.now();
    (await this.db.prepare(`INSERT INTO project_memberships (projectId, principalKey, principal, role, joinedAt)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(projectId, principalKey) DO UPDATE SET role=excluded.role`)
      .run(projectId, key, JSON.stringify(principal), role, joinedAt));
    this.notifyAccessChanged(`project:${projectId}`);
    return { projectId, principal, role, joinedAt };
  
    });
  }

  async listProjectMemberships(projectId: string): Promise<ProjectMembership[]> {
    return ((await this.db.prepare('SELECT * FROM project_memberships WHERE projectId=? ORDER BY joinedAt').all(projectId)) as any[])
      .map((r) => ({ projectId: r.projectId, principal: JSON.parse(r.principal), role: r.role, joinedAt: r.joinedAt }));
  }

  async removeProjectMembership(projectId: string, principal: ProjectPrincipalRef): Promise<void> {
    return this.db.transaction(async () => {
    (await this.lockProjectOrganization(projectId));

    const key = principalKey(principal);
    const row = (await this.db.prepare('SELECT role FROM project_memberships WHERE projectId=? AND principalKey=?')
      .get(projectId, key)) as any;
    if (row?.role === 'owner') {
      const owners = Number(((await this.db.prepare("SELECT COUNT(*) n FROM project_memberships WHERE projectId=? AND role='owner'")
        .get(projectId)) as any).n);
      if (owners <= 1) throw new ConflictError('a project must retain at least one owner');
    }
    (await this.db.prepare('DELETE FROM project_memberships WHERE projectId=? AND principalKey=?').run(projectId, key));
    this.notifyAccessChanged(`project:${projectId}`);
  
    });
  }

  async userIsProjectMember(projectId: string, userId: string): Promise<boolean> {
    if ((await this.db.prepare('SELECT 1 FROM project_memberships WHERE projectId=? AND principalKey=?').get(projectId, `user:${userId}`))) return true;
    const organizationId = (await this.getProject(projectId))?.organizationId;
    if (organizationId && (await this.organizationMembership(organizationId, userId))
      && (await this.db.prepare('SELECT 1 FROM project_memberships WHERE projectId=? AND principalKey=?').get(projectId, `organization:${organizationId}`))) return true;
    return !!(await this.db.prepare(`SELECT 1 FROM project_memberships p JOIN team_memberships tm
      ON p.principalKey=('team:' || tm.teamId) WHERE p.projectId=? AND tm.userId=? LIMIT 1`).get(projectId, userId));
  }

  private async assertPrincipalInOrganization(principal: ProjectPrincipalRef, organizationId: string): Promise<void> {
    if (principal.kind === 'user' && !(await this.organizationMembership(organizationId, principal.userId)))
      throw new ValidationError('user is not a member of the project organization');
    if (principal.kind === 'team' && (await this.getTeam(principal.teamId))?.organizationId !== organizationId)
      throw new ValidationError('team belongs to another organization');
    if (principal.kind === 'organization' && principal.organizationId !== organizationId)
      throw new ValidationError('organization principal belongs to another organization');
    if (principal.kind === 'avatar' && (await this.getAvatar(principal.avatarId))?.organizationId !== organizationId)
      throw new ValidationError('avatar principal belongs to another organization');
    if (principal.kind === 'task-agent') {
      const project = (await this.getProject((await this.getTask(principal.taskId))?.projectId ?? ''));
      if (project?.organizationId !== organizationId) throw new ValidationError('task agent belongs to another organization');
    }
  }

  async upsertGitConnection(input: Omit<GitConnection, 'id' | 'createdAt'> & { id?: string }): Promise<GitConnection> {
    const candidate: GitConnection = { ...input, id: input.id ?? newId('gitconn'), createdAt: Date.now() };
    // Return the row chosen by the unique constraint, not the optimistic candidate.
    // Two callbacks can both observe no connection before either inserts; RETURNING
    // makes the winner's stable id authoritative for both callers in one statement.
    const saved = await this.db.prepare(`INSERT INTO git_connections (id, organizationId, provider, installationId, accountLogin, accountType, createdAt, suspendedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(organizationId, provider, installationId) DO UPDATE SET
      accountLogin=excluded.accountLogin, accountType=excluded.accountType, suspendedAt=excluded.suspendedAt
      RETURNING *`)
      .get(candidate.id, candidate.organizationId, candidate.provider, candidate.installationId, candidate.accountLogin,
        candidate.accountType ?? null, candidate.createdAt, candidate.suspendedAt ?? null) as any;
    if (!saved) throw new Error('GitHub connection upsert returned no row');
    return rowToGitConnection(saved);
  }

  async getGitConnection(id: string): Promise<GitConnection | undefined> {
    const r = (await this.db.prepare('SELECT * FROM git_connections WHERE id=?').get(id)) as any;
    return r ? rowToGitConnection(r) : undefined;
  }

  async listGitConnections(organizationId: string): Promise<GitConnection[]> {
    return ((await this.db.prepare('SELECT * FROM git_connections WHERE organizationId=? ORDER BY createdAt').all(organizationId)) as any[]).map(rowToGitConnection);
  }

  async gitConnectionsForInstallation(provider: GitConnection['provider'], installationId: string): Promise<GitConnection[]> {
    return ((await this.db.prepare('SELECT * FROM git_connections WHERE provider=? AND installationId=? ORDER BY createdAt, id')
      .all(provider, installationId)) as any[]).map(rowToGitConnection);
  }

  async deleteGitConnection(id: string): Promise<void> {
    return this.db.transaction(async () => {
      (await this.db.prepare('UPDATE repositories SET gitConnectionId=NULL WHERE gitConnectionId=?').run(id));
      (await this.db.prepare('DELETE FROM git_connections WHERE id=?').run(id));
    });
  }

  async upsertRepository(input: Omit<Repository, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }): Promise<Repository> {
    return this.db.transaction(async () => {

    if (input.provider === 'tavya') {
      if (parseHostedUrl(input.sshUrl)?.name !== input.name || input.owner !== input.organizationId)
        throw new Error('a tavya repository is named by its id and name (tavya:<id>/<name>.git) and owned by its organization');
    } else if (!/^git@github\.com:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.git$/.test(input.sshUrl)) throw new Error('repository must use a GitHub SSH URL');
    // Found-or-created by provider id or name, which no constraint covers alone.
    (await this.lockOrganization(input.organizationId));
    const byProvider = input.providerId ? await this.db.prepare(
      'SELECT id, createdAt FROM repositories WHERE organizationId=? AND provider=? AND providerId=?')
      .get(input.organizationId, input.provider, input.providerId) as any : undefined;
    const existing = byProvider ?? (await this.db.prepare('SELECT id, createdAt FROM repositories WHERE organizationId=? AND provider=? AND owner=? AND name=?')
      .get(input.organizationId, input.provider, input.owner, input.name)) as any;
    if (byProvider) await this.db.prepare('UPDATE repositories SET owner=?, name=? WHERE id=?')
      .run(input.owner, input.name, byProvider.id);
    const now = Date.now();
    const repository: Repository = { ...input, id: existing?.id ?? input.id ?? newId('repo'), createdAt: existing?.createdAt ?? now, updatedAt: now };
    (await this.db.prepare(`INSERT INTO repositories (id, organizationId, provider, providerId, owner, name, sshUrl, defaultBranch, private, gitConnectionId, upstream, createdAt, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(organizationId, provider, owner, name) DO UPDATE SET
      providerId=excluded.providerId, sshUrl=excluded.sshUrl, defaultBranch=excluded.defaultBranch,
      private=excluded.private, gitConnectionId=excluded.gitConnectionId, upstream=excluded.upstream, updatedAt=excluded.updatedAt`)
      .run(repository.id, repository.organizationId, repository.provider, repository.providerId ?? null, repository.owner, repository.name,
        repository.sshUrl, repository.defaultBranch, repository.private ? 1 : 0, repository.gitConnectionId ?? null,
        repository.upstream ? JSON.stringify(repository.upstream) : null, repository.createdAt, repository.updatedAt));
    return repository;
  
    });
  }

  async getRepository(id: string): Promise<Repository | undefined> {
    const r = (await this.db.prepare('SELECT * FROM repositories WHERE id=?').get(id)) as any;
    return r ? rowToRepository(r) : undefined;
  }

  async listRepositories(organizationId: string): Promise<Repository[]> {
    return ((await this.db.prepare('SELECT * FROM repositories WHERE organizationId=? ORDER BY owner, name').all(organizationId)) as any[]).map(rowToRepository);
  }

  /** GitHub repositories connected through the App whose id, name or
   * owner/name is `name`, in any case: one organization's, or everyone's. */
  async githubRepositoriesNamed(name: string, organizationId?: string): Promise<Repository[]> {
    const value = name.toLowerCase();
    return (await this.db.prepare(`SELECT * FROM repositories WHERE provider='github' AND gitConnectionId IS NOT NULL
      AND (LOWER(id)=? OR LOWER(name)=? OR LOWER(owner || '/' || name)=?)${organizationId ? ' AND organizationId=?' : ''}
      ORDER BY owner, name, id`).all(value, value, value, ...(organizationId ? [organizationId] : []))).map(rowToRepository);
  }

  async projectIdsForRepository(repositoryId: string): Promise<string[]> {
    return ((await this.db.prepare('SELECT projectId FROM project_repositories WHERE repositoryId=? ORDER BY projectId')
      .all(repositoryId)) as Array<{ projectId: string }>).map((row) => String(row.projectId));
  }

  async findRepositoryBySshUrl(organizationId: string, sshUrl: string): Promise<Repository | undefined> {
    const r = (await this.db.prepare('SELECT * FROM repositories WHERE organizationId=? AND sshUrl=?').get(organizationId, sshUrl)) as any;
    return r ? rowToRepository(r) : undefined;
  }

  async deleteRepository(id: string): Promise<void> {
    return this.db.transaction(async () => {
    const owner = (await this.getRepository(id))?.organizationId;
    if (owner) (await this.lockOrganization(owner));

    const projects = ((await this.db.prepare('SELECT DISTINCT projectId FROM project_repositories WHERE repositoryId=?').all(id)) as any[])
      .map((r) => String(r.projectId));
    (await this.db.prepare('DELETE FROM project_repositories WHERE repositoryId=?').run(id));
    (await this.db.prepare('UPDATE project_wikis SET repositoryId=NULL, updatedAt=? WHERE repositoryId=?').run(Date.now(), id));
    (await this.db.prepare('DELETE FROM repository_deploy_keys WHERE repositoryId=?').run(id));
    (await this.db.prepare('DELETE FROM repositories WHERE id=?').run(id));
    for (const projectId of projects) (await this.syncProjectRepositoryConfig(projectId));
  
    });
  }

  // ─── Repositories tavya hosts (world/hosted-git.ts) ─────────────────────────

  async getHostedRepository(repositoryId: string): Promise<HostedRepositoryState | undefined> {
    const row = (await this.db.prepare('SELECT * FROM hosted_repositories WHERE repositoryId=?').get(repositoryId)) as any;
    return row ? { repositoryId: String(row.repositoryId), organizationId: String(row.organizationId), head: String(row.head),
      refs: JSON.parse(row.refs), packs: JSON.parse(row.packs), bytes: Number(row.bytes), version: Number(row.version),
      updatedAt: Number(row.updatedAt) } : undefined;
  }

  /** A new, empty repository's row; an existing one is left as it is. */
  async createHostedRepository(input: { repositoryId: string; organizationId: string; head: string }): Promise<void> {
    (await this.db.prepare(`INSERT INTO hosted_repositories (repositoryId, organizationId, head, refs, packs, bytes, version, updatedAt)
      VALUES (?, ?, ?, '{}', '[]', 0, 0, ?) ON CONFLICT(repositoryId) DO NOTHING`)
      .run(input.repositoryId, input.organizationId, input.head, Date.now()));
  }

  /** Move a repository to its next state if it is still at `version`: false when another push came first. */
  async updateHostedRepository(repositoryId: string, version: number,
    next: Pick<HostedRepositoryState, 'head' | 'refs' | 'packs' | 'bytes'>): Promise<boolean> {
    const result = (await this.db.prepare(`UPDATE hosted_repositories SET head=?, refs=?, packs=?, bytes=?, version=?, updatedAt=?
      WHERE repositoryId=? AND version=?`).run(next.head, JSON.stringify(next.refs), JSON.stringify(next.packs), next.bytes,
      version + 1, Date.now(), repositoryId, version));
    return Number(result.changes) === 1;
  }

  async deleteHostedRepository(repositoryId: string): Promise<void> {
    (await this.db.prepare('DELETE FROM hosted_repositories WHERE repositoryId=?').run(repositoryId));
  }

  async setRepositoryDeployKeys(input: { repositoryId: string; cloneKeyId: string; writeKeyId: string; cloneHandle: string; writeHandle: string }): Promise<void> {
    return this.db.transaction(async () => {

    (await this.db.prepare(`INSERT INTO repository_deploy_keys
      (repositoryId, cloneKeyId, writeKeyId, cloneHandle, writeHandle, createdAt) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(repositoryId) DO UPDATE SET cloneKeyId=excluded.cloneKeyId, writeKeyId=excluded.writeKeyId,
      cloneHandle=excluded.cloneHandle, writeHandle=excluded.writeHandle, createdAt=excluded.createdAt`)
      .run(input.repositoryId, input.cloneKeyId, input.writeKeyId, input.cloneHandle, input.writeHandle, Date.now()));
  
    });
  }

  async repositoryDeployKeys(repositoryId: string): Promise<{ repositoryId: string; cloneKeyId: string; writeKeyId: string; cloneHandle: string; writeHandle: string; createdAt: number } | undefined> {
    return (await this.db.prepare('SELECT * FROM repository_deploy_keys WHERE repositoryId=?').get(repositoryId)) as any;
  }

  async clearRepositoryDeployKeys(repositoryId: string): Promise<void> {
    return this.db.transaction(async () => {

    (await this.db.prepare('DELETE FROM repository_deploy_keys WHERE repositoryId=?').run(repositoryId));
  
    });
  }

  /** Claim a webhook delivery id. `false` ⇒ already consumed (a duplicate). The
   *  claim is provisional: a handler that fails must `releaseGithubDelivery` so
   *  GitHub's redelivery is not discarded as a duplicate. Rows age out via
   *  `retentionSweep`. */
  async recordGithubDelivery(deliveryId: string, event: string): Promise<boolean> {
    return this.db.transaction(async () => {

    const info = (await this.db.prepare('INSERT OR IGNORE INTO github_webhook_deliveries (deliveryId, event, receivedAt) VALUES (?, ?, ?)')
      .run(deliveryId, event, Date.now()));
    return Number(info.changes) === 1;
  
    });
  }

  /** One-time, user-bound state for GitHub's browser installation callback.
   * Only its SHA-256 digest is durable, so a database read cannot mint a valid
   * callback. The state is consumed atomically before any GitHub API call. */
  /** A one-use token binding a GitHub redirect to the karmax user who started it.
   *  `purpose: 'manifest'` marks the App-creation flow, the only one whose
   *  callback may configure the installation-wide App (see the gateway).
   *  `installationId`: an installation to connect once GitHub has said which
   *  account the person is signed in to (one they have not linked yet). */
  async createGithubInstallState(organizationId: string, userId: string,
    options: number | { ttlMs?: number; returnTo?: 'profile' | 'installation' | 'connection'; githubAccountId?: string;
      githubLogin?: string; selectAccount?: boolean; purpose?: 'manifest'; installationId?: string } = {}): Promise<string> {
    return this.db.transaction(async () => {

    if (!(await this.organizationMembership(organizationId, userId))) throw new Error('user is not an organization member');
    const state = `kg_${crypto.randomBytes(32).toString('base64url')}`;
    const now = Date.now();
    const ttlMs = typeof options === 'number' ? options : options.ttlMs ?? 10 * 60_000;
    const returnTo = typeof options === 'object' && ['profile', 'installation', 'connection'].includes(options.returnTo ?? '') ? options.returnTo : undefined;
    const githubAccountId = typeof options === 'object' ? options.githubAccountId?.trim() : undefined;
    const githubLogin = typeof options === 'object' ? options.githubLogin?.trim() : undefined;
    const selectAccount = typeof options === 'object' && options.selectAccount;
    const purpose = typeof options === 'object' && options.purpose === 'manifest' ? 'manifest' : null;
    const installationId = typeof options === 'object' && /^\d+$/.test(options.installationId ?? '') ? options.installationId! : null;
    (await this.db.prepare('DELETE FROM github_install_states WHERE expiresAt<=? OR usedAt IS NOT NULL').run(now));
    (await this.db.prepare(`INSERT INTO github_install_states
      (tokenHash, organizationId, userId, createdAt, expiresAt, usedAt, returnTo, githubAccountId, githubLogin, selectAccount, purpose, installationId)
      VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`)
      .run(sha256(state), organizationId, userId, now, now + Math.max(60_000, ttlMs), returnTo ?? null,
        githubAccountId ?? null, githubLogin ?? null, selectAccount ? 1 : 0, purpose, installationId));
    return state;
  
    });
  }

  async consumeGithubInstallState(state: string, userId: string): Promise<{ organizationId: string; returnTo?: 'profile' | 'installation' | 'connection';
    githubAccountId?: string; githubLogin?: string; selectAccount?: boolean; purpose?: 'manifest'; installationId?: string } | undefined> {
    return this.db.transaction(async () => {

    const hash = sha256(state);
    const now = Date.now();
    (await this.db.exec('BEGIN IMMEDIATE'));
    try {
      // One-time: a concurrent consumer waits on the row, then sees it used.
      const row = (await this.db.prepare(`SELECT organizationId, userId, returnTo, githubAccountId, githubLogin, selectAccount, purpose, installationId FROM github_install_states
        WHERE tokenHash=? AND usedAt IS NULL AND expiresAt>?${this.forUpdate}`).get(hash, now)) as any;
      if (!row || row.userId !== userId) {
        (await this.db.exec('ROLLBACK'));
        return undefined;
      }
      (await this.db.prepare('UPDATE github_install_states SET usedAt=? WHERE tokenHash=? AND usedAt IS NULL').run(now, hash));
      (await this.db.exec('COMMIT'));
      return {
        organizationId: String(row.organizationId),
        ...(row.returnTo === 'profile' ? { returnTo: 'profile' as const } : {}),
        ...(row.returnTo === 'installation' ? { returnTo: 'installation' as const } : {}),
        ...(row.returnTo === 'connection' ? { returnTo: 'connection' as const } : {}),
        ...(row.githubAccountId ? { githubAccountId: String(row.githubAccountId) } : {}),
        ...(row.githubLogin ? { githubLogin: String(row.githubLogin) } : {}),
        ...(row.selectAccount ? { selectAccount: true } : {}),
        ...(row.purpose === 'manifest' ? { purpose: 'manifest' as const } : {}),
        ...(row.installationId ? { installationId: String(row.installationId) } : {}),
      };
    } catch (error) {
      (await this.db.exec('ROLLBACK'));
      throw error;
    }
  
    });
  }

  async attachProjectRepository(input: Omit<ProjectRepository, 'order'> & { order?: number }): Promise<ProjectRepository> {
    return this.db.transaction(async () => {

    const project = (await this.lockProjectOrganization(input.projectId));
    const repository = (await this.getRepository(input.repositoryId));
    if (!project || !repository || project.organizationId !== repository.organizationId) throw new Error('project and repository must belong to the same organization');
    const baseBranch = input.baseBranch?.trim() || undefined;
    const targetBranch = input.targetBranch?.trim() || undefined;
    if (baseBranch && !validGitBranch(baseBranch)) throw new Error('invalid repository base branch');
    if (targetBranch && !validGitBranch(targetBranch)) throw new Error('invalid repository target branch');
    const order = input.order ?? Number(((await this.db.prepare('SELECT COALESCE(MAX(ord),-1)+1 n FROM project_repositories WHERE projectId=?').get(input.projectId)) as any).n);
    (await this.db.prepare(`INSERT INTO project_repositories (projectId, repositoryId, baseBranch, targetBranch, ord)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(projectId, repositoryId) DO UPDATE SET
      baseBranch=excluded.baseBranch, targetBranch=excluded.targetBranch, ord=excluded.ord`)
      .run(input.projectId, input.repositoryId, baseBranch ?? null, targetBranch ?? null, order));
    (await this.syncProjectRepositoryConfig(input.projectId));
    // Its members reach the repository on GitHub as they reach the project.
    this.notifyAccessChanged(`project:${input.projectId}`);
    return { ...input, baseBranch, targetBranch, order };
  
    });
  }

  /** Put `to` wherever projects use `from`, with the same branches and place (a repository moved to GitHub). */
  async replaceProjectRepository(from: string, to: string): Promise<string[]> {
    return this.db.transaction(async () => {
      const projects = await this.projectIdsForRepository(from);
      for (const projectId of projects) (await this.lockedProject(projectId));
      (await this.db.prepare('UPDATE project_repositories SET repositoryId=? WHERE repositoryId=?').run(to, from));
      for (const projectId of projects) {
        (await this.syncProjectRepositoryConfig(projectId));
        this.notifyAccessChanged(`project:${projectId}`);
      }
      return projects;
    });
  }

  async listProjectRepositories(projectId: string): Promise<Array<ProjectRepository & { repository: Repository }>> {
    return ((await this.db.prepare(`SELECT pr.*, r.*,
      pr.projectId AS prProjectId, pr.repositoryId AS prRepositoryId, pr.baseBranch AS prBaseBranch,
      pr.targetBranch AS prTargetBranch, pr.ord AS prOrd FROM project_repositories pr
      JOIN repositories r ON r.id=pr.repositoryId WHERE pr.projectId=? ORDER BY pr.ord`).all(projectId)) as any[])
      .map((r) => ({ projectId: r.prProjectId, repositoryId: r.prRepositoryId, baseBranch: r.prBaseBranch ?? undefined,
        targetBranch: r.prTargetBranch ?? undefined, order: r.prOrd, repository: rowToRepository(r) }));
  }

  async projectWiki(projectId: string): Promise<{ projectId: string; repository?: Repository; createdAt: number; updatedAt: number } | undefined> {
    const row = (await this.db.prepare('SELECT * FROM project_wikis WHERE projectId=?').get(projectId)) as any;
    if (!row) return undefined;
    return {
      projectId,
      repository: row.repositoryId ? (await this.getRepository(String(row.repositoryId))) : undefined,
      createdAt: Number(row.createdAt),
      updatedAt: Number(row.updatedAt),
    };
  }

  /** The projects whose wiki lives in this repository. */
  async projectIdsForWikiRepository(repositoryId: string): Promise<string[]> {
    return ((await this.db.prepare('SELECT projectId FROM project_wikis WHERE repositoryId=? ORDER BY projectId')
      .all(repositoryId)) as Array<{ projectId: string }>).map((row) => String(row.projectId));
  }

  async repositoryIsProjectWiki(repositoryId: string): Promise<boolean> {
    return !!(await this.db.prepare('SELECT 1 FROM project_wikis WHERE repositoryId=? LIMIT 1').get(repositoryId));
  }

  /** A project's or an organization's wiki repository: the platform's, hidden
   * from the repositories people pick and attach. */
  async repositoryIsWiki(repositoryId: string): Promise<boolean> {
    if (await this.repositoryIsProjectWiki(repositoryId)) return true;
    const repository = await this.getRepository(repositoryId);
    return !!repository && (await this.kvGet(ORGANIZATION_WIKI_REPOSITORY_KEY(repository.organizationId))) === repositoryId;
  }

  /** The repository tavya hosts the organization's wiki in, if it has one. */
  async organizationWikiRepository(organizationId: string): Promise<Repository | undefined> {
    const id = await this.kvGet(ORGANIZATION_WIKI_REPOSITORY_KEY(organizationId));
    const repository = id ? await this.getRepository(id) : undefined;
    return repository?.organizationId === organizationId ? repository : undefined;
  }

  /** The organization wiki's repository on tavya, made and linked when it has
   * none (src/wiki/organization-wiki.ts). Under the organization's lock, so
   * racing callers link one. */
  async linkHostedOrganizationWiki(organizationId: string, name: string): Promise<Repository> {
    return this.db.transaction(async () => {
      (await this.lockOrganization(organizationId));
      const current = await this.organizationWikiRepository(organizationId);
      if (current) return current;
      const id = newId('repo');
      const repository = await this.upsertRepository({ id, organizationId, provider: 'tavya', owner: organizationId, name,
        sshUrl: hostedRepositoryUrl(id, name), defaultBranch: 'main', private: true });
      await this.kvSet(ORGANIZATION_WIKI_REPOSITORY_KEY(organizationId), repository.id);
      return repository;
    });
  }

  /** The project's wiki repository, made on tavya and linked when it has none
   * (src/wiki/project-wiki-remote.ts). One transaction under the organization's
   * lock, so the gateway and several world set-ups racing link one repository;
   * a retry after a crash adopts the unattached one it had made. */
  async linkHostedProjectWiki(projectId: string, name: string): Promise<Repository> {
    return this.db.transaction(async () => {
      const project = await this.lockProjectOrganization(projectId);
      if (!project) throw new Error(`no project ${projectId}`);
      const current = (await this.projectWiki(projectId))?.repository;
      if (current) return current;
      const organizationId = project.organizationId ?? 'org_personal';
      const named = (await this.listRepositories(organizationId))
        .find((candidate) => candidate.provider === 'tavya' && candidate.name.toLowerCase() === name.toLowerCase());
      if (named && ((await this.projectIdsForRepository(named.id)).length || (await this.repositoryIsWiki(named.id))))
        throw new Error(`the repository ${name} is already in use; rename it to give this project's Memory repository its name`);
      const id = newId('repo');
      const repository = named ?? await this.upsertRepository({ id, organizationId, provider: 'tavya', owner: organizationId, name,
        sshUrl: hostedRepositoryUrl(id, name), defaultBranch: 'main', private: true });
      await this.setProjectWikiRepository(projectId, repository.id);
      return repository;
    });
  }

  async setProjectWikiRepository(projectId: string, repositoryId?: string): Promise<void> {
    return this.db.transaction(async () => {

    if (!(await this.lockProjectOrganization(projectId))) throw new Error(`no project ${projectId}`);
    if (repositoryId && !(await this.getRepository(repositoryId))) throw new Error(`no repository ${repositoryId}`);
    const now = Date.now();
    (await this.db.prepare(`INSERT INTO project_wikis (projectId, repositoryId, createdAt, updatedAt)
      VALUES (?, ?, ?, ?) ON CONFLICT(projectId) DO UPDATE SET
      repositoryId=excluded.repositoryId, updatedAt=excluded.updatedAt`)
      .run(projectId, repositoryId ?? null, now, now));
    if (repositoryId) this.notifyAccessChanged(`project:${projectId}`);
  
    });
  }

  async recordOrganizationWikiVersion(input: {
    organizationId: string;
    path: string;
    operation: 'baseline' | 'write' | 'delete' | 'move';
    kind?: 'skill' | 'memory';
    content?: string;
    principal?: string;
    previousPath?: string;
    /** Insert only when this path has no recorded history. Used to snapshot
     * pre-versioning content immediately before its first mutation. */
    ifEmpty?: boolean;
  }): Promise<boolean> {
    return this.db.transaction(async () => {

    // Versions of one path are numbered MAX+1.
    (await this.db.lock(`wiki:${input.organizationId}:${input.path}`));
    (await this.db.exec('BEGIN IMMEDIATE'));
    try {
      if (input.ifEmpty && (await this.db.prepare(`SELECT 1 FROM organization_wiki_versions
          WHERE organizationId=? AND path=? LIMIT 1`).get(input.organizationId, input.path))) {
        (await this.db.exec('COMMIT'));
        return false;
      }
      const version = Number(((await this.db.prepare(`SELECT COALESCE(MAX(version), 0) + 1 n
        FROM organization_wiki_versions WHERE organizationId=? AND path=?`)
        .get(input.organizationId, input.path)) as any).n);
      (await this.db.prepare(`INSERT INTO organization_wiki_versions
        (id, organizationId, path, version, operation, kind, content, principal, previousPath, createdAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(newId('wikiver'), input.organizationId, input.path, version, input.operation,
          input.kind ?? null, input.content ?? null, input.principal ?? null,
          input.previousPath ?? null, Date.now()));
      (await this.db.exec('COMMIT'));
      return true;
    } catch (error) {
      (await this.db.exec('ROLLBACK'));
      throw error;
    }
  
    });
  }

  async organizationWikiHistory(organizationId: string, wikiPath?: string): Promise<Array<{
    id: string; organizationId: string; path: string; version: number; operation: string;
    kind?: string; content?: string; principal?: string; previousPath?: string; createdAt: number;
  }>> {
    const rows = wikiPath
      ? (await this.db.prepare(`SELECT * FROM organization_wiki_versions
          WHERE organizationId=? AND (path=? OR previousPath=?)
          ORDER BY createdAt DESC, rowid DESC`).all(organizationId, wikiPath, wikiPath))
      : (await this.db.prepare(`SELECT * FROM organization_wiki_versions WHERE organizationId=?
          ORDER BY createdAt DESC, rowid DESC`).all(organizationId));
    return (rows as any[]).map((row) => ({
      id: row.id, organizationId: row.organizationId, path: row.path, version: Number(row.version),
      operation: row.operation, kind: row.kind ?? undefined, content: row.content ?? undefined,
      principal: row.principal ?? undefined, previousPath: row.previousPath ?? undefined,
      createdAt: Number(row.createdAt),
    }));
  }

  async detachProjectRepository(projectId: string, repositoryId: string): Promise<void> {
    return this.db.transaction(async () => {
    (await this.lockProjectOrganization(projectId));

    (await this.db.prepare('DELETE FROM project_repositories WHERE projectId=? AND repositoryId=?').run(projectId, repositoryId));
    (await this.syncProjectRepositoryConfig(projectId));
    this.notifyAccessChanged(`project:${projectId}`);
  
    });
  }

  /** Canonical local/self-hosted repository editor. Workflow settings retain a
   * repos field on the wire for old clients, but the product UI edits repository
   * sources once at project scope. Keep existing workflow rows synchronized so
   * a stale per-workflow overlay cannot override the project source list. */
  async setProjectRepositorySources(projectId: string, repos: string[]): Promise<Project> {
    return this.db.transaction(async () => {

    const sources = [...new Set(repos.map((repo) => repo.trim()).filter(Boolean))];
    const projectBefore = (await this.lockProjectOrganization(projectId));
    if (!projectBefore) throw new Error(`no project ${projectId}`);
    // A catalog SSH URL carries its GitHub connection/deploy-key metadata. Keep
    // those attachments synchronized automatically; users edit one plain list.
    const catalog = projectBefore.organizationId
      ? (await __asyncCollections.filter((await this.listRepositories(projectBefore.organizationId)), async (repository) => !(await this.repositoryIsWiki(repository.id))))
      : [];
    const wanted = new Map(catalog
      .filter((repository) => sources.some((source) => sameRepository(source, repository.sshUrl)))
      .map((repository) => [repository.id, repository]));
    assertOneRepositoryHost([...wanted.values()]);
    for (const attachment of (await this.listProjectRepositories(projectId)))
      if (!wanted.has(attachment.repositoryId)) (await this.db.prepare('DELETE FROM project_repositories WHERE projectId=? AND repositoryId=?').run(projectId, attachment.repositoryId));
    let order = 0;
    for (const repository of wanted.values()) (await this.db.prepare(`INSERT INTO project_repositories
      (projectId, repositoryId, baseBranch, targetBranch, ord) VALUES (?, ?, NULL, NULL, ?)
      ON CONFLICT(projectId, repositoryId) DO UPDATE SET ord=excluded.ord`).run(projectId, repository.id, order++));
    const project = (await this.updateProjectConfig(projectId, { repos: sources }));
    (await this.syncProjectRepositorySettings(projectId, sources));
    this.notifyAccessChanged(`project:${projectId}`);
    return project;
  
    });
  }

  private async syncProjectRepositoryConfig(projectId: string): Promise<void> {
    return this.db.transaction(async () => {

    const project = (await this.lockedProject(projectId));
    if (!project) return;
    const linked = (await this.listProjectRepositories(projectId));
    assertOneRepositoryHost(linked.map(({ repository }) => repository));
    const first = linked[0];
    const base = first?.baseBranch ?? first?.repository.defaultBranch;
    const target = first?.targetBranch ?? base;
    const { defaultBase: _oldBase, defaultTarget: _oldTarget, ...config } = project.config;
    const repos = linked.map((x) => x.repository.sshUrl);
    (await this.updateProjectConfig(projectId, {
      ...config,
      repos,
      ...(base ? { defaultBase: base } : {}),
      ...(target ? { defaultTarget: target } : {}),
    }));
    (await this.syncProjectRepositorySettings(projectId, repos));
  
    });
  }

  private async syncProjectRepositorySettings(projectId: string, repos: string[]): Promise<void> {
    return this.db.transaction(async () => {

    for (const row of (await this.db.prepare(`SELECT scopeKey, workflow, json FROM settings WHERE scopeKey IN (?, ?)${this.forUpdate}`)
      .all(projectId, `quick:${projectId}`)) as any[]) {
      const values = JSON.parse(String(row.json)) as Record<string, unknown>;
      if (repos.length) values.repos = repos;
      else delete values.repos;
      (await this.db.prepare('UPDATE settings SET json=? WHERE scopeKey=? AND workflow=?')
        .run(JSON.stringify(values), String(row.scopeKey), String(row.workflow)));
    }
  
    });
  }

  // ─── Task lists ──────────────────────────────────────────────────────────────

  async createList(projectId: string, name: string): Promise<TaskList> {
    return this.db.transaction(async () => {
    (await this.db.lock(`task-num:${projectId}`));

    const ord =
      ((await this.db
        .prepare('SELECT COALESCE(MAX(ord), -1) AS m FROM task_lists WHERE projectId = ?')
        .get(projectId)) as any).m + 1;
    const l: TaskList = { id: newId('list'), projectId, name, createdAt: Date.now(), order: ord };
    (await this.db
      .prepare('INSERT INTO task_lists (id, projectId, name, createdAt, ord) VALUES (?, ?, ?, ?, ?)')
      .run(l.id, l.projectId, l.name, l.createdAt, l.order));
    return l;
  
    });
  }

  async listLists(projectId: string): Promise<TaskList[]> {
    return (
      (await this.db
        .prepare('SELECT * FROM task_lists WHERE projectId = ? ORDER BY ord')
        .all(projectId)) as any[]
    ).map(rowToList);
  }

  // ─── Tasks ──────────────────────────────────────────────────────────────────

  async createTask(input: {
    projectId: string;
    /** Stable activity identity for retry-safe child creation. */
    idempotencyKey?: string;
    listId?: string;
    title: string;
    /** false: `title` is the automatic one (derivedTaskTitle), which follows the
     *  task's prompt; default true, a title someone gave (wiki features/task-titles). */
    titleManual?: boolean;
    workflow: string;
    workflowVersion: string;
    params: TaskParams;
    parentTaskId?: string;
    createdBy?: PrincipalRef;
    createdVia?: TaskCreatedVia;
    assignee?: PrincipalRef;
    delegate?: PrincipalRef;
    confirmationPolicy?: ConfirmationPolicy;
    /** Existing logical task when creating an alternate attempt. */
    intentId?: string;
    /** Effective confirmer snapshot, recorded once for a new logical task. */
    confirmer?: unknown;
  }): Promise<TaskRecord> {
    return this.db.transaction(async () => {

    // Account closure, list and task order and numbers are checked or
    // allocated under their locks; the project (and an alternate's intent) must
    // exist and stay put: deleting or transferring it locks its row.
    const users = [input.createdBy, input.assignee, input.delegate].flatMap(principal => principal?.kind === 'user' ? [principal.userId] : []);
    (await this.db.lock(...[...new Set(users)].sort().map(userId => `account:${userId}`), `task-num:${input.projectId}`));
    if (this.db.dialect === 'postgres') {
      (await this.db.prepare('SELECT 1 FROM projects WHERE id = ? FOR KEY SHARE').get(input.projectId));
      if (input.intentId) (await this.db.prepare('SELECT 1 FROM task_intents WHERE id = ? FOR KEY SHARE').get(input.intentId));
    }
    const creationKey = input.idempotencyKey ? `task-create:${input.idempotencyKey}` : undefined;
    if (creationKey) {
      // The no-op conflict update serializes concurrent retries on PostgreSQL too.
      await this.db.prepare("INSERT INTO kv (k, v) VALUES (?, '') ON CONFLICT(k) DO UPDATE SET v = kv.v").run(creationKey);
      const priorId = await this.kvGet(creationKey);
      if (priorId) {
        const prior = await this.getTask(priorId);
        if (!prior || prior.projectId !== input.projectId || prior.parentTaskId !== input.parentTaskId)
          throw new Error('task creation retry no longer matches its recorded child');
        return prior;
      }
    }

    for (const principal of [input.createdBy, input.assignee, input.delegate])
      if (principal?.kind === 'user' && await this.kvGet(`account-closed:${principal.userId}`)) throw new Error('account is closed');
    await this.assertProjectNotTransferring(input.projectId);
    const listId =
      input.listId ?? (await this.listLists(input.projectId))[0]?.id ?? (await this.createList(input.projectId, 'Tasks')).id;
    const ord =
      ((await this.db
        .prepare('SELECT COALESCE(MAX(ord), -1) AS m FROM tasks WHERE listId = ?')
        .get(listId)) as any).m + 1;
    const id = newId('task');
    const intentId = input.intentId ?? id;
    const attemptNumber = input.intentId
      ? Number(((await this.db.prepare('SELECT COALESCE(MAX(attemptNumber), 0) AS n FROM tasks WHERE intentId = ?').get(intentId)) as any).n) + 1
      : 1;
    const t: TaskRecord = {
      id,
      intentId,
      attemptNumber,
      // Alternate attempts share the root's number. A new logical task receives
      // its number now only when it is being created directly into the queue;
      // drafts receive one in clearDraft(), at their queue transition. The value
      // is allocated by `allocateTaskNum` AFTER the insert so the allocation is a
      // single atomic statement rather than a read-then-write race.
      num: undefined,
      projectId: input.projectId,
      listId,
      title: input.title,
      // A title is someone's unless the caller says it named the task itself.
      titleManual: input.titleManual !== false,
      workflow: input.workflow,
      executionWorkflow: input.workflow,
      workflowVersion: input.workflowVersion,
      params: input.params,
      createdAt: Date.now(),
      order: ord,
      parentTaskId: input.parentTaskId,
      createdBy: input.createdBy,
      ...(input.createdVia ? { createdVia: input.createdVia } : {}),
      assignee: input.assignee,
      delegate: input.delegate,
      confirmationPolicy: input.confirmationPolicy,
    };
    (await this.db
      .prepare(
        `INSERT INTO tasks (id, num, projectId, listId, title, workflow, executionWorkflow, workflowVersion, params, createdAt, ord, parentTaskId, lastView, notes, intentId, attemptNumber, createdBy, assignee, delegate, confirmationPolicy, createdVia, titleManual)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        t.id,
        t.num ?? null,
        t.projectId,
        t.listId,
        t.title,
        t.workflow,
        t.executionWorkflow!,
        t.workflowVersion,
        jsonText(t.params),
        t.createdAt,
        t.order,
        t.parentTaskId ?? null,
        null,
        null,
        intentId,
        attemptNumber,
        jsonOrNull(t.createdBy),
        jsonOrNull(t.assignee),
        jsonOrNull(t.delegate),
        jsonOrNull(t.confirmationPolicy),
        jsonOrNull(t.createdVia),
        t.titleManual ? 1 : 0,
      ));
    // Alternate attempts inherit the logical task's selection times; simply
    // retrying an execution must not make its credentials more frequent/recent.
    const selections: Record<string, number> = {};
    if (input.intentId) {
      const siblings = await this.db.prepare(`SELECT t.params, t.credentialSelections, COALESCE(root.createdAt, t.createdAt) createdAt
        FROM tasks t LEFT JOIN tasks root ON root.id = t.intentId AND root.projectId = t.projectId
        WHERE t.intentId = ? AND t.projectId = ? AND t.id != ?`)
        .all(input.intentId, t.projectId, t.id) as { params: string; createdAt: number; credentialSelections: string | null }[];
      for (const sibling of siblings) for (const [itemId, at] of Object.entries(taskSelectionTimes(
        sibling.credentialSelections, JSON.parse(sibling.params)?._authorization?.capabilities, sibling.createdAt,
      ))) selections[itemId] = Math.max(selections[itemId] ?? 0, at);
    }
    for (const itemId of credentialIds((t.params._authorization as any)?.capabilities)) selections[itemId] ??= t.createdAt;
    await this.db.prepare('UPDATE tasks SET credentialSelections = ? WHERE id = ?').run(JSON.stringify(selections), t.id);
    // A pull request of its task (SPEC §11.1) is part of it, not a numbered task.
    if (!input.intentId && !input.params.draft && !pullRequestOf(t)) t.num = (await this.allocateTaskNum(t.projectId, t.id));
    // A task tavya made for its sponsor stays quiet for them: it reaches them only when it asks.
    if (t.createdBy?.kind === 'user' && !(await this.taskSponsoredBy(t))) (await this.subscribeTask(t.id, t.createdBy));
    if (t.assignee) (await this.subscribeTask(t.id, t.assignee));
    if (!input.intentId) {
      (await this.db.prepare('INSERT INTO task_intents (id, principalAttemptId, confirmer, createdAt) VALUES (?, ?, ?, ?)')
        .run(intentId, id, input.confirmer === undefined ? null : JSON.stringify(input.confirmer), t.createdAt));
    }
    if (creationKey) await this.kvSet(creationKey, t.id);
    return t;
  
    });
  }

  async attemptsOf(taskOrIntentId: string): Promise<TaskRecord[]> {
    const t = (await this.getTask(taskOrIntentId));
    const intentId = t?.intentId ?? taskOrIntentId;
    const tasks = ((await this.db.prepare(`SELECT t.*, COALESCE(t.num, root.num) AS resolvedNum FROM tasks t
      LEFT JOIN tasks root ON root.id=t.intentId WHERE t.intentId = ? ORDER BY t.attemptNumber`).all(intentId)) as any[]).map(rowToTask);
    const projectId = t?.projectId ?? tasks[0]?.projectId;
    return projectId ? (await this.attachTags(projectId, tasks)) : tasks;
  }

  async attemptGroup(taskOrIntentId: string): Promise<{ intentId: string; principalAttemptId: string; committedAttemptId?: string; confirmer?: unknown; otherAttempts?: 'keep' | 'cancel'; attempts: TaskRecord[] } | undefined> {
    const t = (await this.getTask(taskOrIntentId));
    const intentId = t?.intentId ?? taskOrIntentId;
    const r = (await this.db.prepare('SELECT * FROM task_intents WHERE id = ?').get(intentId)) as any;
    if (!r) return undefined;
    return { intentId, principalAttemptId: r.principalAttemptId, committedAttemptId: r.committedAttemptId ?? undefined,
      otherAttempts: r.committedAttemptId ? ((await this.kvGet(`attempt-policy:${intentId}`)) === 'keep' ? 'keep' : 'cancel') : undefined,
      confirmer: r.confirmer == null ? undefined : JSON.parse(r.confirmer), attempts: (await this.attemptsOf(intentId)) };
  }

  /** Dependency checks need the current representative, not its siblings or history.
   * Keep an existing group with a missing principal distinct from no group. */
  async attemptPrincipalState(taskOrIntentId: string): Promise<{ principalAttemptId: string; status?: string } | undefined> {
    const row = (await this.db.prepare(`SELECT i.principalAttemptId,
      json_extract(principal.lastView, '$.status') AS status FROM task_intents i
      LEFT JOIN tasks principal ON principal.id=i.principalAttemptId AND principal.intentId=i.id
      WHERE i.id=COALESCE((SELECT intentId FROM tasks WHERE id=?), ?)`)
      .get(taskOrIntentId, taskOrIntentId)) as { principalAttemptId: string; status: string | null } | undefined;
    return row ? { principalAttemptId: row.principalAttemptId, status: row.status ?? undefined } : undefined;
  }

  /** One row per logical task: only the current principal appears in list/search. */
  async listTasks(projectId: string): Promise<TaskRecord[]> {
    const rows = (await this.db.prepare(`SELECT t.*, COALESCE(t.num, root.num) AS resolvedNum FROM tasks t
      JOIN task_intents i ON i.id=t.intentId AND i.principalAttemptId=t.id
      JOIN tasks root ON root.id=i.id
      WHERE t.projectId=? AND ${notPullRequestSql(this.db.dialect)} ORDER BY root.ord,root.createdAt`).all(projectId)) as any[];
    return (await this.attachTags(projectId, rows.map(rowToTask)));
  }

  /**
   * One compact row per logical task for list/search surfaces.
   *
   * Keep the projection inside SQLite. Selecting `t.*` and deleting messages after
   * rowToTask would still allocate and JSON.parse every transcript in Node — exactly
   * the high-water allocation that made a few hundred tasks consume >1 GiB RSS.
   */
  async listTaskSummaries(projectId: string): Promise<TaskRecord[]> {
    const rows = (await this.db.prepare(`SELECT
        t.id, t.num, t.projectId, t.listId, t.title, t.workflow,
        t.executionWorkflow, t.workflowVersion, t.params, t.createdAt, t.statusChangedAt, t.ord,
        t.parentTaskId, t.createdBy, t.createdVia, t.assignee, t.delegate,
        t.confirmationPolicy, t.intentId, t.attemptNumber, t.notes, t.titleManual,
        CASE WHEN t.lastView IS NULL THEN NULL ELSE json_remove(
          t.lastView, '$.messages', '$.transcripts', '$.reviewInfo'
        ) END AS lastView,
        COALESCE(t.num, root.num) AS resolvedNum
      FROM tasks t
      JOIN task_intents i ON i.id=t.intentId AND i.principalAttemptId=t.id
      JOIN tasks root ON root.id=i.id
      WHERE t.projectId=? AND ${notPullRequestSql(this.db.dialect)} ORDER BY root.ord,root.createdAt`).all(projectId)) as any[];
    return (await this.attachTags(projectId, rows.map(rowToTask)));
  }

  get asyncReadStats() { return this.db.stats; }

  private async readRows<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    return await this.db.prepare(sql).all(...params) as T[];
  }

  async taskSummaryPage(projectId: string, options: { includeArchived?: boolean; limit?: number; offset?: number } = {}) {
    return this.readTaskPage(projectId, options, false, true);
  }

  /** Internal scans do not recount the entire project for every page. Full
   * histories are opt-in; ordinary task lists/search retain compact projection. */
  async *taskReadPages(projectId: string, options: { includeArchived?: boolean; includeConversation?: boolean;
    /** Read only these tasks (an attempt or logical id) and drafts — a `for:` search's candidates. */
    candidateIds?: string[];
    /** Every attempt that passes the archive and candidate filters, not only
     *  principals (the others marked `otherAttempt`): a search shows a task
     *  through any of its attempts that matches. */
    attempts?: boolean } = {}): AsyncGenerator<TaskRecord[], void> {
    // Freeze membership/order using only logical IDs. OFFSET against a changing
    // list can duplicate/skip tasks; slicing this small ID index also avoids
    // rescanning earlier rows on every page. Resolve the current principal when
    // reading each intent, so switching attempts cannot duplicate a logical task.
    const candidates = options.candidateIds;
    const draft = this.db.dialect === 'postgres'
      ? "COALESCE((t.params::jsonb ->> 'draft')::boolean, false)" : "COALESCE(json_extract(t.params, '$.draft'), 0)<>0";
    const narrowed = candidates ? candidates.length
      ? ` AND (${draft} OR t.id IN (${candidates.map(() => '?').join(',')}) OR i.id IN (${candidates.map(() => '?').join(',')}))`
      : ` AND ${draft}` : '';
    const archive = this.taskArchivePredicate(options.includeArchived ?? true);
    // With `attempts` the index lists attempts rather than logical tasks, in the
    // same order with each task's attempts in creation order.
    const identities = await this.readRows<{ id: string }>(`SELECT ${options.attempts ? 't.id' : 'i.id'} FROM tasks t
      JOIN task_intents i ON i.id=t.intentId${options.attempts ? '' : ' AND i.principalAttemptId=t.id'}
      JOIN tasks root ON root.id=i.id WHERE t.projectId=? AND ${notPullRequestSql(this.db.dialect)}${archive}${narrowed}
      ORDER BY root.ord, root.createdAt, root.id${options.attempts ? ', t.attemptNumber, t.id' : ''}`,
    [projectId, ...(candidates ?? []), ...(candidates ?? [])]);
    for (let offset = 0; offset < identities.length; offset += 200) {
      const ids = identities.slice(offset, offset + 200).map(row => row.id);
      const page = await this.readTaskPage(projectId, { includeArchived: true },
        options.includeConversation ?? false, false, ids, options.attempts);
      const positions = new Map(ids.map((id, index) => [id, index]));
      const key = (task: TaskRecord) => options.attempts ? task.id : task.intentId!;
      page.tasks.sort((a, b) => positions.get(key(a))! - positions.get(key(b))!);
      if (page.tasks.length) yield page.tasks;
    }
  }

  async listTasksAsync(projectId: string, includeConversation = true): Promise<TaskRecord[]> {
    const tasks: TaskRecord[] = [];
    for await (const page of this.taskReadPages(projectId, { includeConversation })) tasks.push(...page);
    return tasks;
  }

  private taskArchivePredicate(includeArchived?: boolean): string {
    return includeArchived ? '' : this.db.dialect === 'postgres'
      ? " AND COALESCE((t.params::jsonb ->> 'archived')::boolean, false)=false"
      : " AND COALESCE(json_extract(t.params, '$.archived'), 0)=0";
  }

  /** A page of logical tasks, each read as its principal; or with `attempts`,
   *  the attempts `ids` names, each other than its task's principal marked
   *  `otherAttempt`. */
  private async readTaskPage(projectId: string,
    options: { includeArchived?: boolean; limit?: number; offset?: number },
    includeConversation: boolean, includeTotal: boolean, ids?: string[], attempts = false) {
    const limit = options.limit ?? 200, offset = options.offset ?? 0;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(offset) || offset < 0)
      throw new Error('limit must be 1–200 and offset must be a non-negative integer');
    const selection = ids ? ` AND ${attempts ? 't' : 'i'}.id IN (${ids.map(() => '?').join(',')})` : '';
    const from = `FROM tasks t JOIN task_intents i ON i.id=t.intentId${attempts ? '' : ' AND i.principalAttemptId=t.id'}
      JOIN tasks root ON root.id=i.id WHERE t.projectId=? AND ${notPullRequestSql(this.db.dialect)}${this.taskArchivePredicate(options.includeArchived)}${selection}`;
    const params = [projectId, ...(ids ?? [])];
    const projection = includeConversation ? 't.*' : `t.id, t.num, t.projectId, t.listId, t.title, t.workflow,
      t.executionWorkflow, t.workflowVersion, t.params, t.createdAt, t.statusChangedAt, t.ord, t.parentTaskId,
      t.createdBy, t.createdVia, t.assignee, t.delegate, t.confirmationPolicy, t.intentId, t.attemptNumber, t.notes, t.titleManual,
      json_remove(t.lastView, '$.messages', '$.transcripts', '$.reviewInfo') AS lastView`;
    const rows = await this.readRows<any>(`SELECT ${projection},
      COALESCE(t.num, root.num) AS resolvedNum${attempts ? ', CASE WHEN i.principalAttemptId=t.id THEN 0 ELSE 1 END AS otherAttempt' : ''} ${from}
      ORDER BY root.ord, root.createdAt, root.id${attempts ? ', t.attemptNumber, t.id' : ''} LIMIT ? OFFSET ?`, [...params, limit, offset]);
    const [count] = includeTotal
      ? await this.readRows<{ total: number }>(`SELECT COUNT(*) AS total ${from}`, params) : [];
    const tasks = rows.map(rowToTask);
    if (tasks.length) {
      const ids = tasks.map(task => task.id), placeholders = ids.map(() => '?').join(',');
      const tags = await this.readRows<{ taskId: string; tagId: string }>(
        `SELECT taskId, tagId FROM task_tags WHERE taskId IN (${placeholders})`, ids);
      const subscribers = await this.readRows<{ taskId: string; principal: string }>(
        `SELECT taskId, principal FROM task_subscribers WHERE taskId IN (${placeholders}) ORDER BY createdAt`, ids);
      const byId = new Map(tasks.map(task => [task.id, task]));
      for (const row of tags) (byId.get(row.taskId)!.tags ??= []).push(row.tagId);
      for (const row of subscribers) byId.get(row.taskId)!.subscribers!.push(JSON.parse(row.principal));
      const readAudience = this.audienceReader();
      for (const task of tasks) if (task.confirmationPolicy)
        task.reviewers = await runAudienceAsync(reviewAudience(task), readAudience);
    }
    return { tasks, total: Number(count?.total ?? 0), offset };
  }

  /** Project default is read at Review time, including for already-running tasks. */
  async otherAttemptsDefault(taskId: string): Promise<'ask' | 'keep' | 'cancel'> {
    const projectId = await this.taskProjectIdAsync(taskId);
    const value = projectId && (await this.getSettings(projectId, '__common__'))?.otherAttempts;
    return value === 'keep' || value === 'cancel' ? value : 'ask';
  }

  /** Freeze the group's disposition at first Merge admission. Old reservations
   * without an explicit policy retain their exclusive, cancel-siblings meaning. */
  async claimAttempt(taskId: string): Promise<{ accepted: boolean; cancel: string[] }> {
    return this.db.transaction(async () => {

    const t = (await this.getTask(taskId));
    if (!t?.intentId) return { accepted: true, cancel: [] };
    // Exactly one attempt of an exclusive group is committed.
    (await this.lockIntent(t.intentId));
    (await this.db.exec('BEGIN IMMEDIATE'));
    try {
      let group = (await this.attemptGroup(t.intentId))!;
      if (!group.committedAttemptId) {
        const choice = (await this.kvGet(`attempt-choice:${taskId}`)) ?? (await this.otherAttemptsDefault(taskId));
        const policy = choice === 'cancel' ? 'cancel' : 'keep';
        (await this.kvSet(`attempt-policy:${t.intentId}`, policy));
        (await this.db.prepare('UPDATE task_intents SET committedAttemptId=?, principalAttemptId=? WHERE id=?')
          .run(taskId, taskId, t.intentId));
        group = (await this.attemptGroup(t.intentId))!;
      }
      const accepted = group.otherAttempts === 'keep' || group.committedAttemptId === taskId;
      const cancel = group.otherAttempts === 'keep' ? [] : accepted
        ? group.attempts.filter((a) => a.id !== taskId && !['cancelled', 'done', 'failed'].includes(a.lastView?.status ?? '')).map((a) => a.id)
        : [taskId];
      (await this.db.exec('COMMIT'));
      return { accepted, cancel };
    } catch (error) {
      (await this.db.exec('ROLLBACK'));
      throw error;
    }
  
    });
  }

  async markDraftSuperseded(taskId: string, winnerId: string) {
    return this.db.transaction(async () => {

    (await this.lockTask(taskId));
    const t = (await this.getTask(taskId));
    if (!t?.params.draft) return;
    const view: TaskView = {
      taskId, title: t.title, workflow: t.workflow, stage: 'cancelled', status: 'cancelled',
      messages: [], actions: [], state: { supersededBy: winnerId }, updatedAt: Date.now(),
    };
    (await this.patchTaskParams(taskId, { draft: false, archived: true }));
    // A draft never ran: closing it is bookkeeping, not a lifecycle to report.
    (await this.saveView(taskId, view, undefined, undefined, undefined, { lifecycleEvent: false }));
  
    });
  }

  /** Select the list representative without changing the Merge commitment. */
  async setPrincipalAttempt(taskId: string) {
    return this.db.transaction(async () => {

    const task = (await this.getTask(taskId));
    if (!task?.intentId) throw new Error('attempt not found');
    (await this.lockTask(taskId));
    (await this.lockIntent(task.intentId));
    const changed = (await this.db.prepare(`UPDATE task_intents SET principalAttemptId=?
      WHERE id=? AND committedAttemptId IS NULL
      AND EXISTS (SELECT 1 FROM tasks WHERE id=?
        AND COALESCE(json_extract(lastView, '$.status'), '') NOT IN ('cancelled', 'failed'))`)
      .run(taskId, task.intentId, taskId));
    if (!Number(changed.changes)) throw new Error('Only eligible attempts can be selected before Merge commitment');
  
    });
  }

  /** Re-elect after principal cancellation. Drafts and live attempts are eligible. */
  async electPrincipal(intentId: string) {
    return this.db.transaction(async () => {
    (await this.lockIntent(intentId));

    const g = (await this.attemptGroup(intentId));
    if (!g || (g.committedAttemptId && g.otherAttempts !== 'keep')) return;
    // Preserve manual selection while healthy. Kept alternatives may also take
    // over from a failed/cancelled principal after admission, without changing policy.
    const principal = g.attempts.find((a) => a.id === g.principalAttemptId);
    if (principal && !['cancelled', 'failed'].includes(principal.lastView?.status ?? '')) return;
    const eligible = g.attempts.find((a) => a.lastView?.status !== 'cancelled' && a.lastView?.status !== 'failed');
    if (eligible) (await this.db.prepare('UPDATE task_intents SET principalAttemptId=? WHERE id=?').run(eligible.id, intentId));
  
    });
  }

  /**
   * Write the shared Review route of a logical task. It is shared across attempts
   * (activities/core.ts) — never per-attempt — so this is the only writer.
   *
   * The unstarted-only guard exists because the *task form* has no idea whether a live
   * attempt's gate has already played; one that has not started (a draft, a task
   * waiting for its trigger, a series, whose runs each copy the route) has none. `inFlight` is the caller (KarmaxApi.updateParams)
   * saying the live workflow itself accepted the edit, which means it authoritatively
   * had not consumed the route yet: the route is `untilUsed`, not `queue` (SPEC §4.5/§5.5).
   */
  async setIntentConfirmer(intentId: string, field: string, confirmer: unknown, opts?: { inFlight?: boolean }) {
    return this.db.transaction(async () => {
    // Whether every attempt is still unstarted is decided under their rows.
    if (this.db.dialect === 'postgres') (await this.db.prepare('SELECT id FROM tasks WHERE intentId = ? ORDER BY id FOR UPDATE').all(intentId));
    (await this.lockIntent(intentId));

    const attempts = (await this.attemptsOf(intentId));
    const group = (await this.attemptGroup(intentId));
    if (!opts?.inFlight && attempts.some((a) => !taskUnstarted(a.params))) {
      // Full-form replacement includes disabled controls too. Re-sending the
      // existing shared value is harmless; only an actual divergence is locked.
      if (JSON.stringify(group?.confirmer) === JSON.stringify(confirmer)) return;
      throw new Error('the confirmer is shared; edit it on the task page while its Review gate is still open');
    }
    (await this.db.prepare('UPDATE task_intents SET confirmer=? WHERE id=?').run(JSON.stringify(confirmer), intentId));
    for (const a of attempts) (await this.patchTaskParams(a.id, { [field]: confirmer }));
  
    });
  }

  async taskMetadata(id: string): Promise<TaskRecord | undefined> {
    const row = (await this.db.prepare(`SELECT id, num, projectId, listId, title, workflow,
      executionWorkflow, workflowVersion, params, createdAt, statusChangedAt, ord, parentTaskId,
      createdBy, assignee, delegate, confirmationPolicy, intentId, attemptNumber,
      notes, titleManual, lastView FROM tasks WHERE id=?`).get(id)) as any;
    return row ? rowToTask(row) : undefined;
  }

  async taskMetadataAsync(id: string): Promise<TaskRecord | undefined> {
    const [row] = await this.readRows<any>(`SELECT t.id, t.num, t.projectId, t.listId, t.title, t.workflow,
      t.executionWorkflow, t.workflowVersion, t.params, t.createdAt, t.statusChangedAt, t.ord, t.parentTaskId,
      t.createdBy, t.createdVia, t.assignee, t.delegate, t.confirmationPolicy, t.intentId, t.attemptNumber,
      t.notes, t.titleManual, t.lastView, COALESCE(t.num, root.num) AS resolvedNum FROM tasks t
      LEFT JOIN tasks root ON root.id=t.intentId WHERE t.id=?`, [id]);
    return row ? rowToTask(row) : undefined;
  }

  async taskSnapshotAsync(id: string): Promise<TaskView | undefined> {
    const [row] = await this.readRows<any>('SELECT lastView, conversation FROM tasks WHERE id=?', [id]);
    return row ? rowToTaskView(row) : undefined;
  }

  async getTaskAsync(id: string): Promise<TaskRecord | undefined> {
    const [row] = await this.readRows<any>(`SELECT t.*, COALESCE(t.num, root.num) AS resolvedNum FROM tasks t
      LEFT JOIN tasks root ON root.id=t.intentId WHERE t.id=?`, [id]);
    if (!row) return undefined;
    const task = rowToTask(row);
    const tags = await this.readRows<{ tagId: string }>('SELECT tagId FROM task_tags WHERE taskId=?', [id]);
    if (tags.length) task.tags = tags.map(tag => tag.tagId);
    const subscribers = await this.readRows<{ principal: string }>(
      'SELECT principal FROM task_subscribers WHERE taskId=? ORDER BY createdAt, rowid', [id]);
    task.subscribers = subscribers.map(subscriber => JSON.parse(subscriber.principal));
    if (task.confirmationPolicy) task.reviewers = await runAudienceAsync(reviewAudience(task), this.audienceReader());
    return task;
  }

  async attemptCommitAsync(taskId: string): Promise<{ committedAttemptId?: string }> {
    const [row] = await this.readRows<{ committedAttemptId: string | null }>(`SELECT i.committedAttemptId
      FROM task_intents i JOIN tasks t ON t.intentId=i.id WHERE t.id=?`, [taskId]);
    return { committedAttemptId: row?.committedAttemptId ?? undefined };
  }

  async kvGetAsync(key: string): Promise<string | undefined> {
    const [row] = await this.readRows<{ v: string }>('SELECT v FROM kv WHERE k=?', [key]);
    return row?.v;
  }

  async withPendingReviewInfoAsync(taskId: string, view: TaskView): Promise<TaskView> {
    const raw = await this.kvGetAsync(`pending-review:${taskId}`);
    return raw ? { ...view, reviewInfo: { ...view.reviewInfo, ...JSON.parse(raw) } } : view;
  }

  /** Poll task liveness without loading its conversation or subscriber graph. */
  async taskExecutionState(id: string): Promise<{ status?: string; agentTurn: boolean } | undefined> {
    const row = await this.db.prepare(`SELECT json_extract(lastView, '$.status') AS status,
      json_extract(lastView, '$.agentTurn') IS NOT NULL AS agentTurn FROM tasks WHERE id = ?`).get(id) as any;
    return row ? { status: row.status ?? undefined, agentTurn: Boolean(row.agentTurn) } : undefined;
  }

  async getTask(id: string): Promise<TaskRecord | undefined> {
    const r = (await this.db.prepare(`SELECT t.*, COALESCE(t.num, root.num) AS resolvedNum FROM tasks t
      LEFT JOIN tasks root ON root.id=t.intentId WHERE t.id = ?`).get(id)) as any;
    if (!r) return undefined;
    const t = rowToTask(r);
    const tags = (await this.tagsFor(id));
    if (tags.length) t.tags = tags;
    t.subscribers = (await this.subscribersFor(id));
    if (t.confirmationPolicy) t.reviewers = (await this.reviewAudience(t));
    return t;
  }

  /** Each child's list fields, archived children included, for its parent's
   * Sub-tasks panel (`TaskView.subTaskSummaries`). */
  async childTaskSummaries(parentTaskId: string): Promise<ChildTaskSummary[]> {
    const rows = await this.readRows<TaskSummaryRow & { params: string }>(
      // Children spawned in one turn share a millisecond and ids end in random
      // bytes; `ord` is the list position allocated at insert on both databases.
      `SELECT t.id, ${TASK_NUMBER_SQL}, t.title, t.workflow, t.lastView, t.params FROM tasks t ${TASK_NUMBER_JOINS}
      WHERE t.parentTaskId = ? ORDER BY t.createdAt, t.ord, t.rowid`, [parentTaskId]);
    return rows.map((row) => {
      const summary = taskSummary(row, row.params);
      // A pull request of the parent (SPEC §11.1) is part of it, not a sub-task:
      // said by its own record, so the page shows it under Branches whatever
      // the parent's run remembers (pramana#102).
      const of = pullRequestOf({ parentTaskId, params: JSON.parse(row.params) });
      if (!of) return summary;
      const view = row.lastView ? JSON.parse(row.lastView) as TaskView : undefined;
      const target = view?.targetBranch;
      // The provider's pull request it opened, so the page can link it.
      const opened = view?.prs?.[0] ?? view?.pr;
      const pr = opened?.number != null && opened.url
        ? { number: opened.number, url: opened.url, ...(opened.merged ? { merged: true } : {}), ...(opened.state ? { state: opened.state } : {}) }
        : undefined;
      return { ...summary, pullRequest: { checkout: of.checkout, ...(target ? { target } : {}), ...(pr ? { pr } : {}) } };
    });
  }

  /** Every task forked from this one's agents, forks of forks included, archived
   * ones too, for its Agent forks panel (`TaskView.forkSummaries`). Forks are
   * found within the source's project, like the panel's live task list. */
  async forkTaskSummaries(sourceTaskId: string): Promise<ForkTaskSummary[]> {
    const rows = await this.readRows<TaskSummaryRow & { params: string }>(`SELECT t.id, ${TASK_NUMBER_SQL}, t.title, t.workflow, t.lastView,
      t.params FROM tasks t JOIN tasks source ON source.projectId = t.projectId ${TASK_NUMBER_JOINS}
      WHERE source.id = ? AND t.id <> source.id AND t.params LIKE ? ORDER BY t.createdAt, t.ord, t.rowid`,
    [sourceTaskId, '%"resumeFrom"%']);
    const candidates = rows.map((row) => ({ row, forkOf: taskForkSourceIds(JSON.parse(row.params)) }));
    const reached = new Set([sourceTaskId]);
    for (let grew = true; grew;) {
      grew = false;
      for (const { row, forkOf } of candidates)
        if (!reached.has(row.id) && forkOf.some((id) => reached.has(id))) { reached.add(row.id); grew = true; }
    }
    return candidates.filter(({ row }) => row.id !== sourceTaskId && reached.has(row.id))
      .map(({ row, forkOf }) => ({ ...taskSummary(row), forkOf: forkOf.filter((id) => reached.has(id)) }));
  }

  /** Every task this one was forked from, their sources included, archived ones
   * too, oldest first, for its Forked from panel (`TaskView.forkSourceSummaries`).
   * Sources are found within the fork's project, like its forks. */
  async forkSourceTaskSummaries(taskId: string): Promise<ForkTaskSummary[]> {
    const [task] = await this.readRows<{ projectId: string; params: string }>('SELECT projectId, params FROM tasks WHERE id = ?', [taskId]);
    if (!task) return [];
    const forkOf = new Map<string, string[]>();
    const seen = new Set([taskId]);
    let next = taskForkSourceIds(JSON.parse(task.params));
    while ((next = next.filter((id) => !seen.has(id))).length) {
      for (const id of next) seen.add(id);
      const rows = await this.readRows<{ id: string; params: string }>(`SELECT id, params FROM tasks
        WHERE projectId = ? AND id IN (${next.map(() => '?').join(',')})`, [task.projectId, ...next]);
      next = [];
      for (const row of rows) { const sources = taskForkSourceIds(JSON.parse(row.params)); forkOf.set(row.id, sources); next.push(...sources); }
    }
    if (!forkOf.size) return [];
    const rows = await this.readRows<TaskSummaryRow>(`SELECT t.id, ${TASK_NUMBER_SQL}, t.title, t.workflow, t.lastView FROM tasks t ${TASK_NUMBER_JOINS}
      WHERE t.id IN (${[...forkOf.keys()].map(() => '?').join(',')}) ORDER BY t.createdAt, t.ord, t.rowid`, [...forkOf.keys()]);
    return rows.map((row) => ({ ...taskSummary(row), forkOf: forkOf.get(row.id)!.filter((id) => forkOf.has(id)) }));
  }

  /** Resolve a task by its per-project sequential number (SPEC §10.6): its
   * principal attempt, or the one `attempt` numbers. */
  async taskPointerByNumAsync(projectId: string, num: number, attempt?: number): Promise<TaskPointer | undefined> {
    const [row] = await this.readRows<{ id: string }>(`SELECT t.id FROM tasks root
      JOIN task_intents i ON i.id=root.intentId
      JOIN tasks t ON ${attempt === undefined ? 't.id=i.principalAttemptId' : 't.intentId=i.id AND t.attemptNumber=?'}
      WHERE root.projectId=? AND root.num=?`, [...(attempt === undefined ? [] : [attempt]), projectId, num]);
    return row && this.taskPointerAsync(row.id);
  }

  /** What a task's address is made of (domain/console-links.ts taskPath). */
  async taskPointerAsync(id: string): Promise<TaskPointer | undefined> {
    const [row] = await this.readRows<TaskNumberRow & { id: string; projectId: string }>(
      `SELECT t.id, t.projectId, ${TASK_NUMBER_SQL} FROM tasks t ${TASK_NUMBER_JOINS} WHERE t.id=?`, [id]);
    return row && { id: row.id, projectId: row.projectId, ...taskNumber(row) };
  }

  async getTaskByNum(projectId: string, num: number): Promise<TaskRecord | undefined> {
    const r = (await this.db.prepare(`SELECT i.principalAttemptId AS id FROM tasks root
      JOIN task_intents i ON i.id=root.intentId WHERE root.projectId=? AND root.num=?`).get(projectId, num)) as any;
    return r ? (await this.getTask(r.id)) : undefined;
  }

  /** Every attempt execution. Internal lifecycle work must opt into this explicitly. */
  async listTaskAttempts(projectId: string): Promise<TaskRecord[]> {
    const tasks = (
      (await this.db
        .prepare('SELECT * FROM tasks WHERE projectId = ? ORDER BY ord, createdAt')
        .all(projectId)) as any[]
    ).map(rowToTask);
    return (await this.attachTags(projectId, tasks));
  }

  /** Reconciliation needs every live attempt, but neither tags nor full conversations. */
  async listReconciliationCandidates(projectId: string): Promise<TaskRecord[]> {
    const rows = await this.db.prepare(`SELECT id, num, projectId, listId, title, workflow,
      executionWorkflow, workflowVersion, params, createdAt, ord, parentTaskId,
      createdBy, assignee, delegate, confirmationPolicy, intentId, attemptNumber,
      notes, lastView FROM tasks WHERE projectId=?
      AND COALESCE(json_extract(lastView, '$.status'), '') NOT IN ('done', 'failed', 'cancelled')
      AND COALESCE(LOWER(CAST(json_extract(params, '$.draft') AS TEXT)), '') NOT IN ('true', '1')
      AND COALESCE(json_extract(params, '$.triggerState'), '') <> 'armed'
      AND COALESCE(LOWER(CAST(json_extract(params, '$.repeatable') AS TEXT)), '') NOT IN ('true', '1')
      ORDER BY ord, createdAt`).all(projectId) as any[];
    return rows.map(rowToTask);
  }

  /** A project's open tasks that may be waiting or stopped for a machine, with
   * their params and a light view (no conversation): those a changed Task-default
   * max price may free (KarmaxApi.setExecutionPolicy). */
  async tasksMaybeWaitingForMachine(projectId: string): Promise<TaskRecord[]> {
    const rows = await this.db.prepare(`SELECT id, num, projectId, listId, title, workflow,
      executionWorkflow, workflowVersion, params, createdAt, ord, parentTaskId,
      createdBy, assignee, delegate, confirmationPolicy, intentId, attemptNumber, notes,
      CASE WHEN lastView IS NULL THEN NULL ELSE json_remove(lastView, '$.messages', '$.transcripts', '$.reviewInfo') END AS lastView
      FROM tasks WHERE projectId=?
      AND COALESCE(json_extract(lastView, '$.status'), '') IN ('waiting', 'blocked')
      ORDER BY ord, createdAt`).all(projectId);
    return rows.map((row) => rowToTask(row));
  }

  /** Tasks currently armed on a trigger (stored-not-started), across all projects.
   *  The durable source of truth the dispatcher re-arms from on boot (SPEC §3.3).
   *
   *  Filtered in SQL. The predicate used to run in JS over `SELECT *` across the
   *  WHOLE tasks table, hydrating every row — including every full `lastView`
   *  transcript — at every boot, to find the handful of armed rows. */
  async listArmedTasks(): Promise<TaskRecord[]> {
    return ((await this.db.prepare(`SELECT id, num, projectId, listId, title, workflow,
      executionWorkflow, workflowVersion, params, createdAt, ord, parentTaskId,
      createdBy, createdVia, assignee, delegate, confirmationPolicy, intentId, attemptNumber,
      notes, lastView FROM tasks
      WHERE json_extract(params, '$.triggerState') = 'armed' ORDER BY createdAt`).all()) as any[])
      .map(rowToTask);
  }

  /** Permanent co-ordinators whose run failed outright, with when it failed and
   * how many times in a row it has (wiki features/coordinator): each is
   * restarted once its backoff has passed. */
  async failedCoordinators(): Promise<Array<{ id: string; failedAt: number; failures: number }>> {
    const rows = (await this.db.prepare(`SELECT id, params, statusChangedAt, json_extract(lastView, '$.state.coordinatorFailures') AS failures FROM tasks
      WHERE json_extract(params, '$.coordinator') IS NOT NULL AND json_extract(lastView, '$.status') = 'failed'
      ORDER BY createdAt`).all()) as Array<{ id: string; params: unknown; statusChangedAt?: number | string | null; failures?: number | string | null }>;
    return rows.flatMap((row) => {
      const setting = coordinatorSetting(typeof row.params === 'string' ? JSON.parse(row.params) : row.params as Record<string, unknown>);
      // Before the column was kept, a failure counts as long ago.
      const failedAt = Number(row.statusChangedAt ?? 0);
      const failures = Number(row.failures ?? 0);
      return setting ? [{ id: row.id, failedAt: Number.isFinite(failedAt) ? failedAt : 0, failures: Number.isFinite(failures) ? failures : 0 }] : [];
    });
  }

  /** Every permanent co-ordinator, with its params (wiki features/coordinator
   * § Role prompt: the boot refresh of role prompts nobody edited). */
  async coordinatorTasks(): Promise<Array<{ id: string; projectId: string; params: Record<string, unknown>; status?: string }>> {
    const rows = (await this.db.prepare(`SELECT id, projectId, params, json_extract(lastView, '$.status') AS status FROM tasks
      WHERE json_extract(params, '$.coordinator') IS NOT NULL ORDER BY createdAt`).all()) as Array<{ id: string; projectId: string; params: unknown; status?: string | null }>;
    return rows.flatMap((row) => {
      const params = (typeof row.params === 'string' ? JSON.parse(row.params) : row.params) as Record<string, unknown>;
      return coordinatorSetting(params) ? [{ id: row.id, projectId: row.projectId, params, ...(row.status ? { status: row.status } : {}) }] : [];
    });
  }

  /** Runs spawned from a series (repeatable template), newest first, archived
   *  ones included. Filtered in SQL, and without their conversations: a daily
   *  series has hundreds of runs, and its lists need each one's status only. */
  async runsOf(seriesId: string): Promise<TaskRecord[]> {
    return ((await this.db.prepare(`SELECT
        id, num, projectId, listId, title, workflow, executionWorkflow, workflowVersion, params, createdAt,
        statusChangedAt, ord, parentTaskId, createdBy, createdVia, assignee, delegate, confirmationPolicy,
        intentId, attemptNumber, notes,
        CASE WHEN lastView IS NULL THEN NULL ELSE json_remove(lastView, '$.messages', '$.transcripts', '$.reviewInfo') END AS lastView
      FROM tasks WHERE json_extract(params, '$.runOf') = ? ORDER BY createdAt DESC`).all(seriesId)) as any[])
      .map(rowToTask);
  }

  /** How many runs each series has spawned, archived ones included (0 for none). */
  async runCounts(seriesIds: string[]): Promise<Map<string, number>> {
    const counts = new Map(seriesIds.map((id) => [id, 0]));
    if (!seriesIds.length) return counts;
    const rows = (await this.db.prepare(`SELECT json_extract(params, '$.runOf') AS series, COUNT(*) AS n FROM tasks
      WHERE json_extract(params, '$.runOf') IN (${seriesIds.map(() => '?').join(',')})
      GROUP BY json_extract(params, '$.runOf')`).all(...seriesIds)) as { series: string; n: number | string }[];
    for (const row of rows) counts.set(row.series, Number(row.n));
    return counts;
  }

  /** The status of some of a parent's children, without their conversations. */
  async childTaskStates(parentTaskId: string, childTaskIds: string[]): Promise<
    { id: string; status?: string; stage?: string; lifecycleReplacement: boolean }[]> {
    if (!childTaskIds.length) return [];
    const rows = (await this.db.prepare(`SELECT id, json_extract(lastView, '$.status') status,
        json_extract(lastView, '$.stage') stage, json_extract(lastView, '$.state.lifecycleReplacement') replaced
      FROM tasks WHERE parentTaskId = ? AND id IN (${childTaskIds.map(() => '?').join(', ')})`)
      .all(parentTaskId, ...childTaskIds)) as { id: string; status?: string | null; stage?: string | null; replaced?: unknown }[];
    return rows.map((row) => ({ id: row.id, status: row.status ?? undefined, stage: row.stage ?? undefined,
      lifecycleReplacement: row.replaced === true || row.replaced === 1 || row.replaced === 'true' }));
  }

  async childTasks(parentTaskId: string): Promise<TaskRecord[]> {
    const tasks = (
      (await this.db.prepare('SELECT * FROM tasks WHERE parentTaskId = ? ORDER BY createdAt').all(parentTaskId)) as any[]
    ).map(rowToTask);
    for (const t of tasks) {
      const tags = (await this.tagsFor(t.id));
      if (tags.length) t.tags = tags;
    }
    return tasks;
  }

  /** Hydrate `tags` onto a batch of a project's tasks with a single join query (no N+1). */
  private async attachTags(projectId: string, tasks: TaskRecord[]): Promise<TaskRecord[]> {
    if (!tasks.length) return tasks;
    const rows = (await this.db
      .prepare('SELECT tt.taskId AS taskId, tt.tagId AS tagId FROM task_tags tt JOIN tasks t ON t.id = tt.taskId WHERE t.projectId = ?')
      .all(projectId)) as any[];
    const byTask = new Map<string, string[]>();
    for (const r of rows) (byTask.get(r.taskId) ?? byTask.set(r.taskId, []).get(r.taskId)!).push(r.tagId);
    for (const t of tasks) { const ids = byTask.get(t.id); if (ids?.length) t.tags = ids; }
    const subscribers = (await this.db.prepare(`SELECT s.taskId, s.principal FROM task_subscribers s
      JOIN tasks t ON t.id=s.taskId WHERE t.projectId=? ORDER BY s.createdAt`).all(projectId)) as any[];
    const bySubscriber = new Map<string, PrincipalRef[]>();
    for (const r of subscribers) (bySubscriber.get(r.taskId) ?? bySubscriber.set(r.taskId, []).get(r.taskId)!).push(JSON.parse(r.principal));
    const readAudience = this.audienceReader();
    for (const t of tasks) {
      t.subscribers = bySubscriber.get(t.id) ?? [];
      if (t.confirmationPolicy) t.reviewers = await runAudienceAsync(reviewAudience(t), readAudience);
    }
    return tasks;
  }

  /** Turn-local review tools must survive cancellation before TurnResult is returned.
   * Keep only explicitly supplied fields; workflow-owned completion/diffs stay intact. */
  async checkpointReviewInfo(taskId: string, info: ReviewInfo): Promise<void> {
    return this.db.transaction(async () => {
    (await this.lockTask(taskId));

    const previous = (await this.kvGet(`pending-review:${taskId}`));
    const supplied = Object.fromEntries(Object.entries(info).filter(([, value]) => value !== undefined));
    (await this.kvSet(`pending-review:${taskId}`, JSON.stringify({ ...(previous ? JSON.parse(previous) : {}), ...supplied })));
    const view = (await this.taskMetadata(taskId))?.lastView;
    if (view) (await this.db.prepare('UPDATE tasks SET lastView = ? WHERE id = ?')
      .run(jsonText((await this.withPendingReviewInfo(taskId, view))), taskId));
  
    });
  }

  async withPendingReviewInfo(taskId: string, view: TaskView): Promise<TaskView> {
    const raw = (await this.kvGet(`pending-review:${taskId}`));
    return raw ? { ...view, reviewInfo: { ...view.reviewInfo, ...JSON.parse(raw) } } : view;
  }

  /**
   * Would this publication be older than one the task has already saved? A
   * run's later publication supersedes its earlier ones, and a run's successor
   * supersedes all of it: once a new run has published, only a straggler of the
   * old run can still arrive. Equal positions are the same publication retried,
   * or siblings of one workflow task, and are admitted.
   */
  async viewPublicationStale(taskId: string, order: ViewPublicationOrder): Promise<boolean> {
    const raw = (await this.kvGet(`view-order:${taskId}`));
    const state = raw ? JSON.parse(raw) as ViewOrderState : undefined;
    if (!state) return false;
    if (state.retired.includes(order.runId)) return true;
    return state.runId === order.runId
      && (order.seq < state.seq || (order.seq === state.seq && (order.revision ?? -1) < state.revision));
  }

  /** Stop admitting publications from a run the platform stopped itself (a
   * manual Done): no successor run will publish to retire it. */
  async retireViewRun(taskId: string, runId: string): Promise<void> {
    return this.db.transaction(async () => {
      (await this.lockTask(taskId));
      const raw = (await this.kvGet(`view-order:${taskId}`));
      const state = raw ? JSON.parse(raw) as ViewOrderState : undefined;
      if (state?.retired.includes(runId)) return;
      const retired = [...(state?.retired ?? []), runId].slice(-RETIRED_VIEW_RUNS);
      (await this.kvSet(`view-order:${taskId}`, JSON.stringify({ runId: state?.runId ?? '', seq: state?.seq ?? 0,
        revision: state?.revision ?? -1, retired })));
    });
  }

  private async admitViewPublication(taskId: string, order: ViewPublicationOrder): Promise<boolean> {
    if ((await this.viewPublicationStale(taskId, order))) return false;
    const raw = (await this.kvGet(`view-order:${taskId}`));
    const state = raw ? JSON.parse(raw) as ViewOrderState : undefined;
    const retired = state && state.runId && state.runId !== order.runId && !state.retired.includes(state.runId)
      ? [...state.retired, state.runId].slice(-RETIRED_VIEW_RUNS) : state?.retired ?? [];
    (await this.kvSet(`view-order:${taskId}`, JSON.stringify({ runId: order.runId, seq: order.seq,
      revision: order.revision ?? -1, retired } satisfies ViewOrderState)));
    return true;
  }

  /**
   * DB-2: keeping each superseded full copy of a conversation until the task
   * settled grew kv with the square of a long conversation's length. Once the
   * task row holds `reference`, drop the snapshots nothing can read again:
   * older ones of its run and those of runs a newer run has replaced, except
   * what the run `retain`s (delta bases, turn transcripts and publications in
   * flight, each read again on a retry). A newer snapshot of the run may be a
   * concurrent publication's and is left alone.
   */
  private async dropSupersededSnapshots(taskId: string, reference: string, retain: string[]): Promise<void> {
    const position = (candidate: string) => {
      const split = candidate.lastIndexOf(':');
      const revision = Number(candidate.slice(split + 1));
      return split > 0 && Number.isSafeInteger(revision) ? { runId: candidate.slice(0, split), revision } : undefined;
    };
    const own = position(reference);
    const raw = (await this.kvGet(`view-order:${taskId}`));
    const retired = new Set(raw ? (JSON.parse(raw) as ViewOrderState).retired : []);
    const prefix = `view-conversation:${taskId}:`;
    const keys = (await this.db.prepare(`SELECT k FROM kv WHERE ${this.kvRangeKey()}>=? AND ${this.kvRangeKey()}<?`)
      .all(prefix, `view-conversation:${taskId};`)) as Array<{ k: string }>;
    for (const { k } of keys) {
      const candidate = k.slice(prefix.length);
      const held = position(candidate);
      if (candidate === reference || retain.includes(candidate) || !held) continue;
      if ((held.runId === own?.runId && held.revision < own.revision) || retired.has(held.runId))
        (await this.db.prepare('DELETE FROM kv WHERE k=?').run(k));
    }
  }

  /** PL-10: a finished task asks nobody anything (`settleTaskRequests`); each
   * withdrawal or Ignore discharges the recipients' inbox like a decision would. */
  private async settleRequests(projectId: string, taskId: string, status: string): Promise<void> {
    const organizationId = (await this.getProject(projectId))?.organizationId ?? 'org_personal';
    (await settleTaskRequests(this, organizationId, taskId, status));
  }

  /** Does the task's stored conversation make `reference`'s snapshot unnecessary
   * (the same run, at the same or a later revision)? */
  async conversationSupersedesReference(taskId: string, reference: string): Promise<boolean> {
    const current = (await this.db.prepare('SELECT conversationRef FROM tasks WHERE id=?').get(taskId)) as { conversationRef?: string | null } | undefined;
    return Boolean(current?.conversationRef && conversationSupersedes(current.conversationRef, reference));
  }

  /**
   * Store a task's view. Returns false, and changes nothing, for a publication
   * `order` shows is stale.
   *
   * A write that changes the task's lifecycle (stage, status, wait, agent
   * turn) also records the `view.updated` event for it, in the same
   * transaction: every consumer of the lifecycle feed — dependency triggers,
   * the inbox, completion stamps, collaboration requests, live consoles — must
   * see a manual Done or a reconciliation exactly as it sees a workflow's own
   * publication. Before this was the store's job, each writer
   * had to remember, and a manual Done never started its dependents (#367).
   * Only a caller that records the event itself passes `lifecycleEvent: false`.
   * The recorded event reaches this process's bus through `onEventRecorded`.
   */
  async saveView(taskId: string, published: TaskView, conversationReference?: string, order?: ViewPublicationOrder,
    retain?: string[], options?: { lifecycleEvent?: boolean }): Promise<boolean> {
    return this.db.transaction(async () => {
    // A retried transaction re-runs this callback: start from the published view each time.
    let view = published;
    // Publication order, the previous view and its transitions are decided under the task's row.
    (await this.lockTask(taskId));
    if (order && !(await this.admitViewPublication(taskId, order))) return false;

    const pending = (await this.kvGet(`pending-review:${taskId}`));
    if (pending && Object.entries(JSON.parse(pending)).every(([key, value]) =>
      JSON.stringify(view.reviewInfo?.[key as keyof ReviewInfo]) === JSON.stringify(value))) {
      // The workflow has incorporated the checkpoint (normal turn completion or
      // lifecycle recovery). Future workflow updates own these fields again.
      (await this.kvDelete(`pending-review:${taskId}`));
    }
    view = (await this.withPendingReviewInfo(taskId, view));
    // Auto-archive on resolution: the moment a task reaches a terminal, no-further-
    // action status (done or cancelled) it drops out of the default active list
    // without a manual archive step — the same effect the /archive endpoint has, but
    // automatic. Failed tasks are deliberately left visible (they usually need a look).
    // Fire only on the *transition* into that status (previous snapshot wasn't
    // already done/cancelled) so a later view re-save can't override a user who
    // deliberately un-archived a finished task.
    const prev = (await this.taskMetadata(taskId));
    view = withPullRequestStates(view, prev?.lastView, { mergedOnly: true });
    const { messages, transcripts, ...status } = view;
    if (conversationReference) {
      const key = `view-conversation:${taskId}:${conversationReference}`;
      const current = (await this.db.prepare('SELECT conversationRef FROM tasks WHERE id=?').get(taskId)) as any;
      // Within one run the conversation follows revisions while the status
      // follows the workflow's order: two publishers of a run (an update handler
      // and the main loop) can keep referring to an older revision after a newer
      // one replaced it. Such a frame updates the status and keeps the newer
      // conversation, and never needs the snapshot it names (DB-2 dropped it).
      if (current?.conversationRef && conversationSupersedes(current.conversationRef, conversationReference)) {
        (await this.db.prepare('UPDATE tasks SET lastView=? WHERE id=?').run(jsonText(status), taskId));
      } else if (!(await this.db.prepare('SELECT 1 FROM kv WHERE k=?').get(key))) {
        throw new Error('Conversation publication snapshot is missing');
      } else if (current?.conversationRef === conversationReference) {
        (await this.db.prepare('UPDATE tasks SET lastView=? WHERE id=?').run(jsonText(status), taskId));
      } else {
        (await this.db.prepare('UPDATE tasks SET lastView=?, conversation=(SELECT v FROM kv WHERE k=?), conversationRef=? WHERE id=?')
          .run(jsonText(status), key, conversationReference, taskId));
        (await this.db.prepare('DELETE FROM kv WHERE k=?').run(`retention:view:${taskId}`));
        // Only a publisher that says what it still reads may drop snapshots:
        // one the previous release scheduled before a deploy says nothing, and
        // the run's next delta or turn may build on what it would drop.
        if (retain) (await this.dropSupersededSnapshots(taskId, conversationReference, retain));
      }
    } else if (messages === undefined && transcripts === undefined) {
      // A status-only view (reconcile and lifecycle repairs read `lastView`
      // without the conversation column) must never erase the stored transcript.
      (await this.db.prepare('UPDATE tasks SET lastView=? WHERE id=?').run(jsonText(status), taskId));
    } else {
      (await this.db.prepare('UPDATE tasks SET lastView=?, conversation=?, conversationRef=NULL WHERE id=?')
        .run(jsonText(status), JSON.stringify({ messages, transcripts }), taskId));
      (await this.db.prepare('DELETE FROM kv WHERE k=?').run(`retention:view:${taskId}`));
    }
    if (!prev?.lastView || listState(prev.lastView) !== listState(view))
      (await this.db.prepare('UPDATE tasks SET statusChangedAt=? WHERE id=?').run(Date.now(), taskId));
    if (view.stage === 'review' && view.status === 'waiting'
      && (prev?.lastView?.stage !== 'review' || prev.lastView.status !== 'waiting') && prev?.confirmationPolicy) {
      (await this.beginConfirmationCycle(taskId, prev.confirmationPolicy));
    }
    if (view.status === 'cancelled' || view.status === 'failed') {
      const t = (await this.getTask(taskId));
      if (t?.intentId) (await this.electPrincipal(t.intentId));
    }
    const resolvedNow =
      AUTO_ARCHIVE_STATUS.has(view.status) && !AUTO_ARCHIVE_STATUS.has(prev?.lastView?.status ?? '');
    if (prev && resolvedNow && !prev.params?.archived) {
      (await this.updateTaskParams(taskId, { ...prev.params, archived: true }));
    }
    // Retention: a task that has just settled will never stream live output again,
    // so its per-chunk `agent.output` rows (the biggest driver of `events` growth)
    // have no remaining reader — the full agent text is in the view/transcripts
    // this call just wrote. Fire on the TRANSITION only, so a later view re-save of
    // an already-finished task is not a repeated delete over the same rows.
    const settledNow = PRUNE_OUTPUT_STATUS.has(view.status) && !PRUNE_OUTPUT_STATUS.has(prev?.lastView?.status ?? '');
    if (settledNow) (await this.pruneAgentOutput(taskId));
    if (['done', 'cancelled', 'failed'].includes(view.status)) (await this.retireTaskSpendRequests(taskId, view.status));
    if (prev && SETTLES_REQUESTS.has(view.status) && !SETTLES_REQUESTS.has(prev.lastView?.status ?? ''))
      (await this.settleRequests(prev.projectId, taskId, view.status));
    // Its end closes the Status card work it does and its own card's open work (wiki features/task-status § Work that ends by itself).
    if (prev && resolvedNow) (await this.settleStatusOnTaskEnd(taskId, view.status as 'done' | 'cancelled', { ownCard: true }));
    // `retentionSweep` measures its window from here: a workflow's `updatedAt`
    // is its history length, not a time. Resuming the task restarts the clock.
    if (['done', 'cancelled', 'failed'].includes(view.status))
      (await this.db.prepare('INSERT OR IGNORE INTO kv(k,v) VALUES (?,?)').run(`retention:settled:${taskId}`, String(Date.now())));
    else (await this.db.prepare('DELETE FROM kv WHERE k=?').run(`retention:settled:${taskId}`));
    // An answer to a question asked of people, given while the task works on, changes no lifecycle state.
    (await this.dischargeAnsweredEscalations(taskId));
    const lifecycle = lifecycleEventPayload(view);
    if (options?.lifecycleEvent !== false
      && (!prev?.lastView || JSON.stringify(lifecycleEventPayload(prev.lastView)) !== JSON.stringify(lifecycle))) {
      (await this.appendEvent({ type: 'view.updated', taskId, ts: Date.now(), payload: lifecycle }));
    }
    return true;

    });
  }

  async reorderTask(taskId: string, ord: number) {
    return this.db.transaction(async () => {

    (await this.db.prepare('UPDATE tasks SET ord = ? WHERE id = ?').run(ord, taskId));
  
    });
  }

  /** Replace a task's params, except its run pin: `params` is usually an
   * earlier read, and only a start, recovery or continue-as-new moves the pin
   * (patchTaskParams / swapTaskRun). Putting back a closed run's id would
   * send every later signal, query and lifecycle action to that closed run. */
  async updateTaskParams(taskId: string, params: TaskParams) {
    return this.db.transaction(async () => {

    await this.trackTaskCredentialSelections(taskId, params);
    const { _workflowRunId: _read, ...rest } = params as Record<string, unknown>;
    const pinned = ((await this.db.prepare(`SELECT json_extract(params, '$._workflowRunId') runId FROM tasks WHERE id = ?`)
      .get(taskId)) as { runId?: unknown } | undefined)?.runId;
    (await this.db.prepare('UPDATE tasks SET params = ? WHERE id = ?')
      .run(jsonText(typeof pinned === 'string' ? { ...rest, _workflowRunId: pinned } : rest), taskId));
  
    });
  }

  /** Atomically replace only the supplied top-level fields. Use after awaits:
   * a whole-record write can restore a superseded execution or authorization. */
  /**
   * Clear every task's own max price that nobody is recorded as setting
   * (`unsetMaxPrices`; owner, 2026-12-18), once at boot: it is no limit
   * (`ownMaxPrice`), and left in its Computer it would read as one. Each one
   * cleared is in the audit log (`task.max-price.cleared`, with the price) to
   * restore it from. `dryRun` only counts them. Returns them, with each one's
   * organization.
   */
  async clearUnsetMaxPrices(options: { dryRun?: boolean } = {}): Promise<Map<string, { price: number; organizationId: string }>> {
    const rows = (await this.db.prepare(`SELECT t.id, t.projectId, t.params, p.organizationId FROM tasks t
      LEFT JOIN projects p ON p.id = t.projectId WHERE t.params LIKE ?`).all('%maxPriceMicrosPerHour%')) as Array<{ id: string; projectId: string;
        params: string; organizationId: string | null }>;
    const parsed = rows.flatMap((row) => { try { return [{ ...row, params: JSON.parse(row.params) as Record<string, unknown> }]; } catch { return []; } });
    const unset = unsetMaxPrices(parsed);
    const cleared = new Map<string, { price: number; organizationId: string }>();
    for (const row of parsed) {
      const price = unset.get(row.id);
      if (price == null) continue;
      cleared.set(row.id, { price, organizationId: row.organizationId ?? 'org_personal' });
      if (options.dryRun) continue;
      (await this.patchTaskParams(row.id, { computer: withoutMaxPrice(row.params.computer) ?? null }));
      (await this.appendAudit({ principalId: 'system:migration', action: 'task.max-price.cleared', scopeKey: `project:${row.projectId}`,
        detail: { taskId: row.id, maxPriceMicrosPerHour: price, reason: 'nobody set it' } }));
    }
    // One line for the operator, on stderr: commands that open the store print JSON on stdout.
    if (cleared.size && !options.dryRun) console.warn(`[store] max prices: cleared ${cleared.size} that nobody set (audit task.max-price.cleared)`);
    return cleared;
  }

  async patchTaskParams(taskId: string, patch: Record<string, unknown>) {
    return this.db.transaction(async () => {

    const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
    if (!entries.length) return;
    if (entries.some(([key]) => key === '_authorization')) await this.trackTaskCredentialSelections(taskId, patch);
    if (this.db.dialect === 'postgres') {
      (await this.db.prepare('UPDATE tasks SET params = (params::jsonb || ?::jsonb)::text WHERE id = ?')
        .run(jsonText(Object.fromEntries(entries)), taskId));
    } else {
      (await this.db.prepare(`UPDATE tasks SET params = json_set(params, ${entries.map(() => '?, json(?)').join(', ')}) WHERE id = ?`)
        .run(...entries.flatMap(([key, value]) => [`$.${JSON.stringify(key)}`, jsonText(value)]), taskId));
    }
  
    });
  }

  /** Moves the task's pinned workflow run from `from` to `to` ('' is unpinned)
   * only while it is still `from`: continue-as-new hands the pin to the next
   * run without overwriting a replacement that claimed the task meanwhile. */
  async swapTaskRun(taskId: string, from: string, to: string): Promise<boolean> {
    return Number((await this.db.prepare(`UPDATE tasks SET params = json_set(params, '$._workflowRunId', json(?))
      WHERE id = ? AND COALESCE(json_extract(params, '$._workflowRunId'), '') = ?`)
      .run(JSON.stringify(to), taskId, from)).changes) > 0;
  }

  /** Called inside the task write's transaction. Lock on PostgreSQL so two
   * autosaves cannot both mistake an existing grant for a new selection. */
  private async trackTaskCredentialSelections(taskId: string, next: Record<string, unknown>): Promise<void> {
    const row = await this.db.prepare(`SELECT params, credentialSelections,
      COALESCE((SELECT root.createdAt FROM tasks root
        WHERE root.id = tasks.intentId AND root.projectId = tasks.projectId), createdAt) createdAt
      FROM tasks WHERE id = ?${this.db.dialect === 'postgres' ? ' FOR UPDATE' : ''}`)
      .get(taskId) as { params: string; createdAt: number; credentialSelections: string | null } | undefined;
    if (!row) return;
    const before = JSON.parse(row.params)?._authorization?.capabilities;
    const previousIds = new Set(credentialIds(before));
    const times = taskSelectionTimes(row.credentialSelections, before, row.createdAt);
    for (const id of credentialIds((next._authorization as any)?.capabilities)) {
      if (!previousIds.has(id)) times[id] = Date.now();
    }
    await this.db.prepare('UPDATE tasks SET credentialSelections = ? WHERE id = ?').run(JSON.stringify(times), taskId);
  }

  /** Archive/unarchive the logical task, regardless of which attempt initiated it.
   * List and search surfaces project only the current principal attempt, so letting
   * siblings carry different archive flags can put the same task in neither list
   * (or the wrong one) depending on which attempt happens to be principal. */
  async setTaskArchived(taskOrIntentId: string, archived: boolean) {
    return this.db.transaction(async () => {

    const task = (await this.getTask(taskOrIntentId));
    if (!task) return;
    (await this.db.prepare(`UPDATE tasks
      SET params = json_set(params, '$.archived', json(?))
      WHERE intentId = ?`).run(archived ? 'true' : 'false', task.intentId ?? task.id));
  
    });
  }

  /** Re-pin a terminal task when recovery deliberately migrates it to a newer
   * compatible workflow implementation. Ordinary starts never rewrite pins. */
  async setTaskWorkflowVersion(taskId: string, workflowVersion: string) {
    return this.db.transaction(async () => {

    (await this.db.prepare('UPDATE tasks SET workflowVersion = ? WHERE id = ?').run(workflowVersion, taskId));
  
    });
  }

  /** Change only the user-facing compatible workflow mode. The execution pin is
   * intentionally untouched; the running deterministic workflow owns the switch. */
  async setTaskWorkflow(taskId: string, workflow: string) {
    return this.db.transaction(async () => {

    (await this.db.prepare('UPDATE tasks SET workflow = ? WHERE id = ?').run(workflow, taskId));
  
    });
  }

  /** Rebind an unqueued draft to another workflow definition. The API owns the
   * lifecycle guard; keeping all three columns in one statement prevents a draft
   * from ever carrying a mixed workflow/version plan. */
  async setDraftWorkflow(taskId: string, workflow: string, workflowVersion: string) {
    return this.db.transaction(async () => {

    (await this.db.prepare('UPDATE tasks SET workflow = ?, executionWorkflow = ?, workflowVersion = ? WHERE id = ?')
      .run(workflow, workflow, workflowVersion, taskId));
  
    });
  }

  /** Record the workflow definition of a newly-started/recovered Temporal run. */
  async setTaskExecutionWorkflow(taskId: string, workflow: string) {
    return this.db.transaction(async () => {

    (await this.db.prepare('UPDATE tasks SET executionWorkflow = ? WHERE id = ?').run(workflow, taskId));
  
    });
  }

  /** Update a task's display title (e.g. to track an edited prompt). `manual`
   *  also says whose it is now (wiki features/task-titles); omitted, unchanged. */
  async setTaskTitle(taskId: string, title: string, manual?: boolean) {
    return this.db.transaction(async () => {

    if (!title) return;
    if (manual === undefined) (await this.db.prepare('UPDATE tasks SET title = ? WHERE id = ?').run(title, taskId));
    else (await this.db.prepare('UPDATE tasks SET title = ?, titleManual = ? WHERE id = ?').run(title, manual ? 1 : 0, taskId));
  
    });
  }

  /** The installer that made `task` for its sponsor, its creator (src/domain/automation-sponsor.ts);
   *  a run is its series'. Undefined for a task a person made. */
  async taskSponsoredBy(task: Pick<TaskRecord, 'createdBy' | 'createdVia' | 'params'>): Promise<string | undefined> {
    if (task.createdBy?.kind !== 'user') return undefined;
    const runOf = typeof task.params?.runOf === 'string' ? task.params.runOf : undefined;
    return sponsoredBy(task, runOf ? (await this.getTask(runOf)) : undefined);
  }

  /** Make `userId` the sponsor of an automation `createdVia` installed (wiki
   *  features/events-and-automations § Who an automation is for). Not subscribed:
   *  it reaches them only when it asks them something. */
  async setTaskSponsor(taskId: string, userId: string, createdVia: TaskCreatedVia): Promise<void> {
    (await this.db.prepare('UPDATE tasks SET createdBy = ?, createdVia = ? WHERE id = ?')
      .run(JSON.stringify({ kind: 'user', userId }), JSON.stringify(createdVia), taskId));
  }

  /** Set the human notes on a task (cosmetic, UI-only; empty string clears them). */
  async setTaskNotes(taskId: string, notes: string) {
    return this.db.transaction(async () => {

    (await this.db.prepare('UPDATE tasks SET notes = ? WHERE id = ?').run(notes === '' ? null : notes, taskId));
  
    });
  }

  /**
   * Set the organizational priority (0–4) on a task's stored params. Purely for
   * search/sort/grouping — never sent to any agent, so it's editable at any point in
   * the lifecycle (unlike workflow params, which freeze at queue time). Writes the
   * record directly; the running workflow neither reads nor cares about it.
   */
  async setTaskPriority(taskId: string, priority: number) {
    return this.db.transaction(async () => {

    if (!(await this.getTaskShallow(taskId))) return;
    const p = Math.max(0, Math.min(4, Math.round(priority)));
    (await this.patchTaskParams(taskId, { priority: p }));
  
    });
  }

  /**
   * Mark a draft task as queued. The human-facing number belongs to the logical
   * task (the intent root), and is minted exactly once at this transition.
   * A previously queued task that was moved back to drafts keeps its permalink.
   */
  async clearDraft(taskId: string) {
    return this.numberTask(taskId, true);
  }

  /** Mint the logical task's number without queueing it: a task asked to run
   * that waits for someone to approve its authorization first. */
  async numberTask(taskId: string, clearDraft = false) {
    return this.db.transaction(async () => {

    const projectId = await this.taskProjectIdAsync(taskId);
    if (projectId) (await this.db.lock(`task-num:${projectId}`));
    (await this.lockTask(taskId));
    const t = (await this.getTask(taskId));
    if (t?.projectId) await this.assertProjectNotTransferring(t.projectId);
    if (!t) return;
    if (t.intentId && this.db.dialect === 'postgres') (await this.db.prepare('SELECT 1 FROM task_intents WHERE id = ? FOR SHARE').get(t.intentId));
    // A single UPDATE makes MAX+1 allocation safe even if two Store instances
    // queue tasks concurrently against the same SQLite database.
    (await this.db.prepare(`UPDATE tasks SET num = (
      SELECT COALESCE(MAX(num), 0) + 1 FROM tasks WHERE projectId = ?
    ) WHERE id = ? AND num IS NULL`).run(t.projectId, t.intentId ?? t.id));
    // Queued by any route, it no longer waits for an approval to start it.
    if (clearDraft) (await this.patchTaskParams(taskId, { draft: false, ...(t.params?._awaitingApproval ? { _awaitingApproval: null } : {}) }));
  
    });
  }

  /** Compensate a queue failure. Numbers minted by that failed transition may be
   * released, but numbers from an earlier successful queue are permanent. */
  async restoreDraft(taskId: string, releaseNumber = false) {
    return this.db.transaction(async () => {

    const projectId = await this.taskProjectIdAsync(taskId);
    if (projectId) (await this.db.lock(`task-num:${projectId}`));
    (await this.lockTask(taskId));
    const t = (await this.getTask(taskId));
    if (!t) return;
    (await this.patchTaskParams(taskId, { draft: true }));
    if (!releaseNumber) return;
    const intentId = t.intentId ?? t.id;
    const stillQueued = (await this.attemptsOf(intentId)).some((attempt) => !attempt.params.draft);
    if (!stillQueued) (await this.db.prepare('UPDATE tasks SET num = NULL WHERE id = ?').run(intentId));
  
    });
  }

  /** Hard-delete a task row + its events (used for drafts, which never ran). */
  async deleteTask(taskId: string) {
    return this.db.transaction(async () => {

    // Lock the attempt rows, then the group: whoever appends to this task or
    // adds an attempt to the group either committed first or finds it gone.
    const intentId = (await this.getTaskShallow(taskId))?.intentId;
    if (this.db.dialect === 'postgres') {
      (await this.db.prepare('SELECT id FROM tasks WHERE id = ? OR intentId = ? ORDER BY id FOR UPDATE').all(taskId, intentId ?? taskId));
      if (intentId) (await this.lockIntent(intentId));
    }
    const prior = (await this.getTask(taskId));
    const siblings = prior?.intentId ? (await this.attemptsOf(prior.intentId)) : [];
    // The first attempt's id is also the permanent logical-task id/number. Once
    // alternates exist, preserve that anchor as cancelled history instead of
    // deleting it out from under the intent.
    if (prior && prior.id === prior.intentId && siblings.length > 1) {
      (await this.patchTaskParams(taskId, { draft: false, archived: true }));
      (await this.saveView(taskId, { taskId, title: prior.title, workflow: prior.workflow, stage: 'cancelled', status: 'cancelled', messages: [], actions: [], state: { deletedDraft: true }, updatedAt: Date.now() },
        undefined, undefined, undefined, { lifecycleEvent: false }));
      return;
    }
    // One transaction, and the SAME table set `deleteProject` clears. Five loose
    // deletes left a half-erased task behind on any failure, and four tables were
    // missed outright: `task_confirmation` / `confirmation_votes` /
    // `collaboration_requests` / `world_instances` kept rows for a task that no
    // longer exists, and `delivery_outbox` rows were orphaned by the `inbox`
    // delete — permanently unclaimable, because `claimDelivery` inner-joins
    // `inbox`, so each one sat in the outbox forever.
    const inboxIds = ((await this.db.prepare('SELECT id FROM inbox WHERE taskId = ?').all(taskId)) as any[])
      .map((row) => String(row.id));
    (await this.db.exec('BEGIN IMMEDIATE'));
    try {
      (await this.revokeHumanDelegationsForTask(taskId));
      (await deleteRows(this.db, 'delivery_outbox', 'inboxId', inboxIds));
      (await this.db.prepare('DELETE FROM inbox WHERE taskId = ?').run(taskId));
      (await this.db.prepare('DELETE FROM events WHERE taskId = ?').run(taskId));
      for (const table of [...AGENT_STEP_TABLE_NAMES, ...ATTENTION_TABLE_NAMES, ...METRIC_TASK_TABLE_NAMES]) (await this.db.prepare(`DELETE FROM ${table} WHERE taskId = ?`).run(taskId));
      (await this.db.prepare(`DELETE FROM ${WORLD_USAGE_TABLE} WHERE taskId = ?`).run(taskId));
      for (const table of TASK_HISTORY_TABLE_NAMES) (await this.db.prepare(`DELETE FROM ${table} WHERE taskId = ?`).run(taskId));
      (await this.db.prepare('DELETE FROM task_tags WHERE taskId = ?').run(taskId));
      (await this.db.prepare('DELETE FROM task_todos WHERE taskId = ?').run(taskId));
      (await this.db.prepare('DELETE FROM task_status_seen WHERE taskId = ?').run(taskId));
      (await this.db.prepare('DELETE FROM task_needs WHERE taskId = ?').run(taskId));
      (await this.db.prepare('DELETE FROM task_bookmarks WHERE taskId = ?').run(taskId));
      (await this.db.prepare('DELETE FROM task_subscribers WHERE taskId = ?').run(taskId));
      (await this.db.prepare('DELETE FROM task_follows WHERE taskId = ?').run(taskId));
      (await this.db.prepare('DELETE FROM task_confirmation WHERE taskId = ?').run(taskId));
      (await this.db.prepare('DELETE FROM confirmation_votes WHERE taskId = ?').run(taskId));
      (await this.db.prepare('DELETE FROM collaboration_requests WHERE requesterTaskId = ? OR targetTaskId = ?').run(taskId, taskId));
      (await this.db.prepare('DELETE FROM world_instances WHERE worldId = ?').run(taskId));
      (await this.deleteProjectKv([], [taskId]));
      (await this.deletePermissionRequestKv(
        prior ? (await this.getProject(prior.projectId))?.organizationId : undefined,
        [taskId],
      ));
      (await this.db.prepare('DELETE FROM tasks WHERE id = ?').run(taskId));
      (await this.db.exec('COMMIT'));
    } catch (error) {
      (await this.db.exec('ROLLBACK'));
      throw error;
    }
    if (prior?.intentId) {
      const left = (await this.attemptsOf(prior.intentId));
      if (!left.length) (await this.db.prepare('DELETE FROM task_intents WHERE id = ?').run(prior.intentId));
      else (await this.electPrincipal(prior.intentId));
    }
  
    });
  }

  // ─── Task responsibility and inbox ───────────────────────────────

  async setTaskResponsibility(taskId: string, patch: {
    assignee?: PrincipalRef | null;
    delegate?: PrincipalRef | null;
    confirmationPolicy?: ConfirmationPolicy | null;
  }): Promise<TaskRecord> {
    return this.db.transaction(async () => {

    (await this.lockTask(taskId));
    const task = (await this.getTask(taskId));
    if (!task) throw new Error(`no task ${taskId}`);
    const organizationId = (await this.getProject(task.projectId))?.organizationId!;
    if (patch.assignee) (await this.assertPrincipalInOrganization(patch.assignee, organizationId));
    if (patch.delegate) (await this.assertPrincipalInOrganization(patch.delegate, organizationId));
    if (patch.confirmationPolicy) {
      validateConfirmationPolicy(patch.confirmationPolicy);
      for (const target of patch.confirmationPolicy.targets) {
        if (target.kind === 'project-role') {
          if (target.projectId !== task.projectId) throw new Error('confirmation project role belongs to another project');
        } else (await this.assertPrincipalInOrganization(target, organizationId));
      }
    }
    const assignee = patch.assignee === undefined ? task.assignee : patch.assignee ?? undefined;
    const delegate = patch.delegate === undefined ? task.delegate : patch.delegate ?? undefined;
    const confirmationPolicy = patch.confirmationPolicy === undefined ? task.confirmationPolicy : patch.confirmationPolicy ?? undefined;
    (await this.db.prepare('UPDATE tasks SET assignee=?, delegate=?, confirmationPolicy=? WHERE id=?')
      .run(jsonOrNull(assignee), jsonOrNull(delegate), jsonOrNull(confirmationPolicy), taskId));
    if (assignee) (await this.subscribeTask(taskId, assignee));
    (await this.appendEvent({ taskId, type: 'task.responsibility-changed', ts: Date.now(), payload: {
      ...(assignee ? { assignee } : {}), ...(delegate ? { delegate } : {}), ...(confirmationPolicy ? { confirmationPolicy } : {}),
    } }));
    return (await this.getTask(taskId))!;
  
    });
  }

  async beginConfirmationCycle(taskId: string, policy: ConfirmationPolicy): Promise<number> {
    return this.db.transaction(async () => {

    validateConfirmationPolicy(policy);
    (await this.lockTask(taskId));
    const cycle = Number(((await this.db.prepare('SELECT COALESCE(cycle,0)+1 cycle FROM task_confirmation WHERE taskId=?').get(taskId)) as any)?.cycle ?? 1);
    (await this.db.prepare(`INSERT INTO task_confirmation (taskId, cycle, policy, createdAt, satisfiedAt)
      VALUES (?, ?, ?, ?, NULL) ON CONFLICT(taskId) DO UPDATE SET cycle=excluded.cycle,
      policy=excluded.policy, createdAt=excluded.createdAt, satisfiedAt=NULL`)
      .run(taskId, cycle, JSON.stringify(policy), Date.now()));
    return cycle;
  
    });
  }

  async voteConfirmation(taskId: string, userId: string): Promise<{ authorized: boolean; satisfied: boolean; votes: number; required: number }> {
    return this.db.transaction(async () => {
    // Votes are counted, and a cycle begun, one at a time per task.
    (await this.lockTask(taskId));

    const task = (await this.getTask(taskId));
    if (!task) throw new Error(`no task ${taskId}`);
    if (!task.confirmationPolicy) return { authorized: true, satisfied: true, votes: 1, required: 1 };
    let request = (await this.db.prepare('SELECT * FROM task_confirmation WHERE taskId=?').get(taskId)) as any;
    if (!request) {
      (await this.beginConfirmationCycle(taskId, task.confirmationPolicy));
      request = (await this.db.prepare('SELECT * FROM task_confirmation WHERE taskId=?').get(taskId)) as any;
    }
    const policy = JSON.parse(request.policy) as ConfirmationPolicy;
    const audiences = (await __asyncCollections.map(policy.targets, async (target) => target.kind === 'project-role'
      ? (await __asyncCollections.flatMap((await this.listProjectMemberships(target.projectId)).filter((member) => member.role === target.role), async (member) => (await this.expandPrincipal(member.principal, task.projectId))))
      : (await this.expandPrincipal(target, task.projectId))));
    if (!audiences.some((users) => users.includes(userId))) return { authorized: false, satisfied: false, votes: 0, required: requiredTargets(policy) };
    (await this.db.prepare('INSERT OR IGNORE INTO confirmation_votes (taskId, cycle, userId, votedAt) VALUES (?, ?, ?, ?)')
      .run(taskId, request.cycle, userId, Date.now()));
    const voters = new Set(((await this.db.prepare('SELECT userId FROM confirmation_votes WHERE taskId=? AND cycle=?').all(taskId, request.cycle)) as any[])
      .map((row) => String(row.userId)));
    const satisfiedTargets = audiences.filter((users) => users.some((candidate) => voters.has(candidate))).length;
    const required = requiredTargets(policy);
    const satisfied = satisfiedTargets >= required;
    if (satisfied && !request.satisfiedAt) (await this.db.prepare('UPDATE task_confirmation SET satisfiedAt=? WHERE taskId=? AND cycle=?').run(Date.now(), taskId, request.cycle));
    return { authorized: true, satisfied, votes: satisfiedTargets, required };
  
    });
  }

  async canReviewTask(taskId: string, userId: string): Promise<boolean> {
    const task = (await this.getTask(taskId));
    if (!task?.confirmationPolicy) return true;
    return (await __asyncCollections.some(task.confirmationPolicy.targets, async (target) => {
      if (target.kind === 'project-role') return (await __asyncCollections.some((await this.listProjectMemberships(target.projectId))
        .filter((member) => member.role === target.role), async (member) => (await this.expandPrincipal(member.principal, task.projectId)).includes(userId)));
      return (await this.expandPrincipal(target, task.projectId)).includes(userId);
    }));
  }

  async subscribeTask(taskId: string, principal: PrincipalRef): Promise<void> {
    return this.db.transaction(async () => {
    (await this.lockTask(taskId));

    const task = (await this.getTaskShallow(taskId));
    if (!task) throw new Error(`no task ${taskId}`);
    (await this.assertPrincipalInOrganization(principal, (await this.getProject(task.projectId))?.organizationId!));
    (await this.db.prepare(`INSERT OR IGNORE INTO task_subscribers (taskId, principalKey, principal, createdAt)
      VALUES (?, ?, ?, ?)`).run(taskId, principalKey(principal), JSON.stringify(principal), Date.now()));
  
    });
  }

  async unsubscribeTask(taskId: string, principal: PrincipalRef): Promise<void> {
    return this.db.transaction(async () => {
    (await this.lockTask(taskId));

    const task = (await this.getTaskShallow(taskId));
    if (!task) return;
    if (samePrincipal(task.createdBy, principal) || samePrincipal(task.assignee, principal))
      throw new Error('creators and assignees cannot unsubscribe while responsible');
    (await this.db.prepare('DELETE FROM task_subscribers WHERE taskId=? AND principalKey=?').run(taskId, principalKey(principal)));
  
    });
  }

  /** The tasks a person follows (their own, the ones they were added to), newest first. */
  async subscribedTaskIds(userId: string, limit = 200): Promise<string[]> {
    return ((await this.db.prepare('SELECT taskId FROM task_subscribers WHERE principalKey=? ORDER BY createdAt DESC LIMIT ?')
      .all(`user:${userId}`, Math.max(1, Math.min(limit, 1000)))) as Array<{ taskId: unknown }>).map((r) => String(r.taskId));
  }

  async subscribersFor(taskId: string): Promise<PrincipalRef[]> {
    return ((await this.db.prepare('SELECT principal FROM task_subscribers WHERE taskId=? ORDER BY createdAt, rowid').all(taskId)) as any[])
      .map((r) => JSON.parse(r.principal));
  }

  /** Someone spoke in a task: whatever mentioned them there is answered. */
  async dischargeMentions(taskId: string, userId: string): Promise<void> {
    (await this.deleteInbox("taskId=? AND userId=? AND kind='mentioned'", [taskId, userId]));
  }

  /** Urgency first, recency second: the most urgent ask is always at the top,
   * and the limit therefore truncates the least urgent tail rather than a
   * high-urgency ask that happens to be older. */
  async listInbox(userId: string, organizationId: string, opts: { unreadOnly?: boolean; limit?: number } = {}): Promise<InboxItem[]> {
    const sql = `SELECT * FROM inbox WHERE userId=? AND organizationId=?${opts.unreadOnly ? ' AND unread=1' : ''} ORDER BY urgency DESC, createdAt DESC LIMIT ?`;
    return ((await this.db.prepare(sql).all(userId, organizationId, Math.max(1, Math.min(opts.limit ?? 200, 1000)))) as any[]).map(rowToInbox);
  }

  /** What each approval row asks, in words, where its event says
   * (`payload.ask`: src/domain/permission-ask.ts): inbox id → text. */
  async inboxAsks(items: readonly InboxItem[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const item of items) {
      if (item.subject || !['approval-requested', 'needs-you', 'escalated', 'mentioned'].includes(item.kind)) continue;
      const event = (await this.eventBySeq(item.taskId, item.eventSeq));
      if (item.kind === 'approval-requested' || item.kind === 'needs-you') {
        // Plain, as every ask a device shows: a card's question is markdown ("Let agents use **google.com**…").
        const ask = event?.payload?.ask;
        const line = typeof ask === 'string' ? askFirstLine(scrubSecrets(ask)) : '';
        if (line) out.set(item.id, line);
        continue;
      }
      // A question or a message to them: its first line (what a push, a popup and the row say; #1494).
      const said = event?.type === 'task.escalated' ? event.payload?.detail : event?.type === 'task.mentioned' ? event.payload?.text
        : event?.type === 'view.updated' && event.payload?.waitingFor === 'human' ? event.payload?.waitingDetail : undefined;
      const line = typeof said === 'string' ? askFirstLine(scrubSecrets(said)) : '';
      if (line) out.set(item.id, line);
    }
    return out;
  }

  /**
   * What a notification about each row says (src/domain/alert-text.ts, #1546):
   * a title saying what to do and the task it is about, from templates, never
   * an agent's own words. The push, the console's own popup and the replay use it.
   */
  async inboxAlerts(items: readonly InboxItem[], siteName?: string): Promise<Map<string, AlertText>> {
    const out = new Map<string, AlertText>();
    const headers = await this.taskHeaders(items.filter((item) => !item.subject).map((item) => item.taskId));
    const organizations = new Map<string, string | undefined>();
    for (const item of items) {
      if (!organizations.has(item.organizationId)) organizations.set(item.organizationId, (await this.getOrganization(item.organizationId))?.name);
      const event = item.subject ? undefined : (await this.eventBySeq(item.taskId, item.eventSeq));
      const header = headers.get(item.taskId);
      out.set(item.id, alertText({ kind: item.kind, subject: item.subject as Record<string, unknown> | undefined,
        ...(header ? { task: { ...(header.num != null ? { num: header.num } : {}), title: header.title, ...(header.status ? { status: header.status } : {}) } } : {}),
        ...(event ? { event: { type: event.type, payload: event.payload as Record<string, unknown> } } : {}),
        ...(organizations.get(item.organizationId) ? { organizationName: organizations.get(item.organizationId) } : {}),
        ...(siteName ? { siteName } : {}) }));
    }
    return out;
  }

  /**
   * What needs this person in this organization now: task id → the kinds of the
   * live asks routed to them, and when the newest arrived. A hold on the person
   * (review, input, approval, assignment) is a live ask by construction: its
   * row is deleted when it is discharged. A mention is a notification, whoever
   * sent it and whatever it says: it counts until it is read (pramana#184 sat
   * on For me as "Mentioned" after it was read, because a mention "that asks"
   * was cleared only by speaking in the task). Routine `update` rows never
   * count. Reads by the (userId, …) indexes.
   */
  async attentionAsks(userId: string, organizationId: string): Promise<Map<string, AttentionAsk>> {
    const rows = (await this.db.prepare(`SELECT taskId, kind, createdAt, urgency FROM inbox WHERE userId=? AND organizationId=?
      AND kind<>'update' AND (unread=1 OR (actionable=1 AND kind<>'mentioned')) AND subject IS NULL ORDER BY urgency DESC, createdAt DESC`)
      .all(userId, organizationId)) as Array<{ taskId: string; kind: string; createdAt: number; urgency: number | string }>;
    // A pull request's ask is its task's (SPEC §11.1): it is the task that waits on them.
    const headers = await this.taskHeaders(rows.map((row) => String(row.taskId)));
    const out = new Map<string, AttentionAsk>();
    const own = new Map<string, Set<string>>();
    for (const row of rows) {
      const header = headers.get(String(row.taskId));
      const taskId = header?.id ?? String(row.taskId);
      const kind = String(row.kind);
      const ask = out.get(taskId) ?? out.set(taskId, { kinds: [], at: 0 }).get(taskId)!;
      ask.kinds.push(kind);
      ask.at = Math.max(ask.at, Number(row.createdAt));
      const urgency = Number(row.urgency);
      if (Number.isFinite(urgency)) ask.urgency = Math.max(ask.urgency ?? urgency, urgency);
      if (header?.pullRequest) (ask.pullRequests ??= []).push({ checkout: header.pullRequest.checkout, kind });
      else (own.get(taskId) ?? own.set(taskId, new Set()).get(taskId)!).add(kind);
    }
    // Which asks only a pull request makes: the task itself is not waiting on them.
    for (const [taskId, ask] of out) {
      if (!ask.pullRequests) continue;
      ask.pullRequests = ask.pullRequests.filter((pr) => !own.get(taskId)?.has(pr.kind));
      if (!ask.pullRequests.length) delete ask.pullRequests;
    }
    return out;
  }

  /**
   * The task header an inbox row is about. `getTask` per row would JSON.parse
   * each task's FULL `lastView` — transcript included — on every inbox poll, the
   * exact allocation pattern `listTaskSummaries` documents as pushing a few
   * hundred tasks past 1 GiB RSS. Project the six fields the panel renders.
   */
  async taskHeaders(taskIds: string[]): Promise<Map<string, TaskHeader>> {
    const out = new Map<string, TaskHeader>();
    const pullRequests = new Map<string, PullRequestOf>();
    (await chunked([...new Set(taskIds)], async (chunk) => {
      const rows = (await this.db.prepare(`SELECT t.id, ${TASK_NUMBER_SQL}, t.title, t.projectId, t.parentTaskId,
        json_extract(t.lastView, '$.status') status, json_extract(t.lastView, '$.stage') stage,
        json_extract(t.params, '$._shippedFrom') shippedFrom
        FROM tasks t ${TASK_NUMBER_JOINS} WHERE t.id IN (${chunk.map(() => '?').join(',')})`).all(...chunk)) as any[];
      for (const row of rows) {
        out.set(String(row.id), { id: String(row.id),
          ...taskNumber(row), title: String(row.title), projectId: String(row.projectId),
          ...(row.status ? { status: String(row.status) } : {}), ...(row.stage ? { stage: String(row.stage) } : {}) });
        const shippedFrom = typeof row.shippedFrom === 'string' ? JSON.parse(row.shippedFrom) : row.shippedFrom;
        const of = pullRequestOf({ parentTaskId: row.parentTaskId ?? undefined, params: { _shippedFrom: shippedFrom } });
        if (of) pullRequests.set(String(row.id), of);
      }
    }));
    // A pull request of a task (SPEC §11.1) is presented as that task: what it
    // asks is asked as its task's, and opening it opens its task.
    if (pullRequests.size) {
      const parents = await this.taskHeaders([...new Set([...pullRequests.values()].map((of) => of.taskId))]);
      for (const [id, of] of pullRequests) {
        const parent = parents.get(of.taskId);
        const own = out.get(id)!;
        if (parent) out.set(id, { ...parent, title: `${parent.title} · pull request "${of.checkout}"`,
          ...(own.status ? { status: own.status } : {}), ...(own.stage ? { stage: own.stage } : {}),
          pullRequest: { taskId: id, checkout: of.checkout } });
      }
    }
    return out;
  }

  async markInboxMany(userId: string, organizationId: string, ids: string[]): Promise<InboxItem[]> {
    if (!ids.length) return [];
    if (ids.length > 500) throw new Error('Too many inbox items');
    const rows = await this.db.prepare(`UPDATE inbox SET unread=0, readAt=?
      WHERE userId=? AND organizationId=? AND id IN (${ids.map(() => '?').join(',')}) RETURNING *`)
      .all(Date.now(), userId, organizationId, ...ids);
    return rows.map(rowToInbox);
  }

  async markInbox(userId: string, id: string, unread: boolean): Promise<InboxItem | undefined> {
    return this.db.transaction(async () => {

    (await this.db.prepare('UPDATE inbox SET unread=?, readAt=? WHERE id=? AND userId=?')
      .run(unread ? 1 : 0, unread ? null : Date.now(), id, userId));
    const r = (await this.db.prepare('SELECT * FROM inbox WHERE id=? AND userId=?').get(id, userId)) as any;
    return r ? rowToInbox(r) : undefined;
  
    });
  }

  /** Reconcile an organization's credential notices: each owner gets one critical,
   * actionable item per notice (a repeat sweep never re-notifies), and notices that
   * no longer apply — the login was renewed or removed — are withdrawn. */
  async syncCredentialInbox(organizationId: string, userIds: string[], notices: CredentialNotice[],
    createdAt = Date.now()): Promise<void> {
    return this.db.transaction(async () => {

    // One sweep at a time sees (and withdraws) the previous notices.
    (await this.lockOrganization(organizationId));
    const rows = new Map<string, { userId: string; notice: CredentialNotice }>();
    for (const notice of notices) for (const userId of new Set(userIds))
      rows.set(`inbox_credential_${crypto.createHash('sha256')
        .update(JSON.stringify([organizationId, userId, notice.credentialKey, notice.reason, notice.expiresAt])).digest('hex').slice(0, 24)}`,
        { userId, notice });
    // Withdraw notices that no longer apply first: the inbox keeps one live row
    // per (user, task id, kind), so an expiring login's notice would otherwise
    // block its signed-out successor and then be swept, leaving none.
    const stale = ((await this.db.prepare(`SELECT id FROM inbox WHERE organizationId=? AND json_extract(subject, '$.kind')='credential'`)
      .all(organizationId)) as any[]).map((row) => String(row.id)).filter((id) => !rows.has(id));
    if (stale.length) {
      (await deleteRows(this.db, 'delivery_outbox', 'inboxId', stale));
      (await deleteRows(this.db, 'inbox', 'id', stale));
    }
    for (const [id, { userId, notice }] of rows) {
      const inserted = (await this.db.prepare(`INSERT OR IGNORE INTO inbox
        (id, organizationId, userId, eventSeq, taskId, kind, urgency, unread, actionable, createdAt, subject)
        VALUES (?, ?, ?, ?, ?, 'escalated', ?, 1, 1, ?, ?)`).run(
        id, organizationId, userId, createdAt * 1000, `credential:${notice.credentialKey}`,
        urgencyRank('critical'), createdAt, JSON.stringify(notice)));
      if (!Number(inserted.changes)) continue;
      (await this.queueDeliveries(id, userId, (await this.getDeliveryPreferences(userId, organizationId)), 'critical', createdAt));
    }

    });
  }

  /** The organization owners' storage notice (one current stage at a time),
   * or none once the organization is back within its quota. Email is sent by
   * the notifier itself, so only browser and Slack delivery are queued here. */
  /** An organization's owners' "out of compute" inbox item: one per owner and
   * month while the month's managed compute credit is spent, withdrawn once
   * there is credit again or the month ends. Returns how many owners were
   * newly told (they are emailed too). */
  async syncComputeInbox(organizationId: string, userIds: string[],
    /** A new stage is a new item (src/world/compute-notices.ts). */
    notice: Omit<import('../domain/types.js').ComputeNotice, 'kind'> | undefined,
    createdAt = Date.now()): Promise<number> {
    return this.db.transaction(async () => {
      (await this.lockOrganization(organizationId));
      const ids = new Map<string, string>();
      // The first stage keeps the id items had before stages, so none is sent twice.
      const stage = notice?.stage && notice.stage !== 'spent' ? [notice.stage, notice.hibernateAt ?? null] : [];
      if (notice) for (const userId of new Set(userIds)) ids.set(`inbox_compute_${crypto.createHash('sha256')
        .update(JSON.stringify([organizationId, userId, notice.month, ...stage])).digest('hex').slice(0, 24)}`, userId);
      const stale = ((await this.db.prepare(`SELECT id FROM inbox WHERE organizationId=? AND json_extract(subject, '$.kind')='compute'`)
        .all(organizationId)) as Array<{ id: string }>).map((row) => String(row.id)).filter((id) => !ids.has(id));
      if (stale.length) {
        (await deleteRows(this.db, 'delivery_outbox', 'inboxId', stale));
        (await deleteRows(this.db, 'inbox', 'id', stale));
      }
      if (!notice) return 0;
      let told = 0;
      for (const [id, userId] of ids) {
        const inserted = (await this.db.prepare(`INSERT OR IGNORE INTO inbox
          (id, organizationId, userId, eventSeq, taskId, kind, urgency, unread, actionable, createdAt, subject)
          VALUES (?, ?, ?, ?, ?, 'escalated', ?, 1, 1, ?, ?)`).run(
          id, organizationId, userId, createdAt * 1000, `compute:${organizationId}`,
          urgencyRank(notice.stage === 'reminder' || notice.stage === 'hibernated' ? 'critical' : 'high'), createdAt,
          JSON.stringify({ kind: 'compute', ...notice })));
        if (!Number(inserted.changes)) continue;
        told++;
        // Email is the notifier's own (compute-notices.ts).
        (await this.queueDeliveries(id, userId, (await this.getDeliveryPreferences(userId, organizationId)),
          notice.stage === 'reminder' || notice.stage === 'hibernated' ? 'critical' : 'high', createdAt, { email: false }));
      }
      return told;
    });
  }

  /** The payment-failed notice of a past-due subscription (DB-5;
   * src/billing/past-due.ts): one item per owner and episode (`pastDueAt`),
   * withdrawn once it is paid. Returns how many owners were newly told. */
  async syncBillingInbox(organizationId: string, userIds: string[],
    notice: Omit<import('../domain/types.js').BillingNotice, 'kind'> | undefined, createdAt = Date.now()): Promise<string[]> {
    return this.db.transaction(async () => {
      (await this.lockOrganization(organizationId));
      const ids = new Map<string, string>();
      if (notice) for (const userId of new Set(userIds)) ids.set(`inbox_billing_${crypto.createHash('sha256')
        .update(JSON.stringify([organizationId, userId, notice.stage, notice.pastDueAt])).digest('hex').slice(0, 24)}`, userId);
      const stale = ((await this.db.prepare(`SELECT id FROM inbox WHERE organizationId=? AND json_extract(subject, '$.kind')='billing'`)
        .all(organizationId)) as Array<{ id: string }>).map((row) => String(row.id)).filter((id) => !ids.has(id));
      if (stale.length) {
        (await deleteRows(this.db, 'delivery_outbox', 'inboxId', stale));
        (await deleteRows(this.db, 'inbox', 'id', stale));
      }
      if (!notice) return [];
      const told: string[] = [];
      for (const [id, userId] of ids) {
        const inserted = (await this.db.prepare(`INSERT OR IGNORE INTO inbox
          (id, organizationId, userId, eventSeq, taskId, kind, urgency, unread, actionable, createdAt, subject)
          VALUES (?, ?, ?, ?, ?, 'escalated', ?, 1, 1, ?, ?)`).run(
          id, organizationId, userId, createdAt * 1000, `billing:${organizationId}`, urgencyRank('critical'), createdAt,
          JSON.stringify({ kind: 'billing', ...notice })));
        if (!Number(inserted.changes)) continue;
        told.push(userId);
        // Email is the notifier's own (past-due.ts).
        (await this.queueDeliveries(id, userId, (await this.getDeliveryPreferences(userId, organizationId)), 'critical', createdAt, { email: false }));
      }
      return told;
    });
  }

  async syncStorageInbox(organizationId: string, userIds: string[],
    notice: { stage: string; retainedBytes: number; quotaBytes: number; deleteAt: number } | undefined, createdAt = Date.now()): Promise<void> {
    return this.db.transaction(async () => {
      (await this.lockOrganization(organizationId));
      const ids = new Map<string, string>();
      if (notice) for (const userId of new Set(userIds)) ids.set(`inbox_storage_${crypto.createHash('sha256')
        .update(JSON.stringify([organizationId, userId, notice.stage, notice.deleteAt])).digest('hex').slice(0, 24)}`, userId);
      // Withdraw the previous stage first: one row per owner and task id.
      const stale = ((await this.db.prepare(`SELECT id FROM inbox WHERE organizationId=? AND json_extract(subject, '$.kind')='storage'`)
        .all(organizationId)) as Array<{ id: string }>).map((row) => String(row.id)).filter((id) => !ids.has(id));
      if (stale.length) {
        (await deleteRows(this.db, 'delivery_outbox', 'inboxId', stale));
        (await deleteRows(this.db, 'inbox', 'id', stale));
      }
      if (!notice) return;
      const urgency = notice.stage === '7d' || notice.stage === 'deleted' ? 'critical' : 'high';
      for (const [id, userId] of ids) {
        const inserted = (await this.db.prepare(`INSERT OR IGNORE INTO inbox
          (id, organizationId, userId, eventSeq, taskId, kind, urgency, unread, actionable, createdAt, subject)
          VALUES (?, ?, ?, ?, ?, 'escalated', ?, 1, 1, ?, ?)`).run(
          id, organizationId, userId, createdAt * 1000, `storage:${organizationId}`, urgencyRank(urgency), createdAt,
          JSON.stringify({ kind: 'storage', ...notice })));
        if (!Number(inserted.changes)) continue;
        // Email is the notifier's own (storage-notices.ts).
        (await this.queueDeliveries(id, userId, (await this.getDeliveryPreferences(userId, organizationId)), urgency, createdAt, { email: false }));
      }
    });
  }

  /** The installation operators' service-limit alerts, as a whole set: rows
   * no longer in it are withdrawn (usage dropped, a probe recovered, a new
   * period began). `deliver` pushes a newly inserted row to the person's
   * browser/Slack channels; a row re-inserted for a level already announced in
   * this period (dropping from 95% back to 80%) is shown without a push. */
  async syncServiceLimitInbox(entries: Array<{ userId: string; organizationId: string; key: string;
    urgency: 'normal' | 'high' | 'critical'; subject: Record<string, unknown>; deliver: boolean }>, createdAt = Date.now()): Promise<void> {
    return this.db.transaction(async () => {
      // The whole set is replaced: one sweep at a time sees the previous one's rows.
      (await this.db.lock('kv:service-limit-inbox'));
      const rows = new Map(entries.map((entry) => [`inbox_limit_${crypto.createHash('sha256')
        .update(JSON.stringify([entry.userId, entry.organizationId, entry.key])).digest('hex').slice(0, 24)}`, entry]));
      const stale = ((await this.db.prepare(`SELECT id FROM inbox WHERE json_extract(subject, '$.kind')='service-limit'`)
        .all()) as Array<{ id: string }>).map((row) => String(row.id)).filter((id) => !rows.has(id));
      if (stale.length) {
        (await deleteRows(this.db, 'delivery_outbox', 'inboxId', stale));
        (await deleteRows(this.db, 'inbox', 'id', stale));
      }
      // Each row its own eventSeq: (userId, eventSeq, kind) is unique, so
      // alerts raised by one run would otherwise keep only the first.
      for (const [index, [id, entry]] of [...rows].entries()) {
        const inserted = (await this.db.prepare(`INSERT OR IGNORE INTO inbox
          (id, organizationId, userId, eventSeq, taskId, kind, urgency, unread, actionable, createdAt, subject)
          VALUES (?, ?, ?, ?, ?, 'escalated', ?, 1, 1, ?, ?)`).run(
          id, entry.organizationId, entry.userId, createdAt * 1000 + index, `service-limit:${entry.key}`, urgencyRank(entry.urgency), createdAt,
          JSON.stringify({ ...entry.subject, kind: 'service-limit' })));
        if (!Number(inserted.changes) || !entry.deliver) continue;
        // Email is the notifier's own (service-limits).
        (await this.queueDeliveries(id, entry.userId, (await this.getDeliveryPreferences(entry.userId, entry.organizationId)),
          entry.urgency, createdAt, { email: false }));
      }
    });
  }

  async getDeliveryPreferences(userId: string, organizationId: string): Promise<DeliveryPreferences> {
    const r = (await this.db.prepare('SELECT json FROM delivery_preferences WHERE userId=? AND organizationId=?').get(userId, organizationId)) as any;
    const stored: DeliveryPreferences = r ? JSON.parse(r.json) : { userId, organizationId, browser: true, email: false, slack: false, routine: true };
    return { ...stored, pushUrgencies: { ...PUSH_DEFAULT_URGENCIES, ...stored.pushUrgencies }, quietHours: stored.quietHours !== false };
  }

  /**
   * Queue an inbox item's deliveries for the channels its person chose at its
   * urgency: the browser, email (unless the caller emails by itself), Slack,
   * and push when they have a device subscribed.
   */
  private async queueDeliveries(inboxId: string, userId: string, preferences: DeliveryPreferences, urgency: Urgency,
    at: number, options: { email?: boolean; delayMs?: number; ask?: string; test?: boolean } = {}): Promise<void> {
    const channels: DeliveryChannel[] = [];
    if (preferences.browser) channels.push('browser');
    // Only what this installation delivers: an email channel it lacks would only fail, retried for ever.
    if (options.email !== false && (preferences.emailUrgencies?.[urgency] ?? preferences.email) && this.delivers('email')) channels.push('email');
    if (preferences.slack && this.delivers('slack')) channels.push('slack');
    // A linked account's devices ring for this one's high and critical asks too (#1596): the push adapter adds them.
    const linked = options.test || urgencyRank(urgency) < urgencyRank('high') ? [] : await this.linkedAccounts(userId);
    const marks = [userId, ...linked].map(() => '?').join(',');
    if ((preferences.pushUrgencies?.[urgency] ?? PUSH_DEFAULT_URGENCIES[urgency])
      && (await this.db.prepare(`SELECT 1 FROM push_subscriptions WHERE userId IN (${marks}) LIMIT 1`).get(userId, ...linked))) channels.push('push');
    const taskId = String(((await this.db.prepare('SELECT taskId FROM inbox WHERE id=?').get(inboxId)) as { taskId?: string } | undefined)?.taskId ?? '');
    if (!options.test) (await this.recordAsked(inboxId, userId, preferences.organizationId, urgency, at));
    // Their other accounts' open pages hear of it at once (GET /api/inbox/linked).
    if (linked.length) this.linkedAsksChanged?.(linked);
    // Whether anything could have interrupted them, before a repeat is held back.
    let reachable = 0;
    for (const account of channels.includes('push') ? [userId, ...linked] : []) reachable += await this.reachablePushDevices(account);
    const interrupts = channels.some((channel) => channel !== 'browser' && channel !== 'push' && this.delivers(channel)) || reachable > 0;
    // When the rings go: the same ask once in RING_INTERVAL_MS, another after RING_FLOOR_MS, louder at once
    // (ringTime); a held ring waits in the outbox and goes when its hold ends, unless its ask is closed first
    // (its row, and so its deliveries, deleted). The inbox row itself updates at once (browser).
    let ringAt = at + (options.delayMs ?? 0);
    // A test rings when it is made (Profile's Test is never spaced, held or counted).
    if (interrupts && taskId && !options.test) {
      const rank = urgencyRank(urgency);
      const last = (await this.db.prepare('SELECT at, urgency, ask FROM alert_rings WHERE userId=? AND taskId=?').get(userId, taskId)) as
        { at: number | string; urgency: number | string; ask?: string | null } | undefined;
      ringAt = ringTime(last && { at: Number(last.at), urgency: Number(last.urgency), ...(last.ask ? { ask: String(last.ask) } : {}) },
        rank, ringAt, options.ask);
      // A ring of this row already waiting goes first: this one joins it (one ring, at the earlier time).
      const waiting = (await this.db.prepare(`SELECT MIN(nextAt) nextAt FROM delivery_outbox WHERE inboxId=? AND state='pending'
        AND channel<>'browser'`).get(inboxId)) as { nextAt?: number | string | null } | undefined;
      if (waiting?.nextAt != null) ringAt = Math.min(ringAt, Number(waiting.nextAt));
      (await this.db.prepare('DELETE FROM alert_rings WHERE at<?').run(ringAt - 86_400_000));
      (await this.db.prepare(`INSERT INTO alert_rings (userId, taskId, at, urgency, ask) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (userId, taskId) DO UPDATE SET at=excluded.at, urgency=excluded.urgency, ask=excluded.ask`).run(userId, taskId, ringAt, rank, options.ask ?? null));
    }
    for (const channel of channels) {
      const nextAt = channel === 'browser' ? at + (options.delayMs ?? 0) : ringAt;
      // One pending delivery per row and channel: one held already waits, and goes at the earlier time.
      const pending = (await this.db.prepare("SELECT id, nextAt FROM delivery_outbox WHERE inboxId=? AND channel=? AND state='pending'")
        .get(inboxId, channel)) as { id: string; nextAt: number | string } | undefined;
      if (pending) {
        if (Number(pending.nextAt) > nextAt) (await this.db.prepare('UPDATE delivery_outbox SET nextAt=? WHERE id=?').run(nextAt, pending.id));
        continue;
      }
      (await this.db.prepare(`INSERT OR IGNORE INTO delivery_outbox
        (id, inboxId, channel, state, attempts, nextAt, createdAt) VALUES (?, ?, ?, 'pending', 0, ?, ?)`)
        .run(newId('delivery'), inboxId, channel, nextAt, at));
    }
    // A level the person wants to be interrupted for, and nothing that can: kept
    // (the first time) for the console's one-time tip (GET /api/inbox/unalerted).
    // Not for a notice that emails by itself (it may well have reached them).
    if (options.email !== false && !options.test && (preferences.pushUrgencies?.[urgency] ?? PUSH_DEFAULT_URGENCIES[urgency]) && !interrupts) {
      const missed: MissedAlert = { at, urgency, organizationId: preferences.organizationId, inboxId, taskId };
      (await this.db.prepare('INSERT OR IGNORE INTO kv (k, v) VALUES (?, ?)')
        .run(missedAlertKey(preferences.organizationId, userId), JSON.stringify(missed)));
    }
  }

  /** Deliver an inbox row again, at `urgency`: it asks anew or louder. What is
   * still pending or being sent stays (one per channel); what went out goes again. */
  private async redeliver(inboxId: string, userId: string, preferences: DeliveryPreferences, urgency: Urgency, at: number, ask?: string): Promise<void> {
    (await this.db.prepare("DELETE FROM delivery_outbox WHERE inboxId=? AND state NOT IN ('pending', 'sending')").run(inboxId));
    (await this.queueDeliveries(inboxId, userId, preferences, urgency, at, ask ? { ask } : {}));
  }

  /** A person's push devices that can ring now: a desktop app only while it runs. */
  private async reachablePushDevices(userId: string): Promise<number> {
    return ((await this.db.prepare('SELECT id, kind FROM push_subscriptions WHERE userId=?').all(userId)) as Array<{ id: string; kind: string }>)
      .filter((device) => device.kind !== 'desktop' || !this.desktopOnline || this.desktopOnline(String(device.id))).length;
  }

  private delivers(channel: DeliveryChannel): boolean {
    return !this.deliveryChannels || this.deliveryChannels.has(channel);
  }

  /** What can interrupt a person for an ask at `urgency` in an organization,
   * now: the devices it would be pushed to, and email (wiki features/push-and-voice). */
  async alertReach(userId: string, organizationId: string, urgency: Urgency, taskId?: string, now = Date.now()): Promise<AlertReach> {
    const preferences = (await this.getDeliveryPreferences(userId, organizationId));
    const wanted = preferences.pushUrgencies?.[urgency] ?? PUSH_DEFAULT_URGENCIES[urgency];
    const devices = this.delivers('push') ? (await this.reachablePushDevices(userId)) : 0;
    const name = (await this.userDisplayName(userId));
    // A ring about this task held back (ringTime): when it goes.
    const held = taskId ? (await this.db.prepare(`SELECT MIN(d.nextAt) nextAt FROM delivery_outbox d JOIN inbox i ON i.id=d.inboxId
      WHERE i.userId=? AND i.taskId=? AND d.state='pending' AND d.channel<>'browser'`).get(userId, taskId)) as { nextAt?: number | string | null } | undefined : undefined;
    const heldUntil = held?.nextAt != null && Number(held.nextAt) > now + 1_000 ? Number(held.nextAt) : undefined;
    return { userId, ...(name ? { name } : {}), urgency, wanted, devices, pushDevices: wanted ? devices : 0,
      email: this.delivers('email') && !!(preferences.emailUrgencies?.[urgency] ?? preferences.email), ...(heldUntil ? { heldUntil } : {}) };
  }

  /** The first urgent ask that could not interrupt this person, while it still
   * could not (nothing reaches them at its level now) and they have not dismissed it. */
  async missedAlert(userId: string, organizationId: string): Promise<MissedAlert | undefined> {
    const missed = readMissedAlert((await this.kvGet(missedAlertKey(organizationId, userId))));
    if (!missed || missed.seenAt) return undefined;
    return alerts((await this.alertReach(userId, organizationId, missed.urgency))) ? undefined : missed;
  }

  /** The same, in whichever of the person's organizations has one (the oldest). */
  async missedAlertAnywhere(userId: string): Promise<MissedAlert | undefined> {
    const found: MissedAlert[] = [];
    for (const entry of (await this.kvEntries(missedAlertPrefix(userId)))) {
      const missed = readMissedAlert(entry.value);
      if (missed && !missed.seenAt) {
        const shown = (await this.missedAlert(userId, missed.organizationId));
        if (shown) found.push(shown);
      }
    }
    return found.sort((a, b) => a.at - b.at)[0];
  }

  /** The person has seen the tip: it is not shown again until a device of theirs gets push and loses it. */
  async dismissMissedAlert(userId: string, organizationId: string, now = Date.now()): Promise<void> {
    const key = missedAlertKey(organizationId, userId);
    const missed = readMissedAlert((await this.kvGet(key)));
    if (missed && !missed.seenAt) (await this.kvSet(key, JSON.stringify({ ...missed, seenAt: now })));
  }

  /** Subscribe a device to a person's pushes. An endpoint (a browser), an
   * FCM token (a phone app) or a desktop app's key is one device: the same one subscribed again keeps
   * its row (fresh keys), and subscribed by someone else moves to them. A phone
   * whose token rotated names its previous row in `replaces`, which goes if it
   * is the caller's own. */
  async savePushSubscription(userId: string, input: PushSubscriptionInput, now = Date.now()): Promise<PushSubscriptionRecord> {
    const kind = input.kind ?? 'web';
    // A desktop app's key, prefixed so it can never equal a browser endpoint or an FCM token.
    const address = input.kind === 'fcm' ? input.token : input.kind === 'desktop' ? `desktop:${input.key}` : input.endpoint;
    const [p256dh, auth] = input.kind === 'web' || input.kind === undefined ? [input.keys.p256dh, input.keys.auth] : ['', ''];
    const platform = input.kind === 'fcm' ? input.platform : null;
    return this.db.transaction(async () => {
      (await this.db.lock(`push-subscription:${address}`));
      if (input.kind === 'fcm' && input.replaces) {
        const replaced = (await this.db.prepare('SELECT * FROM push_subscriptions WHERE id=? AND userId=? AND endpoint<>?')
          .get(input.replaces, userId, address)) as PushSubscriptionRow | undefined;
        if (replaced) (await this.removePushDevice(replaced, 'its token rotated', now));
      }
      const existing = (await this.db.prepare('SELECT id, userId FROM push_subscriptions WHERE endpoint=?').get(address)) as PushSubscriptionRow | undefined;
      const label = input.label?.trim().slice(0, 80) || null;
      if (existing && String(existing.userId) === userId) {
        (await this.db.prepare('UPDATE push_subscriptions SET p256dh=?, auth=?, label=?, kind=?, platform=? WHERE id=?')
          .run(p256dh, auth, label, kind, platform, existing.id));
        return (await this.pushSubscription(String(existing.id)))!;
      }
      if (existing) (await this.removePushDevice((await this.db.prepare('SELECT * FROM push_subscriptions WHERE id=?')
        .get(existing.id)) as PushSubscriptionRow, 'another person signed in on it', now));
      const id = newId('push');
      // A device that can ring them: should every device go, the next ask nothing can ring is worth a tip again.
      (await this.kvDeletePrefix(missedAlertPrefix(userId)));
      (await this.db.prepare(`INSERT INTO push_subscriptions (id, userId, endpoint, p256dh, auth, label, createdAt, kind, platform)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, userId, address, p256dh, auth, label, now, kind, platform));
      (await this.auditPushDevice(userId, `user:${userId}`, 'push-device.added', { device: id, kind, ...(platform ? { platform } : {}), ...(label ? { label } : {}) }, now));
      return (await this.pushSubscription(id))!;
    });
  }

  /** Every device added or removed leaves an audit row, scoped to its person
   * (`user:<id>`, erased with their account): who had which device, and why it went. */
  private async auditPushDevice(userId: string, principalId: string, action: 'push-device.added' | 'push-device.removed',
    detail: Record<string, unknown>, now: number): Promise<void> {
    (await this.db.prepare('INSERT INTO audit_log (ts, principalId, action, scopeKey, detail) VALUES (?, ?, ?, ?, ?)')
      .run(now, principalId, action, `user:${userId}`, JSON.stringify(detail)));
  }

  private async removePushDevice(row: PushSubscriptionRow, reason: string, now: number, principalId = 'system:push'): Promise<PushSubscriptionRecord> {
    (await this.db.prepare('DELETE FROM push_subscriptions WHERE id=?').run(row.id));
    const device = rowToPushSubscription(row);
    (await this.auditPushDevice(device.userId, principalId, 'push-device.removed',
      { device: device.id, kind: device.kind, ...(device.label ? { label: device.label } : {}), reason }, now));
    return device;
  }

  private async pushSubscription(id: string): Promise<PushSubscriptionRecord | undefined> {
    const row = (await this.db.prepare('SELECT * FROM push_subscriptions WHERE id=?').get(id)) as PushSubscriptionRow | undefined;
    return row ? rowToPushSubscription(row) : undefined;
  }

  /** A person's devices, oldest first. */
  async listPushSubscriptions(userId: string): Promise<PushSubscriptionRecord[]> {
    return ((await this.db.prepare('SELECT * FROM push_subscriptions WHERE userId=? ORDER BY createdAt, id').all(userId)) as PushSubscriptionRow[])
      .map(rowToPushSubscription);
  }

  /** How long the push log keeps a send (push_sends). */
  static readonly PUSH_LOG_MS = 7 * 86_400_000;

  /** Keep what each push service answered (the push log, wiki features/push-and-voice § Push log); older than 7 days goes. */
  async recordPushSends(userId: string, sends: readonly PushSend[], about: { at: number; inboxId?: string; taskId?: string; test?: boolean;
    tag?: string; urgency?: Urgency; kind?: PushSendKind }): Promise<void> {
    if (!sends.length) return;
    return this.db.transaction(async () => {
      (await this.db.prepare('DELETE FROM push_sends WHERE at<?').run(about.at - Store.PUSH_LOG_MS));
      for (const send of sends) (await this.db.prepare(`INSERT INTO push_sends (id, userId, deviceId, at, inboxId, taskId, test, service, status, outcome, detail,
        tag, urgency, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(send.id ?? newId('pushsend'), userId, send.deviceId, about.at,
          about.inboxId ?? null, about.taskId ?? null, about.test ? 1 : 0, send.service, send.status ?? null, send.outcome, send.detail ?? null,
          about.tag ?? null, about.urgency ?? null, about.kind ?? (about.test ? 'test' : 'ring')));
    });
  }

  /**
   * A notification was tapped or swiped away on a device (the service worker
   * reports it with the send's id, #1546): what Chrome weighs a site by, kept
   * so we see it too. Only the person's own sends; the first of each counts.
   */
  async recordPushInteraction(userId: string, sendId: string, event: 'opened' | 'dismissed', at = Date.now()): Promise<boolean> {
    const column = event === 'opened' ? 'openedAt' : 'dismissedAt';
    return Number((await this.db.prepare(`UPDATE push_sends SET ${column}=? WHERE id=? AND userId=? AND ${column} IS NULL`)
      .run(at, sendId, userId)).changes) > 0;
  }

  // ── alert receipts and linked accounts (#1596, wiki features/push-and-voice) ──

  /** Record what alerts did on a person's page or device (src/domain/alert-receipts.ts). Only about
   * asks the person may know of: their own rows, or a linked account's high or critical ones; the
   * level and organization come from the ask, never from the page. Older than 30 days goes. */
  async recordAlertReceipts(userId: string, receipts: readonly AlertReceiptInput[], at = Date.now()): Promise<number> {
    if (!receipts.length) return 0;
    const accounts = [userId, ...(await this.linkedAccounts(userId))];
    const known = new Map<string, { organizationId?: string; urgency?: string } | null>();
    const about = async (inboxId: string) => {
      if (known.has(inboxId)) return known.get(inboxId);
      const marks = accounts.map(() => '?').join(',');
      const row = ((await this.db.prepare(`SELECT organizationId, urgency, userId FROM inbox WHERE id=? AND userId IN (${marks})`).get(inboxId, ...accounts))
        ?? (await this.db.prepare(`SELECT organizationId, urgency, userId FROM alert_receipts WHERE inboxId=? AND surface='inbox' AND userId IN (${marks}) LIMIT 1`)
          .get(inboxId, ...accounts))) as { organizationId?: string | null; urgency?: string | number | null; userId: string } | undefined;
      const urgency = row ? (typeof row.urgency === 'number' || /^\d+$/.test(String(row.urgency)) ? URGENCY_LEVELS[Number(row.urgency)] : String(row.urgency ?? '')) : undefined;
      // A linked account's ask crosses over only when it is high or critical.
      const value = !row || (row.userId !== userId && urgency !== 'high' && urgency !== 'critical') ? null
        : { ...(row.organizationId ? { organizationId: String(row.organizationId) } : {}), ...(urgency ? { urgency } : {}) };
      known.set(inboxId, value);
      return value;
    };
    let recorded = 0;
    await this.db.transaction(async () => {
      (await this.db.prepare('DELETE FROM alert_receipts WHERE at<?').run(at - ALERT_RECEIPTS_MS));
      for (const receipt of receipts) {
        const ask = await about(receipt.inboxId);
        if (!ask) continue;
        (await this.db.prepare(`INSERT INTO alert_receipts (id, userId, organizationId, inboxId, urgency, surface, outcome, visible, focused, closeMs, at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(newId('receipt'), userId, ask.organizationId ?? null, receipt.inboxId, ask.urgency ?? null,
          receipt.surface, receipt.outcome, receipt.visible == null ? null : receipt.visible ? 1 : 0, receipt.focused == null ? null : receipt.focused ? 1 : 0,
          receipt.closeMs ?? null, at));
        recorded++;
      }
    });
    return recorded;
  }

  /** The server's own receipt: an urgent ask was asked (or asked again) of a person. */
  private async recordAsked(inboxId: string, userId: string, organizationId: string, urgency: Urgency, at: number): Promise<void> {
    if (urgency !== 'high' && urgency !== 'critical') return;
    (await this.db.prepare(`INSERT INTO alert_receipts (id, userId, organizationId, inboxId, urgency, surface, outcome, at)
      VALUES (?, ?, ?, ?, ?, 'inbox', 'asked', ?)`).run(newId('receipt'), userId, organizationId, inboxId, urgency, at));
  }

  /** What each push service answered for one ask, on this person's devices (Profile's Test). */
  async pushSendsFor(userId: string, inboxId: string): Promise<Array<{ deviceId: string; label?: string; service: string; outcome: string; status?: number }>> {
    return ((await this.db.prepare(`SELECT s.deviceId, d.label, s.service, s.outcome, s.status FROM push_sends s LEFT JOIN push_subscriptions d ON d.id=s.deviceId
      WHERE s.userId=? AND s.inboxId=? AND s.kind='ring' ORDER BY s.at`).all(userId, inboxId)) as Array<Record<string, unknown>>)
      .map((row) => ({ deviceId: String(row.deviceId), ...(row.label ? { label: String(row.label) } : {}), service: String(row.service), outcome: String(row.outcome),
        ...(row.status != null ? { status: Number(row.status) } : {}) }));
  }

  /** A person's receipts about one ask (Profile's Test says what each surface did). */
  async alertReceiptsFor(userId: string, inboxId: string): Promise<AlertReceipt[]> {
    const rows = (await this.db.prepare('SELECT * FROM alert_receipts WHERE userId=? AND inboxId=? ORDER BY at, id').all(userId, inboxId)) as Array<Record<string, unknown>>;
    return rows.map(rowToAlertReceipt);
  }

  /** An organization's receipts over [from, to) (metrics_report's `alerts`). */
  async alertReceiptsBetween(organizationId: string, from: number, to: number): Promise<AlertReceipt[]> {
    const rows = (await this.db.prepare(`SELECT * FROM alert_receipts WHERE inboxId IN
      (SELECT inboxId FROM alert_receipts WHERE organizationId=? AND surface='inbox' AND at>=? AND at<?)`).all(organizationId, from, to)) as Array<Record<string, unknown>>;
    return rows.map(rowToAlertReceipt);
  }

  /** The accounts linked with this one for alerts (account_links). */
  async linkedAccounts(userId: string): Promise<string[]> {
    return ((await this.db.prepare('SELECT linkedUserId FROM account_links WHERE userId=? ORDER BY createdAt').all(userId)) as Array<{ linkedUserId: string }>)
      .map((row) => String(row.linkedUserId));
  }

  /** `fromUserId` asks the account with `email` to link (both signed in freshly: the gateway checks). The
   * outgoing record is kept by email whether or not such an account exists, so the asker learns nothing
   * from it; the request reaches `toUserId` only when there is one. Kept a day. */
  async requestAccountLink(fromUserId: string, email: string, toUserId: string | undefined, at = Date.now()): Promise<void> {
    if (fromUserId === toUserId) return;
    const address = email.trim().toLowerCase();
    (await this.kvSet(`account-link-sent:${fromUserId}:${address}`, JSON.stringify({ at })));
    if (toUserId) (await this.kvSet(`account-link-request:${toUserId}:${fromUserId}`, JSON.stringify({ at, email: address })));
  }

  /** Link requests waiting on this person (incoming: who asked) and sent by them (outgoing: to which email), a day at most. */
  async accountLinkRequests(userId: string, now = Date.now()): Promise<{ incoming: Array<{ userId: string; at: number }>; outgoing: Array<{ email: string; at: number }> }> {
    const read = async (prefix: string) => (await this.kvEntries(prefix)).flatMap((entry) => {
      const at = Number((JSON.parse(entry.value) as { at?: number }).at);
      return Number.isFinite(at) && now - at < ACCOUNT_LINK_REQUEST_MS ? [{ key: entry.key.slice(prefix.length), at }] : [];
    });
    return { incoming: (await read(`account-link-request:${userId}:`)).map(({ key, at }) => ({ userId: key, at })),
      outgoing: (await read(`account-link-sent:${userId}:`)).map(({ key, at }) => ({ email: key, at })) };
  }

  /** Withdraw a request this person sent to an email. */
  async cancelAccountLinkRequest(fromUserId: string, email: string, toUserId?: string): Promise<void> {
    (await this.kvDelete(`account-link-sent:${fromUserId}:${email.trim().toLowerCase()}`));
    if (toUserId) (await this.kvDelete(`account-link-request:${toUserId}:${fromUserId}`));
  }

  /** `userId` accepts `fromUserId`'s request: linked both ways. False when there was no live request. */
  async acceptAccountLink(userId: string, fromUserId: string, now = Date.now()): Promise<boolean> {
    return this.db.transaction(async () => {
      const raw = (await this.kvGet(`account-link-request:${userId}:${fromUserId}`));
      const at = raw ? Number((JSON.parse(raw) as { at?: number }).at) : NaN;
      if (!Number.isFinite(at) || now - at >= ACCOUNT_LINK_REQUEST_MS) return false;
      for (const [a, b] of [[userId, fromUserId], [fromUserId, userId]])
        (await this.db.prepare('INSERT INTO account_links (userId, linkedUserId, createdAt) VALUES (?, ?, ?) ON CONFLICT (userId, linkedUserId) DO NOTHING').run(a, b, now));
      const email = (JSON.parse(raw!) as { email?: string }).email;
      (await this.kvDelete(`account-link-request:${userId}:${fromUserId}`));
      if (email) (await this.kvDelete(`account-link-sent:${fromUserId}:${email}`));
      return true;
    });
  }

  /** Unlink (either side), and drop requests between the two either way. */
  async unlinkAccount(userId: string, otherUserId: string): Promise<void> {
    await this.db.transaction(async () => {
      (await this.db.prepare('DELETE FROM account_links WHERE (userId=? AND linkedUserId=?) OR (userId=? AND linkedUserId=?)').run(userId, otherUserId, otherUserId, userId));
      for (const [a, b] of [[userId, otherUserId], [otherUserId, userId]]) (await this.kvDelete(`account-link-request:${a}:${b}`));
    });
  }

  /** Linked accounts' open high and critical asks that alert this person too, newest first; none about
   * a task this person has an unread ask of their own about (one alert per ask on a device). */
  async linkedAsks(userId: string): Promise<InboxItem[]> {
    const linked = await this.linkedAccounts(userId);
    if (!linked.length) return [];
    const rows = ((await this.db.prepare(`SELECT * FROM inbox WHERE userId IN (${linked.map(() => '?').join(',')}) AND unread=1 AND urgency>=?
      AND kind<>'test' ORDER BY urgency DESC, createdAt DESC LIMIT 50`).all(...linked, urgencyRank('high'))) as Array<Record<string, unknown>>).map(rowToInbox);
    const own = new Set(((await this.db.prepare('SELECT DISTINCT taskId FROM inbox WHERE userId=? AND unread=1').all(userId)) as Array<{ taskId: string }>).map((row) => String(row.taskId)));
    const seen = new Set<string>();
    return rows.filter((row) => !own.has(row.taskId) && !seen.has(row.taskId) && seen.add(row.taskId));
  }

  // ── Profile → Notifications → Test (#1596): a real ask of the person to themself ──

  /** Make a test ask (inbox kind `test`) and queue its deliveries as any ask's; the person's earlier test goes. */
  async createTestAsk(userId: string, organizationId: string, urgency: Urgency, at = Date.now()): Promise<InboxItem> {
    return this.db.transaction(async () => {
      const old = ((await this.db.prepare("SELECT id FROM inbox WHERE userId=? AND kind='test'").all(userId)) as Array<{ id: string }>).map((row) => String(row.id));
      if (old.length) {
        (await deleteRows(this.db, 'delivery_outbox', 'inboxId', old));
        (await deleteRows(this.db, 'inbox', 'id', old));
      }
      const id = newId('inbox');
      (await this.db.prepare(`INSERT INTO inbox (id, organizationId, userId, eventSeq, taskId, kind, urgency, unread, actionable, createdAt, subject)
        VALUES (?, ?, ?, ?, ?, 'test', ?, 1, 0, ?, ?)`).run(id, organizationId, userId, at * 1000, testAskTaskId(userId), urgencyRank(urgency), at,
        JSON.stringify({ kind: 'test', urgency })));
      (await this.queueDeliveries(id, userId, (await this.getDeliveryPreferences(userId, organizationId)), urgency, at, { email: false, test: true }));
      return rowToInbox((await this.db.prepare('SELECT * FROM inbox WHERE id=?').get(id)) as Record<string, unknown>);
    });
  }

  /** Test asks end TEST_ASK_MS after they were made, or once read; their notifications then close (pushClearsDue). */
  async expireTestAsks(now = Date.now()): Promise<string[]> {
    const rows = (await this.db.prepare("SELECT id, userId FROM inbox WHERE kind='test' AND (createdAt<? OR unread=0)").all(now - TEST_ASK_MS)) as Array<{ id: string; userId: string }>;
    if (!rows.length) return [];
    const ids = rows.map((row) => String(row.id));
    await this.db.transaction(async () => {
      (await deleteRows(this.db, 'delivery_outbox', 'inboxId', ids));
      (await deleteRows(this.db, 'inbox', 'id', ids));
    });
    /** Whose pages should read their inbox again. */
    return [...new Set(rows.map((row) => String(row.userId)))];
  }

  /** Non-critical rings a person got since `since` (one per notification, however many devices took it): the daily cap. */
  async pushRingsSince(userId: string, since: number): Promise<number> {
    const row = (await this.db.prepare(`SELECT COUNT(*) n FROM (SELECT DISTINCT at, tag FROM push_sends WHERE userId=? AND at>=?
      AND kind='ring' AND test=0 AND outcome='accepted' AND (urgency IS NULL OR urgency<>'critical')) rings`).get(userId, since)) as { n: number | string } | undefined;
    return Number(row?.n ?? 0);
  }

  /** The last notification a tag showed on a person's devices (a ring, not a close; a day at most), for whether a new one alerts again. */
  async lastPushRing(userId: string, tag: string, since = Date.now() - 86_400_000): Promise<{ at: number; urgency: Urgency } | undefined> {
    const row = (await this.db.prepare(`SELECT at, urgency, kind FROM push_sends WHERE userId=? AND tag=? AND at>=? AND outcome='accepted'
      AND kind IN ('ring', 'clear') ORDER BY at DESC LIMIT 1`).get(userId, tag, since)) as { at: number | string; urgency?: string | null; kind: string } | undefined;
    return row && row.kind === 'ring' ? { at: Number(row.at), urgency: normalizeUrgency(row.urgency) } : undefined;
  }

  /** What a person's devices should still show: the tag of each task or notice with an unread Inbox row. */
  async openPushTags(userId: string): Promise<string[]> {
    const own = ((await this.db.prepare('SELECT DISTINCT taskId FROM inbox WHERE userId=? AND unread=1').all(userId)) as Array<{ taskId: string }>)
      .map((row) => String(row.taskId));
    // A linked account's high and critical asks ring this person's devices too (#1596): theirs stay open as long.
    const linked = (await this.linkedAsks(userId)).map((item) => item.taskId);
    return [...new Set([...own, ...linked])].map(pushTag);
  }

  /** Whether a person (or, at high or critical, an account linked with theirs) still has something unread about a task. */
  private async unreadAbout(userId: string, taskId: string): Promise<boolean> {
    if ((await this.db.prepare('SELECT 1 FROM inbox WHERE userId=? AND taskId=? AND unread=1 LIMIT 1').get(userId, taskId))) return true;
    const linked = await this.linkedAccounts(userId);
    return linked.length > 0 && !!(await this.db.prepare(`SELECT 1 FROM inbox WHERE userId IN (${linked.map(() => '?').join(',')}) AND taskId=?
      AND unread=1 AND urgency>=? AND kind<>'test' LIMIT 1`).get(...linked, taskId, urgencyRank('high')));
  }

  /**
   * Notifications to close (#1546): each tag whose last send in the past day
   * rang a person's devices, while nothing about it is unread any more —
   * answered, withdrawn, read on another device, or the task ended. The devices
   * the ring reached get a close; once it is recorded the tag is settled.
   */
  async pushClearsDue(now = Date.now()): Promise<Array<{ userId: string; tag: string; taskId: string; deviceIds: string[]; urgency: Urgency }>> {
    const rows = (await this.db.prepare(`SELECT userId, tag, at, kind, deviceId, urgency FROM push_sends
      WHERE at>=? AND tag IS NOT NULL AND kind IN ('ring', 'clear') AND outcome='accepted' ORDER BY at DESC`)
      .all(now - 86_400_000)) as Array<{ userId: string; tag: string; at: number | string; kind: string; deviceId: string; urgency?: string | null }>;
    const latest = new Map<string, { userId: string; tag: string; at: number; kind: string; deviceIds: string[]; urgency: Urgency }>();
    for (const row of rows) {
      const key = `${row.userId}\0${row.tag}`;
      const seen = latest.get(key);
      if (!seen) latest.set(key, { userId: String(row.userId), tag: String(row.tag), at: Number(row.at), kind: String(row.kind),
        deviceIds: [String(row.deviceId)], urgency: normalizeUrgency(row.urgency) });
      else if (seen.at === Number(row.at) && seen.kind === row.kind) seen.deviceIds.push(String(row.deviceId));
    }
    const due: Array<{ userId: string; tag: string; taskId: string; deviceIds: string[]; urgency: Urgency }> = [];
    for (const send of latest.values()) {
      const taskId = tagTaskId(send.tag);
      if (send.kind !== 'ring' || !taskId) continue;
      if (!(await this.unreadAbout(send.userId, taskId))) due.push({ userId: send.userId, tag: send.tag, taskId, deviceIds: [...new Set(send.deviceIds)], urgency: send.urgency });
    }
    return due;
  }

  /** The person's time zone, as their browser last said (quiet hours). */
  async userTimeZone(userId: string): Promise<string | undefined> {
    const row = (await this.db.prepare('SELECT timeZone FROM user_preferences WHERE userId=?').get(userId)) as { timeZone?: string | null } | undefined;
    return row?.timeZone ? String(row.timeZone) : undefined;
  }

  async setUserTimeZone(userId: string, timeZone: string): Promise<void> {
    (await this.db.prepare(`INSERT INTO user_preferences (userId, timeZone) VALUES (?, ?)
      ON CONFLICT(userId) DO UPDATE SET timeZone=excluded.timeZone`).run(userId, timeZone));
  }

  /** A person's push log, newest first (7 days). */
  async listPushSends(userId: string, opts: { limit?: number; deviceId?: string } = {}): Promise<PushSendRecord[]> {
    const rows = (await this.db.prepare(`SELECT * FROM push_sends WHERE userId=? AND at>=?${opts.deviceId ? ' AND deviceId=?' : ''} ORDER BY at DESC, id DESC LIMIT ?`)
      .all(userId, Date.now() - Store.PUSH_LOG_MS, ...(opts.deviceId ? [opts.deviceId] : []), Math.max(1, Math.min(opts.limit ?? 50, 500)))) as
      Array<Record<'id' | 'deviceId' | 'at' | 'service' | 'outcome' | 'status' | 'detail' | 'inboxId' | 'taskId' | 'test'
        | 'tag' | 'urgency' | 'kind' | 'openedAt' | 'dismissedAt', string | number | null>>;
    return rows.map((row) => ({ id: String(row.id), deviceId: String(row.deviceId), at: Number(row.at), service: String(row.service), outcome: String(row.outcome) as PushSend['outcome'],
      ...(row.status != null ? { status: Number(row.status) } : {}), ...(row.detail ? { detail: String(row.detail) } : {}),
      ...(row.inboxId ? { inboxId: String(row.inboxId) } : {}), ...(row.taskId ? { taskId: String(row.taskId) } : {}),
      ...(Number(row.test) ? { test: true } : {}), ...(row.tag ? { tag: String(row.tag) } : {}),
      ...(row.urgency ? { urgency: normalizeUrgency(row.urgency) } : {}), ...(row.kind ? { kind: String(row.kind) as PushSendKind } : {}),
      ...(row.openedAt != null ? { openedAt: Number(row.openedAt) } : {}), ...(row.dismissedAt != null ? { dismissedAt: Number(row.dismissedAt) } : {}) }));
  }

  /** Each of a person's devices with its last send (the push log). */
  async listPushDevices(userId: string): Promise<PushSubscriptionRecord[]> {
    const devices = (await this.listPushSubscriptions(userId));
    const sends = (await this.listPushSends(userId, { limit: 500 }));
    return devices.map((device) => {
      const last = sends.find((send) => send.deviceId === device.id);
      return last ? { ...device, lastSend: last } : device;
    });
  }

  /** Remove one of the person's own devices; false if they have none by that id. */
  async deletePushSubscription(userId: string, id: string, now = Date.now()): Promise<boolean> {
    return this.db.transaction(async () => {
      const row = (await this.db.prepare('SELECT * FROM push_subscriptions WHERE id=? AND userId=?').get(id, userId)) as PushSubscriptionRow | undefined;
      if (!row) return false;
      (await this.removePushDevice(row, 'turned off by them', now, `user:${userId}`));
      return true;
    });
  }

  /** A send failed for good (the push service says the device is gone, or its
   * token is not one): forget the device, audited with `reason`. The removed device, if it was still there. */
  async expirePushSubscription(id: string, reason: string, now = Date.now()): Promise<PushSubscriptionRecord | undefined> {
    return this.db.transaction(async () => {
      const row = (await this.db.prepare('SELECT * FROM push_subscriptions WHERE id=?').get(id)) as PushSubscriptionRow | undefined;
      return row ? this.removePushDevice(row, reason, now) : undefined;
    });
  }

  async markPushed(id: string, at = Date.now()): Promise<void> {
    (await this.db.prepare('UPDATE push_subscriptions SET lastPushedAt=? WHERE id=?').run(at, id));
  }

  async setDeliveryPreferences(preferences: DeliveryPreferences): Promise<DeliveryPreferences> {
    return this.db.transaction(async () => {

    if (!(await this.organizationMembership(preferences.organizationId, preferences.userId))) throw new Error('user is not an organization member');
    (await this.db.prepare(`INSERT INTO delivery_preferences (userId, organizationId, json) VALUES (?, ?, ?)
      ON CONFLICT(userId, organizationId) DO UPDATE SET json=excluded.json`)
      .run(preferences.userId, preferences.organizationId, JSON.stringify(preferences)));
    return preferences;
  
    });
  }

  private async getTaskShallow(id: string): Promise<TaskRecord | undefined> {
    return (await this.taskMetadata(id));
  }

  /** Human whose Git identity should own development performed for this task.
   * Agent-created children inherit through their parent chain; automations with
   * no human ancestor intentionally return undefined. */
  async taskCreatorUserId(taskId: string): Promise<string | undefined> {
    let task = (await this.getTaskShallow(taskId));
    const visited = new Set<string>();
    while (task && !visited.has(task.id)) {
      visited.add(task.id);
      if (task.createdBy?.kind === 'user') return task.createdBy.userId;
      if (task.createdBy?.kind === 'avatar') {
        task = (await this.getTaskShallow(task.createdBy.avatarId));
        continue;
      }
      if (task.createdBy?.kind !== 'task-agent') return undefined;
      task = (await this.getTaskShallow(task.createdBy.taskId));
    }
    return undefined;
  }

  /** The person a task acts for, as whom it calls Authorizers (wiki features/avatars
   * § Who calls an Authorizer): whose authority it uses — its delegation's person —
   * or, when an Authorizer backs its authority instead, the person it was called for
   * (`_authorization.calledFor`). A task with neither (one from before, a
   * sub-task of an Authorizer's fork) acts for the person behind whoever made it: a
   * person, or the task whose agent did. Undefined for a task tavya made for
   * nobody (GitHub recovery): it acts for no person. */
  async taskPersonUserId(taskId: string): Promise<string | undefined> {
    let task = (await this.getTaskShallow(taskId));
    const visited = new Set<string>();
    while (task && !visited.has(task.id)) {
      visited.add(task.id);
      const authorization = task.params?._authorization as { delegationId?: unknown; calledFor?: unknown } | undefined;
      if (typeof authorization?.delegationId === 'string') {
        // Its person stays its person once the delegation is withdrawn (it then acts for nobody at all).
        const person = (await this.humanDelegationRow(authorization.delegationId))?.record?.humanUserId;
        if (typeof person === 'string' && person) return person;
      }
      if (typeof authorization?.calledFor === 'string' && authorization.calledFor) return authorization.calledFor;
      const creator = task.createdBy;
      if (creator?.kind === 'user') return creator.userId;
      if (creator?.kind === 'task-agent') task = (await this.getTaskShallow(creator.taskId));
      else if (creator?.kind === 'avatar') task = (await this.getTaskShallow(creator.avatarId));
      else return undefined;
    }
    return undefined;
  }

  private async expandPrincipal(principal: ProjectPrincipalRef, projectId: string): Promise<string[]> {
    if (principal.kind === 'user') return [principal.userId];
    if (principal.kind === 'team') return ((await this.listTeamMemberships(principal.teamId))).map((m) => m.userId);
    if (principal.kind === 'organization') return (await this.listOrganizationMemberships(principal.organizationId)).map((member) => member.userId);
    if (principal.kind === 'avatar') return [];
    return [];
  }

  /** Resolve the audience declared by the workflow's current human wait. */
  async humanAudience(taskId: string, requested?: string[]): Promise<string[]> {
    return runAudienceAsync(humanAudience(taskId, requested), async (sql, params) => (await this.db.prepare(sql).all(...params)));
  }

  /** Resolve project-relative selectors (`@maintainers`, `@admins`, `@team:…`)
   * where there is no task yet, such as a task being created. */
  async projectAudience(projectId: string, requested: string[]): Promise<string[]> {
    return runAudienceAsync(humanAudience({ id: '', projectId, createdBy: undefined, lastView: undefined }, requested),
      async (sql, params) => (await this.db.prepare(sql).all(...params)));
  }

  /** The people a task's Review confirmation waits on (its reviewers). */
  async reviewAudienceOf(taskId: string): Promise<string[]> {
    const task = (await this.getTask(taskId));
    return task ? this.reviewAudience(task) : [];
  }

  private async reviewAudience(task: TaskRecord): Promise<string[]> {
    return runAudienceAsync(reviewAudience(task), async (sql, params) => (await this.db.prepare(sql).all(...params)));
  }

  /** Who answers a blocked task: its reviewers, else its assignee, else whoever
   * created it — the person the workflow's own escalation names. Never nobody. */
  private async escalationAudience(task: TaskRecord): Promise<string[]> {
    const users = (await this.reviewAudience(task));
    if (!users.length && task.assignee) users.push(...(await this.expandPrincipal(task.assignee, task.projectId)));
    if (!users.length) users.push(...(await this.humanAudience(task.id, ['@creator'])));
    return users;
  }

  private audienceReader() {
    const cache = new Map<string, Promise<any[]>>();
    return (sql: string, params: unknown[]) => {
      const key = JSON.stringify([sql, params]);
      let result = cache.get(key);
      if (!result) { result = this.readRows<any>(sql, params); cache.set(key, result); }
      return result;
    };
  }

  /**
   * Every inbox delete goes through here. `claimDelivery` inner-joins `inbox`,
   * so a row dropped without its pending deliveries strands them in the outbox
   * forever (the same defect `deleteTask` documents).
   */
  private async deleteInbox(where: string, params: unknown[]): Promise<number> {
    const ids = ((await this.db.prepare(`SELECT id FROM inbox WHERE ${where}`).all(...(params as any[]))) as any[])
      .map((row) => String(row.id));
    if (!ids.length) return 0;
    (await deleteRows(this.db, 'delivery_outbox', 'inboxId', ids));
    (await deleteRows(this.db, 'inbox', 'id', ids));
    return ids.length;
  }

  /** The people who asked to cancel a task (`task.cancel-requested` `by`). */
  private async cancellersOf(taskId: string): Promise<string[]> {
    return ((await this.db.prepare(`SELECT DISTINCT json_extract(payload, '$.by') AS by FROM events
      WHERE taskId=? AND type='task.cancel-requested'`).all(taskId)) as Array<{ by: unknown }>)
      .map((row) => row.by).filter((by): by is string => typeof by === 'string');
  }

  /** Approval asks on a task that still ask someone: neither answered nor
   * ignored since they were (last) raised. A request passed on to other people
   * is raised again, so an earlier Ignore no longer silences it. It agrees with
   * the records' rule (`openRequests`, src/platform/task-needs.ts) for every
   * kind and state (tests/task-needs-kinds.test.ts): an app connection that
   * stopped asking says so with `connection.updated` (no decision event unless
   * a sweep resumes its task), and an MCP question expires by age. */
  private async hasPendingApprovals(taskId: string): Promise<boolean> {
    return Boolean((await this.db.prepare(`SELECT 1 FROM events e
      WHERE e.taskId=? AND e.type IN (${APPROVAL_ASKS}) AND NOT ${TURN_ON_ASK}
        AND NOT (e.type='mcp.elicitation-requested' AND e.ts < ?)
        AND NOT EXISTS (SELECT 1 FROM events r WHERE r.taskId=e.taskId AND r.seq > e.seq
          AND (((r.type IN (${APPROVAL_SILENCERS}) OR ${CONNECTION_STOPPED_ASKING})
              AND json_extract(r.payload, '$.requestId') = json_extract(e.payload, '$.requestId'))
            -- A spend put off ("Not now") is its Status item's: the task's put-aside list, announced as ask.dismissed.
            OR (r.type='ask.dismissed' AND e.type='spend.approval-requested'
              AND json_extract(r.payload, '$.itemId') = ('spend:' || json_extract(e.payload, '$.requestId')))))
      LIMIT 1`).get(taskId, Date.now() - ELICITATION_OPEN_FOR_MS)));
  }

  /** The people a task still asks to turn their computer's relay on: its turn-on asks neither ticked nor put aside. */
  private async openTurnOnOwners(taskId: string): Promise<Array<{ userId: string; seq: number }>> {
    const rows = (await this.db.prepare(`SELECT json_extract(e.payload, '$.ownerUserId') userId, MAX(e.seq) seq FROM events e
      WHERE e.taskId=? AND ${TURN_ON_ASK}
        AND NOT EXISTS (SELECT 1 FROM events r WHERE r.taskId=e.taskId
          AND r.type IN (${APPROVAL_SILENCERS}) AND r.seq > e.seq
          AND json_extract(r.payload, '$.requestId') = json_extract(e.payload, '$.requestId'))
      GROUP BY json_extract(e.payload, '$.ownerUserId')`).all(taskId)) as Array<{ userId?: unknown; seq?: unknown }>;
    return rows.filter((row) => typeof row.userId === 'string' && row.userId).map((row) => ({ userId: String(row.userId), seq: Number(row.seq) }));
  }

  /** Drop the turn-on steps of a task whose relay asks are ticked or put aside (pramana#292). */
  private async dischargeTurnOnSteps(taskId: string): Promise<number> {
    const open = new Set((await this.openTurnOnOwners(taskId)).map((row) => row.userId));
    const rows = (await this.db.prepare("SELECT id, userId FROM inbox WHERE taskId=? AND kind='needs-you' AND subject IS NULL").all(taskId)) as Array<{ id: string; userId: string }>;
    let dropped = 0;
    for (const row of rows) if (!open.has(String(row.userId))) dropped += (await this.deleteInbox('id=?', [String(row.id)]));
    return dropped;
  }

  /** Whom a request asks (an `APPROVAL_ASK_TYPES` event): the people it lists as
   * one of the task's inbox rows. The ingest and the boot repair share it. */
  private async approvalRecipients(task: { id: string; projectId: string }, organizationId: string,
    ev: { type: string; payload: Record<string, unknown> }): Promise<string[]> {
    if (ev.type === 'credential.approval-requested' || ev.type === 'connection.requested') {
      // Whom it asks: a sub-task's parent (`task:<id>`, its agent is told,
      // no person is) or the people the parent passed it on to.
      if (Array.isArray(ev.payload.audience)) return this.humanAudience(task.id, ev.payload.audience.map(String));
      const users = (await this.humanAudience(task.id, ['@creator']));
      // The creator is the natural first audience, while organization owners
      // remain a deterministic resolver for automated/delegated tasks.
      for (const member of (await this.listOrganizationMemberships(organizationId)))
        if (member.role === 'owner') users.push(member.userId);
      // A project's own vault item is also its maintainers' to decide (owner-authority.ts).
      if (ev.payload.ownerProjectId && ev.payload.ownerProjectId === task.projectId)
        users.push(...(await this.humanAudience(task.id, ['@maintainers'])));
      return users;
    }
    // An environment change (wiki features/project-environment): the people its task's Authorizer
    // names who may change the project's settings, else the project's maintainers.
    if (ev.type === 'environment.approval-requested')
      return this.humanAudience(task.id, Array.isArray(ev.payload.audience) ? ev.payload.audience.map(String) : ['@maintainers']);
    // A payment on a person's card, or browsing through a person's computer,
    // asks its owner alone (wiki features/personal-items § Cards, features/browsing-relay).
    if (ev.type === 'spend.approval-requested' || ev.type === 'relay.approval-requested')
      return Array.isArray(ev.payload.audience) ? this.humanAudience(task.id, ev.payload.audience.map(String)) : [];
    return Array.isArray(ev.payload.recipients) ? ev.payload.recipients.map(String) : [];
  }

  /**
   * Does an outstanding approval stand in for a task's hold on a person? Only
   * while it is listed for someone: an ignored request lists nobody, and the
   * pending approval would otherwise keep the hold off every list (#952 sat in
   * Review in nobody's For me so).
   */
  private async approvalStandsForHold(taskId: string): Promise<boolean> {
    return !!(await this.db.prepare("SELECT 1 FROM inbox WHERE taskId=? AND kind='approval-requested' AND subject IS NULL LIMIT 1").get(taskId))
      && (await this.hasPendingApprovals(taskId));
  }

  /**
   * Whether the task has a question open that its agent asked of people by
   * name (escalate_to_human): the same derivation as its Status card
   * (conversationAsks, with its closures, "Not now"s and the tasks it reports
   * to), so the person's Inbox row and the card open and close together. A
   * question stays open while the task works on, woken by another message or
   * a restarted turn (#1494: #1456's critical asks left the owner's Inbox 9 s
   * and 63 s after they were asked, while the card still listed them).
   */
  async personAsksOpen(taskId: string): Promise<boolean> {
    // Everything the answer depends on except the conversation itself, which is named by its
    // revision (conversationRef) or, stored inline, its length: a save that changes none of it
    // (most saves while an ask is open) reuses the last answer instead of parsing the whole
    // conversation again (≈29 ms for 5,000 messages / 3 MB, measured for #1494).
    const head = (await this.db.prepare(`SELECT lastView, conversationRef, LENGTH(conversation) conversationLength, parentTaskId, createdBy
      FROM tasks WHERE id=?`).get(taskId)) as { lastView?: string; conversationRef?: string | null; conversationLength?: number | string | null;
        parentTaskId?: string | null; createdBy?: string | null } | undefined;
    if (!head?.lastView) return false;
    let status: Partial<TaskView> & { messages?: unknown[] };
    try { status = JSON.parse(head.lastView); } catch { return false; }
    if (!status.status || ['done', 'cancelled'].includes(status.status)) return false;
    const closures = (await this.kvGet(askClosuresKey(taskId)));
    const dismissals = (await this.kvGet(askDismissalsKey(taskId)));
    const key = JSON.stringify([status.status, status.waitingFor ?? null, head.conversationRef ?? null, Number(head.conversationLength ?? 0),
      status.messages?.length ?? null, closures ?? null, dismissals ?? null, head.parentTaskId ?? null, head.createdBy ?? null]);
    const cached = this.personAsksMemo.get(taskId);
    if (cached?.key === key) return cached.open;
    const row = (await this.db.prepare('SELECT conversation FROM tasks WHERE id=?').get(taskId)) as { conversation?: string | null } | undefined;
    let view: TaskView;
    try { view = { ...(row?.conversation ? JSON.parse(row.conversation) : {}), ...status } as TaskView; } catch { return false; }
    const parse = (raw: string | undefined) => { try { return raw ? JSON.parse(raw) as unknown : undefined; } catch { return undefined; } };
    const record = parse(closures);
    let creator: { kind?: string; taskId?: string } = {};
    try { creator = head.createdBy ? JSON.parse(head.createdBy) : {}; } catch { /* none */ }
    const answeringTasks = [head.parentTaskId ?? undefined, creator.kind === 'task-agent' ? creator.taskId : undefined]
      .filter((id): id is string => !!id && id !== taskId);
    const openFrom = readAsksOpenFrom(record);
    const asks = withDismissals(conversationAsks({ messages: view.messages ?? [], waitingFor: view.waitingFor, status: view.status ?? 'active' },
      { closed: readAskClosures(record), answeringTasks, ...(openFrom !== undefined ? { openFrom } : {}) }),
      readAskDismissals(parse(dismissals)).items);
    const open = asks.some((ask) => ask.people && askOpen(ask));
    // A few hundred tasks with a person's ask open at once at most; the oldest entry goes first.
    this.personAsksMemo.delete(taskId);
    this.personAsksMemo.set(taskId, { key, open });
    if (this.personAsksMemo.size > 512) this.personAsksMemo.delete(this.personAsksMemo.keys().next().value!);
    return open;
  }
  /** personAsksOpen's last answer per task, and the inputs it was derived from. */
  private readonly personAsksMemo = new Map<string, { key: string; open: boolean }>();

  /** Whether anyone has a task's escalation row (idx_inbox_task): the cheap check before deriving its asks. */
  private async hasEscalationRow(taskId: string): Promise<boolean> {
    return !!(await this.db.prepare("SELECT 1 FROM inbox WHERE taskId=? AND kind='escalated' AND subject IS NULL LIMIT 1").get(taskId));
  }

  /** A task held on a person by its state: Needs input from people, or escalated (not to its parent). */
  private async heldOnPerson(taskId: string): Promise<boolean> {
    const state = (await this.db.prepare(`SELECT json_extract(lastView, '$.stage') stage, json_extract(lastView, '$.waitingFor.kind') waiting,
      json_extract(lastView, '$.status') status FROM tasks WHERE id=?`).get(taskId)) as { stage?: string | null; waiting?: string | null; status?: string | null } | undefined;
    if (!state || ['done', 'failed', 'cancelled'].includes(String(state.status ?? ''))) return false;
    return state.waiting === 'human' || (state.stage === 'escalated' && state.waiting !== 'parent');
  }

  /**
   * Drop a task's escalation rows once nothing holds it on a person: not its
   * state, and no question asked of people still open (answered, withdrawn,
   * replaced or put aside). Called whenever its conversation or its asks
   * change — an answer to a question asked while the task kept working
   * changes no lifecycle state, so no `view.updated` comes with it.
   */
  private async dischargeAnsweredEscalations(taskId: string): Promise<void> {
    if (!(await this.hasEscalationRow(taskId))) return;
    if ((await this.heldOnPerson(taskId)) || (await this.personAsksOpen(taskId))) return;
    // A login only a person can restore is an ask of its own (raiseHold).
    const wait = (await this.db.prepare(`SELECT json_extract(lastView, '$.waitingFor.kind') waiting, json_extract(lastView, '$.waitingFor.detail') detail,
      json_extract(lastView, '$.waitingFor.earliestResetAt') resetAt FROM tasks WHERE id=?`).get(taskId)) as
      { waiting?: string | null; detail?: string | null; resetAt?: number | null } | undefined;
    if (wait && accountWaitNeedsPerson({ kind: wait.waiting, detail: wait.detail, earliestResetAt: wait.resetAt })) return;
    (await this.deleteInbox("taskId=? AND kind='escalated' AND subject IS NULL", [taskId]));
  }

  /**
   * An inbox row is a LIVE ask (or the task's latest outcome), never a copy of
   * the event log. Three invariants keep the panel readable, and every one of
   * them is a bug this replaced:
   *
   *  - one row per (user, task, kind) — a repeat of the same ask updates the row
   *    in place and keeps its original age, instead of stacking a new one;
   *  - at most one HOLD row per (user, task) — a new hold (review, question,
   *    assignment) supersedes the previous one, because it is what the task needs
   *    from you *now*; a request you decide (`approval-requested`) and a step you
   *    take (`needs-you`) stand beside it until answered. For me draws all of a
   *    task's rows as one row (attentionAsks groups them by task);
   *  - a row is DELETED the moment its ask is discharged (the task stopped
   *    waiting on a human, every approval was resolved, the task finished).
   *
   * Machine waits — an account lease, a host agent slot, the merge queue — are
   * not asks. Reporting `status === 'waiting'` as a review request is what
   * turned one task in review into 66 unread "review requested" rows.
   */
  private async materializeInbox(eventSeq: number, ev: KarmaxEvent): Promise<void> {
    return this.db.transaction(async () => {

    const task = (await this.getTaskShallow(ev.taskId));
    const project = task && (await this.getProject(task.projectId));
    if (!task || !project?.organizationId) return;
    const status = ev.type === 'view.updated' ? String(ev.payload.status ?? '') : '';
    const finished = ['done', 'failed', 'cancelled'].includes(status);
    // A workflow that has run out of retries and Resolve escalates with stage
    // `escalated` and no `waitingFor`: it is blocked on a person all the same
    // (legibench3#18 escalated this way and told nobody).
    const escalated = ev.type === 'view.updated' && ev.payload.stage === 'escalated' && !finished;
    // A permanent co-ordinator that fails — its run, or a stage it could not
    // get past — is a critical ask: the project stops being run (wiki
    // features/coordinator). It retries on its own, backing off.
    const coordinatorFailed = ev.type === 'view.updated' && !!coordinatorSetting(task.params)
      && (status === 'failed' || status === 'blocked' || escalated);
    // A turn waiting for a model login only a person can add, sign in again or
    // switch on (src/domain/account-wait.ts): an ask, unlike quota or a busy login.
    const loginWait = ev.type === 'view.updated' && !finished && !escalated && ev.payload.waitingFor === 'account'
      && accountWaitNeedsPerson({ detail: typeof ev.payload.waitingDetail === 'string' ? ev.payload.waitingDetail : undefined,
        earliestResetAt: typeof ev.payload.waitingResetAt === 'number' ? ev.payload.waitingResetAt : undefined });

    // ── Discharge: drop what the task no longer needs from anybody ───────────
    if (APPROVAL_DECISION_TYPES.includes(ev.type) || APPROVAL_DISMISSAL_TYPES.includes(ev.type)) {
      if (ev.type.startsWith('relay.')) (await this.dischargeTurnOnSteps(task.id));
      if (!(await this.hasPendingApprovals(task.id))) {
        (await this.deleteInbox("taskId=? AND kind='approval-requested'", [task.id]));
        // Ignoring a request silences the request, not the task: if the task is
        // parked on a person, that is still an ask (LVPM #8 waited at Needs input
        // for days, in nobody's For me, after its app request was ignored).
        if (APPROVAL_DISMISSAL_TYPES.includes(ev.type)) (await this.raiseHold(task.id, eventSeq, ev.ts));
      }
      return;
    }
    // A failed task keeps its approval asks: its requests stay pending, since
    // recovery resumes it still waiting on them (SETTLES_REQUESTS).
    if (finished) (await this.deleteInbox(status === 'failed'
      ? "taskId=? AND actionable=1 AND kind<>'approval-requested'" : 'taskId=? AND actionable=1', [task.id]));
    else if (ev.type === 'view.updated') {
      // The task is live again, so its last outcome has stopped being news — and
      // any ask it had parked on is answered unless it is STILL on a human.
      // A question it asked of people by name stays theirs while it is open, whatever woke the task
      // (a message, a restarted turn): its row goes when the question is answered or closed.
      // Its conversation is derived only when there is a row to keep (an indexed probe): nearly every
      // view.updated is a task with none, and the derivation reads and parses its whole conversation.
      const stale = ev.payload.waitingFor === 'human' || escalated ? ["'update'"]
        : loginWait || ((await this.hasEscalationRow(task.id)) && (await this.personAsksOpen(task.id)))
          ? ["'update'", "'review-requested'"] : ["'update'", "'review-requested'", "'escalated'"];
      (await this.deleteInbox(`taskId=? AND kind IN (${stale.join(', ')})`, [task.id]));
    }

    // A run stopped with its series ("Sign out everywhere", `revokedBy.series`)
    // asks nothing of its own: its series stands for it, so For me lists it once
    // and authorizing the series again carries the run on (KarmaxApi.carryRunsOn).
    if (ev.type === 'view.updated' && stoppedWithItsSeries(task)) {
      (await this.deleteInbox("taskId=? AND kind IN ('escalated', 'review-requested')", [task.id]));
      return;
    }

    // A question a person put aside ("Not now", wiki features/task-status): off
    // For me, and kept off while the task waits on that same ask; asked again
    // (another question or deadline), it is an ask again.
    // …and one its asker withdrew or replaced (KarmaxApi.withdrawAsk): asks nobody now.
    if (ev.type === 'ask.dismissed' || ev.type === 'ask.withdrawn') {
      if (ev.payload.wait) (await this.deleteInbox("taskId=? AND kind='escalated'", [task.id]));
      else (await this.dischargeAnsweredEscalations(task.id));
      return;
    }
    if (ev.type === 'view.updated' && ev.payload.waitingFor === 'human' && ev.payload.stage !== 'review') {
      const raw = (await this.kvGet(askDismissalsKey(task.id)));
      let putAside = false;
      try { putAside = !!raw && readAskDismissals(JSON.parse(raw)).waits.includes(waitSignature(ev.payload.waitingDetail, ev.payload.waitingUntil)); } catch { /* unreadable: still an ask */ }
      if (putAside) { (await this.deleteInbox("taskId=? AND kind='escalated'", [task.id])); return; }
    }

    // ── Classify: what is this event asking of whom ─────────────────────────
    let kind: InboxItem['kind'] | undefined;
    let actionable = false;
    let users: string[] = [];
    let alertDelayMs = 0;
    if (ev.type === 'task.responsibility-changed' || ev.type === 'task.assigned') {
      kind = 'assigned'; actionable = true;
      if (task.assignee) users = (await this.expandPrincipal(task.assignee, task.projectId));
    } else if (ev.type === 'task.mentioned') {
      kind = 'mentioned';
      // An @mention in a task's conversation is addressed to people. It is
      // delivered as an ask (their device alerts them) unless it is a reply the
      // task does not wait on (`ask: false`, #613), which is routine news.
      // Either way it is listed for them only until they read it
      // (`attentionAsks`). (Historical single-principal mentions stay routine.)
      if (Array.isArray(ev.payload.recipients)) {
        actionable = ev.payload.ask !== false;
        users = (await this.humanAudience(task.id, ev.payload.recipients.map(String)));
      } else {
        const mentioned = ev.payload.principal as PrincipalRef | undefined;
        if (mentioned) users = (await this.expandPrincipal(mentioned, task.projectId));
      }
    } else if (APPROVAL_ASK_TYPES.includes(ev.type)) {
      // Turning a person's computer on is their step, not an approval (TURN_ON_ASK).
      kind = isTurnOnAsk(ev) ? 'needs-you' : 'approval-requested'; actionable = true;
      users = (await this.approvalRecipients(task, project.organizationId, ev));
    } else if (isReviewRequestEvent(ev.type)) {
      kind = 'review-requested'; actionable = true; users = (await this.reviewAudience(task));
    } else if (ev.type.includes('escalat')) {
      kind = 'escalated'; actionable = true;
      // An escalation names who it goes to; the view that will say so may not be
      // published yet (the workflow applies a redirect asynchronously).
      users = Array.isArray(ev.payload.audience) && ev.payload.audience.length
        ? (await this.humanAudience(task.id, ev.payload.audience.map(String)))
        : [];
      // An ask that resolves to nobody still reaches someone who can act.
      if (!users.length) users = (await this.escalationAudience(task));
    } else if (coordinatorFailed) {
      kind = 'escalated'; actionable = true;
      users = (await this.escalationAudience(task));
    } else if (ev.type === 'view.updated' && (ev.payload.waitingFor === 'human' || escalated && ev.payload.waitingFor !== 'parent')) {
      // (A sub-task escalated to its parent asks its parent's agent, not people.)
      // The lifecycle states that are an ask: the task is parked ON a human.
      // While an approval is outstanding that approval IS the ask, and it was
      // already routed to exactly the people who can answer it. An ignored one
      // asks nobody, so it does not stand in for the hold: no workflow waits on
      // an ignored request (`requestHoldsTask`), so the hold is the task's own.
      if ((await this.approvalStandsForHold(task.id))) return;
      kind = ev.payload.stage === 'review' ? 'review-requested' : 'escalated';
      actionable = true;
      users = (await this.escalationAudience(task));
    } else if (loginWait) {
      kind = 'escalated'; actionable = true; alertDelayMs = LOGIN_WAIT_ALERT_DELAY_MS;
      users = (await this.humanAudience(task.id, [...LOGIN_WAIT_AUDIENCE]));
    } else if (finished) {
      kind = 'update';
      for (const subscriber of (await this.subscribersFor(task.id))) users.push(...(await this.expandPrincipal(subscriber, task.projectId)));
      // A task you cancelled yourself is not news to you.
      if (status === 'cancelled') {
        const cancellers = new Set((await this.cancellersOf(task.id)));
        users = users.filter((userId) => !cancellers.has(userId));
      }
    } else if (ev.type === 'task.cancel-requested' && typeof ev.payload.by === 'string') {
      // Recorded once the workflow accepted it, so the task may have ended first.
      (await this.deleteInbox("taskId=? AND userId=? AND kind='update'", [task.id, ev.payload.by]));
      return;
    }
    if (!kind) return;
    // The requester states urgency ONCE, on the event that raises the ask; the
    // lifecycle ticks that restate it carry none. So an explicit level always
    // wins, and silence leaves whatever the ask was already raised at — never
    // demoting an agent's "critical" back to the kind's default on the next tick.
    const requested = coordinatorFailed ? 'critical' as const
      : ev.payload.urgency === undefined ? undefined : normalizeUrgency(ev.payload.urgency);
    // Which ask a ring is about (ringTime): its words, or the key its asker gave (a reworded copy keeps the one it replaces).
    // A request (a card, an app, a payment…) is its own ask: a second card on a task rings a minute after the first, not five.
    const request = (kind === 'approval-requested' || kind === 'needs-you') && typeof ev.payload.requestId === 'string' && ev.payload.requestId ? ev.payload.requestId : undefined;
    const ringAsk = ev.type === 'task.escalated' ? (typeof ev.payload.ask === 'string' && ev.payload.ask ? ev.payload.ask : askRingKey(ev.payload.detail))
      : ev.type === 'task.mentioned' ? askRingKey(ev.payload.text)
      : request ? `request:${request}`
      : ev.type === 'view.updated' && ev.payload.waitingFor === 'human' ? askRingKey(ev.payload.waitingDetail) : undefined;
    for (const userId of new Set(users)) {
      const preferences = (await this.getDeliveryPreferences(userId, project.organizationId));
      if (!actionable && !preferences.routine) continue;
      // A request a parent passed on with its note (`via`) is the question that note was
      // escalated as, asked on the request's card: it replaces that question's row.
      if (kind === 'approval-requested' && ev.payload.via) (await this.deleteInbox("userId=? AND taskId=? AND kind='escalated'", [userId, task.id]));
      const existing = (await this.db.prepare('SELECT id, urgency FROM inbox WHERE userId=? AND taskId=? AND kind=?')
        .get(userId, task.id, kind)) as { id: string; urgency: number | string } | undefined;
      const louder = (row: { urgency: number | string }) => !!requested && urgencyRank(requested) > Number(row.urgency);
      if (existing && kind === 'mentioned') {
        // Another message to them: unread again, still an ask if either was, and
        // new — it arrives now, so For me and the bell put it with today's.
        (await this.db.prepare(`UPDATE inbox SET eventSeq=?, actionable=CASE WHEN ?=1 THEN 1 ELSE actionable END, unread=1, readAt=NULL, createdAt=?${requested ? ', urgency=?' : ''} WHERE id=?`)
          .run(eventSeq, actionable ? 1 : 0, ev.ts, ...(requested ? [urgencyRank(requested)] : []), existing.id));
        // …and a new notification: an ask said again alerts again (#1456 asked twice).
        if (actionable) (await this.redeliver(existing.id, userId, preferences, requested
          ?? URGENCY_LEVELS[Number(existing.urgency)] ?? DEFAULT_URGENCY.mentioned, ev.ts, ringAsk));
        continue;
      }
      if (existing) {
        // The same ask, restated. Point it at the newest event but leave its age
        // and read state alone: a repeat is not a new notification. Louder, it is
        // one: unread again, so a page that read it as it arrived (the task on
        // screen, its lifecycle tick at the kind's default) announces it at its
        // real level (#1494).
        // An agent asking (escalate_to_human) is a new ask even where its task's row is
        // still listed for an open earlier one: new, unread, and it rings (ringTime holds it
        // if the person was just rung about this task).
        // So is another request while its task's row still lists an earlier one (two cards open at once).
        const asked = actionable && (ev.type === 'task.escalated' || !!request);
        const raised = actionable && (asked || louder(existing));
        (await this.db.prepare(`UPDATE inbox SET eventSeq=?, actionable=?${requested ? ', urgency=?' : ''}${raised ? ', unread=1, readAt=NULL' : ''}${asked ? ', createdAt=?' : ''} WHERE id=?`)
          .run(eventSeq, actionable ? 1 : 0, ...(requested ? [urgencyRank(requested)] : []), ...(asked ? [ev.ts] : []), existing.id));
        // Unless it got louder: an escalation's urgency comes on `task.escalated`,
        // after the lifecycle tick that listed it at the kind's default (normal,
        // which pushes nothing by default), so a critical escalate_to_human rang no device (#1456).
        if (raised) (await this.redeliver(existing.id, userId, preferences, requested
          ?? URGENCY_LEVELS[Number(existing.urgency)] ?? DEFAULT_URGENCY[kind], ev.ts, ringAsk));
        continue;
      }
      if (kind === 'mentioned') {
        // A mention never displaces a stronger ask on the same task: the person is
        // already asked to look at it. A louder mention raises that ask instead.
        const stronger = (await this.db.prepare("SELECT id, urgency FROM inbox WHERE userId=? AND taskId=? AND actionable=1 AND kind<>'mentioned'")
          .get(userId, task.id)) as { id: string; urgency: number | string } | undefined;
        if (stronger) {
          if (actionable && louder(stronger)) {
            (await this.db.prepare('UPDATE inbox SET urgency=?, unread=1, readAt=NULL WHERE id=?').run(urgencyRank(requested!), stronger.id));
            (await this.redeliver(stronger.id, userId, preferences, requested!, ev.ts, ringAsk));
          }
          continue;
        }
        // An ask supersedes a reply that asked nothing.
        if (actionable) (await this.deleteInbox("userId=? AND taskId=? AND kind='mentioned' AND actionable=0", [userId, task.id]));
      } else if (actionable && kind !== 'needs-you') {
        // A newer hold replaces an older one, but the requests they decide and the
        // steps they take stand beside it until each is answered: an agent's question
        // asked while a card is open hid the card from For me (pramana#292), and
        // approving the rest must not hide a step. A request replaces a hold, unless
        // that hold is a question still open (it is answered apart from the request).
        const standing = kind === 'approval-requested' && (await this.personAsksOpen(task.id))
          ? "('needs-you', 'approval-requested', 'escalated')" : "('needs-you', 'approval-requested')";
        (await this.deleteInbox(`userId=? AND taskId=? AND (actionable=1 OR kind='mentioned') AND kind NOT IN ${standing}`, [userId, task.id]));
      }
      const item: InboxItem = { id: newId('inbox'), organizationId: project.organizationId, userId, eventSeq,
        taskId: task.id, kind, urgency: requested ?? DEFAULT_URGENCY[kind], unread: true, actionable, createdAt: ev.ts };
      const inserted = (await this.db.prepare(`INSERT OR IGNORE INTO inbox
        (id, organizationId, userId, eventSeq, taskId, kind, urgency, unread, actionable, createdAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`).run(item.id, item.organizationId, item.userId, item.eventSeq,
          item.taskId, item.kind, urgencyRank(item.urgency), item.actionable ? 1 : 0, item.createdAt));
      if (Number(inserted.changes)) (await this.queueDeliveries(item.id, userId, preferences, item.urgency, item.createdAt,
        { delayMs: alertDelayMs, ...(ringAsk ? { ask: ringAsk } : {}) }));
    }
  
    });
  }

  /**
   * The same discharge rules, applied to the whole table from the tasks' current
   * state rather than from one event. Runs on every boot: it clears the backlog
   * older builds accumulated, and nets any ask whose closing event was missed.
   */
  async pruneStaleInbox(): Promise<number> {
    let dropped = 0;
    dropped += (await this.deleteInbox('subject IS NULL AND taskId NOT IN (SELECT id FROM tasks)', []));
    dropped += (await this.deleteInbox(`actionable=1 AND taskId IN (SELECT id FROM tasks
      WHERE json_extract(lastView, '$.status') IN ('done', 'cancelled'))`, []));
    // A failed task's pending approvals are still asks (answered ones go below).
    dropped += (await this.deleteInbox(`actionable=1 AND kind<>'approval-requested' AND taskId IN (SELECT id FROM tasks
      WHERE json_extract(lastView, '$.status')='failed')`, []));
    dropped += (await this.deleteInbox(`kind='update' AND taskId IN (SELECT id FROM tasks
      WHERE COALESCE(json_extract(lastView, '$.status'), 'setup') NOT IN ('done', 'failed', 'cancelled'))`, []));
    dropped += (await this.deleteInbox(`kind='review-requested' AND taskId IN (SELECT id FROM tasks
      WHERE COALESCE(json_extract(lastView, '$.waitingFor.kind'), '') <> 'human'
        AND (COALESCE(json_extract(lastView, '$.stage'), '') <> 'escalated'
          OR COALESCE(json_extract(lastView, '$.waitingFor.kind'), '') = 'parent'))`, []));
    // An escalation stays while its task is held on a person: Needs input, an
    // escalated stage, or a model login only a person can restore.
    const unheld = (await this.db.prepare(`SELECT DISTINCT i.taskId, json_extract(t.lastView, '$.waitingFor.kind') waiting,
        json_extract(t.lastView, '$.waitingFor.detail') detail, json_extract(t.lastView, '$.waitingFor.earliestResetAt') resetAt
      FROM inbox i JOIN tasks t ON t.id=i.taskId WHERE i.kind='escalated' AND i.subject IS NULL
        AND COALESCE(json_extract(t.lastView, '$.waitingFor.kind'), '') <> 'human'
        AND (COALESCE(json_extract(t.lastView, '$.stage'), '') <> 'escalated'
          OR COALESCE(json_extract(t.lastView, '$.waitingFor.kind'), '') = 'parent')`).all()) as
      Array<{ taskId: string; waiting?: string | null; detail?: string | null; resetAt?: number | null }>;
    for (const row of unheld) if (!accountWaitNeedsPerson({ kind: row.waiting, detail: row.detail, earliestResetAt: row.resetAt })
      && !(await this.personAsksOpen(String(row.taskId))))
      dropped += (await this.deleteInbox("taskId=? AND kind='escalated' AND subject IS NULL", [String(row.taskId)]));
    (await this.moveTurnOnAsksToSteps());
    (await this.restoreRequestRows());
    if ((await this.db.prepare("SELECT 1 FROM inbox WHERE kind='approval-requested' LIMIT 1").get())) {
      dropped += (await this.deleteInbox(`subject IS NULL AND kind='approval-requested' AND taskId NOT IN (
        SELECT e.taskId FROM events e
        WHERE e.type IN (${APPROVAL_ASKS}) AND NOT ${TURN_ON_ASK}
          AND NOT EXISTS (SELECT 1 FROM events r WHERE r.taskId=e.taskId
            AND r.type IN (${APPROVAL_SILENCERS}) AND r.seq > e.seq
            AND json_extract(r.payload, '$.requestId') = json_extract(e.payload, '$.requestId')))`, []));
    }
    for (const row of (await this.db.prepare("SELECT DISTINCT taskId FROM inbox WHERE kind='needs-you' AND subject IS NULL").all()) as Array<{ taskId: string }>)
      dropped += (await this.dischargeTurnOnSteps(String(row.taskId)));
    (await this.backfillEscalations());
    return dropped;
  }

  /**
   * List again the requests still open whose rows an older build deleted: a
   * newer ask on the task (an agent's question) replaced its approval row, and the
   * request stayed open in nobody's For me (pramana#292's browser cards). Quietly,
   * as raiseHold does: listed, unread, nobody notified again. Idempotent: a person
   * with the task's approval row is left alone. Returns how many rows it listed.
   *
   * Open is the request's own record saying so (task-needs' `openRequests`, the
   * one pending rule the label, task_needs and the Status card share), never the
   * events alone: a request can close without its closing event (an organization
   * card's spend, #1566; an app connection on a failed task). The events only find
   * candidates and whom each asked. Done, cancelled and failed tasks are left out.
   */
  async restoreRequestRows(): Promise<number> {
    const asks = (await this.db.prepare(`SELECT e.seq, e.taskId, e.type, e.payload, e.ts FROM events e JOIN tasks t ON t.id=e.taskId
      WHERE e.type IN (${APPROVAL_ASKS}) AND NOT ${TURN_ON_ASK}
        AND COALESCE(json_extract(t.lastView, '$.status'), '') NOT IN ('done', 'cancelled', 'failed')
        AND NOT EXISTS (SELECT 1 FROM events r WHERE r.taskId=e.taskId
          AND r.type IN (${APPROVAL_SILENCERS}) AND r.seq > e.seq
          AND json_extract(r.payload, '$.requestId') = json_extract(e.payload, '$.requestId'))
      ORDER BY e.seq`).all()) as Array<{ seq: number | string; taskId: string; type: string; payload: string; ts: number | string }>;
    if (!asks.length) return 0;
    // Imported here: the request services read the store (a cycle at module load).
    const { openRequests } = await import('../platform/task-needs.js');
    const open = new Map<string, Set<string>>();
    let restored = 0;
    for (const ask of asks) {
      const task = (await this.getTaskShallow(String(ask.taskId)));
      const project = task && (await this.getProject(task.projectId));
      if (!task || !project?.organizationId) continue;
      let payload: Record<string, unknown>;
      try { payload = JSON.parse(String(ask.payload)) as Record<string, unknown>; } catch { continue; }
      const missing: string[] = [];
      for (const userId of new Set((await this.approvalRecipients(task, project.organizationId, { type: String(ask.type), payload }))))
        if (!(await this.db.prepare("SELECT 1 FROM inbox WHERE userId=? AND taskId=? AND kind='approval-requested'").get(userId, task.id))) missing.push(userId);
      if (!missing.length) continue;
      // A read that fails lists nothing again for that task, never on a guess; the next boot looks again.
      if (!open.has(task.id)) open.set(task.id, new Set((await openRequests(this, project.organizationId, task.id, { lean: true, strict: true })
        .catch(() => [])).map((request) => request.id)));
      if (!open.get(task.id)!.has(String(payload.requestId ?? ''))) continue;
      for (const userId of missing) {
        restored += Number((await this.db.prepare(`INSERT OR IGNORE INTO inbox
          (id, organizationId, userId, eventSeq, taskId, kind, urgency, unread, actionable, createdAt)
          VALUES (?, ?, ?, ?, ?, 'approval-requested', ?, 1, 1, ?)`).run(newId('inbox'), project.organizationId, userId,
            Number(ask.seq), task.id, urgencyRank(normalizeUrgency(payload.urgency, DEFAULT_URGENCY['approval-requested'])), Number(ask.ts))).changes);
      }
    }
    return restored;
  }

  /**
   * A turn-on ask an older build filed as an approval (pramana#292) becomes its
   * owner's step: the approval row itself when nothing else on the task awaits
   * approval, else a step beside it. It keeps the row's age and read state, and
   * nobody is notified again. Idempotent: an owner with a step is left alone.
   */
  private async moveTurnOnAsksToSteps(): Promise<void> {
    const tasks = (await this.db.prepare(`SELECT DISTINCT i.taskId FROM inbox i WHERE i.kind='approval-requested' AND i.subject IS NULL
      AND EXISTS (SELECT 1 FROM events e WHERE e.taskId=i.taskId AND ${TURN_ON_ASK})`).all()) as Array<{ taskId: string }>;
    for (const { taskId } of tasks) {
      const approvals = (await this.hasPendingApprovals(String(taskId)));
      for (const owner of (await this.openTurnOnOwners(String(taskId)))) {
        if ((await this.db.prepare("SELECT 1 FROM inbox WHERE userId=? AND taskId=? AND kind='needs-you'").get(owner.userId, taskId))) continue;
        const row = (await this.db.prepare(`SELECT id, organizationId, urgency, unread, createdAt, readAt FROM inbox
          WHERE userId=? AND taskId=? AND kind='approval-requested' AND subject IS NULL`).get(owner.userId, taskId)) as
          { id: string; organizationId: string; urgency: number | string; unread: number | string; createdAt: number | string; readAt?: number | string | null } | undefined;
        if (!row) continue;
        if (!approvals) (await this.db.prepare("UPDATE inbox SET kind='needs-you', eventSeq=? WHERE id=?").run(owner.seq, row.id));
        else (await this.db.prepare(`INSERT OR IGNORE INTO inbox
          (id, organizationId, userId, eventSeq, taskId, kind, urgency, unread, actionable, createdAt, readAt)
          VALUES (?, ?, ?, ?, ?, 'needs-you', ?, ?, 1, ?, ?)`).run(newId('inbox'), row.organizationId, owner.userId, owner.seq, taskId,
            Number(row.urgency), Number(row.unread), Number(row.createdAt), row.readAt == null ? null : Number(row.readAt)));
      }
    }
  }

  /** The opening counterpart of the discharge above: a task parked on a person
   * (escalated, or waiting on a human) by a build that raised no ask for it is
   * listed now. Quietly — the inbox shows it, but nobody is emailed about an ask
   * that may be weeks old. */
  private async backfillEscalations(): Promise<void> {
    const rows = (await this.db.prepare(`SELECT id FROM tasks WHERE (json_extract(lastView, '$.stage')='escalated'
        OR json_extract(lastView, '$.waitingFor.kind') IN ('human', 'account'))
      AND COALESCE(json_extract(lastView, '$.status'), '') NOT IN ('done', 'failed', 'cancelled')
      AND COALESCE(json_extract(lastView, '$.waitingFor.kind'), '') <> 'parent'
      AND id NOT IN (SELECT taskId FROM inbox WHERE actionable=1 AND kind NOT IN ('mentioned', 'needs-you'))`).all()) as Array<{ id: string }>;
    for (const row of rows) {
      const latest = (await this.db.prepare('SELECT MAX(seq) seq FROM events WHERE taskId=?').get(String(row.id))) as { seq?: number | string | null } | undefined;
      (await this.raiseHold(String(row.id), Number(latest?.seq ?? 0)));
    }
  }

  /**
   * List a task that is parked on a person and asks nobody, as its lifecycle
   * tick would: to its escalation audience, as a review request in Review and
   * an escalation otherwise. Quietly (no email or push): it restates a hold the
   * person may already know of. A live approval is already the ask, and a
   * person who already has a hold's row on the task keeps that one; a mention
   * is replaced, as a lifecycle tick replaces it (once read it lists nothing).
   */
  private async raiseHold(taskId: string, eventSeq: number, at?: number): Promise<void> {
    const state = (await this.db.prepare(`SELECT json_extract(lastView, '$.stage') stage,
      json_extract(lastView, '$.status') status, json_extract(lastView, '$.waitingFor.kind') waiting,
      json_extract(lastView, '$.waitingFor.detail') detail, json_extract(lastView, '$.waitingFor.earliestResetAt') resetAt,
      json_extract(lastView, '$.updatedAt') updatedAt FROM tasks WHERE id=?`).get(taskId)) as
      { stage?: string | null; status?: string | null; waiting?: string | null; detail?: string | null;
        resetAt?: number | string | null; updatedAt?: number | string | null } | undefined;
    if (!state || ['done', 'failed', 'cancelled'].includes(String(state.status ?? ''))) return;
    const loginWait = state.stage !== 'escalated'
      && accountWaitNeedsPerson({ kind: state.waiting, detail: state.detail, earliestResetAt: state.resetAt });
    if (!loginWait && (state.waiting === 'parent' || (state.waiting !== 'human' && state.stage !== 'escalated'))) return;
    if (!loginWait && (await this.approvalStandsForHold(taskId))) return;
    const task = (await this.getTaskShallow(taskId));
    const project = task && (await this.getProject(task.projectId));
    if (!task || !project?.organizationId) return;
    // A run stopped with its series asks nothing of its own (materializeInbox).
    if (stoppedWithItsSeries(task)) return;
    const kind: InboxItem['kind'] = !loginWait && state.stage === 'review' ? 'review-requested' : 'escalated';
    const createdAt = at ?? (Number(state.updatedAt) || Date.now());
    const audience = loginWait ? (await this.humanAudience(taskId, [...LOGIN_WAIT_AUDIENCE])) : (await this.escalationAudience(task));
    for (const userId of new Set(audience)) {
      if ((await this.db.prepare("SELECT 1 FROM inbox WHERE userId=? AND taskId=? AND actionable=1 AND kind NOT IN ('mentioned', 'needs-you')").get(userId, taskId))) continue;
      (await this.deleteInbox("userId=? AND taskId=? AND kind='mentioned'", [userId, taskId]));
      (await this.db.prepare(`INSERT OR IGNORE INTO inbox
        (id, organizationId, userId, eventSeq, taskId, kind, urgency, unread, actionable, createdAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?)`).run(newId('inbox'), project.organizationId, userId,
          eventSeq, taskId, kind, urgencyRank(DEFAULT_URGENCY[kind]), createdAt));
    }
  }

  async claimDelivery(now = Date.now()): Promise<{ id: string; inbox: InboxItem; channel: DeliveryChannel; attempts: number; queuedAt: number } | undefined> {
    return this.db.transaction(async () => {

    (await this.db.exec('BEGIN IMMEDIATE'));
    try {
      // A crashed dispatcher releases its claim after one minute.
      (await this.db.prepare("UPDATE delivery_outbox SET state='pending', claimedAt=NULL WHERE state='sending' AND claimedAt<?")
        .run(now - 60_000));
      const row = (await this.db.prepare(`SELECT d.*, i.organizationId, i.userId, i.eventSeq, i.taskId, i.kind, i.urgency,
        i.unread, i.actionable, i.subject, i.createdAt inboxCreatedAt, i.readAt FROM delivery_outbox d
        JOIN inbox i ON i.id=d.inboxId WHERE d.state='pending' AND d.nextAt<=? ORDER BY d.createdAt LIMIT 1${
          this.db.dialect === 'postgres' ? ' FOR UPDATE OF d SKIP LOCKED' : ''}`).get(now)) as any;
      if (!row) { (await this.db.exec('COMMIT')); return undefined; }
      // Each delivery is claimed by one dispatcher.
      if (!Number((await this.db.prepare("UPDATE delivery_outbox SET state='sending', claimedAt=? WHERE id=? AND state='pending'").run(now, row.id)).changes)) {
        (await this.db.exec('COMMIT'));
        return undefined;
      }
      (await this.db.exec('COMMIT'));
      return { id: row.id, channel: row.channel, attempts: Number(row.attempts), queuedAt: Number(row.createdAt), inbox: rowToInbox({
        id: row.inboxId, organizationId: row.organizationId, userId: row.userId, eventSeq: row.eventSeq,
        taskId: row.taskId, kind: row.kind, urgency: row.urgency, unread: row.unread, actionable: row.actionable,
        subject: row.subject,
        createdAt: row.inboxCreatedAt, readAt: row.readAt,
      }) };
    } catch (error) {
      (await this.db.exec('ROLLBACK'));
      throw error;
    }
  
    });
  }

  async completeDelivery(id: string): Promise<void> {
    return this.db.transaction(async () => {

    (await this.db.prepare("UPDATE delivery_outbox SET state='delivered', deliveredAt=?, claimedAt=NULL, lastError=NULL WHERE id=?")
      .run(Date.now(), id));
  
    });
  }

  /** Not yet (a ring held for its grace minute, a person at a page, quiet hours): due again at `until`, no attempt counted. */
  async deferDelivery(id: string, until: number): Promise<void> {
    // Not an error: deliveryFailures lists the rows that have one.
    (await this.db.prepare("UPDATE delivery_outbox SET state='pending', nextAt=?, claimedAt=NULL, lastError=NULL WHERE id=? AND state='sending'")
      .run(until, id));
  }

  async failDelivery(id: string, message: string, attempts: number): Promise<void> {
    return this.db.transaction(async () => {

    const nextAttempts = attempts + 1;
    const delay = Math.min(24 * 60 * 60_000, 5_000 * 2 ** Math.min(nextAttempts, 10));
    (await this.db.prepare("UPDATE delivery_outbox SET state='pending', attempts=?, nextAt=?, claimedAt=NULL, lastError=? WHERE id=?")
      .run(nextAttempts, Date.now() + delay, message.slice(0, 500), id));
  
    });
  }

  async deliveryFailures(limit = 100): Promise<any[]> {
    return (await this.db.prepare(`SELECT d.*, i.organizationId, i.userId, i.taskId FROM delivery_outbox d
      JOIN inbox i ON i.id=d.inboxId WHERE d.lastError IS NOT NULL ORDER BY d.nextAt DESC LIMIT ?`)
      .all(Math.max(1, Math.min(limit, 1000)))) as any[];
  }

  async operationalSnapshot(): Promise<Record<string, unknown>> {
    const grouped = async (table: string, column: string) => Object.fromEntries(
      ((await this.db.prepare(`SELECT ${column} value, COUNT(*) count FROM ${table} GROUP BY ${column}`).all()) as any[])
        .map((row) => [String(row.value), Number(row.count)]),
    );
    // Count statuses inside the database. Selecting `lastView` and JSON.parsing it in
    // Node allocated every task's FULL transcript just to read one string — the
    // exact pattern `listTaskSummaries` documents as having pushed a few hundred
    // tasks past 1 GiB RSS — and this runs on every Prometheus scrape (15 s by
    // default), i.e. continuously.
    const tasks: Record<string, number> = Object.fromEntries(
      ((await this.db.prepare(`SELECT COALESCE(json_extract(lastView, '$.status'), 'setup') s, COUNT(*) c
        FROM tasks GROUP BY s`).all()) as any[]).map((row) => [String(row.s), Number(row.c)]),
    );
    const artifact = (await this.db.prepare('SELECT COUNT(*) count, COALESCE(SUM(bytes),0) bytes FROM promoted_artifacts').get()) as any;
    const database = (await this.db.prepare('SELECT page_count * page_size bytes FROM pragma_page_count(), pragma_page_size()').get()) as any;
    const latestEvent = (await this.db.prepare('SELECT COALESCE(MAX(seq),0) seq FROM events').get()) as any;
    return {
      organizations: Number(((await this.db.prepare('SELECT COUNT(*) count FROM organizations').get()) as any).count),
      projects: Number(((await this.db.prepare('SELECT COUNT(*) count FROM projects').get()) as any).count),
      tasks, worlds: (await grouped('world_instances', 'state')), runnerLeases: (await grouped('world_leases', 'state')),
      executions: (await grouped('executions', 'state')), deliveries: (await grouped('delivery_outbox', 'state')),
      artifacts: { count: Number(artifact.count), bytes: Number(artifact.bytes) },
      checkpoints: Number(((await this.db.prepare('SELECT COUNT(*) count FROM world_checkpoints').get()) as any).count),
      eventCursor: Number(latestEvent.seq), databaseBytes: Number(database.bytes),
      deliveryFailures: (await this.deliveryFailures(20)).map((row) => ({ id: row.id, organizationId: row.organizationId,
        taskId: row.taskId, channel: row.channel, attempts: Number(row.attempts), nextAt: Number(row.nextAt), error: row.lastError })),
    };
  }

  // ─── Tags (task organization — labels + topics, hierarchical) ────────────────

  async listTags(projectId: string): Promise<Tag[]> {
    return (
      (await this.db.prepare('SELECT * FROM tags WHERE projectId = ? ORDER BY name').all(projectId)) as any[]
    ).map(rowToTag);
  }

  async listTagsAsync(projectId: string): Promise<Tag[]> {
    return (await this.readRows<any>('SELECT * FROM tags WHERE projectId = ? ORDER BY name', [projectId])).map(rowToTag);
  }

  async getTag(id: string): Promise<Tag | undefined> {
    const r = (await this.db.prepare('SELECT * FROM tags WHERE id = ?').get(id)) as any;
    return r ? rowToTag(r) : undefined;
  }

  async createTag(input: { projectId: string; name: string; parentId?: string; color?: string; kind?: 'type' | 'topic' | 'flag'; description?: string }): Promise<Tag> {
    return this.db.transaction(async () => {
    // A project's tag tree (names, parents, cycles) changes one write at a time.
    (await this.db.lock(`project:${input.projectId}`));

    const raw = input.name.trim();
    if (!raw) throw new Error('tag name required');
    assertTagColor(input.color);
    assertTagKind(input.kind);
    // A slash-separated name is a hierarchy path (`frontend/web`): find-or-create each
    // level under the previous, so the UI never needs a parent picker — the user just
    // types the path. `color`/`description` apply to the leaf; `kind` applies to the
    // whole path, because a hierarchy is within-kind — kind-scoped sectioning
    // (`group:tag-type`) drops a child whose parent carries a different kind.
    const segments = raw.split('/').map((s) => s.trim()).filter(Boolean);
    if (segments.length > 1) {
      let parentId = input.parentId;
      let leaf: Tag | undefined;
      for (let i = 0; i < segments.length; i++) {
        const isLeaf = i === segments.length - 1;
        leaf = (await this.createOneTag({
          projectId: input.projectId,
          name: segments[i]!,
          parentId,
          kind: input.kind,
          ...(isLeaf ? { color: input.color, description: input.description } : {}),
        }));
        parentId = leaf.id;
      }
      return leaf!;
    }
    return (await this.createOneTag({ ...input, name: raw }));
  
    });
  }

  /** Create-or-reuse a single tag under an explicit parent (no path parsing). */
  private async createOneTag(input: { projectId: string; name: string; parentId?: string; color?: string; kind?: 'type' | 'topic' | 'flag'; description?: string }): Promise<Tag> {
    return this.db.transaction(async () => {
    (await this.db.lock(`project:${input.projectId}`));

    const name = input.name.trim();
    if (!name) throw new Error('tag name required');
    if (input.parentId) {
      const parent = (await this.getTag(input.parentId));
      if (!parent || parent.projectId !== input.projectId) throw new Error('tag parent must belong to the same project');
    }
    // Reuse an existing sibling with the same (case-insensitive) name rather than
    // minting a duplicate — tag catalogues should stay small and canonical.
    const existing = (await this.db
      .prepare("SELECT * FROM tags WHERE projectId = ? AND lower(name) = lower(?) AND IFNULL(parentId, '') = IFNULL(?, '')")
      .get(input.projectId, name, input.parentId ?? null)) as any;
    if (existing) {
      const patch = {
        ...(input.color !== undefined ? { color: input.color } : {}),
        ...(input.kind !== undefined ? { kind: input.kind } : {}),
        ...(input.description?.trim() ? { description: input.description } : {}),
      };
      return Object.keys(patch).length ? (await this.updateTag(existing.id, patch))! : rowToTag(existing);
    }
    const t: Tag = {
      id: newId('tag'),
      projectId: input.projectId,
      name,
      parentId: input.parentId,
      color: input.color,
      // Every tag carries a kind. `topic` is the default because it is the neutral
      // "what area" axis, and because the callers that omit one are the implicit
      // ones (an agent naming a new tag through `tag_task`, a path ancestor). A
      // kind-less tag is not representable in the UI and falls out of kind-scoped
      // sections. Reuse of an existing tag above deliberately never overwrites.
      kind: input.kind ?? 'topic',
      description: input.description?.trim() || undefined,
      createdAt: Date.now(),
    };
    (await this.db
      .prepare('INSERT INTO tags (id, projectId, name, parentId, color, kind, description, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(t.id, t.projectId, t.name, t.parentId ?? null, t.color ?? null, t.kind ?? null, t.description ?? null, t.createdAt));
    return t;
  
    });
  }

  async updateTag(id: string, patch: { name?: string; parentId?: string | null; color?: string | null; kind?: 'type' | 'topic' | 'flag' | null; description?: string | null }): Promise<Tag | undefined> {
    return this.db.transaction(async () => {

    assertTagColor(patch.color);
    assertTagKind(patch.kind);
    const owner = (await this.getTag(id))?.projectId;
    if (owner) (await this.db.lock(`project:${owner}`));
    const cur = (await this.getTag(id));
    if (!cur) return undefined;
    const nextParentId = patch.parentId === null ? undefined : patch.parentId ?? cur.parentId;
    if (nextParentId) {
      const parent = (await this.getTag(nextParentId));
      if (!parent || parent.projectId !== cur.projectId) throw new Error('tag parent must belong to the same project');
    }
    // Guard against a cycle: a tag can't be reparented under itself or a descendant.
    if (nextParentId) {
      const all = (await this.listTags(cur.projectId));
      const byId = new Map(all.map((t) => [t.id, t]));
      let p: string | undefined = nextParentId;
      const seen = new Set<string>();
      while (p) {
        if (p === id || seen.has(p)) throw new Error('tag cannot be its own ancestor');
        seen.add(p);
        p = byId.get(p)?.parentId;
      }
    }
    const nextName = patch.name?.trim() || cur.name;
    const duplicate = (await this.db
      .prepare("SELECT id FROM tags WHERE projectId = ? AND id <> ? AND lower(name) = lower(?) AND IFNULL(parentId, '') = IFNULL(?, '')")
      .get(cur.projectId, id, nextName, nextParentId ?? null)) as { id: string } | undefined;
    if (duplicate) throw new Error('a sibling tag with that name already exists');
    const next: Tag = {
      ...cur,
      name: nextName,
      parentId: nextParentId,
      color: patch.color === null ? undefined : patch.color ?? cur.color,
      kind: patch.kind === null ? undefined : patch.kind ?? cur.kind,
      description: patch.description === null ? undefined : patch.description !== undefined ? patch.description.trim() || undefined : cur.description,
    };
    (await this.db
      .prepare('UPDATE tags SET name = ?, parentId = ?, color = ?, kind = ?, description = ? WHERE id = ?')
      .run(next.name, next.parentId ?? null, next.color ?? null, next.kind ?? null, next.description ?? null, id));
    return next;
  
    });
  }

  /** Delete a tag: promote its children to its own parent, and drop its task assignments. */
  async deleteTag(id: string) {
    return this.db.transaction(async () => {

    const owner = (await this.getTag(id))?.projectId;
    if (owner) (await this.db.lock(`project:${owner}`));
    const cur = (await this.getTag(id));
    if (!cur) return;
    (await this.db.prepare('UPDATE tags SET parentId = ? WHERE parentId = ?').run(cur.parentId ?? null, id));
    (await this.db.prepare('DELETE FROM task_tags WHERE tagId = ?').run(id));
    (await this.db.prepare('DELETE FROM tags WHERE id = ?').run(id));
  
    });
  }

  async tagsFor(taskId: string): Promise<string[]> {
    return ((await this.db.prepare('SELECT tagId FROM task_tags WHERE taskId = ?').all(taskId)) as any[]).map((r) => r.tagId);
  }

  /** Replace the full tag set on a task (ignores unknown/foreign tag ids). */
  async setTaskTags(taskId: string, tagIds: string[]) {
    return this.db.transaction(async () => {

    const t = (await this.getTaskShallow(taskId));
    if (!t) return;
    (await this.db.lock(`project:${t.projectId}`));
    const valid = new Set((await this.listTags(t.projectId)).map((x) => x.id));
    (await this.db.prepare('DELETE FROM task_tags WHERE taskId = ?').run(taskId));
    const ins = this.db.prepare('INSERT OR IGNORE INTO task_tags (taskId, tagId) VALUES (?, ?)');
    for (const id of new Set(tagIds)) if (valid.has(id)) (await ins.run(taskId, id));
  
    });
  }

  async addTaskTag(taskId: string, tagId: string) {
    return this.db.transaction(async () => {
    const projectId = await this.taskProjectIdAsync(taskId);
    if (projectId) (await this.db.lock(`project:${projectId}`));

    const cur = new Set((await this.tagsFor(taskId)));
    cur.add(tagId);
    (await this.setTaskTags(taskId, [...cur]));
  
    });
  }

  async removeTaskTag(taskId: string, tagId: string) {
    return this.db.transaction(async () => {

    (await this.db.prepare('DELETE FROM task_tags WHERE taskId = ? AND tagId = ?').run(taskId, tagId));
  
    });
  }

  // ─── To-do lists (wiki features/task-status) ───────────────────────────────────

  /** A task's to-do rows, oldest first; deleted ones only when asked for. */
  async todoRows(taskId: string, opts: { deleted?: boolean } = {}): Promise<TodoRow[]> {
    const rows = (await this.db.prepare(`SELECT * FROM task_todos WHERE taskId=?${opts.deleted ? '' : ' AND deletedAt IS NULL'}
      ORDER BY createdAt, id`).all(taskId)) as TodoDbRow[];
    return rows.map(rowToTodo);
  }

  async todoRow(taskId: string, id: string): Promise<TodoRow | undefined> {
    const row = (await this.db.prepare('SELECT * FROM task_todos WHERE taskId=? AND id=?').get(taskId, id)) as TodoDbRow | undefined;
    return row ? rowToTodo(row) : undefined;
  }

  /**
   * Write one row as `change` makes it, under the task's lock so a person's
   * tick and an agent's update of the same list never interleave. `change`
   * gets the current row (a deleted one too: re-adding an id revives it) and
   * returns the row to keep, or undefined to remove it outright.
   */
  async changeTodo(taskId: string, id: string, change: (current: TodoRow | undefined, live: TodoRow[]) => TodoRow | undefined | null): Promise<TodoRow | undefined> {
    return this.db.transaction(async () => {
      (await this.db.lock(`task-todos:${taskId}`));
      const current = (await this.todoRow(taskId, id));
      const next = change(current, (await this.todoRows(taskId)));
      if (next === null) return current;
      if (!next) {
        (await this.db.prepare('DELETE FROM task_todos WHERE taskId=? AND id=?').run(taskId, id));
        return undefined;
      }
      (await this.writeTodoRow(taskId, next));
      return next;
    });
  }

  /** Write one row of a card whole (under its lock, in the caller's transaction). */
  private async writeTodoRow(taskId: string, next: TodoRow): Promise<void> {
    (await this.db.prepare(`INSERT INTO task_todos (taskId, id, text, body, position, owner, done, doneBy, doneAt, createdBy, createdAt, updatedAt, deletedAt, notice, noticeBy,
        section, status, grp, note, waitsOn, changedAt, sourceAt, seenAllAt, task, attachments)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (taskId, id) DO UPDATE SET text=excluded.text, body=excluded.body, position=excluded.position, owner=excluded.owner,
        done=excluded.done, doneBy=excluded.doneBy,
        doneAt=excluded.doneAt, createdBy=excluded.createdBy, createdAt=excluded.createdAt, updatedAt=excluded.updatedAt,
        deletedAt=excluded.deletedAt, notice=excluded.notice, noticeBy=excluded.noticeBy,
        section=excluded.section, status=excluded.status, grp=excluded.grp, note=excluded.note, waitsOn=excluded.waitsOn,
        changedAt=excluded.changedAt, sourceAt=excluded.sourceAt, seenAllAt=excluded.seenAllAt, task=excluded.task, attachments=excluded.attachments`)
      .run(taskId, next.id, next.title, next.body ?? null, next.position ?? null, next.section === 'you' ? 'you' : 'agent', next.done ? 1 : 0, next.doneBy ?? null, next.doneAt ?? null, next.createdBy,
        next.createdAt, next.updatedAt, next.deletedAt ?? null, next.notice ?? null, next.noticeBy ?? null,
        next.section, next.status ?? null, next.group ?? null, next.note ?? null, next.waitsOn ?? null, next.changedAt, next.sourceAt ?? null, next.seenAllAt ?? null, next.task ?? null,
        next.attachments?.length ? JSON.stringify(next.attachments) : null));
  }

  /**
   * What a task's end closes on Status cards (wiki features/task-status § Work
   * that ends by itself; the rule is `settledByTaskEnd`): every open work item
   * it does, on any card, and — `ownCard` — its own card's open work no other
   * task does. In the caller's transaction (saveView's, on the transition to
   * done or cancelled), so a crash never leaves a card half told. Each change
   * is audited, the agent of each card hears it on its next turn (a notice),
   * and another task's card records `status.updated` so a page showing it
   * re-reads it. Returns the cards changed.
   */
  async settleStatusOnTaskEnd(taskId: string, status: 'done' | 'cancelled', opts: { ownCard: boolean; at?: number }): Promise<string[]> {
    return this.db.transaction(async () => {
      const at = opts.at ?? Date.now();
      const tracking = (await this.db.prepare(`SELECT DISTINCT taskId FROM task_todos WHERE task=? AND deletedAt IS NULL AND section='work'
        AND (status IS NULL OR status NOT IN ('done', 'dropped'))`).all(taskId)) as Array<{ taskId: string }>;
      const cards = [...new Set([...(opts.ownCard ? [taskId] : []), ...tracking.map((row) => String(row.taskId))])].sort();
      if (!cards.length) return [];
      (await this.db.lock(...cards.map((card) => `task-todos:${card}`)));
      const changed: string[] = [];
      for (const card of cards) {
        const settled = (await this.todoRows(card)).map((row) => settledByTaskEnd(row, { taskId, status, ownCard: card === taskId }, at))
          .filter((row): row is TodoRow => !!row);
        if (!settled.length) continue;
        changed.push(card);
        const projectId = (await this.taskProjectIdAsync(card)) ?? '';
        for (const row of settled) {
          (await this.writeTodoRow(card, row));
          (await this.db.prepare('INSERT INTO audit_log (ts, principalId, action, scopeKey, detail) VALUES (?, ?, ?, ?, ?)')
            .run(at, row.doneBy!, row.done ? 'todo.ticked' : 'todo.updated', `project:${projectId}`, JSON.stringify({ taskId: card, itemId: row.id, title: row.title,
              section: row.section, owner: row.owner, status: row.status, ...(row.note ? { note: row.note } : {}), ...(row.task ? { task: row.task } : {}),
              done: row.done, by: row.doneBy, ended: { taskId, status } })));
        }
        if (card !== taskId) (await this.appendEvent({ type: 'status.updated', taskId: card, ts: at,
          payload: { by: taskId, ended: status, items: settled.map((row) => ({ id: row.id, status: row.status })) } }));
      }
      return changed;
    });
  }

  /**
   * Put items in the order given (people drag them): each listed id takes
   * its place, under the list's lock. Ids not on the list are refused by the
   * caller; the rest keep their order after the listed ones.
   */
  async orderTodos(taskId: string, order: (live: TodoRow[]) => string[]): Promise<TodoRow[]> {
    return this.db.transaction(async () => {
      (await this.db.lock(`task-todos:${taskId}`));
      const ids = order((await this.todoRows(taskId)));
      for (const [index, id] of ids.entries())
        (await this.db.prepare('UPDATE task_todos SET position=? WHERE taskId=? AND id=?').run(index + 1, taskId, id));
      return this.todoRows(taskId);
    });
  }

  /** What people changed that the agent has not been told, cleared as it is
   *  read: rows with a notice. Deleted rows, told or quiet, are then gone for good. */
  async takeTodoNotices(taskId: string): Promise<TodoRow[]> {
    return this.db.transaction(async () => {
      (await this.db.lock(`task-todos:${taskId}`));
      const rows = (await this.todoRows(taskId, { deleted: true })).filter((row) => row.notice);
      if (rows.length) (await this.db.prepare('UPDATE task_todos SET notice=NULL, noticeBy=NULL WHERE taskId=? AND notice IS NOT NULL').run(taskId));
      (await this.db.prepare('DELETE FROM task_todos WHERE taskId=? AND deletedAt IS NOT NULL').run(taskId));
      return rows;
    });
  }

  /** One reader's seen marks on a task's Status card (wiki features/task-status § Seen). */
  async statusSeenMarks(taskId: string, userId: string): Promise<Map<string, SeenMark>> {
    const rows = (await this.db.prepare('SELECT itemId, at, putAway, follow FROM task_status_seen WHERE taskId=? AND userId=?').all(taskId, userId)) as Array<{ itemId: string; at: number; putAway: number; follow: number }>;
    return new Map(rows.map((row) => [String(row.itemId), { at: Number(row.at), ...(Number(row.putAway) ? { putAway: true } : {}), ...(Number(row.follow) ? { follow: true } : {}) }]));
  }

  /**
   * Mark items seen (or put away) by one reader, or — `at` undefined — unseen
   * again. Marking ends following (a reply's); a plain seen mark never takes
   * back a put away: only unseen again (no mark) does.
   */
  async setStatusSeen(taskId: string, userId: string, itemIds: readonly string[], mark: SeenMark | undefined): Promise<void> {
    await this.db.transaction(async () => {
      for (const itemId of itemIds) {
        if (!mark) { (await this.db.prepare('DELETE FROM task_status_seen WHERE taskId=? AND userId=? AND itemId=?').run(taskId, userId, itemId)); continue; }
        (await this.db.prepare(`INSERT INTO task_status_seen (taskId, userId, itemId, at, putAway, follow) VALUES (?, ?, ?, ?, ?, 0)
          ON CONFLICT (taskId, userId, itemId) DO UPDATE SET at=excluded.at, follow=0,
            putAway=CASE WHEN task_status_seen.putAway = 1 THEN 1 ELSE excluded.putAway END`).run(taskId, userId, itemId, mark.at, mark.putAway ? 1 : 0));
      }
    });
  }

  /**
   * A reader replied to an item at `at`: they have read it as it is then, and
   * follow it — its changes after that are news to them until they mark it
   * again. A put away stays (until it changes, when following brings it back).
   */
  async followStatusItem(taskId: string, userId: string, itemId: string, at: number): Promise<void> {
    (await this.db.prepare(`INSERT INTO task_status_seen (taskId, userId, itemId, at, putAway, follow) VALUES (?, ?, ?, ?, 0, 1)
      ON CONFLICT (taskId, userId, itemId) DO UPDATE SET at=excluded.at, follow=1`).run(taskId, userId, itemId, at));
  }

  /**
   * How many items of each task's Status card are new to `userId` (Answers,
   * Info and finished work they never marked, or follow and that changed
   * since: the rule of seenState in src/domain/todos.ts), for
   * the tasks of these projects that have any. One read for a whole list.
   */
  /** A task's needs (task_needs; src/platform/task-needs.ts): set, or cleared with none. Returns whether it changed. */
  async setTaskNeeds(taskId: string, scope: { projectId: string; organizationId: string }, needs: TaskNeeds | undefined): Promise<boolean> {
    const before = (await this.taskNeedsFor([taskId])).get(taskId);
    const same = !!before === !!needs && (!needs || (before!.kinds.join(',') === needs.kinds.join(',') && before!.open === needs.open
      && before!.urgency === needs.urgency));
    if (same) return false;
    if (!needs) (await this.db.prepare('DELETE FROM task_needs WHERE taskId=?').run(taskId));
    else (await this.db.prepare(`INSERT INTO task_needs (taskId, projectId, organizationId, kinds, open, urgency, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(taskId) DO UPDATE SET projectId=excluded.projectId, organizationId=excluded.organizationId,
      kinds=excluded.kinds, open=excluded.open, urgency=excluded.urgency, updatedAt=excluded.updatedAt`)
      .run(taskId, scope.projectId, scope.organizationId, JSON.stringify(needs.kinds), needs.open, needs.urgency, Date.now()));
    return true;
  }

  private static taskNeedsRow(row: { kinds: unknown; open: unknown; urgency: unknown }): TaskNeeds {
    let kinds: string[] = [];
    try { const parsed = JSON.parse(String(row.kinds)); if (Array.isArray(parsed)) kinds = parsed.map(String); } catch { /* unreadable: none */ }
    return { kinds, open: Number(row.open), urgency: Number(row.urgency) };
  }

  /** The needs of these tasks (one indexed read per 500). */
  async taskNeedsFor(taskIds: readonly string[]): Promise<Map<string, TaskNeeds>> {
    const out = new Map<string, TaskNeeds>();
    const ids = [...new Set(taskIds)];
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const rows = (await this.db.prepare(`SELECT taskId, kinds, open, urgency FROM task_needs WHERE taskId IN (${chunk.map(() => '?').join(', ')})`)
        .all(...chunk)) as Array<{ taskId: string; kinds: unknown; open: unknown; urgency: unknown }>;
      for (const row of rows) out.set(String(row.taskId), Store.taskNeedsRow(row));
    }
    return out;
  }

  /** Every task of an organization (or of these projects) that needs someone: the table holds only those, so this is small. */
  async taskNeedsIn(scope: { organizationId: string } | { projectIds: readonly string[] }): Promise<Map<string, TaskNeeds>> {
    const out = new Map<string, TaskNeeds>();
    const rows = 'organizationId' in scope
      ? (await this.db.prepare('SELECT taskId, kinds, open, urgency FROM task_needs WHERE organizationId=?').all(scope.organizationId))
      : scope.projectIds.length ? (await this.db.prepare(`SELECT taskId, kinds, open, urgency FROM task_needs WHERE projectId IN (${scope.projectIds.map(() => '?').join(', ')})`)
        .all(...scope.projectIds)) : [];
    for (const row of rows as Array<{ taskId: string; kinds: unknown; open: unknown; urgency: unknown }>) out.set(String(row.taskId), Store.taskNeedsRow(row));
    return out;
  }

  /** How loudly each of a task's requests was asked (its latest ask event's `urgency`, else the kind's default). */
  async requestUrgencies(taskId: string): Promise<Map<string, number>> {
    const rows = (await this.db.prepare(`SELECT payload FROM events WHERE taskId=? AND type IN (${APPROVAL_ASKS}) ORDER BY seq`).all(taskId)) as Array<{ payload: string }>;
    const out = new Map<string, number>();
    for (const row of rows) {
      let payload: Record<string, unknown>;
      try { payload = JSON.parse(String(row.payload)) as Record<string, unknown>; } catch { continue; }
      if (typeof payload.requestId !== 'string') continue;
      out.set(payload.requestId, urgencyRank(normalizeUrgency(payload.urgency, DEFAULT_URGENCY['approval-requested'])));
    }
    return out;
  }

  /** The tasks to read again at boot: each with needs, an approval row, an open Needs-you step, or an approval ask in its events since `since`. */
  async taskNeedsCandidates(since: number): Promise<string[]> {
    const rows = (await this.db.prepare(`SELECT taskId FROM task_needs
      UNION SELECT taskId FROM inbox WHERE kind='approval-requested' AND subject IS NULL
      UNION SELECT taskId FROM task_todos WHERE section = 'you' AND done = 0 AND deletedAt IS NULL AND (status IS NULL OR status <> 'dropped')
      UNION SELECT DISTINCT taskId FROM events WHERE ts >= ? AND type IN (${APPROVAL_ASKS}, 'spend.requested')`).all(since)) as Array<{ taskId: string }>;
    return rows.map((row) => String(row.taskId));
  }

  /**
   * A task's approval rows as they stand now (one per person, pointing at the
   * newest ask it was raised for), with that ask's request: read before the
   * task's requests are, so only these may be dropped by that read.
   */
  async approvalRowsOf(taskId: string): Promise<ApprovalRowSeen[]> {
    const rows = (await this.db.prepare(`SELECT i.id AS id, i.eventSeq AS seq, json_extract(e.payload, '$.requestId') AS requestId FROM inbox i
      LEFT JOIN events e ON e.seq = i.eventSeq
      WHERE i.taskId=? AND i.kind='approval-requested' AND i.subject IS NULL`).all(taskId)) as
      Array<{ id: string; seq: number | string; requestId?: string | null }>;
    return rows.map((row) => ({ id: String(row.id), seq: Number(row.seq), requestId: row.requestId == null ? undefined : String(row.requestId) }));
  }

  /**
   * Drop the approval rows of a task that no open request stands behind: the
   * one rule For me and the bell follow, whatever events were or were not
   * recorded (#1566: an organization card's approval recorded none). A row is
   * one person's for the task and points at the newest ask it was raised for
   * (`eventSeq`); it stands for that request and every earlier one. So a row
   * goes only when its own request is not among `openIds` (read from the
   * records) and no open request was asked at or before it.
   *
   * Only rows in `seen` go, as they were seen *before* the records were read
   * (`approvalRowsOf`), and only if still pointing at the same ask (re-checked
   * in the delete). A request's record is written before the event that asks
   * it, and the row with or after that event, so a row seen before the read
   * has its request's record visible to the read: commit order cannot hide an
   * open request from it (on Postgres, sequence numbers may commit out of
   * order). A row made or raised again meanwhile is not dropped by this read.
   * Returns how many rows it dropped (with their queued notifications).
   */
  async dischargeClosedRequestRows(taskId: string, openIds: readonly string[], seen: readonly ApprovalRowSeen[]): Promise<number> {
    if (!seen.length) return 0;
    const open = new Set(openIds);
    // When each open request was first asked: a row raised later stands for it too.
    let firstOpenAsk = Number.POSITIVE_INFINITY;
    if (open.size) {
      const asks = (await this.db.prepare(`SELECT MIN(seq) AS seq FROM events WHERE taskId=? AND type IN (${APPROVAL_ASKS}, 'spend.requested')
        AND json_extract(payload, '$.requestId') IN (${[...open].map(() => '?').join(', ')})`).get(taskId, ...open)) as { seq?: number | string | null } | undefined;
      // An open request with no ask event (an older build's): every row may stand for it.
      firstOpenAsk = asks?.seq == null ? 0 : Number(asks.seq);
    }
    let dropped = 0;
    for (const row of seen) {
      if (row.requestId && open.has(row.requestId)) continue;
      if (firstOpenAsk <= row.seq) continue;
      // Re-checked as it is deleted: a row raised again since it was seen (another eventSeq) stays.
      const gone = (await this.db.prepare('DELETE FROM inbox WHERE id=? AND eventSeq = ? RETURNING id').all(row.id, row.seq)) as Array<{ id: string }>;
      if (!gone.length) continue;
      (await deleteRows(this.db, 'delivery_outbox', 'inboxId', [row.id]));
      dropped += 1;
    }
    return dropped;
  }

  async statusUnseenCounts(userId: string, projectIds: readonly string[]): Promise<Map<string, number>> {
    if (!projectIds.length) return new Map();
    const rows = (await this.db.prepare(`SELECT td.taskId AS taskId, COUNT(*) AS n FROM task_todos td
        JOIN tasks t ON t.id = td.taskId
        LEFT JOIN task_status_seen s ON s.taskId = td.taskId AND s.userId = ? AND s.itemId = td.id
      WHERE t.projectId IN (${projectIds.map(() => '?').join(', ')}) AND td.deletedAt IS NULL
        AND (td.section IN ('answers', 'info') OR (td.section = 'work' AND td.status IN ('done', 'dropped')))
        AND ((s.at IS NULL AND td.seenAllAt IS NULL) OR (s.follow = 1 AND s.at < COALESCE(td.changedAt, td.updatedAt)))
      GROUP BY td.taskId`).all(userId, ...projectIds)) as Array<{ taskId: string; n: number | string }>;
    return new Map(rows.map((row) => [String(row.taskId), Number(row.n)]));
  }

  /** How many open Needs-you steps (list items, not asks) a task's Status card has. */
  async openStatusStepCount(taskId: string): Promise<number> {
    const row = (await this.db.prepare(`SELECT COUNT(*) AS n FROM task_todos td WHERE td.taskId=? AND td.deletedAt IS NULL AND td.section = 'you' AND td.done = 0
      AND (td.status IS NULL OR td.status <> 'dropped')`).get(taskId)) as { n: number | string } | undefined;
    return Number(row?.n ?? 0);
  }

  /** Open Needs-you steps (list items, not asks) of the tasks of these projects: For me lists them. */
  async openStatusSteps(projectIds: readonly string[]): Promise<Array<{ taskId: string; id: string; title: string; updatedAt: number }>> {
    if (!projectIds.length) return [];
    const rows = (await this.db.prepare(`SELECT td.taskId AS taskId, td.id AS id, td.text AS title, td.updatedAt AS updatedAt FROM task_todos td
        JOIN tasks t ON t.id = td.taskId
      WHERE t.projectId IN (${projectIds.map(() => '?').join(', ')}) AND td.deletedAt IS NULL AND td.section = 'you' AND td.done = 0
        AND (td.status IS NULL OR td.status <> 'dropped')
      ORDER BY td.taskId, td.position, td.createdAt`).all(...projectIds)) as Array<{ taskId: string; id: string; title: string; updatedAt: number }>;
    return rows.map((row) => ({ taskId: String(row.taskId), id: String(row.id), title: String(row.title), updatedAt: Number(row.updatedAt) }));
  }

  /** What a task's agents have spent on model tokens, at list prices (the
   *  quota scheduler's pricing): the context meter's starting total. */
  async taskModelSpendUsd(taskId: string): Promise<number> {
    const { usageCostUsd } = await import('../scheduling/costs.js');
    const rows = (await this.db.prepare(`SELECT metadata FROM usage_events WHERE taskId=? AND kind='agent.tokens'`).all(taskId)) as Array<{ metadata: string | null }>;
    let usd = 0;
    for (const row of rows) {
      try {
        const m = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata;
        if (m && Number.isFinite(m.inputTokens)) usd += usageCostUsd(m, m.model);
      } catch { /* a row without readable metadata adds nothing */ }
    }
    return usd;
  }

  // ─── Bookmarks (wiki features/bookmarks) ───────────────────────────────────────

  /** A task's bookmarks, in the order they were added. */
  async bookmarkRows(taskId: string): Promise<BookmarkRow[]> {
    const rows = (await this.db.prepare('SELECT * FROM task_bookmarks WHERE taskId=? ORDER BY createdAt, role, messageId').all(taskId)) as BookmarkDbRow[];
    return rows.map(rowToBookmark);
  }

  /** The messages bookmarked in each of `taskIds` (a fork's inherited conversations). */
  async bookmarkedMessageIds(taskIds: string[]): Promise<Map<string, Array<{ role: string; messageId: string }>>> {
    const out = new Map<string, Array<{ role: string; messageId: string }>>();
    const ids = [...new Set(taskIds)].slice(0, 200);
    if (!ids.length) return out;
    const rows = (await this.db.prepare(`SELECT taskId, role, messageId FROM task_bookmarks WHERE taskId IN (${ids.map(() => '?').join(',')})`)
      .all(...ids)) as Array<{ taskId: string; role: string; messageId: string }>;
    for (const row of rows) {
      const list = out.get(String(row.taskId)) ?? [];
      list.push({ role: String(row.role), messageId: String(row.messageId) });
      out.set(String(row.taskId), list);
    }
    return out;
  }

  /** Add `row` unless that message is bookmarked already (then the existing one stands); at most `max` per task. */
  async addBookmark(row: BookmarkRow, max: number): Promise<{ row: BookmarkRow; created: boolean }> {
    return this.db.transaction(async () => {
      (await this.db.lock(`task-bookmarks:${row.taskId}`));
      const existing = (await this.db.prepare('SELECT * FROM task_bookmarks WHERE taskId=? AND role=? AND messageId=?')
        .get(row.taskId, row.role, row.messageId)) as BookmarkDbRow | undefined;
      if (existing) return { row: rowToBookmark(existing), created: false };
      const count = Number(((await this.db.prepare('SELECT COUNT(*) AS n FROM task_bookmarks WHERE taskId=?').get(row.taskId)) as { n: number }).n);
      if (count >= max) throw new BookmarkLimitError(max);
      (await this.db.prepare(`INSERT INTO task_bookmarks (taskId, role, messageId, messageRole, author, authorLabel, messageTs, text, createdBy, createdAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(row.taskId, row.role, row.messageId, row.messageRole, row.author ?? null, row.authorLabel, row.messageTs, row.text, row.createdBy, row.createdAt));
      return { row, created: true };
    });
  }

  /** Remove one; the row it was, if there was one. */
  async removeBookmark(taskId: string, role: string, messageId: string): Promise<BookmarkRow | undefined> {
    return this.db.transaction(async () => {
      (await this.db.lock(`task-bookmarks:${taskId}`));
      const existing = (await this.db.prepare('SELECT * FROM task_bookmarks WHERE taskId=? AND role=? AND messageId=?')
        .get(taskId, role, messageId)) as BookmarkDbRow | undefined;
      if (!existing) return undefined;
      (await this.db.prepare('DELETE FROM task_bookmarks WHERE taskId=? AND role=? AND messageId=?').run(taskId, role, messageId));
      return rowToBookmark(existing);
    });
  }

  /**
   * A project's bookmarks with the task each is in (its number, and attempt
   * when it is not its task's principal; title; status), newest first: the
   * artifact gallery's messages.
   */
  async projectBookmarks(projectId: string, limit = 2000): Promise<Array<BookmarkRow & TaskNumber & { title: string; status?: string }>> {
    const rows = (await this.db.prepare(`SELECT b.*, ${TASK_NUMBER_SQL}, t.title AS taskTitle, json_extract(t.lastView, '$.status') AS taskStatus
      FROM task_bookmarks b JOIN tasks t ON t.id=b.taskId ${TASK_NUMBER_JOINS}
      WHERE t.projectId=? ORDER BY b.createdAt DESC LIMIT ?`).all(projectId, limit)) as Array<BookmarkDbRow & TaskNumberRow & { taskTitle: string; taskStatus?: string | null }>;
    return rows.map((row) => ({ ...rowToBookmark(row), ...taskNumber(row), title: String(row.taskTitle),
      ...(row.taskStatus ? { status: String(row.taskStatus) } : {}) }));
  }

  /** Which of `taskIds` wait on this person's Review now: a live review ask of theirs. */
  async reviewAsksFor(userId: string, taskIds: string[]): Promise<string[]> {
    if (!taskIds.length) return [];
    const ids = [...new Set(taskIds)].slice(0, 500);
    const rows = (await this.db.prepare(`SELECT DISTINCT taskId FROM inbox WHERE userId=? AND kind='review-requested' AND actionable=1
      AND taskId IN (${ids.map(() => '?').join(',')})`).all(userId, ...ids)) as Array<{ taskId: string }>;
    return rows.map((row) => String(row.taskId));
  }

  // ─── Saved views (a view is a saved query) ────────────────────────────────────

  async listViews(projectId: string): Promise<SavedView[]> {
    return (
      (await this.db.prepare('SELECT * FROM saved_views WHERE projectId = ? ORDER BY ord, createdAt').all(projectId)) as any[]
    ).map(rowToView);
  }

  /** The organization home's views (rows with no project). */
  async listOrganizationViews(organizationId: string): Promise<SavedView[]> {
    return (
      (await this.db.prepare("SELECT * FROM saved_views WHERE organizationId = ? AND projectId = '' ORDER BY ord, createdAt").all(organizationId)) as any[]
    ).map(rowToView);
  }

  async getView(id: string): Promise<SavedView | undefined> {
    const r = (await this.db.prepare('SELECT * FROM saved_views WHERE id = ?').get(id)) as any;
    return r ? rowToView(r) : undefined;
  }

  /** A view of one project's list, or (`organizationId`, no project) of the organization home. */
  async createView(input: { projectId?: string; organizationId?: string; name: string; query: TaskQuery; icon?: string }): Promise<SavedView> {
    const projectId = input.projectId ?? '';
    const organizationId = projectId ? undefined : input.organizationId;
    if (!projectId && !organizationId) throw new Error('a saved view belongs to a project or an organization');
    return this.db.transaction(async () => {
    (await this.db.lock(projectId ? `project:${projectId}` : `organization-views:${organizationId}`));

    const last = (await (projectId
      ? this.db.prepare('SELECT COALESCE(MAX(ord), -1) AS m FROM saved_views WHERE projectId = ?').get(projectId)
      : this.db.prepare("SELECT COALESCE(MAX(ord), -1) AS m FROM saved_views WHERE organizationId = ? AND projectId = ''").get(organizationId))) as { m: number };
    const ord = Number(last.m) + 1;
    const v: SavedView = {
      id: newId('view'),
      projectId,
      ...(organizationId ? { organizationId } : {}),
      name: input.name.trim() || 'Untitled view',
      query: input.query ?? {},
      icon: input.icon,
      order: ord,
      createdAt: Date.now(),
    };
    (await this.db
      .prepare('INSERT INTO saved_views (id, projectId, organizationId, name, query, icon, ord, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(v.id, v.projectId, organizationId ?? null, v.name, JSON.stringify(v.query), v.icon ?? null, v.order, v.createdAt));
    return v;
  
    });
  }

  async updateView(id: string, patch: { name?: string; query?: TaskQuery; icon?: string | null }): Promise<SavedView | undefined> {
    return this.db.transaction(async () => {
    if (this.db.dialect === 'postgres') (await this.db.prepare('SELECT 1 FROM saved_views WHERE id = ? FOR UPDATE').get(id));

    const cur = (await this.getView(id));
    if (!cur) return undefined;
    const next: SavedView = {
      ...cur,
      name: patch.name?.trim() || cur.name,
      query: patch.query ?? cur.query,
      icon: patch.icon === null ? undefined : patch.icon ?? cur.icon,
    };
    (await this.db
      .prepare('UPDATE saved_views SET name = ?, query = ?, icon = ? WHERE id = ?')
      .run(next.name, JSON.stringify(next.query), next.icon ?? null, id));
    return next;
  
    });
  }

  async reorderView(id: string, ord: number) {
    return this.db.transaction(async () => {

    (await this.db.prepare('UPDATE saved_views SET ord = ? WHERE id = ?').run(ord, id));
  
    });
  }

  async deleteView(id: string) {
    return this.db.transaction(async () => {

    (await this.db.prepare('DELETE FROM saved_views WHERE id = ?').run(id));
  
    });
  }

  // ─── Task templates (a template is a saved task form) ─────────────────────────

  /** An organization's own templates (`projectId` ''), or with `projectId` the
   *  ones that project offers: the organization's and its own, oldest first. */
  async listTaskTemplates(organizationId: string, projectId?: string): Promise<TaskTemplate[]> {
    const rows = (projectId
      ? await this.db.prepare("SELECT * FROM task_templates WHERE organizationId = ? AND (projectId = '' OR projectId = ?) ORDER BY createdAt, id").all(organizationId, projectId)
      : await this.db.prepare("SELECT * FROM task_templates WHERE organizationId = ? AND projectId = '' ORDER BY createdAt, id").all(organizationId)) as TaskTemplateRow[];
    return rows.map(rowToTaskTemplate);
  }

  async getTaskTemplate(id: string): Promise<TaskTemplate | undefined> {
    const row = (await this.db.prepare('SELECT * FROM task_templates WHERE id = ?').get(id)) as TaskTemplateRow | undefined;
    return row ? rowToTaskTemplate(row) : undefined;
  }

  async createTaskTemplate(input: { organizationId: string; projectId?: string; name: string; createdBy?: string } & TaskTemplateContent): Promise<TaskTemplate> {
    const { organizationId, projectId = '', name, createdBy, ...content } = input;
    // Templates are numbered by when they were added: never let two share an instant.
    const last = (await this.db.prepare("SELECT COALESCE(MAX(createdAt), 0) AS m FROM task_templates WHERE organizationId = ?").get(organizationId)) as { m: number };
    const now = Math.max(Date.now(), Number(last.m) + 1);
    const template: TaskTemplate = { id: newId('tmpl'), organizationId, projectId, name, ...content,
      ...(createdBy ? { createdBy } : {}), createdAt: now, updatedAt: now };
    (await this.db.prepare('INSERT INTO task_templates (id, organizationId, projectId, name, workflow, content, createdBy, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(template.id, organizationId, projectId, name, content.workflow, JSON.stringify(taskTemplateContentOf(template)), createdBy ?? null, now, now));
    return template;
  }

  /** Renames a template and/or replaces its contents (all of them, as a form saves). */
  async updateTaskTemplate(id: string, patch: { name?: string; content?: TaskTemplateContent }): Promise<TaskTemplate | undefined> {
    return this.db.transaction(async () => {
      if (this.db.dialect === 'postgres') (await this.db.prepare('SELECT 1 FROM task_templates WHERE id = ? FOR UPDATE').get(id));
      const current = (await this.getTaskTemplate(id));
      if (!current) return undefined;
      const base = { id: current.id, organizationId: current.organizationId, projectId: current.projectId, name: patch.name ?? current.name,
        ...(current.createdBy ? { createdBy: current.createdBy } : {}), createdAt: current.createdAt, updatedAt: Date.now() };
      const next: TaskTemplate = { ...base, ...(patch.content ?? { workflow: current.workflow, ...taskTemplateContentOf(current) }) };
      (await this.db.prepare('UPDATE task_templates SET name = ?, workflow = ?, content = ?, updatedAt = ? WHERE id = ?')
        .run(next.name, next.workflow, JSON.stringify(taskTemplateContentOf(next)), next.updatedAt, id));
      return next;
    });
  }

  /** A project moved to another organization: its templates go along, without
   *  what names the organization it left (vault items, cards, its computers,
   *  an authorization level of its own). New tasks fill them from Task defaults. */
  async moveProjectTaskTemplates(projectId: string, organizationId: string): Promise<void> {
    if (!projectId) return;
    const rows = (await this.db.prepare('SELECT * FROM task_templates WHERE projectId = ?').all(projectId)) as TaskTemplateRow[];
    for (const row of rows) {
      const template = rowToTaskTemplate(row);
      const { paymentPolicy: _payments, computer: _computer, ...params } = template.params;
      const { authorization: _authorization, credentialGrants: _grants, credentialPolicies: _policies, ...kept } = taskTemplateContentOf(template);
      (await this.db.prepare('UPDATE task_templates SET organizationId = ?, content = ?, updatedAt = ? WHERE id = ?')
        .run(organizationId, JSON.stringify({ ...kept, params }), Date.now(), row.id));
    }
  }

  async deleteTaskTemplate(id: string): Promise<void> {
    (await this.db.prepare('DELETE FROM task_templates WHERE id = ?').run(id));
  }

  // ─── Profiles ──────────────────────────────────────────────────────────────

  async upsertProfile(p: AgentProfile) {
    return this.db.transaction(async () => {

    (await this.db
      .prepare('INSERT INTO profiles (id, json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json')
      .run(p.id, JSON.stringify(p)));
  
    });
  }

  async getProfile(id: string): Promise<AgentProfile | undefined> {
    const r = (await this.db.prepare('SELECT json FROM profiles WHERE id = ?').get(id)) as any;
    return r ? (JSON.parse(r.json) as AgentProfile) : undefined;
  }

  async listProfiles(): Promise<AgentProfile[]> {
    return ((await this.db.prepare('SELECT json FROM profiles').all()) as any[]).map((r) => JSON.parse(r.json));
  }

  async deleteProfile(id: string) {
    return this.db.transaction(async () => {

    (await this.db.prepare('DELETE FROM profiles WHERE id = ?').run(id));
  
    });
  }

  // ─── Avatars: tasks marked Avatar (src/platform/avatars.ts) ───

  async getAvatar(id: string): Promise<Avatar | undefined> {
    const task = (await this.getTask(id));
    return task ? avatarOfTask(this, task) : undefined;
  }

  async listAvatars(projectId: string): Promise<Avatar[]> {
    const rows = (await this.db.prepare(`SELECT id FROM tasks WHERE projectId=? AND json_extract(params, '$.avatar') IS NOT NULL
      ORDER BY createdAt`).all(projectId)) as Array<{ id: string }>;
    const avatars: Avatar[] = [];
    for (const row of rows) {
      const avatar = (await this.getAvatar(row.id));
      if (avatar) avatars.push(avatar);
    }
    return avatars.sort((left, right) => left.name.localeCompare(right.name));
  }

  async avatarAvailability(projectId: string): Promise<AvatarAvailability> {
    const project = (await this.getProject(projectId));
    if (!project) throw new Error(`no project ${projectId}`);
    const organizationId = project.organizationId ?? 'org_personal';
    const organization = (await this.kvGet(`avatars:organization:${organizationId}`)) !== 'disabled';
    const raw = (await this.kvGet(`avatars:project:${projectId}`));
    const projectSetting: AvatarAvailability['project'] = raw === 'enabled' || raw === 'disabled' ? raw : 'inherit';
    return { organization, project: projectSetting,
      effective: projectSetting === 'inherit' ? organization : projectSetting === 'enabled' };
  }

  // ── identities are owned by Better Auth; these rows contain only karmax policy ──
  async listAuthorizationProfiles(scopeKey?: string): Promise<any[]> {
    const rows = scopeKey
      ? ((await this.db.prepare('SELECT scopeKey, json FROM authorization_profiles WHERE scopeKey = ? ORDER BY id').all(scopeKey)) as any[])
      : ((await this.db.prepare('SELECT scopeKey, json FROM authorization_profiles ORDER BY scopeKey, id').all()) as any[]);
    return rows.map((r) => ({ ...JSON.parse(r.json), scopeKey: r.scopeKey }));
  }

  async getAuthorizationProfile(scopeKey: string, id: string): Promise<any | undefined> {
    const r = (await this.db.prepare('SELECT json FROM authorization_profiles WHERE scopeKey = ? AND id = ?').get(scopeKey, id)) as any;
    return r ? { ...JSON.parse(r.json), scopeKey } : undefined;
  }

  async getAuthorizationProfileAsync(scopeKey: string, id: string): Promise<any | undefined> {
    const [row] = await this.readRows<{ json: string }>(
      'SELECT json FROM authorization_profiles WHERE scopeKey = ? AND id = ?', [scopeKey, id]);
    return row ? { ...JSON.parse(row.json), scopeKey } : undefined;
  }

  async listPrincipalGrantsAsync(principalId: string): Promise<any[]> {
    const rows = await this.readRows<{ principalId: string; scopeKey: string; json: string }>(
      'SELECT principalId, scopeKey, json FROM principal_grants WHERE principalId = ? ORDER BY scopeKey', [principalId]);
    return rows.map(row => ({ ...JSON.parse(row.json), principalId: row.principalId, scopeKey: row.scopeKey }));
  }

  async listProjectMembershipsAsync(projectId: string): Promise<ProjectMembership[]> {
    const rows = await this.readRows<any>(
      'SELECT projectId, principal, role, joinedAt FROM project_memberships WHERE projectId=? ORDER BY joinedAt', [projectId]);
    return rows.map(row => ({ ...row, principal: JSON.parse(row.principal) }));
  }

  /**
   * Everything a principal's capabilities in one scope are derived from
   * (`capabilityPolicy`), in one round trip: the project's organization, the
   * principal's grants, the project's memberships, the person's teams and
   * organizations, and the profiles defined in the scope. A socket used to
   * re-decide with three to six sequential reads, through a 4-connection pool
   * (2026-10 load test). Rows are tagged with the read they answer.
   */
  async capabilityInputsAsync(principalId: string, projectId?: string, organizationId?: string): Promise<Array<{ kind: string; a: string | null; b: string | null; c: string | null }>> {
    const userId = principalId.startsWith('user:') ? principalId.slice(5) : '';
    const project = projectId ?? '';
    return this.readRows(`SELECT 'organization' AS kind, CAST(id AS TEXT) AS a, CAST(COALESCE(organizationId, 'org_personal') AS TEXT) AS b, CAST(NULL AS TEXT) AS c FROM projects WHERE id = ?
      UNION ALL SELECT 'grant', CAST(principalId AS TEXT), CAST(scopeKey AS TEXT), CAST(json AS TEXT) FROM principal_grants WHERE principalId = ?
      UNION ALL SELECT 'profile', CAST(scopeKey AS TEXT), CAST(id AS TEXT), CAST(json AS TEXT) FROM authorization_profiles
        WHERE scopeKey IN ('global', ?, ?, 'organization:' || COALESCE((SELECT organizationId FROM projects WHERE id = ?), 'org_personal'))
      UNION ALL SELECT 'member', CAST(principal AS TEXT), CAST(role AS TEXT), CAST(joinedAt AS TEXT) FROM project_memberships WHERE projectId = ?
      UNION ALL SELECT 'team', CAST(teamId AS TEXT), CAST(NULL AS TEXT), CAST(NULL AS TEXT) FROM team_memberships WHERE userId = ?
      UNION ALL SELECT 'orgMember', CAST(organizationId AS TEXT), CAST(NULL AS TEXT), CAST(NULL AS TEXT) FROM organization_memberships WHERE userId = ?`,
    [project, principalId, `project:${project}`, `organization:${organizationId ?? ''}`, project, project, userId, userId]);
  }

  /**
   * Where a person's access can come from, in one round trip: whether a
   * global grant reaches every organization, the organizations reached by
   * their grants and memberships (and their teams'), and the teams and
   * organizations they belong to. A superset of what they may read: the
   * gateway offers a socket only these organizations' events and still
   * decides each one.
   */
  async personReachAsync(userId: string): Promise<{ all: boolean; organizations: string[]; teams: string[]; memberOf: string[] }> {
    const principal = `user:${userId}`;
    const rows = await this.readRows<{ kind: string; a: string | null; b: string | null }>(
      `SELECT 'grant' AS kind, CAST(g.scopeKey AS TEXT) AS a, CAST(p.organizationId AS TEXT) AS b FROM principal_grants g
         LEFT JOIN projects p ON p.id = SUBSTR(g.scopeKey, 9) AND g.scopeKey LIKE 'project:%' WHERE g.principalId = ?
       UNION ALL SELECT 'member', CAST(organizationId AS TEXT), CAST(NULL AS TEXT) FROM organization_memberships WHERE userId = ?
       UNION ALL SELECT 'team', CAST(teamId AS TEXT), CAST(NULL AS TEXT) FROM team_memberships WHERE userId = ?
       UNION ALL SELECT 'project', CAST(m.projectId AS TEXT), CAST(COALESCE(p.organizationId, 'org_personal') AS TEXT) FROM project_memberships m
         JOIN projects p ON p.id = m.projectId
         WHERE m.principalKey = ? OR m.principalKey IN (SELECT 'team:' || teamId FROM team_memberships WHERE userId = ?)`,
      [principal, userId, userId, principal, userId]);
    const organizations = new Set<string>(), teams: string[] = [], memberOf: string[] = [];
    let all = false;
    for (const row of rows) {
      if (row.kind === 'grant') {
        if (row.a === 'global') all = true;
        else if (row.a?.startsWith('organization:')) organizations.add(row.a.slice(13));
        else if (row.a?.startsWith('project:')) organizations.add(row.b ?? 'org_personal');
      } else if (row.kind === 'member') { organizations.add(row.a!); memberOf.push(row.a!); }
      else if (row.kind === 'team') teams.push(row.a!);
      else if (row.kind === 'project') organizations.add(row.b!);
    }
    return { all, organizations: [...organizations], teams, memberOf };
  }

  async hasTeamMembershipAsync(teamId: string, userId: string): Promise<boolean> {
    return (await this.readRows('SELECT 1 FROM team_memberships WHERE teamId=? AND userId=?', [teamId, userId])).length > 0;
  }

  async hasOrganizationMembershipAsync(organizationId: string, userId: string): Promise<boolean> {
    return (await this.readRows('SELECT 1 FROM organization_memberships WHERE organizationId=? AND userId=?', [organizationId, userId])).length > 0;
  }

  async setAuthorizationProfile(scopeKey: string, profile: { id: string; [key: string]: unknown }): Promise<void> {
    return this.db.transaction(async () => {

    const { scopeKey: _scope, ...json } = profile as any;
    (await this.db.prepare(
      'INSERT INTO authorization_profiles (scopeKey, id, json) VALUES (?, ?, ?) ON CONFLICT(scopeKey, id) DO UPDATE SET json = excluded.json',
    ).run(scopeKey, profile.id, JSON.stringify(json)));
    this.notifyAccessChanged(scopeKey);
  
    });
  }

  async deleteAuthorizationProfile(scopeKey: string, id: string): Promise<void> {
    return this.db.transaction(async () => {

    (await this.db.prepare('DELETE FROM authorization_profiles WHERE scopeKey = ? AND id = ?').run(scopeKey, id));
    this.notifyAccessChanged(scopeKey);
  
    });
  }

  async listPrincipalGrants(principalId?: string): Promise<any[]> {
    const rows = principalId
      ? ((await this.db.prepare('SELECT principalId, scopeKey, json FROM principal_grants WHERE principalId = ? ORDER BY scopeKey').all(principalId)) as any[])
      : ((await this.db.prepare('SELECT principalId, scopeKey, json FROM principal_grants ORDER BY principalId, scopeKey').all()) as any[]);
    return rows.map((r) => ({ ...JSON.parse(r.json), principalId: r.principalId, scopeKey: r.scopeKey }));
  }

  async getPrincipalGrant(principalId: string, scopeKey: string): Promise<any | undefined> {
    const r = (await this.db.prepare('SELECT json FROM principal_grants WHERE principalId = ? AND scopeKey = ?').get(principalId, scopeKey)) as any;
    return r ? { ...JSON.parse(r.json), principalId, scopeKey } : undefined;
  }

  async setPrincipalGrant(principalId: string, scopeKey: string, grant: Record<string, unknown>): Promise<void> {
    return this.db.transaction(async () => {
    if (principalId.startsWith('user:')) (await this.db.lock(`account:${principalId.slice(5)}`));
    if (principalId.startsWith('user:') && await this.kvGet(`account-closed:${principalId.slice(5)}`)) throw new Error('account is closed');

    const { principalId: _p, scopeKey: _s, ...json } = grant as any;
    (await this.db.prepare(
      'INSERT INTO principal_grants (principalId, scopeKey, json) VALUES (?, ?, ?) ON CONFLICT(principalId, scopeKey) DO UPDATE SET json = excluded.json',
    ).run(principalId, scopeKey, JSON.stringify(json)));
    this.notifyAccessChanged(scopeKey);
  
    });
  }

  async deletePrincipalGrant(principalId: string, scopeKey: string): Promise<void> {
    return this.db.transaction(async () => {

    (await this.db.prepare('DELETE FROM principal_grants WHERE principalId = ? AND scopeKey = ?').run(principalId, scopeKey));
    this.notifyAccessChanged(scopeKey);
  
    });
  }

  async appendAudit(entry: { ts?: number; principalId: string; action: string; scopeKey?: string; detail?: Record<string, unknown> }): Promise<number> {
    return this.db.transaction(async () => {

    const r = (await this.db.prepare('INSERT INTO audit_log (ts, principalId, action, scopeKey, detail) VALUES (?, ?, ?, ?, ?)')
      .run(entry.ts ?? Date.now(), entry.principalId, entry.action, entry.scopeKey ?? 'global', JSON.stringify(entry.detail ?? {})));
    return Number(r.lastInsertRowid);
  
    });
  }

  /** One contribution per logical task and credential, including archived
   * tasks. Legacy grants use the root task's creation time without rewriting it.
   * The task column participates in normal backup/export/deletion lifecycle. */
  async vaultSelectionHistory(organizationId: string, now: number): Promise<Record<string, VaultSelectionUsage>> {
    const byIntent = new Map<string, Record<string, number>>();
    let cursor = '';
    for (;;) {
      const rows = await this.db.prepare(`SELECT t.id, t.intentId, t.credentialSelections,
        COALESCE(root.createdAt, t.createdAt) createdAt,
        json_extract(t.params, '$._authorization.capabilities') capabilities
        FROM tasks t JOIN projects p ON p.id = t.projectId
        LEFT JOIN tasks root ON root.id = t.intentId AND root.projectId = t.projectId
        WHERE p.organizationId = ? AND t.id > ? ORDER BY t.id LIMIT 500`)
        .all(organizationId, cursor) as { id: string; intentId: string | null; credentialSelections: string | null; createdAt: number; capabilities: string | null }[];
      for (const row of rows) {
        const key = row.intentId ?? row.id;
        const times = byIntent.get(key) ?? {};
        for (const [id, at] of Object.entries(taskSelectionTimes(row.credentialSelections, row.capabilities ? JSON.parse(row.capabilities) : [], row.createdAt))) {
          times[id] = Math.max(times[id] ?? 0, at);
        }
        byIntent.set(key, times);
        cursor = row.id;
      }
      if (rows.length < 500) break;
    }
    const usage: Record<string, VaultSelectionUsage> = {};
    for (const times of byIntent.values()) for (const [id, at] of Object.entries(times)) {
      const value = usage[id] ??= { selectionCount: 0, selectionFrecencyScore: 0, selectionUpdatedAt: now };
      value.selectionCount++;
      value.selectionFrecencyScore += decayVaultUsage(1, at, now);
      value.lastSelectedAt = Math.max(value.lastSelectedAt ?? 0, at);
    }
    return usage;
  }

  /** One-time frecency backfill, restricted to the caller's existing vault IDs.
   * Page by sequence so long-lived audit logs never load into memory at once. */
  async vaultUsageHistory(itemIds: string[], now: number): Promise<Record<string, VaultUsage>> {
    const usage: Record<string, VaultUsage> = {};
    for (let offset = 0; offset < itemIds.length; offset += 500) {
      const ids = itemIds.slice(offset, offset + 500);
      const query = this.db.prepare(`SELECT seq, ts, json_extract(detail, '$.itemId') itemId
        FROM audit_log WHERE seq > ? AND action IN ('vault.used', 'vault.revealed')
        AND json_extract(detail, '$.itemId') IN (${ids.map(() => '?').join(',')})
        ORDER BY seq LIMIT 1000`);
      let seq = 0;
      for (;;) {
        const rows = (await query.all(seq, ...ids)) as { seq: number; ts: number; itemId: string }[];
        for (const row of rows) {
          const value = usage[row.itemId] ??= { useCount: 0, frecencyScore: 0, frecencyUpdatedAt: now };
          value.useCount++;
          value.frecencyScore += decayVaultUsage(1, row.ts, now);
          value.lastUsedAt = Math.max(value.lastUsedAt ?? 0, row.ts);
          seq = row.seq;
        }
        if (rows.length < 1000) break;
      }
    }
    return usage;
  }

  async auditSince(seq = 0, limit = 500): Promise<any[]> {
    // Paged like events: never past an entry that is still to commit.
    return ((await this.db.prepare('SELECT * FROM audit_log WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ?')
      .all(seq, await this.seqWatermark('audit_log'), Math.max(1, Math.min(limit, 2000)))) as any[])
      .map((r) => ({ ...r, detail: JSON.parse(r.detail) }));
  }

  /** Newest audit rows, returned chronologically. Operational diagnostics should
   * not scan from seq 0: a long-lived hosted deployment can have millions of rows. */
  async auditRecent(limit = 100): Promise<any[]> {
    return ((await this.db.prepare('SELECT * FROM audit_log ORDER BY seq DESC LIMIT ?').all(Math.max(1, Math.min(limit, 2000)))) as any[])
      .reverse()
      .map((r) => ({ ...r, detail: JSON.parse(r.detail) }));
  }

  /** How many audit rows `principalId` wrote as `action` at or after `since`,
   * and the oldest one's time: a rate limit's window (repository-creation.ts).
   * The time bound leads so the `idx_audit_ts` range scan bounds it. */
  async auditCountSince(principalId: string, action: string, since: number): Promise<{ count: number; oldest?: number }> {
    const row = (await this.db.prepare('SELECT COUNT(*) AS n, MIN(ts) AS oldest FROM audit_log WHERE ts >= ? AND action = ? AND principalId = ?')
      .get(since, action, principalId)) as { n: number | string; oldest: number | string | null } | undefined;
    const count = Number(row?.n ?? 0);
    return count && row?.oldest != null ? { count, oldest: Number(row.oldest) } : { count };
  }

  async auditRecentByActionPrefix(prefix: string, limit = 100): Promise<any[]> {
    return ((await this.db.prepare(
      'SELECT * FROM audit_log WHERE substr(action, 1, length(?)) = ? ORDER BY seq DESC LIMIT ?',
    ).all(prefix, prefix, Math.max(1, Math.min(limit, 2000)))) as any[])
      .reverse()
      .map((r) => ({ ...r, detail: JSON.parse(r.detail) }));
  }

  async grantAttachment(attachmentId: string, projectId: string): Promise<void> {
    return this.db.transaction(async () => {

    (await this.db.prepare('INSERT OR IGNORE INTO attachment_scopes (attachmentId, projectId) VALUES (?, ?)').run(attachmentId, projectId));
  
    });
  }

  async attachmentAllowed(attachmentId: string, projectId: string): Promise<boolean> {
    return !!(await this.db.prepare('SELECT 1 FROM attachment_scopes WHERE attachmentId = ? AND projectId = ?').get(attachmentId, projectId));
  }

  async attachmentIsScoped(attachmentId: string): Promise<boolean> {
    return !!(await this.db.prepare('SELECT 1 FROM attachment_scopes WHERE attachmentId = ? LIMIT 1').get(attachmentId));
  }

  /** Remove legacy key/value overlays that belong to deleted projects/tasks.
   * Prefix comparison is literal (unlike SQL LIKE, where generated underscores
   * would be wildcards). */
  private async deleteProjectKv(projectIds: string[], taskIds: string[]): Promise<void> {
    return this.db.transaction(async () => {

    const exact = this.db.prepare('DELETE FROM kv WHERE k=?');
    for (const projectId of projectIds) {
      await this.kvDeletePrefix(`environment-build-recovery:${projectId}:`);
      await exact.run(`project-transfer-current:${projectId}`);
      await exact.run(`project-transfer-lock:${projectId}`);
      (await exact.run(`authz:default:project:${projectId}`));
      (await exact.run(`credpolicy:project:${projectId}`));
      (await exact.run(`avatars:project:${projectId}`));
      (await exact.run(`conversation-sharing:project:${projectId}`));
      await this.kvDeletePrefix(`wfpin:${projectId}:`);
    }
    for (const taskId of taskIds) {
      await exact.run(`project-transfer-history:${taskId}`);
      const sharePrefix = `conversation-share-index:${taskId}:`;
      for (const share of (await this.kvEntries(sharePrefix))) (await exact.run(`conversation-share:${share.value}`));
      await this.kvDeletePrefix(sharePrefix);
      // Its Review's public links (wiki features/share-review-info).
      const reviewSharePrefix = `review-share-index:${taskId}:`;
      for (const share of (await this.kvEntries(reviewSharePrefix))) (await exact.run(`review-share:${share.value}`));
      await this.kvDeletePrefix(reviewSharePrefix);
      for (const key of [`task-agents:${taskId}`, `confirm-transcript:${taskId}`, `spent:${taskId}`, `credpolicy:task:${taskId}`,
        `permission:grant:${taskId}`, `pending-review:${taskId}`, `review-artifacts:${taskId}`, `resource-review:${taskId}`,
        `fork-checkpoint:${taskId}`, `retention:settled:${taskId}`, `retention:view:${taskId}`, `view-order:${taskId}`, `vault:session-holds:${taskId}`, `accepted-action:${taskId}`]) (await exact.run(key));
      // Turn ids are `<task>#n` (older runs) or `<task>:<run>#n`; both carry the
      // turn's session checkpoint and journal.
      for (const value of [`session:${taskId}:`, `sessionmeta:${taskId}:`, `turnsession:${taskId}#`, `turnsession:${taskId}:`, `turnresult:${taskId}:`, `task-create:${taskId}:`,
        `turnend:${taskId}:`, `view-conversation:${taskId}:`, `view-publication-fence:${taskId}:`, `resource-checkpoint:${taskId}:`, `resource-stamp:${taskId}:`, `resource-part-stamps:${taskId}:`, `resource-changes:${taskId}:`,
        `secretref:${taskId}:`,
        // An Authorizer called in to decide its requests (src/platform/avatar-decisions.ts).
        `avatar-decision:${taskId}:`]) await this.kvDeletePrefix(value);
    }
  
    });
  }

  private async deletePermissionRequestKv(organizationId: string | undefined, taskIds: string[]): Promise<void> {
    return this.db.transaction(async () => {

    if (!taskIds.length) return;
    (await this.deleteAuthorizationRequestKv(organizationId, { kind: 'task', ids: taskIds }));
    const exact = this.db.prepare('DELETE FROM kv WHERE k=?');
    for (const taskId of taskIds) (await exact.run(`permission:grant:${taskId}`));
    if (!organizationId) return;
    for (const taskId of taskIds) {
      const prefix = `permission:request:${organizationId}:${taskId}:`;
      for (const { key } of (await this.kvEntries(prefix))) (await exact.run(`permission:deciding:${key.slice(prefix.length)}`));
      (await this.kvDeletePrefix(prefix));
    }
    // An organization whose requests predate per-request rows (PL-8).
    const key = `permission:requests:${organizationId}`;
    const raw = (await this.kvGetForUpdate(key));
    if (!raw) return;
    try {
      const removed = new Set(taskIds);
      const requests = JSON.parse(raw);
      if (!Array.isArray(requests)) return;
      const remaining = requests.filter((request) => !removed.has(String(request?.taskId ?? '')));
      for (const request of requests) if (removed.has(String(request?.taskId ?? ''))) (await exact.run(`permission:deciding:${request?.id}`));
      if (remaining.length) (await this.kvSet(key, JSON.stringify(remaining)));
      else (await exact.run(key));
    } catch {
      // Leave malformed metadata available for diagnostics instead of masking it
      // with an unrelated task/project deletion.
    }
  
    });
  }

  private async deleteAuthorizationRequestKv(
    organizationId: string | undefined,
    target: { kind: 'task'; ids: string[] },
  ): Promise<void> {
    return this.db.transaction(async () => {

    if (!organizationId || !target.ids.length) return;
    const key = `authorization:requests:${organizationId}`;
    const raw = (await this.kvGetForUpdate(key));
    if (!raw) return;
    try {
      const removed = new Set(target.ids);
      const requests = JSON.parse(raw);
      if (!Array.isArray(requests)) return;
      const remaining = requests.filter((request) => {
        if (request?.target?.kind !== target.kind) return true;
        return !removed.has(String(request.target.taskId ?? ''));
      });
      if (remaining.length) (await this.kvSet(key, JSON.stringify(remaining)));
      else (await this.db.prepare('DELETE FROM kv WHERE k=?').run(key));
    } catch {
      // Preserve malformed metadata for diagnostics.
    }
  
    });
  }

  // ─── Event log (live stream) ─────────────────────────────────────────────────

  async createCollaborationRequest(input: {
    requesterTaskId: string;
    targetTaskId: string;
    targetRole?: string;
    action: CollaborationRequest['action'];
  }): Promise<CollaborationRequest> {
    return this.db.transaction(async () => {

    const now = Date.now();
    // The target's events append under its row: every one either committed
    // before this request (and is at most afterSeq) or is numbered after it.
    (await this.lockTask(input.targetTaskId));
    const afterSeq = Number(((await this.db.prepare('SELECT COALESCE(MAX(seq), 0) seq FROM events WHERE taskId = ?').get(input.targetTaskId)) as
      { seq?: number } | undefined)?.seq ?? 0);
    const request: CollaborationRequest = {
      id: newId('collab'),
      requesterTaskId: input.requesterTaskId,
      targetTaskId: input.targetTaskId,
      targetRole: input.targetRole ?? 'do',
      action: input.action,
      status: 'pending',
      afterSeq,
      createdAt: now,
      updatedAt: now,
    };
    (await this.db.prepare(`INSERT INTO collaboration_requests
      (id, requesterTaskId, targetTaskId, targetRole, action, status, afterSeq, createdAt, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      request.id, request.requesterTaskId, request.targetTaskId, request.targetRole,
      request.action, request.status, request.afterSeq, request.createdAt, request.updatedAt,
    ));
    return request;
  
    });
  }

  async getCollaborationRequest(id: string): Promise<CollaborationRequest | undefined> {
    const row = (await this.db.prepare('SELECT * FROM collaboration_requests WHERE id=?').get(id)) as any;
    return row ? this.collaborationRequestFromRow(row) : undefined;
  }

  async listCollaborationRequests(input: {
    requesterTaskId?: string;
    targetTaskId?: string;
    status?: CollaborationRequestStatus;
    unnotified?: boolean;
  } = {}): Promise<CollaborationRequest[]> {
    const clauses: string[] = [];
    const args: any[] = [];
    if (input.requesterTaskId) { clauses.push('requesterTaskId=?'); args.push(input.requesterTaskId); }
    if (input.targetTaskId) { clauses.push('targetTaskId=?'); args.push(input.targetTaskId); }
    if (input.status) { clauses.push('status=?'); args.push(input.status); }
    if (input.unnotified) clauses.push("status!='pending' AND notifiedAt IS NULL");
    const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
    return ((await this.db.prepare(`SELECT * FROM collaboration_requests${where} ORDER BY createdAt, id`).all(...args)) as any[])
      .map((row) => this.collaborationRequestFromRow(row));
  }

  async settleCollaborationRequests(
    targetTaskId: string,
    status: Exclude<CollaborationRequestStatus, 'pending'>,
    result: Record<string, unknown>,
    eventSeq?: number,
  ): Promise<CollaborationRequest[]> {
    return this.db.transaction(async () => {

    const pending = (await this.listCollaborationRequests({ targetTaskId, status: 'pending' }))
      .filter((request) => eventSeq === undefined || eventSeq > request.afterSeq);
    if (!pending.length) return [];
    const now = Date.now();
    const update = this.db.prepare(`UPDATE collaboration_requests
      SET status=?, result=?, updatedAt=?, settledAt=?
      WHERE id=? AND status='pending'`);
    const settled: CollaborationRequest[] = [];
    (await this.db.exec('BEGIN IMMEDIATE'));
    try {
      for (const request of pending) {
        const changed = (await update.run(status, JSON.stringify(result), now, now, request.id)).changes;
        if (changed) settled.push({ ...request, status, result, updatedAt: now, settledAt: now });
      }
      (await this.db.exec('COMMIT'));
    } catch (error) {
      (await this.db.exec('ROLLBACK'));
      throw error;
    }
    return settled;
  
    });
  }

  async settleCollaborationRequest(
    id: string,
    status: Exclude<CollaborationRequestStatus, 'pending'>,
    result: Record<string, unknown>,
  ): Promise<CollaborationRequest | undefined> {
    return this.db.transaction(async () => {

    const request = (await this.getCollaborationRequest(id));
    if (!request || request.status !== 'pending') return undefined;
    const now = Date.now();
    const changed = (await this.db.prepare(`UPDATE collaboration_requests
      SET status=?, result=?, updatedAt=?, settledAt=?
      WHERE id=? AND status='pending'`).run(status, JSON.stringify(result), now, now, id)).changes;
    return changed ? { ...request, status, result, updatedAt: now, settledAt: now } : undefined;
  
    });
  }

  async markCollaborationRequestNotified(id: string): Promise<void> {
    return this.db.transaction(async () => {

    (await this.db.prepare("UPDATE collaboration_requests SET notifiedAt=?, updatedAt=? WHERE id=? AND status!='pending'")
      .run(Date.now(), Date.now(), id));
  
    });
  }

  async deleteCollaborationRequest(id: string): Promise<void> {
    return this.db.transaction(async () => {

    (await this.db.prepare('DELETE FROM collaboration_requests WHERE id=?').run(id));
  
    });
  }

  private collaborationRequestFromRow(row: any): CollaborationRequest {
    return {
      id: String(row.id),
      requesterTaskId: String(row.requesterTaskId),
      targetTaskId: String(row.targetTaskId),
      targetRole: String(row.targetRole),
      action: row.action as CollaborationRequest['action'],
      status: row.status as CollaborationRequestStatus,
      afterSeq: Number(row.afterSeq),
      createdAt: Number(row.createdAt),
      updatedAt: Number(row.updatedAt),
      ...(row.settledAt == null ? {} : { settledAt: Number(row.settledAt) }),
      ...(row.result == null ? {} : { result: JSON.parse(String(row.result)) as Record<string, unknown> }),
      ...(row.notifiedAt == null ? {} : { notifiedAt: Number(row.notifiedAt) }),
    };
  }

  async appendEvent(ev: KarmaxEvent): Promise<number> {
    return this.db.transaction(async () => {

    // The event row and its inbox/delivery materialization are one write: a
    // failure inside `materializeInbox` after the insert would leave an event
    // whose caller sees an exception, retries, and appends it twice.
    const nested = this.db.inTransaction();
    if (!nested) (await this.db.exec('BEGIN IMMEDIATE'));
    try {
      // A task's events append under its row, so they commit in seq order and
      // its inbox (one actionable row per user) is rewritten one event at a time.
      (await this.lockTask(ev.taskId));
      const info = (await this.db
        .prepare('INSERT INTO events (taskId, type, ts, payload, origin) VALUES (?, ?, ?, ?, ?)')
        .run(ev.taskId, ev.type, ev.ts, jsonText(ev.payload), PROCESS_EVENT_ORIGIN));
      const seq = Number(info.lastInsertRowid);
      if (ev.type === 'view.updated' && ev.payload.status === 'done')
        (await this.db.prepare('UPDATE tasks SET completedAt=? WHERE id=? AND completedAt IS NULL').run(ev.ts, ev.taskId));
      (await this.materializeInbox(seq, ev));
      for (const listener of this.recordedEventListeners) this.db.afterCommit(() => listener({ ...ev, seq }));
      if (!nested) (await this.db.exec('COMMIT'));
      return seq;
    } catch (error) {
      if (!nested) (await this.db.exec('ROLLBACK'));
      throw error;
    }
  
    });
  }

  /** Streamed text is the whole text so far of the block being generated, so an
   *  agent's publication supersedes its previous one. Keeping only the latest
   *  makes a streamed message O(its length) in one row per agent (#396 review
   *  item 2); the new row still gets a fresh seq for incremental readers. */
  async appendLiveOutput(ev: KarmaxEvent): Promise<number> {
    return this.db.transaction(async () => {
      (await this.lockTask(ev.taskId));
      (await this.db.prepare(`DELETE FROM events WHERE type = 'agent.output' AND taskId = ?
        AND json_extract(payload, '$.source') = 'assistant' AND json_extract(payload, '$.role') = ?`)
        .run(ev.taskId, String((ev.payload as { role?: unknown }).role ?? '')));
      return this.appendEvent(ev);
    });
  }

  /** Append only while the task exists, atomically with that check, so work
   *  that outlives an undone creation leaves no orphan event. */
  async appendEventIfTaskExists(ev: KarmaxEvent): Promise<number | undefined> {
    return this.db.transaction(async () => {
      (await this.lockTask(ev.taskId));
      if (!(await this.db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(ev.taskId))) return undefined;
      return this.appendEvent(ev);
    });
  }

  /** The highest seq at and below which every event is final: no open
   * transaction can still commit one. PostgreSQL hands a seq out at insert,
   * so a lower one can commit after a higher one; every `seq > cursor` reader
   * reads only up to here, and a cursor never passes an event that is still
   * to come. (`karmax_seq` registers each seq until its transaction ends;
   * `karmax_seq_watermark` reads them.) -1 while an allocation is
   * mid-registration: nothing new is visible yet. SQLite commits in seq order. */
  async eventWatermark(): Promise<number> { return this.seqWatermark('events'); }

  /** The file activity log after `cursor`, in the order it was committed (wiki planned/files-drive P4-2: sync clients). */
  async fileActivityFeed(projectId: string, cursor: FeedCursor, limit: number) {
    const final = await this.seqWatermark('file_activity_batches');
    if (final < 0) return { rows: [], next: cursor, more: false };
    return activityFeed(this.db, projectId, cursor, limit, final);
  }

  /** Where a new reader of the file activity log starts: the newest committed batch (0: none yet). */
  async fileActivityHead(): Promise<number> {
    const final = await this.seqWatermark('file_activity_batches');
    if (final < 0) throw new Error('The file activity log is busy: try again.');
    return activityHead(this.db, final);
  }

  /** Whether the file activity log holds a change of `place` at or under `path` after `seq` (a sync client's folder delete). */
  async fileActivityChangedUnder(projectId: string, place: string, path: string, seq: number): Promise<boolean> {
    return changedUnder(this.db, projectId, place, path, seq);
  }

  /** Where a version's rows sit in the file activity log (their seq), if it logged any. */
  async fileActivityVersionSeq(projectId: string, place: string, version: string): Promise<number | undefined> {
    return versionSeq(this.db, projectId, place, version);
  }

  /** Which of a place's `versions` the file activity log holds. */
  async fileActivityLogged(projectId: string, place: string, versions: readonly string[]): Promise<Set<string>> {
    return loggedVersions(this.db, projectId, place, versions);
  }

  /** The same watermark for a table whose rows are paged by `seq > cursor`. */
  private async seqWatermark(table: keyof typeof SEQ_KEYS): Promise<number> {
    if (this.db.dialect !== 'postgres') return Number.MAX_SAFE_INTEGER;
    const row = (await this.db.prepare('SELECT karmax_seq_watermark(?, ?) AS w').get(table, SEQ_KEYS[table])) as { w: number | null } | undefined;
    return row?.w == null ? -1 : Number(row.w);
  }

  async eventsSince(taskId: string, seq: number, limit?: number, excludeTiming = false): Promise<(KarmaxEvent & { seq: number })[]> {
    const final = await this.eventWatermark();
    // Initial task-page loads ask for the newest bounded window. Do the bound in
    // SQLite: materializing every historical event and slicing in JS is precisely
    // the allocation spike this API is meant to avoid. Incremental consumers omit
    // `limit` and retain the original "everything after cursor" contract.
    if (limit && limit > 0) {
      // Streamed text never counts against the bound; each agent's latest
      // partial rides along so a page opened mid-stream still shows it.
      const rows = (await this.db
        .prepare(`SELECT * FROM events WHERE taskId = ? AND seq > ? AND seq <= ? AND type != 'agent.output' ${excludeTiming ? "AND type != 'timing'" : ''} ORDER BY seq DESC LIMIT ?`)
        .all(taskId, seq, final, limit)) as any[];
      rows.push(...(await this.latestAgentOutput(taskId, seq, final)));
      rows.sort((a, b) => Number(a.seq) - Number(b.seq));
      return rows.map((r) => ({ seq: r.seq, type: r.type, taskId: r.taskId, ts: r.ts, payload: JSON.parse(r.payload) }));
    }
    return ((await this.db.prepare(`SELECT * FROM events WHERE taskId = ? AND seq > ? AND seq <= ? ${excludeTiming ? "AND type != 'timing'" : ''} ORDER BY seq`).all(taskId, seq, final)) as any[])
      .map((r) => ({ seq: r.seq, type: r.type, taskId: r.taskId, ts: r.ts, payload: JSON.parse(r.payload) }));
  }

  /** Each agent's latest streamed text. */
  private async latestAgentOutput(taskId: string, after: number, final: number): Promise<EventRow[]> {
    return (await this.db.prepare(`SELECT * FROM events WHERE seq IN (SELECT MAX(seq) FROM events
      WHERE type = 'agent.output' AND taskId = ? AND seq > ? AND seq <= ? AND json_extract(payload, '$.source') = 'assistant'
      GROUP BY json_extract(payload, '$.role'))`).all(taskId, after, final)) as EventRow[];
  }

  async hasMergedTaskEvent(taskId: string): Promise<boolean> {
    return !!(await this.db.prepare(`SELECT 1 FROM events WHERE taskId=? AND type='merge.result'
      AND LOWER(CAST(json_extract(payload, '$.merged') AS TEXT)) IN ('true', '1') LIMIT 1`).get(taskId));
  }

  /** Sparse durable annotations should not disappear merely because a task has
   *  more live activity rows than the UI's bounded event window. */
  async eventsOfType(taskId: string, type: string | readonly string[], afterSeq = 0): Promise<(KarmaxEvent & { seq: number })[]> {
    const types = typeof type === 'string' ? [type] : [...type];
    return ((await this.db.prepare(`SELECT * FROM events WHERE taskId = ? AND type IN (${types.map(() => '?').join(', ')}) AND seq > ? AND seq <= ? ORDER BY seq`)
      .all(taskId, ...types, afterSeq, await this.eventWatermark())) as any[])
      .map((r) => ({ seq: r.seq, type: r.type, taskId: r.taskId, ts: r.ts, payload: JSON.parse(r.payload) }));
  }

  /** What a conversation is drawn from besides its agents' steps, oldest first:
   *  the newest `limit` messages and explanations, up to time `untilTs`; without
   *  it, for a page of the live task, also its recent waits, each agent's latest
   *  streamed text and the save in flight. */
  async conversationEvents(taskId: string, limit: number, untilTs?: number): Promise<(KarmaxEvent & { seq: number })[]> {
    const final = await this.eventWatermark();
    // `+seq` keeps either database from walking the task's whole log backwards
    // for the few events of these types: it reads those, and sorts them.
    const rows = (await this.db.prepare(`SELECT * FROM events WHERE taskId = ? AND type IN ('conversation.message', 'conversation.explanation')
      AND seq <= ? ${untilTs === undefined ? '' : 'AND ts <= ?'} ORDER BY +seq DESC LIMIT ?`)
      .all(taskId, final, ...(untilTs === undefined ? [] : [untilTs]), limit)) as EventRow[];
    if (untilTs === undefined) {
      rows.push(...(await this.latestAgentOutput(taskId, 0, final)));
      const recent = (await this.db.prepare(`SELECT * FROM (SELECT * FROM events WHERE taskId = ? AND seq <= ? ORDER BY seq DESC LIMIT 1000) AS newest
        WHERE type IN ('view.updated', 'staging.progress') ORDER BY seq DESC`).all(taskId, final)) as EventRow[];
      rows.push(...recent.filter((row) => row.type === 'view.updated').slice(0, limit));
      rows.push(...recent.filter((row) => row.type === 'staging.progress').slice(0, 1));
    }
    rows.sort((a, b) => Number(a.seq) - Number(b.seq));
    return rows.map(storedEvent);
  }

  /** The `limit + 1` steps of a task that changed most recently, the unfinished
   *  ones of their turns, and those turns: one statement, so one moment. */
  async newestSteps(taskId: string, limit: number): Promise<{ newest: AgentStep[]; unfinished: AgentStep[]; turns: StepTurn[] }> {
    await this.countBeforeRead(taskId);
    const rows = (await this.db.prepare(`WITH newest AS (SELECT * FROM agent_steps WHERE taskId = ? ORDER BY last DESC LIMIT ?)
      SELECT s.*, t.first AS t_first, t.last AS t_last, t.startedAt AS t_started, t.endedAt AS t_ended, t.steps AS t_steps,
        t.role AS t_role, t.participant AS t_participant
      FROM (SELECT * FROM newest UNION ALL
        SELECT * FROM agent_steps WHERE taskId = ? AND open = 1 AND turn <> '' AND turn IN (SELECT turn FROM newest)
          AND last < (SELECT MIN(last) FROM newest)) AS s
      LEFT JOIN agent_turns t ON t.taskId = s.taskId AND t.turn = s.turn ORDER BY s.last DESC`)
      .all(taskId, limit + 1, taskId)) as Record<string, string | number | null>[];
    const turns = new Map(rows.filter((r) => r.t_steps != null).map((r) => [String(r.turn), turnOf({ turn: r.turn!, first: r.t_first!,
      last: r.t_last!, startedAt: r.t_started!, endedAt: r.t_ended!, steps: r.t_steps!, role: r.t_role!, participant: r.t_participant! })]));
    const steps = rows.map(stepOf);
    return { newest: steps.slice(0, limit + 1), unfinished: steps.slice(limit + 1), turns: [...turns.values()] };
  }

  /** The `limit + 1` newest steps of one turn whose latest event is before `before`. */
  async stepsOfTurn(taskId: string, turn: string, limit: number, before = Number.MAX_SAFE_INTEGER): Promise<AgentStep[]> {
    await this.countBeforeRead(taskId);
    // From the turn's own end: the steps of later turns are not walked.
    const whole = (await this.db.prepare('SELECT first, last FROM agent_turns WHERE taskId = ? AND turn = ?').get(taskId, turn)) as
      { first: number; last: number } | undefined;
    if (!whole) return [];
    return ((await this.db.prepare(`SELECT * FROM agent_steps WHERE taskId = ? AND turn = ? AND last >= ? AND last <= ?
      ORDER BY last DESC LIMIT ?`).all(taskId, turn, Number(whole.first), Math.min(Number(whole.last), before - 1), limit + 1)) as
      Record<string, string | number | null>[]).map(stepOf);
  }

  /** The newest `limit` turns that began by time `startedBy`, newest first. */
  async agentTurns(taskId: string, limit: number, startedBy = Number.MAX_SAFE_INTEGER): Promise<StepTurn[]> {
    await this.countBeforeRead(taskId);
    return ((await this.db.prepare('SELECT * FROM agent_turns WHERE taskId = ? AND startedAt <= ? ORDER BY startedAt DESC LIMIT ?')
      .all(taskId, startedBy, limit)) as Record<string, string | number | null>[]).map(turnOf);
  }

  /** The newest `limit` turns that overlap the time from `from` to `to`, newest
   * first: those begun in it, and the one begun before it still going at
   * `from` (an agent's turns follow one another). A page showing messages
   * from far back reads these for them, not every turn since (wiki
   * features/bookmarks). Both reads walk idx_agent_turns_started. */
  async agentTurnsBetween(taskId: string, from: number, to: number, limit: number): Promise<StepTurn[]> {
    await this.countBeforeRead(taskId);
    type Rows = Record<string, string | number | null>[];
    const begun = ((await this.db.prepare('SELECT * FROM agent_turns WHERE taskId = ? AND startedAt >= ? AND startedAt <= ? ORDER BY startedAt DESC LIMIT ?')
      .all(taskId, from, to, limit)) as Rows).map(turnOf);
    if (begun.length >= limit) return begun;
    // Several may have begun at once just before it; a few is plenty.
    const going = ((await this.db.prepare('SELECT * FROM agent_turns WHERE taskId = ? AND startedAt < ? ORDER BY startedAt DESC LIMIT 3')
      .all(taskId, from)) as Rows).map(turnOf).filter((turn) => turn.endedAt >= from);
    return [...begun, ...going].slice(0, limit);
  }

  /** `newestSteps` as it stood at time `untilTs` (of the agent in `role`, if
   *  given), with every turn begun by then: what a fork began with. */
  async newestStepsUntil(taskId: string, limit: number, untilTs: number, role?: string):
    Promise<{ newest: AgentStep[]; unfinished: AgentStep[]; turns: StepTurn[] }> {
    await this.countBeforeRead(taskId);
    type Rows = Record<string, string | number | null>[];
    const mine = role === undefined ? '' : 'AND role = ?', who = role === undefined ? [] : [role];
    const begun = ((await this.db.prepare(`SELECT * FROM agent_turns WHERE taskId = ? AND startedAt <= ? ${mine} ORDER BY startedAt`)
      .all(taskId, untilTs, ...who)) as Rows).map(turnOf);
    // A turn that went on past that time is counted again from its own events
    // up to it, its every bound with them: events are not in time order (one
    // can be appended with a ts of its own), so the turn's first event may be
    // one written after that time.
    const cut: AgentStep[] = [];
    const turns: StepTurn[] = [];
    for (const turn of begun) {
      if (turn.endedAt <= untilTs) { turns.push(turn); continue; }
      const steps = ((await this.db.prepare(`SELECT * FROM (${countSteps(this.db.dialect, 'AND seq >= ? AND seq <= ? AND ts <= ?')}) AS found
        WHERE turn = ?`).all(taskId, turn.first, turn.last, untilTs, turn.turn)) as Rows).map(stepOf);
      cut.push(...steps);
      if (steps.length) turns.push({ ...turn, first: Math.min(...steps.map((step) => step.first)), last: Math.max(...steps.map((step) => step.last)),
        startedAt: Math.min(...steps.map((step) => step.startedAt)), endedAt: Math.max(...steps.map((step) => step.endedAt)), steps: steps.length });
    }
    // Its other steps, newest first, from where the next turn began: not
    // through all that the task has done since.
    const next = (await this.db.prepare('SELECT first FROM agent_turns WHERE taskId = ? AND startedAt > ? ORDER BY startedAt LIMIT 1')
      .get(taskId, untilTs)) as { first: number } | undefined;
    const top = next ? Math.max(Number(next.first), ...begun.map((turn) => turn.last)) : Number.MAX_SAFE_INTEGER;
    const again = new Set(cut.map((step) => step.turn));
    const not = again.size ? `AND turn NOT IN (${[...again].map(() => '?').join(', ')})` : '';
    const whole = ((await this.db.prepare(`SELECT * FROM agent_steps WHERE taskId = ? AND last <= ? AND endedAt <= ? ${mine} ${not}
      ORDER BY last DESC LIMIT ?`).all(taskId, top, untilTs, ...who, ...again, limit + 1)) as Rows).map(stepOf);
    const all = [...cut, ...whole].sort((a, b) => b.last - a.last);
    const newest = all.slice(0, limit + 1);
    const read = [...new Set(newest.flatMap((step) => step.turn ?? []))].filter((turn) => !again.has(turn));
    const open = read.length ? ((await this.db.prepare(`SELECT * FROM agent_steps WHERE taskId = ? AND open = 1
      AND turn IN (${read.map(() => '?').join(', ')}) AND endedAt <= ?`).all(taskId, ...read, untilTs)) as Rows).map(stepOf) : [];
    return { newest, unfinished: [...cut.filter((step) => step.open), ...open], turns };
  }

  /** Summaries are what a page reads in place of the task's events: one that
   *  cannot be counted is reported, and the page shows what is kept rather
   *  than failing (tavya-error 109153baee9d0eb3: a step key the B-tree refused
   *  failed GET /api/tasks/:id/events, and with it the task's Chat). */
  private async countBeforeRead(taskId: string): Promise<void> {
    try { await this.countStepsIfPending(taskId); }
    catch (error) { reportError({ kind: 'sweep', error, where: 'agent step summaries', taskId }); }
  }

  /** Count a task's steps from its events if its summaries may not match them.
   *  Returns whether they might not have. */
  async countStepsIfPending(taskId: string): Promise<boolean> {
    const pending = () => this.db.prepare('SELECT 1 FROM agent_steps_pending WHERE taskId = ?').get(taskId);
    if (!(await pending())) return false;
    return this.db.transaction(async () => {
      // No event of the task is written meanwhile, and no one else counts it.
      (await this.lockTask(taskId));
      if (!(await pending())) return false;
      (await this.db.prepare('DELETE FROM agent_steps WHERE taskId = ?').run(taskId));
      (await this.db.prepare('DELETE FROM agent_turns WHERE taskId = ?').run(taskId));
      // A page of events per statement, each well within its time limit.
      const page = this.db.prepare(`SELECT MAX(seq) AS seq FROM (SELECT seq FROM events WHERE taskId = ? AND type = 'agent.activity'
        AND seq > ? ORDER BY seq LIMIT ${Store.COUNT_STEPS_PAGE}) AS page`);
      for (let from = 0; ;) {
        const to = ((await page.get(taskId, from)) as { seq: number | null }).seq;
        if (to == null) break;
        (await this.db.prepare(mergeCountedSteps(this.db.dialect, 'AND seq > ? AND seq <= ?')).run(taskId, from, Number(to)));
        from = Number(to);
      }
      (await this.db.prepare(countTurns()).run(taskId));
      (await this.db.prepare('DELETE FROM agent_steps_pending WHERE taskId = ?').run(taskId));
      return true;
    });
  }
  static COUNT_STEPS_PAGE = 10_000;

  /** Count every pending task, one transaction each, pausing between them so a
   *  large installation's first boot goes on serving. A task that fails stays
   *  pending, and the rest are still counted. */
  async countPendingSteps({ pauseMs = 20, signal }: { pauseMs?: number; signal?: AbortSignal } = {}): Promise<{ counted: number; failed: string[] }> {
    let counted = 0, after = '';
    const failed: string[] = [];
    while (!signal?.aborted) {
      const next = (await this.db.prepare('SELECT taskId FROM agent_steps_pending WHERE taskId > ? ORDER BY taskId LIMIT 1').get(after)) as
        { taskId: string } | undefined;
      if (!next) break;
      after = next.taskId;
      try { if (await this.countStepsIfPending(after)) counted++; }
      catch (error) {
        failed.push(`${after}: ${error instanceof Error ? error.message : String(error)}`);
        reportError({ kind: 'sweep', error, where: 'agent step summaries', taskId: after });
      }
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
    return { counted, failed };
  }

  /** Delete events, and count again the turns they were in. */
  private async deleteEventsOfTask(taskId: string, events: { seq: number; turn?: string }[]): Promise<number> {
    return this.db.transaction(async () => {
      (await this.lockTask(taskId));
      const pending = await this.db.prepare('SELECT 1 FROM agent_steps_pending WHERE taskId = ?').get(taskId);
      let deleted = 0;
      for (let i = 0; i < events.length; i += 500) {
        const some = events.slice(i, i + 500).map((event) => event.seq);
        deleted += Number((await this.db.prepare(`DELETE FROM events WHERE taskId = ? AND seq IN (${some.map(() => '?').join(', ')})`)
          .run(taskId, ...some)).changes);
      }
      // A step indexed under an event that aged out goes with it.
      (await forgetHistorySteps(this, taskId, events.map((event) => event.seq)));
      // Deleting marked the task pending. It is not, once its turns match
      // again; one that was already stays so, and is counted whole.
      if (pending || !events.some((event) => event.turn !== undefined)) return deleted;
      const alone = events.filter((event) => event.turn === '').map((event) => String(event.seq));
      for (let i = 0; i < alone.length; i += 500) {
        const some = alone.slice(i, i + 500);
        (await this.db.prepare(`DELETE FROM agent_steps WHERE taskId = ? AND turn = '' AND step IN (${some.map(() => '?').join(', ')})`)
          .run(taskId, ...some));
      }
      for (const turn of new Set(events.flatMap((event) => event.turn || []))) {
        const was = (await this.db.prepare('SELECT first, last FROM agent_turns WHERE taskId = ? AND turn = ?').get(taskId, turn)) as
          { first: number; last: number } | undefined;
        (await this.db.prepare('DELETE FROM agent_steps WHERE taskId = ? AND turn = ?').run(taskId, turn));
        (await this.db.prepare('DELETE FROM agent_turns WHERE taskId = ? AND turn = ?').run(taskId, turn));
        if (!was) continue;
        (await this.db.prepare(`INSERT INTO agent_steps SELECT * FROM (${countSteps(this.db.dialect, 'AND seq >= ? AND seq <= ?')}) AS found
          WHERE turn = ?`).run(taskId, Number(was.first), Number(was.last), turn));
        (await this.db.prepare(countTurns('AND turn = ?')).run(taskId, turn));
      }
      (await this.db.prepare('DELETE FROM agent_steps_pending WHERE taskId = ?').run(taskId));
      return deleted;
    });
  }

  /** A task's events with these sequence numbers, in order. */
  async eventsBySeq(taskId: string, seqs: number[]): Promise<(KarmaxEvent & { seq: number })[]> {
    const rows: EventRow[] = [];
    for (let i = 0; i < seqs.length; i += 500) {
      const some = seqs.slice(i, i + 500);
      rows.push(...(await this.db.prepare(`SELECT * FROM events WHERE taskId = ? AND seq IN (${some.map(() => '?').join(', ')}) ORDER BY seq`)
        .all(taskId, ...some)) as EventRow[]);
    }
    return rows.map(storedEvent);
  }

  /** Read only the sparse evidence a consumer needs, preserving revocation order. */
  async eventsOfTypes(taskId: string, types: string[]): Promise<(KarmaxEvent & { seq: number })[]> {
    if (!types.length) return [];
    return ((await this.db.prepare(`SELECT * FROM events WHERE taskId = ? AND type IN (${types.map(() => '?').join(',')}) ORDER BY seq`)
      .all(taskId, ...types)) as any[])
      .map(r => ({ seq: r.seq, type: r.type, taskId: r.taskId, ts: r.ts, payload: JSON.parse(r.payload) }));
  }

  async eventBySeq(taskId: string, seq: number): Promise<(KarmaxEvent & { seq: number }) | undefined> {
    const row = (await this.db.prepare('SELECT * FROM events WHERE taskId = ? AND seq = ?').get(taskId, seq)) as any;
    return row ? { seq: row.seq, type: row.type, taskId: row.taskId, ts: row.ts, payload: JSON.parse(row.payload) } : undefined;
  }

  /** Record a change notice `origin` published, for the other gateways (`ChangeNoticeRelay`). */
  async appendChangeNotice(origin: string, notice: string, now = Date.now()): Promise<void> {
    await this.db.prepare('INSERT INTO change_notices (origin, notice, at) VALUES (?, ?, ?)').run(origin, notice, now);
  }
  /** The newest change notice's number (0 when none). */
  async latestChangeNoticeSeq(): Promise<number> {
    return Number(((await this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM change_notices').get()) as { seq?: number } | undefined)?.seq ?? 0);
  }
  /** Change notices after `seq`, oldest first. */
  async changeNoticesAfter(seq: number, limit = 500): Promise<{ seq: number; origin: string; notice: string }[]> {
    return (await this.db.prepare('SELECT seq, origin, notice FROM change_notices WHERE seq > ? ORDER BY seq LIMIT ?').all(seq, limit) as
      { seq: number; origin: string; notice: string }[]).map((row) => ({ ...row, seq: Number(row.seq) }));
  }
  /** Forget change notices older than `before`: they are hints, not history. */
  async pruneChangeNotices(before: number): Promise<number> {
    return Number((await this.db.prepare('DELETE FROM change_notices WHERE at < ?').run(before)).changes ?? 0);
  }

  /** Current durable event cursor without materializing or parsing the event
   * log: the newest final event, so a reader starting here misses nothing. */
  async latestEventSeq(): Promise<number> {
    const final = await this.eventWatermark();
    return Number(((await this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM events WHERE seq <= ?').get(Math.max(final, 0))) as
      { seq?: number } | undefined)?.seq ?? 0);
  }

  async allEventsSince(seq: number, limit?: number, excludeTiming = false): Promise<(KarmaxEvent & { seq: number })[]> {
    const final = await this.eventWatermark();
    // Bound the read in SQL. Callers that want "the last N" would otherwise
    // materialize the ENTIRE append-only table before slicing — the events table
    // is the largest in the DB, so that is the dominant read-path allocation.
    // Grab the newest N (DESC + LIMIT), then return ascending as before.
    // The bounded window is the Activity feed's, which never shows streamed text.
    if (limit && limit > 0) {
      const rows = (await this.db
        .prepare(`SELECT * FROM events WHERE seq > ? AND seq <= ? AND type != 'agent.output' ${excludeTiming ? "AND type != 'timing'" : ''} ORDER BY seq DESC LIMIT ?`)
        .all(seq, final, limit)) as any[];
      rows.reverse();
      return rows.map((r) => ({ seq: r.seq, type: r.type, taskId: r.taskId, ts: r.ts, payload: JSON.parse(r.payload) }));
    }
    return ((await this.db.prepare(`SELECT * FROM events WHERE seq > ? AND seq <= ? ${excludeTiming ? "AND type != 'timing'" : ''} ORDER BY seq`).all(seq, final)) as any[]).map(
      (r) => ({ seq: r.seq, type: r.type, taskId: r.taskId, ts: r.ts, payload: JSON.parse(r.payload) }),
    );
  }

  /** Oldest bounded page after a cursor, for lossless forward consumers. */
  async nextEventsSince(seq: number, limit: number): Promise<(KarmaxEvent & { seq: number })[]> {
    const rows = await this.readRows<any>('SELECT * FROM events WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ?',
      [seq, await this.eventWatermark(), limit]);
    return rows.map((r) => ({ seq: r.seq, type: r.type, taskId: r.taskId, ts: r.ts, payload: JSON.parse(r.payload) }));
  }

  /**
   * What a live socket missed (wiki features/live-updates § Catching up): the
   * events after `after`, up to `upTo` (a cursor already behind the watermark),
   * of tasks in these organizations (or of every task), oldest first and at
   * most `limit`. Streamed text and timing are
   * left out: each supersedes the last, and a page rebuilds them.
   */
  async replayEvents(after: number, upTo: number, organizations: readonly string[] | 'all', limit: number): Promise<(KarmaxEvent & { seq: number })[]> {
    if (organizations !== 'all' && !organizations.length) return [];
    const scope = organizations === 'all' ? ''
      : `AND COALESCE(p.organizationId, 'org_personal') IN (${organizations.map(() => '?').join(',')})`;
    const rows = await this.readRows<any>(
      `SELECT e.seq, e.taskId, e.type, e.ts, e.payload FROM events e
       ${organizations === 'all' ? '' : 'JOIN tasks t ON t.id=e.taskId LEFT JOIN projects p ON p.id=t.projectId'}
       WHERE e.seq > ? AND e.seq <= ? AND e.type NOT IN ('agent.output', 'timing') ${scope}
       ORDER BY e.seq LIMIT ?`,
      [after, upTo, ...(organizations === 'all' ? [] : organizations), limit]);
    return rows.map((r) => ({ seq: Number(r.seq), type: r.type, taskId: r.taskId, ts: Number(r.ts), payload: JSON.parse(r.payload) }));
  }

  /** Advance across local rows too, but only decode/deliver foreign events.
   * Local publishers already emit on this process's bus. Origin is transport
   * metadata and is deliberately absent from public event representations. */
  async nextForeignEventPage(seq: number, limit = 128): Promise<{
    cursor: number; scanned: number; seqs: number[]; events: Array<KarmaxEvent & { seq: number }>;
  }> {
    const rows = await this.readRows<any>('SELECT * FROM events WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ?',
      [seq, await this.eventWatermark(), Math.max(1, Math.min(500, Math.floor(limit)))]);
    return { cursor: rows.length ? Number(rows[rows.length - 1].seq) : seq, scanned: rows.length, ...foreignRows(rows) };
  }

  /** Event routing needs ownership, never a conversation or reviewer expansion. */
  async taskProjectIds(taskIds: readonly string[]): Promise<Map<string, string>> {
    return new Map([...(await this.taskEventRoutes(taskIds))].map(([id, route]) => [id, route.projectId]));
  }

  /** Each task's project, and whether it is an attempt other than its intent's
   *  principal: task lists show only principals, so live events say so (RQ-3). */
  /** Each task's project and organization, for routing its events (gateway fan-out). */
  async taskEventRoutes(taskIds: readonly string[]): Promise<Map<string, { projectId: string; organizationId: string; siblingAttempt: boolean }>> {
    const result = new Map<string, { projectId: string; organizationId: string; siblingAttempt: boolean }>();
    const ids = [...new Set(taskIds)];
    for (let offset = 0; offset < ids.length; offset += 500) {
      const batch = ids.slice(offset, offset + 500);
      const rows = await this.readRows<{ id: string; projectId: string; organizationId: string | null; principalAttemptId: string | null }>(
        `SELECT t.id, t.projectId, COALESCE(p.organizationId, 'org_personal') AS organizationId, i.principalAttemptId
         FROM tasks t LEFT JOIN task_intents i ON i.id=t.intentId LEFT JOIN projects p ON p.id=t.projectId
         WHERE t.id IN (${batch.map(() => '?').join(',')})`, batch);
      for (const row of rows) result.set(row.id, { projectId: row.projectId, organizationId: row.organizationId ?? 'org_personal',
        siblingAttempt: !!row.principalAttemptId && row.principalAttemptId !== row.id });
    }
    return result;
  }

  /** Retention: drop a task's high-volume live-output rows once it's done. The
   *  full agent text survives in the task's saved view/transcripts (saveView);
   *  these per-chunk `agent.output` rows are the biggest driver of table growth
   *  and are only useful for the live stream while the task runs. */
  async pruneAgentOutput(taskId: string): Promise<number> {
    return this.db.transaction(async () => {

    const info = (await this.db
      .prepare("DELETE FROM events WHERE taskId = ? AND type = 'agent.output'")
      .run(taskId));
    return Number(info.changes);
  
    });
  }

  // ─── Settings (per-scope × workflow parameter values; SPEC §10.4) ────────────

  /** scopeKey = 'global' or a projectId. Returns the stored field-value map (or undefined). */
  async getSettings(scopeKey: string, workflow: string): Promise<Record<string, unknown> | undefined> {
    const r = (await this.db.prepare('SELECT json FROM settings WHERE scopeKey = ? AND workflow = ?').get(scopeKey, workflow)) as any;
    return r ? (JSON.parse(r.json) as Record<string, unknown>) : undefined;
  }

  /** The settings-owned fields of a project config write (SETTINGS_OWNED_PROJECT_CONFIG),
   * into the project's shared row: a value sets the project's own, null removes it.
   * A project's first row starts from what its config showed in Task defaults
   * (legacyTaskDefaults), so the write changes only the fields it names. */
  private async writeSettingsOwnedConfig(projectId: string, owned: Partial<Record<SettingsOwnedProjectConfig, unknown>>,
    config?: ProjectConfig): Promise<void> {
    const entries = Object.entries(owned) as Array<[SettingsOwnedProjectConfig, unknown]>;
    if (!entries.length) return;
    const values = entries.map(([key, value]) => [key, settingsOwnedConfigValue(key, value)] as const);
    return this.db.transaction(async () => {
      const common = (await this.getSettings(projectId, COMMON_SETTINGS_WORKFLOW));
      // Seeded from the config as this write leaves it, so a base set together with them is kept.
      const seed = common || (await this.getSettings(projectId, 'software-dev')) ? undefined
        : config ?? (await this.getProject(projectId))?.config;
      const row = { ...(common ?? (seed ? legacyTaskDefaults(seed as Record<string, unknown>) : {})) };
      for (const [key, value] of values) {
        if (value === undefined) delete row[key];
        else row[key] = value;
      }
      (await this.setSettings(projectId, COMMON_SETTINGS_WORKFLOW, row));
    });
  }

  /** What an organization's projects inherit of the settings-owned Task
   * defaults: its shared row; the personal tenant, with no rows of its own,
   * the installation's old `global` one (as globalSettingsFor reads them). */
  private async inheritedTaskDefaults(organizationId: string): Promise<Record<string, unknown>> {
    const scope = `organization:${organizationId}`;
    const common = (await this.getSettings(scope, COMMON_SETTINGS_WORKFLOW));
    if (common || (await this.getSettings(scope, 'software-dev'))) return common ?? {};
    return organizationId === 'org_personal' ? ((await this.getSettings('global', COMMON_SETTINGS_WORKFLOW)) ?? {}) : {};
  }

  /** The settings-owned Task defaults a project's tasks get when they name none
   * (SETTINGS_OWNED_PROJECT_CONFIG): the project's own row value, else its
   * organization's; several branches falls back to its field default (on),
   * remote policy and landing authority stay absent for their readers'
   * defaults (remotePolicyOf, landingAuthorityOf, the hosted policy in
   * effectiveProjectConfig). Top-level tasks resolve the same layers
   * (resolveTaskParams), so Task defaults, new tasks, sub-tasks and landing agree. */
  async projectTaskDefaults(project: Project): Promise<Pick<ProjectConfig, SettingsOwnedProjectConfig>> {
    const own = (await this.getSettings(project.id, COMMON_SETTINGS_WORKFLOW)) ?? {};
    const inherited = (await this.inheritedTaskDefaults(project.organizationId ?? 'org_personal'));
    const set = (value: unknown) => value !== undefined && value !== null && value !== '';
    const pick = (key: SettingsOwnedProjectConfig) => set(own[key]) ? own[key] : set(inherited[key]) ? inherited[key] : undefined;
    const remote = pick('remote') as ProjectConfig['remote'];
    const landingAuthority = pick('landingAuthority') as ProjectConfig['landingAuthority'];
    return { multiPr: (pick('multiPr') as boolean | undefined) ?? true,
      ...(remote ? { remote } : {}), ...(landingAuthority ? { landingAuthority } : {}) };
  }

  /** A project as the project API shows it: its config with the settings-owned
   * fields the project itself has saved, read from its shared row — what a
   * config write of them changes. Absent, the project inherits. */
  async projectView(project: Project): Promise<Project> {
    return (await this.projectViews([project]))[0]!;
  }

  /** projectView of several projects, in one read of their shared rows. */
  async projectViews(projects: Project[]): Promise<Project[]> {
    const rows = new Map<string, Record<string, unknown>>();
    for (let index = 0; index < projects.length; index += 500) {
      const ids = projects.slice(index, index + 500).map((project) => project.id);
      const found = (await this.db.prepare(`SELECT scopeKey, json FROM settings WHERE workflow = ? AND scopeKey IN (${ids.map(() => '?').join(', ')})`)
        .all(COMMON_SETTINGS_WORKFLOW, ...ids)) as Array<{ scopeKey: string; json: string }>;
      for (const row of found) {
        try { rows.set(row.scopeKey, JSON.parse(row.json) as Record<string, unknown>); } catch { /* an unreadable row shows nothing */ }
      }
    }
    return projects.map((project) => {
      const row = rows.get(project.id) ?? {};
      const own = Object.fromEntries(SETTINGS_OWNED_PROJECT_CONFIG.filter((key) => row[key] !== undefined).map((key) => [key, row[key]]));
      return { ...project, config: { ...splitSettingsOwnedConfig(project.config as Record<string, unknown>).rest, ...own } as ProjectConfig };
    });
  }

  /** Changes only the fields `patch` names: a value sets one, null removes it
   * (the scope then inherits it); every other stored field stays as it was.
   * Shared fields named for a workflow row change in the shared row, where they
   * live (SHARED_SETTING_NAMES). One transaction under the row's lock, so two
   * saves of different fields at once both land; the result is checked as a
   * full save is (setSettings). */
  async patchSettings(scopeKey: string, workflow: string, patch: Record<string, unknown>): Promise<void> {
    return this.db.transaction(async () => {
      const { own, shared } = splitSharedSettings(workflow, patch);
      const parts = [[workflow, own], [COMMON_SETTINGS_WORKFLOW, shared]] as const;
      for (const [row, changes] of parts) {
        if (!Object.keys(changes).length) continue;
        (await this.db.lock(`settings:${scopeKey}:${row}`));
        const next = { ...(await this.getSettings(scopeKey, row)) };
        for (const [key, value] of Object.entries(changes)) {
          if (value === null || value === undefined) delete next[key];
          else next[key] = value;
        }
        (await this.setSettings(scopeKey, row, next));
      }
    });
  }

  async setSettings(scopeKey: string, workflow: string, requested: Record<string, unknown>) {
    return this.db.transaction(async () => {
    let values = requested; // per attempt: a retried transaction re-runs this callback

    if (workflow === 'vault') {
      const grants = values.credentialGrants;
      if (grants !== undefined && (!Array.isArray(grants) || grants.length > 500
        || grants.some(grant => typeof grant !== 'string' || !/^use-credential:item:[a-zA-Z0-9_-]+$/.test(grant))
        || new Set(grants).size !== grants.length)) throw new Error('Choose individual vault credentials for task defaults');
      const policies = values.credentialPolicies;
      if (policies !== undefined && (!policies || typeof policies !== 'object' || Array.isArray(policies)
        || Object.entries(policies).some(([id, policy]) => !Array.isArray(grants) || !grants.includes(`use-credential:item:${id}`)
          || !policy || typeof policy !== 'object' || Array.isArray(policy)
          || Object.entries(policy).some(([key, value]) => key === 'use' ? !['auto', 'ask'].includes(value as string)
            : key === 'reveal' ? !['auto', 'ask', 'never'].includes(value as string) : true))))
        throw new Error('Invalid vault credential default policies');
    }
    // Task defaults: the authorization level a task gets when it names none.
    if (workflow === 'authorization' && Object.keys(values).length) {
      const { level, scope, projectIds } = values as { level?: unknown; scope?: unknown; projectIds?: unknown };
      if (typeof level !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/i.test(level)
        || !['projects', 'organization', 'global'].includes(scope as string)
        || (projectIds !== undefined && (!Array.isArray(projectIds) || projectIds.some((id) => typeof id !== 'string'))))
        throw new Error('Default authorization must be {level, scope, projectIds?}');
    }
    // A fresh epoch prevents an in-flight span crossing a rapid off/on cycle.
    if (scopeKey === 'global' && workflow === 'timing') values = { ...values, revision: crypto.randomUUID() };
    if (workflow === 'payments') {
      if (values.budget !== undefined && values.budget !== null && (!Number.isSafeInteger(values.budget) || Number(values.budget) < 0))
        throw new Error('Budget must be a non-negative whole amount in the smallest unit of its currency');
      if (values.cardIds !== undefined) {
        const project = (await this.getProject(scopeKey));
        const org = project?.organizationId ?? (scopeKey.startsWith('organization:') ? scopeKey.slice(13) : 'org_personal');
        const cards = (await this.listCards(project?.id, org));
        if (!Array.isArray(values.cardIds) || values.cardIds.some(id => !cards.some(card => card.id === id && card.status !== 'canceled')))
          throw new Error('Choose available cards from this organization');
      }
    }

    if (values.otherAttempts !== undefined && !['ask', 'keep', 'cancel'].includes(values.otherAttempts as string))
      throw new Error('otherAttempts must be ask, keep, or cancel');
    if (process.env.KARMAX_DEPLOYMENT === 'hosted' && values.remote === 'none')
      throw new Error('hosted GitHub projects require remote policy "pr" or the advanced direct-push policy');
    const write = this.db.prepare('INSERT INTO settings (scopeKey, workflow, json) VALUES (?, ?, ?) ON CONFLICT(scopeKey, workflow) DO UPDATE SET json = excluded.json');
    // Shared fields live only in the shared row (SHARED_SETTING_NAMES).
    const { own, shared } = splitSharedSettings(workflow, values);
    if (Object.keys(shared).length) {
      (await write.run(scopeKey, COMMON_SETTINGS_WORKFLOW, JSON.stringify({ ...((await this.getSettings(scopeKey, COMMON_SETTINGS_WORKFLOW)) ?? {}), ...shared })));
      values = own;
    }
    (await write.run(scopeKey, workflow, JSON.stringify(values)));
  
    });
  }

  /** Fence late asynchronous provisioning across an organization transfer. */
  /** In a transaction, also holds the project row: a transfer or deletion
   * waits for the caller's new row to commit. */
  async assertProjectOrganization(projectId: string, organizationId: string): Promise<void> {
    if (this.db.inTransaction() && this.db.dialect === 'postgres')
      await this.db.prepare('SELECT 1 FROM projects WHERE id = ? FOR KEY SHARE').get(projectId);
    const project = await this.getProject(projectId);
    if (!project || project.organizationId !== organizationId) throw new Error('project organization changed; reload and retry');
    await this.assertProjectNotTransferring(projectId);
  }

  async assertProjectNotTransferring(projectId: string): Promise<void> {
    const lock = await this.kvGet(`project-transfer-lock:${projectId}`);
    if (lock && JSON.parse(lock).expiresAt > Date.now()) throw new Error('project move in progress; retry when it finishes');
  }

  // ─── Project resources ──────────────────────────────────────────────────

  async createResourceAttachment(input: Omit<ResourceAttachment, 'id' | 'createdAt' | 'updatedAt' | 'enabled'>
    & Partial<Pick<ResourceAttachment, 'id' | 'createdAt' | 'updatedAt' | 'enabled'>>): Promise<ResourceAttachment> {
    return this.db.transaction(async () => {

    await this.assertProjectOrganization(input.projectId, input.organizationId);
    (await this.lockStorageLocation(input.storageLocationId));
    const now = input.createdAt ?? Date.now();
    const value: ResourceAttachment = { ...input, id: input.id ?? newId('resource'), enabled: input.enabled ?? true,
      createdAt: now, updatedAt: input.updatedAt ?? now };
    validateResourceAttachment(value);
    (await this.db.prepare(`INSERT INTO resource_attachments (id, organizationId, projectId, name, driver, target,
      access, isolation, source, credentialHandles, currentRevisionId, publish, storageLocationId, enabled, onDemand, createdAt, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(value.id, value.organizationId, value.projectId,
        value.name, value.driver, JSON.stringify(value.target), value.access, value.isolation, JSON.stringify(value.source),
        JSON.stringify(value.credentialHandles), value.currentRevisionId ?? null, value.publish, value.storageLocationId ?? null, value.enabled ? 1 : 0,
        value.onDemand ? 1 : 0, value.createdAt, value.updatedAt));
    return value;
  
    });
  }

  async getResourceAttachment(id: string): Promise<ResourceAttachment | undefined> {
    const row = (await this.db.prepare('SELECT * FROM resource_attachments WHERE id=?').get(id)) as any;
    return row ? resourceAttachmentRow(row) : undefined;
  }

  async listResourceAttachments(projectId: string, includeDisabled = false): Promise<ResourceAttachment[]> {
    const rows = includeDisabled
      ? (await this.db.prepare('SELECT * FROM resource_attachments WHERE projectId=? ORDER BY createdAt').all(projectId))
      : (await this.db.prepare('SELECT * FROM resource_attachments WHERE projectId=? AND enabled=1 ORDER BY createdAt').all(projectId));
    return (rows as any[]).map(resourceAttachmentRow);
  }

  async updateResourceAttachment(id: string, patch: Partial<Pick<ResourceAttachment,
    'name' | 'target' | 'access' | 'isolation' | 'source' | 'credentialHandles' | 'storageLocationId' | 'publish' | 'enabled' | 'onDemand'>>): Promise<ResourceAttachment> {
    return this.db.transaction(async () => {

    (await this.lockAttachment(id, 'update'));
    const current = (await this.getResourceAttachment(id));
    if (!current) throw new Error('resource attachment not found');
    const next = { ...current, ...patch, updatedAt: Date.now() };
    validateResourceAttachment(next);
    (await this.db.prepare(`UPDATE resource_attachments SET name=?, target=?, access=?, isolation=?, source=?,
      credentialHandles=?, storageLocationId=?, publish=?, enabled=?, onDemand=?, updatedAt=? WHERE id=?`).run(next.name, JSON.stringify(next.target),
        next.access, next.isolation, JSON.stringify(next.source), JSON.stringify(next.credentialHandles),
        next.storageLocationId ?? null, next.publish, next.enabled ? 1 : 0, next.onDemand ? 1 : 0, next.updatedAt, id));
    return next;
  
    });
  }

  async deleteResourceAttachment(id: string): Promise<ResourceAttachment | undefined> {
    return this.db.transaction(async () => {
    (await this.lockAttachment(id, 'update'));

    const value = (await this.getResourceAttachment(id));
    if (!value) return undefined;
    (await this.db.exec('BEGIN IMMEDIATE'));
    try {
      (await this.db.prepare('DELETE FROM resource_leases WHERE attachmentId=?').run(id));
      (await this.db.prepare('DELETE FROM resource_revisions WHERE attachmentId=?').run(id));
      (await deletePlaceFileRows(this.db, value.projectId, id));
      (await deletePlaceSearchRows(this.db, value.projectId, id));
      (await deletePlaceTrashRows(this.db, value.projectId, id));
      (await deletePlaceImportRows(this.db, id));
      (await this.db.prepare('DELETE FROM resource_attachments WHERE id=?').run(id));
      (await this.db.exec('COMMIT'));
      return value;
    } catch (error) {
      (await this.db.exec('ROLLBACK'));
      throw error;
    }
  
    });
  }

  async saveResourceRevision(input: Omit<ResourceRevision, 'id' | 'createdAt'>
    & Partial<Pick<ResourceRevision, 'id' | 'createdAt'>>): Promise<ResourceRevision> {
    return this.db.transaction(async () => {

    const value: ResourceRevision = { ...input, id: input.id ?? newId('revision'), createdAt: input.createdAt ?? Date.now() };
    (await this.lockAttachment(value.attachmentId, 'key share'));
    (await this.lockStorageLocation(value.storageLocationId));
    if (!(await this.getResourceAttachment(value.attachmentId))) throw new Error('resource attachment not found');
    (await this.db.prepare(`INSERT INTO resource_revisions (id, attachmentId, parentRevisionId, engine, sealedRef,
      rootDigest, bytes, files, metadata, createdByTaskId, storageLocationId, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        value.id, value.attachmentId, value.parentRevisionId ?? null, value.engine, value.sealedRef, value.rootDigest,
        value.bytes, value.files ?? null, jsonOrNull(value.metadata), value.createdByTaskId ?? null,
        value.storageLocationId ?? null, value.createdAt));
    return value;
  
    });
  }

  async getResourceRevision(id: string): Promise<ResourceRevision | undefined> {
    const row = (await this.db.prepare('SELECT * FROM resource_revisions WHERE id=?').get(id)) as any;
    return row ? resourceRevisionRow(row) : undefined;
  }

  async listResourceRevisions(attachmentId: string): Promise<ResourceRevision[]> {
    return ((await this.db.prepare('SELECT * FROM resource_revisions WHERE attachmentId=? ORDER BY createdAt DESC').all(attachmentId)) as any[])
      .map(resourceRevisionRow);
  }

  async createResourceCandidate(input: Omit<ResourceCandidate, 'id' | 'createdAt' | 'state'>
    & Partial<Pick<ResourceCandidate, 'id' | 'createdAt' | 'state'>>): Promise<ResourceCandidate> {
    return this.db.transaction(async () => {

    (await this.lockAttachment(input.attachmentId, 'key share'));
    const task = (await this.getTask(input.taskId));
    const attachment = (await this.getResourceAttachment(input.attachmentId));
    if (!task || task.projectId !== input.projectId) throw new Error('resource candidate task does not belong to project');
    if (!attachment || attachment.projectId !== input.projectId || attachment.enabled)
      throw new Error('resource candidate requires a disabled attachment in the same project');
    const value: ResourceCandidate = { ...input, id: input.id ?? newId('resource-candidate'),
      state: input.state ?? 'pending', createdAt: input.createdAt ?? Date.now() };
    if (!['path', 'vault-item'].includes(value.sourceKind)) throw new Error('invalid resource candidate source');
    (await this.db.prepare(`INSERT INTO resource_candidates (id, organizationId, projectId, taskId, worldId,
      worldGeneration, attachmentId, sourceKind, sourcePath, vaultItemId, vaultField, state, createdAt,
      resolvedAt, resolvedBy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        value.id, value.organizationId, value.projectId, value.taskId, value.worldId, value.worldGeneration,
        value.attachmentId, value.sourceKind, value.sourcePath ?? null, value.vaultItemId ?? null,
        value.vaultField ?? null, value.state, value.createdAt, value.resolvedAt ?? null, value.resolvedBy ?? null));
    return value;
  
    });
  }

  /** Hold a storage location while writing a row that names it (its deletion
   * locks the row and counts what names it). */
  private async lockStorageLocation(id: string | undefined): Promise<void> {
    if (id && this.db.dialect === 'postgres') await this.db.prepare('SELECT 1 FROM storage_locations WHERE id = ? FOR KEY SHARE').get(id);
  }

  private async lockResourceCandidate(id: string): Promise<void> {
    if (this.db.dialect === 'postgres') await this.db.prepare('SELECT 1 FROM resource_candidates WHERE id = ? FOR UPDATE').get(id);
  }

  async getResourceCandidate(id: string): Promise<ResourceCandidate | undefined> {
    const row = (await this.db.prepare('SELECT * FROM resource_candidates WHERE id=?').get(id)) as any;
    return row ? resourceCandidateRow(row) : undefined;
  }

  async listResourceCandidates(taskId: string, includeResolved = true): Promise<ResourceCandidate[]> {
    const rows = includeResolved
      ? (await this.db.prepare('SELECT * FROM resource_candidates WHERE taskId=? ORDER BY createdAt').all(taskId))
      : (await this.db.prepare("SELECT * FROM resource_candidates WHERE taskId=? AND state='pending' ORDER BY createdAt").all(taskId));
    return (rows as any[]).map(resourceCandidateRow);
  }

  /** Why a pending candidate is not saved yet; null once it is. */
  async recordResourceCandidateError(id: string, error: string | null): Promise<void> {
    return this.db.transaction(async () => {
      (await this.db.prepare("UPDATE resource_candidates SET error=? WHERE id=? AND state='pending'").run(error, id));
    });
  }

  async resolveResourceCandidate(id: string, state: 'adopted' | 'discarded', resolvedBy: string, error?: string): Promise<ResourceCandidate> {
    return this.db.transaction(async () => {

    // One resolution per candidate: a concurrent one waits, then sees it resolved.
    (await this.lockResourceCandidate(id));
    const current = (await this.getResourceCandidate(id));
    if (!current) throw new Error('resource candidate not found');
    const expected = state === 'discarded' ? 'discarding' : 'pending';
    if (current.state !== expected) throw new Error(`resource candidate is already ${current.state}`);
    const now = Date.now();
    (await this.db.prepare('UPDATE resource_candidates SET state=?, resolvedAt=?, resolvedBy=?, error=? WHERE id=? AND state=?')
      .run(state, now, resolvedBy, error ?? null, id, expected));
    return (await this.getResourceCandidate(id))!;
  
    });
  }

  async beginDiscardResourceCandidate(id: string, taskId: string): Promise<ResourceCandidate> {
    return this.db.transaction(async () => {

    (await this.lockResourceCandidate(id));
    const current = (await this.getResourceCandidate(id));
    if (!current || current.taskId !== taskId) throw new Error('resource candidate does not belong to task');
    if (current.state === 'discarding') return current;
    if (current.state !== 'pending') throw new Error(`resource candidate is already ${current.state}`);
    const claimed = (await this.db.prepare("UPDATE resource_candidates SET state='discarding' WHERE id=? AND state='pending'").run(id));
    if (!Number(claimed.changes)) throw new Error('resource candidate changed during discard');
    return (await this.getResourceCandidate(id))!;
  
    });
  }

  /** A sub-task's pending output, handed to its parent: the parent's world
   * holds it from now on, and the parent's Review adopts or excludes it. */
  async reassignResourceCandidate(id: string, from: string, to: { taskId: string; worldId: string; worldGeneration: number }): Promise<void> {
    const result = (await this.db.prepare(`UPDATE resource_candidates SET taskId=?, worldId=?, worldGeneration=?
      WHERE id=? AND taskId=? AND state='pending'`).run(to.taskId, to.worldId, to.worldGeneration, id, from));
    if (!Number(result.changes)) throw new Error('resource candidate is no longer pending for this task');
  }

  async adoptResourceCandidate(id: string, taskId: string, resolvedBy: string): Promise<{ candidate: ResourceCandidate; attachment: ResourceAttachment }> {
    return this.db.transaction(async () => {

    const current = (await this.getResourceCandidate(id));
    if (!current || current.taskId !== taskId) throw new Error('resource candidate does not belong to task');
    if (current.state !== 'pending') throw new Error(`resource candidate is already ${current.state}`);
    (await this.lockAttachment(current.attachmentId, 'update'));
    const attachment = (await this.getResourceAttachment(current.attachmentId));
    if (!attachment || attachment.enabled) throw new Error('resource candidate attachment is unavailable');
    if (current.sourceKind === 'path' && !attachment.currentRevisionId)
      throw new Error('resource candidate snapshot is incomplete and must be discarded');
    const now = Date.now();
    const source: Record<string, unknown> = { ...attachment.source, adoptedFromCandidate: current.id };
    delete source.candidate;
    (await this.db.exec('BEGIN IMMEDIATE'));
    try {
      const enabled = (await this.db.prepare('UPDATE resource_attachments SET enabled=1, source=?, updatedAt=? WHERE id=? AND enabled=0')
        .run(JSON.stringify(source), now, attachment.id));
      const resolved = (await this.db.prepare("UPDATE resource_candidates SET state='adopted', resolvedAt=?, resolvedBy=? WHERE id=? AND state='pending'")
        .run(now, resolvedBy, id));
      if (!Number(enabled.changes) || !Number(resolved.changes)) throw new Error('resource candidate changed during adoption');
      (await this.db.exec('COMMIT'));
    } catch (error) {
      (await this.db.exec('ROLLBACK'));
      throw error;
    }
    return { candidate: (await this.getResourceCandidate(id))!, attachment: (await this.getResourceAttachment(attachment.id))! };
  
    });
  }

  /** Record a revision and make it current in one step: when the baseline moved
   * (or the attachment is gone), nothing is recorded. */
  async saveAndPromoteResourceRevision(input: Omit<ResourceRevision, 'id' | 'createdAt'>, expectedRevisionId: string | undefined, activity?: FileActivityInput): Promise<ResourceRevision> {
    return this.db.transaction(async () => {
      const revision = (await this.saveResourceRevision(input));
      (await this.promoteResourceRevision(input.attachmentId, revision.id, expectedRevisionId));
      if (activity) (await this.recordFileActivity(revision, expectedRevisionId, activity));
      return revision;
    });
  }

  /** The file changes a new version made, in its transaction (the file activity log, wiki planned/files-drive D2). */
  private async recordFileActivity(revision: ResourceRevision, previousRevisionId: string | undefined, activity: FileActivityInput): Promise<void> {
    const attachment = (await this.getResourceAttachment(revision.attachmentId));
    if (!attachment) return;
    const actor = validActor(activity.actor) ? activity.actor : revision.createdByTaskId ? `task:${revision.createdByTaskId}` : undefined;
    if (!actor) throw new Error('file activity needs who made the change (user:<id> or task:<id>)');
    const changes = foldChanges(activity.changes.flatMap((change) => {
      const path = normalActivityPath(change.path);
      const fromPath = change.fromPath === undefined ? undefined : normalActivityPath(change.fromPath);
      return path === undefined || (change.fromPath !== undefined && fromPath === undefined) ? []
        : [{ ...change, path, ...(fromPath !== undefined ? { fromPath } : {}) }];
    }));
    if (changes.length) (await insertFileActivity(this.db, { projectId: attachment.projectId, place: attachment.id, version: revision.id,
      ...(previousRevisionId ? { previousVersion: previousRevisionId } : {}), at: revision.createdAt, actor,
      via: activity.via ?? (actor.startsWith('task:') ? 'task' : 'files'), ...(activity.changes.length > FILE_ACTIVITY_ROWS_MAX ? { folded: true } : {}), changes }));
    // What it restored from Trash leaves Trash with it (wiki planned/files-drive D4).
    if (activity.restores?.length) (await leaveTrash(this.db, activity.restores.map((restored) => ({ activityId: restored.id, projectId: attachment.projectId,
      place: attachment.id, how: 'restored' as const, version: revision.id, path: restored.path, at: revision.createdAt, actor }))));
  }

  /** Make a revision current if the current one is still `expectedRevisionId`; `activity`: what it changed, recorded with it (D2). */
  async promoteResourceRevision(attachmentId: string, revisionId: string, expectedRevisionId?: string, activity?: FileActivityInput): Promise<ResourceAttachment> {
    return this.db.transaction(async () => {

    // Deleting an unreferenced revision holds the attachment too.
    (await this.lockAttachment(attachmentId, 'update'));
    const revision = (await this.getResourceRevision(revisionId));
    if (!revision || revision.attachmentId !== attachmentId) throw new Error('resource revision does not belong to attachment');
    const now = Date.now();
    const result = expectedRevisionId === undefined
      ? (await this.db.prepare('UPDATE resource_attachments SET currentRevisionId=?, updatedAt=? WHERE id=? AND currentRevisionId IS NULL')
        .run(revisionId, now, attachmentId))
      : (await this.db.prepare('UPDATE resource_attachments SET currentRevisionId=?, updatedAt=? WHERE id=? AND currentRevisionId=?')
        .run(revisionId, now, attachmentId, expectedRevisionId));
    if (!Number(result.changes)) throw new Error('resource baseline changed before publish; review the newer revision and retry');
    if (activity) (await this.recordFileActivity(revision, expectedRevisionId, activity));
    return (await this.getResourceAttachment(attachmentId))!;
  
    });
  }

  async createResourceLease(input: Omit<ResourceLease, 'id' | 'createdAt' | 'state'>
    & Partial<Pick<ResourceLease, 'id' | 'createdAt' | 'state'>>): Promise<ResourceLease> {
    return this.db.transaction(async () => {

    const value: ResourceLease = { ...input, id: input.id ?? newId('resource-lease'), state: input.state ?? 'preparing',
      createdAt: input.createdAt ?? Date.now() };
    // A leased revision is referenced: its deletion checks under the attachment.
    (await this.lockAttachment(value.attachmentId, 'key share'));
    (await this.db.prepare(`INSERT INTO resource_leases (id, attachmentId, revisionId, taskId, worldId, worldGeneration,
      access, state, sealedDriverRef, createdAt, expiresAt, releasedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(attachmentId, taskId, worldGeneration) DO UPDATE SET revisionId=excluded.revisionId,
      access=excluded.access, state=excluded.state, sealedDriverRef=excluded.sealedDriverRef,
      expiresAt=excluded.expiresAt, releasedAt=NULL`).run(value.id, value.attachmentId, value.revisionId ?? null,
        value.taskId, value.worldId, value.worldGeneration, value.access, value.state, value.sealedDriverRef ?? null,
        value.createdAt, value.expiresAt ?? null, value.releasedAt ?? null));
    return (await this.listResourceLeases(value.worldId, value.worldGeneration)).find((lease) => lease.attachmentId === value.attachmentId)!;
  
    });
  }

  async listResourceLeases(worldId: string, generation?: number): Promise<ResourceLease[]> {
    const rows = generation == null
      ? (await this.db.prepare('SELECT * FROM resource_leases WHERE worldId=? ORDER BY createdAt').all(worldId))
      : (await this.db.prepare('SELECT * FROM resource_leases WHERE worldId=? AND worldGeneration=? ORDER BY createdAt').all(worldId, generation));
    return (rows as any[]).map(resourceLeaseRow);
  }

  async updateResourceLease(id: string, state: ResourceLease['state'], sealedDriverRef?: string): Promise<void> {
    return this.db.transaction(async () => {

    (await this.db.prepare('UPDATE resource_leases SET state=?, sealedDriverRef=COALESCE(?, sealedDriverRef), releasedAt=? WHERE id=?')
      .run(state, sealedDriverRef ?? null, state === 'released' ? Date.now() : null, id));
  
    });
  }

  // ─── Organization storage locations and physical snapshot accounting ─────

  async saveStorageLocation(input: Omit<StorageLocation, 'createdAt' | 'updatedAt'>
    & Partial<Pick<StorageLocation, 'createdAt' | 'updatedAt'>>): Promise<StorageLocation> {
    return this.db.transaction(async () => {

    // One default location per organization.
    (await this.lockOrganization(input.organizationId));
    if (!(await this.getOrganization(input.organizationId))) throw new Error('storage organization not found');
    if (!['managed', 's3'].includes(input.kind)) throw new Error('unsupported storage location kind');
    const now = Date.now();
    const value: StorageLocation = { ...input, createdAt: input.createdAt ?? now, updatedAt: input.updatedAt ?? now };
    (await this.db.exec('BEGIN IMMEDIATE'));
    try {
      if (value.isDefault) (await this.db.prepare('UPDATE storage_locations SET isDefault=0, updatedAt=? WHERE organizationId=?')
        .run(now, value.organizationId));
      (await this.db.prepare(`INSERT INTO storage_locations (id, organizationId, name, kind, config, credentialHandle,
        isDefault, status, lastCheckedAt, lastError, quotaBytes, createdAt, updatedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, config=excluded.config,
          credentialHandle=excluded.credentialHandle, isDefault=excluded.isDefault, status=excluded.status,
          lastCheckedAt=excluded.lastCheckedAt, lastError=excluded.lastError, quotaBytes=excluded.quotaBytes,
          updatedAt=excluded.updatedAt`).run(value.id, value.organizationId, value.name, value.kind,
          JSON.stringify(value.config), value.credentialHandle ?? null, value.isDefault ? 1 : 0, value.status,
          value.lastCheckedAt ?? null, value.lastError ?? null, value.quotaBytes ?? null, value.createdAt, value.updatedAt));
      (await this.db.exec('COMMIT'));
      return (await this.getStorageLocation(value.id))!;
    } catch (error) { (await this.db.exec('ROLLBACK')); throw error; }
  
    });
  }

  async getStorageLocation(id: string): Promise<StorageLocation | undefined> {
    const row = (await this.db.prepare('SELECT * FROM storage_locations WHERE id=?').get(id)) as any;
    return row ? storageLocationRow(row) : undefined;
  }

  async listStorageLocations(organizationId: string): Promise<StorageLocation[]> {
    return ((await this.db.prepare('SELECT * FROM storage_locations WHERE organizationId=? ORDER BY isDefault DESC, createdAt')
      .all(organizationId)) as any[]).map(storageLocationRow);
  }

  async deleteStorageLocation(id: string): Promise<StorageLocation | undefined> {
    return this.db.transaction(async () => {
    // Whatever names the location holds its row FOR KEY SHARE (lockStorageLocation).
    if (this.db.dialect === 'postgres') (await this.db.prepare('SELECT 1 FROM storage_locations WHERE id = ? FOR UPDATE').get(id));

    const value = (await this.getStorageLocation(id));
    if (!value) return undefined;
    const refs = Number(((await this.db.prepare(`SELECT
      (SELECT COUNT(*) FROM resource_attachments WHERE storageLocationId=?) +
      (SELECT COUNT(*) FROM resource_revisions WHERE storageLocationId=?) +
      (SELECT COUNT(*) FROM world_checkpoints WHERE json_extract(manifest, '$.filesystemDelta.storageLocationId')=?) AS n`).get(id, id, id)) as any)?.n ?? 0);
    if (refs) throw new Error('storage location is still used by project resources, revisions or task checkpoints');
    (await this.db.prepare('DELETE FROM storage_locations WHERE id=?').run(id));
    return value;
  
    });
  }

  async storageLocationUsage(locationId: string): Promise<StorageLocationUsage> {
    const location = (await this.getStorageLocation(locationId));
    if (!location) throw new Error('storage location not found');
    const retainedBytes = await this.retainedBytesIn(location.organizationId, locationId, location.kind === 'managed');
    const quotaBytes = (await this.storageLocationQuotaBytes(location));
    return { locationId, retainedBytes, quotaBytes,
      ...(quotaBytes == null ? {} : { availableBytes: Math.max(0, quotaBytes - retainedBytes) }) };
  }

  /**
   * A location's usage for a decision that refuses (or deletes) when
   * `over(usage)`: the running totals, which can only be stale for a day
   * (wiki features/managed-storage § Usage totals). When they say over, the
   * organization's totals are recounted from their file rows first
   * (recountRepositoryUsage) and the usage read again, so a stale total never
   * refuses: only the exact one can. The fast path is unchanged.
   */
  async storageLocationUsageForQuota(locationId: string, over: (usage: StorageLocationUsage) => boolean): Promise<StorageLocationUsage> {
    const usage = await this.storageLocationUsage(locationId);
    if (!over(usage)) return usage;
    await this.recountRepositoryUsage((await this.getStorageLocation(locationId))!.organizationId);
    return this.storageLocationUsage(locationId);
  }

  /** Whether `bytes` more fit the organization's managed storage (no location yet, or no limit: yes), on exact totals. */
  async managedStorageFits(organizationId: string, bytes: number): Promise<boolean> {
    const location = (await this.listStorageLocations(organizationId)).find((candidate) => candidate.kind === 'managed');
    const fits = (usage: StorageLocationUsage) => usage.availableBytes === undefined || usage.availableBytes >= bytes;
    return !location || fits(await this.storageLocationUsageForQuota(location.id, (usage) => !fits(usage)));
  }

  /** Recounts that refusals of the same organization share: running, or finished within RECOUNT_SERVES_MS. */
  private usageRecounts = new Map<string, { done: Promise<void>; at?: number }>();

  /**
   * Recount one organization's repository totals from its file rows and
   * correct any that drifted, each under its row's lock: the daily repair
   * (checkRepositoryUsage), scoped to that organization. A refusal arriving
   * while one runs, or within RECOUNT_SERVES_MS after, is served by it: the
   * totals were exact then and every write since kept them. Inside a
   * transaction it runs in it (and its corrections commit or roll back with it).
   */
  async recountRepositoryUsage(organizationId: string): Promise<void> {
    if (this.db.inTransaction()) { await checkRepositoryUsage(this.db, { repair: true, organizationId }); return; }
    const now = Date.now();
    const recent = this.usageRecounts.get(organizationId);
    if (recent && (recent.at === undefined || now - recent.at < RECOUNT_SERVES_MS)) return recent.done;
    for (const [id, entry] of this.usageRecounts) if (entry.at !== undefined && now - entry.at >= RECOUNT_SERVES_MS) this.usageRecounts.delete(id);
    const entry: { done: Promise<void>; at?: number } = { done: Promise.resolve() };
    entry.done = checkRepositoryUsage(this.db, { repair: true, organizationId }).then(
      () => { entry.at = Date.now(); },
      (error) => { this.usageRecounts.delete(organizationId); throw error; });
    this.usageRecounts.set(organizationId, entry);
    return entry.done;
  }

  /** A write whose quota check, inside its own transaction, reads the running
   * totals: `write(false)` throws OverByTotals where it would refuse; then the
   * organization is recounted (outside that transaction, so the correction
   * stands either way) and `write(true)` decides on the exact totals. */
  private async refusingOnlyWhenExact<T>(organizationId: string, write: (recounted: boolean) => Promise<T>): Promise<T> {
    try { return await write(false); }
    catch (error) { if (!(error instanceof OverByTotals)) throw error; }
    await this.recountRepositoryUsage(organizationId);
    return write(true);
  }

  /** What the organization's managed storage holds against its limit, also
   * before its location row exists (it is made on first use; a read never
   * makes it): then what it holds was recorded without a location. */
  async managedStorageUsage(organizationId: string): Promise<{ retainedBytes: number; quotaBytes?: number }> {
    const managed = (await this.listStorageLocations(organizationId)).find((location) => location.kind === 'managed');
    if (managed) return this.storageLocationUsage(managed.id);
    const quotaBytes = this.hosted ? (await this.organizationEntitlements(organizationId)).storageQuotaBytes ?? undefined : undefined;
    return { retainedBytes: await this.retainedBytesIn(organizationId, null, true), ...(quotaBytes == null ? {} : { quotaBytes }) };
  }

  /** Bytes stored in one location of an organization (`null`: managed storage without a location row). */
  private async retainedBytesIn(organizationId: string, locationId: string | null, managed: boolean): Promise<number> {
    let retainedBytes = Number(((await this.db.prepare(`SELECT COALESCE(SUM(bytes), 0) AS bytes
      FROM resource_snapshot_chunks WHERE organizationId=? AND ${locationId == null ? 'storageLocationId IS NULL' : 'storageLocationId=?'}`)
      .get(...[organizationId, ...(locationId == null ? [] : [locationId])])) as any)?.bytes ?? 0);
    // Resource repositories: every file but the locks restic keeps while it
    // works, from their running totals (a few rows, not one per file).
    retainedBytes += await locationRepositoryBytes(this.db, organizationId, locationId ?? '', managed);
    if (managed) {
      retainedBytes += Number(((await this.db.prepare('SELECT COALESCE(SUM(bytes), 0) bytes FROM promoted_artifacts WHERE organizationId=?')
        .get(organizationId)) as any)?.bytes ?? 0);
      // Repositories tavya hosts (world/hosted-git.ts): their stored packs.
      retainedBytes += Number(((await this.db.prepare('SELECT COALESCE(SUM(bytes), 0) bytes FROM hosted_repositories WHERE organizationId=?')
        .get(organizationId)) as { bytes?: number } | undefined)?.bytes ?? 0);
      // A checkpoint queued for deletion no longer counts: its object goes with
      // the next lifecycle sweep.
      // (deltaBytes and deltaLocation: the manifest's filesystemDelta, kept at write time: migrateCheckpointDelta.
      // A row written without them — by a release before them, until the next boot fills them — is read from its manifest.)
      retainedBytes += Number(((await this.db.prepare(`SELECT COALESCE(SUM(${CHECKPOINT_DELTA_BYTES}), 0) bytes
        FROM world_checkpoints WHERE projectId IN (SELECT id FROM projects WHERE organizationId=?)
        AND deltaLocation IS NULL AND (deltaBytes IS NOT NULL OR json_extract(manifest, '$.filesystemDelta.storageLocationId') IS NULL)
        AND NOT EXISTS (SELECT 1 FROM kv WHERE k = 'checkpoint-gc:' || world_checkpoints.id)`)
        .get(organizationId)) as any)?.bytes ?? 0);
    }
    // A chunked checkpoint's chunks are counted above; its manifest is counted
    // here, unless it is queued for deletion.
    if (locationId != null) retainedBytes += Number(((await this.db.prepare(`SELECT COALESCE(SUM(${CHECKPOINT_DELTA_BYTES}), 0) bytes
      FROM world_checkpoints WHERE (deltaLocation=? OR (deltaBytes IS NULL AND json_extract(manifest, '$.filesystemDelta.storageLocationId')=?))
      AND NOT EXISTS (SELECT 1 FROM kv WHERE k = 'checkpoint-gc:' || world_checkpoints.id)`)
      .get(locationId, locationId)) as { bytes?: number } | undefined)?.bytes ?? 0);
    return retainedBytes;
  }

  async backfillManagedStorageLocation(organizationId: string, locationId: string): Promise<void> {
    return this.db.transaction(async () => {

    (await this.db.prepare(`UPDATE resource_snapshot_chunks SET storageLocationId=?
      WHERE organizationId=? AND storageLocationId IS NULL`).run(locationId, organizationId));
  
    });
  }

  /** Reserve bytes for an upload. `enforceQuota: false` still counts them but
   * never refuses: work-in-progress checkpoints must save even over quota,
   * because a world that cannot checkpoint cannot park (it keeps running). */
  async reserveStorageUpload(uploadId: string, organizationId: string, storageLocationId: string,
    bytes: number, expiresAt: number, options: { enforceQuota?: boolean } = {}): Promise<void> {
    return this.refusingOnlyWhenExact(organizationId, (recounted) => this.db.transaction(async () => {

    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error('invalid storage upload reservation');
    // Usage plus pending reservations is checked against the quota under the
    // organization's storage lock, which every retaining writer takes.
    (await this.db.lock(`storage:${organizationId}`));
    const location = (await this.getStorageLocation(storageLocationId));
    if (!location || location.organizationId !== organizationId) throw new Error('storage location does not belong to organization');
    (await this.db.exec('BEGIN IMMEDIATE'));
    try {
      const { retainedBytes: retained, quotaBytes } = (await this.storageLocationUsage(storageLocationId));
      const total = retained + Number(((await this.db.prepare(`SELECT COALESCE(SUM(bytes), 0) AS bytes
        FROM storage_upload_reservations WHERE storageLocationId=? AND uploadId<>?`)
        .get(storageLocationId, uploadId)) as any)?.bytes ?? 0) + bytes;
      if (options.enforceQuota !== false && quotaBytes != null && total > quotaBytes) {
        if (!recounted) throw new OverByTotals();
        throw new Error(`managed upload quota exceeded (${total} retained or pending bytes, ${quotaBytes} byte limit)`);
      }
      (await this.db.prepare(`INSERT INTO storage_upload_reservations (uploadId, organizationId, storageLocationId, bytes, expiresAt)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(uploadId) DO UPDATE SET bytes=excluded.bytes, expiresAt=excluded.expiresAt`)
        .run(uploadId, organizationId, storageLocationId, bytes, expiresAt));
      (await this.db.exec('COMMIT'));
    } catch (error) { if (!(error instanceof OverByTotals)) (await this.db.exec('ROLLBACK')); throw error; }
  
    }));
  }

  async releaseStorageUpload(uploadId: string): Promise<void> {
    return this.db.transaction(async () => {

    (await this.db.prepare('DELETE FROM storage_upload_reservations WHERE uploadId=?').run(uploadId));
  
    });
  }

  async retainResourceChunks(organizationId: string, chunks: Array<{ id: string; bytes: number }>, storageLocationId?: string,
    options: { enforceQuota?: boolean } = {}): Promise<void> {
    return this.refusingOnlyWhenExact(organizationId, (recounted) => this.db.transaction(async () => {

    const insert = this.db.prepare(`INSERT INTO resource_snapshot_chunks (organizationId, chunkId, storageLocationId, refs, bytes)
      VALUES (?, ?, ?, 1, ?) ON CONFLICT(organizationId, chunkId) DO UPDATE SET refs=resource_snapshot_chunks.refs+1`);
    // Quota checks and reference counts of an organization's chunks.
    (await this.db.lock(`storage:${organizationId}`));
    (await this.db.exec('BEGIN IMMEDIATE'));
    try {
      if (storageLocationId) {
        const location = (await this.getStorageLocation(storageLocationId));
        if (!location || location.organizationId !== organizationId) throw new Error('storage location does not belong to organization');
      }
      if (storageLocationId && options.enforceQuota !== false) {
        const newBytes = (await __asyncCollections.reduce(chunks, async (sum, chunk) => sum + ((await this.db.prepare(
          'SELECT 1 FROM resource_snapshot_chunks WHERE organizationId=? AND chunkId=?').get(organizationId, chunk.id)) ? 0 : chunk.bytes), 0));
        // The same total the quota is shown against: chunks, and for managed
        // storage also artifacts and checkpoints.
        const { retainedBytes: used, quotaBytes } = (await this.storageLocationUsage(storageLocationId));
        if (quotaBytes != null && used + newBytes > quotaBytes) {
          if (!recounted) throw new OverByTotals();
          throw new Error(`managed storage quota exceeded (${used + newBytes} bytes requested, ${quotaBytes} byte limit)`);
        }
      }
      // A capture retains a reused baseline chunk without writing it again, so
      // a delete of that chunk still pending since its release must not purge it.
      const cancelPurge = this.db.prepare('DELETE FROM object_tombstones WHERE objectKey=?');
      for (const chunk of chunks) {
        (await insert.run(organizationId, chunk.id, storageLocationId ?? null, chunk.bytes));
        (await cancelPurge.run(`resources/${organizationId}/chunks/${chunk.id}.bin`));
      }
      (await this.db.exec('COMMIT'));
    }
    catch (error) { if (!(error instanceof OverByTotals)) (await this.db.exec('ROLLBACK')); throw error; }
  
    }));
  }

  /** A resource repository's file, as its server recorded it (world/resource-repository.ts). */
  async repositoryFile(repository: string, kind: string, name: string): Promise<{ bytes: number; content?: string } | undefined> {
    const row = (await this.db.prepare('SELECT bytes, content FROM resource_repository_files WHERE repository=? AND kind=? AND name=?')
      .get(repository, kind, name)) as { bytes: number; content: string | null } | undefined;
    return row ? { bytes: Number(row.bytes), ...(row.content != null ? { content: row.content } : {}) } : undefined;
  }

  async listRepositoryFiles(repository: string, kind?: string): Promise<Array<{ kind: string; name: string; bytes: number }>> {
    const rows = (await this.db.prepare(`SELECT kind, name, bytes FROM resource_repository_files WHERE repository=?
      ${kind ? 'AND kind=?' : ''} ORDER BY kind, name`).all(...(kind ? [repository, kind] : [repository]))) as Array<{ kind: string; name: string; bytes: number }>;
    return rows.map((row) => ({ kind: row.kind, name: row.name, bytes: Number(row.bytes) }));
  }

  /** Every repository file of an attachment, in all its locations. */
  async attachmentRepositoryFiles(attachmentId: string): Promise<Array<{ repository: string; kind: string; name: string }>> {
    return (await this.db.prepare('SELECT repository, kind, name FROM resource_repository_files WHERE attachmentId=?')
      .all(attachmentId)) as Array<{ repository: string; kind: string; name: string }>;
  }

  /** Record a repository file and, in the same transaction, add it to its resource's stored total (a retried upload of the same file adds nothing). */
  async recordRepositoryFile(file: { repository: string; attachmentId: string; organizationId: string; storageLocationId?: string;
    kind: string; name: string; bytes: number; content?: string }): Promise<void> {
    await this.db.transaction(async () => {
      // Lock files of one repository are added one at a time (addRepositoryLockIf).
      if (file.kind === 'locks') await this.db.lock(`repository-locks:${file.repository}`);
      const inserted = (await this.db.prepare(`INSERT OR IGNORE INTO resource_repository_files
        (repository, attachmentId, organizationId, storageLocationId, kind, name, bytes, content, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(file.repository, file.attachmentId, file.organizationId, file.storageLocationId ?? null, file.kind, file.name, file.bytes,
          file.content ?? null, Date.now())) as { changes?: number };
      if (Number(inserted?.changes ?? 0) > 0) await countRepositoryFile(this.db, file, 1);
    });
  }

  /**
   * Add a lock file to a repository unless `conflicts`, shown every lock file
   * it holds (its content, when kept, and when it was added), says one stops
   * it: the check and the insert in one transaction, under the same lock as
   * every other lock file's insert (recordRepositoryFile, which the
   * repository server's uploads of restic's own locks go through). So no lock
   * can be added between the check and this one (task #1579: the native
   * writer's lock without restic's 200 ms wait, restic-native/lock.ts).
   */
  async addRepositoryLockIf(file: { repository: string; attachmentId: string; organizationId: string; storageLocationId?: string;
    name: string; bytes: number; content: string },
  conflicts: (locks: Array<{ name: string; content?: string; createdAt: number }>) => boolean): Promise<boolean> {
    return this.db.transaction(async () => {
      await this.db.lock(`repository-locks:${file.repository}`);
      const held = (await this.db.prepare(`SELECT name, content, createdAt FROM resource_repository_files WHERE repository=? AND kind='locks'`)
        .all(file.repository)) as Array<{ name: string; content: string | null; createdAt: number }>;
      if (conflicts(held.map((row) => ({ name: row.name, createdAt: Number(row.createdAt), ...(row.content != null ? { content: row.content } : {}) })))) return false;
      await this.db.prepare(`INSERT OR IGNORE INTO resource_repository_files
        (repository, attachmentId, organizationId, storageLocationId, kind, name, bytes, content, createdAt) VALUES (?, ?, ?, ?, 'locks', ?, ?, ?, ?)`)
        .run(file.repository, file.attachmentId, file.organizationId, file.storageLocationId ?? null, file.name, file.bytes, file.content, Date.now());
      return true;
    });
  }

  /**
   * Up (boot): each checkpoint's filesystemDelta bytes and storage location as
   * columns, set when it is saved (saveWorldCheckpoint), so the quota check sums
   * them by index instead of parsing every checkpoint's manifest (task #1579:
   * ~240 ms a check on tavya.io, four checks a Files save). Rows a release
   * without the columns saved (a rollback) are filled again at the next boot;
   * the manifest stays the record and is never changed.
   */
  async migrateCheckpointDelta(): Promise<void> {
    const columns = (await this.db.prepare('PRAGMA table_info(world_checkpoints)').all()) as { name: string }[];
    if (!columns.some((column) => column.name === 'deltaBytes')) await this.db.exec('ALTER TABLE world_checkpoints ADD COLUMN deltaBytes INTEGER');
    if (!columns.some((column) => column.name === 'deltaLocation')) await this.db.exec('ALTER TABLE world_checkpoints ADD COLUMN deltaLocation TEXT');
    await this.db.prepare(`UPDATE world_checkpoints SET
      deltaBytes=COALESCE(CAST(json_extract(manifest, '$.filesystemDelta.bytes') AS INTEGER), 0),
      deltaLocation=json_extract(manifest, '$.filesystemDelta.storageLocationId') WHERE deltaBytes IS NULL`).run();
    await this.db.exec('CREATE INDEX IF NOT EXISTS idx_checkpoints_delta_location ON world_checkpoints(deltaLocation)');
    await this.db.exec('CREATE INDEX IF NOT EXISTS idx_checkpoints_project ON world_checkpoints(projectId)');
  }

  /** Down: the columns and their indexes go; the manifests still hold everything they held. */
  async revertCheckpointDelta(): Promise<void> {
    await this.db.exec('DROP INDEX IF EXISTS idx_checkpoints_delta_location');
    await this.db.exec('DROP INDEX IF EXISTS idx_checkpoints_project');
    const columns = (await this.db.prepare('PRAGMA table_info(world_checkpoints)').all()) as { name: string }[];
    for (const name of ['deltaBytes', 'deltaLocation'])
      if (columns.some((column) => column.name === name)) await this.db.exec(`ALTER TABLE world_checkpoints DROP COLUMN ${name}`);
  }

  /** Up (boot): every resource's stored total, computed once from its file rows. */
  async migrateRepositoryUsage(force = false): Promise<void> {
    await this.db.exec(REPOSITORY_USAGE_TABLES);
    await this.db.transaction(async () => {
      await this.db.lock('store-migration');
      if (!force && await this.kvGet(REPOSITORY_USAGE_MARKER)) return;
      await computeRepositoryUsage(this.db);
      await this.kvSet(REPOSITORY_USAGE_MARKER, String(Date.now()));
    });
  }

  /** Down: drop the totals and their marker; the next up (boot) computes them again. */
  async revertRepositoryUsage(): Promise<void> {
    await this.db.transaction(async () => {
      await this.db.lock('store-migration');
      await dropRepositoryUsage(this.db);
      await this.kvDelete(REPOSITORY_USAGE_MARKER);
    });
  }

  /** Every resource repository's stored bytes in the organization's managed storage, from the running totals. */
  async managedRepositoryBytes(organizationId: string): Promise<number> {
    const managed = ((await this.db.prepare(`SELECT id FROM storage_locations WHERE organizationId=? AND kind='managed'`)
      .get(organizationId)) as { id?: string } | undefined)?.id ?? '';
    return locationRepositoryBytes(this.db, organizationId, managed, true);
  }

  /** Each project's stored data in the organization's managed storage, from the running totals. */
  async managedRepositoryBytesByProject(organizationId: string): Promise<Map<string, number>> {
    const managed = ((await this.db.prepare(`SELECT id FROM storage_locations WHERE organizationId=? AND kind='managed'`)
      .get(organizationId)) as { id?: string } | undefined)?.id ?? null;
    return managedRepositoryBytesByProject(this.db, organizationId, managed);
  }

  /** Every restic repository that was created (has its config). */
  async resticRepositoryNames(): Promise<string[]> {
    return ((await this.db.prepare("SELECT repository FROM resource_repository_files WHERE kind='config' ORDER BY repository").all()) as Array<{ repository: string }>)
      .map((row) => row.repository);
  }

  /** Which of `snapshots` some restic revision of the attachment names (as its
   * whole snapshot or as one of its parts): an on-demand resource's versions
   * share the snapshots of the parts they did not change. */
  async referencedRepositorySnapshots(attachmentId: string, snapshots: string[]): Promise<Set<string>> {
    const wanted = new Set(snapshots);
    const found = new Set<string>();
    if (!wanted.size) return found;
    for (const row of (await this.db.prepare(`SELECT sealedRef FROM resource_revisions WHERE attachmentId=? AND engine='restic@1'`)
      .all(attachmentId)) as Array<{ sealedRef: string }>) {
      let ref: { snapshot?: string; parts?: Record<string, { snapshot?: string }> } | undefined;
      try { ref = JSON.parse(row.sealedRef); } catch { continue; }
      for (const id of [ref?.snapshot, ...Object.values(ref?.parts ?? {}).map((part) => part?.snapshot)])
        if (id && wanted.has(id)) found.add(id);
    }
    return found;
  }

  /** Give a whole-snapshot restic revision its parts (same content, so the
   * same revision: leases, checkpoints and children keep naming it). False when
   * it changed or went meanwhile. */
  async partResourceRevision(id: string, fromSealedRef: string, to: Pick<ResourceRevision, 'sealedRef' | 'rootDigest'>): Promise<boolean> {
    const result = (await this.db.prepare(`UPDATE resource_revisions SET sealedRef=?, rootDigest=? WHERE id=? AND engine='restic@1' AND sealedRef=?`)
      .run(to.sealedRef, to.rootDigest, id, fromSealedRef)) as { changes?: number };
    return Number(result?.changes ?? 0) > 0;
  }

  /** Snapshots written before `before` that no revision names: an interrupted
   * or superseded save, a Review inspection, an unchanged capture. */
  async unreferencedRepositorySnapshots(before: number, limit = 1000): Promise<Array<{ repository: string; attachmentId: string; name: string }>> {
    return ((await this.db.prepare(`SELECT f.repository, f.attachmentId, f.name FROM resource_repository_files f
      WHERE f.kind='snapshots' AND f.createdAt < ? AND NOT EXISTS (SELECT 1 FROM resource_revisions r
        WHERE r.attachmentId=f.attachmentId AND r.engine='restic@1'
          AND (r.rootDigest=f.name OR r.sealedRef LIKE ('%' || f.name || '%')))
      ORDER BY f.repository LIMIT ?`).all(before, limit)) as Array<{ repository: string; attachmentId: string; name: string }>);
  }

  /** Revisions saved before restic, current ones first, then oldest first. */
  async legacyResourceRevisions(limit: number): Promise<ResourceRevision[]> {
    const rows = (await this.db.prepare(`SELECT r.* FROM resource_revisions r WHERE r.engine='object-snapshot@1'
      ORDER BY CASE WHEN EXISTS (SELECT 1 FROM resource_attachments a WHERE a.currentRevisionId=r.id) THEN 0 ELSE 1 END, r.createdAt
      LIMIT ?`).all(limit)) as Array<Record<string, unknown>>;
    return rows.map(resourceRevisionRow);
  }

  /** Point a pre-restic revision at its restic snapshot, keeping its id (leases,
   * checkpoints and children name it). False when it changed or went meanwhile. */
  async convertResourceRevision(id: string, fromSealedRef: string, to: Pick<ResourceRevision, 'engine' | 'sealedRef' | 'rootDigest'
    | 'bytes' | 'files' | 'storageLocationId'>): Promise<boolean> {
    const result = (await this.db.prepare(`UPDATE resource_revisions SET engine=?, sealedRef=?, rootDigest=?, bytes=?, files=?,
      storageLocationId=? WHERE id=? AND engine='object-snapshot@1' AND sealedRef=?`).run(to.engine, to.sealedRef, to.rootDigest,
      to.bytes, to.files ?? null, to.storageLocationId ?? null, id, fromSealedRef)) as { changes?: number };
    return Number(result?.changes ?? 0) > 0;
  }

  /** True when the file was there to delete. */
  /** Remove a repository's lock files not rewritten since `before`: restic
   * refreshes a live lock every 5 minutes and counts one 30 minutes old as
   * stale, yet still refuses to work beside it until `restic unlock`. */
  async expireRepositoryLocks(repository: string, before: number): Promise<number> {
    // Locks never count toward the totals.
    const result = (await this.db.prepare("DELETE FROM resource_repository_files WHERE repository=? AND kind='locks' AND createdAt < ?")
      .run(repository, before)) as { changes?: number };
    return Number(result?.changes ?? 0);
  }

  async deleteRepositoryFile(repository: string, kind: string, name: string): Promise<boolean> {
    return this.db.transaction(async () => {
      const removed = (await this.db.prepare(`DELETE FROM resource_repository_files WHERE repository=? AND kind=? AND name=?
        RETURNING attachmentId, organizationId, storageLocationId, kind, bytes`).get(repository, kind, name)) as
        { attachmentId: string; organizationId: string; storageLocationId: string | null; kind: string; bytes: number } | undefined;
      if (removed) await countRepositoryFile(this.db, removed, -1);
      return Boolean(removed);
    });
  }

  async releaseResourceChunks(organizationId: string, chunkIds: string[]): Promise<string[]> {
    return this.db.transaction(async () => {

    const zero: string[] = [];
    (await this.db.lock(`storage:${organizationId}`));
    (await this.db.exec('BEGIN IMMEDIATE'));
    try {
      for (const id of chunkIds) {
        const row = (await this.db.prepare('SELECT refs FROM resource_snapshot_chunks WHERE organizationId=? AND chunkId=?')
          .get(organizationId, id)) as { refs: number } | undefined;
        if (!row) continue;
        if (Number(row.refs) <= 1) {
          (await this.db.prepare('DELETE FROM resource_snapshot_chunks WHERE organizationId=? AND chunkId=?').run(organizationId, id));
          zero.push(id);
        } else (await this.db.prepare('UPDATE resource_snapshot_chunks SET refs=refs-1 WHERE organizationId=? AND chunkId=?')
          .run(organizationId, id));
      }
      (await this.db.exec('COMMIT'));
      return zero;
    } catch (error) { (await this.db.exec('ROLLBACK')); throw error; }
  
    });
  }

  // ─── Worlds, checkpoints, runner leases, usage, and promoted artifacts ───

  async registerWorld(handle: WorldHandleRef, projectId: string, defaults: { runnerPoolId?: string; environmentDigest?: string } = {}): Promise<WorldHandleRef> {
    return this.db.transaction(async () => {
    // A world's handle (generations, checkpoint, checkouts, meta) and its
    // checkpoint pins change under its lock.
    (await this.db.lock(`world:${handle.id}`));

    const latest = (await this.currentWorld(handle.id));
    const generation = handle.generation ?? ((latest?.generation ?? 0) + 1);
    if (latest && generation <= (latest.generation ?? 0)) throw new Error('world generation must increase monotonically');
    const registered: WorldHandleRef = { ...handle, version: 2, provider: handle.provider ?? handle.kind, generation,
      runnerPoolId: handle.runnerPoolId ?? defaults.runnerPoolId ?? 'local',
      environmentDigest: handle.environmentDigest ?? defaults.environmentDigest ?? 'karmax-local',
      meta: { ...handle.meta, projectId } };
    const now = Date.now();
    (await this.db.prepare("UPDATE world_instances SET state='superseded', updatedAt=? WHERE worldId=? AND state!='released'").run(now, handle.id));
    (await this.db.prepare(`INSERT INTO world_instances (worldId, generation, handle, state, createdAt, updatedAt)
      VALUES (?, ?, ?, 'ready', ?, ?)`).run(handle.id, generation, JSON.stringify(registered), now, now));
    return registered;
  
    });
  }

  async currentWorld(worldId: string): Promise<WorldHandleRef | undefined> {
    const r = (await this.db.prepare(`SELECT handle FROM world_instances WHERE worldId=? AND state!='superseded'
      ORDER BY generation DESC LIMIT 1`).get(worldId)) as any;
    return r ? JSON.parse(r.handle) : undefined;
  }

  async worldState(worldId: string): Promise<string | undefined> {
    return ((await this.db.prepare('SELECT state FROM world_instances WHERE worldId=? ORDER BY generation DESC LIMIT 1').get(worldId)) as any)?.state;
  }

  async worldStateSnapshot(worldId: string): Promise<{ state: string; generation: number; createdAt: number; updatedAt: number } | undefined> {
    const row = await this.db.prepare('SELECT state, generation, createdAt, updatedAt FROM world_instances WHERE worldId=? ORDER BY generation DESC LIMIT 1')
      .get(worldId) as { state: string; generation: number; createdAt: number; updatedAt: number } | undefined;
    return row ? { state: row.state, generation: Number(row.generation), createdAt: Number(row.createdAt), updatedAt: Number(row.updatedAt) } : undefined;
  }

  async setWorldState(handle: WorldHandleRef, state: 'ready' | 'parked' | 'hibernated' | 'degraded' | 'released'): Promise<void> {
    return this.db.transaction(async () => {

    (await this.db.prepare('UPDATE world_instances SET state=?, updatedAt=? WHERE worldId=? AND generation=?')
      .run(state, Date.now(), handle.id, handle.generation ?? 1));
  
    });
  }

  async attachWorldCheckpoint(handle: WorldHandleRef, checkpointId: string): Promise<WorldHandleRef> {
    return this.db.transaction(async () => {
    (await this.db.lock(`world:${handle.id}`));

    const current = (await this.currentWorld(handle.id));
    if (!current || (current.generation ?? 1) !== (handle.generation ?? 1)) throw new Error('cannot checkpoint a stale world generation');
    const next = { ...current, checkpointId };
    (await this.db.prepare('UPDATE world_instances SET handle=?, updatedAt=? WHERE worldId=? AND generation=?')
      .run(JSON.stringify(next), Date.now(), handle.id, handle.generation ?? 1));
    return next;
  
    });
  }

  /** Change this world's checkouts (SPEC §11.1, multi-PR): a branch the agent
   *  added, a repository enrolled or retired. The durable handle is what every
   *  later activity re-opens the world from — merge, PR, the terminal — so a
   *  checkout that exists on disk but not here would simply not be merged or
   *  reviewed. `change` gets the list as stored, under the world's lock: several
   *  processes change one world (the gateway, workflow activities), and a list
   *  someone read earlier, or through a narrowed view, would drop what another
   *  added meanwhile (tavya-error 33504715b69cf63f: admin_docs, then admin_docs-2). */
  async updateWorldCheckouts(handle: WorldHandleRef,
    change: (repos: NonNullable<WorldHandleRef['repos']>) => NonNullable<WorldHandleRef['repos']>): Promise<WorldHandleRef> {
    return this.db.transaction(async () => {
    (await this.db.lock(`world:${handle.id}`));

    const current = (await this.currentWorld(handle.id));
    if (!current || (current.generation ?? 1) !== (handle.generation ?? 1)) throw new Error('cannot update a stale world generation');
    const repos = change([...(current.repos ?? [])]);
    // A world that began without checkouts keeps its root as the working
    // directory: the agent's session, files and resources all live there.
    const next = { ...current, repos, ...(!current.repos?.length && repos.length ? { workdir: current.workdir ?? current.root } : {}) };
    (await this.db.prepare('UPDATE world_instances SET handle=?, updatedAt=? WHERE worldId=? AND generation=?')
      .run(JSON.stringify(next), Date.now(), handle.id, handle.generation ?? 1));
    return next;
  
    });
  }

  /** Persist an accepted in-flight retarget on the durable world handle. The
   * immutable base/baseSha remain untouched; only non-pinned repository targets
   * follow the task-level destination. */
  async updateCurrentWorldTarget(worldId: string, target: string): Promise<WorldHandleRef> {
    return this.db.transaction(async () => {
    (await this.db.lock(`world:${worldId}`));

    const current = (await this.currentWorld(worldId));
    if (!current) throw new Error('cannot retarget a missing world');
    const repos = current.repos?.map((repo) => repo.targetPinned === false ? { ...repo, target } : repo);
    const next = { ...current, target, ...(repos ? { repos } : {}) };
    (await this.db.prepare('UPDATE world_instances SET handle=?, updatedAt=? WHERE worldId=? AND generation=?')
      .run(JSON.stringify(next), Date.now(), current.id, current.generation ?? 1));
    return next;
  
    });
  }

  async updateWorldMeta(handle: WorldHandleRef, patch: Record<string, unknown>): Promise<WorldHandleRef> {
    return this.db.transaction(async () => {
    (await this.db.lock(`world:${handle.id}`));

    const current = (await this.currentWorld(handle.id));
    if (!current || (current.generation ?? 1) !== (handle.generation ?? 1)) throw new Error('cannot update a stale world generation');
    const next = { ...current, meta: { ...current.meta, ...patch } };
    (await this.db.prepare('UPDATE world_instances SET handle=?, updatedAt=? WHERE worldId=? AND generation=?')
      .run(JSON.stringify(next), Date.now(), handle.id, handle.generation ?? 1));
    return next;
  
    });
  }

  /** Name `leaseId` as the world's lease, unless its handle already names
   * another active one: then that one stays, and the caller holds a duplicate
   * it must give back (`published: false`). Checking and writing under one
   * world lock is what keeps two openers that were admitted together from
   * each overwriting the other's lease (task #779). */
  async publishWorldLease(handle: WorldHandleRef, leaseId: string, runnerPoolId: string): Promise<{ handle: WorldHandleRef; published: boolean }> {
    return this.db.transaction(async () => {
    (await this.db.lock(`world:${handle.id}`));

    const current = (await this.currentWorld(handle.id));
    if (!current || (current.generation ?? 1) !== (handle.generation ?? 1)) throw new Error('cannot update a stale world generation');
    const named = current.meta?.worldLeaseId;
    if (typeof named === 'string' && named !== leaseId && (await this.worldLease(named))?.state === 'active')
      return { handle: current, published: false };
    const next = { ...current, meta: { ...current.meta, worldLeaseId: leaseId, runnerPoolId } };
    (await this.db.prepare('UPDATE world_instances SET handle=?, updatedAt=? WHERE worldId=? AND generation=?')
      .run(JSON.stringify(next), Date.now(), handle.id, handle.generation ?? 1));
    return { handle: next, published: true };

    });
  }

  /** The worlds that hold a machine or disk at their provider (running,
   * parked or lost), with their tasks, in these projects: what each task holds. */
  async heldWorlds(projectIds: string[]): Promise<Array<{ handle: WorldHandleRef; state: string; updatedAt: number;
    task: TaskPointer & { title: string; status?: string } }>> {
    if (!projectIds.length) return [];
    const rows = (await this.db.prepare(`SELECT w.handle, w.state, w.updatedAt, t.id, ${TASK_NUMBER_SQL}, t.title, t.projectId, t.lastView
      FROM world_instances w JOIN tasks t ON t.id = w.worldId ${TASK_NUMBER_JOINS}
      WHERE w.state IN ('ready', 'parked', 'degraded') AND t.projectId IN (${projectIds.map(() => '?').join(', ')})
      ORDER BY w.updatedAt DESC`).all(...projectIds)) as Array<TaskNumberRow & { handle: string; state: string; updatedAt: number; id: string;
      title: string; projectId: string; lastView: string | null }>;
    return rows.map((row) => {
      let status: string | undefined;
      try { status = row.lastView ? (JSON.parse(row.lastView) as TaskView).status : undefined; } catch { status = undefined; }
      return { handle: JSON.parse(row.handle), state: row.state, updatedAt: Number(row.updatedAt),
        task: { id: row.id, ...taskNumber(row), title: row.title, projectId: row.projectId,
          ...(status ? { status } : {}) } };
    });
  }

  async listWorldInstances(state: string, updatedBefore = Number.MAX_SAFE_INTEGER): Promise<Array<{ handle: WorldHandleRef; state: string; updatedAt: number }>> {
    return ((await this.db.prepare('SELECT handle, state, updatedAt FROM world_instances WHERE state=? AND updatedAt<=? ORDER BY updatedAt')
      .all(state, updatedBefore)) as any[]).map((r) => ({ handle: JSON.parse(r.handle), state: r.state, updatedAt: r.updatedAt }));
  }

  async assertCurrentWorld(handle: WorldHandleRef): Promise<void> {
    const current = (await this.currentWorld(handle.id));
    if (current && (handle.generation ?? 1) !== (current.generation ?? 1))
      throw new Error(`stale world generation ${handle.generation ?? 1}; current is ${current.generation ?? 1}`);
  }

  async saveWorldCheckpoint(checkpoint: WorldCheckpoint): Promise<WorldCheckpoint> {
    return this.db.transaction(async () => {
    // The revisions and storage location it references must outlive it.
    for (const attachmentId of [...new Set((checkpoint.resources ?? []).map((ref) => ref.attachmentId))].sort())
      (await this.lockAttachment(attachmentId, 'key share'));
    (await this.lockStorageLocation(checkpoint.filesystemDelta?.storageLocationId));

    (await this.db.prepare(`INSERT INTO world_checkpoints (id, worldId, generation, projectId, manifest, createdAt, deltaBytes, deltaLocation)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(checkpoint.id, checkpoint.worldId, checkpoint.generation,
        checkpoint.projectId, JSON.stringify(checkpoint), checkpoint.createdAt,
        Math.trunc(Number(checkpoint.filesystemDelta?.bytes ?? 0)) || 0, checkpoint.filesystemDelta?.storageLocationId ?? null));
    return checkpoint;
  
    });
  }

  async pruneWorldCheckpoints(worldId: string): Promise<void> {
    await this.db.transaction(async () => {
      (await this.db.lock(`world:${worldId}`));
      const rows = await this.db.prepare('SELECT manifest FROM world_checkpoints WHERE worldId=? ORDER BY createdAt DESC, id DESC').all(worldId) as any[];
      const checkpoints = rows.map(row => JSON.parse(row.manifest) as WorldCheckpoint);
      const pinned = new Set((await this.kvEntries('fork-checkpoint:')).map(row => row.value));
      for (const row of await this.db.prepare('SELECT handle FROM world_instances WHERE worldId=?').all(worldId) as any[]) {
        const handle = JSON.parse(row.handle) as WorldHandleRef;
        if (handle.checkpointId) pinned.add(handle.checkpointId);
      }
      for (const checkpoint of checkpoints.slice(2)) {
        if (pinned.has(checkpoint.id)) continue;
        if (checkpoint.filesystemDelta) await this.kvSet(`checkpoint-gc:${checkpoint.id}`, checkpointGcEntry(worldId, checkpoint));
      }
    });
  }

  /** Queue for deletion the checkpoints of done or cancelled tasks finished
   * before `olderThan`, whose newest checkpoint is also older and whose world
   * isn't live. Fork pins are kept. Committed work is on the task branch;
   * these hold only the uncommitted leftovers. Failed tasks keep theirs:
   * recovery restores them. Returns how many checkpoints were queued. */
  async expireFinishedWorldCheckpoints(olderThan: number,
    options: { limit?: number; organizationId?: string; projectId?: string } = {}): Promise<number> {
    const { limit = 200, organizationId, projectId } = options;
    const worlds = ((await this.db.prepare(`SELECT w.worldId AS worldId FROM world_checkpoints w
      JOIN tasks t ON t.id=w.worldId
      WHERE json_extract(t.lastView, '$.status') IN ('done', 'cancelled') AND COALESCE(t.completedAt, 0) < ?
        ${organizationId ? 'AND w.projectId IN (SELECT id FROM projects WHERE organizationId=?)' : ''}
        ${projectId ? 'AND w.projectId=?' : ''}
        AND NOT EXISTS (SELECT 1 FROM world_instances wi WHERE wi.worldId=w.worldId AND wi.state IN ('ready', 'parked')
          AND wi.generation=(SELECT MAX(x.generation) FROM world_instances x WHERE x.worldId=w.worldId))
      GROUP BY w.worldId HAVING MAX(w.createdAt) < ? ORDER BY MAX(w.createdAt) LIMIT ?`)
      .all(olderThan, ...(organizationId ? [organizationId] : []), ...(projectId ? [projectId] : []), olderThan, limit)) as Array<{ worldId: string }>)
      .map((row) => String(row.worldId));
    if (!worlds.length) return 0;
    let queued = 0;
    // Counted per committed world: a retried transaction re-runs its callback.
    for (const worldId of worlds) queued += await this.db.transaction(async () => {
      let queuedHere = 0;
      // Pins are added under the world's lock (pinWorldCheckpointForFork).
      (await this.db.lock(`world:${worldId}`));
      const pinned = new Set((await this.kvEntries('fork-checkpoint:')).map((row) => row.value));
      const rows = (await this.db.prepare('SELECT id, manifest FROM world_checkpoints WHERE worldId=?').all(worldId)) as Array<{ id: string; manifest: string }>;
      for (const row of rows) {
        if (pinned.has(String(row.id))) continue;
        const checkpoint = JSON.parse(row.manifest) as WorldCheckpoint;
        if (checkpoint.filesystemDelta) {
          if (await this.kvGet(`checkpoint-gc:${checkpoint.id}`)) continue;
          await this.kvSet(`checkpoint-gc:${checkpoint.id}`, checkpointGcEntry(worldId, checkpoint));
        } else await this.db.prepare('DELETE FROM world_checkpoints WHERE id=?').run(checkpoint.id);
        queuedHere++;
      }
      return queuedHere;
    });
    return queued;
  }

  /** Revision ids that something can still read: an attachment's current
   * revision, an unreleased lease's base, a retained world checkpoint, or a
   * park's incremental baseline. */
  private async referencedResourceRevisionIds(): Promise<Set<string>> {
    return new Set((await loadVersionHolders(async (sql) => (await this.db.prepare(sql).all()) as Array<Record<string, unknown>>))
      .map((holder) => holder.revisionId));
  }

  /** Park-time captures of a task's private resource copy (`metadata.checkpoint`)
   * created before `olderThan` that nothing references any more: the world
   * checkpoint that pointed at them was pruned, or the task ended. */
  async unreferencedCheckpointRevisions(olderThan: number, limit = 100): Promise<ResourceRevision[]> {
    const referenced = (await this.referencedResourceRevisionIds());
    // Every version, for the chains from kept captures to their fork points.
    const revisions = ((await this.db.prepare('SELECT * FROM resource_revisions').all()) as Parameters<typeof resourceRevisionRow>[0][])
      .map(resourceRevisionRow);
    return unreferencedCaptures(revisions, referenced, olderThan).slice(0, limit);
  }

  /** Holds of finished tasks that nothing can need any more (data-retention.ts loadFinishedHolds). */
  async finishedTaskHolds(endedBefore: number): Promise<FinishedHold[]> {
    return loadFinishedHolds(async (sql) => (await this.db.prepare(sql).all()) as Array<Record<string, unknown>>, endedBefore);
  }

  /**
   * End finished tasks' holds: release each lease, delete each baseline and
   * delivery record. Each is rechecked first, in its own transaction: its task
   * must still be finished with nothing to restore, and a record is deleted
   * only if it still holds the same value. Returns the holds released.
   */
  async releaseFinishedHolds(holds: FinishedHold[], endedBefore: number, principalId: string): Promise<FinishedHold[]> {
    const done: FinishedHold[] = [];
    for (const hold of holds) {
      const released = await this.db.transaction(async () => {
        if (!(await this.holdStillFinished(hold, endedBefore))) return false;
        if (hold.kind === 'lease') {
          const lease = (await this.db.prepare(`SELECT l.attachmentId, a.projectId FROM resource_leases l
            LEFT JOIN resource_attachments a ON a.id=l.attachmentId WHERE l.id=?`).get(hold.id)) as { attachmentId: string; projectId: string | null } | undefined;
          const result = await this.db.prepare("UPDATE resource_leases SET state='released', releasedAt=? WHERE id=? AND state<>'released'")
            .run(Date.now(), hold.id);
          if (Number(result.changes) !== 1) return false;
          await this.appendAudit({ principalId, action: 'resource:release', ...(lease?.projectId ? { scopeKey: `project:${lease.projectId}` } : {}),
            detail: { attachmentId: lease?.attachmentId, leaseId: hold.id, taskId: hold.taskId, reason: 'task-finished' } });
          return true;
        }
        return Number((await this.db.prepare('DELETE FROM kv WHERE k=? AND v=?').run(hold.id, hold.value ?? '')).changes) === 1;
      });
      if (released) done.push(hold);
    }
    return done;
  }

  /** {@link loadFinishedHolds}'s rule, for one hold, read now. */
  private async holdStillFinished(hold: FinishedHold, endedBefore: number): Promise<boolean> {
    const finished = async (taskId: string, worldId = taskId) => {
      const task = (await this.db.prepare(`SELECT json_extract(lastView, '$.status') AS status, completedAt, statusChangedAt
        FROM tasks WHERE id=?`).get(taskId)) as Record<string, unknown> | undefined;
      if (!task || !taskEnded(task, endedBefore)) return false;
      const world = (await this.db.prepare('SELECT state FROM world_instances WHERE worldId=? ORDER BY generation DESC LIMIT 1')
        .get(worldId)) as { state: string } | undefined;
      const checkpoint = await this.db.prepare('SELECT 1 FROM world_checkpoints WHERE worldId=? LIMIT 1').get(worldId);
      return nothingToRestore(world?.state, !!checkpoint);
    };
    if (hold.kind === 'lease') {
      const lease = (await this.db.prepare("SELECT revisionId, taskId, worldId FROM resource_leases WHERE id=? AND state<>'released'")
        .get(hold.id)) as { revisionId: string | null; taskId: string; worldId: string } | undefined;
      return !!lease && String(lease.revisionId ?? '') === hold.revisionId && await finished(lease.taskId, lease.worldId);
    }
    if ((await this.kvGet(hold.id)) !== hold.value) return false;
    const [, first = '', , child = ''] = hold.id.split(':');
    return hold.kind === 'baseline' ? finished(first) : (await finished(first)) && finished(child);
  }

  /** Older versions of data in managed storage whose replacement was saved
   * before `replacedBefore`: versions saved before the current one (published,
   * or a sub-task's delivery) with a later non-capture version older than the
   * cutoff. Never a park capture, a version in a bucket the organization
   * connected itself, or one a task can still need: anything referenced, the
   * published version a referenced capture descends from (a restored world's
   * fork point), or the delivery a sub-task's next delivery builds on.
   * Oldest first. The caller deletes each with the targeted reference check. */
  async expiredResourceVersions(replacedBefore: number, limit = 100): Promise<ResourceRevision[]> {
    const rows = ((await this.db.prepare(`SELECT r.*, a.currentRevisionId AS currentId, l.kind AS locationKind
      FROM resource_revisions r JOIN resource_attachments a ON a.id=r.attachmentId
      LEFT JOIN storage_locations l ON l.id=r.storageLocationId
      WHERE a.currentRevisionId IS NOT NULL ORDER BY r.attachmentId, r.createdAt`).all()) as Array<Parameters<typeof resourceRevisionRow>[0]
        & { currentId: string; locationKind: string | null }>);
    const kept = (await this.referencedResourceRevisionIds());
    for (const entry of (await this.kvEntries('resource-delivered:'))) kept.add(entry.value);
    return expiredVersions(rows.map((row) => {
      const revision = resourceRevisionRow(row);
      return { revision, current: String(row.currentId), managed: !revision.storageLocationId || row.locationKind === 'managed' };
    }), kept, replacedBefore).slice(0, limit);
  }

  /** Delete a revision row only if nothing references it now. The caller then
   * deletes its objects; a failure there leaks bytes, never a dangling row.
   * `allowCurrent` also clears it as its attachment's current revision. */
  async deleteResourceRevisionIfUnreferenced(id: string, options: { allowCurrent?: boolean } = {}): Promise<ResourceRevision | undefined> {
    return this.db.transaction(async () => {
      const owner = (await this.getResourceRevision(id))?.attachmentId;
      if (!owner) return undefined;
      // Whatever references a revision holds its attachment's row: under it,
      // the checks below see every reference that will ever commit.
      (await this.lockAttachment(owner, 'update'));
      const revision = (await this.getResourceRevision(id));
      if (!revision) return undefined;
      // Targeted checks, not referencedResourceRevisionIds(): this runs once per deletion.
      const attachment = (await this.getResourceAttachment(revision.attachmentId));
      const current = attachment?.currentRevisionId === id;
      if ((current && !options.allowCurrent) || (await this.resourceRevisionReferencedBesidesCurrent(id, attachment?.projectId))) return undefined;
      if (current) (await this.db.prepare('UPDATE resource_attachments SET currentRevisionId=NULL, updatedAt=? WHERE id=? AND currentRevisionId=?')
        .run(Date.now(), revision.attachmentId, id));
      (await this.db.prepare('DELETE FROM resource_revisions WHERE id=?').run(id));
      return revision;
    });
  }

  private async resourceRevisionReferencedBesidesCurrent(id: string, projectId: string | undefined): Promise<boolean> {
    if ((await this.db.prepare("SELECT 1 FROM resource_leases WHERE state<>'released' AND revisionId=?").get(id))) return true;
    // A Snapshot link (Share this version) of the project pinned it, unexpired: its project's links (idx_file_links_project).
    if (projectId && (await this.db.prepare(`SELECT 1 FROM file_links WHERE projectId=? AND kind='snapshot' AND endedAt IS NULL
      AND (expiresAt IS NULL OR expiresAt > ?) AND pins LIKE ?`).get(projectId, Date.now(), `%"${id}"%`))) return true;
    if ((await this.db.prepare('SELECT 1 FROM world_checkpoints WHERE manifest LIKE ?').get(`%"revisionId":"${id}"%`))) return true;
    if ((await this.kvEntries('resource-checkpoint:')).some((entry) => entry.value.includes(`"revisionId":"${id}"`))) return true;
    if ((await this.kvEntries('resource-pull-request:')).some((entry) => entry.value.includes(`"${id}"`))) return true;
    return (await this.kvEntries('resource-delivery:')).some((entry) => entry.value.includes(`"${id}"`));
  }

  /** Everything an organization keeps in storage, for the storage page and the
   * over-quota policy. Revision sizes are logical bytes: revisions share
   * unchanged chunks, so deleting one frees only what is unique to it, and
   * `repositoryBytes` is what each resource physically stores. */
  async organizationStorageContents(organizationId: string): Promise<{
    attachments: Array<Pick<ResourceAttachment, 'id' | 'projectId' | 'name' | 'storageLocationId' | 'currentRevisionId'>>;
    /** Physical bytes each resource's repository holds in managed storage:
     * every version, deduplicated, as the quota counts them. */
    repositoryBytes: Map<string, number>;
    revisions: Array<Pick<ResourceRevision, 'id' | 'attachmentId' | 'bytes' | 'createdAt' | 'storageLocationId' | 'createdByTaskId'> & { checkpoint: boolean }>;
    checkpoints: Array<{ id: string; projectId: string; worldId: string; bytes: number; createdAt: number; taskStatus?: string }>;
    artifacts: PromotedArtifact[];
  }> {
    const attachments = ((await this.db.prepare(`SELECT id, projectId, name, storageLocationId, currentRevisionId
      FROM resource_attachments WHERE organizationId=? ORDER BY createdAt`).all(organizationId)) as Array<{ id: string; projectId: string;
        name: string; storageLocationId: string | null; currentRevisionId: string | null }>)
      .map((row) => ({ id: String(row.id), projectId: String(row.projectId), name: String(row.name),
        storageLocationId: row.storageLocationId ?? undefined, currentRevisionId: row.currentRevisionId ?? undefined }));
    const revisions = ((await this.db.prepare(`SELECT r.* FROM resource_revisions r JOIN resource_attachments a ON a.id=r.attachmentId
      WHERE a.organizationId=? ORDER BY r.createdAt`).all(organizationId)) as Parameters<typeof resourceRevisionRow>[0][]).map(resourceRevisionRow)
      .map((revision) => ({ id: revision.id, attachmentId: revision.attachmentId, bytes: revision.bytes, createdAt: revision.createdAt,
        storageLocationId: revision.storageLocationId, createdByTaskId: revision.createdByTaskId,
        checkpoint: revision.metadata?.checkpoint === true }));
    const checkpoints = ((await this.db.prepare(`SELECT w.id, w.projectId, w.worldId, w.manifest, w.createdAt,
      json_extract(t.lastView, '$.status') AS taskStatus
      FROM world_checkpoints w JOIN projects p ON p.id=w.projectId LEFT JOIN tasks t ON t.id=w.worldId
      WHERE p.organizationId=? ORDER BY w.createdAt`).all(organizationId)) as Array<{ id: string; projectId: string; worldId: string;
        manifest: string; createdAt: number; taskStatus: string | null }>)
      .map((row) => ({ id: String(row.id), projectId: String(row.projectId), worldId: String(row.worldId),
        bytes: Number((JSON.parse(row.manifest) as WorldCheckpoint).filesystemDelta?.bytes ?? 0), createdAt: Number(row.createdAt),
        ...(row.taskStatus ? { taskStatus: String(row.taskStatus) } : {}) }));
    const queued = new Set((await this.kvEntries('checkpoint-gc:')).map((entry) => entry.key.slice('checkpoint-gc:'.length)));
    const artifacts = ((await this.db.prepare('SELECT * FROM promoted_artifacts WHERE organizationId=? ORDER BY createdAt').all(organizationId)) as Array<
      Omit<PromotedArtifact, 'expiresAt'> & { expiresAt: number | null }>)
      .map((row) => ({ ...row, bytes: Number(row.bytes), createdAt: Number(row.createdAt), expiresAt: row.expiresAt == null ? undefined : Number(row.expiresAt) }));
    const managed = ((await this.db.prepare(`SELECT id FROM storage_locations WHERE organizationId=? AND kind='managed'`)
      .get(organizationId)) as { id?: string } | undefined)?.id ?? null;
    const repositoryBytes = await managedRepositoryBytesByAttachment(this.db, organizationId, managed);
    return { attachments, repositoryBytes, revisions, checkpoints: checkpoints.filter((checkpoint) => !queued.has(checkpoint.id)), artifacts };
  }

  /** What one resource's repository stores, every version deduplicated. */
  async resourceStoredBytes(attachmentId: string): Promise<number> {
    return attachmentRepositoryBytes(this.db, attachmentId);
  }

  /** When an organization's managed storage first exceeded its quota, and which
   * notices it has been sent; undefined while it is within its quota. */
  async storageOverQuota(organizationId: string): Promise<{ since: number; notices: string[] } | undefined> {
    const raw = (await this.kvGet(`storage-over-quota:${organizationId}`));
    if (!raw) return undefined;
    try { const value = JSON.parse(raw); return { since: Number(value.since), notices: Array.isArray(value.notices) ? value.notices.map(String) : [] }; }
    catch { return undefined; }
  }

  async setStorageOverQuota(organizationId: string, value: { since: number; notices: string[] } | undefined): Promise<void> {
    if (value) (await this.kvSet(`storage-over-quota:${organizationId}`, JSON.stringify(value)));
    else (await this.kvDelete(`storage-over-quota:${organizationId}`));
  }

  async pinWorldCheckpointForFork(taskId: string, checkpointId: string): Promise<void> {
    await this.db.transaction(async () => {
      const worldId = ((await this.db.prepare('SELECT worldId FROM world_checkpoints WHERE id=?').get(checkpointId)) as { worldId?: string } | undefined)?.worldId;
      if (worldId) (await this.db.lock(`world:${worldId}`));
      if (!(await this.getWorldCheckpoint(checkpointId))) throw new Error('fork checkpoint is no longer available');
      await this.kvSet(`fork-checkpoint:${taskId}`, checkpointId);
    });
  }

  /** True for exactly one caller: the one whose call removed the record. */
  async completeCheckpointDeletion(checkpointId: string): Promise<boolean> {
    return this.db.transaction(async () => {
      const removed = await this.db.prepare('DELETE FROM world_checkpoints WHERE id=?').run(checkpointId);
      await this.kvDelete(`checkpoint-gc:${checkpointId}`);
      return Number(removed.changes) === 1;
    });
  }

  /** Every checkpoint of a project, including those waiting for collection. */
  async listProjectCheckpoints(projectId: string): Promise<WorldCheckpoint[]> {
    return ((await this.db.prepare('SELECT manifest FROM world_checkpoints WHERE projectId=?').all(projectId)) as Array<{ manifest: string }>)
      .map(row => JSON.parse(row.manifest) as WorldCheckpoint);
  }

  async getWorldCheckpoint(id: string): Promise<WorldCheckpoint | undefined> {
    if (await this.kvGet(`checkpoint-gc:${id}`)) return undefined;
    const r = (await this.db.prepare('SELECT manifest FROM world_checkpoints WHERE id=?').get(id)) as any;
    return r ? JSON.parse(r.manifest) : undefined;
  }

  /** The checkpoints kept of a world, oldest first. */
  async worldCheckpoints(worldId: string): Promise<WorldCheckpoint[]> {
    return ((await this.db.prepare(`SELECT manifest FROM world_checkpoints WHERE worldId=?
      AND NOT EXISTS (SELECT 1 FROM kv WHERE k = 'checkpoint-gc:' || world_checkpoints.id)
      ORDER BY createdAt, id`).all(worldId)) as Array<{ manifest: string }>).map((row) => JSON.parse(row.manifest) as WorldCheckpoint);
  }

  async latestWorldCheckpoint(worldId: string): Promise<WorldCheckpoint | undefined> {
    const r = (await this.db.prepare('SELECT manifest FROM world_checkpoints WHERE worldId=? ORDER BY createdAt DESC LIMIT 1').get(worldId)) as any;
    return r ? JSON.parse(r.manifest) : undefined;
  }

  async upsertWorldProviderConnection(input: {
    organizationId: string;
    provider: string;
    name?: string;
    credentialHandle: string;
    config?: WorldProviderConnection['config'];
    enabled?: boolean;
  }): Promise<WorldProviderConnection> {
    return this.db.transaction(async () => {

    (await this.lockOrganization(input.organizationId));
    // 'installation' owns managed compute accounts (src/world/connections.ts MANAGED_COMPUTE).
    if (input.organizationId !== 'installation' && !(await this.getOrganization(input.organizationId))) throw new Error('organization not found');
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(input.provider)) throw new Error('invalid world provider');
    const existing = (await this.getWorldProviderConnection(input.organizationId, input.provider));
    const now = Date.now();
    const value: WorldProviderConnection = {
      id: existing?.id ?? newId('world-provider'),
      organizationId: input.organizationId,
      provider: input.provider,
      name: input.name?.trim() || existing?.name || providerDisplayName(input.provider),
      credentialHandle: input.credentialHandle,
      config: input.config ?? existing?.config ?? {},
      enabled: input.enabled ?? existing?.enabled ?? true,
      status: existing?.status ?? 'untested',
      lastCheckedAt: existing?.lastCheckedAt,
      lastError: existing?.lastError,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    (await this.db.prepare(`INSERT INTO world_provider_connections
      (id, organizationId, provider, name, credentialHandle, config, enabled, status, lastCheckedAt, lastError, createdAt, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(organizationId, provider) DO UPDATE SET name=excluded.name,
      credentialHandle=excluded.credentialHandle, config=excluded.config, enabled=excluded.enabled,
      status='untested', lastError=NULL, updatedAt=excluded.updatedAt`)
      .run(value.id, value.organizationId, value.provider, value.name, value.credentialHandle,
        JSON.stringify(value.config), value.enabled ? 1 : 0, value.status,
        value.lastCheckedAt ?? null, value.lastError ?? null, value.createdAt, value.updatedAt));
    return (await this.getWorldProviderConnection(input.organizationId, input.provider))!;
  
    });
  }

  async getWorldProviderConnection(organizationId: string, provider: string): Promise<WorldProviderConnection | undefined> {
    const row = (await this.db.prepare('SELECT * FROM world_provider_connections WHERE organizationId=? AND provider=?')
      .get(organizationId, provider)) as any;
    return row ? rowToWorldProviderConnection(row) : undefined;
  }

  async listWorldProviderConnections(organizationId: string): Promise<WorldProviderConnection[]> {
    return ((await this.db.prepare('SELECT * FROM world_provider_connections WHERE organizationId=? ORDER BY createdAt')
      .all(organizationId)) as any[]).map(rowToWorldProviderConnection);
  }

  async setWorldProviderConnectionStatus(organizationId: string, provider: string,
    status: 'ready' | 'error', error?: string): Promise<WorldProviderConnection> {
    return this.db.transaction(async () => {

    const now = Date.now();
    (await this.db.prepare(`UPDATE world_provider_connections SET status=?, lastCheckedAt=?, lastError=?, updatedAt=?
      WHERE organizationId=? AND provider=?`).run(status, now, error?.slice(0, 1000) ?? null, now, organizationId, provider));
    const value = (await this.getWorldProviderConnection(organizationId, provider));
    if (!value) throw new Error('world provider connection not found');
    return value;
  
    });
  }

  /** What the provider account said it allows; null forgets it (a new key). */
  async setWorldProviderConnectionLimits(organizationId: string, provider: string,
    limits: import('../domain/computer-limits.js').ComputerLimits | null): Promise<void> {
    (await this.db.prepare('UPDATE world_provider_connections SET limits=? WHERE organizationId=? AND provider=?')
      .run(limits ? JSON.stringify(limits) : null, organizationId, provider));
  }

  async deleteWorldProviderConnection(organizationId: string, provider: string): Promise<WorldProviderConnection | undefined> {
    return this.db.transaction(async () => {

    const value = (await this.getWorldProviderConnection(organizationId, provider));
    if (value) (await this.db.prepare('DELETE FROM world_provider_connections WHERE organizationId=? AND provider=?')
      .run(organizationId, provider));
    return value;
  
    });
  }

  async createRunnerPool(input: Omit<RunnerPool, 'id' | 'createdAt'> & { id?: string }): Promise<RunnerPool> {
    return this.db.transaction(async () => {

    const pool: RunnerPool = { ...input, id: input.id ?? newId('pool'), createdAt: Date.now() };
    (await this.db.prepare(`INSERT INTO runner_pools (id, organizationId, name, provider, region, mode, capacity, enabled, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,
      provider=excluded.provider, region=excluded.region, mode=excluded.mode, capacity=excluded.capacity, enabled=excluded.enabled`)
      .run(pool.id, pool.organizationId, pool.name, pool.provider, pool.region ?? null, pool.mode,
        JSON.stringify(pool.capacity), pool.enabled ? 1 : 0, pool.createdAt));
    return pool;
  
    });
  }

  async getRunnerPool(id: string): Promise<RunnerPool | undefined> {
    const r = (await this.db.prepare('SELECT * FROM runner_pools WHERE id=?').get(id)) as any;
    return r ? rowToRunnerPool(r) : undefined;
  }

  async listRunnerPools(organizationId: string): Promise<RunnerPool[]> {
    return ((await this.db.prepare('SELECT * FROM runner_pools WHERE organizationId=? ORDER BY createdAt').all(organizationId)) as any[]).map(rowToRunnerPool);
  }

  async deleteRunnerPool(id: string): Promise<RunnerPool | undefined> {
    return this.db.transaction(async () => {

    const owner = (await this.getRunnerPool(id))?.organizationId;
    if (!owner) return undefined;
    // Leases are admitted to its pools, and projects select them, under these locks.
    (await this.db.lock(`org:${owner}`, `world-lease:${owner}`));
    const value = (await this.getRunnerPool(id));
    if (!value) return undefined;
    const leases = Number(((await this.db.prepare("SELECT COUNT(*) n FROM world_leases WHERE runnerPoolId=? AND state!='released'")
      .get(id)) as any).n);
    if (leases) throw new Error('runner pool still has active or queued leases');
    const projects = (await __asyncCollections.filter((await this.listProjects()), async (project) => (await this.effectiveProjectConfig(project)).runnerPoolId === id));
    if (projects.length) throw new Error(`runner pool is selected by ${projects.length} project(s)`);
    (await this.db.prepare('DELETE FROM runner_pools WHERE id=?').run(id));
    return value;
  
    });
  }

  async requestWorldLease(input: { runnerPoolId: string; organizationId: string; projectId: string; taskId: string;
    worldId: string; cpu?: number; memoryMb?: number; gpu?: number; priority?: number;
    /** Its place in the queue, when its caller asked before and kept it (machine-wait.ts placeSince). */
    since?: number }): Promise<{ id: string; acquired: boolean }> {
    return this.db.transaction(async () => {
    // A pool belongs to one organization, so this one key covers the pool's
    // capacity and the organization's active-world and start-rate limits.
    (await this.db.lock(`world-lease:${input.organizationId}`));
    if (this.db.dialect === 'postgres') (await this.db.prepare('SELECT 1 FROM projects WHERE id = ? FOR KEY SHARE').get(input.projectId));

    const pool = (await this.getRunnerPool(input.runnerPoolId));
    if (!pool?.enabled || pool.organizationId !== input.organizationId) throw new Error('runner pool is unavailable');
    const remote = !LOCAL_WORLD_KINDS.includes(pool.provider);
    // Only the pool RunnerPoolService keeps for managed compute is centrally
    // funded; any other pool claiming to be would resell the organization's
    // own account as the installation's (src/world/runners.ts).
    if (remote && this.hosted && pool.mode === 'managed' && !isManagedComputePool(pool))
      throw new Error('centrally funded remote sandbox pools are not enabled; connect the organization provider account');
    // Hosted remote worlds, on the organization's own account or managed
    // compute alike, count against the plan's active worlds.
    const hostedCustomerWorld = remote && this.hosted && (pool.mode === 'customer' || pool.mode === 'managed');
    const project = (await this.getProject(input.projectId));
    const taskProjectId = await this.taskProjectIdAsync(input.taskId);
    if (!project || project.organizationId !== input.organizationId || taskProjectId !== project.id)
      throw new Error('runner admission attribution does not match the organization project and task');
    const resources = { cpu: Math.max(1, input.cpu ?? 2), memoryMb: Math.max(128, input.memoryMb ?? 2048), gpu: Math.max(0, input.gpu ?? 0) };
    if (!hostedCustomerWorld && (resources.cpu > pool.capacity.cpu || resources.memoryMb > pool.capacity.memoryMb || resources.gpu > pool.capacity.gpu
      || pool.capacity.activeWorlds < 1)) throw new Error('world resource request exceeds runner pool capacity');
    const id = newId('lease');
    const now = Date.now();
    (await this.db.exec('BEGIN IMMEDIATE'));
    try {
      const policy = (await this.getOrganizationUsagePolicy(input.organizationId));
      const month = monthWindow(now);
      const organizationBudget = (await this.getOrganizationExecutionPolicy(input.organizationId)).monthlyBudgetMicros;
      if (organizationBudget != null && (await this.usageSummary(input.organizationId, month.from, month.to)).costMicros >= organizationBudget)
        throw new Error('organization monthly cloud budget is exhausted');
      if (project.config.monthlyBudgetMicros != null
        && (await this.usageSummary(input.organizationId, month.from, month.to, project.id)).costMicros >= project.config.monthlyBudgetMicros)
        throw new Error('project monthly cloud budget is exhausted');
      let organizationActive = 0;
      if (remote) {
        organizationActive = Number(((await this.db.prepare(`SELECT COUNT(*) n FROM world_leases l
          JOIN runner_pools p ON p.id=l.runnerPoolId WHERE l.organizationId=? AND l.state='active'
            AND p.provider NOT IN (${LOCAL_KINDS_SQL})`).get(input.organizationId)) as any).n);
      }
      const active = (await this.db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(cpu),0) cpu, COALESCE(SUM(memoryMb),0) memoryMb,
        COALESCE(SUM(gpu),0) gpu FROM world_leases WHERE runnerPoolId=? AND state='active'`).get(pool.id)) as any;
      const acquired = hostedCustomerWorld
        ? organizationActive < policy.maxActiveWorlds
        : Number(active.n) < pool.capacity.activeWorlds && Number(active.cpu) + resources.cpu <= pool.capacity.cpu
          && Number(active.memoryMb) + resources.memoryMb <= pool.capacity.memoryMb && Number(active.gpu) + resources.gpu <= pool.capacity.gpu;
      if (remote && acquired) {
        const recent = Number(((await this.db.prepare(`SELECT COUNT(*) n FROM world_leases l
          JOIN runner_pools p ON p.id=l.runnerPoolId WHERE l.organizationId=? AND l.acquiredAt>=?
            AND p.provider NOT IN (${LOCAL_KINDS_SQL})`).get(input.organizationId, now - 60_000)) as any).n);
        if (recent >= policy.maxRemoteStartsPerMinute) throw new AdmissionBackpressureError('organization remote sandbox start rate limit exceeded');
      }
      (await this.db.prepare(`INSERT INTO world_leases (id, runnerPoolId, organizationId, projectId, taskId, worldId,
        cpu, memoryMb, gpu, priority, state, createdAt, acquiredAt, queuedSince) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, pool.id, input.organizationId, input.projectId, input.taskId, input.worldId, resources.cpu,
          resources.memoryMb, resources.gpu, input.priority ?? 0, acquired ? 'active' : 'queued', now, acquired ? now : null,
          input.since !== undefined && input.since < now ? input.since : null));
      (await this.db.exec('COMMIT'));
      return { id, acquired };
    } catch (error) {
      (await this.db.exec('ROLLBACK'));
      throw error;
    }
  
    });
  }

  async reorderWorldLease(id: string, priority: number): Promise<void> {
    return this.db.transaction(async () => {

    (await this.db.prepare("UPDATE world_leases SET priority=? WHERE id=? AND state='queued'").run(priority, id));
  
    });
  }

  private async promoteQueuedWorldLeases(filter: { runnerPoolId?: string; organizationId?: string; remoteOnly?: boolean }): Promise<string[]> {
    return this.db.transaction(async () => {
    const organizationId = filter.organizationId ?? (filter.runnerPoolId ? (await this.getRunnerPool(filter.runnerPoolId))?.organizationId : undefined);
    if (organizationId) (await this.db.lock(`world-lease:${organizationId}`));

    const queued = filter.runnerPoolId
      ? (await this.db.prepare(`SELECT * FROM world_leases WHERE runnerPoolId=? AND state='queued'
          ORDER BY ${QUEUE_ORDER}`).all(filter.runnerPoolId)) as any[]
      : (await this.db.prepare(`SELECT * FROM world_leases WHERE organizationId=? AND state='queued'
          ORDER BY ${QUEUE_ORDER}`).all(filter.organizationId)) as any[];
    const activated: string[] = [];
    for (const candidate of queued) {
      const pool = (await this.getRunnerPool(candidate.runnerPoolId));
      if (!pool?.enabled || pool.organizationId !== candidate.organizationId) continue;
      const remote = !LOCAL_WORLD_KINDS.includes(pool.provider);
      if (filter.remoteOnly && !remote) continue;
      if (remote && this.hosted && pool.mode === 'managed' && !isManagedComputePool(pool)) continue;
      const hostedCustomerWorld = remote && this.hosted && (pool.mode === 'customer' || pool.mode === 'managed');
      const policy = (await this.getOrganizationUsagePolicy(candidate.organizationId));
      if (remote) {
        const organizationActive = Number(((await this.db.prepare(`SELECT COUNT(*) n FROM world_leases l
          JOIN runner_pools p ON p.id=l.runnerPoolId WHERE l.organizationId=? AND l.state='active'
            AND p.provider NOT IN (${LOCAL_KINDS_SQL})`).get(candidate.organizationId)) as any).n);
        if (organizationActive >= policy.maxActiveWorlds) continue;
        const recent = Number(((await this.db.prepare(`SELECT COUNT(*) n FROM world_leases l
          JOIN runner_pools p ON p.id=l.runnerPoolId WHERE l.organizationId=? AND l.acquiredAt>=?
            AND p.provider NOT IN (${LOCAL_KINDS_SQL})`).get(candidate.organizationId, Date.now() - 60_000)) as any).n);
        if (recent >= policy.maxRemoteStartsPerMinute) continue;
      }
      const project = (await this.getProject(candidate.projectId));
      const month = monthWindow(Date.now());
      const organizationBudget = (await this.getOrganizationExecutionPolicy(candidate.organizationId)).monthlyBudgetMicros;
      if (organizationBudget != null && (await this.usageSummary(candidate.organizationId, month.from, month.to)).costMicros >= organizationBudget) continue;
      if (project?.config.monthlyBudgetMicros != null
        && (await this.usageSummary(candidate.organizationId, month.from, month.to, candidate.projectId)).costMicros >= project.config.monthlyBudgetMicros) continue;
      if (!hostedCustomerWorld) {
        const active = (await this.db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(cpu),0) cpu, COALESCE(SUM(memoryMb),0) memoryMb,
          COALESCE(SUM(gpu),0) gpu FROM world_leases WHERE runnerPoolId=? AND state='active'`).get(pool.id)) as any;
        if (Number(active.n) >= pool.capacity.activeWorlds || Number(active.cpu) + candidate.cpu > pool.capacity.cpu
          || Number(active.memoryMb) + candidate.memoryMb > pool.capacity.memoryMb || Number(active.gpu) + candidate.gpu > pool.capacity.gpu) continue;
      }
      if (Number((await this.db.prepare("UPDATE world_leases SET state='active', acquiredAt=? WHERE id=? AND state='queued'")
        .run(Date.now(), candidate.id)).changes)) activated.push(candidate.id);
    }
    return activated;
  
    });
  }

  /** Re-evaluate customer-funded hosted worlds after a plan change. Downgrades
   * are non-destructive; upgrades immediately admit queued setup work. */
  async reconcileWorldLeaseCapacity(organizationId: string): Promise<string[]> {
    return this.db.transaction(async () => {

    if (!this.hosted) return [];
    // Billing and organization-policy mutations may already own the surrounding
    // transaction. Join it instead of attempting a nested BEGIN (unsupported by
    // both SQLite and PostgreSQL); standalone callers still get an atomic pass.
    const ownsTransaction = !this.db.inTransaction();
    if (ownsTransaction) (await this.db.exec('BEGIN IMMEDIATE'));
    try {
      const activated = (await this.promoteQueuedWorldLeases({ organizationId, remoteOnly: true }));
      if (ownsTransaction) (await this.db.exec('COMMIT'));
      return activated;
    } catch (error) {
      if (ownsTransaction) (await this.db.exec('ROLLBACK'));
      throw error;
    }
  
    });
  }

  async releaseWorldLease(id: string): Promise<string[]> {
    return this.db.transaction(async () => {

    // Lock the organization's leases before this lease's row: promotion holds
    // the same key and then updates queued rows.
    const owner = ((await this.db.prepare('SELECT organizationId FROM world_leases WHERE id=?').get(id)) as { organizationId: string } | undefined)?.organizationId;
    if (owner) (await this.db.lock(`world-lease:${owner}`));
    (await this.db.exec('BEGIN IMMEDIATE'));
    try {
      const lease = (await this.db.prepare('SELECT runnerPoolId, organizationId FROM world_leases WHERE id=?').get(id)) as any;
      if (!lease) { (await this.db.exec('COMMIT')); return []; }
      (await this.db.prepare("UPDATE world_leases SET state='released', releasedAt=? WHERE id=? AND state!='released'").run(Date.now(), id));
      const pool = (await this.getRunnerPool(lease.runnerPoolId));
      const hostedCustomerRemote = !!pool && this.hosted && pool.mode === 'customer'
        && !LOCAL_WORLD_KINDS.includes(pool.provider);
      const activated = hostedCustomerRemote
        ? (await this.promoteQueuedWorldLeases({ organizationId: lease.organizationId, remoteOnly: true }))
        : (await this.promoteQueuedWorldLeases({ runnerPoolId: lease.runnerPoolId }));
      (await this.db.exec('COMMIT'));
      return activated;
    } catch (error) {
      (await this.db.exec('ROLLBACK'));
      throw error;
    }
  
    });
  }

  async worldLease(id: string): Promise<any> {
    return (await this.db.prepare('SELECT * FROM world_leases WHERE id=?').get(id)) as any;
  }

  async activeWorldLeaseCount(worldId: string): Promise<number> {
    return Number(((await this.db.prepare("SELECT COUNT(*) n FROM world_leases WHERE worldId=? AND state='active'")
      .get(worldId)) as any)?.n ?? 0);
  }

  async listWorldLeases(runnerPoolId: string): Promise<any[]> {
    return (await this.db.prepare(`SELECT * FROM world_leases WHERE runnerPoolId=? AND state!='released'
      ORDER BY CASE state WHEN 'active' THEN 0 ELSE 1 END, ${QUEUE_ORDER}`).all(runnerPoolId)) as any[];
  }

  /** Every lease waiting for admission, in the order admission takes them. */
  async queuedWorldLeases(): Promise<any[]> {
    return (await this.db.prepare(`SELECT * FROM world_leases WHERE state='queued' ORDER BY ${QUEUE_ORDER}`).all()) as any[];
  }

  async worldLeasesForTask(taskId: string): Promise<any[]> {
    return (await this.db.prepare(`SELECT * FROM world_leases WHERE taskId=? AND state!='released'
      ORDER BY createdAt`).all(taskId)) as any[];
  }

  /** Dedicated terminal/preview access can legitimately outlive its task's
   * workflow. Runner reconciliation must preserve capacity explicitly owned by
   * one of those live records rather than guessing from world state alone. */
  async worldLeaseHasLiveAccessor(leaseId: string, now = Date.now()): Promise<boolean> {
    const preview = (await this.db.prepare(`SELECT 1 FROM preview_leases
      WHERE runnerLeaseId=? AND revokedAt IS NULL AND expiresAt>? LIMIT 1`).get(leaseId, now));
    if (preview) return true;
    return Boolean((await this.db.prepare(`SELECT 1 FROM executions
      WHERE runnerLeaseId=? AND state IN ('starting','running','stop-requested') LIMIT 1`).get(leaseId)));
  }

  async unreleasedWorldLeases(): Promise<any[]> {
    return (await this.db.prepare(`SELECT * FROM world_leases WHERE state!='released'
      ORDER BY createdAt`).all()) as any[];
  }

  /** Count one use of an operator account that tavya itself drives (an email
   * sent, a Composio tool call, a preview certificate), in a UTC-day bucket.
   * These are the service-limits page's own counts where a provider's API
   * cannot report usage. */
  async countServiceUsage(meter: string, at = Date.now(), n = 1): Promise<void> {
    return this.db.transaction(async () => {
      (await this.db.prepare(`INSERT INTO service_usage_counts (meter, day, count) VALUES (?, ?, ?)
        ON CONFLICT(meter, day) DO UPDATE SET count = service_usage_counts.count + excluded.count`)
        .run(meter, new Date(at).toISOString().slice(0, 10), n));
    });
  }

  /** The sum of a counted meter's buckets from `fromDay` (YYYY-MM-DD, UTC) on. */
  async serviceUsageSince(meter: string, fromDay: string): Promise<number> {
    const row = (await this.db.prepare('SELECT SUM(count) AS n FROM service_usage_counts WHERE meter=? AND day>=?')
      .get(meter, fromDay)) as { n: number | null } | undefined;
    return Number(row?.n ?? 0);
  }

  /** Each counted meter starting with `prefix`, summed from `fromDay` (YYYY-MM-DD, UTC) on. */
  async serviceUsageByPrefix(prefix: string, fromDay: string): Promise<Record<string, number>> {
    const rows = (await this.db.prepare(`SELECT meter, SUM(count) AS n FROM service_usage_counts
      WHERE substr(meter, 1, ?) = ? AND day>=? GROUP BY meter`).all(prefix.length, prefix, fromDay)) as Array<{ meter: string; n: number }>;
    return Object.fromEntries(rows.map((row) => [row.meter, Number(row.n)]));
  }

  async pruneServiceUsage(beforeDay: string): Promise<void> {
    return this.db.transaction(async () => {
      (await this.db.prepare('DELETE FROM service_usage_counts WHERE day<?').run(beforeDay));
    });
  }

  // ── Site analytics (wiki features/site-analytics; src/platform/site-analytics.ts) ──

  /** The salt of `day`'s visitor hashes: the first process to ask sets it, every other gets the same. */
  async siteAnalyticsSalt(day: string, candidate: string): Promise<string> {
    return this.db.transaction(async () => {
      (await this.db.prepare('INSERT INTO site_salts (day, salt) VALUES (?, ?) ON CONFLICT(day) DO NOTHING').run(day, candidate));
      const row = (await this.db.prepare('SELECT salt FROM site_salts WHERE day=?').get(day)) as { salt: string } | undefined;
      return row?.salt ?? candidate;
    });
  }

  /** Add a batch of counts, and count each visitor hash the day has not seen
   * (once as a visitor, once more if they opened sign-up). Safe with several
   * gateway processes: the hashes' primary key decides who is new, and every
   * count is an atomic increment. */
  async recordSiteAnalytics(batch: { counts: SiteAnalyticsCount[]; visitors: SiteVisitorMark[] }): Promise<void> {
    const CHUNK = 200;
    return this.db.transaction(async () => {
      const totals = new Map<string, SiteAnalyticsCount>();
      const add = (count: SiteAnalyticsCount) => {
        const key = [count.day, count.kind, count.path, count.source].join('\n');
        const entry = totals.get(key);
        if (entry) entry.n += count.n; else totals.set(key, { ...count });
      };
      for (const count of batch.counts) add(count);
      const marks = new Map(batch.visitors.map((visitor) => [[visitor.day, visitor.mark, visitor.hash].join('\n'), visitor]));
      // A stable order, so concurrent writers take row locks in the same order.
      const visitors = [...marks.keys()].sort();
      for (let at = 0; at < visitors.length; at += CHUNK) {
        const chunk = visitors.slice(at, at + CHUNK).map((key) => marks.get(key)!);
        const inserted = (await this.db.prepare(`INSERT INTO site_visitors (day, mark, hash) VALUES ${chunk.map(() => '(?, ?, ?)').join(', ')}
          ON CONFLICT DO NOTHING RETURNING day, mark, hash`).all(...chunk.flatMap((visitor) => [visitor.day, visitor.mark, visitor.hash]))) as Array<{ day: string; mark: string; hash: string }>;
        for (const row of inserted) {
          const visitor = marks.get([row.day, row.mark, row.hash].join('\n'))!;
          add({ day: visitor.day, kind: visitor.mark === 'signup' ? 'signup' : 'visitor', path: visitor.path, source: visitor.source, n: 1 });
        }
      }
      const counts = [...totals.keys()].sort().map((key) => totals.get(key)!);
      for (let at = 0; at < counts.length; at += CHUNK) {
        const chunk = counts.slice(at, at + CHUNK);
        (await this.db.prepare(`INSERT INTO site_analytics (day, kind, path, source, count) VALUES ${chunk.map(() => '(?, ?, ?, ?, ?)').join(', ')}
          ON CONFLICT(day, kind, path, source) DO UPDATE SET count = site_analytics.count + excluded.count`)
          .run(...chunk.flatMap((count) => [count.day, count.kind, count.path, count.source, count.n])));
      }
    });
  }

  /** Delete the salts and visitor hashes of days before `beforeDay` (YYYY-MM-DD, UTC). */
  async pruneSiteVisitors(beforeDay: string): Promise<void> {
    return this.db.transaction(async () => {
      (await this.db.prepare('DELETE FROM site_visitors WHERE day<?').run(beforeDay));
      (await this.db.prepare('DELETE FROM site_salts WHERE day<?').run(beforeDay));
    });
  }

  /** The counted rows of the days `fromDay` to `toDay` (inclusive, UTC). */
  async siteAnalyticsRows(fromDay: string, toDay: string): Promise<SiteAnalyticsRow[]> {
    const rows = (await this.db.prepare(`SELECT day, kind, path, source, count FROM site_analytics WHERE day>=? AND day<=?`)
      .all(fromDay, toDay)) as Array<{ day: string; kind: SiteAnalyticsCount['kind']; path: string; source: string; count: number | string }>;
    return rows.map((row) => ({ day: String(row.day), kind: row.kind, path: String(row.path), source: String(row.source), count: Number(row.count) }));
  }

  /** For each organization whose first task (not a draft, not a sub-task) was
   * created, or first task confirmed, between `from` and `to` (epoch ms,
   * inclusive): when. The sign-up funnel's last two steps. */
  async organizationFirstTasks(from: number, to: number): Promise<{ started: number[]; confirmed: number[] }> {
    const rows = (await this.db.prepare(`SELECT MIN(t.createdAt) AS started, MIN(t.completedAt) AS confirmed
      FROM tasks t JOIN projects p ON p.id=t.projectId
      WHERE t.parentTaskId IS NULL AND COALESCE(json_extract(t.params, '$.draft'), 0) = 0
      GROUP BY COALESCE(p.organizationId, 'org_personal')`).all()) as Array<{ started: number | string | null; confirmed: number | string | null }>;
    const within = (value: number | string | null) => value != null && Number(value) >= from && Number(value) <= to;
    return { started: rows.filter((row) => within(row.started)).map((row) => Number(row.started)),
      confirmed: rows.filter((row) => within(row.confirmed)).map((row) => Number(row.confirmed)) };
  }

  /** Seconds of `world.active` metered for one organization and provider that
   * started since `since` (by start time, so idx_usage_org_time serves it). */
  async worldActiveSeconds(organizationId: string, provider: string, since: number): Promise<number> {
    const row = (await this.db.prepare(`SELECT SUM(quantity) AS seconds FROM usage_events
      WHERE organizationId=? AND startedAt>=? AND provider=? AND kind='world.active'`)
      .get(organizationId, since, provider)) as { seconds: number | null } | undefined;
    return Number(row?.seconds ?? 0);
  }

  /** PostgreSQL's server-wide connection use against `max_connections`;
   * undefined on SQLite, which has no connection limit. */
  async databaseConnections(): Promise<{ used: number; max: number } | undefined> {
    if (this.db.dialect !== 'postgres') return undefined;
    const row = (await this.db.prepare(`SELECT COUNT(*) AS used, current_setting('max_connections') AS allowed FROM pg_stat_activity`)
      .get()) as { used: number | string; allowed: number | string };
    return { used: Number(row.used), max: Number(row.allowed) };
  }

  /** Which of these usage ids are recorded, and whom each is booked to. */
  async recordedUsageEvents(ids: string[]): Promise<Map<string, { organizationId: string; taskId?: string; fundingSource?: string }>> {
    const recorded = new Map<string, { organizationId: string; taskId?: string; fundingSource?: string }>();
    for (let offset = 0; offset < ids.length; offset += 500) {
      const batch = ids.slice(offset, offset + 500);
      const rows = (await this.db.prepare(`SELECT id, organizationId, taskId, fundingSource FROM usage_events WHERE id IN (${batch.map(() => '?').join(',')})`)
        .all(...batch)) as Array<{ id: string; organizationId: string; taskId: string | null; fundingSource: string | null }>;
      for (const row of rows) recorded.set(row.id, { organizationId: row.organizationId, ...(row.taskId ? { taskId: row.taskId } : {}),
        ...(row.fundingSource ? { fundingSource: row.fundingSource } : {}) });
    }
    return recorded;
  }

  /** Rebook a provider usage row that the installation's managed feed booked
   * as managed although the machine was the organization's own. */
  async rebookUsageAsOwn(id: string): Promise<void> {
    (await this.db.prepare("UPDATE usage_events SET fundingSource='byok' WHERE id=? AND fundingSource='managed'").run(id));
  }

  /** Move a usage row that no task claimed yet to the organization (and task)
   * it turned out to belong to. Rows already attributed to a task are final. */
  async reattributeUsageEvent(id: string, owner: { organizationId: string; projectId?: string; taskId?: string; worldId?: string }): Promise<void> {
    (await this.db.prepare('UPDATE usage_events SET organizationId=?, projectId=?, taskId=?, worldId=? WHERE id=? AND taskId IS NULL')
      .run(owner.organizationId, owner.projectId ?? null, owner.taskId ?? null, owner.worldId ?? null, id));
  }

  /** Ownership lookups do not need a task's potentially huge transcript. */
  async taskProjectIdAsync(taskId: string): Promise<string | undefined> {
    const [row] = await this.readRows<{ projectId: string }>('SELECT projectId FROM tasks WHERE id=?', [taskId]);
    return row?.projectId;
  }

  /** World admission priority, likewise without the transcript (RT-14). */
  async taskPriority(taskId: string): Promise<number> {
    const [row] = await this.readRows<{ priority: unknown }>("SELECT json_extract(params, '$.priority') AS priority FROM tasks WHERE id=?", [taskId]);
    return Number(row?.priority ?? 0);
  }

  /**
   * The task tree a task belongs to (wiki features/quota-scheduling): its root,
   * the root's priority (sub-tasks share it) and organization, without loading
   * any transcript.
   */
  async taskTree(taskId: string): Promise<{ root: string; priority: number; projectId: string; organizationId: string; createdAt: number } | undefined> {
    let id = taskId;
    for (let hops = 0; hops < 64; hops++) {
      const [row] = await this.readRows<{ parentTaskId: string | null; projectId: string; priority: unknown; createdAt: number;
        organizationId: string | null }>(`SELECT t.parentTaskId, t.projectId, json_extract(t.params, '$.priority') AS priority, t.createdAt,
        p.organizationId FROM tasks t LEFT JOIN projects p ON p.id=t.projectId WHERE t.id=?`, [id]);
      if (!row) return undefined;
      if (!row.parentTaskId) return { root: id, priority: Number(row.priority ?? 0), projectId: row.projectId,
        organizationId: row.organizationId ?? 'org_personal', createdAt: Number(row.createdAt) };
      id = row.parentTaskId;
    }
    return undefined;
  }

  /** Root tasks of an organization created since `since` (ms), oldest first, with their priority (the scheduler's arrival forecast). */
  async rootTaskArrivals(organizationId: string, since: number): Promise<{ id: string; createdAt: number; priority: number }[]> {
    const rows = await this.readRows<{ id: string; createdAt: number; priority: unknown }>(`SELECT t.id, t.createdAt,
      json_extract(t.params, '$.priority') AS priority FROM tasks t JOIN projects p ON p.id=t.projectId
      WHERE COALESCE(p.organizationId, 'org_personal')=? AND t.parentTaskId IS NULL AND t.createdAt>=? ORDER BY t.createdAt`,
    [organizationId, since]);
    return rows.map((r) => ({ id: r.id, createdAt: Number(r.createdAt), priority: Number(r.priority ?? 0) }));
  }

  /** When each of these tasks finished, for those that have. */
  async taskCompletions(ids: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const rows = await this.readRows<{ id: string; completedAt: number | null }>(
        `SELECT id, completedAt FROM tasks WHERE completedAt IS NOT NULL AND id IN (${chunk.map(() => '?').join(',')})`, chunk);
      for (const r of rows) if (r.completedAt != null) out.set(r.id, Number(r.completedAt));
    }
    return out;
  }

  /** Those of these tasks that are gone: deleted, done or cancelled (people's queue orders on them lapse). */
  async endedTasks(ids: string[]): Promise<Set<string>> {
    const live = new Set<string>();
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const rows = await this.readRows<{ id: string; completedAt: number | null; lastView: string | null }>(
        `SELECT id, completedAt, lastView FROM tasks WHERE id IN (${chunk.map(() => '?').join(',')})`, chunk);
      for (const r of rows) {
        let status = '';
        try { status = String(JSON.parse(r.lastView ?? '{}').status ?? ''); } catch {}
        if (r.completedAt == null && status !== 'done' && status !== 'cancelled') live.add(r.id);
      }
    }
    return new Set(ids.filter((id) => !live.has(id)));
  }

  /** An attempt group's size and commitment, without hydrating its attempts (RT-14). */
  async attemptSummary(taskOrIntentId: string): Promise<{ attempts: number; committedAttemptId?: string; otherAttempts?: 'keep' | 'cancel' } | undefined> {
    const [row] = await this.readRows<{ id: string; committedAttemptId: string | null; attempts: number }>(`SELECT i.id, i.committedAttemptId,
      (SELECT COUNT(*) FROM tasks a WHERE a.intentId=i.id) AS attempts FROM task_intents i
      WHERE i.id=COALESCE((SELECT intentId FROM tasks WHERE id=?), ?)`, [taskOrIntentId, taskOrIntentId]);
    if (!row) return undefined;
    return { attempts: Number(row.attempts), ...(row.committedAttemptId ? { committedAttemptId: row.committedAttemptId,
      otherAttempts: (await this.kvGet(`attempt-policy:${row.id}`)) === 'keep' ? 'keep' as const : 'cancel' as const } : {}) };
  }

  async projectOrganizationAsync(projectId: string): Promise<string | undefined> {
    const [row] = await this.readRows<{ organizationId: string | null }>('SELECT organizationId FROM projects WHERE id=?', [projectId]);
    return row ? row.organizationId ?? 'org_personal' : undefined;
  }

  async checkDatabaseAsync(): Promise<void> { await this.readRows('SELECT 1'); }

  async taskAttribution(taskId: string): Promise<{ projectId: string; organizationId: string } | undefined> {
    return (await this.db.prepare(`SELECT tasks.projectId, projects.organizationId FROM tasks
      JOIN projects ON projects.id=tasks.projectId WHERE tasks.id=?`).get(taskId)) as
      { projectId: string; organizationId: string } | undefined;
  }

  async recordUsage(event: Omit<UsageEvent, 'id'> & { id?: string }): Promise<UsageEvent> {
    return this.db.transaction(async () => {

    const value: UsageEvent = { ...event, id: event.id ?? newId('usage') };
    (await this.db.prepare(`INSERT OR IGNORE INTO usage_events (id, organizationId, projectId, taskId, worldId, provider,
      kind, quantity, unit, costMicros, startedAt, endedAt, metadata, fundingSource, costClassification)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(value.id, value.organizationId, value.projectId ?? null, value.taskId ?? null, value.worldId ?? null,
        value.provider, value.kind, value.quantity, value.unit, value.costMicros, value.startedAt, value.endedAt,
        value.metadata ? JSON.stringify(value.metadata) : null, value.fundingSource ?? 'customer',
        value.costClassification ?? (value.costMicros > 0 ? 'incurred' : 'none')));
    const stored = (await this.db.prepare('SELECT fundingSource, costClassification FROM usage_events WHERE id=?').get(value.id)) as any;
    return { ...value, fundingSource: stored?.fundingSource ?? value.fundingSource ?? 'customer',
      costClassification: stored?.costClassification ?? value.costClassification ?? (value.costMicros > 0 ? 'incurred' : 'none') };
  
    });
  }

  /** Idempotent model admission. The stable turn id is the retry key: a retry
   * reuses an active reservation, while a completed turn is rejected rather
   * than billed twice after an acknowledgement loss. */
  async activeAgentUsageAdmissions(organizationId: string): Promise<Array<{ id: string; taskId: string }>> {
    return (await this.db.prepare(`SELECT id, taskId FROM usage_admissions
      WHERE organizationId=? AND kind='agent' AND state='active' ORDER BY createdAt`)
      .all(organizationId)) as Array<{ id: string; taskId: string }>;
  }

  async admitAgentUsage(input: { id: string; organizationId: string; projectId: string; taskId: string;
    provider: string; model?: string; fundingSource: 'managed' | 'byok' | 'customer';
    now?: number; retryOf?: string | string[];
    /** An attempt after the first: what ended the one before (src/domain/turn-admission.ts). */
    restartCause?: RestartCause;
    /** With restartCause `failure`: what kind of failure ended the attempt before. */
    restartFailure?: RestartFailure }): Promise<{ reused: boolean }> {
    return this.db.transaction(async () => {

    const now = input.now ?? Date.now();
    // Active turns, the start rate and the managed spend cap are counted under
    // the organization's usage lock, which finishing a turn also takes.
    (await this.db.lock(`usage:${input.organizationId}`));
    const project = (await this.getProject(input.projectId));
    const taskProjectId = await this.taskProjectIdAsync(input.taskId);
    if (!project || project.organizationId !== input.organizationId || taskProjectId !== project.id)
      throw new Error('usage attribution does not match the organization project and task');
    const entitlements = (await this.organizationEntitlements(input.organizationId));
    if (!entitlements.agentRunAdmissionAllowed) {
      const limit = entitlements.maxMembers ?? 0;
      const extra = Math.max(1, entitlements.currentMemberCount - limit);
      throw new EntitlementError(
        `${entitlements.planName} allows ${limit} organization user${limit === 1 ? '' : 's'}, but this organization has ${entitlements.currentMemberCount}. Remove ${extra} member${extra === 1 ? '' : 's'} in Settings → People & authorization, or restore Team in Plan & billing, to start another agent run.`,
      );
    }
    const policy = (await this.getOrganizationUsagePolicy(input.organizationId));
    if (policy.allowedModelProviders.length && !policy.allowedModelProviders.includes(input.provider))
      throw new Error(`model provider ${input.provider} is not allowed by the organization`);
    if (input.model && policy.allowedModels.length && !policy.allowedModels.includes(input.model))
      throw new Error(`model ${input.model} is not allowed by the organization`);
    (await this.db.exec('BEGIN IMMEDIATE'));
    try {
      for (const priorId of input.retryOf ? [input.retryOf].flat() : []) {
        const previous = (await this.db.prepare('SELECT * FROM usage_admissions WHERE id=?').get(priorId)) as any;
        if (previous) {
          if (previous.organizationId !== input.organizationId || previous.projectId !== input.projectId
            || previous.taskId !== input.taskId || previous.provider !== input.provider)
            throw new Error('usage admission retry key belongs to different attributed work');
          if (previous.state === 'completed')
            throw new Error('this model turn was already completed; refusing duplicate provider admission');
          await this.db.prepare("UPDATE usage_admissions SET state='released', releasedAt=? WHERE id=? AND state='active'")
            .run(now, priorId);
        }
      }
      const existing = (await this.db.prepare('SELECT * FROM usage_admissions WHERE id=?').get(input.id)) as any;
      if (existing) {
        if (existing.organizationId !== input.organizationId || existing.projectId !== input.projectId
          || existing.taskId !== input.taskId || existing.provider !== input.provider
          || existing.fundingSource !== input.fundingSource || (existing.model ?? undefined) !== input.model)
          throw new Error('usage admission retry key belongs to different attributed work');
        if (existing.state === 'active') {
          (await this.db.exec('COMMIT'));
          return { reused: true };
        }
        if (existing.state === 'released') {
          const active = Number(((await this.db.prepare(`SELECT COUNT(*) n FROM usage_admissions
            WHERE organizationId=? AND kind='agent' AND state='active'`).get(input.organizationId)) as any).n);
          if (active >= policy.effectiveMaxActiveAgentTurns) throw new AdmissionBackpressureError('organization active model turn limit reached');
          (await this.db.prepare("UPDATE usage_admissions SET state='active', releasedAt=NULL WHERE id=?").run(input.id));
          (await this.db.exec('COMMIT'));
          return { reused: true };
        }
        (await this.db.exec('COMMIT'));
        throw new Error('this model turn was already completed; refusing duplicate provider admission');
      }
      const minute = now - 60_000;
      const recent = Number(((await this.db.prepare(`SELECT COUNT(*) n FROM usage_admissions
        WHERE organizationId=? AND kind='agent' AND createdAt>=?`).get(input.organizationId, minute)) as any).n);
      if (recent >= policy.maxAgentStartsPerMinute) throw new AdmissionBackpressureError('organization model request rate limit exceeded');
      const active = Number(((await this.db.prepare(`SELECT COUNT(*) n FROM usage_admissions
        WHERE organizationId=? AND kind='agent' AND state='active'`).get(input.organizationId)) as any).n);
      if (active >= policy.effectiveMaxActiveAgentTurns) throw new AdmissionBackpressureError('organization active model turn limit reached');
      (await this.db.prepare(`INSERT INTO usage_admissions (id, organizationId, projectId, taskId, kind, provider, model,
        fundingSource, state, reservedCostMicros, createdAt, restartCause, restartFailure) VALUES (?, ?, ?, ?, 'agent', ?, ?, ?, 'active', ?, ?, ?, ?)`)
        .run(input.id, input.organizationId, input.projectId, input.taskId, input.provider, input.model ?? null,
          input.fundingSource, 0, now, input.restartCause ?? null, input.restartCause === 'failure' ? input.restartFailure ?? null : null));
      (await this.db.exec('COMMIT'));
      return { reused: false };
    } catch (error) {
      try { (await this.db.exec('ROLLBACK')); } catch { /* transaction already committed */ }
      throw error;
    }
  
    });
  }

  /** Undefined completion checkpoints an in-flight cost estimate without releasing
   * concurrency. Replace only estimates, so repeated finalization is idempotent. */
  async finishUsageAdmission(id: string, completed: boolean | undefined, now = Date.now(),
    events: Array<Omit<UsageEvent, 'id'> & { id?: string }> = []): Promise<void> {
    return this.db.transaction(async () => {
    const owner = ((await this.db.prepare('SELECT organizationId FROM usage_admissions WHERE id=?').get(id)) as { organizationId: string } | undefined)?.organizationId
      ?? events[0]?.organizationId;
    if (owner) (await this.db.lock(`usage:${owner}`));

    (await this.db.exec('BEGIN IMMEDIATE'));
    try {
      for (const event of events) {
        await this.recordUsage(event);
        if (event.id === `usage:cost:${id}` && event.kind === 'agent.cost') {
          await this.db.prepare(`UPDATE usage_events SET costMicros=?, costClassification=?, metadata=?
            WHERE id=? AND organizationId=? AND kind='agent.cost' AND costClassification='estimated'`)
            .run(event.costMicros, event.costClassification ?? 'estimated', JSON.stringify(event.metadata ?? {}),
              event.id, event.organizationId);
        }
      }
      if (completed !== undefined) (await this.db.prepare(`UPDATE usage_admissions SET state=?, releasedAt=? WHERE id=? AND state='active'`)
        .run(completed ? 'completed' : 'released', now, id));
      (await this.db.exec('COMMIT'));
    } catch (error) {
      (await this.db.exec('ROLLBACK'));
      throw error;
    }
  
    });
  }

  /** What managed compute cost the provider, per organization and provider,
   * in [from, to): rows of the installation's own accounts (fundingSource
   * 'managed'), machine time and disk, and the model tavya pays for
   * (`agent.cost`, wiki features/included-model), prorated to the window like
   * usageSummary: everything charged to the compute credit. `organizationId`
   * narrows it to one organization. */
  async managedComputeCosts(from: number, to: number, organizationId?: string): Promise<Array<{
    organizationId: string; provider: string; costMicros: number; chargedMicros: number; seconds: number }>> {
    const rows = (await this.db.prepare(`SELECT organizationId, provider, kind, quantity, costMicros, startedAt, endedAt FROM usage_events
      WHERE fundingSource='managed' AND kind IN ('world.active','world.disk','agent.cost')${organizationId ? ' AND organizationId=?' : ''}
        AND startedAt<? AND ((endedAt>startedAt AND endedAt>?) OR (endedAt<=startedAt AND startedAt>=?))`)
      .all(...(organizationId ? [organizationId] : []), to, from, from)) as Array<Record<string, unknown>>;
    const { pricing } = await this.creditPricingByOrganization(organizationId);
    const totals = new Map<string, { organizationId: string; provider: string; costMicros: number; chargedMicros: number; seconds: number }>();
    for (const row of rows) {
      const startedAt = Number(row.startedAt), endedAt = Number(row.endedAt), duration = endedAt - startedAt;
      const share = duration > 0 ? Math.max(0, Math.min(endedAt, to) - Math.max(startedAt, from)) / duration : 1;
      const key = `${row.organizationId}\u0000${row.provider}`;
      const entry = totals.get(key) ?? { organizationId: String(row.organizationId), provider: String(row.provider), costMicros: 0, chargedMicros: 0, seconds: 0 };
      entry.costMicros += Number(row.costMicros) * share;
      // What tavya charges for it: computers at the organization's price when
      // they ran, everything else at cost from the cut-over.
      entry.chargedMicros += usageChargeMicros(pricing(String(row.organizationId)),
        { costMicros: Number(row.costMicros), startedAt, endedAt, kind: String(row.kind), provider: String(row.provider) }, from, to);
      if (row.kind === 'world.active') entry.seconds += Number(row.quantity) * share;
      totals.set(key, entry);
    }
    return [...totals.values()].map((entry) => ({ ...entry, costMicros: Math.round(entry.costMicros),
      chargedMicros: Math.round(entry.chargedMicros), seconds: Math.round(entry.seconds) }));
  }

  /** What tavya's included model spent for an organization (wiki
   * features/included-model): its OpenRouter key reports its whole spend
   * (`totalMicros`, at the provider's price), and what is new since the last
   * reading is booked as managed `agent.cost`, to `taskId` when a turn on it
   * just ended. Under the organization's usage lock, so two readings never
   * book the same spend twice. Returns the micros booked. */
  async bookIncludedModelUsage(input: { organizationId: string; provider: string; totalMicros: number; at: number;
    taskId?: string; projectId?: string }): Promise<number> {
    return this.db.transaction(async () => {
      (await this.db.lock(`usage:${input.organizationId}`));
      const key = `included-model:booked:${input.organizationId}`;
      const booked = Number((await this.kvGet(key)) ?? 0) || 0;
      const delta = Math.round(input.totalMicros) - booked;
      if (delta <= 0) return 0;
      (await this.recordUsage({ id: `usage:${input.provider}:${input.organizationId}:${Math.round(input.totalMicros)}`,
        organizationId: input.organizationId, ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(input.taskId ? { taskId: input.taskId } : {}), provider: input.provider, kind: 'agent.cost', quantity: 0, unit: 'request',
        costMicros: delta, startedAt: input.at, endedAt: input.at, fundingSource: 'managed', costClassification: 'incurred',
        metadata: { costBasis: 'included-model-key-usage', totalMicros: Math.round(input.totalMicros) } }));
      (await this.kvSet(key, String(Math.round(input.totalMicros))));
      return delta;
    });
  }

  /** Compute holds (wiki features/managed-compute § Holds): what managed
   * work about to run reserves against the organization's credit, beside
   * `usage_events` and never billed. A hold reserves its machine's provider
   * cost from `startedAt` to `endsAt` (or `closedAt`, when the work ended
   * sooner), less what the provider has since booked for that task: so it is
   * released as actual usage arrives, and stops counting `COMPUTE_HOLD_SETTLE_MS`
   * after it ends whatever the provider reported. In provider cost micros. */
  async computeHeldCostMicros(organizationId: string, now = Date.now(), exceptId?: string): Promise<number> {
    return Math.round((await this.heldHolds(organizationId, now, exceptId)).reduce((total, hold) => total + hold.costMicros, 0));
  }

  /** What the organization's holds reserve now at tavya's prices: a
   * computer's at its compute multiplier, a lump sum (a generation, a
   * dictated phrase, a paid tool call: holdSpend) at its provider's
   * pass-through price, as each will be charged once booked. */
  async computeHeldChargeMicros(organizationId: string, now = Date.now(), exceptId?: string, pricing?: CreditPricing): Promise<number> {
    const holds = await this.heldHolds(organizationId, now, exceptId);
    if (!holds.length) return 0;
    const prices = pricing ?? await this.creditPricing(organizationId);
    // Provider cost summed per price, then charged: a computer-only sum charges as it always did.
    const byMultiplier = new Map<number, number>();
    for (const hold of holds) {
      const multiplier = creditMultiplierAt(prices, hold, now);
      byMultiplier.set(multiplier, (byMultiplier.get(multiplier) ?? 0) + hold.costMicros);
    }
    return [...byMultiplier].reduce((total, [multiplier, cost]) => total + computeChargeMicros(Math.round(cost), multiplier), 0);
  }

  /** The holds still reserving, each with the provider cost it reserves and
   * the kind of usage it stands in for. */
  private async heldHolds(organizationId: string, now: number, exceptId?: string): Promise<Array<{ costMicros: number; kind: string; provider: string }>> {
    const holds = (await this.db.prepare(`SELECT * FROM compute_holds WHERE organizationId=?
      AND COALESCE(closedAt, endsAt)>?${exceptId ? ' AND id<>?' : ''}`)
      .all(organizationId, now - COMPUTE_HOLD_SETTLE_MS, ...(exceptId ? [exceptId] : []))) as Array<Record<string, unknown>>;
    if (!holds.length) return [];
    const booked = (await this.computeBookedUntil(organizationId, [...new Set(holds.map((hold) => String(hold.taskId ?? '')))]));
    return holds.map((hold) => ({ costMicros: heldCost(hold, booked.get(String(hold.taskId ?? '')), now), provider: String(hold.provider),
      kind: hold.amountMicros != null ? 'agent.cost' : 'world.active' }));
  }

  /** When the provider's booked managed usage of each task ends, per kind. */
  private async computeBookedUntil(organizationId: string, taskIds: string[]): Promise<Map<string, { active: number; disk: number }>> {
    const out = new Map<string, { active: number; disk: number }>();
    const ids = taskIds.filter(Boolean);
    for (let offset = 0; offset < ids.length; offset += 200) {
      const batch = ids.slice(offset, offset + 200);
      const rows = (await this.db.prepare(`SELECT taskId, kind, MAX(endedAt) endedAt FROM usage_events
        WHERE organizationId=? AND fundingSource='managed' AND kind IN ('world.active','world.disk')
          AND taskId IN (${batch.map(() => '?').join(',')}) GROUP BY taskId, kind`).all(organizationId, ...batch)) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const entry = out.get(String(row.taskId)) ?? { active: 0, disk: 0 };
        entry[row.kind === 'world.disk' ? 'disk' : 'active'] = Number(row.endedAt);
        out.set(String(row.taskId), entry);
      }
    }
    return out;
  }

  /** Reserve (or extend) a compute hold until `until`, or as far as the
   * organization's credit allows. Under the organization's usage lock, so two
   * turns of one organization never both take its last dollars. Refused
   * (undefined, nothing changed) when not even `minUntil` fits. `creditMicros`
   * is the month's whole credit at tavya's prices (allowance and top-ups). */
  async holdCompute(input: ComputeHoldInput, creditMicros: number, now = Date.now()): Promise<{ endsAt: number; startedAt: number } | undefined> {
    return this.db.transaction(async () => {
      (await this.db.lock(`usage:${input.organizationId}`));
      const existing = (await this.db.prepare('SELECT * FROM compute_holds WHERE id=?').get(input.id)) as Record<string, unknown> | undefined;
      if (existing && existing.organizationId !== input.organizationId) throw new Error('compute hold belongs to another organization');
      const month = monthWindow(now);
      const used = (await this.managedComputeCosts(month.from, month.to, input.organizationId)).reduce((total, row) => total + row.chargedMicros, 0);
      const pricing = await this.creditPricing(input.organizationId);
      const held = (await this.computeHeldChargeMicros(input.organizationId, now, input.id, pricing));
      const multiplier = computeMultiplierAt(pricing.changes, now);
      const startedAt = existing ? Number(existing.startedAt) : now;
      const row = { ...existing, ...input, startedAt, endsAt: now, closedAt: null };
      const booked = (await this.computeBookedUntil(input.organizationId, [input.taskId ?? ''])).get(input.taskId ?? '');
      // What this work has run since its last booked usage is owed whatever happens next.
      const owed = heldCost(row, booked, now);
      const free = creditMicros - used - held - computeChargeMicros(owed, multiplier);
      const perMs = computeChargeMicros(input.activeMicrosPerHour + input.diskMicrosPerHour, multiplier) / 3_600_000;
      const fits = perMs > 0 ? now + Math.max(0, free) / perMs : Infinity;
      const endsAt = Math.floor(Math.min(input.until, fits));
      if (free <= 0 || endsAt < input.minUntil) return undefined;
      const keep = Math.max(endsAt, existing ? Number(existing.endsAt) : 0);
      (await this.db.prepare(`INSERT INTO compute_holds (id, organizationId, taskId, worldId, provider, purpose,
        activeMicrosPerHour, diskMicrosPerHour, startedAt, endsAt, closedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
        ON CONFLICT(id) DO UPDATE SET activeMicrosPerHour=excluded.activeMicrosPerHour, diskMicrosPerHour=excluded.diskMicrosPerHour,
          endsAt=excluded.endsAt, closedAt=NULL`)
        .run(input.id, input.organizationId, input.taskId ?? null, input.worldId ?? null, input.provider, input.purpose,
          Math.round(input.activeMicrosPerHour), Math.round(input.diskMicrosPerHour), startedAt, keep));
      return { endsAt: keep, startedAt };
    });
  }

  /** Reserve a lump sum (a generation's quote: wiki features/generate),
   * in provider cost micros, until `until` or until closed — when what it
   * actually cost has been booked. Under the organization's usage lock, so
   * two generations never both take its last dollars. Refused (false,
   * nothing changed) when the credit cannot cover it. `creditMicros` as for
   * holdCompute. */
  async holdSpend(input: { id: string; organizationId: string; taskId?: string; provider: string; amountMicros: number; until: number },
    creditMicros: number, now = Date.now()): Promise<boolean> {
    return this.db.transaction(async () => {
      (await this.db.lock(`usage:${input.organizationId}`));
      const month = monthWindow(now);
      const used = (await this.managedComputeCosts(month.from, month.to, input.organizationId)).reduce((total, row) => total + row.chargedMicros, 0);
      const pricing = await this.creditPricing(input.organizationId);
      const held = (await this.computeHeldChargeMicros(input.organizationId, now, input.id, pricing));
      const charge = computeChargeMicros(input.amountMicros, creditMultiplierAt(pricing, { kind: 'agent.cost', provider: input.provider }, now));
      if (creditMicros - used - held - charge < 0) return false;
      // A lump hold names no task for computeBookedUntil: a task's machine
      // usage must not release it; only closing it does.
      (await this.db.prepare(`INSERT INTO compute_holds (id, organizationId, taskId, worldId, provider, purpose,
        activeMicrosPerHour, diskMicrosPerHour, startedAt, endsAt, closedAt, amountMicros) VALUES (?, ?, NULL, NULL, ?, 'generation', 0, 0, ?, ?, NULL, ?)
        ON CONFLICT(id) DO UPDATE SET amountMicros=excluded.amountMicros, endsAt=excluded.endsAt, closedAt=NULL`)
        .run(input.id, input.organizationId, input.provider, now, Math.floor(input.until), Math.round(input.amountMicros)));
      return true;
    });
  }

  /** What open lump-sum holds on `provider` reserve now, provider cost micros. */
  async openSpendHoldsMicros(organizationId: string, provider: string, now = Date.now()): Promise<number> {
    const row = (await this.db.prepare(`SELECT COALESCE(SUM(amountMicros), 0) n FROM compute_holds
      WHERE organizationId=? AND provider=? AND amountMicros IS NOT NULL AND closedAt IS NULL AND endsAt>?`)
      .get(organizationId, provider, now)) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  /** The work a hold covered ended at `at`: what it reserved past then is free. */
  async closeComputeHold(id: string, at = Date.now()): Promise<void> {
    (await this.db.prepare('UPDATE compute_holds SET closedAt=? WHERE id=? AND closedAt IS NULL')
      .run(at, id));
  }

  async computeHold(id: string): Promise<{ id: string; organizationId: string; taskId?: string; provider: string;
    purpose: string; activeMicrosPerHour: number; diskMicrosPerHour: number; startedAt: number; endsAt: number; closedAt?: number } | undefined> {
    const row = (await this.db.prepare('SELECT * FROM compute_holds WHERE id=?').get(id)) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return { id: String(row.id), organizationId: String(row.organizationId), ...(row.taskId ? { taskId: String(row.taskId) } : {}),
      provider: String(row.provider), purpose: String(row.purpose), activeMicrosPerHour: Number(row.activeMicrosPerHour),
      diskMicrosPerHour: Number(row.diskMicrosPerHour), startedAt: Number(row.startedAt), endsAt: Number(row.endsAt),
      ...(row.closedAt != null ? { closedAt: Number(row.closedAt) } : {}) };
  }

  /** Holds long past counting, kept a week for diagnosis. */
  async pruneComputeHolds(now = Date.now()): Promise<number> {
    return Number((await this.db.prepare('DELETE FROM compute_holds WHERE COALESCE(closedAt, endsAt)<?')
      .run(now - 7 * 24 * 60 * 60_000)).changes ?? 0);
  }

  /** A task's usage rows, oldest first: each agent turn's reported tokens
   * (`agent.tokens`) and each stretch of its computer (`world.*`). What a task
   * cost to run (GET /api/tasks/:id/usage; the canary's per-run cost). */
  async taskUsageRows(organizationId: string, taskId: string): Promise<Array<{ kind: string; provider: string; unit: string;
    quantity: number; costMicros: number; startedAt: number; endedAt: number; metadata: Record<string, unknown> }>> {
    const rows = (await this.db.prepare(`SELECT kind, provider, unit, quantity, costMicros, startedAt, endedAt, metadata FROM usage_events
      WHERE organizationId=? AND taskId=? ORDER BY startedAt LIMIT 20000`).all(organizationId, taskId)) as Array<Record<string, unknown>>;
    return rows.map((row) => {
      let metadata: Record<string, unknown> = {};
      try { metadata = JSON.parse(String(row.metadata ?? '{}')) ?? {}; } catch { /* unreadable metadata */ }
      return { kind: String(row.kind), provider: String(row.provider ?? ''), unit: String(row.unit ?? ''), quantity: Number(row.quantity) || 0,
        costMicros: Number(row.costMicros) || 0, startedAt: Number(row.startedAt), endedAt: Number(row.endedAt), metadata };
    });
  }

  /** The task's latest booked managed usage on `provider`, per kind, within
   * `since`: what its machine actually costs, for holds. */
  async latestManagedUsage(organizationId: string, taskId: string, provider: string, since: number): Promise<{
    active?: { costMicros: number; seconds: number; metadata: Record<string, unknown> };
    disk?: { costMicros: number; seconds: number; metadata: Record<string, unknown> } }> {
    const out: Awaited<ReturnType<Store['latestManagedUsage']>> = {};
    for (const kind of ['world.active', 'world.disk'] as const) {
      const row = (await this.db.prepare(`SELECT costMicros, quantity, metadata FROM usage_events WHERE taskId=? AND organizationId=?
        AND fundingSource='managed' AND provider=? AND kind=? AND endedAt>=? AND quantity>0 ORDER BY endedAt DESC LIMIT 1`)
        .get(taskId, organizationId, provider, kind, since)) as Record<string, unknown> | undefined;
      if (!row) continue;
      let metadata: Record<string, unknown> = {};
      try { metadata = JSON.parse(String(row.metadata ?? '{}')) ?? {}; } catch { /* unreadable metadata */ }
      out[kind === 'world.disk' ? 'disk' : 'active'] = { costMicros: Number(row.costMicros), seconds: Number(row.quantity), metadata };
    }
    return out;
  }

  /** Prepaid credit purchases (wiki features/managed-compute § Prepaid
   * credit): credit packs bought by hand and auto top-ups, one-time charges
   * for credit that lasts until used or until `expiresAt`. A row is written
   * before the provider is asked (`charging`), so an uncertain charge is
   * reconciled from the provider's records and never sent twice. */
  async createComputeTopUp(input: { id: string; organizationId: string; creditMicros: number; amountCents: number;
    subscriptionId?: string; requestedAt: number; kind?: ComputeTopUp['kind']; packs?: number; requestKey?: string;
    requestedBy?: string; method?: ComputeTopUp['method'] }): Promise<void> {
    (await this.db.prepare(`INSERT INTO compute_topups (id, organizationId, state, creditMicros, amountCents, subscriptionId, requestedAt,
      kind, packs, requestKey, requestedBy, method)
      VALUES (?, ?, 'charging', ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(input.id, input.organizationId, input.creditMicros, input.amountCents,
      input.subscriptionId ?? null, input.requestedAt, input.kind ?? 'auto', input.packs ?? (Math.round(input.amountCents / 1_000) || 1),
      input.requestKey ?? null, input.requestedBy ?? null, input.method ?? 'saved'));
  }

  /** Moves a purchase on. Credit is given once, by the update that marks it
   * `paid` (from any other state): its `expiresAt` is set then. */
  async updateComputeTopUp(id: string, patch: { state: ComputeTopUp['state']; transactionId?: string; error?: string; settledAt?: number;
    expiresAt?: number; checkoutUrl?: string; taxCents?: number; totalCents?: number }): Promise<void> {
    (await this.db.prepare(`UPDATE compute_topups SET state=?, transactionId=COALESCE(?, transactionId), error=?, settledAt=COALESCE(?, settledAt),
      expiresAt=COALESCE(?, expiresAt), checkoutUrl=COALESCE(?, checkoutUrl), taxCents=COALESCE(?, taxCents), totalCents=COALESCE(?, totalCents)
      WHERE id=? AND state<>'paid'`).run(patch.state, patch.transactionId ?? null, patch.error ?? null, patch.settledAt ?? null,
      patch.expiresAt ?? null, patch.checkoutUrl ?? null, patch.taxCents ?? null, patch.totalCents ?? null, id));
  }

  /** The purchase an Idempotency-Key already made, if any. */
  async computeTopUpByRequest(organizationId: string, requestKey: string): Promise<ComputeTopUp | undefined> {
    const row = await this.db.prepare('SELECT * FROM compute_topups WHERE organizationId=? AND requestKey=?').get(organizationId, requestKey);
    return row ? computeTopUpRow(row as Record<string, unknown>) : undefined;
  }

  /** An organization's purchases, newest first; `organizationId` omitted lists every organization's unsettled ones. */
  async computeTopUps(organizationId?: string, since = 0): Promise<ComputeTopUp[]> {
    const rows = (await (organizationId
      ? this.db.prepare('SELECT * FROM compute_topups WHERE organizationId=? AND requestedAt>=? ORDER BY requestedAt DESC').all(organizationId, since)
      : this.db.prepare(`SELECT * FROM compute_topups WHERE state IN ('charging','uncertain','pending') ORDER BY requestedAt`).all())) as Array<Record<string, unknown>>;
    return rows.map(computeTopUpRow);
  }

  /** Records what an expired purchase still held when it expired (its
   * breakage), once the month it expired in has closed. */
  async setComputeTopUpExpired(id: string, expiredMicros: number): Promise<void> {
    (await this.db.prepare('UPDATE compute_topups SET expiredMicros=? WHERE id=? AND expiredMicros IS NULL').run(expiredMicros, id));
  }

  /** Organizations with paid top-ups: their credit carries a balance across months. */
  async organizationsWithComputeTopUps(): Promise<string[]> {
    return ((await this.db.prepare(`SELECT DISTINCT organizationId FROM compute_topups WHERE state='paid'`).all()) as Array<{ organizationId: string }>)
      .map((row) => String(row.organizationId));
  }

  /** What closed months drew from each purchase, oldest month first. */
  async computeCreditDraws(organizationId: string): Promise<Array<{ month: string; topUpId: string; drawnMicros: number }>> {
    return ((await this.db.prepare('SELECT month, topUpId, drawnMicros FROM compute_credit_draws WHERE organizationId=? ORDER BY month, topUpId')
      .all(organizationId)) as Array<Record<string, unknown>>)
      .map((row) => ({ month: String(row.month), topUpId: String(row.topUpId), drawnMicros: Number(row.drawnMicros) }));
  }

  /** Closes a month for good: its allowance, its total draw and what it drew
   * from each purchase, in one transaction. A month already closed stays as
   * it was (a second closer changes nothing). */
  async closeComputeCreditMonth(organizationId: string, month: string, value: { allowanceMicros: number;
    draws: Array<{ topUpId: string; drawnMicros: number }> }): Promise<boolean> {
    return this.db.transaction(async () => {
      (await this.lockOrganization(organizationId));
      const row = await this.db.prepare('SELECT drawnMicros FROM compute_credit_months WHERE organizationId=? AND month=?').get(organizationId, month) as
        { drawnMicros: number | null } | undefined;
      if (row?.drawnMicros != null) return false;
      const total = value.draws.reduce((sum, draw) => sum + draw.drawnMicros, 0);
      (await this.db.prepare(`INSERT INTO compute_credit_months (organizationId, month, allowanceMicros, drawnMicros) VALUES (?, ?, ?, ?)
        ON CONFLICT(organizationId, month) DO UPDATE SET allowanceMicros=excluded.allowanceMicros, drawnMicros=excluded.drawnMicros`)
        .run(organizationId, month, value.allowanceMicros, total));
      for (const draw of value.draws.filter((entry) => entry.drawnMicros > 0))
        (await this.db.prepare(`INSERT INTO compute_credit_draws (organizationId, month, topUpId, drawnMicros) VALUES (?, ?, ?, ?)
          ON CONFLICT(organizationId, month, topUpId) DO NOTHING`).run(organizationId, month, draw.topUpId, draw.drawnMicros));
      return true;
    });
  }

  /** Per month: the included credit it had (recorded while it runs) and, once
   * closed, how much of the top-up balance its usage drew. */
  async computeCreditMonths(organizationId: string): Promise<Array<{ month: string; allowanceMicros: number; drawnMicros?: number }>> {
    return ((await this.db.prepare('SELECT * FROM compute_credit_months WHERE organizationId=? ORDER BY month').all(organizationId)) as Array<Record<string, unknown>>)
      .map((row) => ({ month: String(row.month), allowanceMicros: Number(row.allowanceMicros),
        ...(row.drawnMicros != null ? { drawnMicros: Number(row.drawnMicros) } : {}) }));
  }

  async setComputeCreditMonth(organizationId: string, month: string, value: { allowanceMicros: number; drawnMicros?: number }): Promise<void> {
    (await this.db.prepare(`INSERT INTO compute_credit_months (organizationId, month, allowanceMicros, drawnMicros) VALUES (?, ?, ?, ?)
      ON CONFLICT(organizationId, month) DO UPDATE SET allowanceMicros=excluded.allowanceMicros,
        drawnMicros=COALESCE(compute_credit_months.drawnMicros, excluded.drawnMicros)`)
      .run(organizationId, month, value.allowanceMicros, value.drawnMicros ?? null));
  }

  /** Machines of the installation's `provider` account running now, across
   * every organization: active leases in managed runner pools. */
  /** CPUs the running worlds on one provider account hold: the installation's
   * managed account (`organizationId` null, across every organization) or an
   * organization's own. A quota shared by all of an account's machines (Google
   * Cloud's CPUS, CPUS_ALL_REGIONS) is weighed against it (compute-router.ts). */
  async runningWorldCpus(provider: string, organizationId: string | null): Promise<number> {
    const row = organizationId === null
      ? await this.db.prepare(`SELECT COALESCE(SUM(l.cpu), 0) n FROM world_leases l JOIN runner_pools p ON p.id=l.runnerPoolId
          WHERE l.state='active' AND p.mode='managed' AND p.provider=? AND p.id=p.organizationId || ':tavya-' || p.provider`).get(provider)
      : await this.db.prepare(`SELECT COALESCE(SUM(l.cpu), 0) n FROM world_leases l JOIN runner_pools p ON p.id=l.runnerPoolId
          WHERE l.state='active' AND p.provider=? AND p.organizationId=? AND p.id<>p.organizationId || ':tavya-' || p.provider`).get(provider, organizationId);
    return Number((row as { n?: number } | undefined)?.n ?? 0);
  }

  /** The machines running on the installation's `provider` account, each
   * with its organization and CPUs (null: the provider's default size). */
  async runningManagedLeases(provider: string): Promise<Array<{ organizationId: string; cpu: number | null; worldId: string; taskId: string }>> {
    return this.runningLeases(provider, null);
  }

  /** The machines running on one provider account: the installation's
   * managed one (`organizationId` null, every organization's) or an
   * organization's own. */
  async runningLeases(provider: string, organizationId: string | null): Promise<Array<{ organizationId: string; cpu: number | null; worldId: string; taskId: string }>> {
    const rows = organizationId === null
      ? await this.db.prepare(`SELECT l.organizationId organizationId, l.cpu cpu, l.worldId worldId, l.taskId taskId FROM world_leases l JOIN runner_pools p ON p.id=l.runnerPoolId
          WHERE l.state='active' AND p.mode='managed' AND p.provider=? AND p.id=p.organizationId || ':tavya-' || p.provider`).all(provider)
      : await this.db.prepare(`SELECT l.organizationId organizationId, l.cpu cpu, l.worldId worldId, l.taskId taskId FROM world_leases l JOIN runner_pools p ON p.id=l.runnerPoolId
          WHERE l.state='active' AND p.provider=? AND p.organizationId=? AND p.id<>p.organizationId || ':tavya-' || p.provider`).all(provider, organizationId);
    return (rows as Array<Record<string, unknown>>).map((row) => ({ organizationId: String(row.organizationId ?? row.organizationid),
      cpu: row.cpu == null ? null : Number(row.cpu), worldId: String(row.worldId ?? row.worldid), taskId: String(row.taskId ?? row.taskid) }));
  }

  /** The task of each machine one organization holds now, on any provider (the compute queue's per-tree share). */
  async activeLeaseTasks(organizationId: string): Promise<string[]> {
    const rows = await this.db.prepare(`SELECT taskId FROM world_leases WHERE state='active' AND organizationId=?`).all(organizationId);
    return (rows as Array<Record<string, unknown>>).map((row) => String(row.taskId ?? row.taskid));
  }

  /** The worlds that exist on one provider account (running or parked): the
   * installation's managed one (`organizationId` null) or an organization's
   * own, with the home disk each was made with. */
  async liveWorlds(provider: string, organizationId: string | null): Promise<Array<{ worldId: string; organizationId: string; state: 'ready' | 'parked'; diskGb?: number }>> {
    const rows = (await this.db.prepare(`SELECT worldId, handle, state FROM world_instances WHERE state IN ('ready', 'parked')`).all()) as Array<Record<string, unknown>>;
    const organizations = new Map<string, string | undefined>();
    const out: Array<{ worldId: string; organizationId: string; state: 'ready' | 'parked'; diskGb?: number }> = [];
    for (const row of rows) {
      let handle: WorldHandleRef & { meta?: Record<string, any> };
      try { handle = JSON.parse(String(row.handle)); } catch { continue; }
      if ((handle.provider ?? handle.kind) !== provider) continue;
      if ((handle.meta?.funding === 'managed') !== (organizationId === null)) continue;
      const projectId = handle.meta?.projectId;
      if (typeof projectId !== 'string') continue;
      if (!organizations.has(projectId)) organizations.set(projectId, (await this.getProject(projectId))?.organizationId);
      const owner = organizations.get(projectId);
      if (!owner || (organizationId !== null && owner !== organizationId)) continue;
      const disk = Number(handle.meta?.machine?.diskGb ?? handle.meta?.computer?.diskGb);
      out.push({ worldId: String(row.worldId ?? row.worldid), organizationId: owner, state: row.state as 'ready' | 'parked',
        ...(Number.isFinite(disk) && disk > 0 ? { diskGb: disk } : {}) });
    }
    return out;
  }

  async runningManagedWorlds(provider: string): Promise<number> {
    return Number(((await this.db.prepare(`SELECT COUNT(*) n FROM world_leases l JOIN runner_pools p ON p.id=l.runnerPoolId
      WHERE l.state='active' AND p.mode='managed' AND p.provider=? AND p.id=p.organizationId || ':tavya-' || p.provider`).get(provider)) as { n?: number } | undefined)?.n ?? 0);
  }

  async usageSummary(organizationId: string, from = 0, to = Date.now() + 1, projectId?: string): Promise<{
    costMicros: number; events: number; byKind: Record<string, number>; byFundingSource: Record<string, number>;
    incurredCostMicros: number; estimatedCostMicros: number; activeReservationsMicros: number;
    byCostClassification: Record<string, number>; byProvider: Record<string, number>; quantities: Record<string, number>;
    requests: { total: number; managed: number; byok: number; customer: number };
    active: { agentTurns: number; worlds: number; executions: number };
  }> {
    const rows = (projectId
      ? (await this.db.prepare(`SELECT kind, provider, fundingSource, costClassification, unit, quantity, costMicros, startedAt, endedAt FROM usage_events
          WHERE organizationId=? AND projectId=? AND startedAt<?
            AND ((endedAt>startedAt AND endedAt>?) OR (endedAt<=startedAt AND startedAt>=?))`)
        .all(organizationId, projectId, to, from, from))
      : (await this.db.prepare(`SELECT kind, provider, fundingSource, costClassification, unit, quantity, costMicros, startedAt, endedAt FROM usage_events
          WHERE organizationId=? AND startedAt<?
            AND ((endedAt>startedAt AND endedAt>?) OR (endedAt<=startedAt AND startedAt>=?))`)
        .all(organizationId, to, from, from))) as any[];
    const byKind: Record<string, number> = {};
    const byFundingSource: Record<string, number> = {};
    const byCostClassification: Record<string, number> = {};
    const byProvider: Record<string, number> = {};
    const quantities: Record<string, number> = {};
    let costMicros = 0;
    for (const row of rows) {
      const startedAt = Number(row.startedAt);
      const endedAt = Number(row.endedAt);
      const duration = endedAt - startedAt;
      const overlap = duration > 0 ? Math.max(0, Math.min(endedAt, to) - Math.max(startedAt, from)) : 0;
      const cost = duration > 0 ? Math.round(Number(row.costMicros) * overlap / duration) : Number(row.costMicros);
      byKind[row.kind] = (byKind[row.kind] ?? 0) + cost;
      byFundingSource[row.fundingSource] = (byFundingSource[row.fundingSource] ?? 0) + cost;
      byCostClassification[row.costClassification] = (byCostClassification[row.costClassification] ?? 0) + cost;
      byProvider[row.provider] = (byProvider[row.provider] ?? 0) + cost;
      quantities[row.unit] = (quantities[row.unit] ?? 0) + Number(row.quantity);
      costMicros += cost;
    }
    const scope = projectId ? ' AND projectId=?' : '';
    const args = projectId ? [organizationId, projectId] : [organizationId];
    const requestRows = (await this.db.prepare(`SELECT fundingSource, COUNT(*) n FROM usage_admissions
      WHERE organizationId=?${scope} AND createdAt>=? AND createdAt<? GROUP BY fundingSource`).all(...args, from, to)) as any[];
    const requests = { total: 0, managed: 0, byok: 0, customer: 0 };
    for (const row of requestRows) {
      const count = Number(row.n);
      requests.total += count;
      const source = String(row.fundingSource) as 'managed' | 'byok' | 'customer';
      if (source === 'managed' || source === 'byok' || source === 'customer') requests[source] += count;
    }
    const active = {
      agentTurns: Number(((await this.db.prepare(`SELECT COUNT(*) n FROM usage_admissions WHERE organizationId=?${scope} AND kind='agent' AND state='active'`).get(...args)) as any).n),
      worlds: Number(((await this.db.prepare(`SELECT COUNT(*) n FROM world_leases WHERE organizationId=?${scope} AND state='active'`).get(...args)) as any).n),
      executions: Number(((await this.db.prepare(`SELECT COUNT(*) n FROM executions WHERE organizationId=?${scope} AND state IN ('starting','running','stop-requested')`).get(...args)) as any).n),
    };
    const activeReservationsMicros = Number(((await this.db.prepare(`SELECT COALESCE(SUM(reservedCostMicros), 0) n
      FROM usage_admissions WHERE organizationId=?${scope} AND fundingSource='managed' AND state='active'
        AND NOT EXISTS (SELECT 1 FROM usage_events WHERE id='usage:cost:' || usage_admissions.id)`)
      .get(...args)) as any).n);
    return { costMicros, incurredCostMicros: byCostClassification.incurred ?? 0,
      estimatedCostMicros: byCostClassification.estimated ?? 0, activeReservationsMicros,
      events: rows.length, byKind, byFundingSource, byCostClassification, byProvider, quantities, requests, active };
  }

  /** Raw rows behind an organization's Insights page (aggregated in
   * `src/platform/insights.ts`). A task's completion is its FIRST published
   * `done` view — later re-saves of a finished task must not count it again, so
   * the minimum is taken over all time and only then windowed. */
  async insightRows(organizationId: string, from: number, now = Date.now()): Promise<{
    completions: Array<{ taskId: string; doneAt: number }>;
    admissions: Array<{ id: string; taskId: string; projectId: string; provider: string; model: string | null; state: string;
      createdAt: number; releasedAt: number | null }>;
    tokens: Array<{ id: string; taskId: string | null; projectId: string | null; provider: string; quantity: number;
      metadata: string | null; startedAt: number }>;
    cardSpend: Array<{ amount: number; currency: string; createdAt: number }>;
  }> {
    const completions = (await this.db.prepare(`SELECT t.id AS taskId, t.completedAt AS doneAt FROM tasks t
      JOIN projects p ON p.id=t.projectId WHERE COALESCE(p.organizationId, 'org_personal')=?
        AND t.completedAt>=?`).all(organizationId, from)) as any[];
    const admissions = (await this.db.prepare(`SELECT id, taskId, projectId, provider, model, state, createdAt, releasedAt
      FROM usage_admissions WHERE organizationId=? AND kind='agent' AND createdAt>=?`).all(organizationId, from)) as any[];
    const tokens = (await this.db.prepare(`SELECT id, taskId, projectId, provider, quantity, metadata, startedAt
      FROM usage_events WHERE organizationId=? AND kind='agent.tokens' AND startedAt>=?`).all(organizationId, from)) as any[];
    const cardSpend = (await this.db.prepare(`SELECT amount, currency, createdAt FROM payment_spend_requests
      WHERE organizationId=? AND createdAt>=? AND (status IN ('authorizing','consumed','settled')
        OR (status='authorized' AND expiresAt>?))`).all(organizationId, from, now)) as any[];
    const num = (value: unknown) => Number(value ?? 0);
    return {
      completions: completions.map((row) => ({ taskId: String(row.taskId), doneAt: num(row.doneAt) })),
      admissions: admissions.map((row) => ({ ...row, createdAt: num(row.createdAt),
        releasedAt: row.releasedAt == null ? null : num(row.releasedAt) })),
      tokens: tokens.map((row) => ({ ...row, quantity: num(row.quantity), startedAt: num(row.startedAt) })),
      cardSpend: cardSpend.map((row) => ({ amount: num(row.amount), currency: String(row.currency || 'usd'), createdAt: num(row.createdAt) })),
    };
  }

  async savePromotedArtifact(artifact: PromotedArtifact): Promise<PromotedArtifact> {
    return this.db.transaction(async () => {

    (await this.db.prepare(`INSERT INTO promoted_artifacts (id, organizationId, projectId, taskId, objectKey, sha256,
      bytes, mediaType, name, createdAt, expiresAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(artifact.id, artifact.organizationId, artifact.projectId, artifact.taskId, artifact.objectKey, artifact.sha256,
        artifact.bytes, artifact.mediaType, artifact.name, artifact.createdAt, artifact.expiresAt ?? null));
    return artifact;
  
    });
  }

  async getPromotedArtifact(id: string): Promise<PromotedArtifact | undefined> {
    const r = (await this.db.prepare('SELECT * FROM promoted_artifacts WHERE id=?').get(id)) as any;
    return r ? { ...r, expiresAt: r.expiresAt ?? undefined } : undefined;
  }

  async listPromotedArtifacts(taskId: string): Promise<PromotedArtifact[]> {
    return ((await this.db.prepare('SELECT * FROM promoted_artifacts WHERE taskId=? ORDER BY createdAt DESC').all(taskId)) as any[])
      .map((row) => ({ ...row, expiresAt: row.expiresAt ?? undefined }));
  }

  /** A project's tasks whose Review attached something, compact: one row per
   * logical task (its principal attempt), with its status, its Review actions
   * and its world (where relative targets sit). For the artifact gallery. */
  async reviewAttachmentTasks(projectId: string): Promise<Array<{ id: string; num?: number; title: string; status?: string;
    stage?: string; actions: ReviewAction[]; world?: WorldHandleRef; createdAt: number; statusChangedAt?: number }>> {
    const rows = (await this.db.prepare(`SELECT t.id, COALESCE(t.num, root.num) AS resolvedNum, t.title, t.createdAt, t.statusChangedAt,
        json_extract(t.lastView, '$.status') AS status, json_extract(t.lastView, '$.stage') AS stage,
        json_extract(t.lastView, '$.reviewInfo.actions') AS actions, json_extract(t.lastView, '$.world') AS world
      FROM tasks t
      JOIN task_intents i ON i.id=t.intentId AND i.principalAttemptId=t.id
      JOIN tasks root ON root.id=i.id
      WHERE t.projectId=? AND t.lastView IS NOT NULL AND ${notPullRequestSql(this.db.dialect)}
        AND json_extract(t.lastView, '$.reviewInfo.actions') IS NOT NULL`).all(projectId)) as any[];
    const parse = (value: unknown) => { try { return typeof value === 'string' ? JSON.parse(value) : value ?? undefined; } catch { return undefined; } };
    return rows.map((row) => ({ id: row.id, ...(row.resolvedNum != null ? { num: Number(row.resolvedNum) } : {}), title: row.title,
      ...(row.status ? { status: String(row.status) } : {}), ...(row.stage ? { stage: String(row.stage) } : {}),
      actions: Array.isArray(parse(row.actions)) ? parse(row.actions) : [], ...(parse(row.world) ? { world: parse(row.world) } : {}),
      createdAt: Number(row.createdAt), ...(row.statusChangedAt != null ? { statusChangedAt: Number(row.statusChangedAt) } : {}) }));
  }

  /** The saved Review copies of a project's tasks, and each task's index of
   * them (`review-artifacts:<task>`: target hash → artifact id). */
  async reviewArtifactsOf(projectId: string, taskIds: string[]): Promise<{ artifacts: Map<string, PromotedArtifact>; indexes: Map<string, Record<string, string>> }> {
    const artifacts = new Map(((await this.db.prepare(`SELECT * FROM promoted_artifacts WHERE projectId=? AND id LIKE 'review-%'`).all(projectId)) as any[])
      .map((row) => [row.id as string, { ...row, bytes: Number(row.bytes), createdAt: Number(row.createdAt),
        expiresAt: row.expiresAt == null ? undefined : Number(row.expiresAt) } as PromotedArtifact]));
    const indexes = new Map<string, Record<string, string>>();
    for (let at = 0; at < taskIds.length; at += 200) {
      const keys = taskIds.slice(at, at + 200).map((id) => `review-artifacts:${id}`);
      const rows = (await this.db.prepare(`SELECT k, v FROM kv WHERE k IN (${keys.map(() => '?').join(', ')})`).all(...keys)) as Array<{ k: string; v: string }>;
      for (const row of rows) { try { indexes.set(row.k.slice('review-artifacts:'.length), JSON.parse(row.v)); } catch { /* unreadable: no saved copies */ } }
    }
    return { artifacts, indexes };
  }

  async deletePromotedArtifact(id: string): Promise<PromotedArtifact | undefined> {
    return this.db.transaction(async () => {

    const artifact = (await this.getPromotedArtifact(id));
    if (artifact) (await this.db.prepare('DELETE FROM promoted_artifacts WHERE id=?').run(id));
    return artifact;
  
    });
  }

  async expiredPromotedArtifacts(now = Date.now()): Promise<PromotedArtifact[]> {
    return ((await this.db.prepare('SELECT * FROM promoted_artifacts WHERE expiresAt IS NOT NULL AND expiresAt<=?').all(now)) as any[])
      .map((row) => ({ ...row, expiresAt: Number(row.expiresAt) }));
  }

  /** A frozen conversation export (`src/store/conversation-exports.ts`). Its
   * identity is content-derived, so recording the same snapshot again only
   * refreshes when it was last used. The organization and project come from
   * the task; an export of an unknown task is not recorded. */
  async recordConversationExport(input: { objectKey: string; taskId: string; role: string; exportId: string;
    bytes: number; usedAt?: number; onlyIfAbsent?: boolean }): Promise<boolean> {
    return this.db.transaction(async () => {
      const task = (await this.db.prepare(`SELECT t.projectId, p.organizationId FROM tasks t JOIN projects p ON p.id=t.projectId
        WHERE t.id=?`).get(input.taskId)) as { projectId: string; organizationId: string | null } | undefined;
      if (!task) return false;
      const usedAt = input.usedAt ?? Date.now();
      const result = (await this.db.prepare(`INSERT INTO conversation_exports
        (objectKey, organizationId, projectId, taskId, role, exportId, bytes, createdAt, usedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(objectKey) DO ${input.onlyIfAbsent ? 'NOTHING' : 'UPDATE SET bytes=excluded.bytes, usedAt=excluded.usedAt'}`)
        .run(input.objectKey, task.organizationId ?? 'org_personal', task.projectId, input.taskId, input.role,
          input.exportId, input.bytes, usedAt, usedAt)) as { changes?: number };
      return Number(result?.changes ?? 1) > 0;
    });
  }

  async touchConversationExport(objectKey: string, now = Date.now()): Promise<void> {
    (await this.db.prepare('UPDATE conversation_exports SET usedAt=? WHERE objectKey=? AND usedAt<?').run(now, objectKey, now));
  }

  async conversationExport(objectKey: string): Promise<{ objectKey: string; organizationId: string; projectId: string;
    taskId: string; role: string; exportId: string; bytes: number; createdAt: number; usedAt: number } | undefined> {
    const row = (await this.db.prepare('SELECT * FROM conversation_exports WHERE objectKey=?').get(objectKey)) as
      { objectKey: string; organizationId: string; projectId: string; taskId: string; role: string; exportId: string;
        bytes: number | string; createdAt: number | string; usedAt: number | string } | undefined;
    return row ? { ...row, bytes: Number(row.bytes), createdAt: Number(row.createdAt), usedAt: Number(row.usedAt) } : undefined;
  }

  /** Exports unused since `usedBefore`, or whose task is gone, oldest first. */
  async expiredConversationExports(usedBefore: number, limit: number): Promise<string[]> {
    return ((await this.db.prepare(`SELECT e.objectKey FROM conversation_exports e LEFT JOIN tasks t ON t.id=e.taskId
      WHERE e.usedAt<=? OR t.id IS NULL ORDER BY e.usedAt LIMIT ?`).all(usedBefore, limit)) as Array<{ objectKey: string }>)
      .map((row) => String(row.objectKey));
  }

  async deleteConversationExport(objectKey: string): Promise<void> {
    (await this.db.prepare('DELETE FROM conversation_exports WHERE objectKey=?').run(objectKey));
  }

  // Agent conversation records moved to the object store (src/agent/history-archive.ts).
  /** The archived copies of a native session, in every config home that has one. */
  async agentHistoryArchives(session: string): Promise<AgentHistoryArchive[]> {
    return ((await this.db.prepare('SELECT * FROM agent_history_archives WHERE session=? ORDER BY home').all(session)) as AgentHistoryRow[])
      .map(agentHistoryArchive);
  }

  async agentHistoryArchive(home: string, session: string): Promise<AgentHistoryArchive | undefined> {
    const row = (await this.db.prepare('SELECT * FROM agent_history_archives WHERE home=? AND session=?').get(home, session)) as AgentHistoryRow | undefined;
    return row ? agentHistoryArchive(row) : undefined;
  }

  /** Every archive, without its file list: for the operator's summary. */
  async agentHistoryArchiveTotals(): Promise<{ count: number; bytes: number; storedBytes: number; local: number }> {
    const row = (await this.db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(bytes), 0) AS bytes, COALESCE(SUM(storedBytes), 0) AS storedBytes,
      COALESCE(SUM(CASE WHEN restoredAt IS NOT NULL THEN 1 ELSE 0 END), 0) AS local FROM agent_history_archives`).get()) as Record<string, unknown>;
    return { count: Number(row.count), bytes: Number(row.bytes), storedBytes: Number(row.storedBytes), local: Number(row.local) };
  }

  /** Mark `session` as in use now and return its archives, under the lock
   * the archive's deletion takes: a deletion either finished before (the
   * caller finds the files missing and restores them) or sees this use and
   * keeps the files. Every reader calls it before looking for the files. */
  async useAgentHistory(session: string, now = Date.now()): Promise<AgentHistoryArchive[]> {
    return this.db.transaction(async () => {
      await this.db.lock(`kv:agent-history:${session}`);
      (await this.db.prepare(`INSERT INTO agent_history_uses (session, usedAt) VALUES (?, ?)
        ON CONFLICT(session) DO UPDATE SET usedAt=excluded.usedAt`).run(session, now));
      return this.agentHistoryArchives(session);
    });
  }

  async agentHistoryUsedAt(session: string): Promise<number | undefined> {
    const row = (await this.db.prepare('SELECT usedAt FROM agent_history_uses WHERE session=?').get(session)) as { usedAt: number | string } | undefined;
    return row ? Number(row.usedAt) : undefined;
  }

  /**
   * Record an archive in one transaction under the session's lock, only if
   * nothing used the session since `usedBefore` and `moveAside()` (the files
   * are as uploaded, and now set aside where a crash can find them) succeeds.
   * Returns the archive it replaced (its objects are the caller's to delete),
   * or `false` when nothing changed.
   */
  async commitAgentHistoryArchive(archive: AgentHistoryArchive, usedBefore: number,
    moveAside: () => boolean): Promise<AgentHistoryArchive | undefined | false> {
    return this.db.transaction(async () => {
      await this.db.lock(`kv:agent-history:${archive.session}`);
      const used = await this.agentHistoryUsedAt(archive.session);
      if (used !== undefined && used >= usedBefore) return false;
      const previous = await this.agentHistoryArchive(archive.home, archive.session);
      // Moving files is not rolled back: a re-run must start over.
      noteExternalEffect();
      if (!moveAside()) return false;
      (await this.db.prepare(`INSERT INTO agent_history_archives
        (id, organizationId, home, provider, session, files, bases, bytes, storedBytes, archivedAt, restoredAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
        ON CONFLICT(home, session) DO UPDATE SET id=excluded.id, organizationId=excluded.organizationId, provider=excluded.provider,
          files=excluded.files, bases=excluded.bases, bytes=excluded.bytes, storedBytes=excluded.storedBytes,
          archivedAt=excluded.archivedAt, restoredAt=NULL`)
        .run(archive.id, archive.organizationId, archive.home, archive.provider, archive.session, JSON.stringify(archive.files),
          JSON.stringify(archive.bases), archive.bytes, archive.storedBytes, archive.archivedAt));
      return previous && previous.id !== archive.id ? previous : undefined;
    });
  }

  async agentHistoryArchiveById(id: string): Promise<AgentHistoryArchive | undefined> {
    const row = (await this.db.prepare('SELECT * FROM agent_history_archives WHERE id=?').get(id)) as AgentHistoryRow | undefined;
    return row ? agentHistoryArchive(row) : undefined;
  }

  async markAgentHistoryRestored(id: string, at = Date.now()): Promise<void> {
    (await this.db.prepare('UPDATE agent_history_archives SET restoredAt=? WHERE id=?').run(at, id));
  }

  /** Sessions used at or after `since`. */
  async agentHistoriesUsedSince(since: number): Promise<Set<string>> {
    return new Set(((await this.db.prepare('SELECT session FROM agent_history_uses WHERE usedAt>=?').all(since)) as Array<{ session: string }>)
      .map((row) => String(row.session)));
  }

  /** Forget uses older than `before`: only recent ones keep files local. */
  async pruneAgentHistoryUses(before: number): Promise<void> {
    (await this.db.prepare('DELETE FROM agent_history_uses WHERE usedAt<?').run(before));
  }

  /** The native sessions tasks still need at hand: the current session of
   * every agent of a task that has not ended before `endedBefore` (running,
   * waiting, failed, or finished since). */
  async heldAgentSessions(endedBefore: number): Promise<Set<string>> {
    const ended = new Set<string>();
    for (const row of (await this.db.prepare(`SELECT id, json_extract(lastView, '$.status') AS status, completedAt, statusChangedAt FROM tasks`)
      .all()) as Array<{ id: string; status?: unknown; completedAt?: unknown; statusChangedAt?: unknown }>)
      if (taskEnded(row, endedBefore)) ended.add(String(row.id));
    const held = new Set<string>();
    for (const row of (await this.db.prepare("SELECT k, v FROM kv WHERE k LIKE 'session:%'").all()) as Array<{ k: string; v: string }>) {
      const taskId = String(row.k).split(':')[1] ?? '';
      if (row.v && !ended.has(taskId)) held.add(String(row.v));
    }
    return held;
  }

  // Delayed deletion of managed objects (src/store/deferred-delete.ts).
  /** `lock` (in a transaction) holds the row: a put clearing it waits for
   * the caller, e.g. a purge deleting the object, to commit. */
  async objectTombstone(key: string, options: { lock?: boolean } = {}): Promise<{ key: string; deletedAt: number; purgeAfter: number } | undefined> {
    const row = (await this.db.prepare(`SELECT deletedAt, purgeAfter FROM object_tombstones WHERE objectKey=?${
      options.lock ? this.forUpdate : ''}`).get(key)) as
      { deletedAt: number | bigint; purgeAfter: number | bigint } | undefined;
    return row ? { key, deletedAt: Number(row.deletedAt), purgeAfter: Number(row.purgeAfter) } : undefined;
  }

  async recordObjectTombstone(key: string, deletedAt: number, purgeAfter: number): Promise<void> {
    (await this.db.prepare(`INSERT INTO object_tombstones (objectKey, deletedAt, purgeAfter) VALUES (?, ?, ?)
      ON CONFLICT(objectKey) DO UPDATE SET deletedAt=excluded.deletedAt, purgeAfter=excluded.purgeAfter`).run(key, deletedAt, purgeAfter));
  }

  async deleteObjectTombstone(key: string): Promise<void> {
    (await this.db.prepare('DELETE FROM object_tombstones WHERE objectKey=?').run(key));
  }

  /** A managed object about to be written (store/object-reconciliation.ts):
   * recorded before its bytes reach the store, so an upload whose record never
   * follows is found and deleted, not left behind unaccounted. */
  async recordPendingObjectWrite(key: string, startedAt: number): Promise<void> {
    (await this.db.prepare(`INSERT INTO pending_object_writes (objectKey, startedAt) VALUES (?, ?)
      ON CONFLICT(objectKey) DO UPDATE SET startedAt=excluded.startedAt`).run(key, startedAt));
  }

  /** With `startedAt`, only if no write of the same key began since. */
  async deletePendingObjectWrite(key: string, startedAt?: number): Promise<void> {
    if (startedAt === undefined) (await this.db.prepare('DELETE FROM pending_object_writes WHERE objectKey=?').run(key));
    else (await this.db.prepare('DELETE FROM pending_object_writes WHERE objectKey=? AND startedAt=?').run(key, startedAt));
  }

  async pendingObjectWrite(key: string): Promise<number | undefined> {
    const row = (await this.db.prepare('SELECT startedAt FROM pending_object_writes WHERE objectKey=?').get(key)) as
      { startedAt: number | bigint } | undefined;
    return row ? Number(row.startedAt) : undefined;
  }

  /** Writes started before `before`, oldest first. */
  async pendingObjectWrites(before: number, limit: number): Promise<Array<{ key: string; startedAt: number }>> {
    return ((await this.db.prepare('SELECT objectKey, startedAt FROM pending_object_writes WHERE startedAt<? ORDER BY startedAt, objectKey LIMIT ?')
      .all(before, limit)) as Array<{ objectKey: string; startedAt: number | bigint }>)
      .map((row) => ({ key: String(row.objectKey), startedAt: Number(row.startedAt) }));
  }

  /**
   * Whether a record still names this managed object, so it must not be
   * deleted: a resource repository file (every pack a revision, lease,
   * checkpoint or candidate needs is one), a pre-restic chunk or manifest, a
   * world checkpoint, a review artifact,
   * a conversation export, an upload in progress. Keys of families no table
   * records answer false: whether such an object may go is not the database's
   * to say (`objectFamily` in store/object-reconciliation.ts). `_` in a key is
   * a LIKE wildcard below: it can only match more, never less.
   */
  async objectKeyReferenced(key: string): Promise<boolean> {
    const parts = key.split('/');
    const exists = async (sql: string, ...params: unknown[]) => !!(await this.db.prepare(sql).get(...params));
    switch (parts[0]) {
      case 'resource-repositories': {
        const [, attachment, place, kind, name] = parts;
        if (!attachment || !place || !kind || parts.length > 5) return false;
        return exists('SELECT 1 FROM resource_repository_files WHERE repository=? AND kind=? AND name=?',
          `${attachment}@${place}`, kind, kind === 'config' ? 'config' : name ?? '');
      }
      case 'resources': {
        const chunk = /^([^/]+)\/chunks\/([^/]+)\.bin$/.exec(parts.slice(1).join('/'));
        if (chunk) return this.hasResourceChunk(chunk[1]!, chunk[2]!);
        if (parts[2] === 'manifests') return exists("SELECT 1 FROM resource_revisions WHERE json_extract(sealedRef, '$.objectKey')=?", key);
        return false;
      }
      case 'git': {
        // git/<organization>/<repository>/<pack>/<part>.bin (world/hosted-git.ts)
        const [, organization, repository, pack] = parts;
        if (!organization || !repository || !pack || parts.length !== 5) return false;
        const row = (await this.db.prepare('SELECT packs FROM hosted_repositories WHERE repositoryId=? AND organizationId=?')
          .get(repository, organization)) as { packs?: string } | undefined;
        return !!row?.packs && (JSON.parse(row.packs) as Array<{ id: string }>).some((each) => each.id === pack);
      }
      case 'checkpoints': return exists("SELECT 1 FROM world_checkpoints WHERE json_extract(manifest, '$.filesystemDelta.objectKey')=?", key);
      case 'artifacts': return exists('SELECT 1 FROM promoted_artifacts WHERE objectKey=?', key);
      case 'conversation-exports': return exists('SELECT 1 FROM conversation_exports WHERE objectKey=?', key);
      case 'agent-histories': return exists('SELECT 1 FROM agent_history_archives WHERE files LIKE ?', `%${JSON.stringify(key)}%`);
      case 'resource-uploads': return exists("SELECT 1 FROM kv WHERE k LIKE 'resource-upload:%' AND v LIKE ?", `%${key}%`);
      default: return false;
    }
  }

  async hasResourceChunk(organizationId: string, chunkId: string): Promise<boolean> {
    return !!(await this.db.prepare('SELECT 1 FROM resource_snapshot_chunks WHERE organizationId=? AND chunkId=?').get(organizationId, chunkId));
  }

  async dueObjectTombstones(now: number, limit: number): Promise<string[]> {
    return ((await this.db.prepare('SELECT objectKey FROM object_tombstones WHERE purgeAfter<=? ORDER BY purgeAfter, objectKey LIMIT ?')
      .all(now, limit)) as Array<{ objectKey: string }>).map((row) => String(row.objectKey));
  }

  async createExecution(input: Omit<ExecutionRecord, 'state' | 'startedAt' | 'heartbeatAt'>
    & Partial<Pick<ExecutionRecord, 'state' | 'startedAt' | 'heartbeatAt'>>): Promise<ExecutionRecord> {
    return this.db.transaction(async () => {

    await this.assertProjectOrganization(input.projectId, input.organizationId);
    const startedAt = input.startedAt ?? Date.now();
    const value: ExecutionRecord = { ...input, state: input.state ?? 'starting', startedAt,
      heartbeatAt: input.heartbeatAt ?? startedAt };
    (await this.db.prepare(`INSERT INTO executions (id, organizationId, projectId, taskId, worldId, generation,
      kind, label, command, server, openUrls, state, startedAt, heartbeatAt, endedAt, exitCode, runnerLeaseId)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(value.id, value.organizationId,
        value.projectId, value.taskId, value.worldId, value.generation, value.kind, value.label,
        value.command ?? null, value.server ? 1 : 0, JSON.stringify(value.openUrls), value.state,
        value.startedAt, value.heartbeatAt, value.endedAt ?? null, value.exitCode ?? null, value.runnerLeaseId ?? null));
    return value;
  
    });
  }

  async execution(id: string): Promise<ExecutionRecord | undefined> {
    const row = (await this.db.prepare('SELECT * FROM executions WHERE id=?').get(id)) as any;
    return row ? rowToExecution(row) : undefined;
  }

  async listExecutions(taskId: string): Promise<ExecutionRecord[]> {
    return ((await this.db.prepare('SELECT * FROM executions WHERE taskId=? ORDER BY startedAt DESC').all(taskId)) as any[])
      .map(rowToExecution);
  }

  async setExecutionRunning(id: string): Promise<void> {
    return this.db.transaction(async () => {

    (await this.db.prepare("UPDATE executions SET state='running', heartbeatAt=? WHERE id=? AND state='starting'").run(Date.now(), id));
  
    });
  }

  async heartbeatExecution(id: string): Promise<void> {
    return this.db.transaction(async () => {

    (await this.db.prepare("UPDATE executions SET heartbeatAt=? WHERE id=? AND state IN ('starting','running','stop-requested')")
      .run(Date.now(), id));
  
    });
  }

  async requestExecutionStop(id: string): Promise<boolean> {
    return this.db.transaction(async () => {

    const result = (await this.db.prepare("UPDATE executions SET state='stop-requested', heartbeatAt=? WHERE id=? AND state IN ('starting','running')")
      .run(Date.now(), id));
    return Number(result.changes) > 0;
  
    });
  }

  async finishExecution(id: string, exitCode: number | null, state?: ExecutionRecord['state']): Promise<void> {
    return this.db.transaction(async () => {

    const finalState = state ?? (exitCode === 0 ? 'succeeded' : 'failed');
    (await this.db.prepare(`UPDATE executions SET state=?, exitCode=?, endedAt=?, heartbeatAt=? WHERE id=?
      AND state NOT IN ('succeeded','failed','cancelled','lost')`).run(finalState, exitCode, Date.now(), Date.now(), id));
  
    });
  }

  async appendExecutionFrame(id: string, data: string, stream: ExecutionFrame['stream'] = 'stdout'): Promise<ExecutionFrame> {
    data = utf8Tail(data, 200_000);
    return this.db.transaction(async () => {

    // Frames are numbered MAX+1 per execution.
    (await this.db.lock(`execution:${id}`));
    (await this.db.exec('BEGIN IMMEDIATE'));
    try {
      const seq = Number(((await this.db.prepare('SELECT COALESCE(MAX(seq),0)+1 seq FROM execution_frames WHERE executionId=?')
        .get(id)) as any)?.seq ?? 1);
      const frame: ExecutionFrame = { executionId: id, seq, ts: Date.now(), stream, data };
      (await this.db.prepare('INSERT INTO execution_frames (executionId, seq, ts, stream, data) VALUES (?, ?, ?, ?, ?)')
        .run(id, seq, frame.ts, stream, data));
      (await this.db.prepare('UPDATE executions SET heartbeatAt=? WHERE id=?').run(frame.ts, id));
      // Bound reconnect storage per execution. Keep complete frame boundaries and
      // trim the oldest rows once their UTF-8 payload exceeds roughly 200 KiB.
      const rows = (await this.db.prepare('SELECT seq, length(CAST(data AS BLOB)) bytes FROM execution_frames WHERE executionId=? ORDER BY seq DESC')
        .all(id)) as any[];
      let bytes = 0;
      let keepFrom = seq;
      for (const row of rows) {
        bytes += Number(row.bytes);
        if (bytes <= 200_000) keepFrom = Number(row.seq);
      }
      (await this.db.prepare('DELETE FROM execution_frames WHERE executionId=? AND seq<?').run(id, keepFrom));
      (await this.db.exec('COMMIT'));
      return frame;
    } catch (error) {
      (await this.db.exec('ROLLBACK'));
      throw error;
    }
  
    });
  }

  async executionFrames(id: string, since = 0): Promise<ExecutionFrame[]> {
    return ((await this.db.prepare('SELECT * FROM execution_frames WHERE executionId=? AND seq>? ORDER BY seq').all(id, since)) as any[])
      .map((row) => ({ executionId: row.executionId, seq: Number(row.seq), ts: Number(row.ts),
        stream: row.stream, data: row.data }));
  }

  async markLostExecutions(staleBefore: number): Promise<string[]> {
    return this.db.transaction(async () => {

    const rows = (await this.db.prepare("SELECT id FROM executions WHERE state IN ('starting','running','stop-requested') AND heartbeatAt<?")
      .all(staleBefore)) as any[];
    // Re-checked per row: a heartbeat or another sweep may have come first.
    const lost: string[] = [];
    for (const row of rows) {
      if ((await this.db.prepare(`SELECT 1 FROM executions WHERE id=? AND state IN ('starting','running','stop-requested') AND heartbeatAt<?${this.forUpdate}`)
        .get(row.id, staleBefore))) {
        (await this.finishExecution(row.id, null, 'lost'));
        lost.push(String(row.id));
      }
    }
    return lost;
  
    });
  }

  async createPreviewLease(lease: PreviewLease): Promise<PreviewLease> {
    return this.db.transaction(async () => {

    const value = { ...lease, hostname: lease.hostname ?? previewHostname(lease.id) };
    (await this.db.prepare(`INSERT INTO preview_leases (id, organizationId, projectId, taskId, worldId, generation,
      port, public, tokenHash, runnerLeaseId, provider, createdBy, createdAt, expiresAt, revokedAt, hostname)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(value.id, value.organizationId,
        value.projectId, value.taskId, value.worldId, value.generation, value.port, value.public ? 1 : 0,
        value.tokenHash ?? null, value.runnerLeaseId ?? null, value.provider, value.createdBy,
        value.createdAt, value.expiresAt, value.revokedAt ?? null, value.hostname ?? null));
    return value;
  
    });
  }

  async previewLease(id: string): Promise<PreviewLease | undefined> {
    const row = (await this.db.prepare('SELECT * FROM preview_leases WHERE id=?').get(id)) as any;
    return row ? rowToPreviewLease(row) : undefined;
  }

  /** The lease a preview host belongs to (each lease has its own). */
  async previewLeaseByHostname(hostname: string): Promise<PreviewLease | undefined> {
    if (!hostname) return undefined;
    const row = await this.db.prepare('SELECT * FROM preview_leases WHERE hostname=?').get(hostname.toLowerCase());
    return row ? rowToPreviewLease(row) : undefined;
  }

  async listPreviewLeases(taskId: string): Promise<PreviewLease[]> {
    return ((await this.db.prepare('SELECT * FROM preview_leases WHERE taskId=? ORDER BY createdAt DESC').all(taskId)) as any[])
      .map(rowToPreviewLease);
  }

  async revokePreviewLease(id: string): Promise<PreviewLease | undefined> {
    return this.db.transaction(async () => {

    if (this.db.dialect === 'postgres') (await this.db.prepare('SELECT 1 FROM preview_leases WHERE id = ? FOR UPDATE').get(id));
    const lease = (await this.previewLease(id));
    if (lease && !lease.revokedAt) (await this.db.prepare('UPDATE preview_leases SET revokedAt=? WHERE id=?').run(Date.now(), id));
    return lease;
  
    });
  }

  async expiredPreviewLeases(now = Date.now()): Promise<PreviewLease[]> {
    return ((await this.db.prepare('SELECT * FROM preview_leases WHERE revokedAt IS NULL AND expiresAt<=?').all(now)) as any[])
      .map(rowToPreviewLease);
  }

  /** Caddy's on-demand TLS gate. It asks only whether karmax issued the name:
   * a stopped or expired preview keeps its certificate for a grace period so
   * the browser gets karmax's "preview stopped" page over HTTPS rather than a
   * bare TLS failure (task 364). Liveness is enforced per request. */
  async previewHostnameAllowed(hostname: string, now = Date.now()): Promise<boolean> {
    if (!hostname) return false;
    return Boolean((await this.db.prepare(`SELECT 1 FROM preview_leases
      WHERE hostname=? AND expiresAt>? LIMIT 1`).get(hostname.toLowerCase(), now - PREVIEW_TLS_GRACE_MS)));
  }

  /** Caddy asked to issue a certificate for a live preview hostname. Each
   * hostname is counted once, toward Let's Encrypt's weekly limit of new
   * certificates per registered domain; a lease's later asks are renewals or
   * retries of the same request. */
  async recordPreviewCertificateRequest(hostname: string, now = Date.now()): Promise<void> {
    return this.db.transaction(async () => {
      const first = (await this.db.prepare('UPDATE preview_leases SET tlsRequestedAt=? WHERE hostname=? AND tlsRequestedAt IS NULL')
        .run(now, hostname.toLowerCase()));
      if (Number(first.changes)) (await this.countServiceUsage('letsencrypt.certificates', now));
    });
  }

  // ─── Cards (payment resources; SPEC §7.6) ────────────────────────────────────

  /** Keep policy accounting and reservation insertion atomic across workers. */
  async paymentTransaction<T>(fn: () => T | Promise<T>): Promise<T> {
    return this.db.transaction(async () => {

    const nested = this.db.inTransaction();
    if (!nested) (await this.db.exec('BEGIN IMMEDIATE'));
    try {
      if (this.db.dialect === 'postgres') (await this.db.exec('LOCK TABLE cards, payment_spend_requests, approval_budgets IN SHARE ROW EXCLUSIVE MODE'));
      const result = await fn();
      if (!nested) (await this.db.exec('COMMIT'));
      return result;
    } catch (error) {
      if (!nested) (await this.db.exec('ROLLBACK'));
      throw error;
    }
  
    });
  }

  async createCard(c: { id: string; provider: string; scope: 'project' | 'organization' | 'global' | 'user'; scopeId?: string;
    label: string; cap: number; available: number; merchantLock?: string[]; createdAt: number;
    externalId?: string; currency?: string; status?: string; cardholderId?: string; last4?: string; sharing?: unknown; note?: string;
    /** The person who wrote `note` (`user:<id>`). */ noteBy?: string }) {
    return this.db.transaction(async () => {

    (await this.paymentTransaction(async () => {
      c.label = c.label.trim();
      // A person's card is named among their own cards; any other within its organization.
      const siblings = c.scope === 'user' ? (await this.listUserCards(c.scopeId!)).filter((card) => card.status !== 'canceled')
        : (await this.listOrganizationCards((c.scope === 'project' ? (await this.getProject(c.scopeId!))?.organizationId
          : c.scope === 'organization' ? c.scopeId : 'org_personal') ?? 'org_personal'));
      if (!c.label || siblings.some(card => card.label.trim().toLowerCase() === c.label.toLowerCase()))
        throw new Error(c.scope === 'user' ? 'Card name must be unique among your cards' : 'Card name must be unique in the organization');
      (await this.db
        .prepare(`INSERT INTO cards (id, provider, scope, scopeId, label, cap, available, merchantLock, createdAt,
          externalId, currency, status, cardholderId, last4, sharing, note, noteBy, noteAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(c.id, c.provider, c.scope, c.scopeId ?? null, c.label, c.cap, c.available,
          c.merchantLock ? JSON.stringify(c.merchantLock) : null, c.createdAt, c.externalId ?? null,
          c.currency ?? 'usd', c.status ?? 'active', c.cardholderId ?? null, c.last4 ?? null,
          c.sharing === undefined ? null : JSON.stringify(c.sharing), c.note || null,
          c.note && c.noteBy ? c.noteBy : null, c.note && c.noteBy ? c.createdAt : null));
    }));
  
    });
  }

  async getCard(id: string): Promise<any> {
    const r = (await this.db.prepare('SELECT * FROM cards WHERE id = ?').get(id)) as any;
    return r ? cardRow(r) : undefined;
  }
  /**
   * Cards visible in a scope: a project sees its own project cards plus its
   * organization's cards; an organization view sees its own cards. Legacy
   * `scope='global'` cards (created before cards were org-scoped) remain visible
   * to the personal organization only, so a hosted tenant never spends from
   * another tenant's — or the installation's — card.
   */
  async listCards(projectId?: string, organizationId?: string): Promise<any[]> {
    const org = organizationId ?? (projectId ? (await this.getProject(projectId))?.organizationId : undefined) ?? 'org_personal';
    const legacyGlobal = org === 'org_personal' ? " OR scope='global'" : '';
    const rows = projectId
      ? ((await this.db.prepare(`SELECT * FROM cards WHERE (scope='organization' AND scopeId=?) OR (scope='project' AND scopeId=?)${legacyGlobal} ORDER BY createdAt`).all(org, projectId)) as any[])
      : ((await this.db.prepare(`SELECT * FROM cards WHERE (scope='organization' AND scopeId=?)${legacyGlobal} ORDER BY createdAt`).all(org)) as any[]);
    return rows.map(cardRow);
  }
  /** Every card funded by an organization, including cards narrowed to one of
   * its projects. Used for balance accounting and safe provider disconnect. */
  async listOrganizationCards(organizationId: string): Promise<any[]> {
    const legacyGlobal = organizationId === 'org_personal' ? " OR c.scope='global'" : '';
    return ((await this.db.prepare(`SELECT c.* FROM cards c LEFT JOIN projects p
      ON c.scope='project' AND c.scopeId=p.id
      WHERE (c.scope='organization' AND c.scopeId=?)
        OR (c.scope='project' AND p.organizationId=?)${legacyGlobal}
      ORDER BY c.createdAt`).all(organizationId, organizationId)) as any[]).map(cardRow);
  }
  /** A person's own cards (wiki features/personal-items § Cards), whatever their status. */
  async listUserCards(userId: string): Promise<any[]> {
    return ((await this.db.prepare(`SELECT * FROM cards WHERE scope='user' AND scopeId=? ORDER BY createdAt, id`).all(userId)) as unknown[]).map(cardRow);
  }
  /** The active cards of these people (an organization's members), in one read. */
  async listPersonalCards(userIds: string[]): Promise<any[]> {
    if (!userIds.length) return [];
    return ((await this.db.prepare(`SELECT * FROM cards WHERE scope='user' AND scopeId IN (${userIds.map(() => '?').join(', ')})
      AND status NOT IN ('canceled', 'inactive') ORDER BY createdAt, id`).all(...userIds)) as unknown[]).map(cardRow);
  }
  /** Account closure: a person's cards go (their secrets go with their data key). */
  async deleteUserCards(userId: string): Promise<void> {
    (await this.db.prepare(`DELETE FROM cards WHERE scope='user' AND scopeId=?`).run(userId));
  }
  async getCardByExternalId(provider: string, externalId: string): Promise<any> {
    const row = (await this.db.prepare('SELECT * FROM cards WHERE provider=? AND externalId=?').get(provider, externalId)) as any;
    return row ? cardRow(row) : undefined;
  }
  async updateCard(id: string, patch: { available?: number; cap?: number; status?: string; last4?: string; label?: string; sharing?: unknown;
    /** `null` (or '') clears it. */
    note?: string | null;
    /** With `note`: the person who wrote it (`user:<id>`), recorded with the time. */
    noteBy?: string;
    /** `null` (or []) clears it: any merchant. */
    merchantLock?: string[] | null }) {
    return this.db.transaction(async () => {

    // One statement: an omitted field keeps the row's value at the write, not
    // a value read earlier. Balance changes run in paymentTransaction.
    (await this.db.prepare(`UPDATE cards SET available=COALESCE(?, available), cap=COALESCE(?, cap),
      status=COALESCE(?, status), last4=COALESCE(?, last4), label=COALESCE(?, label), sharing=COALESCE(?, sharing),
      note=CASE WHEN ?=1 THEN ? ELSE note END, noteBy=CASE WHEN ?=1 THEN ? ELSE noteBy END, noteAt=CASE WHEN ?=1 THEN ? ELSE noteAt END,
      merchantLock=CASE WHEN ?=1 THEN ? ELSE merchantLock END WHERE id=?`)
      .run(patch.available ?? null, patch.cap ?? null, patch.status ?? null, patch.last4 ?? null, patch.label ?? null,
        patch.sharing === undefined ? null : JSON.stringify(patch.sharing),
        patch.note === undefined ? 0 : 1, patch.note || null,
        patch.note === undefined ? 0 : 1, patch.note && patch.noteBy ? patch.noteBy : null,
        patch.note === undefined ? 0 : 1, patch.note && patch.noteBy ? Date.now() : null,
        patch.merchantLock === undefined ? 0 : 1, patch.merchantLock?.length ? JSON.stringify(patch.merchantLock) : null, id));
  
    });
  }

  // ─── Organization payment connections + durable spend ledger ───────────────

  async upsertPaymentConnection(value: { organizationId: string; provider: string; accountId: string;
    status?: string; livemode?: boolean; details?: Record<string, unknown> }): Promise<any> {
    return this.db.transaction(async () => {

    const now = Date.now();
    const existing = (await this.getPaymentConnection(value.organizationId, value.provider));
    (await this.db.prepare(`INSERT INTO payment_connections
      (organizationId, provider, accountId, status, livemode, details, createdAt, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(organizationId, provider) DO UPDATE SET accountId=excluded.accountId,
      status=excluded.status, livemode=excluded.livemode, details=excluded.details, updatedAt=excluded.updatedAt`)
      .run(value.organizationId, value.provider, value.accountId, value.status ?? 'ready',
        value.livemode ? 1 : 0, JSON.stringify(value.details ?? {}), existing?.createdAt ?? now, now));
    return (await this.getPaymentConnection(value.organizationId, value.provider));
  
    });
  }
  async getPaymentConnection(organizationId: string, provider: string): Promise<any> {
    const row = (await this.db.prepare('SELECT * FROM payment_connections WHERE organizationId=? AND provider=?')
      .get(organizationId, provider)) as any;
    return row ? { ...row, livemode: Boolean(row.livemode), details: JSON.parse(row.details || '{}') } : undefined;
  }
  async getPaymentConnectionByAccount(provider: string, accountId: string): Promise<any> {
    const row = (await this.db.prepare('SELECT * FROM payment_connections WHERE provider=? AND accountId=?')
      .get(provider, accountId)) as any;
    return row ? { ...row, livemode: Boolean(row.livemode), details: JSON.parse(row.details || '{}') } : undefined;
  }
  async listPaymentConnections(organizationId: string): Promise<any[]> {
    return ((await this.db.prepare('SELECT * FROM payment_connections WHERE organizationId=? ORDER BY createdAt')
      .all(organizationId)) as any[]).map((row) => ({
        ...row, livemode: Boolean(row.livemode), details: JSON.parse(row.details || '{}'),
      }));
  }
  async deletePaymentConnection(organizationId: string, provider: string): Promise<any> {
    return this.db.transaction(async () => {

    const value = (await this.getPaymentConnection(organizationId, provider));
    if (value) (await this.db.prepare('DELETE FROM payment_connections WHERE organizationId=? AND provider=?')
      .run(organizationId, provider));
    return value;
  
    });
  }

  async createPaymentOAuthState(input: { organizationId: string; userId?: string; redirectUri: string;
    ttlMs?: number }): Promise<string> {
    return this.db.transaction(async () => {

    const state = crypto.randomBytes(32).toString('base64url');
    const now = Date.now();
    (await this.db.prepare(`INSERT INTO payment_oauth_states
      (stateHash, organizationId, userId, redirectUri, createdAt, expiresAt, usedAt)
      VALUES (?, ?, ?, ?, ?, ?, NULL)`)
      .run(sha256(state), input.organizationId, input.userId ?? null, input.redirectUri,
        now, now + (input.ttlMs ?? 10 * 60_000)));
    return state;
  
    });
  }
  async consumePaymentOAuthState(state: string, userId?: string): Promise<any> {
    return this.db.transaction(async () => {

    const hash = sha256(state);
    const row = (await this.db.prepare('SELECT * FROM payment_oauth_states WHERE stateHash=?').get(hash)) as any;
    if (!row || !userId || row.userId !== userId || row.usedAt || row.expiresAt <= Date.now()) return undefined;
    const result = (await this.db.prepare('UPDATE payment_oauth_states SET usedAt=? WHERE stateHash=? AND usedAt IS NULL')
      .run(Date.now(), hash));
    return Number(result.changes) === 1 ? row : undefined;
  
    });
  }

  async createPaymentSpendRequest(input: { organizationId: string; projectId: string; taskId: string;
    cardId?: string; amount: number; currency?: string; merchant?: string; why?: string;
    status: string; reason?: string; shortfall?: number; expiresAt?: number; participant?: string }): Promise<any> {
    return this.db.transaction(async () => {

    await this.assertProjectOrganization(input.projectId, input.organizationId);
    const now = Date.now();
    const id = newId('spend');
    (await this.db.prepare(`INSERT INTO payment_spend_requests
      (id, organizationId, projectId, taskId, cardId, amount, currency, merchant, why,
       status, reason, shortfall, providerAuthorizationId, createdAt, updatedAt, expiresAt, resolvedBy, participant)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, ?)`)
      .run(id, input.organizationId, input.projectId, input.taskId, input.cardId ?? null, input.amount,
        input.currency ?? 'usd', input.merchant ?? null, input.why ?? null, input.status,
        input.reason ?? null, input.shortfall ?? null, now, now, input.expiresAt ?? now + 30 * 60_000,
        input.participant ?? null));
    // The `spent:<taskId>` kv mirror below is DEAD in production: nothing reads
    // it — `paymentSpent` recomputes the sum from `payment_spend_requests` on
    // every call, as it must (authorizations expire on a clock). It is retained
    // only because tests/payments.test.ts asserts on it; removing the write and
    // that assertion together is a one-line follow-up owned by whoever owns that
    // test file. `deleteProjectKv` already sweeps the key on task deletion, so it
    // does not leak beyond a task's lifetime.
    if (input.status === 'authorized') (await this.kvSet(`spent:${input.taskId}`, String((await this.paymentSpent(input.taskId)))));
    return (await this.getPaymentSpendRequest(id));
  
    });
  }
  async getPaymentSpendRequest(id: string): Promise<any> {
    return (await this.db.prepare('SELECT * FROM payment_spend_requests WHERE id=?').get(id)) as any;
  }
  /** Assign the card an approval chose, with its currency (AU-36). */
  async setPaymentSpendRequestCard(id: string, cardId: string, currency?: string): Promise<void> {
    return this.db.transaction(async () => {

    (await (currency
      ? this.db.prepare('UPDATE payment_spend_requests SET cardId=?, currency=?, updatedAt=? WHERE id=?').run(cardId, currency, Date.now(), id)
      : this.db.prepare('UPDATE payment_spend_requests SET cardId=?, updatedAt=? WHERE id=?').run(cardId, Date.now(), id)));
  
    });
  }
  async listPaymentSpendRequests(input: { organizationId?: string; taskId?: string; status?: string } = {}): Promise<any[]> {
    return this.db.transaction(async () => {

    (await this.expirePaymentSpendRequests());
    const clauses: string[] = [];
    const values: any[] = [];
    if (input.organizationId) { clauses.push('organizationId=?'); values.push(input.organizationId); }
    if (input.taskId) { clauses.push('taskId=?'); values.push(input.taskId); }
    if (input.status) { clauses.push('status=?'); values.push(input.status); }
    return (await this.db.prepare(`SELECT * FROM payment_spend_requests${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''}
      ORDER BY createdAt DESC, rowid DESC`).all(...values)) as any[];
  
    });
  }
  /** A task's spend requests as they are, oldest first: read-only (unlike
   *  listPaymentSpendRequests, it expires nothing), for its to-do list. */
  async taskSpendRequests(taskId: string): Promise<Array<{ id: string; taskId: string; cardId?: string; amount: number; currency: string; merchant?: string; why?: string;
    status: string; reason?: string; resolvedBy?: string; createdAt: number; updatedAt: number }>> {
    const rows = (await this.db.prepare(`SELECT id, taskId, cardId, amount, currency, merchant, why, status, reason, resolvedBy, createdAt, updatedAt
      FROM payment_spend_requests WHERE taskId=? ORDER BY createdAt`).all(taskId)) as any[];
    return rows.map((row) => ({ id: String(row.id), taskId: String(row.taskId), ...(row.cardId ? { cardId: String(row.cardId) } : {}),
      amount: Number(row.amount), currency: String(row.currency),
      ...(row.merchant ? { merchant: String(row.merchant) } : {}), ...(row.why ? { why: String(row.why) } : {}),
      status: String(row.status), ...(row.reason ? { reason: String(row.reason) } : {}),
      ...(row.resolvedBy ? { resolvedBy: String(row.resolvedBy) } : {}), createdAt: Number(row.createdAt), updatedAt: Number(row.updatedAt) }));
  }

  /** `amount` is patchable because a request starts life as a *reservation* — an
   * upper bound the agent asked for — and the rail later reports what it really
   * moved. Everything that counts against a cap or an allowance sums this column,
   * so reconciling it is how the ceiling comes to reflect real money. */
  async updatePaymentSpendRequest(id: string, patch: { status?: string; reason?: string; shortfall?: number;
    providerAuthorizationId?: string; resolvedBy?: string; expiresAt?: number; amount?: number }): Promise<any> {
    return this.db.transaction(async () => {

    const current = (await this.getPaymentSpendRequest(id));
    if (!current) return undefined;
    // One statement: an omitted field keeps the row's value at the write.
    (await this.db.prepare(`UPDATE payment_spend_requests SET status=COALESCE(?, status), reason=COALESCE(?, reason),
      shortfall=COALESCE(?, shortfall), providerAuthorizationId=COALESCE(?, providerAuthorizationId),
      resolvedBy=COALESCE(?, resolvedBy), expiresAt=COALESCE(?, expiresAt), amount=COALESCE(?, amount), updatedAt=? WHERE id=?`)
      .run(patch.status ?? null, patch.reason ?? null, patch.shortfall ?? null, patch.providerAuthorizationId ?? null,
        patch.resolvedBy ?? null, patch.expiresAt ?? null, patch.amount ?? null, Date.now(), id));
    const updated = (await this.getPaymentSpendRequest(id));
    (await this.kvSet(`spent:${current.taskId}`, String((await this.paymentSpent(current.taskId))))); // see the note above
    return updated;
  
    });
  }
  async paymentBudgetFamily(taskId: string): Promise<{ taskIds: string[]; ancestorIds: string[] }> {
    const projectId = await this.taskProjectIdAsync(taskId);
    const organizationId = projectId ? await this.projectOrganizationAsync(projectId) : undefined;
    if (!organizationId) return { taskIds: [taskId], ancestorIds: [] };
    const rows = await this.db.prepare(`SELECT t.id, t.parentTaskId, t.createdBy,
      json_extract(t.params, '$._authorization.principal') AS authorizer,
      json_extract(t.params, '$."agent:do".resumeFrom.taskId') AS forks FROM tasks t
      JOIN projects p ON p.id=t.projectId WHERE p.organizationId=?`).all(organizationId) as any[];
    // A fork acting for an Authorizer spends from the Authorizer's budget: the Authorizer
    // is its budget parent, so every fork of it shares one pool. Only a fork:
    // a task whose authority the Authorizer approved (also `principal:
    // avatar:<id>`) is an ordinary task, with its own cards and budget.
    const parents = new Map<string, string | undefined>(rows.map(row => {
      const creator = row.createdBy ? JSON.parse(row.createdBy) : undefined;
      const avatar = typeof row.forks === 'string' && row.authorizer === `avatar:${row.forks}` ? row.forks : undefined;
      return [row.id, row.parentTaskId ?? avatar ?? (creator?.kind === 'task-agent' ? creator.taskId : undefined)];
    }));
    const ancestors = (id: string) => {
      const seen = new Set<string>([id]);
      let parent = parents.get(id);
      while (parent && parents.has(parent) && !seen.has(parent)) {
        seen.add(parent);
        parent = parents.get(parent);
      }
      return [...seen];
    };
    const lineage = ancestors(taskId);
    const root = lineage[lineage.length - 1]!;
    return { taskIds: rows.filter(row => ancestors(row.id).includes(root)).map(row => row.id), ancestorIds: lineage.slice(1) };
  }

  /** Minor units spent or reserved; pass `currency` to count one currency only (AU-36). */
  /** `participant`: only what that agent of the task spent (unattributed rows
   * are the main agent's), for an agent's own budget. */
  async paymentSpent(taskId: string, family = false, currency?: string, participant?: string): Promise<number> {
    return this.db.transaction(async () => {

    (await this.expirePaymentSpendRequests());
    const ids = family ? (await this.paymentBudgetFamily(taskId)).taskIds : [taskId];
    const now = Date.now();
    const row = (await this.db.prepare(`SELECT COALESCE(SUM(amount), 0) AS amount FROM payment_spend_requests
      WHERE taskId IN (${ids.map(() => '?').join(',')}) AND (status IN ('authorizing','consumed','settled')
        OR (status='authorized' AND expiresAt>?))${currency ? ' AND LOWER(currency)=?' : ''}${participant ? " AND COALESCE(participant, 'do')=?" : ''}`)
      .get(...ids, now, ...(currency ? [currency] : []), ...(participant ? [participant] : []))) as { amount?: unknown } | undefined;
    // What these tasks' agents approved for others beyond the others' budgets
    // counts as their own spend (wiki features/approval-budgets): an agent's
    // pool is its budget. An agent's own budget counts only its own payments.
    const drawn = participant ? 0 : (await this.approvalDraws(ids.map((id) => `task:${id}`), { excludeTaskIds: ids, currency, now }));
    return Number(row?.amount ?? 0) + drawn;
  
    });
  }
  /**
   * What approvals drew on these approval pools and still hold: the part of
   * each live request (reserved, authorized and unexpired, consumed, settled)
   * beyond what its requester's own budget covered. A request cancelled,
   * denied or expired drops out, and a lower charge shrinks it first, so a
   * draw is refunded by the same predicate that releases spend.
   */
  async approvalDraws(pools: string[], opts: { organizationId?: string; excludeTaskIds?: string[]; currency?: string; now?: number } = {}): Promise<number> {
    if (!pools.length) return 0;
    const exclude = opts.excludeTaskIds ?? [];
    const row = (await this.db.prepare(`SELECT COALESCE(SUM(CASE WHEN amount > COALESCE(covered, 0) THEN amount - COALESCE(covered, 0) ELSE 0 END), 0) AS drawn
      FROM payment_spend_requests WHERE approvalPool IN (${pools.map(() => '?').join(',')})
        AND (status IN ('authorizing','consumed','settled') OR (status='authorized' AND expiresAt>?))
        ${opts.organizationId ? ' AND organizationId=?' : ''}${opts.currency ? ' AND LOWER(currency)=?' : ''}
        ${exclude.length ? ` AND taskId NOT IN (${exclude.map(() => '?').join(',')})` : ''}`)
      .get(...pools, opts.now ?? Date.now(), ...(opts.organizationId ? [opts.organizationId] : []),
        ...(opts.currency ? [opts.currency] : []), ...exclude)) as { drawn?: unknown } | undefined;
    return Number(row?.drawn ?? 0);
  }
  /** Record whose approval budget an approval drew on (and what the requester's own budget covered). */
  async setPaymentSpendRequestDraw(id: string, pool: string | null, covered: number | null): Promise<void> {
    (await this.db.prepare('UPDATE payment_spend_requests SET approvalPool=?, covered=?, approvedAt=? WHERE id=?').run(pool, covered, pool ? Date.now() : null, id));
  }
  /** Requests that drew on a pool, newest first: the draws and refunds of its audit trail. */
  async approvalDrawRequests(organizationId: string, pools: string[], limit = 100): Promise<Array<Record<string, unknown>>> {
    if (!pools.length) return [];
    return (await this.db.prepare(`SELECT id, taskId, amount, currency, covered, approvalPool, status, resolvedBy, createdAt, updatedAt, expiresAt, approvedAt
      FROM payment_spend_requests WHERE organizationId=? AND approvalPool IN (${pools.map(() => '?').join(',')})
      ORDER BY updatedAt DESC LIMIT ?`).all(organizationId, ...pools, limit)) as Array<Record<string, unknown>>;
  }
  async getApprovalBudget(organizationId: string, principal: string): Promise<ApprovalBudgetRow | undefined> {
    const row = (await this.db.prepare('SELECT * FROM approval_budgets WHERE organizationId=? AND principal=?').get(organizationId, principal)) as Record<string, unknown> | undefined;
    return row ? { organizationId: String(row.organizationId), principal: String(row.principal), currency: String(row.currency),
      granted: row.granted === null || row.granted === undefined ? null : Number(row.granted), original: Number(row.original),
      toppedUpAt: Number(row.toppedUpAt), ...(row.toppedUpBy ? { toppedUpBy: String(row.toppedUpBy) } : {}) } : undefined;
  }
  async listApprovalBudgets(organizationId: string): Promise<ApprovalBudgetRow[]> {
    const rows = (await this.db.prepare('SELECT principal FROM approval_budgets WHERE organizationId=? ORDER BY principal').all(organizationId)) as Array<{ principal: string }>;
    const out: ApprovalBudgetRow[] = [];
    for (const row of rows) { const budget = await this.getApprovalBudget(organizationId, String(row.principal)); if (budget) out.push(budget); }
    return out;
  }
  async putApprovalBudget(row: ApprovalBudgetRow): Promise<void> {
    (await this.db.prepare(`INSERT INTO approval_budgets (organizationId, principal, currency, granted, original, toppedUpAt, toppedUpBy)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(organizationId, principal) DO UPDATE SET currency=excluded.currency,
      granted=excluded.granted, original=excluded.original, toppedUpAt=excluded.toppedUpAt, toppedUpBy=excluded.toppedUpBy`)
      .run(row.organizationId, row.principal, row.currency, row.granted, row.original, row.toppedUpAt, row.toppedUpBy ?? null));
  }
  async deleteApprovalBudget(organizationId: string, principal: string): Promise<void> {
    (await this.db.prepare('DELETE FROM approval_budgets WHERE organizationId=? AND principal=?').run(organizationId, principal));
  }
  async appendApprovalLedger(entry: Omit<ApprovalLedgerEntry, 'id' | 'createdAt'> & { createdAt?: number }): Promise<ApprovalLedgerEntry> {
    const full: ApprovalLedgerEntry = { ...entry, id: newId('apl'), createdAt: entry.createdAt ?? Date.now() };
    (await this.db.prepare(`INSERT INTO approval_budget_ledger (id, organizationId, principal, kind, amount, currency, byPrincipal, counterpart, note, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(full.id, full.organizationId, full.principal, full.kind, full.amount, full.currency,
      full.by ?? null, full.counterpart ?? null, full.note ?? null, full.createdAt));
    return full;
  }
  async approvalLedger(organizationId: string, principal: string, limit = 100): Promise<ApprovalLedgerEntry[]> {
    const rows = (await this.db.prepare(`SELECT * FROM approval_budget_ledger WHERE organizationId=? AND principal=?
      ORDER BY createdAt DESC, id DESC LIMIT ?`).all(organizationId, principal, limit)) as Array<Record<string, unknown>>;
    return rows.map((row) => ({ id: String(row.id), organizationId: String(row.organizationId), principal: String(row.principal),
      kind: String(row.kind) as ApprovalLedgerEntry['kind'], amount: Number(row.amount), currency: String(row.currency),
      ...(row.byPrincipal ? { by: String(row.byPrincipal) } : {}), ...(row.counterpart ? { counterpart: String(row.counterpart) } : {}),
      ...(row.note ? { note: String(row.note) } : {}), createdAt: Number(row.createdAt) }));
  }
  async cardPaymentSpent(cardId: string, railOnly = false): Promise<number> {
    return this.db.transaction(async () => {

    (await this.expirePaymentSpendRequests());
    const row = (await this.db.prepare(`SELECT COALESCE(SUM(amount), 0) AS amount FROM payment_spend_requests
      WHERE cardId=? AND (status IN (${railOnly ? "'consumed','settled'" : "'authorizing','consumed','settled'"})
        OR (status='authorized' AND expiresAt>?))`).get(cardId, Date.now())) as any;
    return Number(row?.amount ?? 0);
  
    });
  }
  async findPaymentAuthorization(cardId: string, amount: number, merchant: { name?: string; url?: string } = {}): Promise<any> {
    return this.db.transaction(async () => {

    (await this.expirePaymentSpendRequests());
    const rows = (await this.db.prepare(`SELECT * FROM payment_spend_requests
      WHERE cardId=? AND status='authorized' AND amount>=? AND expiresAt>?
      ORDER BY CASE WHEN amount=? THEN 0 ELSE 1 END, createdAt`).all(cardId, amount, Date.now(), amount)) as any[];
    return rows.find((row) => paymentMerchantMatches(row.merchant, merchant));
  
    });
  }
  /** A task that has ended no longer wants what it asked a human to approve
   * (AU-35): its waiting requests are denied rather than left actionable. */
  async retireTaskSpendRequests(taskId: string, status: string): Promise<number> {
    return this.db.transaction(async () => {

    const waiting = await this.db.prepare(`SELECT id, projectId, cardId, amount, status FROM payment_spend_requests
      WHERE taskId=? AND status IN ('pending_approval', 'needs_funding')`).all(taskId) as Array<{
        id: string; projectId: string; cardId: string | null; amount: number; status: string }>;
    const now = Date.now();
    let retired = 0;
    for (const request of waiting) {
      // Only the request this call retired is audited and counted.
      if (!Number((await this.db.prepare(`UPDATE payment_spend_requests SET status='denied', reason=?, resolvedBy='system:payments', updatedAt=?
        WHERE id=? AND status=?`).run(`task ${status} before approval`, now, request.id, request.status)).changes)) continue;
      retired++;
      await this.appendAudit({ ts: now, principalId: 'system:payments', action: 'payment.request.retired',
        scopeKey: `project:${request.projectId}`, detail: { requestId: request.id, taskId, cardId: request.cardId,
          amount: request.amount, previousStatus: request.status, taskStatus: status } });
    }
    return retired;
  
    });
  }
  async expirePaymentSpendRequests(now = Date.now()): Promise<number> {
    return this.db.transaction(async () => {

    const expired = await this.db.prepare(`SELECT id, projectId, taskId, cardId, amount, status
      FROM payment_spend_requests WHERE expiresAt<=? AND status IN ('authorized', 'authorizing')`).all(now) as any[];
    let released = 0;
    for (const request of expired) {
      const result = await this.db.prepare(`UPDATE payment_spend_requests
        SET status='expired', reason='request expired', updatedAt=?
        WHERE id=? AND expiresAt<=? AND status=?`).run(now, request.id, now, request.status);
      if (!Number(result.changes)) continue;
      released++;
      await this.appendAudit({ ts: now, principalId: 'system:payments', action: 'payment.reservation.expired',
        scopeKey: `project:${request.projectId}`, detail: { requestId: request.id, taskId: request.taskId,
          cardId: request.cardId, amount: request.amount, previousStatus: request.status } });
    }
    return released;
  
    });
  }
  /** `amount` is what the rail actually authorized, which `findPaymentAuthorization`
   * allows to be *less* than the reservation. Recording it here is what stops an
   * over-estimated reservation from burning the card's cap for money nobody spent. */
  async consumePaymentAuthorization(id: string, providerAuthorizationId: string, amount?: number): Promise<any> {
    return this.db.transaction(async () => {

    const result = (await this.db.prepare(`UPDATE payment_spend_requests SET status='consumed',
      providerAuthorizationId=?, amount=?, updatedAt=? WHERE id=? AND status='authorized' AND expiresAt>?`)
      .run(providerAuthorizationId,
        Number.isSafeInteger(amount) && amount! > 0 ? amount : (await this.getPaymentSpendRequest(id))?.amount,
        Date.now(), id, Date.now()));
    return Number(result.changes) === 1 ? (await this.getPaymentSpendRequest(id)) : undefined;
  
    });
  }

  async upsertPaymentTransaction(value: { organizationId: string; projectId?: string; taskId?: string;
    cardId?: string; spendRequestId?: string; provider: string; providerId: string; kind: string;
    status: string; amount: number; currency?: string; merchant?: string; raw?: unknown;
    createdAt?: number }): Promise<any> {
    return this.db.transaction(async () => {

    const now = Date.now();
    const id = newId('paytxn');
    (await this.db.prepare(`INSERT INTO payment_transactions
      (id, organizationId, projectId, taskId, cardId, spendRequestId, provider, providerId,
       kind, status, amount, currency, merchant, raw, createdAt, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(provider, providerId, kind) DO UPDATE SET status=excluded.status,
      amount=excluded.amount, merchant=excluded.merchant, raw=excluded.raw, updatedAt=excluded.updatedAt`)
      .run(id, value.organizationId, value.projectId ?? null, value.taskId ?? null, value.cardId ?? null,
        value.spendRequestId ?? null, value.provider, value.providerId, value.kind, value.status,
        value.amount, value.currency ?? 'usd', value.merchant ?? null, JSON.stringify(value.raw ?? {}),
        value.createdAt ?? now, now));
    const row = (await this.db.prepare('SELECT * FROM payment_transactions WHERE provider=? AND providerId=? AND kind=?')
      .get(value.provider, value.providerId, value.kind)) as any;
    return row ? { ...row, raw: JSON.parse(row.raw || '{}') } : undefined;
  
    });
  }
  async listPaymentTransactions(organizationId: string, limit = 100): Promise<any[]> {
    return ((await this.db.prepare('SELECT * FROM payment_transactions WHERE organizationId=? ORDER BY createdAt DESC LIMIT ?')
      .all(organizationId, Math.max(1, Math.min(500, limit)))) as any[])
      .map((row) => ({ ...row, raw: JSON.parse(row.raw || '{}') }));
  }
  async getPaymentTransactionByProviderId(provider: string, providerId: string): Promise<any> {
    const row = (await this.db.prepare(`SELECT * FROM payment_transactions
      WHERE provider=? AND providerId=? ORDER BY updatedAt DESC LIMIT 1`).get(provider, providerId)) as any;
    return row ? { ...row, raw: JSON.parse(row.raw || '{}') } : undefined;
  }
  async getPaymentEvent(provider: string, eventId: string): Promise<any> {
    const row = (await this.db.prepare('SELECT * FROM payment_events WHERE provider=? AND eventId=?')
      .get(provider, eventId)) as any;
    return row ? { ...row, decision: row.decision ? JSON.parse(row.decision) : undefined } : undefined;
  }
  async recordPaymentEvent(value: { provider: string; eventId: string; organizationId?: string;
    type: string; decision?: unknown }): Promise<any> {
    return this.db.transaction(async () => {

    (await this.db.prepare(`INSERT OR IGNORE INTO payment_events
      (provider, eventId, organizationId, type, decision, createdAt) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(value.provider, value.eventId, value.organizationId ?? null, value.type,
        value.decision === undefined ? null : JSON.stringify(value.decision), Date.now()));
    return (await this.getPaymentEvent(value.provider, value.eventId));
  
    });
  }

  // ─── Project event inbox (wiki features/events-and-automations) ──

  /**
   * Record an outside occurrence. The first of (project, source, key) is the
   * event; a repeat is counted on it (`created: false`): its count and last
   * time move, the repeat is kept among its latest, and the values at the
   * `distinct` paths are tallied. `occurrences` records several at once (a
   * recorder that batches them, with what they differed in as `tally`). A
   * repeat is offered to the dispatcher again.
   */
  async recordProjectEvent(input: ProjectEventRecord): Promise<{ event: ProjectEvent; created: boolean }> {
    return this.db.transaction(async () => {
      // A repeat rewrites its row from what it read (its latest repeats, its tallies).
      await this.db.lock(`project:${input.projectId}`);
      const id = newId('pev');
      const receivedAt = input.receivedAt ?? Date.now();
      const occurrences = Math.max(1, Math.trunc(input.occurrences ?? 1));
      const tally = (existing: Record<string, string[]>) => {
        // `tally`: values of occurrences its recorder counted without writing each.
        for (const path of new Set([...(input.distinct ?? []), ...Object.keys(input.tally ?? {})])) {
          const values = existing[path] ?? [];
          for (const value of [...valuesAtPath(input.payload, path), ...(input.tally?.[path] ?? [])]) {
            if ((typeof value !== 'string' && typeof value !== 'number') || values.length >= EVENT_DISTINCT_VALUES) continue;
            const text = String(value).slice(0, 200);
            if (!values.includes(text)) values.push(text);
          }
          if (values.length) existing[path] = values;
        }
        return Object.keys(existing).length ? JSON.stringify(existing) : null;
      };
      const created = Number((await this.db.prepare(`INSERT OR IGNORE INTO project_events
        (id, organizationId, projectId, source, type, eventKey, subject, occurredAt, receivedAt, payload, origin, hops, count, lastSeenAt, distinctValues, actsAs)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, input.organizationId, input.projectId, input.source, input.type,
        input.key, input.subject ?? null, input.occurredAt, receivedAt, JSON.stringify(input.payload), input.origin, input.hops,
        occurrences, receivedAt, tally({}), input.actsAs ?? null)).changes) === 1;
      let row = await this.db.prepare('SELECT * FROM project_events WHERE projectId=? AND source=? AND eventKey=?')
        .get(input.projectId, input.source, input.key);
      if (!created) {
        const before = projectEventFromRow(row);
        // When it happened, as its recorder says (a person reporting what a task
        // showed days ago), but never later than when it was heard: a sender's
        // clock ahead of ours is not believed. \`lastSeenAt\` is when it was heard.
        const at = Number.isFinite(input.occurredAt) ? Math.min(input.occurredAt, receivedAt) : receivedAt;
        const recent: EventOccurrence[] = [...(before.recent ?? []), { at, payload: boundEventPayload(input.payload, EVENT_OCCURRENCE_BYTES) }]
          .slice(-EVENT_RECENT_OCCURRENCES);
        await this.db.prepare('UPDATE project_events SET count=?, lastSeenAt=?, recent=?, distinctValues=? WHERE id=?')
          .run(before.count + occurrences, Math.max(before.lastSeenAt, receivedAt), JSON.stringify(recent), tally({ ...before.distinct }), before.id);
        row = await this.db.prepare('SELECT * FROM project_events WHERE id=?').get(before.id);
      }
      return { event: projectEventFromRow(row), created };
    });
  }

  /**
   * Record events whose key names one occurrence for good (a file added in a
   * version: src/domain/file-events.ts): each new key is one event, and one
   * recorded before is left as it is — not counted, not offered again. Many
   * at once, in multi-row inserts. Answers the events that are new.
   */
  async recordProjectEventsOnce(inputs: readonly ProjectEventRecord[]): Promise<ProjectEvent[]> {
    const created: ProjectEvent[] = [];
    for (let start = 0; start < inputs.length; start += 400) {
      const slice = inputs.slice(start, start + 400);
      const params: unknown[] = [];
      for (const input of slice) {
        const receivedAt = input.receivedAt ?? Date.now();
        params.push(newId('pev'), input.organizationId, input.projectId, input.source, input.type, input.key, input.subject ?? null, input.occurredAt,
          receivedAt, JSON.stringify(input.payload), input.origin, input.hops, 1, receivedAt, input.actsAs ?? null);
      }
      const rows = await this.db.transaction(() => this.db.prepare(`INSERT INTO project_events
        (id, organizationId, projectId, source, type, eventKey, subject, occurredAt, receivedAt, payload, origin, hops, count, lastSeenAt, actsAs)
        VALUES ${slice.map(() => '(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').join(', ')}
        ON CONFLICT (projectId, source, eventKey) DO NOTHING RETURNING *`).all(...params));
      created.push(...rows.map(projectEventFromRow));
    }
    return created;
  }

  async getProjectEvent(id: string): Promise<ProjectEvent | undefined> {
    const row = await this.db.prepare('SELECT * FROM project_events WHERE id=?').get(id);
    return row ? projectEventFromRow(row) : undefined;
  }

  /** The event a source recorded under `key` in a project. */
  async projectEventByKey(projectId: string, source: string, key: string): Promise<ProjectEvent | undefined> {
    const row = await this.db.prepare('SELECT * FROM project_events WHERE projectId=? AND source=? AND eventKey=?').get(projectId, source, key);
    return row ? projectEventFromRow(row) : undefined;
  }

  /** Newest first, for the project's event list and the trigger form's samples. */
  async listProjectEvents(projectId: string, options: { limit?: number; before?: number; type?: string; source?: string } = {}): Promise<ProjectEvent[]> {
    const where = ['projectId=?'];
    const args: unknown[] = [projectId];
    if (options.before !== undefined) { where.push('receivedAt<?'); args.push(options.before); }
    if (options.type) {
      if (options.type.endsWith('.*')) { where.push('type LIKE ?'); args.push(`${options.type.slice(0, -1).replace(/[%_]/g, '')}%`); }
      else if (options.type !== '*') { where.push('type=?'); args.push(options.type); }
    }
    if (options.source) { where.push('(source=? OR source LIKE ?)'); args.push(options.source, `${options.source.replace(/[%_]/g, '')}:%`); }
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 500);
    const rows = await this.db.prepare(`SELECT * FROM project_events WHERE ${where.join(' AND ')}
      ORDER BY receivedAt DESC, id DESC LIMIT ${limit}`).all(...args);
    return rows.map(projectEventFromRow);
  }

  /** Oldest first: events not yet offered to the armed tasks of their project,
   *  and those that came again since they were. */
  async undispatchedProjectEvents(limit = 100): Promise<ProjectEvent[]> {
    const rows = await this.db.prepare(`SELECT * FROM project_events WHERE dispatchedAt IS NULL OR count > dispatchedCount
      ORDER BY receivedAt, id LIMIT ${Math.min(Math.max(Math.trunc(limit), 1), 500)}`).all();
    return rows.map(projectEventFromRow);
  }

  /** `count` is how often the event had come when it was offered: one more
   *  occurrence since, and it is offered again. */
  async markProjectEventDispatched(id: string, at = Date.now(), count = 1): Promise<void> {
    await this.db.transaction(async () => {
      await this.db.prepare('UPDATE project_events SET dispatchedAt=COALESCE(dispatchedAt, ?), dispatchedCount=? WHERE id=? AND dispatchedCount<?').run(at, count, id, count);
    });
  }

  // ─── Keyed runs (EventTrigger concurrency mode `continue`) ──

  async keyedRun(seriesId: string, key: string): Promise<KeyedRun | undefined> {
    const row = await this.db.prepare('SELECT * FROM keyed_runs WHERE seriesId=? AND runKey=?').get(seriesId, key);
    return row ? keyedRunFromRow(row) : undefined;
  }

  /** Newest first. */
  async listKeyedRuns(seriesId: string): Promise<KeyedRun[]> {
    return (await this.db.prepare('SELECT * FROM keyed_runs WHERE seriesId=? ORDER BY updatedAt DESC, runKey LIMIT 2000').all(seriesId)).map(keyedRunFromRow);
  }

  /** The keys a task holds (for a run that asks which keys are its own). */
  async keyedRunsOfTask(taskId: string): Promise<KeyedRun[]> {
    return (await this.db.prepare('SELECT * FROM keyed_runs WHERE taskId=? ORDER BY runKey').all(taskId)).map(keyedRunFromRow);
  }

  async saveKeyedRun(run: Omit<KeyedRun, 'createdAt' | 'updatedAt'> & { createdAt?: number; updatedAt?: number }): Promise<KeyedRun> {
    return this.db.transaction(async () => {
      const now = run.updatedAt ?? Date.now();
      const existing = await this.db.prepare('SELECT createdAt FROM keyed_runs WHERE seriesId=? AND runKey=?').get(run.seriesId, run.key) as { createdAt?: number } | undefined;
      if (existing) await this.db.prepare(`UPDATE keyed_runs SET taskId=?, state=?, reason=?, seen=?, liveAt=?, updatedAt=? WHERE seriesId=? AND runKey=?`)
        .run(run.taskId ?? null, run.state, run.reason ?? null, run.seen, run.liveAt ?? null, now, run.seriesId, run.key);
      else await this.db.prepare(`INSERT INTO keyed_runs (seriesId, runKey, projectId, organizationId, taskId, state, reason, seen, liveAt, createdAt, updatedAt)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(run.seriesId, run.key, run.projectId, run.organizationId, run.taskId ?? null, run.state,
        run.reason ?? null, run.seen, run.liveAt ?? null, run.createdAt ?? now, now);
      return (await this.keyedRun(run.seriesId, run.key))!;
    });
  }

  /** Move what a key's task has heard (`seen`) or when its change went live;
   *  false when the key is gone. Never its task: a continuation moves that. */
  async updateKeyedRun(seriesId: string, key: string, patch: { seen?: number; liveAt?: number }): Promise<boolean> {
    return this.db.transaction(async () => {
      const sets = ['updatedAt=?'];
      const args: unknown[] = [Date.now()];
      if (patch.seen !== undefined) { sets.push('seen=?'); args.push(patch.seen); }
      if (patch.liveAt !== undefined) { sets.push('liveAt=?'); args.push(patch.liveAt); }
      return Number((await this.db.prepare(`UPDATE keyed_runs SET ${sets.join(', ')} WHERE seriesId=? AND runKey=?`).run(...args, seriesId, key)).changes) === 1;
    });
  }

  async deleteKeyedRun(seriesId: string, key: string): Promise<boolean> {
    return this.db.transaction(async () =>
      Number((await this.db.prepare('DELETE FROM keyed_runs WHERE seriesId=? AND runKey=?').run(seriesId, key)).changes) === 1);
  }

  /** A task was carried on in another: its keys go with the work. */
  async moveKeyedRuns(fromTaskId: string, toTaskId: string): Promise<number> {
    return this.db.transaction(async () => Number((await this.db.prepare('UPDATE keyed_runs SET taskId=?, liveAt=NULL, updatedAt=? WHERE taskId=?')
      .run(toTaskId, Date.now(), fromTaskId)).changes));
  }

  /** Runs of a series that have not finished: what `maxRunning` counts. */
  async unfinishedRunsOf(seriesId: string): Promise<number> {
    const row = await this.db.prepare(`SELECT COUNT(*) n FROM tasks WHERE json_extract(params, '$.runOf')=?
      AND COALESCE(json_extract(lastView, '$.status'), 'active') NOT IN ('done', 'failed', 'cancelled')`).get(seriesId) as { n: number };
    return Number(row?.n ?? 0);
  }

  /** The first event of a type (and source) recorded after `since`, oldest
   *  first: what a finished key's task waits for to count as live. */
  async projectEventsAfter(projectId: string, type: string, source: string | undefined, since: number): Promise<ProjectEvent[]> {
    const rows = await this.db.prepare(`SELECT * FROM project_events WHERE projectId=? AND type=? AND receivedAt>?
      ${source ? 'AND (source=? OR source LIKE ?)' : ''} ORDER BY receivedAt, id LIMIT 50`)
      .all(projectId, type, since, ...(source ? [source, `${source.replace(/[%_]/g, '')}:%`] : []));
    return rows.map(projectEventFromRow);
  }

  /** First writer wins: false when this (event, task) pair already has a claim. */
  async claimProjectEvent(claim: ProjectEventClaim): Promise<boolean> {
    return this.db.transaction(async () => Number((await this.db.prepare(`INSERT OR IGNORE INTO project_event_claims
      (eventId, taskId, state, reason, runId, concurrencyKey, receivedAt, updatedAt, gated) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(claim.eventId, claim.taskId, claim.state, claim.reason ?? null, claim.runId ?? null,
        claim.concurrencyKey ?? null, claim.receivedAt, claim.updatedAt, claim.gated ? 1 : 0)).changes) === 1);
  }

  async getProjectEventClaim(eventId: string, taskId: string): Promise<ProjectEventClaim | undefined> {
    const row = await this.db.prepare('SELECT * FROM project_event_claims WHERE eventId=? AND taskId=?').get(eventId, taskId);
    return row ? projectEventClaimFromRow(row) : undefined;
  }

  /** Compare-and-set on the claim's state, so two dispatchers never both act. */
  async updateProjectEventClaim(eventId: string, taskId: string, from: ProjectEventClaimState[],
    next: { state: ProjectEventClaimState; reason?: string | null; runId?: string | null; concurrencyKey?: string | null; updatedAt?: number; gated?: boolean;
      gateReason?: string | null }): Promise<boolean> {
    return this.db.transaction(async () => {
      const sets = ['state=?', 'updatedAt=?'];
      const args: unknown[] = [next.state, next.updatedAt ?? Date.now()];
      if (next.gated !== undefined) { sets.push('gated=?'); args.push(next.gated ? 1 : 0); }
      for (const field of ['reason', 'runId', 'concurrencyKey', 'gateReason'] as const) {
        if (next[field] !== undefined) { sets.push(`${field}=?`); args.push(next[field]); }
      }
      return Number((await this.db.prepare(`UPDATE project_event_claims SET ${sets.join(', ')}
        WHERE eventId=? AND taskId=? AND state IN (${from.map(() => '?').join(',')})`)
        .run(...args, eventId, taskId, ...from)).changes) === 1;
    });
  }

  /** Claims in one state, oldest event first (`updatedBefore` finds stale ones). */
  async projectEventClaimsInState(state: ProjectEventClaimState, options: { updatedBefore?: number; limit?: number } = {}): Promise<ProjectEventClaim[]> {
    const rows = await this.db.prepare(`SELECT * FROM project_event_claims WHERE state=?
      ${options.updatedBefore !== undefined ? 'AND updatedAt<?' : ''} ORDER BY receivedAt, eventId
      LIMIT ${Math.min(Math.max(Math.trunc(options.limit ?? 200), 1), 1000)}`)
      .all(state, ...(options.updatedBefore !== undefined ? [options.updatedBefore] : []));
    return rows.map(projectEventClaimFromRow);
  }

  async listProjectEventClaims(eventId: string): Promise<ProjectEventClaim[]> {
    const rows = await this.db.prepare('SELECT * FROM project_event_claims WHERE eventId=? ORDER BY taskId').all(eventId);
    return rows.map(projectEventClaimFromRow);
  }

  /** Runs one armed task started from events since `since` (its hourly limit). */
  /** Events delivered (or being delivered) to a following task since `since`. */
  async projectEventsToldSince(taskId: string, since: number): Promise<number> {
    const row = await this.db.prepare(`SELECT COUNT(*) n FROM project_event_claims
      WHERE taskId=? AND state IN ('pending', 'told') AND updatedAt>?`).get(taskId, since) as { n: number };
    return Number(row?.n ?? 0);
  }

  async projectEventRunsSince(taskId: string, since: number): Promise<number> {
    const row = await this.db.prepare(`SELECT COUNT(*) n FROM project_event_claims
      WHERE taskId=? AND state IN ('pending', 'started') AND updatedAt>?`).get(taskId, since) as { n: number };
    return Number(row?.n ?? 0);
  }

  /** The run of this armed task for this concurrency key that is starting or
   *  still unfinished: `{}` while one is starting, `{ runId }` once it runs. */
  async projectEventSlot(taskId: string, concurrencyKey: string): Promise<{ runId?: string } | undefined> {
    const row = await this.db.prepare(`SELECT c.state, c.runId FROM project_event_claims c LEFT JOIN tasks t ON t.id=c.runId
      WHERE c.taskId=? AND c.concurrencyKey=? AND (c.state='pending' OR (c.state='started' AND t.id IS NOT NULL
        AND COALESCE(json_extract(t.lastView, '$.status'), 'active') NOT IN ('done', 'failed', 'cancelled')))
      ORDER BY CASE c.state WHEN 'started' THEN 0 ELSE 1 END LIMIT 1`).get(taskId, concurrencyKey) as { state?: string; runId?: string } | undefined;
    if (!row) return undefined;
    return row.state === 'started' && row.runId ? { runId: String(row.runId) } : {};
  }

  /** The run a pending claim may already have started before its process died. */
  async projectEventRun(seriesId: string, eventId: string): Promise<string | undefined> {
    const row = await this.db.prepare(`SELECT id FROM tasks WHERE (id=? OR json_extract(params, '$.runOf')=?)
      AND json_extract(params, '$.trigger.eventId')=? ORDER BY createdAt LIMIT 1`).get(seriesId, seriesId, eventId) as { id?: string } | undefined;
    return row?.id ? String(row.id) : undefined;
  }

  /** Rewrite a task's follow-up triggers under its lock; an empty list removes the param. */
  async updateFollowUpTriggers(taskId: string, change: (current: FollowUpTrigger[]) => FollowUpTrigger[],
    options: { clearPending?: boolean } = {}): Promise<FollowUpTrigger[]> {
    return this.transaction(async () => {
      await this.lockTask(taskId);
      const task = await this.taskMetadata(taskId);
      if (!task) return [];
      const next = change(normalizeFollowUpTriggers(task.params));
      const params = { ...(task.params as Record<string, unknown>) };
      if (next.length) params.followUpTriggers = next;
      else delete params.followUpTriggers;
      if (options.clearPending) delete params.triggerPending;
      await this.updateTaskParams(taskId, params as TaskRecord['params']);
      return next;
    });
  }

  /** Tasks with follow-up triggers (the dispatcher arms them at boot). */
  async listFollowUpTasks(): Promise<TaskRecord[]> {
    return ((await this.db.prepare(`SELECT id, num, projectId, listId, title, workflow,
      executionWorkflow, workflowVersion, params, createdAt, ord, parentTaskId,
      createdBy, assignee, delegate, confirmationPolicy, intentId, attemptNumber,
      notes, lastView FROM tasks
      WHERE json_extract(params, '$.followUpTriggers') IS NOT NULL ORDER BY createdAt`).all()) as any[])
      .map(rowToTask);
  }

  /** Move the retired `task_follows` rows into `params.followUpTriggers`: only
   *  for tasks still running, and as triggers for while they run, which is all
   *  a follow ever was. Once at each boot; nothing writes the table any more. */
  async drainLegacyTaskFollows(): Promise<number> {
    const rows = await this.db.prepare('SELECT * FROM task_follows ORDER BY createdAt').all() as any[];
    for (const row of rows) {
      const follow = taskFollowFromRow(row);
      const task = await this.taskMetadata(follow.taskId);
      if (task && !['done', 'failed', 'cancelled'].includes(task.lastView?.status ?? ''))
        await this.updateFollowUpTriggers(follow.taskId, (current) => current.some((trigger) => trigger.id === follow.id) ? current : [...current, {
          id: follow.id, kind: 'event', type: follow.type ?? '*', ...(follow.source ? { source: follow.source } : {}), ...(follow.subject ? { subject: follow.subject } : {}),
          ...(follow.where ? { where: follow.where } : {}), ...(follow.includeSelf ? { includeSelf: true } : {}), ...(follow.once ? {} : { recurring: true }), whileRunning: true }]);
      await this.db.prepare('DELETE FROM task_follows WHERE id=?').run(follow.id);
    }
    return rows.length;
  }

  /** Whether this event already reached this task (as its run's start or a message). */
  async projectEventReached(eventId: string, taskId: string): Promise<boolean> {
    const row = await this.db.prepare(`SELECT 1 hit FROM project_event_claims WHERE eventId=? AND (taskId=? OR runId=?)
      AND state IN ('pending', 'started', 'told') LIMIT 1`).get(eventId, taskId, taskId);
    return !!row;
  }

  /** Events not seen since `before` go, with their claims: one that keeps
   *  coming stays, however long ago it first came. */
  async pruneProjectEvents(before: number): Promise<number> {
    return this.db.transaction(async () => {
      const deleted = Number((await this.db.prepare(`DELETE FROM project_events WHERE id IN
        (SELECT id FROM project_events WHERE COALESCE(lastSeenAt, receivedAt)<? ORDER BY receivedAt LIMIT 10000)`).run(before)).changes);
      await this.db.prepare(`DELETE FROM project_event_claims WHERE receivedAt<? AND eventId NOT IN (SELECT id FROM project_events)`).run(before);
      return deleted;
    });
  }

  // ─── KV (misc small state) ───────────────────────────────────────────────────

  private async scopedTokenProjectIds(record: Record<string, unknown>): Promise<string[]> {
    const ids = new Set<string>();
    if (typeof record.projectId === 'string') ids.add(record.projectId);
    if (Array.isArray(record.projectIds))
      for (const id of record.projectIds) if (typeof id === 'string') ids.add(id);
    if (typeof record.taskId === 'string') {
      const task = await this.db.prepare('SELECT projectId FROM tasks WHERE id=?').get(record.taskId) as { projectId: string } | undefined;
      if (task) ids.add(task.projectId);
    }
    return [...ids];
  }

  /** The raw bearer never enters SQLite; replicas verify its SHA-256 digest. */
  async putScopedToken(tokenHash: string, tokenId: string, record: Record<string, unknown>, expiresAt: number): Promise<void> {
    return this.db.transaction(async () => {

    (await this.db.prepare(`INSERT INTO scoped_tokens (tokenHash, tokenId, json, expiresAt, revokedAt, principal, organizationId)
      VALUES (?, ?, ?, ?, NULL, ?, ?) ON CONFLICT(tokenHash) DO UPDATE SET
      tokenId=excluded.tokenId, json=excluded.json, expiresAt=excluded.expiresAt, revokedAt=NULL,
      principal=excluded.principal, organizationId=excluded.organizationId`)
      .run(tokenHash, tokenId, JSON.stringify(record), expiresAt,
        typeof record.principal === 'string' ? record.principal : '',
        typeof record.organizationId === 'string' ? record.organizationId : null));
    (await this.db.prepare('DELETE FROM scoped_token_projects WHERE tokenHash=?').run(tokenHash));
    for (const projectId of await this.scopedTokenProjectIds(record))
      (await this.db.prepare('INSERT INTO scoped_token_projects(tokenHash,projectId) VALUES (?,?)').run(tokenHash, projectId));
  
    });
  }

  async getScopedToken(tokenHash: string): Promise<Record<string, unknown> | undefined> {
    const r = (await this.db.prepare('SELECT json FROM scoped_tokens WHERE tokenHash=? AND revokedAt IS NULL AND expiresAt>?')
      .get(tokenHash, Date.now())) as any;
    return r ? JSON.parse(r.json) : undefined;
  }

  async getScopedTokenById(tokenId: string): Promise<Record<string, unknown> | undefined> {
    const r = (await this.db.prepare('SELECT json FROM scoped_tokens WHERE tokenId=? AND revokedAt IS NULL AND expiresAt>?')
      .get(tokenId, Date.now())) as any;
    return r ? JSON.parse(r.json) : undefined;
  }

  /** A token by id with its digest, revoked or not: a connection's ancestry. */
  async scopedTokenRowById(tokenId: string): Promise<{ tokenHash: string; record: Record<string, unknown> } | undefined> {
    const [row] = await this.readRows<{ tokenHash: string; json: string }>('SELECT tokenHash, json FROM scoped_tokens WHERE tokenId=?', [tokenId]);
    return row ? { tokenHash: row.tokenHash, record: JSON.parse(row.json) } : undefined;
  }

  async putHumanDelegation(id: string, record: Record<string, unknown>, expiresAt: number): Promise<void> {
    return this.db.transaction(async () => {

    (await this.db.prepare(`INSERT INTO human_delegations (id, json, expiresAt, revokedAt)
      VALUES (?, ?, ?, NULL) ON CONFLICT(id) DO UPDATE SET
      json=excluded.json, expiresAt=excluded.expiresAt, revokedAt=NULL`)
      .run(id, JSON.stringify(record), expiresAt));
  
    });
  }

  /** Delegations no longer lapse by the clock (tokens.ts DELEGATION_NO_EXPIRY):
   * every one not revoked whose record is still kept, expired or not, lasts as
   * long as its task and its person's authority. One purged before this keeps
   * only how it lapsed; its person's Retry renews it. */
  async extendDelegationsWithoutExpiry(): Promise<number> {
    return this.db.transaction(async () => {
    const rows = (await this.db.prepare('SELECT id, json FROM human_delegations WHERE revokedAt IS NULL AND json<>?')
      .all(PURGED_DELEGATION)) as Array<{ id: string; json: string }>;
    let extended = 0;
    for (const row of rows) {
      if (purgedDelegation(row.json)) continue;
      let record: Record<string, unknown>;
      try { record = JSON.parse(row.json); } catch { continue; }
      (await this.db.prepare('UPDATE human_delegations SET json=?, expiresAt=? WHERE id=? AND revokedAt IS NULL')
        .run(JSON.stringify({ ...record, expiresAt: DELEGATION_NO_EXPIRY }), DELEGATION_NO_EXPIRY, row.id));
      extended++;
    }
    return extended;
    });
  }

  /** A delegation that holds by the store's lights: kept and not revoked. It
   * does not expire (tokens.ts DELEGATION_NO_EXPIRY); its person's live
   * authority is TokenAuthority's to check. */
  async getHumanDelegation(id: string): Promise<Record<string, unknown> | undefined> {
    const r = (await this.db.prepare('SELECT json FROM human_delegations WHERE id=? AND revokedAt IS NULL').get(id)) as { json: string } | undefined;
    return r && !purgedDelegation(r.json) ? JSON.parse(r.json) : undefined;
  }

  /** A delegation's row whatever its state (revoked, expired): why it lapsed. */
  /** A delegation's row: \`record\` is absent once the retention sweep has
   *  purged it (\`purgeHumanDelegations\`), which keeps how it lapsed. */
  async humanDelegationRow(id: string): Promise<{ record?: Record<string, unknown>; expiresAt: number; revokedAt?: number } | undefined> {
    const r = (await this.db.prepare('SELECT json, expiresAt, revokedAt FROM human_delegations WHERE id=?').get(id)) as any;
    if (!r) return undefined;
    const record = purgedDelegation(r.json) ? undefined : JSON.parse(r.json) as Record<string, unknown>;
    return { ...(record ? { record } : {}), expiresAt: Number(r.expiresAt), ...(r.revokedAt == null ? {} : { revokedAt: Number(r.revokedAt) }) };
  }

  async revokeHumanDelegation(id: string): Promise<void> {
    return this.db.transaction(async () => {

    const row = (await this.db.prepare('SELECT json FROM human_delegations WHERE id=? AND revokedAt IS NULL').get(id)) as any;
    (await this.db.prepare('UPDATE human_delegations SET revokedAt=? WHERE id=?').run(Date.now(), id));
    if (row) (await this.handDerivedDelegationsUp(new Map([[id, JSON.parse(row.json) as Record<string, unknown>]])));
  
    });
  }

  /**
   * The delegations derived from ones just revoked, and not revoked with them,
   * are handed to their nearest ancestor that was not, or stand on their own.
   * Revocation is by scope (a task, project, organization or person), and a
   * delegation derived from another lies within it, so one the scope does not
   * reach must not lapse because its source did: a run of a deleted series, an
   * attempt or sub-task whose source task was deleted (task_mwhwdr1i47e5d65f20).
   * It keeps the bounds it was issued within, its expiry among them.
   */
  private async handDerivedDelegationsUp(revoked: Map<string, Record<string, unknown>>): Promise<void> {
    if (!revoked.size) return;
    const reparent = this.db.prepare('UPDATE human_delegations SET json=? WHERE id=? AND revokedAt IS NULL');
    for (const row of (await this.db.prepare('SELECT id, json FROM human_delegations WHERE revokedAt IS NULL').all()) as any[]) {
      try {
        const record = JSON.parse(row.json) as Record<string, unknown>;
        let parent = record.parentDelegationId as string | undefined;
        if (!parent || !revoked.has(parent)) continue;
        const seen = new Set<string>();
        while (parent && revoked.has(parent) && !seen.has(parent)) {
          seen.add(parent);
          parent = revoked.get(parent)!.parentDelegationId as string | undefined;
        }
        const { parentDelegationId: _gone, ...rest } = record;
        (await reparent.run(JSON.stringify(parent ? { ...rest, parentDelegationId: parent } : rest), row.id));
      } catch { /* malformed historical state is unusable, but must not block revocation */ }
    }
  }

  async revokeHumanDelegationsForTask(taskId: string): Promise<number> {
    return this.db.transaction(async () => {

    return (await this.revokeHumanDelegations({ taskId }));
  
    });
  }

  /**
   * A person no longer acts somewhere (removed from an organization or a
   * project, deprovisioned by its identity provider): every delegation of
   * theirs whose task is there is revoked at once. The live check
   * (TokenAuthority `personActs`) would refuse them at the next mint anyway;
   * revoking makes it durable, so their access coming back later does not
   * restart tasks they had stopped acting for. Elsewhere theirs stand.
   */
  async revokePersonDelegations(userId: string, where: PersonDelegationScope): Promise<number> {
    return this.db.transaction(async () => {
    const update = this.db.prepare('UPDATE human_delegations SET revokedAt=? WHERE id=? AND revokedAt IS NULL');
    const gone = new Map<string, Record<string, unknown>>();
    for (const { id, record } of (await this.personDelegationRows(userId, where)))
      if (Number((await update.run(Date.now(), id)).changes)) gone.set(id, record);
    (await this.handDerivedDelegationsUp(gone));
    return gone.size;
    });
  }

  /** The live delegations `userId` issued (each task acting for them, its
   * agents', its runs' and sub-tasks') whose task is `where`: an organization,
   * a project, or `everywhere` ("Sign out everywhere"). */
  async livePersonDelegations(userId: string, where: PersonDelegationScope): Promise<Array<{ id: string; taskId?: string }>> {
    return (await this.personDelegationRows(userId, where))
      .map(({ id, record }) => ({ id, ...(typeof record.taskId === 'string' ? { taskId: record.taskId } : {}) }));
  }

  private async personDelegationRows(userId: string, where: PersonDelegationScope): Promise<Array<{ id: string; record: Record<string, unknown> }>> {
    const out: Array<{ id: string; record: Record<string, unknown> }> = [];
    for (const row of (await this.db.prepare(`SELECT id, json FROM human_delegations WHERE revokedAt IS NULL
      AND json_extract(json, '$.humanUserId')=?`).all(userId)) as Array<{ id: string; json: string }>) {
      try {
        const record = JSON.parse(row.json) as Record<string, unknown>;
        if (where === 'everywhere') { out.push({ id: String(row.id), record }); continue; }
        const task = typeof record.taskId === 'string'
          ? (await this.db.prepare('SELECT projectId FROM tasks WHERE id=?').get(record.taskId)) as { projectId: string } | undefined : undefined;
        const projectId = task?.projectId ?? (typeof record.projectId === 'string' ? record.projectId : undefined);
        const organizationId = projectId ? (await this.getProject(projectId))?.organizationId : record.organizationId;
        const there = (where.projectId && projectId === where.projectId)
          || (where.organizationId && (organizationId === where.organizationId || record.organizationId === where.organizationId));
        if (there) out.push({ id: String(row.id), record });
      } catch { /* malformed historical state is unusable, but must not block revocation */ }
    }
    return out;
  }

  /**
   * Every API token that acts as `userId` stops working ("Sign out
   * everywhere"): the tokens their sessions, CLI logins and apps were given
   * (principal `user:<id>`), and the ones minted for tasks acting for them
   * (`humanSubject`). With `organizationId` (an organization's administrator)
   * only those scoped to that organization: a token of theirs that reaches
   * elsewhere, a session's included, is not the organization's to end.
   * Returns how many were live.
   */
  async revokeUserScopedTokens(userId: string, organizationId?: string): Promise<number> {
    return this.db.transaction(async () => {
      const now = Date.now();
      const own = 'UPDATE scoped_tokens SET revokedAt=? WHERE principal=? AND revokedAt IS NULL';
      let revoked = Number((await (organizationId
        ? this.db.prepare(`${own} AND organizationId=?`).run(now, `user:${userId}`, organizationId)
        : this.db.prepare(own).run(now, `user:${userId}`))).changes);
      const acting = `UPDATE scoped_tokens SET revokedAt=? WHERE revokedAt IS NULL
        AND (json_extract(json, '$.humanSubject.userId')=? OR json_extract(json, '$.actor.userId')=?)`;
      revoked += Number((await (organizationId
        ? this.db.prepare(`${acting} AND organizationId=?`).run(now, userId, userId, organizationId)
        : this.db.prepare(acting).run(now, userId, userId))).changes);
      return revoked;
    });
  }

  /** A person's push devices are forgotten (web, phone, desktop): a device
   * signed out everywhere receives no more of their notifications. */
  async deletePushSubscriptionsOf(userId: string, now = Date.now()): Promise<number> {
    const rows = (await this.db.prepare('SELECT * FROM push_subscriptions WHERE userId=?').all(userId)) as PushSubscriptionRow[];
    for (const row of rows) (await this.removePushDevice(row, 'signed out everywhere', now, `user:${userId}`));
    return rows.length;
  }

  /** Every task whose params' JSON contains `text` (a task id, a key), for a
   * migration that must find what names it; LIKE's wildcards in `text` only widen the match. */
  async tasksWhoseParamsMention(text: string): Promise<TaskRecord[]> {
    const rows = (await this.db.prepare('SELECT id FROM tasks WHERE params LIKE ?').all(`%${text}%`)) as Array<{ id: string }>;
    const out: TaskRecord[] = [];
    for (const row of rows) { const task = await this.getTask(String(row.id)); if (task) out.push(task); }
    return out;
  }

  /** Every settings row: each scope's (installation, organization, project) values per workflow. */
  async allSettings(): Promise<Array<{ scopeKey: string; workflow: string; values: Record<string, unknown> }>> {
    const rows = (await this.db.prepare('SELECT scopeKey, workflow, json FROM settings ORDER BY scopeKey, workflow').all()) as Array<{ scopeKey: string; workflow: string; json: string }>;
    return rows.flatMap((row) => {
      try { return [{ scopeKey: String(row.scopeKey), workflow: String(row.workflow), values: JSON.parse(row.json) as Record<string, unknown> }]; } catch { return []; }
    });
  }

  /** The tasks that hold a human delegation and may act again: open ones,
   *  series and tasks waiting for a trigger (`KarmaxApi.repairLapsedDelegations`). */
  async tasksWithDelegations(): Promise<TaskRecord[]> {
    const rows = (await this.db.prepare(`SELECT id FROM tasks WHERE params LIKE ?
      AND COALESCE(json_extract(lastView, '$.status'), '') NOT IN ('done', 'cancelled', 'failed')`).all('%"delegationId"%')) as Array<{ id: string }>;
    const out: TaskRecord[] = [];
    for (const row of rows) { const task = await this.getTask(String(row.id)); if (task) out.push(task); }
    return out;
  }

  async revokeHumanDelegations(scope: { taskId?: string; projectId?: string; organizationId?: string; humanUserId?: string }): Promise<number> {
    return this.db.transaction(async () => {

    const update = this.db.prepare('UPDATE human_delegations SET revokedAt=? WHERE id=? AND revokedAt IS NULL');
    const narrow = this.db.prepare('UPDATE human_delegations SET json=? WHERE id=? AND revokedAt IS NULL');
    let revoked = 0;
    const gone = new Map<string, Record<string, unknown>>();
    for (const row of (await this.db.prepare('SELECT id, json FROM human_delegations WHERE revokedAt IS NULL').all()) as any[]) {
      try {
        const record = JSON.parse(row.json) as Record<string, unknown>;
        const projectIds = Array.isArray(record.projectIds) ? record.projectIds as string[] : [];
        let revoke = !!((scope.taskId && record.taskId === scope.taskId)
          || (scope.organizationId && record.organizationId === scope.organizationId)
          || (scope.humanUserId && record.humanUserId === scope.humanUserId));
        if (!revoke && scope.projectId && (record.projectId === scope.projectId || projectIds.includes(scope.projectId))) {
          // A delegation that also reaches other projects loses only this one, as
          // its token does (`revokeScopedTokens`), unless its task is in it: a task
          // granted a throwaway project keeps running once that is deleted (#610).
          const others = record.projectId === scope.projectId ? [] : projectIds.filter((projectId) => projectId !== scope.projectId);
          const task = others.length && typeof record.taskId === 'string'
            ? (await this.db.prepare('SELECT projectId FROM tasks WHERE id=?').get(record.taskId)) as { projectId: string } | undefined : undefined;
          if (others.length && task?.projectId !== scope.projectId)
            (await narrow.run(JSON.stringify({ ...record, projectIds: others }), row.id));
          else revoke = true;
        }
        if (revoke && Number((await update.run(Date.now(), row.id)).changes)) { revoked++; gone.set(String(row.id), record); }
      } catch { /* malformed historical state is unusable, but must not block cleanup */ }
    }
    (await this.handDerivedDelegationsUp(gone));
    return revoked;
  
    });
  }

  /** A deleted project leaves the selected projects of every other task's
   * authorization (and its agents'), as it leaves their delegations: each turn
   * mints within the delegation, so the two must name the same projects. */
  private async withdrawProjectFromTaskAuthorizations(projectId: string): Promise<void> {
    type Entry = { scope?: string; projectIds?: string[]; requested?: { authorization?: { projectIds?: string[] } } };
    const without = (projectIds: string[] | undefined) => {
      const others = projectIds?.filter((id) => id !== projectId);
      return others?.length && others.length < projectIds!.length ? others : projectIds;
    };
    const narrowed = (entry: Entry): Entry => {
      const requested = entry.requested?.authorization;
      return { ...entry, projectIds: without(entry.projectIds),
        ...(requested?.projectIds ? { requested: { ...entry.requested, authorization: { ...requested, projectIds: without(requested.projectIds) } } } : {}) };
    };
    const rows = (await this.db.prepare('SELECT id, params FROM tasks WHERE projectId<>? AND params LIKE ?')
      .all(projectId, `%${JSON.stringify(projectId)}%`)) as Array<{ id: string; params: string }>;
    for (const row of rows) {
      const params = JSON.parse(row.params) as { _authorization?: Entry; _agentAuthorization?: Record<string, Entry> };
      const patch = {
        _authorization: params._authorization && narrowed(params._authorization),
        _agentAuthorization: params._agentAuthorization && Object.fromEntries(Object.entries(params._agentAuthorization)
          .map(([key, entry]) => [key, narrowed(entry)])),
      };
      if (JSON.stringify(patch._authorization) !== JSON.stringify(params._authorization)
        || JSON.stringify(patch._agentAuthorization) !== JSON.stringify(params._agentAuthorization))
        (await this.patchTaskParams(row.id, patch));
    }
  }

  async revokeScopedToken(input: { tokenHash?: string; tokenId?: string }): Promise<void> {
    return this.db.transaction(async () => {

    if (input.tokenHash) (await this.db.prepare('UPDATE scoped_tokens SET revokedAt=? WHERE tokenHash=?').run(Date.now(), input.tokenHash));
    else if (input.tokenId) (await this.db.prepare('UPDATE scoped_tokens SET revokedAt=? WHERE tokenId=?').run(Date.now(), input.tokenId));
  
    });
  }

  /** Revoke credentials by indexed scope rather than parsing every live token. */
  async revokeScopedTokens(scope: { projectId?: string; organizationId?: string }): Promise<number> {
    return this.db.transaction(async () => {
    const now = Date.now();
    let revoked = 0;
    if (scope.projectId) {
      // A token that also reaches other projects loses only this one (an agent
      // granted a throwaway project keeps working when it is deleted), unless
      // this project is its own: its primary project or its task's.
      const shared = (await this.db.prepare(`SELECT t.tokenHash, t.json FROM scoped_tokens t
        JOIN scoped_token_projects p ON p.tokenHash=t.tokenHash AND p.projectId=?
        WHERE t.revokedAt IS NULL AND EXISTS (SELECT 1 FROM scoped_token_projects o
          WHERE o.tokenHash=t.tokenHash AND o.projectId<>?)`).all(scope.projectId, scope.projectId)) as Array<{ tokenHash: string; json: string }>;
      for (const row of shared) {
        const record = JSON.parse(row.json) as { projectId?: unknown; taskId?: unknown };
        const task = typeof record.taskId === 'string'
          ? (await this.db.prepare('SELECT projectId FROM tasks WHERE id=?').get(record.taskId)) as { projectId: string } | undefined : undefined;
        if (record.projectId !== scope.projectId && task?.projectId !== scope.projectId)
          (await this.db.prepare('DELETE FROM scoped_token_projects WHERE tokenHash=? AND projectId=?').run(row.tokenHash, scope.projectId));
      }
      revoked += Number((await this.db.prepare(`UPDATE scoped_tokens SET revokedAt=? WHERE revokedAt IS NULL
        AND tokenHash IN (SELECT tokenHash FROM scoped_token_projects WHERE projectId=?)`)
        .run(now, scope.projectId)).changes);
    }
    if (scope.organizationId)
      revoked += Number((await this.db.prepare('UPDATE scoped_tokens SET revokedAt=? WHERE revokedAt IS NULL AND organizationId=?')
        .run(now, scope.organizationId)).changes);
    return revoked;
  
    });
  }

  async purgeScopedTokens(now = Date.now()): Promise<number> {
    return this.db.transaction(async () => {
    // Delete the same tokens from both tables: one revoked between two
    // statements must not lose its row but keep its scopes.
    const hashes = ((await this.db.prepare('SELECT tokenHash FROM scoped_tokens WHERE expiresAt<=? OR revokedAt IS NOT NULL').all(now)) as Array<{ tokenHash: string }>)
      .map((row) => String(row.tokenHash));
    (await deleteRows(this.db, 'scoped_token_projects', 'tokenHash', hashes));
    (await deleteRows(this.db, 'scoped_tokens', 'tokenHash', hashes));
    return hashes.length;
  
    });
  }

  async purgeHumanDelegations(): Promise<number> {
    return this.db.transaction(async () => {

    // Before this sweep forgets them: a live delegation whose source was
    // revoked (or already purged) before revocation handed what was derived
    // from it up is handed up now (handDerivedDelegationsUp).
    const rows = (await this.db.prepare('SELECT id, json, revokedAt FROM human_delegations').all()) as any[];
    const records = new Map<string, { record: Record<string, unknown>; revoked: boolean }>();
    for (const row of rows) {
      if (purgedDelegation(row.json)) continue; // purged: as good as gone
      try { records.set(String(row.id), { record: JSON.parse(row.json), revoked: row.revokedAt != null }); } catch { /* unusable */ }
    }
    const lapsed = new Map<string, Record<string, unknown>>();
    for (const [id, { record, revoked }] of records) if (revoked) lapsed.set(id, record);
    for (const { record, revoked } of records.values()) {
      const parent = record.parentDelegationId as string | undefined;
      if (!revoked && parent && !records.has(parent)) lapsed.set(parent, {});
    }
    (await this.handDerivedDelegationsUp(lapsed));
    // A revoked delegation keeps only that it was revoked, and for which task,
    // nothing of the person or what they allowed: while its task exists, a
    // revocation must never read as a lapse to restore. Delegations do not
    // expire, so nothing else is purged; tombstones of the old expiry stay
    // (they are restored from their task's grant either way).
    (await this.db.prepare(`DELETE FROM human_delegations WHERE revokedAt IS NOT NULL AND json<>?
      AND json_extract(json, '$.humanUserId') IS NULL AND json_extract(json, '$.taskId') IS NOT NULL
      AND json_extract(json, '$.taskId') NOT IN (SELECT id FROM tasks)`).run(PURGED_DELEGATION));
    let purged = 0;
    for (const row of (await this.db.prepare(`SELECT id, json FROM human_delegations WHERE revokedAt IS NOT NULL
      AND json_extract(json, '$.humanUserId') IS NOT NULL`).all()) as Array<{ id: string; json: string }>) {
      let taskId: unknown;
      try { taskId = (JSON.parse(row.json) as { taskId?: unknown }).taskId; } catch { taskId = undefined; }
      purged += Number((await this.db.prepare('UPDATE human_delegations SET json=? WHERE id=? AND revokedAt IS NOT NULL')
        .run(typeof taskId === 'string' ? JSON.stringify({ taskId }) : PURGED_DELEGATION, row.id)).changes);
    }
    return purged;
  
    });
  }

  /** How long a GitHub delivery id stays in the dedupe table. GitHub retries a
   *  failed delivery for at most ~24 h and the manual "Redeliver" button is a
   *  deliberate act, so a week is generous while still bounding the table. */
  static  GITHUB_DELIVERY_RETENTION_MS = 7 * 24 * 3600_000;

  /** Age out consumed GitHub webhook delivery ids (unbounded growth otherwise:
   *  one row per delivery, forever, and nothing ever deleted them). */
  async purgeGithubDeliveries(olderThanMs = Store.GITHUB_DELIVERY_RETENTION_MS, now = Date.now()): Promise<number> {
    return this.db.transaction(async () => {

    return Number((await this.db.prepare('DELETE FROM github_webhook_deliveries WHERE receivedAt <= ?')
      .run(now - olderThanMs)).changes);
  
    });
  }

  async claimGithubPrObservation(digest: string, now = Date.now()): Promise<boolean> {
    return this.db.transaction(async () => Number((await this.db.prepare(
      'INSERT OR IGNORE INTO github_pr_observations(digest,createdAt) VALUES (?,?)')
      .run(digest, now)).changes) === 1);
  }

  private kvRangeKey(): string {
    return this.db.dialect === 'postgres' ? 'k COLLATE "C"' : 'k';
  }

  /**
   * The periodic retention sweep. Every sweep here is idempotent and bounded, so
   * a caller can run it on any interval (hourly is plenty).
   *
   * This exists because `purgeScopedTokens` had ZERO call sites repo-wide —
   * `scoped_tokens` accumulated every expired and revoked row forever, and the
   * `idx_scoped_tokens_expiry` index existed purely for a sweep that never ran.
   * `github_webhook_deliveries` had the same problem. Per-task `agent.output`
   * pruning is NOT here: it is event-driven off `saveView` (a task settling), so
   * it needs no timer.
   *
   * SEAM: the app boot (`src/main.ts`) is what must schedule this — e.g.
   * Scheduled hourly (and once at boot) by `src/main.ts`, next to the orphan sweep.
   */
  async retentionSweep(now = Date.now()): Promise<{ scopedTokens: number; humanDelegations: number; githubDeliveries: number;
    githubPrObservations: number; subscriptionRequests: number; viewSnapshots: number; publicationFences: number; turnSessions: number;
    permissionRequests: number; events: number; auditEntries: number; projectEvents: number }> {
    const swept = await this.db.transaction(async () => {

    // Keep immutable snapshots through a retry window. A late activity retry can
    // still refer to an older revision while the workflow is live; settled tasks
    // older than a week no longer need those superseded copies.
    let viewSnapshots = 0, publicationFences = 0, turnSessions = 0;
    // Tasks that settled before settle times were recorded start their window now.
    (await this.db.prepare(`INSERT OR IGNORE INTO kv(k,v) SELECT 'retention:settled:' || id, ? FROM tasks
      WHERE json_extract(lastView, '$.status') IN ('done', 'cancelled', 'failed')
        AND NOT EXISTS (SELECT 1 FROM kv WHERE k='retention:view:' || tasks.id)`).run(String(now)));
    // Marker '2' also covers turn checkpoints in every key form (RT-30a), so
    // tasks the earlier sweep marked '1' are swept once more.
    const settled = await this.db.prepare(`SELECT tasks.id, tasks.conversationRef,
        json_extract(tasks.params, '$._workflowRunId') runId FROM tasks
      JOIN kv settle ON settle.k='retention:settled:' || tasks.id
      WHERE json_extract(lastView, '$.status') IN ('done', 'cancelled', 'failed')
        -- PostgreSQL may filter every kv row before the join narrows them, and
        -- one non-numeric value ("developer") aborted the whole sweep. A CASE
        -- is evaluated in order, so only settle times are ever cast.
        AND CASE WHEN settle.k LIKE 'retention:settled:%' THEN CAST(settle.v AS BIGINT) END < ?
        AND NOT EXISTS (SELECT 1 FROM kv WHERE k='retention:view:' || tasks.id AND v='2')`)
      .all(now - 7 * 24 * 60 * 60 * 1000) as Array<{ id: string; conversationRef: string | null; runId: string | null }>;
    for (const settledTask of settled) {
      // Hold the row and re-check: a task resumed (or re-published) since the
      // query above is not settled any more.
      const task = (await this.db.prepare(`SELECT id, conversationRef, json_extract(params, '$._workflowRunId') runId FROM tasks
        WHERE id=? AND json_extract(lastView, '$.status') IN ('done', 'cancelled', 'failed')${this.forKeyShare}`)
        .get(settledTask.id)) as { id: string; conversationRef: string | null; runId: string | null } | undefined;
      if (!task) continue;
      const snapshotPrefix = `view-conversation:${task.id}:`;
      viewSnapshots += Number((await this.db.prepare(`DELETE FROM kv WHERE ${this.kvRangeKey()}>=? AND ${this.kvRangeKey()}<? AND k<>?`)
        .run(snapshotPrefix, `view-conversation:${task.id};`, `${snapshotPrefix}${task.conversationRef ?? ''}`)).changes);
      const fencePrefix = `view-publication-fence:${task.id}:`;
      // Legacy turn ids are keyed by run, not task: the runs this task published
      // from are named in its fences, and its last run in its params.
      const runs = new Set((await this.kvEntries(fencePrefix)).map(({ key }) => key.slice(fencePrefix.length).split(':')[0]!));
      if (typeof task.runId === 'string' && task.runId) runs.add(task.runId);
      publicationFences += Number((await this.db.prepare(`DELETE FROM kv WHERE ${this.kvRangeKey()}>=? AND ${this.kvRangeKey()}<?`)
        .run(fencePrefix, `view-publication-fence:${task.id};`)).changes);
      // The same checkpoints a terminal publication clears (`clearTurnCheckpoints`),
      // for tasks that settled before it did.
      for (const prefix of [`turnsession:${task.id}#`, `turnsession:${task.id}:`, `turnresult:${task.id}:`,
        `task-create:${task.id}:`,
        ...[...runs].filter(Boolean).flatMap((run) => [`turnsession:legacy:${run}:`])])
        turnSessions += (await this.kvDeletePrefix(prefix));
      (await this.db.prepare('INSERT INTO kv(k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
        .run(`retention:view:${task.id}`, '2'));
    }

    // Decided permission requests outlive their decision events by nothing: both
    // go after the event window. Pending ones stay until decided or withdrawn.
    let permissionRequests = 0;
    for (const { key, value } of (await this.kvEntries('permission:request:'))) {
      let request: { status?: string; taskId?: string; projectId?: string; createdAt?: number; resolution?: { at?: number }; withdrawn?: { at?: number } };
      try { request = JSON.parse(value); } catch { continue; }
      const decidedAt = request.resolution?.at ?? request.withdrawn?.at ?? request.createdAt;
      if (request.status === 'pending' || !(Number(decidedAt) < now - 90 * 86400_000)) continue;
      (await this.db.prepare('DELETE FROM kv WHERE k=?').run(key));
      permissionRequests++;
    }
    // Tasks that finished before finishing settled their requests (#400, and
    // credential, authorization and connection requests before pramana#102).
    for (const taskId of (await tasksWithOpenRequests(this))) {
      const row = (await this.db.prepare("SELECT projectId, json_extract(lastView, '$.status') status FROM tasks WHERE id=?").get(taskId)) as { projectId?: string; status?: string } | undefined;
      if (row?.projectId && SETTLES_REQUESTS.has(row.status ?? '')) (await this.settleRequests(row.projectId, taskId, String(row.status)));
    }

    return {
      scopedTokens: (await this.purgeScopedTokens(now)),
      humanDelegations: (await this.purgeHumanDelegations()),
      githubDeliveries: (await this.purgeGithubDeliveries(Store.GITHUB_DELIVERY_RETENTION_MS, now)),
      githubPrObservations: Number((await this.db.prepare(`DELETE FROM github_pr_observations WHERE digest IN
        (SELECT digest FROM github_pr_observations WHERE createdAt<? ORDER BY createdAt LIMIT 10000)`)
        .run(now - 30 * 86400_000)).changes),
      subscriptionRequests: Number((await this.db.prepare(`DELETE FROM subscription_billing_requests
        WHERE createdAt<? AND responseJson IS NOT NULL`).run(now - 30 * 24 * 60 * 60 * 1000)).changes),
      viewSnapshots, publicationFences, turnSessions, permissionRequests,
      auditEntries: Number((await this.db.prepare(`DELETE FROM audit_log WHERE seq IN
        (SELECT seq FROM audit_log WHERE ts<? ORDER BY ts, seq LIMIT 10000)`)
        .run(now - 365 * 86400_000)).changes),
      projectEvents: (await this.pruneProjectEvents(now - PROJECT_EVENT_RETENTION_MS)),
    };
  
    });
    // One transaction per task, so no task's row stays locked for the whole sweep.
    return { ...swept, events: await this.pruneEvents(now - 90 * 86400_000) };
  }

  /** Delete up to 10,000 events from before `cutoff`, oldest first, keeping
   *  each task's step summaries exact. */
  private async pruneEvents(cutoff: number): Promise<number> {
    const aged = (await this.db.prepare(`SELECT e.seq, e.taskId, e.type FROM events e WHERE e.ts<?
          -- An ignored ask is still pending, so only a decision lets it (and
          -- the Ignore that keeps it silent) age out.
          AND (e.type NOT IN (${APPROVAL_ASKS}, ${APPROVAL_DISMISSALS})
            OR EXISTS (SELECT 1 FROM events r WHERE r.taskId=e.taskId
              AND r.type IN (${APPROVAL_DECISIONS})
              AND json_extract(r.payload, '$.requestId')=json_extract(e.payload, '$.requestId')))
          -- The newest published head per repository is state: force-with-lease
          -- reads it (expectedTaskRemoteHeads), however long the task was idle (audit R-8).
          AND NOT (e.type IN ('push.head', 'pr.opened', 'pr.updated') AND NOT EXISTS (SELECT 1 FROM events n
            WHERE n.taskId=e.taskId AND n.seq>e.seq AND n.type IN ('push.head', 'pr.opened', 'pr.updated')
              AND json_extract(n.payload, '$.repo')=json_extract(e.payload, '$.repo')))
          ORDER BY e.ts, e.seq LIMIT 10000`).all(cutoff)) as { seq: number; taskId: string; type: string }[];
    const tasks = new Map<string, { seq: number; turn?: string }[]>();
    const steps = aged.filter((event) => event.type === 'agent.activity').map((event) => Number(event.seq));
    const turnOfEvent = new Map<number, string>();
    for (let i = 0; i < steps.length; i += 500) {
      const some = steps.slice(i, i + 500);
      for (const row of (await this.db.prepare(`${eventTurns(this.db.dialect)} WHERE seq IN (${some.map(() => '?').join(', ')})`).all(...some)) as
        { seq: number; turn: string }[]) turnOfEvent.set(Number(row.seq), row.turn);
    }
    for (const event of aged) {
      const seq = Number(event.seq), turn = turnOfEvent.get(seq);
      tasks.set(event.taskId, [...(tasks.get(event.taskId) ?? []), { seq, ...(turn === undefined ? {} : { turn }) }]);
    }
    let deleted = 0;
    for (const [taskId, events] of tasks) deleted += await this.deleteEventsOfTask(taskId, events);
    return deleted;
  }

  /** Undo a delivery claim so a GitHub redelivery is processed instead of being
   *  short-circuited as a duplicate (see `recordGithubDelivery`). */
  async releaseGithubDelivery(deliveryId: string): Promise<void> {
    return this.db.transaction(async () => {

    (await this.db.prepare('DELETE FROM github_webhook_deliveries WHERE deliveryId=?').run(deliveryId));
  
    });
  }

  /** Serialize independent row choices with the confirmation snapshot. */
  async resourceReview(taskId: string, change?: { begin: string } | { resourceId: string; excluded: boolean } | { freeze: true }): Promise<{ reviewId?: string; excluded: string[]; frozen: boolean }> {
    return this.db.transaction(async () => {
      const key = `resource-review:${taskId}`;
      const initial = '{"excluded":[],"frozen":false}';
      if (change) await this.db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO NOTHING').run(key, initial);
      // PostgreSQL transactions may run in separate gateway/worker processes.
      // Lock the shared row before merging choices or freezing the selection.
      const row = await this.db.prepare(`SELECT v FROM kv WHERE k=?${change && this.db.dialect === 'postgres' ? ' FOR UPDATE' : ''}`).get(key) as { v: string } | undefined;
      let state = JSON.parse(row?.v ?? initial);
      if (change && 'begin' in change) {
        if (state.reviewId !== change.begin) state = { reviewId: change.begin, excluded: state.excluded, frozen: false };
      } else if (change && 'resourceId' in change) {
        if (state.frozen) throw new Error('resource choices have already been confirmed');
        state.excluded = state.excluded.filter((id: string) => id !== change.resourceId);
        if (change.excluded) state.excluded.push(change.resourceId);
      } else if (change && 'freeze' in change) state.frozen = true;
      if (change) await this.db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(key, JSON.stringify(state));
      return state;
    });
  }

  /** Record one change of an autonomy table (its new version), in the same order as the kv write that made it. */
  async appendAutonomyChange(change: { scopeKind: string; scopeId: string; version: number; before?: string; after: string; by: string; via: string; at: number }): Promise<void> {
    await this.db.prepare('INSERT INTO autonomy_changes (scope_kind, scope_id, version, before, after, by, via, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(change.scopeKind, change.scopeId, change.version, change.before ?? null, change.after, change.by, change.via, change.at);
  }

  /** An autonomy table's changes, newest first (or the one at `version`). */
  async autonomyChanges(scopeKind: string, scopeId: string, options: { limit?: number; version?: number } = {}): Promise<Array<{ version: number; before?: string; after: string; by: string; via: string; at: number }>> {
    const rows = (options.version !== undefined
      ? await this.db.prepare('SELECT version, before, after, by, via, at FROM autonomy_changes WHERE scope_kind=? AND scope_id=? AND version=?').all(scopeKind, scopeId, options.version)
      : await this.db.prepare('SELECT version, before, after, by, via, at FROM autonomy_changes WHERE scope_kind=? AND scope_id=? ORDER BY version DESC LIMIT ?')
        .all(scopeKind, scopeId, Math.max(1, Math.min(options.limit ?? 50, 500)))) as Array<Record<string, unknown>>;
    return rows.map((row) => ({ version: Number(row.version), ...(row.before ? { before: String(row.before) } : {}), after: String(row.after),
      by: String(row.by), via: String(row.via), at: Number(row.at) }));
  }

  async kvHas(k: string): Promise<boolean> { return !!(await this.db.prepare('SELECT 1 FROM kv WHERE k=?').get(k)); }

  async kvGet(k: string): Promise<string | undefined> {
    const r = (await this.db.prepare('SELECT v FROM kv WHERE k = ?').get(k)) as any;
    return r?.v;
  }

  async kvSet(k: string, v: string) {
    return this.db.transaction(async () => {

    (await this.db
      .prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
      .run(k, v));
  
    });
  }

  async kvClaim(k: string, v: string): Promise<boolean> {
    return this.db.transaction(async () => {

    return Number((await this.db.prepare('INSERT OR IGNORE INTO kv (k, v) VALUES (?, ?)').run(k, v)).changes) === 1;
  
    });
  }

  /** Replace `expected` with `next` atomically; `undefined` is an absent key on
   * either side. False, changing nothing, when the stored value is not `expected`. */
  async kvCompareAndSet(k: string, expected: string | undefined, next: string | undefined): Promise<boolean> {
    if (expected === undefined) return next === undefined ? !(await this.kvHas(k)) : this.kvClaim(k, next);
    return this.db.transaction(async () => Number((next === undefined
      ? await this.db.prepare('DELETE FROM kv WHERE k=? AND v=?').run(k, expected)
      : await this.db.prepare('UPDATE kv SET v=? WHERE k=? AND v=?').run(next, k, expected)).changes) === 1);
  }

  /** The first key after every key that starts with `prefix`, so a prefix
   * becomes a primary-key range (undefined when no such key exists). */
  private kvPrefixEnd(prefix: string): string | undefined {
    const chars = Array.from(prefix);
    for (let i = chars.length - 1; i >= 0; i--) {
      const codePoint = chars[i]!.codePointAt(0)!;
      if (codePoint < 0x10ffff) return chars.slice(0, i).join('') + String.fromCodePoint(codePoint + 1);
    }
    return undefined;
  }

  /** Delete every key starting with `prefix` through the primary-key range; the
   * literal prefix check keeps exact semantics under any collation (PS-8). */
  private async kvDeletePrefix(prefix: string): Promise<number> {
    const key = this.kvRangeKey();
    const end = this.kvPrefixEnd(prefix);
    return Number((end
      ? await this.db.prepare(`DELETE FROM kv WHERE ${key} >= ? AND ${key} < ? AND substr(k, 1, length(?))=?`).run(prefix, end, prefix, prefix)
      : await this.db.prepare(`DELETE FROM kv WHERE ${key} >= ? AND substr(k, 1, length(?))=?`).run(prefix, prefix, prefix)).changes);
  }

  async kvEntries(prefix: string): Promise<Array<{ key: string; value: string }>> {
    const end = this.kvPrefixEnd(prefix);
    const key = this.kvRangeKey();
    const rows = prefix
      ? end
        ? await this.db.prepare(`SELECT k, v FROM kv WHERE ${key} >= ? AND ${key} < ? ORDER BY ${key}`).all(prefix, end)
        : await this.db.prepare(`SELECT k, v FROM kv WHERE ${key} >= ? ORDER BY ${key}`).all(prefix)
      : await this.db.prepare('SELECT k, v FROM kv ORDER BY k').all();
    return (rows as any[]).filter((row) => String(row.k).startsWith(prefix))
      .map((row) => ({ key: String(row.k), value: String(row.v) }));
  }

  async clearTurnCheckpoints(taskId: string, runId?: string): Promise<void> {
    await this.db.transaction(async () => {
      for (const prefix of [`turnsession:${taskId}#`, `turnsession:${taskId}:`, `turnresult:${taskId}:`, `task-create:${taskId}:`,
        ...(runId ? [`turnsession:legacy:${runId}:`] : [])]) await this.kvDeletePrefix(prefix);
    });
  }

  async kvDelete(k: string): Promise<void> {
    return this.db.transaction(async () => {
 (await this.db.prepare('DELETE FROM kv WHERE k=?').run(k)); 
    });
  }

  /** Immutable evidence of the exact launch-policy set affirmatively accepted.
   * Keep this normalized and append-only; a new policy release creates another
   * row rather than rewriting the evidence for an older action. */
  async recordPolicyAcceptance(input: { userId: string; email?: string; organizationId?: string; context: 'signup' | 'checkout';
    versions: Record<string, string>; acceptedAt?: number; checkoutRequestReference?: string;
    checkoutSessionReference?: string;
    commercialTerms?: Record<string, unknown> }) {
    return this.db.transaction(async () => {

    const row = { id: newId('pa'), userId: input.userId, email: input.email,
      organizationId: input.organizationId, context: input.context, versions: { ...input.versions },
      acceptedAt: input.acceptedAt ?? Date.now(), checkoutRequestReference: input.checkoutRequestReference,
      checkoutSessionReference: input.checkoutSessionReference,
      commercialTerms: input.commercialTerms ? { ...input.commercialTerms } : undefined };
    (await this.db.prepare(`INSERT OR IGNORE INTO policy_acceptances
      (id,userId,email,organizationId,context,versionsJson,acceptedAt,checkoutRequestReference,checkoutSessionReference,commercialTermsJson)
      VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(row.id, row.userId, row.email ?? null, row.organizationId ?? null, row.context,
        JSON.stringify(row.versions), row.acceptedAt, row.checkoutRequestReference ?? null,
        row.checkoutSessionReference ?? null, row.commercialTerms ? JSON.stringify(row.commercialTerms) : null));
    return row;
  
    });
  }

  async policyAcceptances(userId: string): Promise<Array<{ id: string; userId: string; email?: string; organizationId?: string;
    context: 'signup' | 'checkout'; versions: Record<string, string>; acceptedAt: number;
    checkoutRequestReference?: string; checkoutSessionReference?: string;
    commercialTerms?: Record<string, unknown> }>> {
    return ((await this.db.prepare('SELECT * FROM policy_acceptances WHERE userId=? ORDER BY acceptedAt,id').all(userId)) as any[])
      .map((row) => ({ id: String(row.id), userId: String(row.userId), email: row.email ? String(row.email) : undefined,
        organizationId: row.organizationId ? String(row.organizationId) : undefined,
        context: row.context, versions: JSON.parse(String(row.versionsJson)), acceptedAt: Number(row.acceptedAt),
        checkoutRequestReference: row.checkoutRequestReference ? String(row.checkoutRequestReference) : undefined,
        checkoutSessionReference: row.checkoutSessionReference ? String(row.checkoutSessionReference) : undefined,
        commercialTerms: row.commercialTermsJson ? JSON.parse(String(row.commercialTermsJson)) : undefined }));
  }

  /** Run `listener` once, just before this store closes (a process's shutdown): write-behind buffers flush here. */
  onClose(listener: () => Promise<unknown> | unknown): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  async close() {
    const listeners = [...this.closeListeners];
    this.closeListeners.clear();
    for (const listener of listeners) {
      try { await listener(); } catch (error) { console.warn('[store] a close listener failed:', error instanceof Error ? error.message : error); }
    }
    this.organizationEntitlementListeners.clear();
    (await this.db.close());
  }

  /** Apply idempotent row migrations after a legacy database has been imported. */
  async finishLegacyImport(): Promise<void> {
    return this.db.transaction(async () => {

    (await this.migrate());
    (await this.migrateData(true));
    (await this.migrateConversations());
    (await this.migrateSavedViews(true));
    (await this.migrateSharedSettings(true));
    (await this.migrateSettingsOwnedConfig(true));
    (await this.migrateRepositoryUsage(true));
  
    });
  }
}

/** Open the configured backend and import the legacy SQLite store once. */
export async function openStore(sqliteFile: string, databaseUrl?: string,
  options: { hosted?: boolean } = {}): Promise<{ store: Store; migration?: SqliteImportResult }> {
  if (!databaseUrl) return { store: (await Store.create(sqliteFile, options)) };
  const store = (await Store.create(databaseUrl, options));
  try {
    const migration = (await importSqliteDatabase(sqliteFile, store.db, 'store', {
      sentinelTable: 'tasks',
      // Counted from the events as they are copied.
      skipTables: [...AGENT_STEP_TABLE_NAMES, ...TASK_HISTORY_TABLE_NAMES, ...ATTENTION_TABLE_NAMES, ...METRIC_TABLE_NAMES, ...REPOSITORY_USAGE_TABLE_NAMES],
      transformRows: (table, rows) => table === 'organizations'
        ? disambiguateLegacyOrganizationNames(rows as LegacyOrganizationNameRow[])
        : rows,
    }));
    if (migration.imported) (await store.finishLegacyImport());
    return { store, migration };
  } catch (error) {
    (await store.close());
    throw error;
  }
}

interface LegacyOrganizationNameRow extends Record<string, unknown> {
  id: string;
  name: string;
  slug: string;
  createdAt: number;
}

/** Normalize legacy duplicate labels before a unique index or import can reject
 * them. Returning copies keeps the read-only SQLite cutover source untouched. */
function disambiguateLegacyOrganizationNames<T extends LegacyOrganizationNameRow>(organizations: T[]): T[] {
  const ordered = [...organizations].sort((left, right) => Number(left.createdAt) - Number(right.createdAt)
    || left.id.localeCompare(right.id));
  const occupied = new Set(ordered.map((organization) => canonicalAccountName(organization.name)));
  const preserved = new Set<string>();
  const renamed = new Map<string, string>();
  for (const organization of ordered) {
    const key = canonicalAccountName(organization.name);
    if (!preserved.has(key)) {
      preserved.add(key);
      continue;
    }
    const base = organization.slug.trim() || 'organization';
    let candidate = base;
    for (let suffix = 2; occupied.has(canonicalAccountName(candidate)); suffix++)
      candidate = `${base}-${suffix}`;
    renamed.set(organization.id, candidate);
    occupied.add(canonicalAccountName(candidate));
    preserved.add(canonicalAccountName(candidate));
  }
  return organizations.map((organization) => renamed.has(organization.id)
    ? { ...organization, name: renamed.get(organization.id)! }
    : organization);
}

function cardRow(r: any) {
  return {
    id: r.id,
    provider: r.provider,
    scope: r.scope,
    scopeId: r.scopeId ?? undefined,
    label: r.label,
    cap: r.cap,
    available: r.available,
    merchantLock: r.merchantLock ? JSON.parse(r.merchantLock) : undefined,
    externalId: r.externalId ?? undefined,
    currency: r.currency ?? 'usd',
    status: r.status ?? 'active',
    cardholderId: r.cardholderId ?? undefined,
    last4: r.last4 ?? undefined,
    ...(r.sharing ? { sharing: JSON.parse(r.sharing) } : {}),
    ...(r.note ? { note: String(r.note) } : {}),
    ...(r.note && r.noteBy ? { noteBy: String(r.noteBy), ...(r.noteAt != null ? { noteAt: Number(r.noteAt) } : {}) } : {}),
    createdAt: r.createdAt,
  };
}

function resourceAttachmentRow(row: any): ResourceAttachment {
  return { id: row.id, organizationId: row.organizationId, projectId: row.projectId, name: row.name,
    driver: row.driver, target: JSON.parse(row.target), access: row.access, isolation: row.isolation,
    source: JSON.parse(row.source), credentialHandles: JSON.parse(row.credentialHandles),
    storageLocationId: row.storageLocationId ?? undefined,
    currentRevisionId: row.currentRevisionId ?? undefined, publish: row.publish, enabled: Boolean(row.enabled),
    ...(Number(row.onDemand ?? 0) ? { onDemand: true } : {}),
    createdAt: Number(row.createdAt), updatedAt: Number(row.updatedAt) };
}

export function resourceRevisionRow(row: any): ResourceRevision {
  return { id: row.id, attachmentId: row.attachmentId, parentRevisionId: row.parentRevisionId ?? undefined,
    engine: row.engine, storageLocationId: row.storageLocationId ?? undefined,
    sealedRef: row.sealedRef, rootDigest: row.rootDigest, bytes: Number(row.bytes),
    files: row.files == null ? undefined : Number(row.files), metadata: parseJsonOptional(row.metadata),
    createdByTaskId: row.createdByTaskId ?? undefined, createdAt: Number(row.createdAt) };
}

function storageLocationRow(row: any): StorageLocation {
  return { id: row.id, organizationId: row.organizationId, name: row.name, kind: row.kind,
    config: JSON.parse(row.config), credentialHandle: row.credentialHandle ?? undefined,
    isDefault: Boolean(row.isDefault), status: row.status,
    lastCheckedAt: row.lastCheckedAt == null ? undefined : Number(row.lastCheckedAt),
    lastError: row.lastError ?? undefined, quotaBytes: row.quotaBytes == null ? undefined : Number(row.quotaBytes),
    createdAt: Number(row.createdAt), updatedAt: Number(row.updatedAt) };
}

function resourceLeaseRow(row: any): ResourceLease {
  return { id: row.id, attachmentId: row.attachmentId, revisionId: row.revisionId ?? undefined,
    taskId: row.taskId, worldId: row.worldId, worldGeneration: Number(row.worldGeneration), access: row.access,
    state: row.state, sealedDriverRef: row.sealedDriverRef ?? undefined, createdAt: Number(row.createdAt),
    expiresAt: row.expiresAt == null ? undefined : Number(row.expiresAt),
    releasedAt: row.releasedAt == null ? undefined : Number(row.releasedAt) };
}

function resourceCandidateRow(row: any): ResourceCandidate {
  return { id: row.id, organizationId: row.organizationId, projectId: row.projectId,
    taskId: row.taskId, worldId: row.worldId, worldGeneration: Number(row.worldGeneration),
    attachmentId: row.attachmentId, sourceKind: row.sourceKind,
    sourcePath: row.sourcePath ?? undefined, vaultItemId: row.vaultItemId ?? undefined,
    vaultField: row.vaultField ?? undefined, state: row.state, createdAt: Number(row.createdAt),
    resolvedAt: row.resolvedAt == null ? undefined : Number(row.resolvedAt), resolvedBy: row.resolvedBy ?? undefined,
    ...(row.error ? { error: row.error } : {}) };
}

async function selectRows(db: SqlDatabase, table: string, where: string, args: any[]): Promise<any[]> {
  return (await db.prepare(`SELECT * FROM ${table} WHERE ${where}`).all(...args)) as any[];
}

/**
 * SQLite's default `SQLITE_MAX_VARIABLE_NUMBER` is 32,766 — one placeholder per
 * id means a project with more tasks than that makes `IN (...)` a hard error, so
 * a big project could not be deleted at all. Chunk well under the limit.
 */
const SQL_VARIABLE_CHUNK = 900;

async function chunked<T>(values: T[], run: (chunk: T[]) => Promise<void>): Promise<void> {
  for (let i = 0; i < values.length; i += SQL_VARIABLE_CHUNK) await run(values.slice(i, i + SQL_VARIABLE_CHUNK));
}

async function rowsFor(db: SqlDatabase, table: string, column: string, values: string[]): Promise<any[]> {
  if (!values.length) return [];
  const out: any[] = [];
  (await chunked(values, async (chunk) => {
    out.push(...(await selectRows(db, table, `${column} IN (${chunk.map(() => '?').join(',')})`, chunk)));
  }));
  return out;
}

export async function deleteRows(db: SqlDatabase, table: string, column: string, values: string[]): Promise<void> {
  (await chunked(values, async (chunk) => {
    (await db.prepare(`DELETE FROM ${table} WHERE ${column} IN (${chunk.map(() => '?').join(',')})`).run(...chunk));
  }));
}

function redactWorldHandle(value: string): Record<string, unknown> {
  try {
    const handle = JSON.parse(value) as WorldHandleRef;
    return { version: handle.version ?? 1, id: handle.id, kind: handle.kind, provider: handle.provider ?? handle.kind,
      generation: handle.generation, runnerPoolId: handle.runnerPoolId, environmentDigest: handle.environmentDigest,
      checkpointId: handle.checkpointId };
  } catch { return { redacted: true }; }
}

/** A run that "Sign out everywhere" stopped together with its series
 * (`_authorization.revokedBy.series`), blocked on it: its series stands for it. */
function stoppedWithItsSeries(task: TaskRecord): boolean {
  return !!(task.params?._authorization as { revokedBy?: { series?: string } } | undefined)?.revokedBy?.series
    && isDelegationWithdrawal(task.lastView?.error);
}

function jsonOrNull(value: unknown): string | null {
  return value === undefined ? null : JSON.stringify(value);
}

function parseJsonOptional<T>(value: unknown): T | undefined {
  return typeof value === 'string' && value ? JSON.parse(value) as T : undefined;
}

export function slugify(value: string): string {
  return value.trim().normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 48) || 'workspace';
}

async function uniqueSlug(value: string, used: (candidate: string) => boolean | Promise<boolean>): Promise<string> {
  const base = slugify(value);
  let candidate = base;
  for (let n = 2; (await used(candidate)); n++) candidate = `${base}-${n}`;
  return candidate;
}

/** Path segments the web router and gateway own. An organization owns the top URL
 *  segment by its slug, and a project is addressed at `/<org>/<project>` by the
 *  slug of its name — so a name that slugifies to one of these words would be
 *  shadowed by a built-in route and unreachable in the console (e.g. a project
 *  named "wiki" collides with the organization wiki view). Reject those names at
 *  creation. Keep this in sync with `web/app.js` (`parseRoute` / `ORG_VIEWS`) and
 *  the gateway's `/api` + `/ws` prefixes. */
const RESERVED_ROUTE_SLUGS = new Set([
  'mcp-callback',
  // gateway-owned top-level prefixes
  'api', 'ws', 'mcp', 'oauth',
  // app sign-in approval (web/app.js renderDeviceApproval)
  'device',
  // top-level routes / legacy org paths (an org slug is the first URL segment)
  'invite', 'projects', 'organization', 'organizations', 'installation',
  // `for:me` is the signed-in person in every search (and /me is kept free)
  'me',
  // organization-level views — ORG_VIEWS (a project slug is the segment after the org)
  'insights', 'dashboard', 'settings', 'inbox', 'memory', 'wiki', 'files', 'profile',
  // project-level tabs
  'tasks', 'queue', 'activity',
]);

/** Top-level public pages (web/app.js boot: renderDocsPage, renderPricing,
 *  renderLegal*). Only an organization owns the first URL segment, so only an
 *  organization can be shadowed by them; a project at /<org>/docs is fine. */
const RESERVED_ORGANIZATION_SLUGS = new Set(['docs', 'pricing', 'legal', 'compare', 'use-cases', 'about', 'changelog', 'download']);

/** Throw a user-facing error if `name` (or an explicit `slug`) resolves to a
 *  reserved routing word. Applied at the single creation choke points for
 *  projects and organizations. */
function assertRoutableName(kind: 'project' | 'organization', name: string, slug?: string): void {
  const s = slugify(slug ?? name);
  if (RESERVED_ROUTE_SLUGS.has(s) || (kind === 'organization' && RESERVED_ORGANIZATION_SLUGS.has(s)))
    throw new Error(`"${s}" is a reserved name and can't be used for a ${kind}. Please choose a different name.`);
}

function validateProjectExecutionConfig(config: ProjectConfig): void {
  const raw = config as any;
  const positive = (value: unknown, label: string, minimum = 0) => {
    if (value == null) return;
    if (!Number.isFinite(Number(value)) || Number(value) < minimum) throw new Error(`${label} must be at least ${minimum}`);
  };
  positive(raw.resources?.cpu, 'CPU', 1);
  positive(raw.resources?.memoryMb, 'memory', 128);
  positive(raw.resources?.diskGb, 'disk', 1);
  positive(raw.resources?.gpu, 'GPU', 0);
  positive(raw.monthlyBudgetMicros, 'monthly budget', 0);
  if (raw.environment?.flavor != null && !['headless', 'desktop'].includes(raw.environment.flavor))
    throw new Error('environment flavor must be headless or desktop');
  if (raw.region != null && !['eu', 'us'].includes(raw.region)) throw new Error('region must be eu or us');
  // Zero is the explicit "hibernate on the next lifecycle sweep" value. It is
  // useful under hard budget pressure and in deterministic lifecycle tests;
  // positive intervals below one minute are almost certainly configuration
  // mistakes and would churn provider sandboxes.
  if (Number(raw.hibernateAfterMs) !== 0) positive(raw.hibernateAfterMs, 'hibernate interval', 60_000);
  for (const domain of raw.network?.allowDomains ?? []) {
    if (typeof domain !== 'string' || !/^(?:\*\.)?[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(domain))
      throw new Error(`invalid outbound domain: ${String(domain)}`);
  }
  for (const cidr of raw.network?.allowCidrs ?? []) {
    const [address, prefix, ...extra] = typeof cidr === 'string' ? cidr.split('/') : [];
    const family = address ? isIP(address) : 0;
    const bits = Number(prefix);
    if (extra.length || !family || !/^\d{1,3}$/.test(prefix ?? '') || bits < 0 || bits > (family === 4 ? 32 : 128))
      throw new Error(`invalid outbound CIDR: ${String(cidr)}`);
  }
}

/** The runner pool of an organization's managed compute (RunnerPoolService.ensureDefaultPool). */
export function isManagedComputePool(pool: { id: string; organizationId: string; provider: string; mode: string }): boolean {
  return pool.mode === 'managed' && pool.id === `${pool.organizationId}:tavya-${pool.provider}`;
}

/** How each monthly compute gift converts (migrateMonthlyComputeGifts):
 * packs granted once at its next reset, where it differs from the monthly
 * amount (0: none). Decided per organization by the owner, 2026-12-13 (task
 * #1393; wiki features/managed-compute § Gifted packs): nisada-personal's
 * 1000 a month becomes 30 once; org_personal keeps its own 30, once. */
export const MONTHLY_COMPUTE_GIFT_CONVERSIONS: Readonly<Record<string, number>> = Object.freeze({
  org_mttzkp0z5c0d94e74f: 30,
});

export interface ComputeTopUp {
  id: string; organizationId: string;
  /** charging: written, the provider not yet answered; uncertain: the answer
   * was lost; pending: charged (or a checkout opened), waiting for the
   * payment; paid: credit given. */
  state: 'charging' | 'uncertain' | 'pending' | 'paid' | 'failed';
  creditMicros: number; amountCents: number; subscriptionId?: string; transactionId?: string; error?: string;
  requestedAt: number; settledAt?: number;
  /** auto: bought by auto top-up; manual: credit packs an owner bought;
   * gift: packs the operator gave (no charge; requestedBy gave them). */
  kind: 'auto' | 'manual' | 'gift';
  packs: number;
  /** When its unused credit expires; none for credit bought before credit expired. */
  expiresAt?: number;
  requestKey?: string;
  requestedBy?: string;
  /** saved: charged to the subscription's saved payment method; checkout: paid at a checkout. */
  method: 'saved' | 'checkout';
  checkoutUrl?: string;
  /** What the payment came to, once paid: tax and the total with it. */
  taxCents?: number;
  totalCents?: number;
  /** Credit it still held when it expired (recorded once that month closed). */
  expiredMicros?: number;
  /** A gift's note from the operator. */
  note?: string;
  /** A gift taken back: from then on it covers nothing (who did it: revokedBy). */
  revokedAt?: number;
  revokedBy?: string;
}

function computeTopUpRow(row: Record<string, unknown>): ComputeTopUp {
  const optionalNumber = (value: unknown) => value != null ? Number(value) : undefined;
  const optionalString = (value: unknown) => value != null && value !== '' ? String(value) : undefined;
  return { id: String(row.id), organizationId: String(row.organizationId), state: String(row.state) as ComputeTopUp['state'],
    creditMicros: Number(row.creditMicros), amountCents: Number(row.amountCents), subscriptionId: optionalString(row.subscriptionId),
    transactionId: optionalString(row.transactionId), error: optionalString(row.error),
    requestedAt: Number(row.requestedAt), settledAt: optionalNumber(row.settledAt),
    kind: row.kind === 'manual' || row.kind === 'gift' ? row.kind : 'auto', packs: Number(row.packs ?? 0) || Math.max(1, Math.round(Number(row.amountCents) / 1_000)),
    expiresAt: optionalNumber(row.expiresAt), requestKey: optionalString(row.requestKey), requestedBy: optionalString(row.requestedBy),
    method: row.method === 'checkout' ? 'checkout' : 'saved', checkoutUrl: optionalString(row.checkoutUrl),
    taxCents: optionalNumber(row.taxCents), totalCents: optionalNumber(row.totalCents), expiredMicros: optionalNumber(row.expiredMicros),
    note: optionalString(row.note), revokedAt: optionalNumber(row.revokedAt), revokedBy: optionalString(row.revokedBy) };
}

/** How long after its end a compute hold still counts when the provider has
 * not booked the usage it covered: every feed books within an hour (E2B at a
 * pause, VMs each sweep). */
export const COMPUTE_HOLD_SETTLE_MS = 2 * 60 * 60_000;

export interface ComputeHoldInput {
  id: string; organizationId: string; taskId?: string; worldId?: string; provider: string;
  /** What the hold is for: an agent turn, a wait on jobs, a new machine. */
  purpose: 'turn' | 'jobs' | 'machine';
  /** The machine's provider cost an hour, running, and of its disk. */
  activeMicrosPerHour: number; diskMicrosPerHour: number;
  /** Hold until then, if the credit allows… */
  until: number;
  /** …and refuse unless at least until this. */
  minUntil: number;
}

/** What a hold row still reserves at `now`: its stretch past what the
 * provider has booked for its task, per kind, at its rates. */
function heldCost(hold: Record<string, unknown>, booked: { active: number; disk: number } | undefined, now: number): number {
  // A lump sum (holdSpend) reserves all of it until closed or expired.
  if (hold.amountMicros != null) return hold.closedAt == null && Number(hold.endsAt) > now ? Number(hold.amountMicros) : 0;
  const end = hold.closedAt != null ? Number(hold.closedAt) : Number(hold.endsAt);
  const start = Number(hold.startedAt);
  const span = (bookedUntil = 0) => Math.max(0, end - Math.max(start, bookedUntil)) / 3_600_000;
  return Number(hold.activeMicrosPerHour) * span(booked?.active) + Number(hold.diskMicrosPerHour) * span(booked?.disk);
}

/** kv: when pass-through spend began to be charged at cost (Store.passThroughSince). */
const PASS_THROUGH_SINCE_KEY = 'pricing:pass-through-since';

function monthWindow(now: number): { from: number; to: number } {
  const date = new Date(now);
  return { from: Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1),
    to: Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) };
}

function validateResourceAttachment(value: ResourceAttachment): void {
  if (!value.name.trim() || value.name.length > 120) throw new Error('resource name is required and must be at most 120 characters');
  if (!/^[a-z][a-z0-9._-]*@\d+$/i.test(value.driver)) throw new Error('resource driver must be a versioned registry id');
  if (!['read', 'write'].includes(value.access)) throw new Error('resource access must be read or write');
  if (!['fork', 'shared'].includes(value.isolation)) throw new Error('resource isolation must be fork or shared');
  if (!['discard', 'review'].includes(value.publish)) throw new Error('resource publish policy must be discard or review');
  const driver = resourceDriver(value.driver);
  if (!driver) throw new Error(`resource driver ${value.driver} is not installed`);
  const snapshot = driver.dataPlane === 'snapshot';
  if (value.isolation === 'shared' && value.access === 'write' && value.publish !== 'discard')
    throw new Error('shared writable resources record side effects directly and cannot be promoted');
  if (!driver.isolations.includes(value.isolation)) throw new Error(`${value.driver} does not support ${value.isolation} isolation`);
  if (!driver.targets.includes(value.target.kind)) throw new Error(`${value.driver} does not support ${value.target.kind} targets`);
  if (driver.credentialRequired && !value.credentialHandles.length) throw new Error('credential-backed resources require a credential handle');
  if (value.onDemand && (!snapshot || value.target.kind !== 'path' || value.source.shape === 'file'))
    throw new Error('only a folder of data can be loaded on demand');
  if (value.publish === 'review' && (!snapshot || value.access !== 'write' || value.isolation !== 'fork'))
    throw new Error('reviewed promotion requires a writable, forked snapshot resource');
  const location = (target: { path: string; repository?: string }, label: string) => {
    const normalized = target.path.replace(/\\/g, '/');
    if (!normalized || normalized.startsWith('/') || normalized.split('/').includes('..'))
      throw new Error(`${label} must be world-relative`);
    if (target.repository !== undefined && !/^[A-Za-z0-9._-]+$/.test(target.repository) || /^\.+$/.test(target.repository ?? ''))
      throw new Error(`${label} names an invalid repository`);
  };
  if (value.target.kind === 'path') location(value.target, 'resource path target');
  else if (value.target.kind === 'environment' || value.target.kind === 'service') {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(value.target.name)) throw new Error('resource environment target must be an uppercase variable name');
    if (value.target.kind === 'environment' && value.target.dotenv) {
      location(value.target.dotenv, 'resource .env file');
      if (value.target.dotenv.path.endsWith('/')) throw new Error('resource .env file must name a file');
    }
  } else throw new Error('unknown resource target');
  if (!Array.isArray(value.credentialHandles) || value.credentialHandles.some((handle) => typeof handle !== 'string' || !handle))
    throw new Error('resource credential handles must be non-empty strings');
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function principalKey(principal: ProjectPrincipalRef): string {
  if (principal.kind === 'user') return `user:${principal.userId}`;
  if (principal.kind === 'team') return `team:${principal.teamId}`;
  if (principal.kind === 'organization') return `organization:${principal.organizationId}`;
  if (principal.kind === 'avatar') return `avatar:${principal.avatarId}`;
  return `task-agent:${principal.taskId}:${principal.role}`;
}

function samePrincipal(a: PrincipalRef | undefined, b: PrincipalRef): boolean {
  return !!a && principalKey(a) === principalKey(b);
}

function validateConfirmationPolicy(policy: ConfirmationPolicy): void {
  if (!policy.targets.length) throw new Error('confirmation policy needs at least one target');
  if (typeof policy.rule === 'object') {
    const quorum = Math.floor(policy.rule.quorum);
    if (quorum < 1 || quorum > policy.targets.length) throw new Error('confirmation quorum is outside the target count');
  }
}

function requiredTargets(policy: ConfirmationPolicy): number {
  if (policy.rule === 'any') return 1;
  if (policy.rule === 'all') return policy.targets.length;
  return Math.floor(policy.rule.quorum);
}

function rowToOrganization(r: any): Organization {
  return { id: r.id, name: r.name, slug: r.slug, kind: r.kind, nameVisibility: r.nameVisibility === 'public' ? 'public' : 'members',
    plan: isHostedPlanId(r.plan) ? r.plan : 'free', storagePacks: Number(r.storagePacks ?? 0) || 0,
    computePacks: Number(r.computePacks ?? 0) || 0, ...(r.seatLimit == null ? {} : { seatLimit: Number(r.seatLimit) }),
    ...(Number(r.publicProjects) ? { publicProjects: true as const } : {}), ...(Number(r.publicWiki) ? { publicWiki: true as const } : {}), createdAt: r.createdAt };
}

function rowToTeam(r: any): Team {
  return { id: r.id, organizationId: r.organizationId, projectId: r.projectId ?? undefined,
    name: r.name, slug: r.slug, createdAt: r.createdAt };
}

function rowToGitConnection(r: any): GitConnection {
  return { id: r.id, organizationId: r.organizationId, provider: r.provider,
    installationId: r.installationId, accountLogin: r.accountLogin, accountType: r.accountType ?? undefined,
    createdAt: r.createdAt, suspendedAt: r.suspendedAt ?? undefined };
}

/** A project lands on GitHub through pull requests and on tavya by merging
 * itself (effectiveProjectConfig): one project cannot do both. */
function assertOneRepositoryHost(repositories: Repository[]): void {
  if (repositories.some((repository) => repository.provider === 'tavya') && repositories.some((repository) => repository.provider !== 'tavya'))
    throw new Error('A project’s repositories are either all on tavya or all on GitHub: move the tavya ones to GitHub first');
}

function rowToRepository(r: any): Repository {
  return { id: r.id, organizationId: r.organizationId, provider: r.provider, providerId: r.providerId ?? undefined,
    owner: r.owner, name: r.name, sshUrl: r.sshUrl, defaultBranch: r.defaultBranch,
    private: Boolean(r.private), gitConnectionId: r.gitConnectionId ?? undefined,
    ...(r.upstream ? { upstream: JSON.parse(r.upstream) } : {}),
    createdAt: r.createdAt, updatedAt: r.updatedAt };
}

/** A `push_subscriptions` row as the driver returns it. */
type PushSubscriptionRow = Record<string, unknown>;

function rowToPushSubscription(r: PushSubscriptionRow): PushSubscriptionRecord {
  const base = { id: String(r.id), userId: String(r.userId), ...(r.label ? { label: String(r.label) } : {}),
    createdAt: Number(r.createdAt), ...(r.lastPushedAt == null ? {} : { lastPushedAt: Number(r.lastPushedAt) }) };
  if (r.kind === 'fcm') return { ...base, kind: 'fcm', token: String(r.endpoint), platform: r.platform === 'ios' ? 'ios' : 'android' };
  if (r.kind === 'desktop') return { ...base, kind: 'desktop', key: String(r.endpoint).replace(/^desktop:/, '') };
  return { ...base, kind: 'web', endpoint: String(r.endpoint), keys: { p256dh: String(r.p256dh), auth: String(r.auth) } };
}

/** A task_bookmarks row as SQLite or PostgreSQL returns it. */
type BookmarkDbRow = Record<keyof BookmarkRow, string | number | null>;
function rowToBookmark(row: BookmarkDbRow): BookmarkRow {
  const messageRole = row.messageRole === 'agent' || row.messageRole === 'system' ? row.messageRole : 'user';
  return { taskId: String(row.taskId), role: String(row.role), messageId: String(row.messageId), messageRole,
    ...(row.author ? { author: String(row.author) } : {}), authorLabel: String(row.authorLabel ?? ''), messageTs: Number(row.messageTs ?? 0),
    text: String(row.text ?? ''), createdBy: String(row.createdBy), createdAt: Number(row.createdAt) };
}

/** A task_todos row as SQLite or PostgreSQL returns it. */
type TodoDbRow = Record<Exclude<keyof TodoRow, 'attachments'>, string | number | null> & { attachments?: string | null };
/** An item's attachments as stored (JSON), when it has any. */
function todoAttachments(raw: unknown): { attachments?: TodoRow['attachments'] } {
  if (typeof raw !== 'string' || !raw) return {};
  try { const list = JSON.parse(raw); return Array.isArray(list) && list.length ? { attachments: list } : {}; } catch { return {}; }
}
function rowToTodo(row: TodoDbRow & { text?: unknown; grp?: unknown }): TodoRow {
  const section = (['you', 'answers', 'info', 'work'] as const).find((name) => name === row.section) ?? (row.owner === 'you' ? 'you' : 'work');
  const status = (['todo', 'working', 'blocked', 'done', 'dropped'] as const).find((name) => name === row.status);
  return { id: String(row.id), title: String(row.text), ...(row.body ? { body: String(row.body) } : {}),
    ...(row.position != null ? { position: Number(row.position) } : {}), section, owner: section === 'you' ? 'you' : 'agent', done: !!Number(row.done),
    ...(status ? { status } : section === 'work' ? { status: Number(row.done) ? 'done' : 'working' } : {}),
    ...(row.grp ? { group: String(row.grp) } : {}), ...(row.note ? { note: String(row.note) } : {}), ...(row.waitsOn ? { waitsOn: String(row.waitsOn) } : {}),
    ...(row.task ? { task: String(row.task) } : {}), ...todoAttachments(row.attachments),
    changedAt: Number(row.changedAt ?? row.updatedAt), ...(row.sourceAt != null ? { sourceAt: Number(row.sourceAt) } : {}),
    ...(row.seenAllAt != null ? { seenAllAt: Number(row.seenAllAt) } : {}),
    ...(row.doneBy ? { doneBy: String(row.doneBy) } : {}), ...(row.doneAt != null ? { doneAt: Number(row.doneAt) } : {}),
    createdBy: String(row.createdBy), createdAt: Number(row.createdAt), updatedAt: Number(row.updatedAt),
    ...(row.deletedAt != null ? { deletedAt: Number(row.deletedAt) } : {}),
    ...(row.notice ? { notice: String(row.notice) as TodoChange } : {}), ...(row.noticeBy ? { noticeBy: String(row.noticeBy) } : {}) };
}

/** How long a link request waits for the other account (#1596). */
const ACCOUNT_LINK_REQUEST_MS = 86_400_000;
/** How long a Profile test ask stands before it ends by itself (#1596). */
export const TEST_ASK_MS = 2 * 60_000;
/** The task id a person's test ask stands on: no task's (its tag closes like any ask's). */
export const testAskTaskId = (userId: string): string => `test:${userId}`;

function rowToAlertReceipt(row: Record<string, unknown>): AlertReceipt {
  return { id: String(row.id), userId: String(row.userId), inboxId: String(row.inboxId), at: Number(row.at),
    surface: String(row.surface) as AlertReceipt['surface'], outcome: String(row.outcome) as AlertReceipt['outcome'],
    ...(row.organizationId ? { organizationId: String(row.organizationId) } : {}), ...(row.urgency ? { urgency: String(row.urgency) } : {}),
    ...(row.visible != null ? { visible: Boolean(Number(row.visible)) } : {}), ...(row.focused != null ? { focused: Boolean(Number(row.focused)) } : {}),
    ...(row.closeMs != null ? { closeMs: Number(row.closeMs) } : {}) };
}

function rowToInbox(r: any): InboxItem {
  return { id: r.id, organizationId: r.organizationId, userId: r.userId, eventSeq: r.eventSeq,
    taskId: r.taskId, kind: r.kind, urgency: URGENCY_LEVELS[Number(r.urgency ?? urgencyRank('normal'))] ?? 'normal',
    unread: Boolean(r.unread), actionable: Boolean(r.actionable),
    createdAt: r.createdAt, readAt: r.readAt ?? undefined,
    ...(r.subject ? { subject: JSON.parse(r.subject) } : {}) };
}

function rowToExecution(row: any): ExecutionRecord {
  return {
    id: row.id, organizationId: row.organizationId, projectId: row.projectId, taskId: row.taskId,
    worldId: row.worldId, generation: Number(row.generation), kind: row.kind, label: row.label,
    command: row.command ?? undefined, server: Boolean(row.server), openUrls: JSON.parse(row.openUrls || '[]'),
    state: row.state, startedAt: Number(row.startedAt), heartbeatAt: Number(row.heartbeatAt),
    endedAt: row.endedAt == null ? undefined : Number(row.endedAt),
    exitCode: row.endedAt == null ? undefined : row.exitCode == null ? null : Number(row.exitCode),
    runnerLeaseId: row.runnerLeaseId ?? undefined,
  };
}

/** How long after a preview lease's expiry its hostname may still get a
 * certificate. Bounded so Caddy stops renewing certificates for dead names. */
export const PREVIEW_TLS_GRACE_MS = 24 * 60 * 60_000;

function rowToPreviewLease(row: any): PreviewLease {
  return {
    id: row.id, organizationId: row.organizationId, projectId: row.projectId, taskId: row.taskId,
    worldId: row.worldId, generation: Number(row.generation), port: Number(row.port), public: Boolean(row.public),
    tokenHash: row.tokenHash ?? undefined, runnerLeaseId: row.runnerLeaseId ?? undefined, provider: row.provider,
    createdBy: row.createdBy, createdAt: Number(row.createdAt), expiresAt: Number(row.expiresAt),
    revokedAt: row.revokedAt == null ? undefined : Number(row.revokedAt),
    hostname: row.hostname ?? undefined,
  };
}


function rowToRunnerPool(r: any): RunnerPool {
  return { id: r.id, organizationId: r.organizationId, name: r.name, provider: r.provider,
    region: r.region ?? undefined, mode: r.mode, capacity: JSON.parse(r.capacity),
    createdAt: r.createdAt, enabled: Boolean(r.enabled) };
}

function rowToWorldProviderConnection(r: any): WorldProviderConnection {
  return {
    id: r.id,
    organizationId: r.organizationId,
    provider: r.provider,
    name: r.name,
    credentialHandle: r.credentialHandle,
    config: JSON.parse(r.config || '{}'),
    ...(r.limits ? { measuredLimits: JSON.parse(r.limits) } : {}),
    enabled: Boolean(r.enabled),
    status: r.status,
    lastCheckedAt: r.lastCheckedAt == null ? undefined : Number(r.lastCheckedAt),
    lastError: r.lastError ?? undefined,
    createdAt: Number(r.createdAt),
    updatedAt: Number(r.updatedAt),
  };
}

function providerDisplayName(provider: string): string {
  if (provider === 'e2b') return 'E2B';
  if (provider === 'daytona') return 'Daytona';
  if (provider === 'fly') return 'Fly.io';
  if (provider === 'hetzner') return 'Hetzner Cloud';
  if (provider === 'aws') return 'AWS';
  if (provider === 'gcp') return 'Google Cloud';
  if (provider === 'agent37') return 'Agent37';
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

/** The Task defaults a project with no settings row showed from its config
 * (projectSettingsFor's legacy derivation, shared fields only): its first row
 * starts from them, so writing one setting does not drop the others. */
function legacyTaskDefaults(config: Record<string, unknown>): Record<string, unknown> {
  return {
    ...(config.defaultBase ? { base: config.defaultBase } : {}),
    ...(config.defaultTarget ? { target: config.defaultTarget } : {}),
    ...(Array.isArray(config.copyGlobs) && config.copyGlobs.length ? { copyGlobs: config.copyGlobs } : {}),
  };
}

function rowToProject(r: any): Project {
  return { id: r.id, organizationId: r.organizationId ?? 'org_personal', name: r.name, createdAt: r.createdAt, config: JSON.parse(r.config), order: r.ord ?? 0,
    ...(r.folder ? { folder: r.folder } : {}), ...(Number(r.coordinator) ? { coordinator: true as const } : {}),
    ...(Number(r.publicReadOnly) ? { publicReadOnly: true as const } : {}), ...(Number(r.publicData) ? { publicData: true as const } : {}) };
}

/** The organization's wiki repository, in the key-value store. */
export const ORGANIZATION_WIKI_REPOSITORY_KEY = (organizationId: string): string => `organization-wiki:repository:${organizationId}`;

const COORDINATOR_KEEPS_NAME = `The ${CEO_PROJECT_NAME} project keeps its name.`;
const COORDINATOR_UNDELETABLE = `The ${CEO_PROJECT_NAME} project belongs to the organization and cannot be deleted.`;
/** The CEO project's name, and what it was called before (with or without the hyphen), are its alone. */
export function isReservedProjectName(name: string): boolean {
  return RESERVED_PROJECT_SLUGS.includes(slugify(name));
}
function assertUnreservedProjectName(name: string): void {
  if (isReservedProjectName(name)) throw new Error(`“${name.trim()}” is reserved for the organization's ${CEO_PROJECT_NAME} project.`);
}

/** Canonical form of a sidebar folder path: segments trimmed, empties dropped,
 * so "  Work / Clients /" and "Work/Clients" are the same folder. Undefined
 * means top level — the column stores NULL, never ''. */
function normalizeFolder(folder: unknown): string | undefined {
  return String(folder ?? '').split('/').map((s) => s.trim()).filter(Boolean).join('/') || undefined;
}

/** Split the one user-facing project path into its routable leaf name and its
 * implicit sidebar folder. Empty path segments are harmless, matching folder
 * normalization used by drag-and-drop. */
function parseProjectPath(value: unknown): { name: string; folder?: string } {
  const parts = String(value ?? '').split('/').map((part) => part.trim()).filter(Boolean);
  const name = parts.pop();
  if (!name) throw new Error('project name is required');
  const folder = normalizeFolder(parts.join('/'));
  return { name, ...(folder ? { folder } : {}) };
}
function rowToTag(r: any): Tag {
  return {
    id: r.id,
    projectId: r.projectId,
    name: r.name,
    parentId: r.parentId ?? undefined,
    color: r.color ?? undefined,
    kind: r.kind ?? undefined,
    description: r.description ?? undefined,
    createdAt: r.createdAt,
  };
}
function taskTemplateContentOf(template: TaskTemplate): Omit<TaskTemplateContent, 'workflow'> {
  const { params, notes, authorization, credentialGrants, credentialPolicies, tags, priority } = template;
  return { params, notes, authorization, credentialGrants, credentialPolicies, tags, priority };
}
interface TaskTemplateRow { id: string; organizationId: string; projectId: string | null; name: string; workflow: string;
  content: string; createdBy: string | null; createdAt: number | string; updatedAt: number | string }
function rowToTaskTemplate(r: TaskTemplateRow): TaskTemplate {
  const content = JSON.parse(r.content) as Omit<TaskTemplateContent, 'workflow'>;
  return {
    id: r.id, organizationId: r.organizationId, projectId: r.projectId ?? '', name: r.name, workflow: r.workflow,
    params: content.params ?? {},
    ...Object.fromEntries(Object.entries(content).filter(([key, value]) => key !== 'params' && value !== undefined && value !== null)),
    ...(r.createdBy ? { createdBy: r.createdBy } : {}),
    createdAt: Number(r.createdAt), updatedAt: Number(r.updatedAt),
  };
}
function rowToView(r: any): SavedView {
  return {
    id: r.id,
    projectId: r.projectId,
    ...(r.organizationId && !r.projectId ? { organizationId: r.organizationId } : {}),
    name: r.name,
    query: JSON.parse(r.query),
    icon: r.icon ?? undefined,
    order: r.ord,
    createdAt: r.createdAt,
  };
}
function rowToList(r: any): TaskList {
  return { id: r.id, projectId: r.projectId, name: r.name, createdAt: r.createdAt, order: r.ord };
}
function rowToTaskView(row: { lastView?: string; conversation?: string }): TaskView | undefined {
  return row.lastView ? { ...(row.conversation ? JSON.parse(row.conversation) : {}), ...JSON.parse(row.lastView) } : undefined;
}

function rowToTask(r: any): TaskRecord {
  return {
    id: r.id,
    intentId: r.intentId ?? r.id,
    attemptNumber: r.attemptNumber ?? 1,
    num: r.resolvedNum ?? r.num ?? undefined,
    projectId: r.projectId,
    listId: r.listId,
    title: r.title,
    ...(r.titleManual != null ? { titleManual: !!Number(r.titleManual) } : {}),
    workflow: r.workflow,
    executionWorkflow: r.executionWorkflow ?? r.workflow,
    workflowVersion: r.workflowVersion,
    params: JSON.parse(r.params),
    createdAt: r.createdAt,
    ...(r.statusChangedAt != null ? { statusChangedAt: r.statusChangedAt } : {}),
    order: r.ord,
    parentTaskId: r.parentTaskId ?? undefined,
    createdBy: parseJsonOptional<PrincipalRef>(r.createdBy),
    ...(r.createdVia ? { createdVia: parseJsonOptional<TaskCreatedVia>(r.createdVia) } : {}),
    assignee: parseJsonOptional<PrincipalRef>(r.assignee),
    delegate: parseJsonOptional<PrincipalRef>(r.delegate),
    confirmationPolicy: parseJsonOptional<ConfirmationPolicy>(r.confirmationPolicy),
    subscribers: [],
    notes: r.notes ?? undefined,
    lastView: rowToTaskView(r),
    ...(Number(r.otherAttempt) ? { otherAttempt: true } : {}),
  };
}

/** A tag colour is rendered into an inline `style` custom property; only a
 *  hex literal is accepted so it can never carry a CSS declaration. */
function assertTagKind(kind: unknown): void {
  if (kind == null) return;
  if (kind !== 'type' && kind !== 'topic' && kind !== 'flag') throw new Error('tag kind must be type, topic, or flag');
}

function assertTagColor(color: string | null | undefined): void {
  if (color == null || color === '') return;
  if (!/^#[0-9a-fA-F]{3,8}$/.test(color)) throw new Error('tag color must be a hex colour like #4a90d9');
}

function rowToOrganizationIdentityPolicy(organizationId: string, row: any): OrganizationIdentityPolicy {
  return row ? { organizationId, oidcProviderId: row.oidcProviderId ?? undefined,
    verifiedDomains: JSON.parse(row.verifiedDomains), enforceSso: Boolean(row.enforceSso),
    scimTokenId: row.scimTokenId ?? undefined, updatedAt: Number(row.updatedAt) }
    : { organizationId, verifiedDomains: [], enforceSso: false, updatedAt: 0 };
}

function projectEventFromRow(row: any): ProjectEvent {
  return {
    id: String(row.id), organizationId: String(row.organizationId), projectId: String(row.projectId),
    source: String(row.source), type: String(row.type), key: String(row.eventKey),
    ...(row.subject ? { subject: String(row.subject) } : {}),
    occurredAt: Number(row.occurredAt), receivedAt: Number(row.receivedAt),
    payload: JSON.parse(String(row.payload)) as Record<string, unknown>,
    origin: String(row.origin) as ProjectEvent['origin'], hops: Number(row.hops),
    ...(row.actsAs ? { actsAs: String(row.actsAs) } : {}),
    count: Number(row.count ?? 1), lastSeenAt: Number(row.lastSeenAt ?? row.receivedAt),
    ...(row.recent ? { recent: JSON.parse(String(row.recent)) as EventOccurrence[] } : {}),
    ...(row.distinctValues ? { distinct: JSON.parse(String(row.distinctValues)) as Record<string, string[]> } : {}),
  };
}

function keyedRunFromRow(row: any): KeyedRun {
  return {
    seriesId: String(row.seriesId), key: String(row.runKey), projectId: String(row.projectId), organizationId: String(row.organizationId),
    ...(row.taskId ? { taskId: String(row.taskId) } : {}), state: String(row.state) as KeyedRun['state'],
    ...(row.reason ? { reason: String(row.reason) } : {}), seen: Number(row.seen ?? 1),
    ...(row.liveAt !== null && row.liveAt !== undefined ? { liveAt: Number(row.liveAt) } : {}),
    createdAt: Number(row.createdAt), updatedAt: Number(row.updatedAt),
  };
}

function projectEventClaimFromRow(row: any): ProjectEventClaim {
  return {
    eventId: String(row.eventId), taskId: String(row.taskId), state: String(row.state) as ProjectEventClaimState,
    ...(row.reason ? { reason: String(row.reason) } : {}), ...(row.runId ? { runId: String(row.runId) } : {}),
    ...(row.concurrencyKey !== null && row.concurrencyKey !== undefined ? { concurrencyKey: String(row.concurrencyKey) } : {}),
    ...(Number(row.gated ?? 0) ? { gated: true } : {}), ...(row.gateReason ? { gateReason: String(row.gateReason) } : {}),
    receivedAt: Number(row.receivedAt), updatedAt: Number(row.updatedAt),
  };
}

function taskFollowFromRow(row: any): EventFollow {
  const filter = JSON.parse(String(row.filter)) as Omit<EventFollow, 'id' | 'taskId' | 'projectId' | 'once' | 'createdAt'>;
  return { id: String(row.id), taskId: String(row.taskId), projectId: String(row.projectId), ...filter,
    ...(Number(row.once) ? { once: true } : {}), createdAt: Number(row.createdAt) };
}
