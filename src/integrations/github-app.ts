import * as __asyncCollections from '../util/async-collections.js';
import crypto from 'node:crypto';
import net from 'node:net';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { CredentialBroker } from '../autonomy/broker.js';
import { INSTALLATION_SCOPE, userScope } from '../autonomy/vault-keys.js';
import type { Store } from '../store/db.js';
import type { GitConnection, Repository, RepositoryUpstream } from '../domain/types.js';
import { githubPrWebhookObservationKey, pullRequestWebhookEvent, reconcilePullRequestView,
  type GithubPrWebhookEvent } from './github-pr.js';
import { GithubActionsApi } from './github-actions.js';
import { githubActionsRunIdFromUrl } from './github-actions.js';
import { observeDeploymentWorkflowRun } from './github-deployment-monitor.js';
import { boundEventPayload } from '../domain/project-events.js';
import { taskIdOfBranch, BRAND } from '../domain/brand.js';
import { RefreshLeases } from '../autonomy/refresh-lease.js';
import { githubFetch, labelGithubToken } from './github-http.js';

export const GITHUB_APP_PRIVATE_KEY_HANDLE = 'github-app:private-key';
export const GITHUB_APP_WEBHOOK_SECRET_HANDLE = 'github-app:webhook-secret';
export const GITHUB_APP_CLIENT_SECRET_HANDLE = 'github-app:client-secret';
const GITHUB_APP_ID_KEY = 'github-app:id';
const GITHUB_APP_SLUG_KEY = 'github-app:slug';
const GITHUB_APP_CLIENT_ID_KEY = 'github-app:client-id';
export const GITHUB_APP_PUBLIC_URL_KEY = 'github-app:public-url';
const legacyGithubUserTokenHandle = (userId: string) => `github-app:user:${userId}:authorization`;
const githubUserTokenHandle = (userId: string, accountId: string) =>
  `github-app:user:${userId}:account:${accountId}:authorization`;
const githubUserAccountsKey = (userId: string) => `github-app:user:${userId}:accounts`;
const githubUserActiveAccountKey = (userId: string) => `github-app:user:${userId}:active-account`;
const githubUserAuthorizationFailureKey = (userId: string, accountId?: string) =>
  `github-app:user:${userId}:${accountId ? `account:${accountId}:` : ''}authorization-failure`;

function permissionLevel(value: unknown): 'write' | 'read' | 'none' {
  return value === 'write' ? 'write' : value === 'read' ? 'read' : 'none';
}

function permissionSatisfies(actual: 'write' | 'read' | 'none', required: GitHubAppPermissionLevel): boolean {
  return actual === 'write' || (required === 'read' && actual === 'read');
}

export type GitHubAppPermissionLevel = 'write' | 'read';

/**
 * The GitHub App is krmax's repository-scoped transport principal. Agent and
 * task capabilities decide which operations may be invoked; the App grant must
 * be broad enough that a permitted operation does not fail later with an opaque
 * provider 403. Installation owners still choose the repositories in scope and
 * explicitly approve every expansion of this envelope on GitHub.
 */
/** The webhook events a new App subscribes to. An existing App's owner adds new
 *  ones in its settings (GitHub has no API for an App's event subscriptions). */
/**
 * The release workflows (.github/workflows/{deploy,promote,production-check,
 * cli-release-check}.yml; wiki ops/release-and-deploy): a failure of one on the
 * default branch opens a recovery task like a failed push run, whatever started
 * it. The two checks run on a schedule and watch something running (tavya.io,
 * the CLI users install), so their red run is the operator's alert.
 */
export const RELEASE_WORKFLOWS = new Set(['Deploy', 'Promote', 'Production check', 'CLI release check']);
const RELEASE_WORKFLOW_EVENTS = new Set(['workflow_run', 'schedule', 'workflow_dispatch']);
/** Of those, the ones that change a running instance: never rerun automatically. */
const DEPLOYING_WORKFLOWS = new Set(['Deploy', 'Promote']);

export const GITHUB_APP_EVENTS = ['push', 'pull_request', 'pull_request_review', 'check_run', 'merge_group', 'workflow_run',
  'issues', 'issue_comment', 'release', 'deployment_status'] as const;

export const GITHUB_APP_PERMISSIONS = {
  actions: 'write',
  administration: 'write',
  attestations: 'write',
  checks: 'write',
  contents: 'write',
  deployments: 'write',
  discussions: 'write',
  emails: 'read',
  environments: 'write',
  issues: 'write',
  members: 'read',
  merge_queues: 'write',
  metadata: 'read',
  packages: 'write',
  pages: 'write',
  pull_requests: 'write',
  repository_hooks: 'write',
  secret_scanning_alerts: 'read',
  secrets: 'write',
  security_events: 'read',
  statuses: 'write',
  actions_variables: 'write',
  vulnerability_alerts: 'read',
  workflows: 'write',
} as const satisfies Record<string, GitHubAppPermissionLevel>;

const GITHUB_APP_PERMISSION_LABELS: Record<keyof typeof GITHUB_APP_PERMISSIONS, string> = {
  actions: 'Actions',
  administration: 'Repository administration',
  attestations: 'Attestations',
  checks: 'Checks',
  contents: 'Contents',
  deployments: 'Deployments',
  discussions: 'Discussions',
  emails: 'Email addresses',
  environments: 'Environments',
  issues: 'Issues',
  members: 'Members',
  merge_queues: 'Merge queues',
  metadata: 'Metadata',
  packages: 'Packages',
  pages: 'Pages',
  pull_requests: 'Pull requests',
  repository_hooks: 'Repository hooks',
  secret_scanning_alerts: 'Secret scanning alerts',
  secrets: 'Actions secrets',
  security_events: 'Security events',
  statuses: 'Commit statuses',
  actions_variables: 'Actions variables',
  vulnerability_alerts: 'Dependabot vulnerability alerts',
  workflows: 'Workflows',
};

const GITHUB_APP_ACCOUNT_PERMISSIONS = new Set<keyof typeof GITHUB_APP_PERMISSIONS>(['emails']);
const GITHUB_APP_ORGANIZATION_PERMISSIONS = new Set<keyof typeof GITHUB_APP_PERMISSIONS>(['members']);

