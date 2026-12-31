/**
 * The karmax domain model (SPEC §2) and the task view-model contract (§10.2).
 * These types are shared across the workflow contract, the gateway, and the UI.
 */

// ─── Identity ────────────────────────────────────────────────────────────────

import type { FollowUpTrigger, TaskTrigger, TriggerState } from './triggers.js';
import type { HostedPlanId } from './entitlements.js';
import type { TodoList } from './todos.js';
import type { BookmarkView } from './bookmarks.js';
import type { StepTurn } from './agent-steps.js';
export type { FollowUpTrigger, TaskTrigger, TriggerState } from './triggers.js';

/**
 * The coding harness that executes a turn. OpenCode is driven through stable
 * ACP; Kimi/Grok remain in this replay-persistent union for historical workflow
 * data but are not admitted by the current provider registry. Model vendors are
 * separate profile properties because OpenCode can use many of them.
 * Freehand (src/agent/freehand.ts) runs on API keys only, behind its
 * Early-access switch.
 */
export type Provider = 'claude' | 'codex' | 'opencode' | 'kimi' | 'grok' | 'antigravity' | 'freehand' | 'mock';

export type AgentRole = 'do' | 'merge' | 'resolve' | 'confirm' | 'responder' | (string & {});

// ─── Tenancy and collaboration ────────────────────────────────────────────────

/** Immutable references are persisted; display names are resolved at the edge. */
export type PrincipalRef =
  | { kind: 'user'; userId: string }
  | { kind: 'team'; teamId: string }
  | { kind: 'avatar'; avatarId: string }
  | { kind: 'task-agent'; taskId: string; role: string };

/** The credential a task was created with, beside its creator (`createdBy`):
 * an app grant of the person — a CLI device login, an MCP client's OAuth
 * consent or a personal access token (src/auth/app-grants.ts) — or tavya's own
 * automation (a trigger, GitHub recovery), named by its system principal. */
export type TaskCreatedVia =
  | { kind: 'cli' | 'mcp' | 'token'; grantId: string; name: string }
  | { kind: 'system'; principal: string };

/** A task's creator as a reader sees it (TaskView.creator). `task` is the task
 *  whose agent — or the Authorizer — created it, named only to a reader who may
 *  read that task. */
export interface TaskCreator {
  createdBy?: PrincipalRef;
  via?: TaskCreatedVia;
  /** The installer that made it for `createdBy`, its sponsor (src/domain/automation-sponsor.ts). */
  sponsoredBy?: string;
  task?: { id: string; projectId: string; num?: number; title: string };
}

/** Project access may also target the entire containing organization. This is
 * deliberately project-specific; @all is not a valid task assignee. */
export type ProjectPrincipalRef = PrincipalRef | { kind: 'organization'; organizationId: string };

export type ConfirmationTarget = PrincipalRef | { kind: 'project-role'; projectId: string; role: string };

export interface ConfirmationPolicy {
  targets: ConfirmationTarget[];
  rule: 'any' | 'all' | { quorum: number };
}

export interface Organization {
  /** Name discovery only; never grants access to organization resources. */
  nameVisibility: 'members' | 'public';
  id: string;
  name: string;
  slug: string;
  /** Slugs from before a rename; their URLs still lead here. */
  previousSlugs?: string[];
  kind: 'personal' | 'team';
  /** Hosted billing selection. Private installations ignore monetization plans. */
  plan: HostedPlanId;
  /** Paid storage packs billing has verified; ignored on Free. */
  storagePacks?: number;
  /** Paid compute packs billing has verified; ignored on Free. */
  computePacks?: number;
  /** People a Team covers when nothing bills a new seat (a gifted Team, with
   * any seats bought beside it); absent when anyone may join. */
  seatLimit?: number;
  /** Its projects may each be opened to anyone, read-only (wiki features/public-projects). */
  publicProjects?: true;
  /** While `publicProjects`: its wiki is public too. */
  publicWiki?: true;
  createdAt: number;
}

export interface OrganizationMembership {
  organizationId: string;
  userId: string;
  role: 'owner' | 'admin' | 'member';
  joinedAt: number;
}

export interface AuthorizationSelection {
  level: string;
  scope: 'projects' | 'organization' | 'global';
  projectIds?: string[];
}

/** A task's Avatar setting (`params.avatar`): its future forks act with its
 * authorization (level, projects, vault credentials, GitHub account) without
 * anyone granting it again. `callableBy` takes the audience selectors of task
 * routing (`@project`, `@maintainers`, `user:<id>`, `@team:<slug>`…); the task's
 * creator may always call it. `forksMayBeAvatars` lets a fork acting with this
 * authority be marked Avatar itself. A fork may ask for less than it holds. */
export interface AvatarSetting {
  callableBy: string[];
  forksMayBeAvatars?: boolean;
  /** The roles its forks may play (`do`, `responder`, `confirm`, `agent`);
   * absent: any. */
  roles?: string[];
}

/** An Avatar as routing and authority read it: a view of a task whose params
 * carry an `AvatarSetting` (src/platform/avatars.ts). Its id is the task's. */