export function isGithubWorkflowPermissionRejection(value: unknown): boolean {
  return /refusing to allow a GitHub App to create or update workflow [`'"]?\.github\/workflows\//i
    .test(String(value ?? ''));
}

function publicWebhookOrigin(url: URL): boolean {
  if (url.protocol !== 'https:') return false;
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) return false;
  if (net.isIP(hostname) === 4) {
    const [a = 0, b = 0] = hostname.split('.').map(Number);
    return !(a === 10 || a === 127 || a === 0 || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168));
  }
  if (net.isIP(hostname) === 6)
    return !(hostname === '::1' || hostname === '::' || hostname.startsWith('fc') || hostname.startsWith('fd')
      || hostname.startsWith('fe8') || hostname.startsWith('fe9') || hostname.startsWith('fea') || hostname.startsWith('feb'));
  return hostname.includes('.');
}

export const repositoryKeyHandle = (repositoryId: string, mode: 'clone' | 'write') =>
  `github:repository:${repositoryId}:${mode}`;

interface GitHubRepositoryPayload {
  id: number | string;
  name: string;
  private: boolean;
  archived?: boolean;
  ssh_url: string;
  default_branch: string;
  owner: { login: string };
  fork?: boolean;
}

interface GitHubInstallationPayload {
  id: number | string;
  account: { login: string; type?: 'User' | 'Organization' };
  suspended_at?: string | null;
  permissions?: Record<string, string>;
  html_url?: string;
}

interface GitHubAppPayload {
  slug?: string;
  owner?: { login?: string; type?: 'User' | 'Organization' };
  permissions?: Record<string, string>;
}

export interface GitHubWorkflowPermissionStatus {
  app: 'write' | 'read' | 'none';
  installation?: 'write' | 'read' | 'none';
  ready: boolean;
  appSettingsUrl: string;
  installationSettingsUrl?: string;
}

export interface GitHubAppPermissionStatus {
  ready: boolean;
  appSettingsUrl: string;
  installationSettingsUrl?: string;
  permissions: Array<{
    key: keyof typeof GITHUB_APP_PERMISSIONS;
    label: string;
    required: GitHubAppPermissionLevel;
    app: 'write' | 'read' | 'none';
    installation?: 'write' | 'read' | 'none';
    ready: boolean;
  }>;
  missingApp: string[];
  missingInstallation: string[];
}

export interface GitHubUserIdentity {
  id: string;
  login: string;
  name?: string;
}

export interface GitHubUserAccount extends GitHubUserIdentity {
  active: boolean;
}

/** A repository role GitHub's collaborator API accepts, weakest first. */
export const GITHUB_REPOSITORY_ROLES = ['pull', 'triage', 'push', 'maintain', 'admin'] as const;
export type GitHubRepositoryRole = typeof GITHUB_REPOSITORY_ROLES[number];

export interface GitHubRepositoryCollaborator { login: string; role: GitHubRepositoryRole }
/** `expired`: GitHub lets an invitation lapse after seven days; only the repository's admins can renew it. */
export interface GitHubRepositoryInvitation { id: number; login: string; role: GitHubRepositoryRole; expired?: boolean }

/** Invitations name roles as GitHub's UI does; the collaborator API as REST does. */
const INVITATION_ROLES: Record<string, GitHubRepositoryRole> = {
  read: 'pull', triage: 'triage', write: 'push', maintain: 'maintain', admin: 'admin',
};

function repositoryPath(repository: Repository): string {
  return `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}`;
}

function githubLogin(login: string): string {
  if (!/^[A-Za-z0-9-]+$/.test(login)) throw new Error('invalid GitHub login');
  return login;
}

export type GitHubUserAuthorizationFailureCode =
  | 'refresh_token_missing'
  | 'refresh_token_expired'
  | 'refresh_rejected'
  | 'refresh_request_failed';

/** Secret-free, durable context for the most recent user-token refresh failure. */
export interface GitHubUserAuthorizationFailure {
  code: GitHubUserAuthorizationFailureCode;
  summary: string;
  occurredAt: number;
  disconnected: boolean;
  accountId?: string;
  providerError?: string;
}

/** A live observation from GitHub, never a krmax capability grant. `canMerge`
 * is deliberately conservative: GitHub's push/maintain/admin repository roles
 * may request a merge, while branch protection and rulesets still decide the
 * exact pull request at merge time. */
export interface GitHubRepositoryPermission {
  slug: string;
  permission: string;
  roleName?: string;
  canMerge: boolean;
  /** Repository-supported method closest to krmax's merge-commit semantics. */
  mergeMethod: 'merge' | 'squash' | 'rebase';
}

export interface GithubProjectWebhookEvent {
  projectId: string;
  type: 'github.workflow.failed';
  payload: {
    repository: string;
    repositoryId: string;
    workflow: string;
    runId: number;
    attempt: number;
    conclusion: string;
    headSha: string;
    branch: string;
    url: string;
    /** `landing`: pull requests wait on a failure they share (shared-ci-failures.ts). */
    source: 'workflow_run' | 'check_run' | 'deployment_monitor' | 'landing';
    originatingTaskId?: string;
    incidentKey?: string;
    evidence?: Record<string, unknown>;
  };
}

/** A default-branch repository change that may refresh an opted-in Git-backed
 * password store. The gateway performs the expensive Git/GPG work after the
 * webhook has been acknowledged. */
export interface GithubVaultPushEvent {
  organizationId: string;
  repositoryId: string;
  revision: string;
}

/** One GitHub delivery as a project event (wiki features/events-and-automations):
 * `github.<event>.<action>`, keyed by the delivery id. */
export interface GithubInboxEvent {
  organizationId: string;
  projectId: string;
  type: string;
  key: string;
  subject?: string;
  payload: Record<string, unknown>;
  /** `self` when the sender is this installation's own App. */
  origin: 'external' | 'self';
}

export interface GithubWebhookResult {
  accepted: boolean;
  reconciled?: number;
  events?: GithubPrWebhookEvent[];
  projectEvents?: GithubProjectWebhookEvent[];
  inbox?: GithubInboxEvent[];
  vaultPushes?: GithubVaultPushEvent[];
  /** Any branch pushed to a repository tavya knows: its projects' Files changed. */
  pushes?: { organizationId: string; repositoryId: string; ref: string }[];
}

export type GitHubRepositoryFileStatus =
  | { status: 'present'; bytes: number }
  | { status: 'missing' }
  | { status: 'unreadable'; error: string };

export interface GitHubAppOptions {
  appId?: string;
  appSlug?: string;
  clientId?: string;
  /** A managed deployment shares one App across tenants, so GitHub must allow
   * accounts other than the App owner to install it. Personal/self-hosted Apps
   * remain private to their owner. */
  publicApp?: boolean;
  apiBase?: string;
  fetch?: typeof fetch;
  /** Injectable delay for rate-limit/5xx backoff (tests pass a no-op). */
  sleep?: (ms: number) => Promise<void>;
}

/** At most 10,000 repositories per installation — a ceiling on a remote-driven
 *  pagination loop, not a real limit anyone will reach. */
const MAX_REPOSITORY_PAGES = 100;
/** Extra attempts after the first for a retryable GitHub response. */
const MAX_REQUEST_RETRIES = 3;
/** Never sleep longer than this on GitHub's say-so, whatever it asks for. */
const MAX_RETRY_WAIT_MS = 60_000;
/**
 * Methods whose 5xx may be retried.
 *
 * A 5xx says "something went wrong", NOT "nothing happened" — GitHub may have
 * applied the write and then failed to answer (or the connection dropped after
 * it did). So the set is exactly the methods where applying the same request
 * twice leaves the same state:
 *  - GET/HEAD: read-only.
 *  - PUT `/user/installations/:id/repositories/:repo` — the only PUT karmax
 *    sends; it SETS membership of a fixed repository in a fixed installation
 *    (204, no body, no id minted), so a repeat is a no-op. Genuinely idempotent,
 *    not merely idempotent-by-RFC.
 *  - DELETE `/repos/:o/:r/keys/:id` — legacy deploy-key cleanup names an
 *    already-existing resource, so a repeat either deletes it or 404s.
 * POST is deliberately absent: token minting and repository creation are not
 * safe to replay after a processed-then-5xx response. PATCH is absent for the
 * same reason.
 */
const RETRYABLE_5XX_METHODS = new Set(['GET', 'HEAD', 'PUT', 'DELETE']);
/**
 * Retry budget for work driven by an inbound webhook. GitHub abandons a delivery
 * after ~10 s, so a `retry-after: 60` honoured three times would hold the HTTP
 * response open for minutes that nobody is listening to — and `reconcile` makes
 * many requests. Past the budget the error surfaces, the gateway answers 5xx, the
 * delivery claim is released, and the durable inbox retries it outside the
 * HTTP request. GitHub does not automatically redeliver failed webhooks.
 */
const WEBHOOK_RETRY_BUDGET_MS = 8_000;
/** Epoch ms after which the ambient caller refuses to keep sleeping, if any. */
const retryDeadline = new AsyncLocalStorage<number>();

/**
 * How long to wait before retrying a failed GitHub response, or `undefined` if
 * the failure is not retryable.
 *
 * Order matters: `retry-after` (secondary rate limit / abuse detection) is
 * GitHub's explicit instruction and wins; then a primary rate limit, recognised
 * by `x-ratelimit-remaining: 0` plus an `x-ratelimit-reset` epoch-SECONDS
 * timestamp; then plain 5xx, which gets exponential-ish backoff.
 *
 * Rate limits are retryable for EVERY method: GitHub rejects a limited request
 * before executing it, so no side effect happened. 5xx is retryable only for
 * `RETRYABLE_5XX_METHODS` — see there.
 */
function retryDelayMs(response: Response, attempt = 0, method = 'GET'): number | undefined {
  const clamp = (ms: number) => Math.min(MAX_RETRY_WAIT_MS, Math.max(0, ms));
  const rateLimited = response.status === 403 || response.status === 429;
  const replayable = rateLimited || RETRYABLE_5XX_METHODS.has(method);
  const retryAfter = Number(response.headers.get('retry-after'));
  if (replayable && Number.isFinite(retryAfter) && response.headers.get('retry-after')) return clamp(retryAfter * 1000);
  if (rateLimited) {
    const remaining = response.headers.get('x-ratelimit-remaining');
    const reset = Number(response.headers.get('x-ratelimit-reset'));
    if (remaining === '0' && Number.isFinite(reset) && reset > 0) return clamp(reset * 1000 - Date.now());
    // A 403 that is NOT a rate limit is a permissions error — never retry it.
    if (response.status === 429) return clamp(1000);
    return undefined;
  }
  if (response.status >= 500 && RETRYABLE_5XX_METHODS.has(method)) return clamp(1000 * 2 ** attempt);
  return undefined;
}

/** Organization-owned GitHub App integration. Durable App secrets live only in
 * the credential broker. Git transport uses short-lived installation tokens. */
export class GitHubAppService {
  private fetcher!: typeof fetch;
  private apiBase!: string;
  private permissionSnapshots = new Map<string, { expiresAt: number; value: Promise<unknown> }>();
  private tokenCache = new Map<string, { token: string; expiresAt: number }>();
  /** In-flight token mints, keyed by connection — collapses concurrent callers. */
  private tokenMints = new Map<string, Promise<string>>();
  /** GitHub refresh tokens are single-use. Sharing one refresh per account is a
   * correctness requirement: two callers must not consume the same chain. */
  private userTokenRefreshes = new Map<string, Promise<string>>();
  /** Bounds refreshes while an installation owner is still approving a newly
   * requested permission; without this, every landing poll would mint a token. */
  private tokenInvalidatedAt = new Map<string, number>();

  private accountListeners = new Set<(userId: string) => unknown>();

  /** User tokens refresh one at a time across processes (GitHub's refresh tokens are single-use). */
  private leases: RefreshLeases;
  constructor(private store: Store, private broker: CredentialBroker, private options: GitHubAppOptions = {}) {
    this.leases = new RefreshLeases(store.db);
  }

  static async create(store: Store, broker: CredentialBroker, options: GitHubAppOptions = {}) {
    const instance = new GitHubAppService(store, broker, options);
    await instance.initialize(store, broker, options);
    return instance;
  }

  private async initialize(store: Store, broker: CredentialBroker, options: GitHubAppOptions = {}) {

    this.options = {
      ...options,
      appId: options.appId?.trim() || (await store.kvGet(GITHUB_APP_ID_KEY)),
      appSlug: options.appSlug?.trim() || (await store.kvGet(GITHUB_APP_SLUG_KEY)),
      clientId: options.clientId?.trim() || (await store.kvGet(GITHUB_APP_CLIENT_ID_KEY)),
    };
    this.fetcher = githubFetch(options.fetch);
    this.apiBase = (options.apiBase ?? 'https://api.github.com').replace(/\/$/, '');
  }

  async configured(): Promise<boolean> {
    return Boolean(this.options.appId?.trim() && await this.broker.hasHandle(GITHUB_APP_PRIVATE_KEY_HANDLE));
  }

  /** OAuth client owned by this deployment's App. Kept behind the service so
   * callers do not need to know the vault handle or durable metadata keys. */
  async oauthCredentials(): Promise<{ clientId: string; clientSecret: string } | undefined> {
    const clientId = this.options.clientId?.trim();
    if (!clientId || !await this.broker.hasHandle(GITHUB_APP_CLIENT_SECRET_HANDLE)) return undefined;
    return { clientId, clientSecret: await this.broker.resolve(GITHUB_APP_CLIENT_SECRET_HANDLE,
      { caps: [`use-credential:${GITHUB_APP_CLIENT_SECRET_HANDLE}`] }) };
  }

  async status(userId?: string): Promise<{ configured: boolean; appId?: string; appSlug?: string; oauthConfigured: boolean;
    webhookConfigured: boolean; syncMode: 'webhook' | 'on-demand'; userAuthorized: boolean;
    lastAuthorizationFailure?: GitHubUserAuthorizationFailure }> {
    let syncMode: 'webhook' | 'on-demand' = 'on-demand';
    try {
      const publicUrl = (await this.store.kvGet(GITHUB_APP_PUBLIC_URL_KEY));
      if (publicUrl && publicWebhookOrigin(new URL(publicUrl))) syncMode = 'webhook';
    } catch {}
    const lastAuthorizationFailure = userId ? (await this.lastUserAuthorizationFailure(userId)) : undefined;
    return {
      configured: await this.configured(),
      ...(this.options.appId ? { appId: this.options.appId } : {}),
      ...(this.options.appSlug ? { appSlug: this.options.appSlug } : {}),
      oauthConfigured: Boolean(this.options.clientId && await this.broker.hasHandle(GITHUB_APP_CLIENT_SECRET_HANDLE)),
      webhookConfigured: await this.broker.hasHandle(GITHUB_APP_WEBHOOK_SECRET_HANDLE),
      syncMode,
      userAuthorized: Boolean(userId && ((await this.authorizedAccounts(userId)).length
        || await this.broker.hasHandle(legacyGithubUserTokenHandle(userId)))),
      ...(lastAuthorizationFailure ? { lastAuthorizationFailure } : {}),
    };
  }

  /** GitHub changes an App's URL slug when its display name is renamed. Keep
   * the locally cached slug aligned with the authenticated `/app` response so
   * later installation links do not keep pointing at the retired brand URL. */
  private async rememberAppSlug(slug: string): Promise<void> {
    if (slug === this.options.appSlug) return;
    this.options.appSlug = slug;
    (await this.store.kvSet(GITHUB_APP_SLUG_KEY, slug));
  }

  async configure(input: { appId: string | number; appSlug: string; privateKey: string; webhookSecret?: string;
    clientId?: string; clientSecret?: string }): Promise<ReturnType<GitHubAppService['status']>> {
    const appId = String(input.appId).trim();
    const appSlug = input.appSlug.trim();
    if (!/^\d+$/.test(appId)) throw new Error('GitHub App id must be numeric');
    if (!/^[A-Za-z0-9-]+$/.test(appSlug)) throw new Error('GitHub App slug is invalid');
    try { crypto.createPrivateKey(input.privateKey); }
    catch { throw new Error('GitHub App private key is not a valid PEM key'); }
    this.options.appId = appId;
    this.options.appSlug = appSlug;
    this.options.clientId = input.clientId?.trim() || this.options.clientId;
    (await this.store.kvSet(GITHUB_APP_ID_KEY, appId));
    (await this.store.kvSet(GITHUB_APP_SLUG_KEY, appSlug));
    if (this.options.clientId) (await this.store.kvSet(GITHUB_APP_CLIENT_ID_KEY, this.options.clientId));
    (await this.broker.registerHandle(GITHUB_APP_PRIVATE_KEY_HANDLE, input.privateKey, INSTALLATION_SCOPE));
    if (input.webhookSecret) (await this.broker.registerHandle(GITHUB_APP_WEBHOOK_SECRET_HANDLE, input.webhookSecret, INSTALLATION_SCOPE));
    if (input.clientSecret) (await this.broker.registerHandle(GITHUB_APP_CLIENT_SECRET_HANDLE, input.clientSecret, INSTALLATION_SCOPE));
    this.tokenCache.clear();
    this.permissionSnapshots.clear();
    return (await this.status());
  }

  /** Payload for GitHub's App Manifest flow. The browser posts this directly to
   * GitHub, so Karmax never needs a pre-created App or a server-side PAT. */
  manifest(publicUrl: string, state: string): { action: string; manifest: Record<string, unknown> } {
    const parsed = new URL(publicUrl);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password)
      throw new Error(`${BRAND} needs an http(s) browser URL to set up GitHub`);
    const origin = parsed.origin;
    const hostname = new URL(origin).hostname.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 35) || 'host';
    const manifest: Record<string, unknown> = {
      name: `${BRAND} ${hostname} ${crypto.randomBytes(4).toString('hex')}`,
      url: origin,
      public: this.options.publicApp === true,
      // Keep the CSRF state in the path. GitHub's manifest validator is
      // needlessly strict about some otherwise-valid callback query strings,
      // while the path form is still a full URL and survives the round trip.
      redirect_url: `${origin}/api/github/manifest/callback/${encodeURIComponent(state)}`,
      setup_url: `${origin}/api/github/callback`,
      setup_on_update: true,
      callback_urls: [`${origin}/api/github/oauth/callback`, `${origin}/api/auth/callback/github`],
      // The App is a broad repository transport principal. Its installation is
      // still repository-scoped, its credentials remain in trusted services,
      // and every mutation exposed to an agent is independently gated by a
      // krmax capability. This avoids treating provider permissions as a second,
      // incomplete authorization system that fails only after work is ready.
      default_permissions: { ...GITHUB_APP_PERMISSIONS },
    };
    // GitHub rejects loopback/private webhook URLs because its delivery service
    // cannot reach them. Local Karmax instances reconcile installations on
    // demand instead. Installation lifecycle events are deliberately omitted:
    // GitHub Apps receive them automatically and GitHub rejects attempts to
    // subscribe to installation_repositories explicitly.
    if (publicWebhookOrigin(parsed)) {
      manifest.hook_attributes = { url: `${origin}/api/github/webhook`, active: true };
      // PR/check/merge-group lifecycle turns provider progress for a Karmax task
      // into durable events and wakes its reconciliation loop (SPEC §5.4). Every
      // delivery is also a project event an armed task can start runs on, which
      // is what issues, comments, releases and deployments are here for.
      manifest.default_events = [...GITHUB_APP_EVENTS];
    }
    return {
      action: 'https://github.com/settings/apps/new',
      manifest,
    };
  }

  async convertManifest(code: string): Promise<ReturnType<GitHubAppService['status']>> {
    if (!code.trim()) throw new Error('GitHub App manifest code is missing');
    const response = await this.fetcher(`${this.apiBase}/app-manifests/${encodeURIComponent(code)}/conversions`, {
      signal: AbortSignal.timeout(30_000),
      method: 'POST', headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
    });
    if (!response.ok) throw new Error(`GitHub manifest conversion failed (${response.status}): ${(await response.text()).slice(0, 500)}`);
    const value = await response.json() as any;
    return (await this.configure({ appId: value.id, appSlug: value.slug, privateKey: value.pem,
      webhookSecret: value.webhook_secret, clientId: value.client_id, clientSecret: value.client_secret }));
  }

  async userAuthorizationUrl(state: string, publicUrl: string, options: { login?: string; selectAccount?: boolean } = {}): Promise<string> {
    if (!this.options.clientId || !await this.broker.hasHandle(GITHUB_APP_CLIENT_SECRET_HANDLE))
      throw new Error('GitHub user authorization is unavailable; configure the App client id and secret');
    const url = new URL('https://github.com/login/oauth/authorize');
    url.searchParams.set('client_id', this.options.clientId);
    url.searchParams.set('redirect_uri', `${new URL(publicUrl).origin}/api/github/oauth/callback`);
    url.searchParams.set('state', state);
    if (options.login?.trim()) url.searchParams.set('login', options.login.trim());
    if (options.selectAccount) url.searchParams.set('prompt', 'select_account');
    return url.toString();
  }

  async authorizeUser(userId: string, code: string, publicUrl?: string,
    options: { expectedAccountId?: string; makeActive?: boolean } = {}): Promise<GitHubUserIdentity> {
    if (!this.options.clientId) throw new Error('GitHub App client id is missing');
    const clientSecret = await this.broker.resolve(GITHUB_APP_CLIENT_SECRET_HANDLE,
      { caps: [`use-credential:${GITHUB_APP_CLIENT_SECRET_HANDLE}`] });
    const value = await this.oauthToken({ client_id: this.options.clientId, client_secret: clientSecret, code,
      ...(publicUrl ? { redirect_uri: `${new URL(publicUrl).origin}/api/github/oauth/callback` } : {}) });
    if (!value.access_token) throw new Error(value.error_description || value.error || 'GitHub returned no user access token');
    const identity = await this.identityForToken(String(value.access_token));
    if (options.expectedAccountId && identity.id !== options.expectedAccountId)
      throw new Error(`GitHub connected @${identity.login}, but this reconnect belongs to another account`);
    await this.store.transaction(async () => {
      // The user's linked accounts are rewritten, and closure is checked, under their account lock.
      await this.store.lock(`account:${userId}`);
      await this.assertUserOpen(userId);
      await this.saveUserToken(userId, identity.id, value);
      (await this.clearUserAuthorizationFailure(userId, identity.id));
      (await this.clearUserAuthorizationFailure(userId));
      (await this.saveUserIdentity(userId, identity, options.makeActive));
    });
    return identity;
  }

  /** Reuse the user access token Better Auth just received while signing in.
   * This links identity and development authorship without a second OAuth flow. */
  async adoptUserAuthorization(userId: string, expectedAccountId: string, authorization: {
    accessToken: string;
    refreshToken?: string;
    accessTokenExpiresAt?: Date;
    refreshTokenExpiresAt?: Date;
  }): Promise<GitHubUserIdentity> {
    const identity = await this.identityForToken(authorization.accessToken);
    if (identity.id !== expectedAccountId)
      throw new Error(`GitHub signed in as @${identity.login}, but returned a mismatched account id`);
    await this.store.transaction(async () => {
      await this.store.lock(`account:${userId}`);
      await this.assertUserOpen(userId);
      (await this.broker.registerHandle(githubUserTokenHandle(userId, identity.id), JSON.stringify({
        accessToken: authorization.accessToken,
        ...(authorization.accessTokenExpiresAt ? { expiresAt: authorization.accessTokenExpiresAt.getTime() } : {}),
        ...(authorization.refreshToken ? { refreshToken: authorization.refreshToken } : {}),
        ...(authorization.refreshTokenExpiresAt ? { refreshExpiresAt: authorization.refreshTokenExpiresAt.getTime() } : {}),
      }), userScope(userId)));
      (await this.clearUserAuthorizationFailure(userId, identity.id));
      (await this.clearUserAuthorizationFailure(userId));
      (await this.saveUserIdentity(userId, identity, false));
    });
    return identity;
  }

  private async saveUserIdentity(userId: string, identity: GitHubUserIdentity, makeActive = false): Promise<void> {
    const accounts = (await this.userAccounts(userId));
    const prior = accounts.find((account) => account.id === identity.id);
    const next = [...accounts.filter((account) => account.id !== identity.id), { ...prior, ...identity }];
    (await this.saveUserAccounts(userId, next));
    if (makeActive || !(await this.activeUserAccountId(userId)))
      (await this.store.kvSet(githubUserActiveAccountKey(userId), identity.id));
    this.accountsChanged(userId);
  }

  /** Observe a person linking or removing a GitHub account. */
  onUserAccountsChanged(listener: (userId: string) => unknown): () => void {
    this.accountListeners.add(listener);
    return () => this.accountListeners.delete(listener);
  }

  /** Listeners hear of a link or removal once it is committed, never inside
   * the transaction that saved it (`Store.afterCommit`). */
  private accountsChanged(userId: string): void {
    for (const listener of this.accountListeners) this.store.afterCommit(() => listener(userId));
  }

  /** Public account data needed for the commit byline. A stable GitHub noreply
   * address is derived later, so this does not request private-email access. */
  async userIdentity(userId: string, accountId?: string): Promise<GitHubUserIdentity> {
    const value = await this.userRequest<{ id?: string | number; login?: string; name?: string | null }>(
      userId, '/user', {}, accountId);
    return this.parseUserIdentity(value);
  }

  private async identityForToken(token: string): Promise<GitHubUserIdentity> {
    return this.parseUserIdentity(await this.request<{ id?: string | number; login?: string; name?: string | null }>('/user', token));
  }

  private parseUserIdentity(value: { id?: string | number; login?: string; name?: string | null }): GitHubUserIdentity {
    const id = String(value.id ?? '').trim();
    const login = String(value.login ?? '').trim();
    if (!/^\d+$/.test(id) || !/^[A-Za-z0-9-]+$/.test(login))
      throw new Error('GitHub returned an invalid account identity');
    return { id, login, ...(value.name?.trim() ? { name: value.name.trim() } : {}) };
  }

  private async userAccounts(userId: string): Promise<GitHubUserIdentity[]> {
    try {
      const value = JSON.parse((await this.store.kvGet(githubUserAccountsKey(userId))) ?? '[]');
      return Array.isArray(value) ? value.filter((account): account is GitHubUserIdentity =>
        /^\d+$/.test(String(account?.id ?? '')) && /^[A-Za-z0-9-]+$/.test(String(account?.login ?? ''))) : [];
    } catch { return []; }
  }

  private async saveUserAccounts(userId: string, accounts: GitHubUserIdentity[]): Promise<void> {
    (await this.store.kvSet(githubUserAccountsKey(userId), JSON.stringify(accounts)));
  }

  private async userAuthorizationFailure(userId: string, accountId?: string): Promise<GitHubUserAuthorizationFailure | undefined> {
    try {
      const value = JSON.parse((await this.store.kvGet(githubUserAuthorizationFailureKey(userId, accountId))) ?? 'null');
      if (!value || typeof value !== 'object' || !Number.isFinite(value.occurredAt)
        || typeof value.code !== 'string' || typeof value.summary !== 'string') return undefined;
      return value as GitHubUserAuthorizationFailure;
    } catch { return undefined; }
  }

  private async lastUserAuthorizationFailure(userId: string): Promise<GitHubUserAuthorizationFailure | undefined> {
    const failures = [(await this.userAuthorizationFailure(userId)),
      ...(await __asyncCollections.map((await this.userAccounts(userId)), async (account) => (await this.userAuthorizationFailure(userId, account.id))))]
      .filter((failure): failure is GitHubUserAuthorizationFailure => Boolean(failure));
    return failures.sort((left, right) => right.occurredAt - left.occurredAt)[0];
  }

  private async clearUserAuthorizationFailure(userId: string, accountId?: string): Promise<void> {
    (await this.store.kvDelete(githubUserAuthorizationFailureKey(userId, accountId)));
  }

  private async recordUserAuthorizationFailure(userId: string, accountId: string | undefined,
    failure: Omit<GitHubUserAuthorizationFailure, 'occurredAt' | 'accountId'>): Promise<GitHubUserAuthorizationFailure> {
    const recorded: GitHubUserAuthorizationFailure = {
      ...failure,
      occurredAt: Date.now(),
      ...(accountId ? { accountId } : {}),
    };
    (await this.store.kvSet(githubUserAuthorizationFailureKey(userId, accountId), JSON.stringify(recorded)));
    (await this.store.appendAudit({
      principalId: `user:${userId}`,
      action: 'github.user-authorization.refresh-failed',
      scopeKey: `user:${userId}`,
      detail: { ...recorded },
    }));
    return recorded;
  }

  private async recordRefreshContentionRecovery(userId: string, accountId: string | undefined,
    providerError?: string): Promise<void> {
    (await this.store.appendAudit({
      principalId: `user:${userId}`,
      action: 'github.user-authorization.refresh-contention-recovered',
      scopeKey: `user:${userId}`,
      detail: { ...(accountId ? { accountId } : {}), ...(providerError ? { providerError } : {}) },
    }));
  }

  /** The user's linked accounts that still hold a token. */
  private async authorizedAccounts(userId: string) {
    const accounts = await this.userAccounts(userId);
    const present = await Promise.all(accounts.map((account) => this.broker.hasHandle(githubUserTokenHandle(userId, account.id))));
    return accounts.filter((_, index) => present[index]);
  }

  async activeUserAccountId(userId: string): Promise<string | undefined> {
    const configured = await this.authorizedAccounts(userId);
    const active = (await this.store.kvGet(githubUserActiveAccountKey(userId)));
    return configured.some((account) => account.id === active) ? active : configured[0]?.id;
  }

  async listUserAccounts(userId: string): Promise<GitHubUserAccount[]> {
    await this.migrateLegacyUserAuthorization(userId);
    const active = (await this.activeUserAccountId(userId));
    return (await this.authorizedAccounts(userId))
      .map((account) => ({ ...account, active: account.id === active }));
  }

  /** Whether the person ever linked a GitHub account that is still listed,
   * including one whose authorization GitHub has since revoked or let expire
   * (its token is gone, so `listUserAccounts` no longer shows it). */
  async hasLinkedUserAccount(userId: string): Promise<boolean> {
    return (await this.userAccounts(userId)).length > 0 || await this.broker.hasHandle(legacyGithubUserTokenHandle(userId));
  }

  /** Revalidate a token-authority-pinned account against the delegated user's
   * connected OAuth accounts before any external write. */
  async assertUserAccount(userId: string, accountId: string): Promise<GitHubUserAccount> {
    const account = (await this.listUserAccounts(userId)).find((candidate) => candidate.id === accountId);
    if (!account) throw new Error('the pinned GitHub account is not connected to the delegated human');
    return account;
  }

  async repositoryPermission(userId: string, slug: string, accountId?: string): Promise<GitHubRepositoryPermission> {
    if (!/^[^/\s]+\/[^/\s]+$/.test(slug)) throw new Error('invalid GitHub repository');
    try {
      // `GET /repos/{owner}/{repo}` reports the authenticated user's effective
      // role in `permissions`. Unlike the collaborator-permission endpoint it
      // does not require Administration(read), so the App keeps its existing
      // least-privilege metadata/contents/PR permission set.
      const value = await this.userRequest<any>(userId, `/repos/${slug}`, {}, accountId);
      const effective = value?.permissions ?? {};
      const permission = effective.admin ? 'admin'
        : effective.maintain ? 'maintain'
          : effective.push ? 'write'
            : effective.triage ? 'triage'
              : effective.pull ? 'read'
                : 'none';
      const roleName = value?.role_name ? String(value.role_name) : undefined;
      return {
        slug,
        permission,
        ...(roleName ? { roleName } : {}),
        // Custom roles are represented by their effective permissions. For the
        // built-ins, `push` covers write/maintain/admin; retain the names as a
        // defensive fallback for older GitHub Enterprise payloads.
        canMerge: Boolean(effective.push || effective.maintain || effective.admin),
        mergeMethod: value?.allow_merge_commit !== false ? 'merge'
          : value?.allow_squash_merge !== false ? 'squash'
            : 'rebase',
      };
    } catch (error) {
      if (error instanceof Error && /GitHub API 404\b/.test(error.message))
        return { slug, permission: 'none', canMerge: false, mergeMethod: 'merge' };
      throw error;
    }
  }

  async setActiveUserAccount(userId: string, accountId: string): Promise<void> {
    const accounts = await this.listUserAccounts(userId);
    if (!accounts.some((account) => account.id === accountId)) throw new Error('GitHub account is not connected');
    (await this.store.kvSet(githubUserActiveAccountKey(userId), accountId));
    // When the person chose which account: new tasks pin it (KarmaxApi.newTaskGithubAccount).
    (await this.store.appendAudit({ principalId: `user:${userId}`, action: 'github.user-account.activated',
      scopeKey: `user:${userId}`, detail: { accountId } }));
  }

  async removeUserAccount(userId: string, accountId: string): Promise<string> {
    const accounts = await this.listUserAccounts(userId);
    if (!accounts.some((account) => account.id === accountId)) throw new Error('GitHub account is not connected');
    if (accounts.length <= 1) throw new Error('Connect a new GitHub account first');
    (await this.broker.deleteHandle(githubUserTokenHandle(userId, accountId)));
    (await this.clearUserAuthorizationFailure(userId, accountId));
    const remaining = accounts.filter((account) => account.id !== accountId);
    (await this.saveUserAccounts(userId, remaining));
    const active = (await this.activeUserAccountId(userId)) ?? remaining[0]!.id;
    (await this.store.kvSet(githubUserActiveAccountKey(userId), active));
    this.accountsChanged(userId);
    return active;
  }

  /** Only offer installations this human can administer. App credentials alone
   * must never allow linking an arbitrary installation into another tenant. */
  async connectableInstallations(userId: string, githubAccountId?: string): Promise<Array<{ id: string; accountLogin: string; accountType: string }>> {
    const accountId = githubAccountId ?? await this.activeUserAccountId(userId);
    const identity = await this.userIdentity(userId, accountId);
    const result: Array<{ id: string; accountLogin: string; accountType: string }> = [];
    for (let page = 1; page <= MAX_REPOSITORY_PAGES; page++) {
      const response = await this.userRequest<{ installations: Array<GitHubInstallationPayload> }>(userId,
        `/user/installations?per_page=100&page=${page}`, {}, accountId);
      if (!Array.isArray(response.installations)) throw new Error('GitHub returned no installation list');
      for (const installation of response.installations) {
        if (installation.suspended_at) continue;
        const account = installation.account;
        let allowed = account.type === 'User' && account.login.toLowerCase() === identity.login.toLowerCase();
        if (account.type === 'Organization') {
          try {
            const membership = await this.userRequest<{ state: string; role: string }>(userId,
              `/user/memberships/orgs/${encodeURIComponent(account.login)}`, {}, accountId);
            allowed = membership.state === 'active' && membership.role === 'admin';
          } catch (error) {
            if (!/404/.test(String(error))) throw error;
          }
        }
        if (allowed) result.push({ id: String(installation.id), accountLogin: account.login, accountType: account.type! });
      }
      if (response.installations.length < 100) return result;
    }
    throw new Error('GitHub installation list exceeded the pagination limit');
  }

  /** Every installation some GitHub account the person linked can administer,
   * their active account's first (a person may link several of their own).
   * An account whose authorization GitHub revoked is passed over; only when
   * none can be asked is that an error. */
  async administeredInstallations(userId: string): Promise<Array<{ id: string; accountLogin: string; accountType: string; githubAccountId?: string }>> {
    const accounts = (await this.listUserAccounts(userId)).sort((left, right) => Number(right.active) - Number(left.active));
    if (!accounts.length) return this.connectableInstallations(userId); // a legacy authorization, or none: its error says so
    const found = new Map<string, { id: string; accountLogin: string; accountType: string; githubAccountId?: string }>();
    let failure: unknown;
    let answered = false;
    for (const account of accounts) {
      try {
        for (const installation of await this.connectableInstallations(userId, account.id))
          if (!found.has(installation.id)) found.set(installation.id, { ...installation, githubAccountId: account.id });
        answered = true;
      } catch (error) { failure ??= error; }
    }
    if (!answered) throw failure;
    return [...found.values()];
  }

  /** Link an installation to an organization once a GitHub account the person
   * linked can administer it: `installation_id` is a public number anyone can
   * put in a URL, and on a hosted cell every tenant's installations belong to
   * the one App. */
  async connectExistingInstallation(organizationId: string, userId: string, installationId: string) {
    if (!(await this.administeredInstallations(userId)).some(installation => installation.id === installationId)) {
      // One the App does not have (a made-up number, a removed or suspended
      // installation) is simply unavailable. One it has may be on another
      // GitHub account of the person's own: say what to do, never whose it is
      // (anyone may put any installation id in this URL).
      const installation = /^\d+$/.test(installationId)
        ? await this.appRequest<GitHubInstallationPayload>(`/app/installations/${installationId}`).catch(() => undefined)
        : undefined;
      if (!installation?.account?.login || installation.suspended_at) throw new Error('This GitHub installation is not available to this account');
      throw new GitHubInstallationNotAdministeredError((await this.listUserAccounts(userId)).map((account) => `@${account.login}`));
    }
    return this.connectInstallation(organizationId, installationId);
  }

  /** The installation on the GitHub user's own account. GitHub organizations
   * the user administers are excluded, since choosing one is ambiguous, unless
   * one is named `preferLogin` (a new workspace's slug). */
  async ownInstallation(userId: string, githubAccountId?: string, preferLogin?: string): Promise<string | undefined> {
    const installations = await this.connectableInstallations(userId, githubAccountId);
    const preferred = preferLogin?.toLowerCase();
    return (installations.find(installation => installation.accountType === 'Organization'
        && installation.accountLogin.toLowerCase() === preferred)
      ?? installations.find(installation => installation.accountType === 'User'))?.id;
  }

  async installationUrl(state: string): Promise<string> {
    if (!await this.configured()) throw new Error('GitHub App is not configured');
    const slug = this.options.appSlug?.trim();
    if (!slug || !/^[A-Za-z0-9-]+$/.test(slug)) throw new Error('GitHub App slug is not configured');
    const url = new URL(`https://github.com/apps/${slug}/installations/new`);
    url.searchParams.set('state', state);
    return url.toString();
  }

  /** Observe both permission layers GitHub applies to workflow-file pushes.
   * The App owner first adds Workflows(write) to the App registration; every
   * account that already installed the App must then approve that expansion.
   * Keeping the two states separate makes the required human action explicit. */
  async workflowPermissionStatus(connection?: GitConnection): Promise<GitHubWorkflowPermissionStatus> {
    return this.repositoryPermissionStatus('workflows', connection);
  }

  /** One repository permission at both GitHub approval layers: the App's
   * registration, and what the installation's owner approved. */
  async repositoryPermissionStatus(key: 'workflows' | 'contents', connection?: GitConnection): Promise<GitHubWorkflowPermissionStatus> {
    if (!await this.configured()) throw new Error('GitHub App is not configured');
    const app = await this.appRequest<GitHubAppPayload>('/app');
    const slug = String(app.slug ?? this.options.appSlug ?? '').trim();
    if (!/^[A-Za-z0-9-]+$/.test(slug)) throw new Error('GitHub App slug is invalid');
    (await this.rememberAppSlug(slug));
    const owner = String(app.owner?.login ?? '').trim();
    const appSettingsUrl = app.owner?.type === 'Organization' && owner
      ? `https://github.com/organizations/${encodeURIComponent(owner)}/settings/apps/${encodeURIComponent(slug)}/permissions`
      : `https://github.com/settings/apps/${encodeURIComponent(slug)}/permissions`;
    const appPermission = permissionLevel(app.permissions?.[key]);
    if (!connection) return { app: appPermission, ready: appPermission === 'write', appSettingsUrl };
    const installation = await this.appRequest<GitHubInstallationPayload>(
      `/app/installations/${encodeURIComponent(connection.installationId)}`,
    );
    const installationPermission = permissionLevel(installation.permissions?.[key]);
    const installationSettingsUrl = installation.html_url?.startsWith('https://github.com/')
      ? installation.html_url
      : connection.accountType === 'Organization'
        ? `https://github.com/organizations/${encodeURIComponent(connection.accountLogin)}/settings/installations/${encodeURIComponent(connection.installationId)}`
        : `https://github.com/settings/installations/${encodeURIComponent(connection.installationId)}`;
    return {
      app: appPermission,
      installation: installationPermission,
      ready: appPermission === 'write' && installationPermission === 'write',
      appSettingsUrl,
      installationSettingsUrl,
    };
  }

  /** Observe the complete operational permission envelope at both GitHub
   * approval layers. The App owner changes the registration first; every
   * existing installation owner must then approve that expansion separately. */
  async permissionStatus(connection?: GitConnection, options: { forceRefresh?: boolean } = {}): Promise<GitHubAppPermissionStatus> {
    if (!await this.configured()) throw new Error('GitHub App is not configured');
    const app = await this.permissionSnapshot<GitHubAppPayload>('/app', options.forceRefresh);
    const slug = String(app.slug ?? this.options.appSlug ?? '').trim();
    if (!/^[A-Za-z0-9-]+$/.test(slug)) throw new Error('GitHub App slug is invalid');
    (await this.rememberAppSlug(slug));
    const owner = String(app.owner?.login ?? '').trim();
    const appSettingsUrl = app.owner?.type === 'Organization' && owner
      ? `https://github.com/organizations/${encodeURIComponent(owner)}/settings/apps/${encodeURIComponent(slug)}/permissions`
      : `https://github.com/settings/apps/${encodeURIComponent(slug)}/permissions`;
    let installation: GitHubInstallationPayload | undefined;
    if (connection) installation = await this.permissionSnapshot<GitHubInstallationPayload>(
      `/app/installations/${encodeURIComponent(connection.installationId)}`, options.forceRefresh,
    );
    const installationSettingsUrl = installation?.html_url?.startsWith('https://github.com/')
      ? installation.html_url
      : connection
        ? connection.accountType === 'Organization'
          ? `https://github.com/organizations/${encodeURIComponent(connection.accountLogin)}/settings/installations/${encodeURIComponent(connection.installationId)}`
          : `https://github.com/settings/installations/${encodeURIComponent(connection.installationId)}`
        : undefined;
    const permissions = (Object.entries(GITHUB_APP_PERMISSIONS) as Array<
      [keyof typeof GITHUB_APP_PERMISSIONS, GitHubAppPermissionLevel]
    >).map(([key, required]) => {
      const appLevel = permissionLevel(app.permissions?.[key]);
      const installationApplies = Boolean(connection)
        && !GITHUB_APP_ACCOUNT_PERMISSIONS.has(key)
        && (!GITHUB_APP_ORGANIZATION_PERMISSIONS.has(key) || connection?.accountType === 'Organization');
      const installationLevel = installationApplies ? permissionLevel(installation?.permissions?.[key]) : undefined;
      const appReady = permissionSatisfies(appLevel, required);
      const installationReady = !installationApplies || permissionSatisfies(installationLevel ?? 'none', required);
      return {
        key, label: GITHUB_APP_PERMISSION_LABELS[key], required, app: appLevel,
        ...(installationLevel ? { installation: installationLevel } : {}),
        ready: appReady && installationReady,
      };
    });
    return {
      ready: permissions.every((permission) => permission.ready),
      appSettingsUrl,
      ...(installationSettingsUrl ? { installationSettingsUrl } : {}),
      permissions,
      missingApp: permissions.filter((permission) => !permissionSatisfies(permission.app, permission.required))
        .map((permission) => permission.label),
      missingInstallation: connection
        ? permissions.filter((permission) => permission.installation !== undefined
          && !permissionSatisfies(permission.installation, permission.required))
          .map((permission) => permission.label)
        : [],
    };
  }

  private permissionSnapshot<T>(pathname: string, forceRefresh = false): Promise<T> {
    const cached = this.permissionSnapshots.get(pathname);
    if (!forceRefresh && cached && cached.expiresAt > Date.now()) return cached.value as Promise<T>;
    if (this.permissionSnapshots.size >= 1000) this.permissionSnapshots.clear();
    const value = this.appRequest<T>(pathname).catch((error) => {
      if (this.permissionSnapshots.get(pathname)?.value === value) this.permissionSnapshots.delete(pathname);
      throw error;
    });
    this.permissionSnapshots.set(pathname, { expiresAt: Date.now() + 60_000, value });
    return value;
  }

  /** Human-readable recovery for Git's remote-rejection message. */
  async workflowPermissionGuidance(repository: Repository): Promise<string> {
    return this.permissionGuidance(repository, 'workflows');
  }

  /** What to do when GitHub refused to let tavya write to a repository
   * ("Write access to repository not granted"). */
  async writePermissionGuidance(repository: Repository): Promise<string> {
    return this.permissionGuidance(repository, 'contents');
  }

  private async permissionGuidance(repository: Repository, key: 'workflows' | 'contents'): Promise<string> {
    const label = `${GITHUB_APP_PERMISSION_LABELS[key]}: read and write`;
    const connection = repository.gitConnectionId
      ? (await this.store.getGitConnection(repository.gitConnectionId))
      : undefined;
    if (!connection) return `Connect ${repository.owner}/${repository.name} through the ${BRAND} GitHub App in organization settings → GitHub, then retry the task.`;
    const observed = await this.repositoryPermissionStatus(key, connection);
    if (observed.app !== 'write') {
      return `The installation operator must grant the ${BRAND} GitHub App ${label} at ${observed.appSettingsUrl}. `
        + `Then the owner of ${connection.accountLogin} must approve the updated App permission at ${observed.installationSettingsUrl}. Retry the task after both steps.`;
    }
    if (observed.installation !== 'write') {
      return `The ${BRAND} GitHub App now requests ${label}, but ${connection.accountLogin} has not approved it. `
        + `Approve the updated App permission at ${observed.installationSettingsUrl}, then retry the task.`;
    }
    if (key === 'contents')
      return `GitHub reports ${label} as approved for ${connection.accountLogin}, yet refused the write: ${repository.owner}/${repository.name} may be archived, `
        + `or the installation may no longer include it. Check it on GitHub and in organization settings → GitHub, then retry the task.`;
    return `GitHub reports ${label} as approved. Refresh the GitHub connection in organization settings and retry the task; if GitHub still rejects it, review the App installation on GitHub.`;
  }

  async verifyWebhook(raw: Buffer, signature: string | undefined): Promise<boolean> {
    if (!signature?.startsWith('sha256=') || !await this.broker.hasHandle(GITHUB_APP_WEBHOOK_SECRET_HANDLE)) return false;
    const secret = await this.broker.resolve(GITHUB_APP_WEBHOOK_SECRET_HANDLE, { caps: [`use-credential:${GITHUB_APP_WEBHOOK_SECRET_HANDLE}`] });
    const expected = Buffer.from(`sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`);
    const actual = Buffer.from(signature);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  }

  async connectInstallation(organizationId: string, installationId: string): Promise<{ connection: GitConnection; repositories: Repository[] }> {
    const installation = await this.appRequest<GitHubInstallationPayload>(`/app/installations/${encodeURIComponent(installationId)}`);
    const connection = (await this.store.upsertGitConnection({ organizationId, provider: 'github',
      installationId: String(installation.id), accountLogin: installation.account.login,
      accountType: installation.account.type, suspendedAt: installation.suspended_at ? Date.parse(installation.suspended_at) : undefined }));
    return { connection, repositories: await this.reconcile(connection) };
  }

  async disconnectInstallation(connectionId: string): Promise<void> {
    this.clearInstallationTokens(connectionId);
    this.tokenMints.delete(connectionId);
    (await this.store.deleteGitConnection(connectionId));
  }

  async reconcile(connection: GitConnection): Promise<Repository[]> {
    const token = await this.installationToken(connection);
    const remote = await this.installationRepositories(token);
    const active = new Set<string>();
    const repositories: Repository[] = [];
    const existing = await this.store.listRepositories(connection.organizationId);
    for (const item of remote) {
      const prior = existing.find((repo) => repo.providerId === String(item.id));
      if (item.archived && !prior) continue;
      const repository = await this.importRepository(connection, item, token, prior);
      active.add(repository.id);
      repositories.push(repository);
    }
    const gone = (await this.store.listRepositories(connection.organizationId))
      .filter((repository) => repository.gitConnectionId === connection.id && !active.has(repository.id));
    if (!gone.length) return repositories;
    // A repository transferred between two installations this organization
    // connected (a personal account to its GitHub organization) leaves the old
    // installation's list before, or after, the new one's webhook arrives: the
    // order is GitHub's. Deleting it here would detach it from every project, so
    // each other active installation of the organization is listed once (never
    // once per repository) and a repository found there moves to it in place.
    // One that cannot be checked stays until a later pass can.
    const elsewhere = await this.siblingRepositories(connection);
    for (const repository of gone) {
      const found = repository.providerId ? elsewhere.found.get(repository.providerId) : undefined;
      if (found) await this.importRepository(found.connection, found.item, found.token, repository);
      else if (!elsewhere.complete) continue;
      else await this.removeRepository(repository, token);
    }
    return repositories;
  }

  /** Every repository an installation token can see. A page ceiling, and a
   * shape check: an unbounded loop over a paginated endpoint is a
   * remote-controlled loop, and a response missing `repositories` would throw a
   * bare `TypeError: not iterable` that tells the operator nothing. 100 pages =
   * 10,000 repositories, far beyond any real installation. */
  private async installationRepositories(token: string): Promise<GitHubRepositoryPayload[]> {
    const remote: GitHubRepositoryPayload[] = [];
    for (let page = 1; page <= MAX_REPOSITORY_PAGES; page++) {
      const response = await this.request<{ repositories: GitHubRepositoryPayload[] }>(
        `/installation/repositories?per_page=100&page=${page}`, token,
      );
      if (!Array.isArray(response?.repositories))
        throw new Error('GitHub /installation/repositories returned no repository list');
      remote.push(...response.repositories);
      if (response.repositories.length < 100) break;
    }
    return remote;
  }

  /** The repositories the organization's OTHER active installations hold, by
   * GitHub id; `complete` is false when one of them could not be read. Only the
   * same organization's connections are asked: a repository moved to another
   * tenant's installation is that tenant's, never claimed here. */
  private async siblingRepositories(connection: GitConnection): Promise<{
    complete: boolean;
    found: Map<string, { connection: GitConnection; item: GitHubRepositoryPayload; token: string }>;
  }> {
    const found = new Map<string, { connection: GitConnection; item: GitHubRepositoryPayload; token: string }>();
    let complete = true;
    const siblings = (await this.store.listGitConnections(connection.organizationId))
      .filter((sibling) => sibling.provider === 'github' && sibling.id !== connection.id && !sibling.suspendedAt);
    for (const sibling of siblings) {
      try {
        const token = await this.installationToken(sibling);
        for (const item of await this.installationRepositories(token))
          if (!found.has(String(item.id))) found.set(String(item.id), { connection: sibling, item, token });
      } catch (error) {
        complete = false;
        console.warn(`[github] could not list ${sibling.accountLogin}'s repositories; repositories that left ${connection.accountLogin} stay until it can be read:`,
          error instanceof Error ? error.message : error);
      }
    }
    return { complete, found };
  }

  /** Records a repository the installation holds, matched by its immutable
   * GitHub id so a rename or a transfer keeps its id and its projects, and
   * removes deploy keys an older version left on it, with this installation's
   * token (the keys moved with the repository). */
  private async importRepository(connection: GitConnection, item: GitHubRepositoryPayload, token: string,
    prior: Repository | undefined): Promise<Repository> {
    const upstream = item.fork ? prior?.upstream ?? await this.forkUpstream(item, token) : undefined;
    const repository = (await this.store.upsertRepository({ organizationId: connection.organizationId, provider: 'github',
      providerId: String(item.id), owner: item.owner.login, name: item.name, sshUrl: item.ssh_url,
      defaultBranch: item.default_branch, private: item.private, gitConnectionId: connection.id,
      ...(upstream ? { upstream } : {}) }));
    await this.removeLegacyDeployKeys(repository, token);
    return repository;
  }

  async deliverWebhook(event: string, deliveryId: string, raw: Buffer, signature: string | undefined,
    dispatch: (result: GithubWebhookResult) => Promise<void>): Promise<GithubWebhookResult> {
    if (!await this.verifyWebhook(raw, signature)) throw new Error('invalid GitHub webhook signature');
    if (!deliveryId) throw new Error('GitHub delivery id is required');
    const key = `github:webhook-pending:${crypto.createHash('sha256').update(deliveryId).digest('hex')}`;
    await this.store.kvClaim(key, JSON.stringify({ event, deliveryId, raw: raw.toString('base64'), signature,
      attempts: 0, nextAt: 0, leaseUntil: 0 }));
    return await this.processPendingWebhook(key, dispatch, Date.now()) ?? { accepted: false };
  }

  async retryWebhooks(dispatch: (result: GithubWebhookResult) => Promise<void>, now = Date.now()): Promise<void> {
    let attempted = 0;
    for (const entry of await this.store.kvEntries('github:webhook-pending:')) {
      try {
        const pending = JSON.parse(entry.value);
        if (pending.nextAt > now || pending.leaseUntil > now) continue;
        if (attempted++ >= 100) break;
        await this.processPendingWebhook(entry.key, dispatch, now);
      }
      catch { /* The durable entry carries the bounded retry deadline. */ }
    }
  }

  private async processPendingWebhook(key: string, dispatch: (result: GithubWebhookResult) => Promise<void>, now: number):
  Promise<GithubWebhookResult | undefined> {
    const job = await this.store.transaction(async () => {
      // One process leases a pending delivery.
      await this.store.lock(`kv:${key}`);
      const saved = await this.store.kvGet(key);
      if (!saved) return undefined;
      const pending = JSON.parse(saved);
      if (pending.nextAt > now || pending.leaseUntil > now) return undefined;
      pending.leaseUntil = now + 10 * 60_000;
      pending.attempts++;
      await this.store.kvSet(key, JSON.stringify(pending));
      return pending;
    });
    if (!job) return undefined;
    try {
      if (!job.result) {
        if (job.attempts > 1) await this.store.releaseGithubDelivery(job.deliveryId);
        job.result = await this.handleWebhook(job.event, job.deliveryId, Buffer.from(job.raw, 'base64'), job.signature);
        await this.store.kvSet(key, JSON.stringify(job));
      }
      await dispatch(job.result);
      await this.store.kvDelete(key);
      return job.result;
    } catch (error) {
      job.leaseUntil = 0;
      job.nextAt = now + Math.min(60 * 60_000, 5000 * 2 ** Math.min(job.attempts, 10));
      await this.store.kvSet(key, JSON.stringify(job));
      throw error;
    }
  }

  async handleWebhook(event: string, deliveryId: string, raw: Buffer, signature: string | undefined):
  Promise<GithubWebhookResult> {
    if (!await this.verifyWebhook(raw, signature)) throw new Error('invalid GitHub webhook signature');
    // The delivery id is CLAIMED here (so two concurrent copies of one delivery
    // cannot both reconcile) but the claim is provisional: `dispatchWebhook` does
    // unbounded network I/O, and if that throws the claim must be released. It
    // used to be permanent — the exception became a gateway error, GitHub
    // redelivered, and the redelivery short-circuited as a duplicate, losing the
    // reconcile forever.
    if (!(await this.store.recordGithubDelivery(deliveryId, event))) return { accepted: false };
    try {
      // Bounded retry budget: this call is inside GitHub's ~10 s delivery
      // timeout, so a long backoff must fail fast and let the inbox retry
      // rather than hold the response open (see WEBHOOK_RETRY_BUDGET_MS).
      return await retryDeadline.run(Date.now() + WEBHOOK_RETRY_BUDGET_MS, () => this.dispatchWebhook(event, raw, deliveryId));
    } catch (error) {
      (await this.store.releaseGithubDelivery(deliveryId));
      throw error;
    }
  }

  private async dispatchWebhook(event: string, raw: Buffer, deliveryId: string):
  Promise<GithubWebhookResult> {
    const payload = JSON.parse(raw.toString('utf8')) as any;
    const installationId = String(payload.installation?.id ?? '');
    if (!installationId) return { accepted: true };
    const connections = await this.store.gitConnectionsForInstallation('github', installationId);
    // Every connection represents a separate Tavya tenant but uses the same
    // GitHub installation. Run remote reconciliation concurrently so adding
    // tenants does not multiply webhook latency. allSettled is deliberate: if
    // one tenant fails, let the others finish before releasing the delivery for
    // retry, avoiding overlapping attempts against still-running work.
    const settled = await Promise.allSettled(connections.map(async (connection) => {
      const result = await this.dispatchConnectionWebhook(event, payload, connection);
      const inbox = await this.inboxEvents(event, payload, connection.organizationId, deliveryId);
      return inbox.length ? { ...result, inbox } : result;
    }));
    const failed = settled.find((entry): entry is PromiseRejectedResult => entry.status === 'rejected');
    if (failed) throw failed.reason;
    const result: GithubWebhookResult = { accepted: true };
    for (const entry of settled) {
      const next = (entry as PromiseFulfilledResult<GithubWebhookResult>).value;
      if (next.reconciled !== undefined) result.reconciled = (result.reconciled ?? 0) + next.reconciled;
      if (next.events?.length) (result.events ??= []).push(...next.events);
      if (next.projectEvents?.length) (result.projectEvents ??= []).push(...next.projectEvents);
      if (next.inbox?.length) (result.inbox ??= []).push(...next.inbox);
      if (next.vaultPushes?.length) (result.vaultPushes ??= []).push(...next.vaultPushes);
    }
    return result;
  }

  private async dispatchConnectionWebhook(event: string, payload: any, connection: GitConnection): Promise<GithubWebhookResult> {
    const installationId = connection.installationId;
    if (event === 'installation') this.permissionSnapshots.clear();
    if (event === 'installation' && payload.action === 'new_permissions_accepted')
      this.clearInstallationTokens(connection.id);
    if (event === 'installation' && (payload.action === 'deleted' || payload.action === 'suspend')) {
      const saved = (await this.store.upsertGitConnection({ organizationId: connection.organizationId, provider: 'github', installationId,
        accountLogin: connection.accountLogin, accountType: connection.accountType ?? undefined, suspendedAt: Date.now() }));
      this.clearInstallationTokens(saved.id);
      return { accepted: true, reconciled: 0 };
    }
    // The inverse transition. Without it `suspendedAt` was write-only: the ONLY
    // path that ever cleared it was the browser install callback, so an
    // `installation.unsuspend` fell through to `reconcile()` →
    // `installationToken()` → "installation is suspended", and the connection
    // stayed dead until someone reinstalled the App by hand. `created` is here for
    // the same reason — a reinstall of a previously-suspended installation.
    if (event === 'installation' && (payload.action === 'unsuspend' || payload.action === 'created')) {
      const saved = (await this.store.upsertGitConnection({ organizationId: connection.organizationId, provider: 'github', installationId,
        accountLogin: payload.installation?.account?.login ?? connection.accountLogin,
        accountType: payload.installation?.account?.type ?? connection.accountType ?? undefined,
        suspendedAt: undefined }));
      this.clearInstallationTokens(saved.id);
      const repositories = await this.reconcile(saved);
      return { accepted: true, reconciled: repositories.length };
    }
    if (event === 'push' && payload.deleted !== true) {
      const repositoryPayload = payload.repository;
      const repository = (await this.store.listRepositories(connection.organizationId)).find((candidate) =>
        (repositoryPayload?.id && candidate.providerId === String(repositoryPayload.id))
        || `${candidate.owner}/${candidate.name}`.toLowerCase() === String(repositoryPayload?.full_name ?? '').toLowerCase());
      if (!repository) return { accepted: true };
      const pushes = [{ organizationId: connection.organizationId, repositoryId: repository.id, ref: String(payload.ref ?? '') }];
      if (payload.ref === `refs/heads/${repository.defaultBranch}`) {
        return { accepted: true, pushes, vaultPushes: [{ organizationId: connection.organizationId,
          repositoryId: repository.id, revision: String(payload.after ?? '') }] };
      }
      return { accepted: true, pushes };
    }
    const projectEvents = (await this.failedDefaultBranchWorkflowEvents(event, payload, connection.organizationId));
    if (event === 'workflow_run') {
      const repositoryPayload = payload.repository;
      const repository = (await this.store.listRepositories(connection.organizationId)).find((candidate) =>
        (repositoryPayload?.id && candidate.providerId === String(repositoryPayload.id))
        || `${candidate.owner}/${candidate.name}`.toLowerCase() === String(repositoryPayload?.full_name ?? '').toLowerCase());
      if (repository) (await observeDeploymentWorkflowRun(this.store, repository, payload.workflow_run));
      return { accepted: true, ...(projectEvents.length ? { projectEvents } : {}) };
    }
    if (event === 'pull_request' || event === 'pull_request_review' || event === 'check_run') {
      // The PR lifecycle karmax itself started: correlated back to its task so
      // the timeline shows it and `event` triggers can fire on it. Correlation is
      // by branch name, which anyone can pick — so the task must also belong to
      // the tenant that installed this App, or a `tavya/<id>` branch pushed to
      // any repo would inject events into someone else's task.
      const prEvent = pullRequestWebhookEvent(event, payload);
      if (!prEvent || !(await this.ownsTask(connection.organizationId, prEvent.taskId)))
        return { accepted: true, ...(projectEvents.length ? { projectEvents } : {}) };
      return this.store.transaction(async () => {
        await this.store.lockTask(prEvent.taskId);
        const task = await this.store.getTask(prEvent.taskId);
        const attached = task ? await this.store.listProjectRepositories(task.projectId) : [];
        if (!attached.some(({ repository }) => repository.providerId === String(payload.repository?.id)))
          return { accepted: true, ...(projectEvents.length ? { projectEvents } : {}) };
        const view = task?.lastView;
        if (view) {
          const reconciled = reconcilePullRequestView(view, prEvent.payload);
          if (reconciled !== view) (await this.store.saveView(prEvent.taskId, reconciled));
        }
        const observation = githubPrWebhookObservationKey(prEvent);
        if (observation) {
          const digest = crypto.createHash('sha256').update(observation).digest('hex');
          if (!(await this.store.claimGithubPrObservation(digest)))
            return { accepted: true, ...(projectEvents.length ? { projectEvents } : {}) };
        }
        return { accepted: true, events: [prEvent], ...(projectEvents.length ? { projectEvents } : {}) };
      });
    }
    if (['installation', 'installation_repositories', 'repository'].includes(event)) {
      const repositories = await this.reconcile({ ...connection, provider: 'github' });
      return { accepted: true, reconciled: repositories.length };
    }
    return { accepted: true };
  }

  /**
   * The delivery as a project event in every project the repository is attached
   * to. GitHub's per-object `*_url` API links are dropped (`html_url` stays):
   * they are most of a payload's bytes and a run can rebuild any of them.
   */
  private async inboxEvents(event: string, payload: any, organizationId: string, deliveryId: string): Promise<GithubInboxEvent[]> {
    const repositoryPayload = payload?.repository;
    if (!deliveryId || !repositoryPayload || ['installation', 'installation_repositories'].includes(event)) return [];
    const repository = (await this.store.listRepositories(organizationId)).find((candidate) =>
      (repositoryPayload.id && candidate.providerId === String(repositoryPayload.id))
      || `${candidate.owner}/${candidate.name}`.toLowerCase() === String(repositoryPayload.full_name ?? '').toLowerCase());
    if (!repository) return [];
    const projectIds = await this.store.projectIdsForRepository(repository.id);
    if (!projectIds.length) return [];
    const action = typeof payload.action === 'string' && /^[a-z0-9_-]+$/i.test(payload.action) ? `.${payload.action}` : '';
    // The thread a comment or review belongs to, so whoever follows an issue or
    // pull request hears what is said on it.
    const subject = [payload.issue, payload.pull_request, payload.discussion, payload.release, payload.workflow_run, payload.check_run,
      payload.deployment_status, payload.comment, repositoryPayload].map((object) => object?.html_url).find((url) => typeof url === 'string');
    const slug = this.options.appSlug;
    const origin = slug && payload.sender?.type === 'Bot' && payload.sender?.login === `${slug}[bot]` ? 'self' as const : 'external' as const;
    const { installation: _installation, ...rest } = payload;
    const compact = boundEventPayload(withoutApiLinks(rest) as Record<string, unknown>);
    return projectIds.map((projectId) => ({ organizationId, projectId, type: `github.${event}${action}`, key: deliveryId,
      ...(subject ? { subject } : {}), payload: compact, origin }));
  }

  /** Only same-repository pushes prove a failure on the merged default branch. */
  private async failedDefaultBranchWorkflowEvents(event: string, payload: any,
    organizationId: string): Promise<GithubProjectWebhookEvent[]> {
    if (event !== 'workflow_run' || payload.action !== 'completed') return [];
    const workflowRun = payload.workflow_run;
    const repositoryId = payload.repository?.id;
    const name = String(workflowRun?.name ?? '');
    // The release workflows never run on a push: Deploy follows CI, Promote and
    // the checks follow a schedule or a dispatch. On the default branch
    // those run the default branch's own workflow file, so they are as trusted.
    const trustedEvent = workflowRun?.event === 'push'
      || (RELEASE_WORKFLOWS.has(name) && RELEASE_WORKFLOW_EVENTS.has(String(workflowRun?.event ?? '')));
    if (!repositoryId || !trustedEvent || workflowRun.head_repository?.id !== repositoryId) return [];
    const repository = (await this.store.listRepositories(organizationId)).find((candidate) =>
      candidate.providerId === String(repositoryId));
    if (!repository) return [];
    const failed = new Set(['action_required', 'failure', 'stale', 'startup_failure', 'timed_out']);
    const conclusion = String(workflowRun.conclusion ?? '').toLowerCase();
    const branch = String(workflowRun.head_branch ?? '');
    if (!failed.has(conclusion) || branch !== repository.defaultBranch) return [];
    const url = String(workflowRun.html_url ?? '');
    const runId = Number(workflowRun.id);
    if (!Number.isSafeInteger(runId) || runId <= 0) return [];
    const headSha = String(workflowRun.head_sha ?? '');
    const headRefs: string[] = (Array.isArray(workflowRun.pull_requests) ? workflowRun.pull_requests : [])
      .map((pr: any) => String(pr?.head?.ref ?? ''));
    // A head label is `owner:branch`; a ref is the bare branch.
    const originatingTaskId = headRefs.map((ref) => taskIdOfBranch(ref.slice(ref.indexOf(':') + 1)))
      .find((id) => id && /^task_[A-Za-z0-9_-]+$/.test(id));
    const attempt = Math.max(1, Number(workflowRun?.run_attempt ?? 1) || 1);
    // A failed deploy is never retried behind anyone's back: rerunning it would
    // take production through a second rollback if the failure is real.
    if (!DEPLOYING_WORKFLOWS.has(name) && await this.workflowFailureSettlesItself(repository, { runId, attempt, conclusion,
      headSha, branch, workflowId: Number(workflowRun.workflow_id ?? 0) || 0, runNumber: Number(workflowRun.run_number ?? 0) || 0 }))
      return [];
    const base = {
      repository: `${repository.owner}/${repository.name}`,
      repositoryId: repository.id,
      workflow: String(workflowRun.name ?? 'GitHub workflow'),
      runId,
      attempt,
      conclusion,
      headSha,
      branch,
      url,
      source: event as 'workflow_run' | 'check_run',
      ...(originatingTaskId ? { originatingTaskId } : {}),
    };
    return (await this.store.projectIdsForRepository(repository.id)).map((projectId) => ({
      projectId, type: 'github.workflow.failed' as const, payload: base,
    }));
  }

  /**
   * Whether GitHub will settle this default-branch failure without a recovery
   * task. A branch's state is what needs repair, not each commit's: a newer
   * run of the same workflow on a later commit decides instead (its own
   * failure arrives here in turn). A first attempt that failed in its jobs gets
   * one rerun of the failed jobs; a flaky test passes it, and a real failure
   * comes back as attempt 2. The rerun belongs to GitHub's run, not to an
   * organization: every organization on the installation hears the same
   * delivery at once, so one claim per run asks GitHub once and the others take
   * its verdict. A request that fails may still have a rerun behind it (GitHub
   * took it and the answer was lost), so the run itself decides. Unknowns (no
   * Actions access, an API error, no rerun) answer false, so an unclassifiable
   * failure still gets a task.
   */
  private async workflowFailureSettlesItself(repository: Repository, run: {
    runId: number; attempt: number; conclusion: string; headSha: string; branch: string;
    workflowId: number; runNumber: number;
  }): Promise<boolean> {
    let actions: GithubActionsApi;
    try { actions = await this.actions(repository); } catch { return false; }
    const slug = `${repository.owner}/${repository.name}`;
    if (run.workflowId > 0 && run.runNumber > 0) {
      try {
        const listed = await actions.listRuns(slug, { workflow: run.workflowId, branch: run.branch,
          event: 'push', perPage: 20 });
        if (listed.runs.some((other) => other.workflowId === run.workflowId
          && other.runNumber > run.runNumber && other.headSha !== run.headSha)) return true;
      } catch { /* cannot tell; judge this run on its own */ }
    }
    if (run.attempt !== 1 || !['failure', 'timed_out'].includes(run.conclusion)) return false;
    // One rerun per GitHub run, however many deliveries and organizations
    // describe it. Keyed by organization, each asked at once; GitHub took one,
    // refused the rest, and still showed attempt 1 to the refused, which opened
    // a repair task beside a rerun that passed (Production check 48370363385).
    const key = `github:workflow-rerun:${repository.provider}:${repository.providerId ?? repository.id}:${run.runId}`;
    if (!(await this.store.kvClaim(key, `pending:${Date.now()}`))) {
      // Another delivery or organization is asking: take its answer when it has one.
      for (let wait = 0; ; wait++) {
        const state = (await this.store.kvGet(key)) ?? '';
        if (state === 'requested') return true;
        if (!state.startsWith('pending:')) return false;
        // A claim abandoned by a crash before the request stops holding the run.
        if (Date.now() - Number(state.slice('pending:'.length)) >= 10 * 60_000) return false;
        if (wait >= 30) return true;
        await this.sleep(500);
      }
    }
    const rerunning = await actions.rerun(slug, run.runId, true).then(() => true,
      () => actions.getRun(slug, run.runId).then((current) => current.attempt > run.attempt, () => false));
    await this.store.kvSet(key, rerunning ? 'requested' : 'refused');
    return rerunning;
  }

  /** Is `taskId` a live task of the organization that installed the App? */
  private async ownsTask(organizationId: string, taskId: string): Promise<boolean> {
    const task = (await this.store.getTask(taskId));
    const project = task ? (await this.store.getProject(task.projectId)) : undefined;
    return project?.organizationId === organizationId;
  }

  /**
   * Mint (or reuse) an installation token.
   *
   * Three things this deliberately gets right:
   *  - the SUSPENDED check runs before the cache read, so a connection suspended
   *    while a valid token was cached stops working immediately rather than
   *    keeping GitHub access for up to an hour;
   *  - a malformed `expires_at` yields `NaN`, and every `NaN > x` comparison is
   *    false — so the cache silently never hit and karmax minted a fresh token on
   *    every single call. An unparseable expiry now falls back to GitHub's
   *    documented one-hour lifetime (minus the same safety margin);
   *  - concurrent callers share ONE in-flight mint instead of racing N of them
   *    (each mint invalidates nothing, but N round trips per burst is pure waste
   *    and counts against the App's rate limit).
   */
  async installationToken(connection: GitConnection, repositoryIds?: string[]): Promise<string> {
    if (connection.suspendedAt) throw new Error('GitHub App installation is suspended');
    if (repositoryIds && (!repositoryIds.length || repositoryIds.some((id) => !/^\d+$/.test(id)
      || !Number.isSafeInteger(Number(id)) || Number(id) <= 0))) throw new Error('invalid GitHub repository scope');
    const ids = repositoryIds ? [...new Set(repositoryIds.map(Number))].sort((a, b) => a - b) : undefined;
    const cacheKey = ids ? `${connection.id}:${ids.join(',')}` : connection.id;
    const cached = this.tokenCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
    const inFlight = this.tokenMints.get(cacheKey);
    if (inFlight) return inFlight;
    const mint = this.appRequest<{ token: string; expires_at: string }>(
      `/app/installations/${encodeURIComponent(connection.installationId)}/access_tokens`,
      { method: 'POST', ...(ids ? { body: JSON.stringify({ repository_ids: ids }) } : {}) },
    ).then((created) => {
      const parsed = Date.parse(created.expires_at ?? '');
      const expiresAt = Number.isFinite(parsed) ? parsed : Date.now() + 3600_000;
      if (this.tokenMints.get(cacheKey) === mint) this.tokenCache.set(cacheKey, { token: created.token, expiresAt });
      labelGithubToken(created.token, connection.accountLogin || `installation-${connection.installationId}`);
      return created.token;
    }).finally(() => { if (this.tokenMints.get(cacheKey) === mint) this.tokenMints.delete(cacheKey); });
    this.tokenMints.set(cacheKey, mint);
    return mint;
  }

  /** An installation's REST rate limit. Reading it does not count against the
   * limit, and the token comes from the same cache every other call uses. */
  async rateLimit(connection: GitConnection, signal?: AbortSignal): Promise<{ limit: number; remaining: number; resetAt: number }> {
    const body = await this.request<{ resources?: { core?: { limit?: number; remaining?: number; reset?: number } } }>(
      '/rate_limit', await this.installationToken(connection), signal ? { signal } : {});
    const core = body?.resources?.core;
    if (!core || !Number.isFinite(core.limit) || !Number.isFinite(core.remaining)) throw new Error('GitHub returned no rate limit');
    return { limit: Number(core.limit), remaining: Number(core.remaining), resetAt: Number(core.reset ?? 0) * 1000 };
  }

  private clearInstallationTokens(connectionId: string): void {
    for (const cache of [this.tokenCache, this.tokenMints]) {
      for (const key of cache.keys()) if (key === connectionId || key.startsWith(`${connectionId}:`)) cache.delete(key);
    }
  }

  /** Drop a token minted before an installation-permission upgrade. Calls are
   * deliberately rate-limited: a held landing task polls while the human is on
   * GitHub's approval screen, and token minting must not follow that poll rate. */
  invalidateInstallationToken(connectionId: string, cooldownMs = 60_000): boolean {
    const now = Date.now();
    const last = this.tokenInvalidatedAt.get(connectionId) ?? 0;
    if (now - last < cooldownMs) return false;
    this.tokenInvalidatedAt.set(connectionId, now);
    this.clearInstallationTokens(connectionId);
    return true;
  }

  /** The organization's enrollment of the repository scopes the broker's host
   * mirror: tenants that enrolled the same repository never share objects. */
  async brokerCredentials(repository: Repository): Promise<{ httpsToken: string; env: Record<string, string>; mirrorScope: string }> {
    if (!repository.gitConnectionId) throw new Error('repository has no GitHub App connection');
    const connection = (await this.store.getGitConnection(repository.gitConnectionId));
    if (!connection || connection.organizationId !== repository.organizationId) throw new Error('repository GitHub App connection is missing');
    const token = await this.installationToken(connection, [repository.providerId ?? '']);
    return { httpsToken: token, env: { GH_TOKEN: token }, mirrorScope: repository.id };
  }

  /** A token for one repository with only `contents` read or write: what
   * `tavya git-credential` hands Git on a member's machine when the
   * organization allows it. Cached like other tokens, per access. */
  async repositoryCredential(repository: Repository, access: 'read' | 'write'): Promise<{ token: string; expiresAt: number }> {
    if (!repository.gitConnectionId) throw new Error('repository has no GitHub App connection');
    const connection = (await this.store.getGitConnection(repository.gitConnectionId));
    if (!connection || connection.organizationId !== repository.organizationId) throw new Error('repository GitHub App connection is missing');
    if (connection.suspendedAt) throw new Error('GitHub App installation is suspended');
    if (!/^\d+$/.test(repository.providerId ?? '')) throw new Error('invalid GitHub repository scope');
    const cacheKey = `${connection.id}:${repository.providerId}:contents-${access}`;
    const cached = this.tokenCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now() + 5 * 60_000) return cached;
    const created = await this.appRequest<{ token: string; expires_at: string }>(
      `/app/installations/${encodeURIComponent(connection.installationId)}/access_tokens`,
      { method: 'POST', body: JSON.stringify({ repository_ids: [Number(repository.providerId)], permissions: { contents: access, metadata: 'read' } }) });
    const parsed = Date.parse(created.expires_at ?? '');
    const value = { token: created.token, expiresAt: Number.isFinite(parsed) ? parsed : Date.now() + 3600_000 };
    this.tokenCache.set(cacheKey, value);
    return value;
  }

  /** The token tavya's Git gateway sends GitHub for one repository
   * (src/gateway/github-git-gateway.ts): `contents` read or write, and for a
   * write `workflows` too, so a push may change `.github/workflows` as any
   * push may. It stays on this server; worlds never see it. An installation
   * that has not granted `workflows` gets a token without it. */
  async gatewayToken(repository: Repository, access: 'read' | 'write'): Promise<{ token: string; expiresAt: number }> {
    if (!repository.gitConnectionId) throw new Error('repository has no GitHub App connection');
    const connection = (await this.store.getGitConnection(repository.gitConnectionId));
    if (!connection || connection.organizationId !== repository.organizationId) throw new Error('repository GitHub App connection is missing');
    if (connection.suspendedAt) throw new Error('GitHub App installation is suspended');
    if (!/^\d+$/.test(repository.providerId ?? '')) throw new Error('invalid GitHub repository scope');
    const cacheKey = `${connection.id}:${repository.providerId}:gateway-${access}`;
    const cached = this.tokenCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now() + 5 * 60_000) return cached;
    const mint = (permissions: Record<string, string>) => this.appRequest<{ token: string; expires_at: string }>(
      `/app/installations/${encodeURIComponent(connection.installationId)}/access_tokens`,
      { method: 'POST', body: JSON.stringify({ repository_ids: [Number(repository.providerId)], permissions }) });
    const basic = { contents: access, metadata: 'read' };
    const created = access === 'write'
      ? await mint({ ...basic, workflows: 'write' }).catch((error) => /GitHub API 422/.test(String(error)) ? mint(basic) : Promise.reject(error))
      : await mint(basic);
    const parsed = Date.parse(created.expires_at ?? '');
    const value = { token: created.token, expiresAt: Number.isFinite(parsed) ? parsed : Date.now() + 3600_000 };
    labelGithubToken(created.token, `${repository.owner}/${repository.name}`);
    this.tokenCache.set(cacheKey, value);
    return value;
  }

  /** One REST call for the `github` tool (src/platform/github-rest.ts), as the
   * installation with a token for this repository only. GitHub's status and
   * body come back as they are: the caller decided the call was allowed. */
  async repositoryCall(repository: Repository, method: string, pathname: string, body?: unknown): Promise<{ status: number; body: unknown }> {
    const connection = await this.repositoryConnection(repository);
    const token = await this.installationToken(connection, [repository.providerId ?? '']);
    const response = await this.fetcher(`${this.apiBase}${pathname}`, { method, signal: AbortSignal.timeout(60_000), headers: {
      accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined || method === 'GET' ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    let parsed: unknown = text;
    try { parsed = text ? JSON.parse(text) : null; } catch {}
    return { status: response.status, body: parsed };
  }

  /** Stream a release asset to uploads.github.com: nothing is held in memory. */
  async uploadReleaseAsset(repository: Repository, releaseId: number, name: string, label: string | undefined,
    body: NodeJS.ReadableStream, size: number, contentType: string): Promise<{ status: number; body: unknown }> {
    const connection = await this.repositoryConnection(repository);
    const token = await this.installationToken(connection, [repository.providerId ?? '']);
    const base = (process.env.KARMAX_GITHUB_UPLOADS_URL ?? 'https://uploads.github.com').replace(/\/$/, '');
    const url = new URL(`${base}/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}/releases/${releaseId}/assets`);
    url.searchParams.set('name', name);
    if (label) url.searchParams.set('label', label);
    const transport = url.protocol === 'https:' ? await import('node:https') : await import('node:http');
    return new Promise((resolve, reject) => {
      const request = transport.request(url, { method: 'POST', headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28', 'content-type': contentType, 'content-length': String(size) } }, (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => { if (chunks.reduce((sum, each) => sum + each.length, 0) < 1 << 20) chunks.push(chunk); });
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: unknown = text;
          try { parsed = text ? JSON.parse(text) : null; } catch {}
          resolve({ status: response.statusCode ?? 502, body: parsed });
        });
        response.on('error', reject);
      });
      request.on('error', reject);
      (body as NodeJS.ReadableStream & { on(event: 'error', listener: (error: Error) => void): unknown }).on('error', (error: Error) => request.destroy(error));
      body.pipe(request);
    });
  }

  private async repositoryConnection(repository: Repository): Promise<GitConnection> {
    if (!repository.gitConnectionId) throw new Error('repository has no GitHub App connection');
    const connection = await this.store.getGitConnection(repository.gitConnectionId);
    if (!connection || connection.organizationId !== repository.organizationId) throw new Error('repository GitHub App connection is missing');
    return connection;
  }

  /** Repository-bound Actions client. Tokens remain inside this service and a
   * 401 forces the cached installation token to be minted again once. */
  async actions(repository: Repository): Promise<GithubActionsApi> {
    if (!repository.gitConnectionId) throw new Error('repository has no GitHub App connection');
    const connection = (await this.store.getGitConnection(repository.gitConnectionId));
    if (!connection || connection.organizationId !== repository.organizationId) throw new Error('repository GitHub App connection is missing');
    return new GithubActionsApi(async (options) => {
      if (options?.forceRefresh) {
        this.tokenCache.delete(`${connection.id}:${repository.providerId}`);
        this.tokenMints.delete(`${connection.id}:${repository.providerId}`);
      }
      return this.installationToken(connection, [repository.providerId ?? '']);
    }, { apiBase: this.apiBase, fetch: this.fetcher });
  }

  /** The repository a fork was made from. The installation list says only
   * that a repository is a fork; the repository itself names its parent. A
   * failed lookup leaves the fork an ordinary repository until the next
   * reconcile. */
  private async forkUpstream(item: GitHubRepositoryPayload, token: string): Promise<RepositoryUpstream | undefined> {
    try {
      const detail = await this.request<{ parent?: GitHubRepositoryPayload }>(
        `/repos/${encodeURIComponent(item.owner.login)}/${encodeURIComponent(item.name)}`, token);
      const parent = detail?.parent;
      if (!parent?.owner?.login || !parent.name || !parent.default_branch) return undefined;
      return { owner: parent.owner.login, name: parent.name, defaultBranch: parent.default_branch, private: Boolean(parent.private) };
    } catch { return undefined; }
  }

  /** Check that a personal token belongs to the connected GitHub account and
   * can open pull requests on repositories the person does not own: a classic
   * token with `public_repo` or `repo`. GitHub's fine-grained tokens cannot
   * contribute to repositories whose owner the person is not a member of. */
  async verifyPersonalToken(accountId: string, token: string): Promise<void> {
    const response = await this.fetcher(`${this.apiBase}/user`, { signal: AbortSignal.timeout(30_000), headers: {
      accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28',
    } });
    if (!response.ok) throw new Error(`GitHub did not accept this token (${response.status})`);
    const user = await response.json() as { id?: number | string; login?: string };
    if (String(user.id) !== accountId) throw new Error(`This token belongs to ${user.login ?? 'another account'}, not this GitHub account`);
    const scopes = (response.headers.get('x-oauth-scopes') ?? '').split(',').map((scope) => scope.trim());
    if (!scopes.includes('public_repo') && !scopes.includes('repo'))
      throw new Error('Use a classic token with the public_repo scope');
  }

  /** Bring a fork's branch up to date with its upstream before a task branches
   * off it, as GitHub's "Sync fork" does: a fast-forward when the fork has no
   * commits of its own, else a merge. A conflict leaves the branch as it is. */
  async syncFork(repository: Repository, branch: string): Promise<{ synced: boolean; detail: string }> {
    if (!repository.upstream) return { synced: false, detail: 'not a fork' };
    if (!repository.gitConnectionId) throw new Error('repository has no GitHub App connection');
    const connection = (await this.store.getGitConnection(repository.gitConnectionId));
    if (!connection || connection.organizationId !== repository.organizationId) throw new Error('repository GitHub App connection is missing');
    const token = await this.installationToken(connection, [repository.providerId ?? '']);
    try {
      const result = await this.request<{ merge_type?: string; message?: string }>(
        `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}/merge-upstream`, token,
        { method: 'POST', body: JSON.stringify({ branch }) });
      return { synced: true, detail: result?.message ?? result?.merge_type ?? 'synced' };
    } catch (error) {
      return { synced: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Who can reach a repository directly and how: its owner, collaborators and
   * (for an organization's repository) members through their teams or base role. */
  async repositoryCollaborators(repository: Repository): Promise<GitHubRepositoryCollaborator[]> {
    const token = await this.repositoryAdminToken(repository);
    const found: GitHubRepositoryCollaborator[] = [];
    for (let page = 1; page <= 20; page++) {
      const batch = await this.request<Array<{ login?: string; permissions?: Record<string, boolean> }>>(
        `${repositoryPath(repository)}/collaborators?affiliation=all&per_page=100&page=${page}`, token);
      for (const item of batch ?? []) {
        const role = [...GITHUB_REPOSITORY_ROLES].reverse().find((candidate) => item.permissions?.[candidate]);
        if (item.login && role) found.push({ login: item.login, role });
      }
      if ((batch ?? []).length < 100) break;
    }
    return found;
  }

  async repositoryInvitations(repository: Repository): Promise<GitHubRepositoryInvitation[]> {
    const token = await this.repositoryAdminToken(repository);
    const found: GitHubRepositoryInvitation[] = [];
    for (let page = 1; page <= 20; page++) {
      const batch = await this.request<Array<{ id?: number; invitee?: { login?: string } | null; permissions?: string; expired?: boolean }>>(
        `${repositoryPath(repository)}/invitations?per_page=100&page=${page}`, token);
      for (const item of batch ?? []) {
        const role = INVITATION_ROLES[String(item.permissions)];
        if (Number.isSafeInteger(item.id) && item.invitee?.login && role)
          found.push({ id: item.id!, login: item.invitee.login, role, ...(item.expired ? { expired: true } : {}) });
      }
      if ((batch ?? []).length < 100) break;
    }
    return found;
  }

  /** Add (or change the role of) a collaborator through the installation, which
   * needs the App's Repository administration permission. GitHub answers a new
   * collaborator with an invitation; an existing one is changed in place. */
  async addRepositoryCollaborator(repository: Repository, login: string, role: GitHubRepositoryRole): Promise<{ invitationId?: number }> {
    const created = await this.request<{ id?: number } | undefined>(
      `${repositoryPath(repository)}/collaborators/${encodeURIComponent(githubLogin(login))}`,
      await this.repositoryAdminToken(repository), { method: 'PUT', body: JSON.stringify({ permission: role }) });
    return Number.isSafeInteger(created?.id) ? { invitationId: created!.id } : {};
  }

  /** Accept a repository invitation as the invited person, through the GitHub
   * account they linked, so they need not find GitHub's e-mail first. */
  async acceptRepositoryInvitation(userId: string, accountId: string | undefined, invitationId: number): Promise<void> {
    if (!Number.isSafeInteger(invitationId) || invitationId <= 0) throw new Error('invalid GitHub invitation');
    await this.userRequest(userId, `/user/repository_invitations/${invitationId}`, { method: 'PATCH' }, accountId);
  }

  /** Accept `login`'s pending invitation to `repository`, if GitHub holds one:
   * someone added them as a collaborator and they never clicked the e-mail.
   * True when there was one to accept.
   *
   * The invitation is found through the installation, not the person: GitHub
   * lists an App user token only invitations to repositories it can already see,
   * which a pending one's never is (video-explainers #4: `/user/repository_invitations`
   * answered [] while `srajma/dam-videos` held theirs). Accepting it by id as them works. */
  async acceptPendingRepositoryInvitation(userId: string, accountId: string | undefined, repository: Repository,
    login: string): Promise<boolean> {
    const invitation = (await this.repositoryInvitations(repository))
      .find((item) => !item.expired && item.login.toLowerCase() === login.toLowerCase());
    if (!invitation) return false;
    await this.acceptRepositoryInvitation(userId, accountId, invitation.id);
    return true;
  }

  /** Remove a collaborator, or withdraw the invitation they have not accepted. */
  async removeRepositoryCollaborator(repository: Repository, login: string, invitationId?: number): Promise<void> {
    const token = await this.repositoryAdminToken(repository);
    if (invitationId !== undefined) {
      await this.request(`${repositoryPath(repository)}/invitations/${invitationId}`, token, { method: 'DELETE' });
      return;
    }
    await this.request(`${repositoryPath(repository)}/collaborators/${encodeURIComponent(githubLogin(login))}`,
      token, { method: 'DELETE' });
  }

  private async repositoryAdminToken(repository: Repository): Promise<string> {
    if (!repository.gitConnectionId) throw new Error('repository has no GitHub App connection');
    const connection = (await this.store.getGitConnection(repository.gitConnectionId));
    if (!connection || connection.organizationId !== repository.organizationId) throw new Error('repository GitHub App connection is missing');
    return this.installationToken(connection, [repository.providerId ?? '']);
  }

  /**
   * Mint a read-only token scoped to one repository for trusted world
   * provisioning. It is deliberately not cached: the caller materializes it
   * only long enough to clone, then removes it before the agent starts.
   */
  async repositoryCloneToken(repository: Repository): Promise<string> {
    return this.repositoryToken(repository);
  }

  /** Mint the least-powerful clone credential for one repository. The sandbox
   * never receives the installation-wide token used by trusted host services. */
  private async repositoryToken(repository: Repository): Promise<string> {
    if (!repository.gitConnectionId) throw new Error('repository has no GitHub App connection');
    const connection = (await this.store.getGitConnection(repository.gitConnectionId));
    if (!connection) throw new Error('repository GitHub App connection is missing');
    if (connection.suspendedAt) throw new Error('GitHub App installation is suspended');
    if (!/^\d+$/.test(repository.providerId ?? ''))
      throw new Error(`repository ${repository.id} has no GitHub repository id`);
    const created = await this.appRequest<{ token: string }>(
      `/app/installations/${encodeURIComponent(connection.installationId)}/access_tokens`,
      { method: 'POST', body: JSON.stringify({
        repository_ids: [Number(repository.providerId)],
        permissions: { contents: 'read' },
      }) },
    );
    if (!created.token) throw new Error('GitHub returned no installation token');
    return created.token;
  }

  /** Create a GitHub repository, add it to a selected-repository App
   * installation, and return the durable record. */
  /**
   * Make a repository in a connected account, then enroll it. A GitHub
   * organization's repository is made as the person when they have GitHub and
   * GitHub lets them (it then names them, and a task's pinned account holds),
   * else by the App's installation, so anyone tavya lets create repositories
   * may, whether or not they belong to that organization on GitHub. A personal account
   * takes repositories only from its owner: GitHub's `POST /user/repos` makes
   * one in the *calling* person's account, so anyone else is refused before
   * GitHub could put it in the wrong account.
   */
  async createRepository(connectionId: string, userId: string, input: {
    name: string; description?: string; private?: boolean; visibility?: 'private' | 'public' | 'internal'; defaultBranch?: string; autoInit?: boolean;
  }, options: { accountId?: string } = {}): Promise<Repository> {
    const connection = (await this.store.getGitConnection(connectionId));
    if (!connection) throw new Error('GitHub connection not found');
    const name = this.repositoryName(input.name);
    // Private unless asked otherwise; `visibility` (internal: an enterprise's organizations) wins over `private`, as on GitHub.
    const visibility = input.visibility ?? (input.private === false ? 'public' : 'private');
    const body = JSON.stringify({ name, description: input.description?.trim().slice(0, 350) || undefined,
      private: visibility === 'private', ...(visibility === 'internal' ? { visibility } : {}), auto_init: input.autoInit !== false });
    if (options.accountId) await this.assertUserAccount(userId, options.accountId);
    const created = await this.makeRepository(connection, userId, name, body, options.accountId);
    return this.enrollRepository(connection, userId, created, emptyDefaultBranch(input), options.accountId);
  }

  /** Whether `userId` may have a repository made in `connection`'s account:
   * any account for a GitHub organization (the installation makes it), only
   * their own for a personal one. */
  async canCreateRepositories(connection: GitConnection, userId: string): Promise<boolean> {
    if (connection.accountType === 'Organization') return true;
    return Boolean(await this.ownAccount(userId, connection.accountLogin));
  }

  /** Who of `candidates` can have a repository made in `connection`'s account
   * as themselves: for an organization, the first with GitHub authorization
   * (undefined: the installation alone); for a personal account, its owner. */
  async repositoryCreator(connection: GitConnection, candidates: string[]): Promise<{ userId?: string } | undefined> {
    for (const candidate of candidates) {
      if (connection.accountType === 'Organization' ? (await this.status(candidate)).userAuthorized
        : await this.ownAccount(candidate, connection.accountLogin)) return { userId: candidate };
    }
    return connection.accountType === 'Organization' ? {} : undefined;
  }

  private async ownAccount(userId: string, login: string): Promise<GitHubUserAccount | undefined> {
    return (await this.listUserAccounts(userId).catch(() => []))
      .find((account) => account.login.toLowerCase() === login.toLowerCase());
  }

  private async makeRepository(connection: GitConnection, userId: string | undefined, name: string, body: string,
    accountId?: string): Promise<GitHubRepositoryPayload> {
    const login = connection.accountLogin;
    if (connection.accountType !== 'Organization') {
      const own = userId ? await this.ownAccount(userId, login) : undefined;
      if (!userId || !own) throw new GitHubRepositoryCreationError(
        `Only ${login} can create repositories in their personal GitHub account. Connect your own GitHub account to this organization to create one there.`, 403);
      try {
        return await this.userRequest<GitHubRepositoryPayload>(userId, '/user/repos', { method: 'POST', body }, accountId ?? own.id);
      } catch (error) { throw repositoryCreationFailure(connection, name, error); }
    }
    const pathname = `/orgs/${encodeURIComponent(login)}/repos`;
    // As the person when they have GitHub (GitHub then names them, and a task's
    // pinned account is honoured); by the installation when they have none, or
    // GitHub refuses them (not a member of that organization).
    if (userId && (await this.status(userId)).userAuthorized) {
      try {
        return await this.userRequest<GitHubRepositoryPayload>(userId, pathname, { method: 'POST', body }, accountId);
      } catch (error) {
        if (!/GitHub API 40[34]/.test(String(error))) throw repositoryCreationFailure(connection, name, error);
      }
    }
    try {
      return await this.request<GitHubRepositoryPayload>(pathname, await this.installationToken(connection), { method: 'POST', body });
    } catch (error) { throw repositoryCreationFailure(connection, name, error); }
  }

  /** Idempotently provision a platform-owned repository. A previous attempt can
   * succeed at GitHub and then be interrupted before the durable record or
   * repository record is saved; retrying must adopt that exact private repository
   * instead of repeatedly failing with GitHub's "name already exists" 422.
   * `userId` is who it is made as (`repositoryCreator`); without one, an
   * organization's installation makes it. */
  async ensureRepository(connectionId: string, userId: string | undefined, input: {
    name: string; description?: string; private?: boolean; defaultBranch?: string; autoInit?: boolean;
  }): Promise<Repository> {
    const connection = (await this.store.getGitConnection(connectionId));
    if (!connection) throw new Error('GitHub connection not found');
    const name = this.repositoryName(input.name);
    const slugPath = `/repos/${encodeURIComponent(connection.accountLogin)}/${encodeURIComponent(name)}`;
    let repository: GitHubRepositoryPayload;
    try {
      repository = userId
        ? await this.userRequest<GitHubRepositoryPayload>(userId, slugPath)
        : await this.request<GitHubRepositoryPayload>(slugPath, await this.installationToken(connection));
      if (repository.archived) throw new Error(`existing GitHub repository ${connection.accountLogin}/${name} is archived`);
      if (input.private !== false && !repository.private)
        throw new Error(`existing GitHub repository ${connection.accountLogin}/${name} must be private`);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('GitHub API 404')) throw error;
      repository = await this.makeRepository(connection, userId, name, JSON.stringify({ name,
        description: input.description?.trim().slice(0, 350) || undefined,
        private: input.private !== false, auto_init: input.autoInit !== false }));
    }
    return this.enrollRepository(connection, userId, repository, emptyDefaultBranch(input));
  }

  private repositoryName(input: string): string {
    const name = input.trim();
    if (!name || name.length > 100 || !/^[A-Za-z0-9._-]+$/.test(name))
      throw new Error('repository name may contain letters, numbers, dots, dashes, and underscores');
    return name;
  }

  /** `defaultBranch`: what an empty repository's first branch will be (see
   * emptyDefaultBranch); otherwise GitHub's own default branch is recorded. */
  private async enrollRepository(connection: GitConnection, userId: string | undefined,
    created: GitHubRepositoryPayload, defaultBranch?: string, accountId?: string): Promise<Repository> {
    // Installation may have been limited to selected repositories. User
    // authorization lets Karmax enroll the repository without sending the
    // operator back through GitHub settings. The PUT is idempotent for selected
    // installations; installations covering every repository may reject it,
    // but their installation token can already see the repository (as it can
    // one it made itself).
    try {
      if (!userId) throw new Error('made by the installation');
      await this.userRequest(userId,
        `/user/installations/${encodeURIComponent(connection.installationId)}/repositories/${encodeURIComponent(String(created.id))}`,
        { method: 'PUT' }, accountId);
    } catch (error) {
      this.tokenCache.delete(connection.id);
      const installationToken = await this.installationToken(connection);
      try {
        await this.request(`/repos/${encodeURIComponent(created.owner.login)}/${encodeURIComponent(created.name)}`,
          installationToken);
      } catch {
        throw error;
      }
    }
    this.tokenCache.delete(connection.id);
    const installationToken = await this.installationToken(connection);
    const repository = (await this.store.upsertRepository({ organizationId: connection.organizationId, provider: 'github',
      providerId: String(created.id), owner: created.owner.login, name: created.name, sshUrl: created.ssh_url,
      defaultBranch: defaultBranch?.trim() || created.default_branch || 'main', private: created.private,
      gitConnectionId: connection.id }));
    await this.removeLegacyDeployKeys(repository, installationToken);
    return repository;
  }

  /** Remove deploy keys left by versions that predate installation-token Git
   * transport. Failure is surfaced so organization deletion can be retried
   * instead of orphaning a write-capable key in GitHub.
   *
   * A SUSPENDED (or deleted) installation is the exception: `installationToken`
   * refuses to mint for one, so minting unconditionally whenever repositories
   * existed made every retry of an organization delete fail identically —
   * permanently blocking deletion, the opposite of what the paragraph above
   * promises. GitHub has already revoked the installation's access in that case,
   * so its deploy keys are inert; skip the remote deletes and still clean up the
   * local broker handles, which are the part karmax actually owns. */
  async disconnectOrganization(organizationId: string): Promise<void> {
    for (const connection of (await this.store.listGitConnections(organizationId))) {
      const repositories = (await this.store.listRepositories(organizationId)).filter((repo) => repo.gitConnectionId === connection.id);
      const hasLegacyKeys = (await __asyncCollections.some(repositories, async (repository) => (await this.store.repositoryDeployKeys(repository.id))));
      const token = hasLegacyKeys && !connection.suspendedAt ? await this.installationToken(connection) : undefined;
      for (const repository of repositories) {
        const keys = (await this.store.repositoryDeployKeys(repository.id));
        if (!keys) continue;
        if (token) {
          await this.deleteDeployKey(repository, keys.cloneKeyId, token);
          await this.deleteDeployKey(repository, keys.writeKeyId, token);
        }
        (await this.broker.deleteHandle(keys.cloneHandle));
        (await this.broker.deleteHandle(keys.writeHandle));
        (await this.store.clearRepositoryDeployKeys(repository.id));
      }
      this.tokenCache.delete(connection.id);
    }
  }

  /** One-way migration away from the two per-repository deploy keys. New
   * connections never create these records; a refresh removes old remote keys,
   * deletes their private material, and clears the compatibility row. */
  private async removeLegacyDeployKeys(repository: Repository, installationToken: string): Promise<void> {
    const keys = (await this.store.repositoryDeployKeys(repository.id));
    if (!keys) return;
    await this.deleteDeployKey(repository, keys.cloneKeyId, installationToken);
    await this.deleteDeployKey(repository, keys.writeKeyId, installationToken);
    (await this.broker.deleteHandle(keys.cloneHandle));
    (await this.broker.deleteHandle(keys.writeHandle));
    (await this.store.clearRepositoryDeployKeys(repository.id));
  }

  private async removeRepository(repository: Repository, installationToken: string): Promise<void> {
    const keys = (await this.store.repositoryDeployKeys(repository.id));
    if (keys) {
      await Promise.all([
        this.deleteDeployKey(repository, keys.cloneKeyId, installationToken),
        this.deleteDeployKey(repository, keys.writeKeyId, installationToken),
      ].map((promise) => promise.catch(() => undefined)));
      (await this.broker.deleteHandle(keys.cloneHandle));
      (await this.broker.deleteHandle(keys.writeHandle));
      (await this.store.clearRepositoryDeployKeys(repository.id));
    }
    (await this.store.deleteRepository(repository.id));
  }

  private async deleteDeployKey(repository: Repository, keyId: string, token: string): Promise<void> {
    await this.request(`/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}/keys/${encodeURIComponent(keyId)}`,
      token, { method: 'DELETE' }).catch((error) => {
        // Retried tenant deletion may encounter a key removed by the first
        // attempt before the local transaction committed.
        if (!(error instanceof Error) || !error.message.includes('GitHub API 404')) throw error;
      });
  }

  /** Small tracked-file inspection path used by hosted onboarding proposals. */
  async fileContents(repository: Repository, filePath: string): Promise<string | undefined> {
    const result = await this.repositoryFile(repository, filePath);
    return result.status === 'present' ? result.content : undefined;
  }

  /** File presence with diagnostic fidelity for deployment monitoring. A raw
   * 404 means absent; permissions, suspension, and API faults must not be
   * flattened into the same answer. */
  async repositoryFileStatus(repository: Repository, filePath: string): Promise<GitHubRepositoryFileStatus> {
    const result = await this.repositoryFile(repository, filePath);
    return result.status === 'present' ? { status: 'present', bytes: Buffer.byteLength(result.content) } : result;
  }

  /** Top-level entry names on the default branch; undefined when unreadable. */
  async rootEntries(repository: Repository): Promise<string[] | undefined> {
    try {
      const value = await this.contents<Array<{ name?: string }>>(repository, '');
      return Array.isArray(value) ? value.map((entry) => String(entry.name ?? '')).filter(Boolean) : undefined;
    } catch { return undefined; }
  }

  private async contents<T>(repository: Repository, filePath: string): Promise<T> {
    if (!repository.gitConnectionId) throw new Error('repository has no GitHub App connection');
    const connection = (await this.store.getGitConnection(repository.gitConnectionId));
    if (!connection) throw new Error('repository GitHub App connection is missing');
    const token = await this.installationToken(connection);
    return this.request<T>(
      `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}/contents/`
      + filePath.split('/').map(encodeURIComponent).join('/'), token);
  }

  private async repositoryFile(repository: Repository, filePath: string): Promise<
    | { status: 'present'; content: string }
    | { status: 'missing' }
    | { status: 'unreadable'; error: string }> {
    try {
      const value = await this.contents<{ content?: string; encoding?: string }>(repository, filePath);
      if (!value.content) return { status: 'unreadable', error: 'GitHub returned the file without content' };
      return { status: 'present', content: Buffer.from(value.content,
        (value.encoding as BufferEncoding) ?? 'base64').toString('utf8') };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return /GitHub API 404\b/.test(message) ? { status: 'missing' } : { status: 'unreadable', error: message };
    }
  }

  private async appJwt(): Promise<string> {
    if (!await this.configured()) throw new Error('GitHub App is not configured');
    const now = Math.floor(Date.now() / 1000);
    const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = base64url(JSON.stringify({ iat: now - 60, exp: now + 9 * 60, iss: this.options.appId }));
    const privateKey = await this.broker.resolve(GITHUB_APP_PRIVATE_KEY_HANDLE, { caps: [`use-credential:${GITHUB_APP_PRIVATE_KEY_HANDLE}`] });
    const signature = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString('base64url');
    return `${header}.${payload}.${signature}`;
  }

  private async appRequest<T>(pathname: string, init: RequestInit = {}): Promise<T> {
    const jwt = await this.appJwt();
    labelGithubToken(jwt, 'app');
    return this.request(pathname, jwt, init);
  }

  /** Injectable so tests do not actually wait out a rate-limit backoff. */
  private sleep(ms: number): Promise<void> {
    return this.options.sleep ? this.options.sleep(ms) : new Promise((r) => setTimeout(r, ms));
  }

  /**
   * One GitHub API call, with the two retries the API's own contract asks for.
   *
   * Neither existed before: a secondary rate limit (403/429 with `retry-after`, or
   * a primary limit with `x-ratelimit-remaining: 0` and `x-ratelimit-reset`) was
   * turned straight into an exception, and a transient 5xx failed the whole
   * reconcile/PR operation. Both are explicitly retryable, and GitHub tells us
   * exactly how long to wait — honouring that is politer AND more reliable than
   * failing and being redelivered.
   *
   * Deliberately bounded and conservative: at most `MAX_REQUEST_RETRIES` attempts,
   * each wait capped at `MAX_RETRY_WAIT_MS`, and only for conditions that cannot
   * duplicate a side effect — rate limits (rejected before execution) on any
   * method, and 5xx only on `RETRYABLE_5XX_METHODS`. A 5xx on a POST/PATCH is
   * raised, because GitHub may have applied it; so is a 4xx that is not a rate
   * limit. An ambient `retryDeadline` (the webhook path) can cut the budget short.
   */
  private async request<T = unknown>(pathname: string, token: string, init: RequestInit = {}): Promise<T> {
    const method = (init.method ?? 'GET').toUpperCase();
    for (let attempt = 0; ; attempt++) {
      const timeout = AbortSignal.timeout(30_000);
      const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
      const response = await this.fetcher(`${this.apiBase}${pathname}`, { ...init, signal, headers: {
        accept: 'application/vnd.github+json', authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28', 'content-type': 'application/json', ...(init.headers ?? {}),
      } });
      if (response.ok) {
        if (response.status === 204) return undefined as T;
        return await response.json() as T;
      }
      let waitMs = attempt < MAX_REQUEST_RETRIES ? retryDelayMs(response, attempt, method) : undefined;
      const deadline = retryDeadline.getStore();
      if (waitMs !== undefined && deadline !== undefined && Date.now() + waitMs > deadline) waitMs = undefined;
      if (waitMs === undefined) throw new Error(`GitHub API ${response.status}: ${(await response.text()).slice(0, 500)}`);
      await this.sleep(waitMs);
    }
  }

  private async saveUserToken(userId: string, accountId: string, value: any): Promise<void> {
    await this.saveTokenHandle(githubUserTokenHandle(userId, accountId), value, userId);
  }

  private async saveTokenHandle(handle: string, value: any, userId: string): Promise<void> {
    (await this.broker.registerHandle(handle, this.tokenRecord(value), userScope(userId)));
  }

  private tokenRecord(value: any): string {
    const now = Date.now();
    return JSON.stringify({
      accessToken: String(value.access_token),
      expiresAt: value.expires_in ? now + Number(value.expires_in) * 1000 : undefined,
      refreshToken: value.refresh_token ? String(value.refresh_token) : undefined,
      refreshExpiresAt: value.refresh_token_expires_in ? now + Number(value.refresh_token_expires_in) * 1000 : undefined,
    });
  }

  private async resolvedUserToken(handle: string): Promise<{ raw: string; value: {
    accessToken: string; expiresAt?: number; refreshToken?: string; refreshExpiresAt?: number;
  } } | undefined> {
    if (!await this.broker.hasHandle(handle)) return undefined;
    const raw = await this.broker.resolve(handle, { caps: [`use-credential:${handle}`] });
    return { raw, value: JSON.parse(raw) };
  }

  /** Delete only the credential whose refresh attempt failed. A different
   * process may already have rotated the single-use chain and stored its new
   * token while this request was in flight. */
  private async deleteUserTokenIfUnchanged(handle: string, observed: string): Promise<boolean> {
    return this.broker.deleteHandleIfUnchanged(handle, observed);
  }

  private async replacementUserToken(handle: string, observed: string): Promise<string | undefined> {
    const current = await this.resolvedUserToken(handle);
    return current && current.raw !== observed && current.value.accessToken
      ? current.value.accessToken
      : undefined;
  }

  private refreshFailureSummary(code: GitHubUserAuthorizationFailureCode, providerError?: string): string {
    if (code === 'refresh_token_missing')
      return 'The GitHub access token expired without a refresh token. Reconnect GitHub.';
    if (code === 'refresh_token_expired')
      return 'The GitHub refresh token reached its recorded expiry. Reconnect GitHub.';
    if (code === 'refresh_request_failed')
      return `GitHub token refresh could not complete${providerError ? ` (${providerError})` : ''}. The stored connection was preserved.`;
    return `GitHub rejected the refresh token${providerError ? ` (${providerError})` : ''}. Reconnect GitHub.`;
  }

  private safeOauthError(value: unknown): string | undefined {
    const candidate = typeof value === 'string' ? value.trim() : '';
    return /^[a-z][a-z0-9_.-]{0,63}$/i.test(candidate) ? candidate : undefined;
  }

  private async refreshUserAccessToken(userId: string, accountId: string | undefined, handle: string,
    forceRefresh: boolean): Promise<string> {
    const resolved = await this.resolvedUserToken(handle);
    if (!resolved) throw new Error('Connect GitHub on your profile, then try again.');
    const { raw: observed, value: stored } = resolved;
    if (!forceRefresh && (!stored.expiresAt || stored.expiresAt > Date.now() + 60_000)) return stored.accessToken;

    const unusable = !stored.refreshToken
      ? 'refresh_token_missing' as const
      : stored.refreshExpiresAt && stored.refreshExpiresAt <= Date.now()
        ? 'refresh_token_expired' as const
        : undefined;
    if (unusable) {
      const replacement = await this.replacementUserToken(handle, observed);
      if (replacement) {
        (await this.recordRefreshContentionRecovery(userId, accountId));
        return replacement;
      }
      const deleted = await this.deleteUserTokenIfUnchanged(handle, observed);
      if (!deleted) {
        const raced = await this.replacementUserToken(handle, observed);
        if (raced) {
          (await this.recordRefreshContentionRecovery(userId, accountId));
          return raced;
        }
      }
      const failure = (await this.recordUserAuthorizationFailure(userId, accountId, {
        code: unusable,
        summary: this.refreshFailureSummary(unusable),
        disconnected: deleted || !await this.broker.hasHandle(handle),
      }));
      throw new Error(`${failure.summary} [${failure.code}]`);
    }

    if (!this.options.clientId) throw new Error('GitHub App client id is missing');
    const clientSecret = await this.broker.resolve(GITHUB_APP_CLIENT_SECRET_HANDLE,
      { caps: [`use-credential:${GITHUB_APP_CLIENT_SECRET_HANDLE}`] });
    let value: any;
    try {
      value = await this.oauthToken({ client_id: this.options.clientId, client_secret: clientSecret,
        grant_type: 'refresh_token', refresh_token: stored.refreshToken! });
    } catch (error) {
      const status = error instanceof Error ? error.message.match(/GitHub OAuth failed \((\d{3})\)/)?.[1] : undefined;
      const providerError = status ? `http_${status}` : 'request_failed';
      const failure = (await this.recordUserAuthorizationFailure(userId, accountId, {
        code: 'refresh_request_failed',
        summary: this.refreshFailureSummary('refresh_request_failed', providerError),
        disconnected: false,
        providerError,
      }));
      throw new Error(`${failure.summary} [${failure.code}]`);
    }
    if (!value.access_token) {
      const providerError = this.safeOauthError(value.error);
      const replacement = await this.replacementUserToken(handle, observed);
      if (replacement) {
        (await this.recordRefreshContentionRecovery(userId, accountId, providerError));
        return replacement;
      }
      const deleted = await this.deleteUserTokenIfUnchanged(handle, observed);
      if (!deleted) {
        const raced = await this.replacementUserToken(handle, observed);
        if (raced) {
          (await this.recordRefreshContentionRecovery(userId, accountId, providerError));
          return raced;
        }
      }
      const failure = (await this.recordUserAuthorizationFailure(userId, accountId, {
        code: 'refresh_rejected',
        summary: this.refreshFailureSummary('refresh_rejected', providerError),
        disconnected: deleted || !await this.broker.hasHandle(handle),
        ...(providerError ? { providerError } : {}),
      }));
      throw new Error(`${failure.summary} [${failure.code}]`);
    }
    // A compare-and-set: a sign-in that landed meanwhile is newer than this refresh.
    const saved = await this.store.transaction(async () => {
      await this.store.lock(`account:${userId}`);
      await this.assertUserOpen(userId);
      return this.broker.replaceHandleIfUnchanged(handle, observed, this.tokenRecord(value), userScope(userId));
    });
    if (!saved) {
      const replacement = await this.replacementUserToken(handle, observed);
      if (replacement) return replacement;
      throw new Error('The GitHub connection changed while its token was being refreshed. Retry.');
    }
    (await this.clearUserAuthorizationFailure(userId, accountId));
    (await this.store.appendAudit({
      principalId: `user:${userId}`,
      action: 'github.user-authorization.refreshed',
      scopeKey: `user:${userId}`,
      detail: { ...(accountId ? { accountId } : {}) },
    }));
    return String(value.access_token);
  }

  /** Resolve the signed-in person's refreshable GitHub authorization for
   * user-attributed work (repository creation, pull requests, comments). This
   * is intentionally distinct from installationToken(): GitHub records actions
   * made with this token as the person, not as the organization App. Concurrent
   * callers share one refresh because GitHub refresh tokens are single-use. */
  async userAccessToken(userId: string, opts: { forceRefresh?: boolean; accountId?: string } = {}): Promise<string> {
    await this.assertUserOpen(userId);
    const accountId = opts.accountId ?? (await this.activeUserAccountId(userId));
    const handle = accountId ? githubUserTokenHandle(userId, accountId) : legacyGithubUserTokenHandle(userId);
    const resolved = await this.resolvedUserToken(handle);
    if (!resolved) throw new Error('Connect GitHub on your profile, then try again.');
    if (!opts.forceRefresh && (!resolved.value.expiresAt || resolved.value.expiresAt > Date.now() + 60_000))
      return resolved.value.accessToken;
    const inFlight = this.userTokenRefreshes.get(handle);
    if (inFlight) return inFlight;
    // Across processes, one refresh at a time (refresh-lease.ts): a refresh
    // another one completed while this waited is taken, not repeated.
    const replaced = async () => {
      const now = await this.resolvedUserToken(handle);
      return now && now.raw !== resolved.raw && now.value.accessToken
        && (!now.value.expiresAt || now.value.expiresAt > Date.now() + 60_000) ? { value: now.value.accessToken } : undefined;
    };
    const refresh = this.leases.hold(handle, async () => (await replaced())?.value
      ?? this.refreshUserAccessToken(userId, accountId, handle, opts.forceRefresh === true), replaced)
      .finally(() => this.userTokenRefreshes.delete(handle));
    this.userTokenRefreshes.set(handle, refresh);
    return refresh;
  }

  private async assertUserOpen(userId: string): Promise<void> {
    if (await this.store.kvGet(`account-closed:${userId}`)) throw new Error('account is closed');
  }

  /** A user-token GitHub request that self-heals a server-side invalidation: on a
   * 401 it forces a token refresh once and retries, so a token karmax's own clock
   * still trusts (but GitHub has revoked) recovers instead of failing the caller. */
  private async userRequest<T = unknown>(userId: string, pathname: string, init: RequestInit = {}, accountId?: string): Promise<T> {
    try {
      return await this.request<T>(pathname, await this.userAccessToken(userId, { accountId }), init);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('GitHub API 401')) throw error;
      return await this.request<T>(pathname, await this.userAccessToken(userId, { forceRefresh: true, accountId }), init);
    }
  }

  /** Move the pre-multi-account authorization into the account-addressed vault
   * namespace after discovering its stable GitHub id. This is lazy so boot never
   * depends on GitHub being reachable. */
  private async migrateLegacyUserAuthorization(userId: string): Promise<void> {
    const legacy = legacyGithubUserTokenHandle(userId);
    if (!await this.broker.hasHandle(legacy)) return;
    const identity = await this.userIdentity(userId);
    const stored = await this.broker.resolve(legacy, { caps: [`use-credential:${legacy}`] });
    (await this.broker.registerHandle(githubUserTokenHandle(userId, identity.id), stored, userScope(userId)));
    const accounts = (await this.userAccounts(userId));
    (await this.saveUserAccounts(userId, [...accounts.filter((account) => account.id !== identity.id), identity]));
    if (!(await this.store.kvGet(githubUserActiveAccountKey(userId)))) (await this.store.kvSet(githubUserActiveAccountKey(userId), identity.id));
    (await this.broker.deleteHandle(legacy));
  }

  private async oauthToken(input: Record<string, string>): Promise<any> {
    const response = await this.fetcher('https://github.com/login/oauth/access_token', {
      signal: AbortSignal.timeout(30_000),
      method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(input).toString(),
    });
    if (!response.ok) throw new Error(`GitHub OAuth failed (${response.status}): ${(await response.text()).slice(0, 500)}`);
    return response.json();
  }
}

function base64url(value: string): string {
  return Buffer.from(value).toString('base64url');
}

/** GitHub's REST links (`*_url` beside every object), minus `html_url`. */
function withoutApiLinks(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutApiLinks);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([key]) => key === 'html_url' || !(key === 'url' || key.endsWith('_url')))
    .map(([key, item]) => [key, withoutApiLinks(item)]));
}


/** The App is installed on a GitHub account none of the person's linked
 * accounts administers: often another account of their own, which they can
 * link by signing in to it (the installation callback asks GitHub for it). */
export class GitHubInstallationNotAdministeredError extends Error {
  readonly status = 403;
  constructor(linked: string[]) {
    super(`The App was installed on a GitHub account that ${linked.length
      ? `${linked.join(', ')} ${linked.length > 1 ? 'do' : 'does'} not administer`
      : 'is not connected to your tavya profile'}. Connect the GitHub account you installed it with (or an owner of that organization), then try again.`);
    this.name = 'GitHubInstallationNotAdministeredError';
  }
}

/** A repository GitHub would not make, said so people know what to do. */
export class GitHubRepositoryCreationError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

function repositoryCreationFailure(connection: GitConnection, name: string, error: unknown): Error {
  const text = error instanceof Error ? error.message : String(error);
  const login = connection.accountLogin;
  if (/GitHub API 422/.test(text) && /already exists/i.test(text))
    return new GitHubRepositoryCreationError(`${login}/${name} already exists on GitHub. Choose another name, or add the existing repository.`, 409);
  if (/GitHub API 40[34]/.test(text) && connection.accountType === 'Organization')
    return new GitHubRepositoryCreationError(`${BRAND}'s GitHub app can't create repositories in ${login} yet. An owner of ${login} needs to approve its permissions on GitHub (Organization settings → Infrastructure → GitHub shows the update).`, 403);
  if (/GitHub API 40[34]/.test(text))
    return new GitHubRepositoryCreationError(`GitHub didn't let ${BRAND} create ${login}/${name}. Reconnect GitHub on your profile and try again.`, 403);
  return error instanceof Error ? error : new Error(text);
}

/** The default branch tavya records for a repository it asks GitHub to make
 * with `defaultBranch`, when that name will come true: GitHub's create API
 * takes no branch name, but an empty repository's first pushed branch becomes
 * its default, and tavya's first push is to the recorded one (publishInitialBase).
 * A repository GitHub initialized already has its branch, so GitHub's
 * `default_branch` is recorded instead: a recorded branch origin lacks made
 * every read fail with "Remote branch … not found". */
function emptyDefaultBranch(input: { defaultBranch?: string; autoInit?: boolean }): string | undefined {
  return input.autoInit === false ? input.defaultBranch : undefined;
}