export interface Avatar {
  id: string;
  num?: number;
  organizationId: string;
  projectId: string;
  /** The human who created the task; their live grants back its authority. */
  ownerUserId?: string;
  /** The task's title. */
  name: string;
  /** The task's prompt: what a fork of a never-run Avatar starts from. */
  prompt: string;
  callableBy: string[];
  forksMayBeAvatars: boolean;
  /** The roles its forks may play; empty: any. */
  roles: string[];
  /** The project's judge (wiki features/avatars § The judge): forked only to
   * decide the requests routed to it, while it approves. Absent on any other Authorizer. */
  duties?: { approves: boolean };
  authorization: AuthorizationSelection & {
    profileId: string;
    capabilities: string[];
    organizationId?: string;
    /** Principal whose live grant backs this delegation: the creator, or the
     * Avatar this one is itself a fork of (`avatar:<task id>`). */
    principal?: string;
  };
  credentialPolicies?: Record<string, { use?: 'auto' | 'ask' | 'never'; reveal?: 'auto' | 'ask' | 'never' }>;
  githubAccountId?: string;
  /** The agent the task configures (its fork's default runtime). */
  runtime?: { provider: Provider; model?: string; effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' };
}

export interface AvatarAvailability {
  organization: boolean;
  project: 'inherit' | 'enabled' | 'disabled';
  effective: boolean;
}

export interface OrganizationInvitation {
  id: string;
  organizationId: string;
  email: string;
  role: OrganizationMembership['role'];
  /** Authorization is selected explicitly; membership role is an internal
   * ownership invariant, not a second permissions system. */
  profileId?: string;
  authorization?: AuthorizationSelection;
  invitedBy: string;
  createdAt: number;
  expiresAt: number;
  acceptedAt?: number;
}

export interface Team {
  id: string;
  organizationId: string;
  projectId?: string;
  name: string;
  slug: string;
  createdAt: number;
}

export interface TeamMembership {
  teamId: string;
  userId: string;
  role: 'member';
  joinedAt: number;
}

export interface ProjectMembership {
  projectId: string;
  principal: ProjectPrincipalRef;
  role: 'owner' | 'admin' | 'member' | 'reviewer' | (string & {});
  joinedAt: number;
}

export interface Repository {
  id: string;
  organizationId: string;
  /** `tavya`: hosted by tavya itself (domain/hosted-repository.ts): `sshUrl` is
   * its stable `tavya:<id>/<name>.git`, `owner` its organization's id, and it
   * has no GitHub connection. */
  provider: 'github' | 'tavya';
  providerId?: string;
  owner: string;
  name: string;
  sshUrl: string;
  defaultBranch: string;
  private: boolean;
  gitConnectionId?: string;
  /** The repository this one is a GitHub fork of. Work on a fork is proposed
   * to its upstream: the task branch is pushed to the fork and the pull request
   * opens on the upstream, which needs no tavya App installation. */
  upstream?: RepositoryUpstream;
  createdAt: number;
  updatedAt: number;
}

export interface RepositoryUpstream {
  owner: string;
  name: string;
  defaultBranch: string;
  private: boolean;
}

export interface ProjectRepository {
  projectId: string;
  repositoryId: string;
  baseBranch?: string;
  targetBranch?: string;
  order: number;
}

export interface GitConnection {
  id: string;
  organizationId: string;
  provider: 'github';
  installationId: string;
  accountLogin: string;
  accountType?: 'User' | 'Organization';
  createdAt: number;
  suspendedAt?: number;
}

/**
 * How loudly an ask asks. Urgency is the one knob an agent turns when it needs a
 * person: it orders the inbox (highest first, always) and selects the behaviour
 * that person configured for the level — a system notification, a sound, and in
 * time a connector that reaches them away from the browser.
 */
export type Urgency = 'low' | 'normal' | 'high' | 'critical';

/** Ascending, so the array index IS the rank the inbox row stores and sorts on. */
export const URGENCY_LEVELS: Urgency[] = ['low', 'normal', 'high', 'critical'];

export function urgencyRank(urgency: Urgency): number {
  const rank = URGENCY_LEVELS.indexOf(urgency);
  return rank < 0 ? URGENCY_LEVELS.indexOf('normal') : rank;
}

/** Anything unrecognized collapses to the caller's fallback instead of throwing:
 * urgency is advisory metadata and must never be the reason an ask fails. */
export function normalizeUrgency(value: unknown, fallback: Urgency = 'normal'): Urgency {
  return URGENCY_LEVELS.includes(value as Urgency) ? value as Urgency : fallback;
}

/**
 * What a kind of ask is worth when nobody said. An approval request blocks an
 * agent on a person and is the one thing that cannot proceed without them, so it
 * starts high; an outcome report is not an ask at all, so it starts low. Agents
 * override this per request — the default is what an unopinionated caller gets.
 */
export const DEFAULT_URGENCY: Record<InboxItem['kind'], Urgency> = {
  'approval-requested': 'high',
  // A step only the person can take for the task to go on (turning on their
  // computer's browsing relay): it blocks the agent as an approval does.
  'needs-you': 'high',
  'review-requested': 'normal',
  escalated: 'normal',
  assigned: 'normal',
  mentioned: 'normal',
  update: 'low',
  // A test always names its level (Profile's Test button).
  test: 'critical',
};

export interface InboxItem {
  id: string;
  organizationId: string;
  userId: string;
  eventSeq: number;
  taskId: string;
  kind: 'assigned' | 'mentioned' | 'review-requested' | 'approval-requested' | 'needs-you' | 'escalated' | 'update'
    /** Profile → Notifications → Test (#1596): the person's own test ask, through the real path; ends by itself. */
    | 'test';
  urgency: Urgency;
  unread: boolean;
  actionable: boolean;
  createdAt: number;
  /** When it was put in front of the person, if later than `createdAt`: a row held for an Authorizer
   * (Authorizer first) is listed once its hold ends, with the createdAt of its raise. A page announces a
   * row as new only if it was listed after what it had already read (web/app.js inboxArrivals, #1673). */
  listedAt?: number;
  readAt?: number;
  /** Resource-backed asks use the inbox without manufacturing a task merely to
   * carry a notification. */
  subject?: CredentialNotice | ComputeNotice | BillingNotice;
  /** Critical by tavya's floor, not by its asker (wiki features/ask-loudness): why, which decides how it may wait to ring (ring-policy.ts). */
  floor?: import('./ask-loudness.js').FloorReason;
}

/** A subscription's payment failed (src/billing/past-due.ts, DB-5). */
export interface BillingNotice {
  kind: 'billing';
  stage: 'past_due';
  /** When the payment first failed: one notice per episode. */
  pastDueAt: number;
  /** When what the subscription pays for stops unless it is paid. */
  graceEndsAt: number;
  /** What stops then, in words ("Team, 2 seats and 1 storage pack"). */
  stops: string;
  /** What is owed, when the provider said (cents, tax included). */
  owedCents?: number;
}

/** An organization's managed compute credit is spent (src/world/compute-notices.ts). */
export interface ComputeNotice {
  kind: 'compute';
  month: string;
  /** spent: told it is spent; reminder: its parked computers hibernate in a day; hibernated: they were. */
  stage?: 'spent' | 'reminder' | 'hibernated';
  usedMicros: number;
  creditMicros: number;
  renewsAt: number;
  /** When its parked managed computers are hibernated, and how many. */
  hibernateAt?: number;
  computers?: number;
  /** Only free-trial credit, which does not renew. */
  trial?: boolean;
  /** No monthly credit (Free): only packs bought, which do not renew, and no auto top-up. */
  prepaidOnly?: boolean;
}

/** A login only a person can restore: its sign-in lapses soon, or already did,
 * or its provider refuses it (`refused`: its plan ended, a payment is past due,
 * its sign-in was revoked; #1803). */
export interface CredentialNotice {
  kind: 'credential';
  credentialKey: string;
  provider: string;
  account: string;
  reason: 'expiring' | 'signed-out' | 'refused';
  /** The sign-in's end; for `refused`, when the provider refused it (one notice per refusal). */
  expiresAt: number;
  /** The login's vault handle (model-login:<org>:<provider>:<account>). */
  handle?: string;
  /** `refused`: what the provider said, in its own words. */
  detail?: string;
  /** `refused`: the provider's page that fixes it (its billing or plan page). */
  link?: string;
}

export interface DeliveryPreferences {
  userId: string;
  organizationId: string;
  browser: boolean;
  email: boolean;
  emailUrgencies?: Partial<Record<Urgency, boolean>>;
  /** Which levels are pushed to the person's devices (Web Push). Read back
   * complete: a level never set takes {@link PUSH_DEFAULT_URGENCIES}. */
  pushUrgencies?: Partial<Record<Urgency, boolean>>;
  /** Quiet hours (22:00–08:00 in the person's time zone): only critical rings then. Read back complete: on unless turned off. */
  quietHours?: boolean;
  slack: boolean;
  routine: boolean;
}

/** Like the console's system notifications: only what asks for attention
 * interrupts a phone unless the person says otherwise. */
export const PUSH_DEFAULT_URGENCIES: Record<Urgency, boolean> = { low: false, normal: false, high: true, critical: true };

/** Where an inbox item is delivered besides the inbox itself. */
export type DeliveryChannel = 'browser' | 'email' | 'slack' | 'push';

interface PushDeviceBase {
  id: string;
  userId: string;
  /** What the person calls the device ("Chrome on Android", "tavya on iPhone"), set by the console. */
  label?: string;
  createdAt: number;
  /** The last time a push service accepted a message for it. */
  lastPushedAt?: number;
  /** The last push sent to it and what its push service answered (the push log, 7 days). */
  lastSend?: PushSendRecord;
}

/**
 * One push to one device and its push service's answer (wiki
 * features/push-and-voice § Push log): `accepted` (2xx: the service took it;
 * whether the device showed it is the device's), `gone` (404/410, the device
 * was removed), `refused` (400/403/413: our request, the device kept),
 * `retry` (429/5xx/network), `skipped` (a desktop app not running).
 */
export interface PushSend {
  /** Its push log row's id; the device's notification carries it, so a tap or a swipe is recorded against it. */
  id?: string;
  deviceId: string;
  kind: PushSubscriptionRecord['kind'];
  label?: string;
  /** The push service: its host for a browser (fcm.googleapis.com, web.push.apple.com, …), Firebase for a phone app, desktop app. */
  service: string;
  outcome: 'accepted' | 'gone' | 'refused' | 'retry' | 'skipped';
  /** The push service's HTTP status, for a browser. */
  status?: number;
  detail?: string;
}

/** What a push did: showed (or replaced) a notification, closed one whose ask was answered, or a test alert. */
export type PushSendKind = 'ring' | 'clear' | 'test';

/** A push log row: a send, when, and what it was about (an inbox row, or a test alert). */
export interface PushSendRecord extends Omit<PushSend, 'kind' | 'label'> {
  at: number;
  inboxId?: string;
  taskId?: string;
  test?: boolean;
  /** The notification's tag (one per task or notice) and level. */
  tag?: string;
  urgency?: Urgency;
  kind?: PushSendKind;
  /** When the person tapped it, or swiped it away, on that device. */
  openedAt?: number;
  /** Who reported the tap first: the service worker, or the page it opened (`?push=`; the phone and desktop apps too). */
  openedVia?: PushOpenedVia;
  dismissedAt?: number;
  /** How many answers it carried as buttons (a ring; a device shows those that fit, src/domain/ask-answers.ts). */
  answers?: number;
}
export const PUSH_OPENED_VIA = ['worker', 'page'] as const;
export type PushOpenedVia = typeof PUSH_OPENED_VIA[number];

/** A browser receiving Web Push (RFC 8030): its subscription. `keys` (p256dh,
 * auth) stay on the server. */
export interface WebPushDevice extends PushDeviceBase {
  kind: 'web';
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** A phone app receiving native push through FCM (APNs via FCM on iOS):
 * its FCM registration token (wiki features/phone-apps). */
export interface NativePushDevice extends PushDeviceBase {
  kind: 'fcm';
  token: string;
  platform: 'android' | 'ios';
  /** Registered by an app holding several accounts (wiki features/apps-multi-account): the phone's token is
   * shared with its other accounts, each a row of its own, and this row lasts only while `signIn` does. */
  alongside?: boolean;
  /** The sign-in (identity session or app grant) that registered it: once it ends, the row goes. */
  signIn?: string;
  /** The app draws an ask's answers as its notification's buttons (#1852: Android builds them from a data message,
   *  which an older app would not show at all, so only an app that says so gets one). */
  answers?: boolean;
}

/** A desktop app (wiki features/desktop-apps): reached over the person's own
 * `/ws` connections that announced this device's id, while the app runs. Its
 * `key` is a random id the app keeps, so registering again keeps the row. */
export interface DesktopPushDevice extends PushDeviceBase {
  kind: 'desktop';
  key: string;
}

/** One of a person's devices receiving push. */
export type PushSubscriptionRecord = WebPushDevice | NativePushDevice | DesktopPushDevice;

/** What subscribing a device sends: a browser's subscription, a phone's FCM token, or a desktop app's key. */
export type PushSubscriptionInput =
  | { kind?: 'web'; endpoint: string; keys: { p256dh: string; auth: string }; label?: string }
  | { kind: 'fcm'; token: string; platform: 'android' | 'ios'; label?: string; replaces?: string;
    /** The phone's other accounts keep their rows for this token (an app holding several), tied to `signIn`. */
    alongside?: boolean; signIn?: string;
    /** This app shows an ask's answers as buttons (NativePushDevice.answers); unsaid: as it was. */
    answers?: boolean }
  | { kind: 'desktop'; key: string; label?: string };

export interface OrganizationIdentityPolicy {
  organizationId: string;
  oidcProviderId?: string;
  verifiedDomains: string[];
  enforceSso: boolean;
  scimTokenId?: string;
  updatedAt: number;
}

/** A world that began without repositories, with the ones attached to its
 * project since (`adoptAttachedRepositories`): what its run needs to carry on
 * as a task with repositories. */
export interface AdoptedRepositories {
  world: WorldHandleRef;
  checkouts: Array<{ name: string; path: string; branch: string; base: string; source: string }>;
  /** The project's Git settings as the task now needs them; `repos` are the world's checkouts. */
  project: Pick<ProjectConfig, 'repos' | 'defaultBase' | 'defaultTarget' | 'remote' | 'openGithubPr' | 'landingAuthority'>;
}

/** What a task without repositories kept of its world as it finished. */
export interface KeptWorkspace {
  /** False keeps the world itself: a local world nothing can checkpoint. */
  destroy: boolean;
  checkpointId?: string;
  files?: number;
  /** How long a finished task's saved workspace is kept. */
  keptDays?: number;
}

export interface WorldCheckpoint {
  id: string;
  worldId: string;
  generation: number;
  projectId: string;
  runnerPoolId: string;
  environmentDigest: string;
  repos: Array<{
    repositoryId: string;
    /** Clone/worktree source pinned at checkpoint time. Older checkpoints omit
     * this and recover it from the durable world handle or project config. */
    source?: string;
    checkoutPath: string;
    localPath?: string;
    sourceAuthority?: 'project' | 'origin';
    gitIdentity?: { name: string; email: string };
    /** The commit the checkout was provisioned from; absent when unknown.
     * Older checkpoints may hold the base's name here: read it through
     * `recordedBase` (src/world/types.ts), never as a commit. */
    baseSha?: string;
    branch: string;
    headSha?: string;
    /** Per-checkout branch policy. This matters for platform companions such as
     * the project wiki, which do not necessarily share the project's default. */
    base?: string;
    target?: string;
    targetPinned?: boolean;
    role?: 'project-wiki';
    /** Concurrent agents' branches (`<branch>-agent-N`) with their unlanded
     * work: carried in the delta as a Git bundle when `bundled`
     * (src/world/agent-checkout.ts), and re-made on restore and fork. */
    agentBranches?: Array<{ agent: string; branch: string; headSha: string; startSha?: string }>;
    agentBundle?: string;
  }>;
  /** `format: 2` is a sealed manifest of chunks in `storageLocationId`
   * (src/world/checkpoint-chunks.ts); without it, one legacy KMX1 document. */
  filesystemDelta?: { objectKey: string; sha256: string; bytes: number;
    format?: 2; storageLocationId?: string; files?: number; contentBytes?: number };
  /** Changed paths with no portable bytes (a nested repository, a socket). */
  omitted?: Array<{ path: string; reason: string }>;
  resources?: Array<{ attachmentId: string; revisionId: string }>;
  /** Metadata-only inventory of ignored paths omitted from the portable delta.
   * Contents are never read or uploaded by this safety net. */
  ignored?: IgnoredResourceInventory;
  /** Its ignored files could not be listed: what a move would lose is unknown. */
  ignoredUnknown?: boolean;
  /** Accepted provider-neutral runtime declarations pinned at checkpoint time.
   * Provider snapshots remain accelerators; generated endpoints are excluded. */
  environment?: ProjectEnvironmentSpec;
  services?: ProjectService[];
  createdAt: number;
}

export interface RunnerPool {
  id: string;
  organizationId: string;
  name: string;
  provider: string;
  region?: string;
  mode: 'managed' | 'customer';
  capacity: { activeWorlds: number; cpu: number; memoryMb: number; gpu: number };
  createdAt: number;
  enabled: boolean;
}

/** One organization-owned connection to a remote execution provider. Secrets
 * live only in the encrypted credential broker; this record is safe to return
 * through the UI/API and to include in tenant exports. Keeping one connection
 * per provider makes the common case genuinely one-click while runner pools
 * remain the capacity/policy layer above it. */
export interface WorldProviderConnection {
  id: string;
  organizationId: string;
  provider: 'e2b' | 'daytona' | (string & {});
  name: string;
  credentialHandle: string;
  config: {
    /** Provider-native launch artifact for ordinary headless worlds. */
    template?: string;
    snapshot?: string;
    image?: string;
    /** Optional provider-native desktop variant. E2B defaults to its public
     * `desktop` template; Daytona defaults to its VNC-capable stock image. */
    desktopTemplate?: string;
    desktopSnapshot?: string;
    desktopImage?: string;
    apiUrl?: string;
    target?: string;
    /** VM providers: where machines run (a Fly region, a Hetzner location). */
    region?: string;
    /** Fly.io: the organization slug machines are created in. */
    organization?: string;
    /** Per-machine limits entered in Advanced, for what the provider's API
     * cannot tell (wiki features/computers). Disk is total GB. `pool` is the
     * account's budget across its running machines where the provider cannot
     * say it (Hetzner's CPU and volume limits, E2B's and Fly.io's machine
     * counts); it wins over the measured one. */
    limits?: { cpu?: number; memoryMb?: number; diskGb?: number; pool?: { cpu?: number; machines?: number; diskGb?: number } };
    /** Managed compute: the most of the account's budget one organization may
     * hold while another waits for room, in percent (default 50). */
    share?: number;
    /** An organization's own account: "Always use first" (Settings →
     * Computers) — Any tries it before cheaper computers. Off, it competes on
     * price (wiki features/compute-routing). Absent means on: connections made
     * before 2026-12-27 kept the rule they had (own accounts first); every
     * connection made since stores it, off unless asked. */
    alwaysFirst?: boolean;
    /** Disconnect asked while computers still ran on it (epoch ms): it takes
     * no new ones (enabled false) and is deleted once the last one is gone
     * (WorldProviderConnectionService.finishDisconnects). */
    disconnecting?: number;
  };
  /** What the provider account itself said it allows, from a probe or a
   * refused build (src/world/provider-limits.ts). */
  measuredLimits?: import('./computer-limits.js').ComputerLimits;
  enabled: boolean;
  status: 'untested' | 'ready' | 'error';
  lastCheckedAt?: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

export interface UsageEvent {
  id: string;
  organizationId: string;
  projectId?: string;
  taskId?: string;
  worldId?: string;
  provider: string;
  kind: 'world.active' | 'world.disk' | 'checkpoint.storage' | 'resource.storage' | 'preview.active' | 'agent.request' | 'agent.tokens' | 'agent.cost';
  /** Who pays the upstream bill. `managed` is installation-funded and is
   * disabled in hosted mode until an owner sets an explicit spend cap. */
  fundingSource?: 'managed' | 'byok' | 'customer';
  /** Whether costMicros is an upstream-incurred amount or a conservative
   * estimate used when the provider did not expose priceable usage. */
  costClassification?: 'incurred' | 'estimated' | 'none';
  quantity: number;
  unit: 'second' | 'byte' | 'byte-second' | 'request' | 'token';
  costMicros: number;
  startedAt: number;
  endedAt: number;
  metadata?: Record<string, unknown>;
}

export interface PromotedArtifact {
  id: string;
  organizationId: string;
  projectId: string;
  taskId: string;
  objectKey: string;
  sha256: string;
  bytes: number;
  mediaType: string;
  name: string;
  createdAt: number;
  expiresAt?: number;
}

export interface ExecutionRecord {
  id: string;
  organizationId: string;
  projectId: string;
  taskId: string;
  worldId: string;
  generation: number;
  kind: 'review-action' | 'terminal' | 'preview' | 'agent' | 'command';
  label: string;
  command?: string;
  server: boolean;
  openUrls: string[];
  state: 'starting' | 'running' | 'stop-requested' | 'succeeded' | 'failed' | 'cancelled' | 'lost';
  startedAt: number;
  heartbeatAt: number;
  endedAt?: number;
  exitCode?: number | null;
  runnerLeaseId?: string;
}

export interface ExecutionFrame {
  executionId: string;
  seq: number;
  ts: number;
  stream: 'stdout' | 'stderr' | 'system';
  data: string;
}

export interface PreviewLease {
  id: string;
  organizationId: string;
  projectId: string;
  taskId: string;
  worldId: string;
  generation: number;
  port: number;
  public: boolean;
  tokenHash?: string;
  runnerLeaseId?: string;
  provider: string;
  createdBy: string;
  createdAt: number;
  expiresAt: number;
  revokedAt?: number;
  /** Exact per-lease browser hostname approved for on-demand TLS. */
  hostname?: string;
}

/** Named branch correction discovered while provisioning a repository. */
export interface BranchAdjustment {
  requestedBase: string;
  requestedTarget?: string;
  base: string;
  target: string;
  warning: string;
}

/** Plain, serializable reference to a task world. Workflows and trusted server
 * code carry this opaque handle; only the selected provider is allowed to
 * interpret `root` and `meta`. The gateway replaces it with the public
 * `worldAvailable`/`worldProvider` projection before sending a view to a client.
 * `root` may be a virtual path in a remote sandbox. */
export interface WorldHandleRef {
  /** V2 lifecycle fields are additive so historical v1 Temporal histories replay. */
  version?: 1 | 2;
  /** Replay-compatible provider id. V2 accepts registry strings, not a closed union. */
  kind: string;
  /** Canonical V2 spelling; `kind` remains while V1 histories exist. */
  provider?: string;
  id: string;
  generation?: number;
  runnerPoolId?: string;
  environmentDigest?: string;
  checkpointId?: string;
  /** Provider-interpreted encrypted reference. Never contains a plaintext sandbox id/token. */
  sealedProviderRef?: string;
  /** Stable path inside the environment; unlike `root`, never denotes a control-plane path. */
  workspaceRoot?: string;
  root: string;
  /** Default agent/process directory inside the world boundary. */
  workdir?: string;
  branch: string;
  base: string;
  repo?: string;
  target?: string;
  repos?: { name: string; role?: 'project-wiki'; repo: string; root: string; branch: string; base: string; target?: string;
    /** True when an attachment or a setup fallback gives this repo its own target. False means
     * `target` is the task's initial value and live task updates take precedence. */
    targetPinned?: boolean; baseSha?: string; localPath?: string; branchAdjustment?: BranchAdjustment }[];
  meta?: Record<string, unknown>;
  warnings?: string[];
}

/**
 * Every durable merge-queue lease a task world can own. Kept in the pure domain
 * contract so deterministic workflows and the platform's out-of-band lifecycle
 * controls use exactly the same keys when acquiring and withdrawing work.
 */
export function mergeQueueDomains(
  world: WorldHandleRef | undefined,
  target: string,
  projectId: string,
): string[] {
  const domains = world?.repos?.length
    ? world.repos.map((repo) =>
      `${repo.localPath ?? repo.repo}:${repo.targetPinned === false ? target : (repo.target ?? target)}`)
    : [`${world?.repo ?? projectId}:${target}`];
  return [...new Set(domains)].sort();
}

/**
 * How long a task parked in a merge queue waits between position refreshes.
 *
 * The grant itself arrives as a signal, which wakes the wait immediately, so
 * this interval only controls how fresh the *displayed* position is — it costs
 * no merge latency. It is deliberately coarse because every tick appends
 * activity and workflow-task events to a history Temporal hard-caps at 50MB:
 * a 5s tick let a few hours of queueing terminate the task outright.
 */
export const MERGE_POLL = '30s';

/** Whether two merge-queue positions are indistinguishable to a viewer, and so
 *  whether re-publishing the (large) task view would tell anyone anything. */
export function samePosition(
  a: TaskView['mergeQueue'],
  b: TaskView['mergeQueue'],
): boolean {
  return a?.position === b?.position
    && a?.total === b?.total
    && !!a?.unreachable === !!b?.unreachable;
}

// ─── Project / list / task records (the metadata index) ──────────────────────

export interface Project {
  id: string;
  /** Every project belongs to exactly one tenant. Optional only while reading
   * historical workflow/test fixtures created before the organization migration. */
  organizationId?: string;
  name: string;
  createdAt: number;
  config: ProjectConfig;
  /** Hand-picked sidebar position within the organization (drag to reorder).
   * Optional only while reading historical fixtures, where creation order rules. */
  order?: number;
  /** Sidebar folder as a `/`-separated path ("Work/Clients"). Folders are
   * implicit — one exists exactly while a project names it — so there is no
   * folder entity to create, rename, or garbage-collect. Absent = top level. */
  folder?: string;
  /** The organization's co-ordinator project (Store.ensureOrganizationCoordinatorProject):
   * one per organization, where its organization-wide work (Ask) lives; it
   * cannot be deleted, renamed or moved to another organization. */
  coordinator?: true;
  /** Anyone may browse it, read-only, while its organization allows public
   * projects (wiki features/public-projects); never the co-ordinator project. */
  publicReadOnly?: true;
  /** "Data too": its data folders are public as well (read-only, their current
   * version), while the project itself is public. Members need
   * `project:settings:read` for data, so it is an opt-in of its own. */
  publicData?: true;
}

export interface ProjectConfig {
  /** Repository sources: local filesystem paths for local worlds, SSH Git URLs
   * for hosted worlds. */
  repos?: string[];
  /** Default base branch worlds branch off (e.g. "main"). */
  defaultBase?: string;
  /** Default branch merges land on. */
  defaultTarget?: string;
  /** @deprecated Self-hosted compatibility/import path. Project resources and
   * credential injection are the durable/hosted model (SPEC §11.4). */
  copyGlobs?: string[];
  /** @deprecated Superseded by `remote: 'pr'` (wiki plans/PLAN-git-config §5); still honored. */
  openGithubPr?: boolean;
  /**
   * Remote policy (wiki plans/PLAN-git-config §5): what leaves the machine, and when.
   * 'none' (self-hosted/local default) — merges are local. 'push' — the target
   * branch is pushed after a merge lands. 'pr' — the task branch is pushed and a
   * GitHub PR opened at the PR stage, and the target pushed after merge. Hosted
   * GitHub projects default to 'pr' and do not accept 'none'. Anything beyond
   * this happens only when a task explicitly asks its agent to push.
   */
  remote?: RemotePolicy;
  /** Who is expected to order pull-request landing. `auto` prefers a provider
   * queue/auto-merge and falls back to Karmax admission only when strict
   * freshness needs serialization. `external` is for a repository-triggered
   * third-party queue Karmax can observe but must never shadow. `karmax` forces
   * the fair fallback admission queue. */
  landingAuthority?: LandingAuthority;
  /** Allow one task to partition its change across several branches, each landing
   *  as its own pull request (SPEC §11.1, the agent's `create_branch`). The world
   *  nests its checkouts at Setup, so a branch added later has somewhere to live
   *  inside the world boundary. Branches land together at the task's Review and
   *  Merge, except one the agent opens on its own (`open_pr` with `branch`,
   *  software-dev ≥1.30), which becomes a sub-task with its own. */
  multiPr?: boolean;
  /** @deprecated Human-created development ignores this field and always uses
   *  the creator's user-owned default Git profile. Retained for replay and for
   *  system/automation work with no human creator, where it selects an
   *  organization service profile. */
  gitProfile?: string;
  /** role -> agent profile id. */
  defaultProfiles?: Record<string, string>;
  /** World backend. */
  worldProvider?: string;
  /** Resume provider-backed worlds after a parked wait (§11.3). */
  resumeWorlds?: boolean;
  /** Hosted execution pool and declared resources. `diskGb` is the free space
   * the task's files get (E2B: template `minFreeDiskMb`; Daytona: disk size). */
  runnerPoolId?: string;
  resources?: { cpu?: number; memoryMb?: number; diskGb?: number; gpu?: number };
  /** Remote-world egress policy. Normal coding uses unrestricted internet;
   * allowlists are an explicit organization-level hardening mode. */
  network?: { allowDomains?: string[]; allowCidrs?: string[]; unrestricted?: boolean; basic?: boolean };
  /** Immutable remote environment selector. Provider adapters resolve this to
   * their image/snapshot primitive and stamp the result on the world handle. */
  environment?: { flavor?: 'headless' | 'desktop'; template?: string; image?: string; snapshot?: string };
  /** Hard monthly provider-cost ceiling; provisioning queues once exhausted. */
  monthlyBudgetMicros?: number;
  /** Parked-world retention before portable hibernation (default seven days). */
  hibernateAfterMs?: number;
  /** Where provider "Any" may place the task's computer (wiki features/compute-routing). */
  region?: 'eu' | 'us';
  /** A task's price ceiling: the most an hour of its computer may take from
   * the compute credit, in USD micros (ComputerSpec.maxPriceMicrosPerHour) —
   * the task's own, else its project's or organization's Task default. */
  maxPriceMicrosPerHour?: number;
  /** When the agents' browser goes through the task's person's computer (wiki
   * features/browsing-relay): off, for sites that turn the computer away
   * (`blocked`, the default), or always. */
  browseVia?: 'off' | 'blocked' | 'always';
}

// ─── Project resources (SPEC §11.4) ────────────────────────────────────────

export type ResourceAccess = 'read' | 'write';
export type ResourceIsolation = 'fork' | 'shared';
export type ResourcePublishPolicy = 'discard' | 'review';
/** A location inside a world. With `repository` (a world checkout name, like
 * `ProjectEnvironmentSpec.install` keys) `path` is relative to that checkout;
 * without, to the task working directory: the sole development checkout, or
 * the encompassing workspace for multiple development repositories. */
export interface WorldLocation { path: string; repository?: string }

export type ResourceTarget =
  | ({ kind: 'path' } & WorldLocation)
  /** With `dotenv`, a line of that `.env` file instead of an exported variable:
   * repositories in one project may each need their own value for a name. */
  | { kind: 'environment'; name: string; dotenv?: WorldLocation }
  | { kind: 'service'; name: string };

/** Durable, secret-free project attachment. Driver configuration may contain
 * locators and policy only; credentials are write-only vault handles. */
export interface ResourceAttachment {
  id: string;
  organizationId: string;
  projectId: string;
  name: string;
  driver: string;
  target: ResourceTarget;
  access: ResourceAccess;
  isolation: ResourceIsolation;
  source: Record<string, unknown>;
  credentialHandles: string[];
  /** Where new immutable revisions are written. Existing revisions remain pinned
   * to their own location when this default changes. */
  storageLocationId?: string;
  currentRevisionId?: string;
  publish: ResourcePublishPolicy;
  enabled: boolean;
  /** A folder of data whose worlds get its listing but not its bytes: the
   * agent fetches the top-level folders it needs (`tavya-data get`). Its
   * versions are saved one top-level folder at a time, so what a world never
   * fetched is never touched (wiki features/resource-storage). */
  onDemand?: boolean;
  createdAt: number;
  updatedAt: number;
}

/** Immutable revision envelope. `sealedRef` is meaningful only to the selected
 * snapshot/resource driver and never enters workflow history. */
export interface ResourceRevision {
  id: string;
  attachmentId: string;
  parentRevisionId?: string;
  engine: string;
  /** Immutable data-plane placement. Undefined is the legacy managed store. */
  storageLocationId?: string;
  sealedRef: string;
  rootDigest: string;
  bytes: number;
  files?: number;
  metadata?: Record<string, unknown>;
  createdByTaskId?: string;
  createdAt: number;
}
/** One file change of a new data version (wiki planned/files-drive D2): paths relative to the resource's root. */
export interface FileActivityChange { path: string; op: 'add' | 'change' | 'delete' | 'move'; fromPath?: string; kind?: 'file' | 'folder' | 'link'; contentId?: string; size?: number }
/** Who made a version, how, and what it changed: written with the revision, in its transaction.
 * `restores`: the Trash items (their deletions' activity ids, and where each landed) this version brings back (C1): out of Trash in the same transaction. */
export interface FileActivityInput { changes: FileActivityChange[]; actor?: string; via?: 'files' | 'task' | 'offline' | 'import' | 'sync'; restores?: Array<{ id: string; path: string }> }

/** Organization-owned object-storage placement. Credentials are deliberately
 * absent from the returned configuration and live only behind credentialHandle. */
export interface StorageLocation {
  id: string;
  organizationId: string;
  name: string;
  kind: 'managed' | 's3';
  config: { endpoint?: string; bucket?: string; region?: string; prefix?: string };
  credentialHandle?: string;
  isDefault: boolean;
  status: 'ready' | 'untested' | 'error';
  lastCheckedAt?: number;
  lastError?: string;
  /** Hard physical-byte ceiling. Undefined means customer-billed/unlimited. */
  quotaBytes?: number;
  createdAt: number;
  updatedAt: number;
}

export interface StorageLocationUsage {
  locationId: string;
  retainedBytes: number;
  quotaBytes?: number;
  availableBytes?: number;
}

/** A task-owned proposal to make newly-created non-Git state a project
 * resource. The attachment is kept disabled until Review adopts it; snapshot
 * bytes are already durable so provider loss cannot race the decision. */
export interface ResourceCandidate {
  id: string;
  organizationId: string;
  projectId: string;
  taskId: string;
  worldId: string;
  worldGeneration: number;
  attachmentId: string;
  sourceKind: 'path' | 'vault-item';
  sourcePath?: string;
  vaultItemId?: string;
  vaultField?: string;
  state: 'pending' | 'adopted' | 'discarding' | 'discarded';
  createdAt: number;
  resolvedAt?: number;
  resolvedBy?: string;
  /** Why the platform discarded it: its snapshot could not be taken. */
  error?: string;
}

export interface IgnoredResourceInventory {
  entries: Array<{ checkout?: string; path: string; bytes: number; likelySecret: boolean }>;
  truncated: boolean;
}

export type ResourceLeaseState = 'preparing' | 'active' | 'released' | 'failed';
export interface ResourceLease {
  id: string;
  attachmentId: string;
  revisionId?: string;
  taskId: string;
  worldId: string;
  worldGeneration: number;
  access: ResourceAccess;
  state: ResourceLeaseState;
  sealedDriverRef?: string;
  createdAt: number;
  expiresAt?: number;
  releasedAt?: number;
}

export interface ResourceChangeSummary {
  /** Current task bytes already match its published revision. */
  promoted?: boolean;
  attachmentId: string;
  baseRevisionId?: string;
  added: number;
  modified: number;
  deleted: number;
  bytes: number;
  changedPaths: string[];
}

// ─── Project environments and per-world services ───────────────────────────

/** A user-approved derivation recipe. Setup is baked into immutable provider
 * artifacts; boot commands run for each world. The proposal UI derives this
 * from lockfiles/devcontainers instead of requiring hand-authored config. */
export interface ProjectEnvironmentSpec {
  image?: string;
  /** System setup baked into provider snapshots. No repository is checked out. */
  setup?: string[];
  /** Dependency installs keyed by world repository name. Each runs inside that
   *  checkout in every new or restored world, so it always matches the code. */
  install?: Record<string, string[]>;
  boot?: string[];
  includeDocker?: boolean;
}

export interface EnvironmentBuildRecord {
  /** Authority and attempt that produced this provider-owned artifact. */
  organizationId?: string;
  transferGeneration?: string;
  buildId?: string;
  artifactName?: string;
  builderId?: string;
  buildHost?: string;
  recoveredFrom?: string;
  provider: string;
  digest: string;
  status: 'building' | 'ready' | 'failed';
  ref?: string;
  /** Provider template the artifact was built on (E2B). Absent on builds made
   * before it was recorded, which is why they are no longer used. */
  base?: string;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

/** Services are recipes/access declarations, not a second data store. A
 * per-world seed references a typed resource attachment already materialized
 * in the world; external services name a secret attachment. */
export interface ProjectService {
  name: string;
  kind: 'external' | 'per-world';
  connectionResourceId?: string;
  image?: string;
  command?: string[];
  env?: Record<string, string>;
  containerPort?: number;
  urlEnv?: string;
  urlTemplate?: string;
  seedResourceId?: string;
  seedContainerPath?: string;
}

/** Organization-owned defaults for task execution. Projects may select another
 * connected provider/pool or set a tighter budget, but sandbox shape, lifecycle,
 * and network posture have one obvious home. */
export interface OrganizationExecutionPolicy {
  worldProvider?: string;
  runnerPoolId?: string;
  resources?: ProjectConfig['resources'];
  network?: ProjectConfig['network'];
  /** Headless includes screenshot-capable browser MCPs. Desktop additionally
   * enables provider-native Xvfb/XFCE/noVNC computer use. */
  environment?: ProjectConfig['environment'];
  monthlyBudgetMicros?: number;
  hibernateAfterMs?: number;
  region?: ProjectConfig['region'];
  browseVia?: ProjectConfig['browseVia'];
  /** Every task's max price unless a project or the task sets its own (Task defaults). */
  maxPriceMicrosPerHour?: ProjectConfig['maxPriceMicrosPerHour'];
}

/** Trusted admission policy for hosted, organization-attributed work. Empty
 * allowlists mean "all providers/models". What runs on the compute credit
 * (the included model, model gateways) is bounded by that credit. */
export interface OrganizationUsagePolicy {
  allowedModelProviders: string[];
  allowedModels: string[];
  maxAgentStartsPerMinute: number;
  maxRemoteStartsPerMinute: number;
  /** Optional owner-selected cap. Hosted admission clamps it to the central
   * plan entitlement; omission means the marketed plan limit exactly. */
  maxActiveAgentTurns?: number;
  /** Computed, never persisted: min(owner cap, plan entitlement). */
  effectiveMaxActiveAgentTurns: number;
  /** Hosted: computed from the plan's active-agent concurrency and never
   * independently configurable. Private installs retain their saved pool guard. */
  maxActiveWorlds: number;
  /** How many small cloud sandboxes the subscription-login turns of tasks
   * without a computer run at once (wiki features/computerless-tasks); a
   * turn beyond waits. Hosted: the installation's number
   * (KARMAX_LOGIN_SANDBOXES_PER_ORG, default 2), never raised by an owner. */
  maxLoginSandboxes: number;
}

// ─── Git & GitHub configuration (wiki plans/PLAN-git-config) ────────────────

export type RemotePolicy = 'none' | 'push' | 'pr';
export type LandingAuthority = 'auto' | 'external' | 'karmax';

/** The effective remote policy, honoring the deprecated `openGithubPr` flag. */
export function remotePolicyOf(project: ProjectConfig | undefined): RemotePolicy {
  return project?.remote ?? (project?.openGithubPr ? 'pr' : 'none');
}

export function landingAuthorityOf(project: ProjectConfig | undefined): LandingAuthority {
  return project?.landingAuthority ?? 'auto';
}

/** A GitHub pull request karmax opened for one repo of a task's world. The
 *  slug/number pair is what every later lifecycle call (comment, close, state
 *  re-read) needs, so it travels on the task view rather than being re-derived. */
/**
 * One branch of a task, as the task view shows it (SPEC §11.1). A single-branch
 * task has exactly one; a multi-PR task has one per pull request it is opening.
 * `approved` is bound to `head`: it lapses whenever the branch moves, so partial
 * Review approval can never carry over onto work nobody looked at.
 */
export interface TaskCheckout {
  /** World-unique name: its directory, and the label on its pull request. */
  name: string;
  branch: string;
  base: string;
  target?: string;
  /** Head commit of the branch when the view was built. */
  head?: string;
  /** Approved at exactly `head` (Review). */
  approved?: boolean;
  /** Name of the sibling checkout this one is stacked on, if any. */
  stackedOn?: string;
  pr?: TaskPullRequest;
}

/** What a Do turn asks its workflow when the agent opens one branch's pull
 * request while it keeps working (`open_pr` with `branch`, SPEC §11.1). */
export interface ShipBranchRequest {
  name: string;
  title?: string;
  /** The commit the agent shipped: with the turn, what identifies this request,
   *  so a retried turn gets its ship back and a later one is a new request. */
  head: string;
  /** The turn's world handle: a branch added this turn is only in it. */
  handle: WorldHandleRef;
  /** `true`: the pull request also publishes the task's data as it is now —
   *  what it changed in writable resources, reviewed with the code and
   *  published when the pull request is approved, before its code lands.
   *  `false`: it publishes none. Omitted: it keeps what it carries. */
  data?: boolean;
  /** Its description, for whoever can read the repository (open_pr's
   *  `description`). Omitted: it keeps the one it has. */
  description?: string;
  /** The task's agent that shipped it (participant key; absent: the main
   *  agent). What its pull request later needs is said to that agent. */
  participant?: string;
}
/** One writable resource a pull request publishes: a snapshot of the task's
 *  copy taken when the agent opened it, published only on top of the version
 *  it was taken against (`baseRevisionId`). */
export interface PullRequestData {
  attachmentId: string;
  name: string;
  path: string;
  /** The snapshot (an unpublished capture of the task's copy). */
  revisionId: string;
  /** The published version the copy held when the snapshot was taken. */
  baseRevisionId?: string;
  summary: ResourceChangeSummary;
}
export type ShipBranchOutcome =
  | { ok: true; childTaskId: string; branch: string; checkout: string; target: string; updated?: boolean }
  | { ok: false; reason: string };

/**
 * One pull request of a task with several branches (SPEC §11.1): a snapshot of
 * one of its checkouts, reviewed and landed by its own sub-task from a worktree
 * in the task's world while the agent keeps working. The agent opens it again
 * to update it. The task is done only once every one of these has settled.
 */
export interface TaskShipment {
  /** The checkout it is a snapshot of. */
  checkout: string;
  /** The record its pull request lands through (part of the task, not a sub-task of it). */
  childTaskId: string;
  /** Its branch (the record's own: `tavya/<childTaskId>`). */
  branch: string;
  /** The checkout's own branch in this task's world, which a sibling may be stacked on. */
  fromBranch: string;
  /** The commit it is a snapshot of: the agent's latest `open_pr` of it. */
  head: string;
  /** The branch it lands on. */
  target: string;
  state: 'open' | 'landed' | 'cancelled' | 'failed';
  /** The Do turn's request that last opened it: a retried turn asking again gets its answer back. */
  requestId: string;
  /** The task's data it publishes, if the agent opened it with its data. */
  data?: PullRequestData[];
  /** The agent of the task that opened it, when not the main one: what the
   *  pull request needs later is said to it. */
  by?: string;
}

export interface TaskPullRequest {
  /** World repo name the PR belongs to (multi-repo tasks open one per repo). */
  repo: string;
  /** `owner/name` on GitHub. */
  slug: string;
  number: number;
  url: string;
  state: 'open' | 'closed';
  merged?: boolean;
  /** GitHub's immutable commit identity for the proposal a human reviewed. */
  headSha?: string;
  /** GraphQL node id, used only to enter a repository merge queue. */
  nodeId?: string;
  /** `owner/name` of the fork holding the head branch, when it is not `slug`:
   * a proposal to a repository someone else owns. Its maintainers land it. */
  headRepository?: string;
}

/** What proposing reviewed fork branches to their upstreams produced: pull
 * requests that exist, and those only a person can open (GitHub's prefilled
 * page at `url`) because no credential of theirs may write upstream. */
export interface UpstreamProposal {
  prs: TaskPullRequest[];
  pending: Array<{ repo: string; slug: string; url: string }>;
}

export type GithubLandingOwner = 'provider' | 'external' | 'karmax' | 'unowned' | 'merged';

/** One independently scheduled participant in a multi-PR landing saga.  The
 * domain is the canonical remote `(provider repository, target)` identity, not
 * a checkout path: several projects/clones of the same repository must contend
 * for the same fallback admission slot. */
export interface GithubLandingParticipant {
  key: string;
  repo: string;
  slug: string;
  number: number;
  headSha?: string;
  target: string;
  domain: string;
  owner: GithubLandingOwner;
  state: 'ready' | 'queued' | 'waiting' | 'merged';
}

export interface GitHubMergeAuthorization {
  /** Readiness identity for idle polling, including checks and target movement. */
  observationKey?: string;
  status: 'planned' | 'candidate-ready' | 'merged' | 'queued' | 'waiting' | 'retryable-error' | 'needs-human' | 'needs-authorizer' | 'stale-review' | 'needs-revision';
  prs: TaskPullRequest[];
  /** GitHub user whose token performed or queued the merge. */
  actorUserId?: string;
  sha?: string;
  detail?: string;
  /** Concise provider-owned wait reason for task summaries. Detailed evidence
   * remains in `detail`. */
  waitReason?: string;
  /** A wait on a failure the target shares: the task repairing it. */
  repairTask?: { id: string; num?: number; url: string };
  /** What a person reads about it: what failed, whether it is the proposal's
   * fault, and links. `detail` may carry the full diagnostics for the agent. */
  brief?: string;
  /** A hold on a CI failure (`needs-human`): a person may Retry CI (Confirm)
   * or send it to the agent, which then gets `repair` (the full diagnostics). */
  ci?: { repair: string };
  /** Project members whose live GitHub role currently permits a merge request. */
  eligibleUserIds?: string[];
  /** Why landing returned to Do, and whether the already-recorded intent
   * authorization survives an automated repair. */
  repair?: {
    kind: 'conflict' | 'base-moved' | 'ci' | 'changes-requested' | 'head-changed';
    preserveAuthorization: boolean;
    /** Stable identity for one substantive failure observation. Reobserving it
     * cannot consume another automated repair or wake Do again. */
    fingerprint?: string;
  };
  /** This wait depends on GitHub changing externally and must own no Karmax
   * admission lease while it is parked. */
  releaseAdmission?: boolean;
  /** Provider-owned durable queue state. Used by replay-pinned v1.16 landing;
   * v1.17 keeps the karmax target lease through exact-candidate validation and
   * automated repair instead. */
  providerQueue?: { state: 'queued' | 'validating'; entryIds?: string[] };
  /** Which scheduler owns the current wait. Provider/external ownership means
   * no Karmax target lease; fallback ownership keeps only the live mechanical
   * update/check/merge admission turn. */
  landingOwner?: 'provider' | 'external' | 'karmax';
  /** Per-PR ownership is authoritative for current multi-repository workflows;
   * `landingOwner` remains as the single-PR/replay compatibility summary. */
  participants?: GithubLandingParticipant[];
  /** With `rateBudget` only (the landing watcher): the tightest GitHub hourly
   * budget this look's calls saw, so the watcher can wait for the reset. The
   * watcher strips it before comparing or returning the observation. */
  rateLimit?: { limit: number; remaining: number; resetAt: number };
}

/** Human authorization is intent-scoped; integration validation is bound to a
 * disposable exact candidate and is invalidated whenever its head changes. */
export interface TaskLandingState {
  authorization: 'none' | 'authorized' | 'reapproval-required';
  validation: 'none' | 'pending' | 'passed' | 'failed';
  provider: 'none' | 'admitting' | 'queued' | 'validating' | 'ejected';
  authority?: 'provider' | 'external' | 'karmax';
  /** PR identity -> independently scheduled landing participant. */
  participants?: Record<string, GithubLandingParticipant>;
  /** PR identity -> head that received the most recent full Review. */
  authorizedHeads?: Record<string, string>;
  repairAttempts?: number;
  lastRepairFingerprint?: string;
  detail?: string;
}

/**
 * A named bundle of git identity + credentials — the git analogue of an agent
 * config-home account. The record itself carries NO secrets: the three key
 * fields are true/false flags for whether a vault secret exists under the
 * profile's handles (`git:<name>:ssh` / `git:<name>:signing` / `git:<name>:token`).
 * Human development profiles are user-owned and selected by the task creator's
 * default. Organization-scoped records exist separately for service automation.
 */
export interface GitProfile {
  name: string;
  /** git user.name commits are attributed to. */
  userName: string;
  /** git user.email. */
  userEmail: string;
  /** An SSH signing key is stored (worktree-scoped commit.gpgsign, gpg.format=ssh). */
  signingKey?: boolean;
  /** An SSH auth key is stored (injected as GIT_SSH_COMMAND for fetch/push). */
  sshKey?: boolean;
  /** A GitHub token is stored (injected as GH_TOKEN for gh + https pushes). */
  githubToken?: boolean;
  /** GitHub account that owns this inferred human identity. The numeric id is
   * stable across login renames and is also part of GitHub's attributed noreply
   * commit address. */
  github?: { id: string; login: string; name?: string };
  /** Explicit author overrides. Missing fields inherit the connected GitHub
   * account (human profiles) or krmax's neutral automation identity (org
   * profiles). */
  customIdentity?: { userName?: string; userEmail?: string };
  /** An organization may deliberately reuse a member's user-owned profile.
   * This is a live reference, not a secret copy: rotation and revocation remain
   * under that user's control. User-owned profile records never set `source`. */
  source?: { kind: 'user'; userId: string; profile: string };
}

export interface TaskList {
  id: string;
  projectId: string;
  name: string;
  createdAt: number;
  order: number;
}

/** The live asks a person has on one task: their inbox kinds, and when the newest arrived. */
/**
 * What a task waits on from people, as every list row and its header say it
 * (wiki features/task-status § One label): the kinds of its open requests
 * (src/domain/decision-kinds.ts) and `step` for an open Needs-you step, read
 * from the requests' own records when one opens or closes (src/platform/task-needs.ts).
 * Its question and its Review are the view's own (`waitingFor`, `stage`).
 */
export interface TaskNeeds {
  /** Open kinds, each once, in DECISION_KINDS order; `step` last. */
  kinds: string[];
  /** How many open requests ask someone (an ignored one asks nobody). */
  open: number;
  /** The loudest of them (`urgencyRank`: 0 low … 3 critical). */
  urgency: number;
  /** How many of them an Authorizer is deciding while people are not told (Authorizer first,
   * src/domain/authorizer-hold.ts), and when the first of those holds ends: past it, they ask as the rest. */
  held?: number;
  heldUntil?: number;
}

export interface AttentionAsk {
  kinds: string[];
  at: number;
  /** The loudest of them (`urgencyRank`: 0 low … 3 critical); absent ⇒ normal. */
  urgency?: number;
  /** Asks only the task's pull requests make (SPEC §11.1): the task itself is not waiting on them. */
  pullRequests?: Array<{ checkout: string; kind: string }>;
}

/** The persisted index record for a task. The live view comes from the workflow query. */
export interface TaskRecord {
  id: string;
  /** Stable identity of the user's intent. Every alternate execution shares it. */
  intentId?: string;
  /** One-based creation order within the intent. */
  attemptNumber?: number;
  /** Search results only: this row is an attempt other than its logical task's
   *  principal, standing in for the task because the principal did not match. */
  otherAttempt?: boolean;
  /**
   * Simple, human-facing sequential id, numbered PER PROJECT (SPEC §10.6): each
   * project's queued tasks run #1, #2, …, assigned when first queued. Drafts that
   * have never been queued have no number. The UI displays `#num` and
   * the URL scheme uses it (`/projects/<name>/tasks/<num>`); the opaque `id` above
   * stays the canonical key (it is the Temporal workflowId, event key, and session
   * key, so it must never change).
   */
  num?: number;
  projectId: string;
  listId: string;
  title: string;
  /** true: someone gave the title (a person, an agent or the API) and nothing
   *  renames it; false: it is the automatic one (derivedTaskTitle), which an
   *  unstarted task's prompt edits keep following (wiki features/task-titles).
   *  Absent where a read did not select it: treat as manual. */
  titleManual?: boolean;
  workflow: string; // workflow definition name
  /**
   * Workflow definition that started the current Temporal execution. Normally
   * identical to `workflow`; it stays fixed while a compatible workflow mode
   * (software-dev ↔ goal) changes in-flight, preserving the real replay pin.
   */
  executionWorkflow?: string;
  workflowVersion: string; // pinned at creation (SPEC §4.4)
  params: TaskParams;
  createdAt: number;
  /** When the task's `listState` last changed (stage; working, waiting on a
   *  person, stalled or finished) — what task lists are ordered by. Absent
   *  until its first view. */
  statusChangedAt?: number;
  order: number;
  parentTaskId?: string;
  /** Immutable creator provenance. */
  createdBy?: PrincipalRef;
  /** The credential the creator used, when it was not a console sign-in or a
   *  task's own token (those are already told by `createdBy`). */
  createdVia?: TaskCreatedVia;
  /** One accountable actor; assignment never grants project access. */
  assignee?: PrincipalRef;
  /** Optional executing agent while a human remains accountable. */
  delegate?: PrincipalRef;
  /** Explicit principals allowed/required to decide at Review. */
  confirmationPolicy?: ConfirmationPolicy;
  /** Materialized subscribers. Team expansion happens when an event is emitted. */
  subscribers?: PrincipalRef[];
  /** Resolved human review audience for search/UI; recalculated from policy. */
  reviewers?: string[];
  /**
   * Free-form human notes about the task (SPEC §10). Purely cosmetic — shown only
   * in the UI and never assembled into any agent prompt. The human jots whatever
   * they want here; it has no effect on workflow execution.
   */
  notes?: string;
  /**
   * Tag ids applied to this task (task organization — labels + topics). Persisted in
   * the `task_tags` join table and hydrated onto the record by the store; the tag
   * definitions (name/parent/colour) live in the `tags` table. Purely organizational
   * — never assembled into any agent prompt.
   */
  tags?: string[];
  /** Last view snapshot, refreshed opportunistically so terminal/parked tasks list cheaply. */
  lastView?: TaskView;
}

export interface TaskParams {
  prompt: string;
  /** Images attached to the initial prompt (references, never inline bytes). */
  images?: ImageRef[];
  /** Files made available in the task world (references, never inline bytes). */
  files?: FileRef[];
  /**
   * Wiki pages inlined into this task's agent context, as `[[proj:…]]`/`[[org:…]]`
   * references (a page, a whole `[[proj:tag:<label>]]`, or a folder
   * `[[proj:<section>/*]]`). The task-form "wiki context" field seeds this with
   * both scopes' `tag:default` references so default-labelled pages are inlined; a task
   * opts out by clearing them. Absent (API callers) ⇒ the default tokens apply.
   * Resolved fresh each turn by `buildWikiPromptContext` (SPEC §5.4), UNION any
   * wiki references written inline in the prompt/follow-ups.
   */
  wikiContext?: string[];
  /** Files and folders of Files this task is about (src/domain/project-file-ref.ts): attached from Files' Ask about this… /
   * Start a task with it…, the API, or a file landing (D2). The agent is told and reads them; on-demand data parts holding them are fetched. */
  projectFiles?: import('./project-file-ref.js').ProjectFileRef[];
  base?: string;
  target?: string;
  /** role -> profile id overrides. */
  profiles?: Record<string, string>;
  /** script-exec command. */
  command?: string;
  /** UI lifecycle: stored-not-queued (draft) / hidden from the default list (archived). */
  draft?: boolean;
  archived?: boolean;
  /**
   * Triggers (generic, workflow-agnostic): gate *when* this task's workflow
   * starts — on other tasks completing, on a schedule, or on any karmax event.
   * A task with triggers is stored-not-started and armed; the dispatcher starts
   * it when its dependency prerequisites and an activation trigger are satisfied
   * (see src/domain/triggers.ts). Kept here (not
   * in a workflow manifest) because a trigger is orthogonal to what the workflow
   * does — the same tier as `draft`.
   */
  triggers?: TaskTrigger[];
  /** When a started task's agent should hear something more: a message if it
   *  can take one, kept until it can, a fork once it is done (wiki
   *  features/follow-up-triggers). */
  followUpTriggers?: FollowUpTrigger[];
  /** Set by the dispatcher: `armed` = waiting on a trigger, `fired` = already started. */
  triggerState?: TriggerState;
  /**
   * Dispatcher bookkeeping for cron catch-up: the scheduled instant (epoch-ms) of
   * the most recent cron occurrence this task has observed, or the moment it was
   * first armed. `nextCronFire` is strictly-after-now, so without a durable mark
   * a window missed while karmax was down would be unrepresentable and silently
   * skipped — `0 9 * * *` would simply lose the day. On boot the dispatcher records
   * one pending activation if an occurrence elapsed between this mark and now (see
   * src/platform/trigger-scheduler.ts). Never sent to any agent.
   */
  triggerLastFiredAt?: number;
  /**
   * Dispatcher bookkeeping: a schedule/event activation occurred but is still
   * waiting for its dependency prerequisites. Durable so a restart cannot lose
   * that occurrence. Never sent to an agent.
   */
  triggerPending?: boolean;
  /**
   * Repeatable "series" (Model A — template + runs). A repeatable task never runs
   * its own workflow; it spawns independent **run** records (each a normal task
   * with its own history) on each trigger fire or "Run again". A cron trigger
   * forces this on. Off (default) = a one-off task that runs exactly once.
   */
  repeatable?: boolean;
  /** Set on a run: the id of the series (repeatable template) it was spawned from. */
  runOf?: string;
  /** The task store entry it was taken from (src/domain/task-store.ts). Kept
   *  when the form replaces the params: the store counts the project's series
   *  and runs by it. */
  template?: string;
  /**
   * Human-assigned importance (task search & views, and the quota scheduler: higher
   * priority gets model quota first, sub-tasks share their root's, none counts as
   * medium; wiki features/quota-scheduling). A small ordinal, 0=none … 4=urgent (see
   * PRIORITIES). Never sent to any agent. Stored on params (not a dedicated column) so the schema stays stable and
   * it re-resolves at queue time like every other param.
   */
  priority?: number;
  [k: string]: unknown;
}

// ─── Task organization: tags, search queries, saved views ─────────────────────
// A view IS a saved query (the Linear/Jira model): every list surface is the result
// of evaluating a `TaskQuery` (filter + full-text + sort + group). The searchable-field
// registry in `src/domain/search.ts` is the single source of truth that the query
// parser, the evaluator, and the UI filter menu all derive from ("declare, don't guess").

/** Ordinal priority levels, low→high. Index is the stored `params.priority` value. */
export const PRIORITIES = ['none', 'low', 'medium', 'high', 'urgent'] as const;
export type PriorityName = (typeof PRIORITIES)[number];

/**
 * A tag: a label ("bug", "feature-request") or a topic ("frontend", "auth"), scoped to
 * a project. Tags are hierarchical via `parentId` — selecting a parent in search matches
 * every descendant (Linear label-groups). `kind` separates the conceptual axes so the
 * UI can present them differently: `type` = what-kind-of-work, `topic` = what-area,
 * `flag` = an operational marker (e.g. no-merge).
 */
export interface Tag {
  id: string;
  projectId: string;
  /** Leaf name (unique among siblings within the project). */
  name: string;
  /** Parent tag id for hierarchy; absent ⇒ a root tag. */
  parentId?: string;
  /** Presentation colour (hex or a named swatch key); optional. */
  color?: string;
  /** Which conceptual axis this tag belongs to. */
  kind?: 'type' | 'topic' | 'flag';
  /** Optional guidance shown at the start of this tag's task-list section. */
  description?: string;
  createdAt: number;
}

/** How a filter clause compares the field value(s) to the requested value(s). */
export type FilterOp = 'is' | 'contains' | 'gt' | 'gte' | 'lt' | 'lte';

/**
 * One filter condition. Clauses are AND-ed together; `values` within a clause are OR-ed
 * (`status:active,waiting`). `negate` flips the whole clause (`-tag:bug`). For number/date
 * fields a comparison op (`gt`/`lt`/…) is used with a single value; for enum/tag/text
 * fields `is`/`contains` with one-or-more values.
 */
export interface FilterClause {
  field: string;
  op: FilterOp;
  values: string[];
  negate?: boolean;
}

/** A sort directive: a searchable-field key + direction. Applied left-to-right (stable). */
export interface SortClause {
  field: string;
  dir: 'asc' | 'desc';
}

/**
 * The complete description of a task list surface: free text + structured filters + sort +
 * group. Search and views are the same thing — a view is just a persisted `TaskQuery`.
 */
export interface TaskQuery {
  /** Free-text match (title / notes / #num). */
  text?: string;
  /** Structured filter clauses, AND-ed. */
  filters?: FilterClause[];
  /** Sort order (first clause primary). Absent ⇒ default (created desc). */
  sort?: SortClause[];
  /** Field key to group rows by (e.g. status, priority, tag, workflow). Absent ⇒ flat. */
  group?: string;
}

/** A named, saved query — the user's custom "view" of a project's tasks. */
export interface SavedView {
  id: string;
  /** The project whose task list shows it; '' for an organization's view. */
  projectId: string;
  /** Set on a view of the organization home (every project's list) instead of one project's. */
  organizationId?: string;
  name: string;
  query: TaskQuery;
  /** Optional icon/emoji shown in the views sidebar. */
  icon?: string;
  order: number;
  createdAt: number;
}

/**
 * A task template: a named, saved task form — everything a new task's form
 * holds (its workflow, prompt and every parameter, authorization, vault
 * grants, notes, tags, priority) — that a new task starts from. A project's
 * templates and its organization's are offered together, numbered by when
 * they were added; template 0 is the Task defaults themselves, never stored.
 * Task-specific references (attachments, dependencies, a forked session) are
 * not part of a template.
 */
export interface TaskTemplate {
  id: string;
  organizationId: string;
  /** The project it belongs to; '' for an organization's template (every project's). */
  projectId: string;
  name: string;
  workflow: string;
  /** The task form's params, as `createTask` takes them. */
  params: Record<string, unknown>;
  notes?: string;
  /** Absent projectIds on a `projects` scope mean the new task's own project. */
  authorization?: AuthorizationSelection;
  credentialGrants?: string[];
  credentialPolicies?: Record<string, unknown>;
  /** Tag names: a task started from it gets the project's tags of these names. */
  tags?: string[];
  priority?: number;
  createdBy?: string;
  createdAt: number;
  updatedAt: number;
}

// ─── The view-model (SPEC §10.2 — the mandatory typed projection) ─────────────

export type Stage =
  | 'setup'
  | 'do'
  | 'review'
  | 'pr'
  | 'merge'
  | 'done'
  | 'resolve'
  | 'escalated'
  | 'cancelled'
  | 'failed';

export type TaskStatus = 'active' | 'waiting' | 'blocked' | 'done' | 'failed' | 'cancelled';

/** A lifecycle destination exposed by the platform. Workflow stages remain the
 * pipeline positions above; `draft` and `human` are cross-cutting platform states. */
export interface StageTransition {
  target: Stage | 'draft' | 'human';
  label: string;
  description?: string;
  danger?: boolean;
}

/**
 * A reference to a user-attached image, stored content-addressed on disk under
 * `$KARMAX_HOME/attachments/<id>` (SPEC — image prompts; wiki plans/PLAN_IMAGE_PROMPTS).
 * Deliberately carries NO bytes: only this lightweight handle flows through
 * Temporal workflow input/signals/history. Bytes are resolved back to base64
 * (Claude/OpenAI APIs) or temp files (Codex CLI) at the activity boundary.
 */
export interface ImageRef {
  /** Content hash (sha256, hex) — also the storage filename stem. */
  id: string;
  mediaType: string; // 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  bytes: number;
}

/**
 * A durable reference to an ordinary user upload. The bytes live in Karmax's
 * content-addressed attachment store and are copied into each task world before
 * an agent turn. Keeping the original name here makes the world path useful to
 * humans while the hash keeps storage deduplicated and immutable.
 */
export interface FileRef {
  /** Content hash (sha256, hex) — also the storage filename stem. A file kept in Files (`data`): a hash of where it is. */
  id: string;
  /** Sanitized basename supplied by the uploader. */
  name: string;
  mediaType: string;
  bytes: number;
  /**
   * A file too big to travel with a message, kept in the project's Files instead
   * (src/domain/message-attachments.ts): where it is. Its bytes are never copied
   * into a world by themselves; the agent fetches it with `tavya-data get <path>`.
   */
  data?: import('./message-attachments.js').DataFileLocation;
  /**
   * A form's answer this file is (wiki features/form-media § Answers): the
   * asking message and form, `<message>-<n>`. It is put in the task's world at
   * `.karmax-injection/answers/<answer>/<name>` instead of with other attachments.
   */
  answer?: string;
}

export interface Message {
  id: string;
  role: 'user' | 'agent' | 'system';
  text: string;
  ts: number;
  /** User-attached images (references, never inline bytes). Absent ⇒ text-only. */
  images?: ImageRef[];
  /** User-attached files materialized into the task world before delivery. */
  files?: FileRef[];
  /**
   * The provider timeline item which already renders this agent reply. Agent
   * output is kept in `Message[]` so a resumed model receives its conversation,
   * while the same output is also kept as an `AgentActivity` for the live UI.
   * Linking the two lets presentation de-duplicate by identity instead of
   * comparing prose (which is brittle across line-ending/format normalization).
   * `parts`: every item a reply made of several joins (its closing text around
   * open_pr or pause, src/agent/turn-answer.ts), `id` being the last.
   */
  sourceActivity?: { turnId: string; id: string; attempt: number; parts?: string[] };
  /**
   * Who said it, in one shared multi-agent conversation (software-dev ≥1.27).
   * Agent messages carry the participant key (`do`, `responder`, `confirm`,
   * `agent-3`; absent ⇒ `do`). Human messages carry the sender's principal
   * (`user:<id>`, `avatar:<id>`, `task:<parentId>`; absent ⇒ the task's
   * creator — the opening prompt `m0`, or an unsigned pre-1.27 follow-up `u…` —
   * or the platform: its prompts and `n…` notices). Each agent receives the others' messages as input
   * labelled with their speaker (`participants.ts`), never as templates.
   */
  author?: string;
  /** Display name of a human `author`, stamped at the edge (names can change). */
  authorLabel?: string;
  /**
   * Who the message is addressed to, in mention order: participants as
   * `agent:<key>` and people as audience selectors (`user:<id>`, `@team:<slug>`,
   * `@creator`, `avatar:<id>`…). Absent ⇒ the main agent (the historical
   * meaning of every message). An empty list addresses nobody: the message is
   * context for whoever runs next.
   */
  to?: string[];
  /**
   * A notice of tavya's that woke an agent whose work waited in Review: it
   * hands finished work back, so the console starts a new round at it instead
   * of folding the agent's report away (web/app.js returnsWork).
   */
  returnsWork?: true;
  /**
   * An agent's question to people (a `needs_input` pause, escalate_to_human):
   * open on the task's list until a person replies, it is withdrawn or asked
   * again, or the task ends — also after a timed ask's minutes have passed
   * (src/domain/task-asks.ts). A form in any agent message is a question by itself.
   */
  asks?: true;
  /**
   * A time-limited ask in prose (`expires_in_minutes` on pause or
   * escalate_to_human; wiki features/time-limited-asks): what it asks for
   * lapses this many minutes after it is asked, or after the person last
   * asked for it again (its built-in Resend). A form says its own.
   */
  expiresInMinutes?: number;
  /**
   * The evidence a person needs to decide an ask (`attachments` on pause and
   * escalate_to_human; wiki features/task-status § Evidence on an ask): files
   * saved when asked, pages and commands, shown with the question wherever it
   * shows. Kept after it is answered, replaced or withdrawn.
   */
  attachments?: AskAttachment[];
}

/**
 * What an agent attaches to an ask or a Status item (wiki features/task-status
 * § Attachments): a Review action's shape — `open` a file of its world or a
 * web page, `run` a command in its world. A file is saved when attached
 * (`artifact`: its saved copy's id), so it keeps showing what it showed then.
 */
export type AskAttachment = Pick<ReviewAction, 'label' | 'command' | 'server' | 'openUrls' | 'target' | 'artifact'> & { kind: 'open' | 'run' };

/**
 * A provider-neutral item in an agent turn. Codex app-server and the Claude
 * Agent SDK both expose work as typed, ordered events; keeping that shape lets
 * clients render a faithful conversation instead of flattening commands, tool
 * calls, edits, and progress into assistant prose.
 *
 * These items are written to the durable Karmax event log by the activity layer
 * (with the event row's timestamp and task id), not into `Message[]`: provider
 * actions are presentation/audit data and must never be replayed to the model as
 * conversation input.
 */
export interface AgentActivity {
  /** Provider item/tool id. Repeated updates with the same id replace in-place. */
  id: string;
  /** `setup`: a whole setup run of tavya's (src/world/setup-log.ts), whose phases are its other steps. */
  kind: 'message' | 'reasoning' | 'command' | 'file' | 'tool' | 'search' | 'subagent' | 'status' | 'turn' | 'error' | 'setup';
  /** `stopped`: a turn someone stopped (or whose task was cancelled). */
  phase: 'started' | 'updated' | 'completed' | 'failed' | 'stopped';
  /** Compact human-facing label, e.g. "Read package.json" or "npm test". */
  title: string;
  /** Optional bounded detail (command output, tool arguments/result, progress). */
  detail?: string;
  /** A sub-agent the harness runs did it, not the task's agent: never part of its answer. */
  bySubagent?: true;
  /** One line: `detail` is shown as its tooltip, not as Details (session-notice.ts). */
  compact?: true;
  /** A message its agent was still showing when its turn ended without it
   * (a lost world, a deploy, a Stop, a retry): its last streamed text, kept
   * so what people read stays (src/domain/live-output.ts). Never an answer:
   * its forms cannot be answered. */
  interrupted?: true;
  /** A step the console offers beside it: turning on Long-running (session-notice.ts). */
  suggest?: 'long-running';
}

/**
 * A single click-to-verify affordance the reviewer can act on. Review info is a
 * list of these — NOT a prose changelog (that belongs in the conversation). Three
 * primitives:
 *  - `run`  — a shell command executed IN THE TASK'S WORLD (start a server, run an
 *             app or script). A long-lived one (`server: true`) streams logs and can
 *             be stopped; `openUrls` are opened once it's up.
 *  - `open` — open a produced artifact: a world-relative file (PDF, notebook, image,
 *             video) or an absolute URL. No command runs.
 *  - `payment` — approve or deny a durable spend request. The server resolves the
 *                request by id and enforces both task and organization ownership.
 */
export type ReviewActionKind = 'run' | 'open' | 'payment';

export interface ReviewAction {
  kind: ReviewActionKind;
  /** Short button label, e.g. "Start dev server", "Open coverage report". */
  label: string;
  /** `run` only: the exact shell command executed in the task's world. */
  command?: string;
  /** `run` only: the command is a long-lived server/watcher (stream logs + Stop). */
  server?: boolean;
  /** `run` only: URLs to open once the command is up (e.g. a dev server page). */
  openUrls?: string[];
  /** `open` only: world-relative file path OR an absolute URL to open. */
  target?: string;
  /** The durable spend request a payment action (or its funding link) belongs to. */
  requestId?: string;
  /** `payment` only: the reviewer operation. */
  operation?: 'approve' | 'deny' | 'always';
  /** Set when served: its spend request was already decided, so nobody is asked any more. */
  resolved?: 'approved' | 'denied';
  /** Set when served: the Authorizer called in to decide its spend request (src/platform/avatar-decisions.ts). */
  avatarDecision?: import('./avatar-decision.js').AvatarDecision;
  /** `payment`, set when served for its reader (KarmaxApi.spendDecision): whether they may decide it, else whom it
   * waits on, and the reader's linked account that decides it (wiki features/permission-engine § A decision's scope). */
  mayDecide?: boolean;
  waitingOn?: string;
  linkedDecider?: { userId: string; name: string };
  /** Set when served: the saved copy (its artifact id, which names its content)
   * an `open` file shows now, so a page can tell that it was attached again. */
  artifact?: string;
}

export interface ReviewInfo {
  /**
   * Terse orientation — WHAT to verify, not a narrative of what was done. One line.
   * Prose about the work belongs in the conversation/messages, not here. Agent-authored
   * captions are limited to 280 characters at the create_review_info tool boundary.
   */
  caption?: string;
  /** Click-to-verify affordances (SPEC §5.5): the primary review payload. */
  actions?: ReviewAction[];
  /** @deprecated Legacy free-form summary; kept for back-compat rendering only. */
  summary?: string;
  links?: { label: string; url: string }[];
  diff?: string;
  /** Files changed vs base (auto-derived from git so Review always shows them);
   * bounded, never tavya's own `.karmax-injection` (src/domain/changed-files.ts). */
  changedFiles?: string[];
  /** How many files changed, also those `changedFiles` leaves out: the one
   * count every view shows. Absent on views from before it existed. */
  changedFileCount?: number;
  /** Agent-authored rich HTML, rendered in a sandboxed iframe (§10.2 tier 4). */
  html?: string;
  /**
   * How the Do turn that reached Review actually ended — set by the workflow (NOT the
   * agent), so a reviewer can tell an asserted finish from a silent stall:
   *   - `signalled`: the agent called `signal_completion` → it claims the work is done.
   *   - `finished`:  the provider emitted its verified successful terminal event.
   *   - `stalled`:   legacy v1.0/v1.1 turn ended without signal_completion.
   *   - `raised`:    the agent raised a decision/question to its confirmer.
   * Under a human confirmer all three route to the same gate (see software-dev's Review
   * block), so without this marker the distinction the runtime computes is discarded.
   * See the `signal_completion` note in src/agent/runtime.ts.
   */
  completion?: 'finished' | 'signalled' | 'stalled' | 'raised';
  /** What the agent wrote for its pull request's description (open_pr's
   *  `description`), for whoever can read the repository. The newest stands
   *  until another replaces it (wiki features/pr-descriptions). */
  pullRequestDescription?: string;
}

export type ActionKind = 'signal' | 'update' | 'query';

export interface ActionArg {
  name: string;
  type: 'string' | 'text' | 'boolean' | 'number' | 'select';
  label?: string;
  required?: boolean;
  options?: string[];
  default?: unknown;
}

// ─── Parameter schema (SPEC §10.4) — drives task forms + settings + defaults ──

export type FieldType = 'text' | 'string' | 'number' | 'boolean' | 'select' | 'list' | 'repoPath' | 'branch' | 'repoBranches' | 'agent' | 'confirmer' | 'responder' | 'computer' | 'authorizer';
/** Per-repository base/target branches, keyed by the repository source as the
 * project lists it. A repository without an entry (or a blank name) uses the
 * task's common base/target. */
export type RepoBranches = Record<string, { base?: string; target?: string }>;
/** Which surfaces a field appears on. */
export type FieldScope = 'task' | 'project' | 'global';
/** Where a resolved value lands in TaskInput (the generic assembler reads this). */
export type FieldBind = 'prompt' | 'top' | 'project' | 'profile' | 'confirm' | 'responder' | 'computer';
/**
 * When a param may be edited after the task is queued (SPEC §4.5/§5.5). This is
 * the single declaration that drives in-flight edits: the workflow validator
 * enforces it, and the UI/gateway derive which fields to expose as editable.
 * - `queue`    — frozen once the workflow starts (draft-only). The default.
 * - `untilUsed`— editable in-flight until the workflow *consumes* it: the target
 *                branch until a PR opens / the merge enqueue; an auxiliary agent
 *                until that role's turn runs. Consumption points are workflow-specific.
 * - `always`   — editable until the point of no return (for values consulted
 *                repeatedly, such as agent tuning and ordinary-input routing).
 * An `untilUsed`/`always` field is only truly live if the workflow actually
 * re-reads it at consumption time; declaring it without re-reading it is a bug.
 */
export type FieldMutable = 'queue' | 'untilUsed' | 'always';

export interface FieldSpec {
  name: string;
  type: FieldType;
  label: string;
  help?: string;
  required?: boolean;
  options?: string[];
  /** Display text for select options whose stored value is not what people should read. */
  optionLabels?: Record<string, string>;
  default?: unknown;
  placeholder?: string;
  scopes: FieldScope[];
  bind: FieldBind;
  /** For agent, confirmer, and responder fields — the role this configures. */
  role?: string;
  /** For confirmer/responder fields — the request template forms used to pre-fill
   *  before an agent's prompt became its optional instructions. A stored prompt
   *  equal to it is not instructions: forms show it empty. */
  legacyPrompt?: string;
  /** In-flight editability window (SPEC §4.5/§5.5). Omitted ⇒ `queue`. */
  mutable?: FieldMutable;
}

/** An agent's authority: the same three things a task grants its main agent. */
export interface AgentAuthority {
  /** Job-shaped level and scope; attenuated against the principal who set it. */
  authorization?: AuthorizationSelection;
  /** `use-credential:item:…` / `:tag:…` / `:domain:…` vault grants. */
  credentialGrants?: string[];
  /** Per-item blind-use/plaintext policy overrides for those grants. */
  credentialPolicies?: Record<string, { use?: 'auto' | 'ask'; reveal?: 'auto' | 'ask' | 'never' }>;
  /** Cards this agent may use, within the task's. Its spending counts against
   * the task's one budget (wiki features/payments § Budgets). */
  paymentPolicy?: { cardIds?: string[] };
}

/** One agent taking part in a task's conversation (software-dev ≥1.27). */
export interface TaskParticipant {
  /** Stable key: `do`, `responder`, `confirm`, `confirm-2`, `agent-3`. */
  key: string;
  /** Display label: Agent, Responder, Reviewer, Reviewer 2, Agent 3. */
  label: string;
  /** The workflow role whose prompt and duties it runs under. */
  role: AgentRole;
  /** Effective harness selection (authority is projected separately). */
  spec?: Partial<AgentSpec>;
  /** running: working now. waiting: in its turn but waiting (for a
   * credential, host capacity, a retry, people, its pause, or another agent).
   * queued: called and waiting for the running agent's turn to end. Every
   * state but idle can be stopped. */
  state: 'idle' | 'queued' | 'running' | 'waiting';
  /** Messages this agent has authored. */
  messages: number;
  /** What it waits on between its turns: its own pause (a job, a time, an
   * answer, its sub-tasks), beside the task's. Absent for an agent the task
   * itself waits on in its turn (that is the task's `waitingFor`). */
  waitingFor?: TaskView['waitingFor'];
  /** Concurrent agents (wiki planned/concurrent-agents, `concurrent-agents`
   * flag): this agent's own live turn, when it has one beside others. The
   * main agent's is also `TaskView.agentTurn`. `waiting-memory`: admitted
   * only once the world has room (§ Decided 3). */
  turn?: { turnId: string; state: 'running' | 'waiting-slot' | 'waiting-memory'; provider?: Provider };
  /** Its last turn failed and it has not run since (software-dev ≥ line stop
   * holds, so-arena#6): the console shows it Stopped, with why. */
  stopped?: { error: string; at: number };
  /** Its work not yet in the task's checkout: `ready` lands when the main
   * line is not working (`after`: whose turn it waits for), `conflict` was
   * handed back to it. */
  landing?: { state: 'ready' | 'conflict'; files: number; after?: string };
}

/**
 * A called-in agent's own checkout (wiki planned/concurrent-agents § Files):
 * a Git worktree per repository of the world on its own branch
 * (`<task branch>-<agent key>`), ignored entries as copy-on-write overlays
 * over hard-link snapshots of the checkout's, data folders shared. The turn
 * runs with `workdir` as its directory and these paths as its World; every
 * other use of the world (checkpoint, changed files, Review) keeps the real
 * handle.
 */
export interface AgentCheckout {
  /** Participant key, e.g. `agent-1`. */
  agent: string;
  /** Its worktree of each repository of the world, by the checkout's name. */
  repos: Array<{ name: string; root: string; branch: string; checkoutRoot: string }>;
  /** Its default directory (the worktree of the world's workdir). */
  workdir: string;
  /** Its own `PORT`. */
  port?: number;
  /** What the agent is told about its files (overlay, copy, shared data). */
  notices?: string[];
}

/** How a called-in agent's turn left its checkout (`settleAgentCheckout`). */
export interface AgentSettle {
  /** nothing: no work to land; clean: merges into the checkout without
   * conflict; conflict: a merge of the checkout's branch is left in progress
   * in its worktree, conflict markers in `conflicts`. */
  state: 'nothing' | 'clean' | 'conflict';
  /** Files its unlanded work changes, relative to its repository, `<repo>/<path>` when several. */
  files: string[];
  conflicts?: string[];
}

/** A landing of a called-in agent's branch into the checkout (`landAgentCheckout`). */
export interface AgentLanded {
  /** landed: merged (fast-forward or merge commit); conflict: the checkout
   * moved since it settled and now conflicts (nothing changed in the
   * checkout); nothing: nothing to land. */
  state: 'landed' | 'conflict' | 'nothing';
  files: string[];
  conflicts?: string[];
  /** The checkout's uncommitted edits were committed first (§ Files step 4). */
  keptEdits?: boolean;
  /** Those commits, per repository (its name in the world): the main agent is
   * told where its edits went (`git diff` no longer shows them). */
  kept?: Array<{ repo: string; sha: string }>;
}

/** The share guard saw an agent open for writing a file another agent wrote
 * (wiki planned/concurrent-agents § Data; src/world/share-guard.ts). */
export interface ShareGuardOverwrite {
  kind: 'overwrite';
  at: number;
  /** Absolute path of the file in the world. */
  path: string;
  /** The agent whose version was overwritten (participant key), and when it opened it for writing. */
  writer: string;
  writerAt?: number;
  /** The agent that opened it for writing now. */
  opener: string;
  /** Its earlier version was copied to `shelf` (absolute); false: not in time, or the copy failed (`reason`). */
  kept: boolean;
  shelf?: string;
  reason?: string;
}

/** A wait of an agent other than the main one (software-dev ≥1.27,
 * `software-dev-participant-waits-v1`): its own pause, watched beside the
 * task's, carried across continue-as-new. */
export interface ParticipantWait {
  wait: AgentWait;
  /** When it ends at the latest (epoch ms); absent for an ask without one. */
  until?: number;
  /** Its question, when it asked: whom, and the ask items it opened. */
  ask?: { kind: 'human'; audience: HumanAudience; detail: string; urgency?: Urgency; items?: string[]; route?: 'responder' }
    | { kind: 'parent' | 'responder'; detail: string; items?: string[];
      /** A top-level task's question put to the agent that created it, or the nearest one above still working (#1391, ASK_CREATOR_CHAIN): that task. */
      reviewerTask?: string };
  /** `wait_for_subtasks`: the sub-tasks it waits for (any finishing resumes it). */
  subTasks?: string[];
}

/** A per-use agent override collected by the `agent` field (SPEC §10.5). */
export interface AgentSpec {
  /** MCP IDs, browser IDs, or composio:conn_… account references. Omission inherits; [] clears the selection. */
  mcpConnections?: string[];
  provider: Provider;
  /** @deprecated Replay-only. Routing comes from the model id + Credentials policy. */
  modelProvider?: string;
  /**
   * What this agent may do and spend, for agents other than the main one (the
   * main agent's authority is the task's own `authorization`, vault grants and
   * payment policy). Omitted ⇒ the task's authority. Attenuated against the
   * principal who set it, exactly like the task's own, and stored as
   * `params._agentAuthorization[<participant key>]`.
   */
  authority?: AgentAuthority;
  model?: string;
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /** Fork prior context from a task agent, a public share link, a host-local
   * provider conversation id, or an uploaded Codex/Claude conversation file. */
  resumeFrom?: {
    taskId?: string;
    role?: string;
    /** Fork `taskId` at this message of its conversation, not whole: after the
     * turn that said it, or before someone else's message (`forkCut`). */
    at?: string;
    /** A native provider id when the Karmax console is host-local. A public
     * share URL (src/agent/conversation-shares.ts) given here is read when the task
     * is saved and replaced by `upload` (src/agent/conversation-sources.ts). */
    sessionId?: string;
    upload?: import('../store/conversation-imports.js').ConversationImportRef;
  };
}

/**
 * Who drives the Review gate (SPEC §5.2/§5.3): an ordered list of confirm LAYERS,
 * played sequentially each time the task reaches Review. Every layer must approve
 * for the task to proceed to PR/merge; a revise verdict or a follow-up sends the
 * task back to Do, and the next Review replays the sequence from the first layer.
 * Zero layers ⇒ auto-confirm (e.g. "agent review, then a final human confirmation"
 * is `[{ kind: 'agent', … }, { kind: 'human', audience: ['@creator'] }]`;
 * auto-confirm is `[]`).
 *
 * A `human` layer waits for a person to click Confirm. An `agent` layer runs a
 * Confirm-agent turn that reviews the work and returns a structured verdict
 * (confirm / revise / reject) — the same three transitions a human drives; its
 * `AgentSpec` fields configure that agent exactly like any operational agent
 * fields (including `resumeFrom`).
 *
 * The pre-layers single-gate shape ({ mode, …agent }) is still accepted anywhere a
 * ConfirmConfig flows (old stored settings, old drafts, in-flight inputs) and is
 * normalized via confirmLayersOf (domain/confirm.ts): auto ⇒ [], human ⇒ one human
 * layer, agent ⇒ one agent layer.
 */
export type ConfirmMode = 'human' | 'auto' | 'agent';
/** Stable workflow-owned audience selectors. Human-readable names are resolved
 * at the UI edge; workflows persist ids/special selectors so renames are safe. */
export type HumanAudience = string[];
export interface ConfirmLayer extends Partial<AgentSpec> {
  kind: 'human' | 'agent';
  /** Human layers only. Supported selectors are @creator, @all, @owners,
   * @project, @team:<slug>, user:<id>, and legacy team:<id>. Multiple selectors mean any matching
   * person may satisfy this layer; use sequential layers for sequential gates. */
  audience?: HumanAudience;
  /** Agent layers: how many times in a row this Reviewer may send the work
   * back ("revise") with no person speaking before the Review goes to the
   * task's people instead. Absent ⇒ no limit. */
  maxRevisions?: number;
  /** Agent layers forking another task's agent (`resumeFrom.taskId`): while
   * that task is still working (in Do), its agent itself reviews, as a parent
   * reviews its sub-task (asked in its conversation, deciding with
   * respond_to_sub_task); a fork of it reviews once it has left Do. The default
   * Review of a task an agent creates (software-dev; other workflows fork). */
  live?: boolean;
  /** Agent layers: the review-request message template sent each time the task
   *  reaches Review — optional instructions/guidance ("ensure X, Y and Z"), with
   *  {{prompt}} / {{response}} placeholders for the task prompt and the Do agent's
   *  latest response (see domain/confirm-prompt.ts). Empty ⇒ the built-in default
   *  (CONFIRM_PROMPT_DEFAULT, pre-filled in the form). */
  prompt?: string;
}
export interface ConfirmConfig extends Partial<AgentSpec> {
  /** The ordered Review gates. [] ⇒ auto-confirm. Wins over the legacy `mode`. */
  layers?: ConfirmLayer[];
  /** Legacy single-gate mode (pre-layers shape); read only when `layers` is absent. */
  mode?: ConfirmMode;
  /** Legacy: the single agent gate's review-request template. */
  prompt?: string;
}

/** Who answers an ordinary "Needs input" pause. Unlike the Review route,
 * this is exactly one step: a selected human audience or a response-agent turn.
 * Agent responses are fed back to the working agent as the requested input. */
export interface ResponderConfig extends Partial<AgentSpec> {
  kind: 'human' | 'agent';
  /** Human responder only. Uses the same stable audience selectors as Review. */
  audience?: HumanAudience;
  /** Agent responder only. Optional request template; empty uses the built-in. */
  prompt?: string;
}

/** The Confirm agent's structured verdict at the Review gate. `confirm` proceeds,
 *  `revise` sends the task back to Do (with an optional comment), `reject` cancels. */
export type ConfirmAction = 'confirm' | 'revise' | 'reject';
export interface ConfirmDecision {
  otherAttempts?: 'keep' | 'cancel';
  action: ConfirmAction;
  text?: string;
}

/** A declared action the workflow exposes; auto-rendered as a button/form (§10.2 tier 1). */
export interface DeclaredAction {
  name: string;
  kind: ActionKind;
  label: string;
  /** What pressing it does, in a few words: its hover (and tap) tip, e.g. Finish's "Approve and merge the PR". */
  tip?: string;
  enabled: boolean;
  danger?: boolean;
  args?: ActionArg[];
  /** Conversations this action may address. Omitted means every agent role. */
  roles?: AgentRole[];
  /** A follow-up kept until the task can take it (wiki features/queued-messages):
   * the task is between stages that accept messages. */
  queues?: boolean;
}

/** The typed projection of a task's state + allowed actions the UI renders. */
/** A sub-task as its parent's Sub-tasks panel shows it. */
/** Why a turn waits for a model login (TaskView.waitingFor.reason of an `account` wait). */
export type AccountWaitReason = 'planning' | 'held' | 'quota' | 'slot' | 'login';

export interface ChildTaskSummary {
  id: string;
  num?: number;
  /** Set when it is another attempt than its task's principal: `num` alone opens that one. */
  attempt?: number;
  title: string;
  workflow: string;
  /** `approvalRequests` is the gateway's projection, as on a task-list row. */
  /** A draft sub-task that never ran reads `state.draft` (`queued` once queued, until its parent starts it). */
  lastView?: Pick<TaskView, 'stage' | 'status' | 'waitingFor' | 'pointOfNoReturnPassed' | 'approvalRequests' | 'needs'> & { state?: { draft?: boolean; queued?: boolean } };
  /** It is the parent's pull request of this checkout (SPEC §11.1), not a sub-task; `target` is where it lands,
   *  `pr` the provider's pull request it opened. */
  pullRequest?: { checkout: string; target?: string; pr?: Pick<TaskPullRequest, 'number' | 'url'> & Partial<Pick<TaskPullRequest, 'merged' | 'state'>> };
  /** A pull request of its own in Review: its Confirm as the reader may send it (`TaskView.humanSignals`). */
  humanSignals?: TaskView['humanSignals'];
}

/** A task in a fork lineage, as the Agent forks and Forked from panels show it;
 *  `forkOf` names the task(s) in that lineage it resumed from. */
export interface ForkTaskSummary extends ChildTaskSummary {
  forkOf: string[];
}

/** What a forked agent's conversation was before it became this task's: one
 *  task of its lineage, cut where the fork branched off it
 *  (`GET /api/tasks/:id/fork-history`, oldest first). `shared`: that task's
 *  conversation has several speakers, named by `participants`. `events` are
 *  the newest of its conversation events up to `until`. */
export interface InheritedConversation {
  taskId: string;
  projectId: string;
  num?: number;
  attempt?: number;
  title: string;
  role: string;
  until: number;
  shared?: boolean;
  participants?: TaskParticipant[];
  messages: Message[];
  events: (KarmaxEvent & { seq: number })[];
  /** The turns some of whose steps are not in `events` (src/platform/step-window.ts). */
  turns: StepTurn[];
  /** Ids of its `messages` bookmarked in that task (wiki features/bookmarks): shown in the fork, read-only. */
  bookmarks?: string[];
}

/** Arguments of a task workflow's `view` query. */
export interface ViewQueryOptions {
  /** false: answer without `messages` and `transcripts`, naming instead the
   * stored publication that holds them (`TaskView.conversationRef`). A long
   * conversation is larger than a query's answer may be (gRPC's 4 MB). */
  conversation?: boolean;
}

export interface TaskView {
  taskId: string;
  /** Only on a `view` query asked without its conversation: the stored
   * conversation publication (`view-conversation:<task>:<ref>`) that holds
   * exactly this run's conversation. Absent when the conversation has changed
   * since (live-view.ts `LiveView.conversationPatch` then says how). */
  conversationRef?: string;
  /**
   * Human-facing sequential id (SPEC §10.6), mirrored onto the view from the task
   * record by the gateway so the UI can show `#num` and build permalinks. Not
   * produced by the workflow (which only knows the opaque `taskId`).
   */
  num?: number;
  title: string;
  workflow: string;
  /** Compatible workflow modes this execution can adopt without replacing its
   * pinned Temporal workflow. The UI renders these as the in-flight mode picker. */
  workflowOptions?: string[];
  /** False once confirmation / the point of no return has begun. */
  workflowSwitchable?: boolean;
  stage: Stage;
  status: TaskStatus;
  /** Pending credential decisions projected by the gateway. The vault remains
   * the source of truth; workflows do not persist or replay this host state. */
  approvalRequests?: number;
  /** What it waits on from people, projected by the gateway from task_needs
   * (src/platform/task-needs.ts): every list row and its header say it alike. */
  needs?: TaskNeeds;
  /** Every pending decision, including those dismissed from the inbox: dismissal
   * silences the notification, but the agent still waits on the decision. */
  pendingDecisions?: number;
  /** A Confirm, Open PR or Retry the workflow accepted and has not yet acted
   * on: projected by the gateway until the workflow publishes its next view,
   * so the button it answered does not come back meanwhile (pramana#111). */
  acceptedAction?: { name: string; at: number };
  /** Its Confirm and Open PR while it waits on people, as the reader may send them
   * (the `confirmation` rule their route asks; projected per reader, never by
   * workflows): `allow`, whom it waits on, and `asMaintainer` when the reader
   * may only as a maintainer of its project (#1704). */
  humanSignals?: Partial<Record<'confirm' | 'openPr', { allow: boolean; waitingOn?: string; asMaintainer?: true }>>;
  /** Messages said while the task could not take them, oldest first: each is
   * delivered when it can (wiki features/queued-messages). Projected by the
   * platform; workflows never see them. */
  pendingMessages?: Array<{ message: Message; role: string; mine?: boolean }>;
  /**
   * Free-form human notes (cosmetic, UI-only — never sent to any agent). Mirrored
   * onto the view from the task record so the UI can show/edit them at any stage,
   * even for a task not currently in the loaded list. Not produced by the workflow.
   */
  notes?: string;
  /** Its to-do list as the reader sees it (wiki features/task-status), mirrored
   *  from the database; absent while it has never had an item and no Review waits on them. */
  todos?: TodoList;
  /** Its bookmarked messages (wiki features/bookmarks), in conversation order, without
   *  their text; read from the database, never produced by the workflow. */
  bookmarks?: BookmarkView[];
  /** The reader may add and remove bookmarks (task:conversation:message). */
  mayBookmark?: true;
  /** The reader may edit the task (task:edit): rename it in place, among others. */
  mayEdit?: true;
  messages: Message[];
  /**
   * Per-role conversation transcripts. `messages` above is
   * kept as the Do transcript for back-compat + the live bubble; this carries all
   * roles so the UI can show each — collapsed except the one owning the active
   * stage (SPEC §5.5). Roles with no turns yet are omitted.
   */
  transcripts?: { role: string; label: string; messages: Message[] }[];
  /** Queue-time effective agent selection per role. Added by the platform from
   * its durable execution snapshot, so the UI never has to guess from mutable
   * defaults or from the compact `agent:unified` form representation. */
  agents?: Record<string, AgentSpec>;
  /** Every agent in the shared conversation, main agent first (software-dev
   * ≥1.27). Absent for historical executions, which keep `transcripts`. */
  participants?: TaskParticipant[];
  reviewInfo?: ReviewInfo;
  actions: DeclaredAction[];
  /** Mandatory structured state — keeps search/audit/auto-render working (§10.2). */
  state: Record<string, unknown>;
  branch?: string;
  base?: string;
  targetBranch?: string;
  /** Provider-owned world reference. `worldPath` remains as a display/back-compat
   * hint only; gateway operations must resolve this handle through WorldRegistry.
   * The gateway strips this field from public responses. */
  world?: WorldHandleRef;
  /** Safe client projection: whether provider-backed world operations such as a
   * terminal are available. Added by the gateway, not workflow code. */
  worldAvailable?: boolean;
  /** Safe client projection of the selected backend. Provider-owned ids and
   * metadata are intentionally never included. */
  worldProvider?: WorldHandleRef['kind'];
  /** Safe projection indicating that provider-native noVNC check-in exists. */
  worldDesktop?: boolean;
  worldPath?: string;
  /** The primary repo's pull request (remote policy 'pr'); `prs` carries every
   *  repo's, which for a single-repo task is the same one. */
  pr?: TaskPullRequest;
  prs?: TaskPullRequest[];
  /** Every branch this task is opening a pull request for (SPEC §11.1). Present
   *  only for a multi-PR task; a single-branch task keeps `branch`/`prs` alone. */
  checkouts?: TaskCheckout[];
  /** Branches this task shipped as their own pull requests (software-dev ≥1.30). */
  shipments?: TaskShipment[];
  /** `unreachable` distinguishes "the coordinator could not be queried" from
   *  the identical-looking "position -1 of an empty queue". */
  mergeQueue?: { position: number; total: number; unreachable?: boolean };
  /** Separate proposal authorization and exact integration validation. */
  landing?: TaskLandingState;
  subTasks?: string[];
  /** Every child the store records, with its list fields: finished children are
   *  archived out of the live task list, and a replaced run forgets settled ones. */
  subTaskSummaries?: ChildTaskSummary[];
  /** Every task forked from this one's agents, nested forks included: a finished
   *  fork is archived out of the live task list. */
  forkSummaries?: ForkTaskSummary[];
  /** Every task this one was forked from, their sources included, oldest first:
   *  the Forked from panel, the mirror image of `forkSummaries`. */
  forkSourceSummaries?: ForkTaskSummary[];
  parentTaskId?: string;
  /** The parent's list identity, which outlives the parent in the live task list. */
  /** `pullRequest`: this is that task's pull request of this checkout (SPEC §11.1), not its sub-task. */
  parentTask?: { id: string; num?: number; title: string; pullRequest?: string };
  /** Who created the task and with what credential, resolved for the reader. */
  creator?: TaskCreator;
  error?: string;
  /**
   * The person's device steps this task is listed on (wiki features/person-devices
   * § The ask; served by getTaskView, not the workflow): it waits on each when a
   * Do turn ends without opening its pull request, its wait then reading the
   * step (`waitingFor` human/request, Needs-you `question:wait`). `id` is what
   * withdraw_ask takes to leave it; open_pr and Not now on the wait leave it too.
   */
  deviceSteps?: Array<{ id: string; title: string; person?: string }>;
  /**
   * What the task is currently parked on, if anything (SPEC §6.2). Surfaced so the
   * UI can show e.g. "Waiting for quota refresh" while a turn waits for a compatible
   * agent login to free up or refresh. Cleared once unparked.
   */
  waitingFor?: { kind: 'account' | 'agentSlot' | 'mergeSlot' | 'github' | 'human' | 'subtask' | 'collaboration' | 'subagent' | 'shell' | 'parent' | 'confirm' | 'responder' | 'job' | 'timer' | 'retry'; provider?: string; earliestResetAt?: number; detail?: string; summary?: string; audience?: HumanAudience;
    /** `job` / `timer` / a paused agent's `human` or `parent` ask: when the agent
     * is resumed at the latest; `retry`: when a stage that failed on
     * infrastructure runs again (epoch ms). */
    until?: number;
    /** An `account` wait the quota scheduler holds: `until` is when a login out of
     * quota now resets, sooner than quota elsewhere is released ("Waiting for a
     * Claude login · ~02:10", not "Held for higher-priority work"). */
    untilReset?: boolean;
    /** A wait for a machine (`retry`, summary "Waiting for a machine"): the
     * tasks admitted before it in its queue (src/world/machine-wait.ts). */
    ahead?: number;
    /** `agentSlot`, summary "Restoring its computer": when the restore of its
     * world from its checkpoint started (src/world/restoring.ts). */
    since?: number;
    /** `human` (and `parent`: a sub-task's ask of its parent agent, which an escalate passes on as loud): how
     * loudly the ask was raised; omitted means the inbox kind's default. */
    urgency?: Urgency;
    /** `human`: what a ringing notification says (the agent's `headline`, scrubbed when shown). */
    headline?: string;
    /** `human`: why people are asked. `input` (default) is an agent's question;
     * `error` a failure automatic recovery could not fix (the stage is kept —
     * there is no Escalated stage from software-dev 1.27); `authorization` and
     * `merge` an authority the task lacks; `ci` a CI failure landing could
     * not settle by itself (Retry CI is Confirm, or send it to the agent);
     * `request` a request listed under Needs you by itself (turning on a
     * person's browsing relay), which its wait does not list again.
     * `account`: why no model login is given yet (the account coordinator's
     * answer, read when the view is served): `planning`, `held` (for
     * higher-priority work), `quota` (none has quota left until a reset),
     * `slot` (every one with quota runs all it may), `login` (none usable). */
    reason?: 'input' | 'error' | 'authorization' | 'merge' | 'ci' | 'request' | AccountWaitReason;
    /** `github`: the task repairing the failure this wait is about. */
    repairTask?: { id: string; num?: number; url: string };
    /** `confirm`: the task whose agent reviews this one live (ConfirmLayer.live);
     * only it may answer, with respond_to_sub_task. `parent` on a top-level
     * task: the task whose agent created it and was asked (a landing hold, or a
     * question: software-dev-ask-creator-agent-v1); it answers with message_agent
     * or respond_to_sub_task, or escalates to people. */
    reviewerTask?: string;
    /** Durable jobs this wait watches (a `job` wait, or an ask that also waits
     * on jobs): their world must keep running, or parking it freezes them. */
    jobs?: string[];
    /** Whose wait this is, when it is not the main agent's: an agent called in
     * (`agent-1`), a Reviewer or the Responder pausing on its own
     * (software-dev-participant-waits-v1). */
    participant?: string;
    /** `human`: the question came by the task's Responder route (a pause
     * asking no one in particular, or a turn ending in a question), so an
     * agent Responder could have answered it — not an escalation to named
     * people (wiki features/automation-tips). */
    route?: 'responder' };
  /** In Review: the task whose agent reviews this one (ConfirmLayer.live), while
   * it may still decide with respond_to_sub_task — asked itself, or while a fork
   * of it reviews (the first decision wins). */
  reviewerTask?: string;
  /** Live model-turn admission/execution state, separate from account leasing. */
  agentTurn?: { turnId: string; role: AgentRole; provider?: Provider; state: 'waiting-slot' | 'running' };
  /** Its turn was let through the quota scheduler for the live flow it continues, which would otherwise have been
   * held for higher-priority work (src/scheduling/live-flow.ts; read when the view is served, KarmaxApi.withLiveWait). */
  letThrough?: 'code' | 'device' | 'answered';
  pointOfNoReturnPassed?: boolean;
  /** Authoritative lifecycle moves currently accepted by the platform. This is
   * enriched at the API edge because attempt commitment and terminal execution
   * state live outside an individual workflow's deterministic history. */
  stageTransitions?: StageTransition[];
  /**
   * Task-scope param field names the workflow will accept live edits for right
   * now (SPEC §5.5). Derived from each field's `mutable` window and the current
   * stage; the UI renders these editable and everything else read-only. Enriched
   * by the gateway from the manifest schema (the workflow needn't know its schema).
   */
  editableParams?: string[];
  /** Its agent works from Notes and fresh sessions (wiki features/long-running). */
  longRunning?: boolean;
  /** The machine this task's Computer now asks for, while its world still runs
   * on the one it was made on: it moves when the world parks (wiki
   * features/computers). Enriched by the API. */
  computerChange?: { from: { cpu?: number; memoryMb?: number; diskGb?: number }; to: { cpu?: number; memoryMb?: number; diskGb?: number };
    /** The task chose another provider; it moves there at its next idle park. */
    provider?: { from: string; to: string } };
  /** The task stopped because its computer's disk was full (wiki features/computers). */
  outOfDisk?: boolean;
  /** The task computer's last measured usage, and the largest disk its provider
   * account allows (`maxDiskGb`); added by the API from the world's readings. */
  usage?: { at: number; provider?: string; disk?: { usedMb: number; totalMb: number }; memory?: { usedMb: number; totalMb: number }; maxDiskGb?: number };
  /** The machine or disk the task holds at its cloud provider while it does
   * not work (parked, or left running), which Free computer releases
   * (POST /api/tasks/:id/release-computer); added by the API. */
  heldComputer?: { provider: string; state: 'ready' | 'parked' | 'degraded';
    /** Its machine is stopped because its last save failed (world/save-failure.ts): why and when. */
    saveFailed?: { error: string; at: number };
    /** When someone asked to free it: it is being freed, in the background (world/release-request.ts). */
    freeing?: number };
  /** Where the task's computer is (its current cloud world): the provider,
   * whether it is the installation's managed account, the machine's size, and
   * why provider "Any" chose it (wiki features/compute-routing); added by the API. */
  runsOn?: { provider: string; managed?: boolean; machine?: { cpu?: number; memoryMb?: number; diskGb?: number }; routed?: string;
    /** Why Auto chose its size, when nobody did: "8 GB, from the last 20 tasks" (wiki features/auto-computers). */
    auto?: string };
  updatedAt: number;
}

// ─── Agent profiles (SPEC §7.1) ──────────────────────────────────────────────

export interface AuthSource {
  kind: 'none' | 'configHome' | 'apiKeyHandle';
  /** A CODEX_HOME / CLAUDE_CONFIG_DIR directory. */
  configHome?: string;
  /** Credential-broker handle (never a raw key). */
  handle?: string;
  /** Account id for config-home leasing via the account coordinator. */
  account?: string;
}

export interface AgentProfile {
  mcpConnections?: string[];
  id: string;
  name: string;
  provider: Provider;
  /** @internal Resolved leased provider; persisted values are ignored. */
  modelProvider?: string;
  model?: string;
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  role: AgentRole;
  /** Prompt template path under the content store, or inline text. */
  promptTemplate?: string;
  /** @deprecated Task authorization owns capability selection. Declared agent
   *  roles preserve that grant; persisted profile capability copies are ignored. */
  capabilities?: string[];
  maxTurns?: number;
  /** @deprecated Credentials policy is authoritative; persisted values are ignored. */
  auth?: AuthSource;
  /** @deprecated Credentials policy is authoritative; persisted values are ignored. */
  allowedAccounts?: string[];
}

// ─── Workflow input ──────────────────────────────────────────────────────────

export interface TaskInput {
  taskId: string;
  /** Logical task identity shared by mutually-exclusive attempts. */
  intentId?: string;
  projectId: string;
  /** The workflow this task runs (so activities can read its manifest — roles, agentMcp). */
  workflow?: string;
  title: string;
  /** Epoch milliseconds of the task record; used for the initial chat timestamp. */
  createdAt?: number;
  prompt: string;
  /** Images attached to the initial prompt (references, never inline bytes). */
  images?: ImageRef[];
  /** Files attached to the initial prompt (references, never inline bytes). */
  files?: FileRef[];
  base?: string;
  target?: string;
  /** Per-repository branches (the `repoBranches` field). Provisioning reads the
   * copy persisted on the task record when it is queued. */
  repoBranches?: RepoBranches;
  /** Existing branch to merge (merge-only workflow). */
  branch?: string;
  /** software-dev ≥1.30: this task is one pull request of its parent, which
   *  allows several branches (SPEC §11.1). It reviews and lands a snapshot of
   *  the parent's checkout `checkout` through `world`, a view of the PARENT's
   *  world narrowed to that snapshot's worktree; it has no world or agent of its
   *  own. Changes it needs go to the parent's agent, which opens it again. */
  shippedFrom?: { taskId: string; checkout: string; world?: WorldHandleRef; data?: PullRequestData[];
    /** The pull request's description, as its agent wrote it (open_pr's `description`). */
    description?: string };
  command?: string;
  /** software-dev ≥1.29: when `command` (the task's own code) fails, `fail` ends the task;
   *  `agent` hands it to the Do agent with the output. */
  onCommandFailure?: 'fail' | 'agent';
  parentTaskId?: string;
  /** Resolved profile ids per role. */
  profiles?: Record<string, string>;
  /** Per-role agent overrides (provider/model/effort/resume) from the task form (§10.5). */
  agents?: Record<string, AgentSpec>;
  /** The Review-gate confirm layers (SPEC §5.2), played in order — each a human
   *  confirmation or a Confirm-agent turn; [] ⇒ auto-confirm. Absent ⇒ one human
   *  layer (or none when the legacy `autoConfirm` flag is set). */
  confirm?: ConfirmConfig;
  /** Single human or agent route for ordinary Waiting-for-input pauses. */
  responder?: ResponderConfig;
  /** Who decides the task's requests for more (wiki features/task-authorizer): selectors,
   *  read by the platform only (src/platform/task-authorizer.ts), never by the workflow. */
  authorizer?: string[];
  /** A snapshot of project config, captured at creation. */
  project: ProjectConfig;
  /** Capability grant from the spawning principal. */
  grant?: string[];
  /** Principal and job-shaped profile from which `grant` was attenuated. */
  grantPrincipal?: string;
  /** Opaque token-authority provenance for a verified delegated human subject. */
  delegationId?: string;
  authorizationProfile?: string;
  /**
   * Snapshot of the process-wide Resolve-agent flag. It is carried in workflow
   * input so Temporal replay never depends on mutable process state. `undefined`
   * means enabled for historical executions created before the flag existed.
   */
  resolveAgentEnabled?: boolean;
  /** Agents called into the task run their turns at the same time, each in
   * its own checkout (`concurrent-agents` flag, read when the run starts;
   * wiki planned/concurrent-agents). */
  concurrentAgents?: boolean;
  /**
   * Per-field in-flight editability windows (SPEC §4.5/§5.5), copied from the
   * workflow manifest at assembly time. Lets the deterministic workflow validate
   * live param edits without importing the manifest into the Temporal sandbox.
   * Sparse — only non-`queue` fields are carried; a missing name means `queue`.
   */
  paramWindows?: Record<string, FieldMutable>;
  /**
   * Recovery checkpoint for restarting a failed software-dev execution. A failed
   * Temporal run is terminal, so Retry starts a new run which opens this existing
   * world instead of recreating it (and thereby deleting dirty work). Kept on the
   * generic input for serialization; only software-dev consumes it.
   */
  recovery?: TaskRecoveryCheckpoint;
  /** Platform-internal one-shot reset used when a progressed task is moved back
   * to Draft. The next Setup recreates its branch from base. */
  discardProgress?: boolean;
  /** A permanent co-ordinator (`params.coordinator`, wiki features/coordinator):
   * it never finishes, lands its work branch by branch, and is woken again at
   * most `wakeHours` after it stops. `failures`: how many times in a row it had
   * failed when this run was started (a run that follows a failed one). */
  coordinator?: { wakeHours: number; failures?: number };
}

/** Plain serializable world handle + conversation state needed to resume a failed
 * software-dev task. Mirrors world/types without importing Node-facing world code. */
export interface TaskRecoveryCheckpoint {
  world?: WorldHandleRef;
  messages: Message[];
  transcripts?: { role: string; label: string; messages: Message[] }[];
  reviewInfo?: ReviewInfo;
  /** Pull requests already opened for the preserved proposal. */
  prs?: TaskPullRequest[];
  /** The pull requests the task opened branch by branch (v1.30), so the
   *  replacement still knows them as its own (pramana#102). */
  shipments?: TaskShipment[];
  session?: string;
  sessionHome?: string;
  seen?: number;
  target?: string;
  /** Public pipeline position at which a replacement execution should resume. */
  resumeStage?: Stage;
  /** Start parked for a human, retaining `resumeStage` as the return route. */
  pausedForHuman?: boolean;
  /** Exact routing and question for a cross-cutting human hold. This belongs to
   * the checkpoint because the replacement workflow republishes its own view. */
  /** `reason: 'request'`: it waits on a request listed as itself (a permission), so its question is not listed again. */
  humanWait?: { audience: string[]; detail: string; reason?: 'request' };
  /** The human already approved the Review represented by this checkpoint.
   * The replacement must still verify that the reopened PR heads match. */
  reviewConfirmed?: boolean;
  /** Multi-PR Review approvals (checkout name -> approved head sha). Carried so a
   *  replacement execution does not make a human re-approve branches nothing has
   *  touched; an approval whose branch moved lapses on its own either way. */
  checkoutApprovals?: Record<string, string>;
  /** Landing state carried across replacement executions and manual stage moves. */
  landing?: TaskLandingState;
  /** The preserved intent-authorized proposal changed in Do and needs an
   * automatic integration review before provider re-admission. */
  repairValidationPending?: boolean;
  /** Part of the proposal already landed: the replacement must never offer
   * cancellation or a discarding reset, and must reconcile the rest. */
  pointOfNoReturnPassed?: boolean;
  /** Set when the run continued as new to bound its history. */
  continued?: TaskContinuation;
  /** The conversation by reference: a stored publication the run loads page by
   * page before it publishes, with `messages` and `transcripts` left empty. A
   * replacement's conversation may exceed Temporal's 2 MB payload limit. */
  conversation?: string;
}

/** What a software-dev run that continued as new at the top of Do carries
 * besides the checkpoint: the in-flight state a replacement would rebuild or
 * drop, so the next run resumes exactly where this one stopped. Transcripts
 * are by reference: together they may exceed Temporal's 2 MB payload limit. */
export interface TaskContinuation {
  /** The acknowledged view publication that holds every visible transcript. */
  conversation: string;
  /** The Merge transcript when the view hides it (explicit PR cycles). */
  mergeMessages?: Message[];
  /** The run held the task's run pin, which the next run takes over. */
  runPinned: boolean;
  /** Keeps `TaskView.updatedAt` increasing across runs. */
  updatedAtBase: number;
  goalMode: boolean;
  confirmLayers: ConfirmLayer[];
  subTasks: {
    ids: string[];
    outstanding: string[];
    awaitingResponse: string[];
    raises: ChildRaise[];
    settled: { childTaskId: string; stage: string; detail?: string }[];
    /** v1.30: branches shipped as their own pull requests. */
    shipments?: TaskShipment[];
    /** Draft sub-tasks queued but not yet started. */
    queued?: QueuedSubTask[];
    /** v1.30: per pull request, the heads it was opened at that it took. */
    shippedHeads?: Record<string, string[]>;
  };
  /** v1.30, a pull request: the commit its agent opened it at again that its
   * worktree has not moved to yet (the move happens in the next run). */
  pullRequest?: { pendingHead?: string };
  /** The Do turn's wait for room or credit this run continued from: when it
   * began (its day is wall-clock time) and how many rounds it has waited. */
  capacityWait?: { since: number; rounds: number };
  collaborations: { pending: string[]; settled: string[] };
  consumed: string[];
  checkoutHeads: Record<string, string>;
  /** The clean heads of the proposal in Review, while Review is open or a message left it. */
  reviewedHeads?: Record<string, string>;
  accountPool: number;
  flags: {
    targetLocked: boolean;
    pointOfNoReturnPassed: boolean;
    branchPreparedForPr: boolean;
    forceHumanRepairReview: boolean;
    providerQueueAccepted: boolean;
    prRequested: boolean;
    confirmed: boolean;
    retryRequested: boolean;
    manualEscalationRequested: boolean;
    /** v1.29: the task's command already ran in this run of the task. */
    commandRan?: boolean;
    /** v1.29: it finished cleanly with nothing to review. */
    commandUnchanged?: boolean;
    /** v1.30: the agent finished, and its pull requests are open. */
    pullRequestsOpened?: boolean;
    resourcesApplied: boolean;
  };
  manualPrConfirmer?: string;
  escalationAction?: 'openPr' | 'confirm';
  /** Conversation length when a person or the parent asked for Open PR. */
  openPrAskedAt?: number;
  /** Messages an Open PR answered: they no longer wake the main agent. */
  heardThrough?: number;
  error?: string;
  counters: { responderRounds: number; subtaskNags: number; subagentNudges: number; shellNudges: number;
    landingWatchSequence: number; resourceReviewSequence: number };
  /** v1.27: every agent but the main one — its provider session and how much
   * of the conversation it has read — plus agents called and not yet run. */
  participants?: {
    sessions: Record<string, { session?: string; home?: string; seen: number }>;
    queue: string[];
    calledBy?: Record<string, string>;
    /** Reviewer "revise" rounds in a row since a person last spoke. */
    revisions?: Record<string, number>;
    /** Agents other than the main one waiting on their own pause
     * (software-dev-participant-waits-v1), resumed by the next run. */
    waits?: Record<string, ParticipantWait>;
    /** The agent whose question this sub-task's parent answers next. */
    parentAsker?: string;
    /** Concurrent agents (software-dev-concurrent-agents-v1): work of each
     * agent not yet in the task's checkout, messages between each pair of
     * agents since a person spoke, and agents that take turns as before
     * because their own checkout could not be made. */
    landings?: Record<string, { state: 'ready' | 'conflict'; files: number; conflicts?: string[]; rounds: number; branch?: string }>;
    pairs?: Record<string, number>;
    serialAgents?: string[];
    /** Called-in agents whose last turn failed (software-dev-line-stop-holds-v1). */
    stopped?: Record<string, { error: string; at: number; holdsReview?: boolean }>;
  };
}

// ─── Events (SPEC §5 — typed, namespaced, schema-declared) ───────────────────

export interface KarmaxEvent {
  type: string; // e.g. "software-dev.stage-changed"
  taskId: string;
  ts: number;
  payload: Record<string, unknown>;
}

// ─── Sub-task hierarchy (raise-to-parent) ────────────────────────────────────
// A child task doesn't block on a hidden human at Review/Escalation; it RAISES a
// typed event to its parent, whose Do agent decides. The parent's decision maps
// onto the SAME state transitions a human would drive (confirm/retry/cancel/
// follow-up), so "the parent as confirmer" is literal (SPEC §5.2/§5.3).

/** Why a child is asking its parent to act. */
export type RaiseType = 'needs_confirmation' | 'needs_info' | 'needs_permission' | 'blocked';

/** Signal a child sends UP to its parent when it reaches a decision point. */
export interface ChildRaise {
  childTaskId: string;
  childTitle: string;
  type: RaiseType;
  detail?: string;
  /** Answers beyond the usual ones that this raise accepts (`keep_own` for a
   *  publication refused over files the child and a newer version changed). */
  choices?: SubTaskAction[];
}

/** How a parent's Do agent answers a child raise (the `respond_to_sub_task` tool).
 *  `keep_own`: publish again, keeping the child's version of conflicting files. */
export const SUB_TASK_ACTIONS = ['open_pr', 'confirm', 'comment', 'retry', 'cancel', 'keep_own'] as const;
export type SubTaskAction = typeof SUB_TASK_ACTIONS[number];

/** Signal a parent sends DOWN to a child in response to a raise. */
export interface ParentResponse {
  action: SubTaskAction;
  text?: string;
}

/** A child the Do agent asked for in a turn (`create_sub_task`, SPEC §5.3). `params`
 *  are the child's own task-form values (PL-11), validated when the tool ran. */
/** A sub-task's own task-form values (create_sub_task's `params`): its agents
 * and its Computer. Everything else it shares with its parent. */
export type SubTaskParams = { [field: `agent:${string}`]: AgentSpec } & { computer?: import('./computer.js').ComputerSpec;
  /** What it gets of the project's data (src/domain/task-data.ts), keyed by resource id. */
  data?: import('./task-data.js').TaskData };

export interface SubTaskRequest {
  title: string;
  prompt: string;
  params?: SubTaskParams;
  /** Pictures and files attached to its prompt (create_sub_task's `files`, uploaded to the project by the tool):
   *  its first message carries them, as a person's form does. References only. */
  images?: ImageRef[];
  files?: FileRef[];
  /** What it gets of each data resource, in words (`describeTaskData`), for the
   *  creating agent's tool result; not stored. */
  dataChoices?: string[];
  /** Save it now without starting it: a draft sub-task, started later by
   *  `queue_task` (POST /api/tasks/:id/queue), when its parent prepares it. */
  draft?: boolean;
}

/** A draft sub-task someone queued, for its parent to prepare and start. */
export interface QueuedSubTask {
  taskId: string;
  title: string;
}

/** A parent-agent response emitted in a turn. `childTaskId` omitted ⇒ all children
 *  currently awaiting a response (the common "confirm my sub-tasks" case). */
export interface SubTaskResponse {
  childTaskId?: string;
  action: SubTaskAction;
  text?: string;
}

/** An agent's request to end its turn and be resumed later: when every listed
 * durable job has exited, when a message arrives, or after `minutes` —
 * whichever comes first. Without jobs it is a timed pause. An ask
 * (`needsInput`) without jobs may omit `minutes`: it waits until answered. */
export interface AgentWait {
  minutes?: number;
  jobs?: string[];
  /** The names the agent gave those jobs (`start_job`'s `name`), for people. */
  jobNames?: string[];
  /** The agent is waiting on an answer, not just on time: the task parks as
   * Needs input and asks `audience` (default: the task's ordinary input route —
   * a sub-task's parent, a configured Responder, or its creator),
   * and `minutes`, when given, becomes the deadline after which the agent
   * carries on without it. `message` defaults to the turn's final response. */
  needsInput?: { message?: string; audience?: HumanAudience; urgency?: Urgency; /** What a ringing notification says (scrubbed; src/domain/alert-text.ts). */ headline?: string;
    /** A time-limited ask (wiki features/time-limited-asks): it lapses this many minutes after it is asked. The
     * pause tool then names this task's person and asks at critical: it never goes through an agent. */
    expiresInMinutes?: number;
    /** The evidence the person decides on, already saved (Message.attachments). */
    attachments?: AskAttachment[] };
}

/** A child-agent's explicit request up to its parent (the `raise_to_parent` tool). */
export interface RaiseToParent {
  type: RaiseType;
  detail?: string;
}
