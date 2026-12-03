import type { HistoryArchive } from '../agent/history-archive.js';
import { once } from 'node:events';
import { computerDefaults, saveOrganizationComputer, saveProjectComputer, splitComputerValues } from '../platform/computer-settings.js';
import { ASK_SETTINGS, ASK_TARGETS, askTarget, coordinatorRolePrompt, COORDINATOR_ROLE_VERSION } from '../domain/coordinator.js';
import { CEO_CREDENTIAL_GRANTS, CEO_PRINCIPAL, ceoAuthorization, ceoScopeOf, coordinatorRoleKind, ensureCeo } from '../platform/ceo.js';
import { taskPath } from '../domain/console-links.js';
import { type AutonomyScope, type ProjectAutonomy } from '../domain/autonomous-projects.js';
import { machineWaits, type MachineWait } from '../world/machine-wait.js';
import { REPOSITORY_ROUTE } from '../world/resource-repository.js';
import { clientAddress, ClientRequestLimits } from './client-address.js';
import { parseDay, SiteAnalytics, siteAnalyticsReport } from '../platform/site-analytics.js';
import { beaconSource, crawlerOf } from '../domain/site-analytics.js';
import { checkForm, fillFormTemplate, formValues, messageFormPolicy } from '../domain/message-forms.js';
import { pageOfResult } from '../domain/search.js';
import { keepAuthorized, socketLifetime } from './socket-lifetime.js';
import type { PasskeyCredential } from '../autonomy/passkey.js';
import { ExecutionOutput } from './execution-output.js';
import { TaskSecrets, handleRef, paymentCardDetails, recordSecretRefs, secretScope } from '../autonomy/task-secrets.js';
import { AsyncInterval } from '../util/async-interval.js';
import * as __asyncCollections from '../util/async-collections.js';
import { GatewayMetrics, type MemorySource } from './metrics.js';
import { MIME, ARTIFACT_MIME } from '../store/artifact-mime.js';
import { assetExists, MATHJAX_SCRIPT_SOURCE, serveStaticAsset, staticAssetRevision, unpublishedAsset, versionedAssets } from './static-assets.js';
import { announceChangedPages, indexNowKeyFile } from './indexnow.js';
import { DesktopReleases, serveDesktopDownload } from './desktop-downloads.js';
import { LANDING_TAGLINE, llmsFullText, llmsPageList, markdownSource, policySlugOf, publicBody, publicEntries, publicHead, publicPath, resolvePublicRoute, robotsTxt, sitemapXml, type PublicPageContext, type PublicRoute } from './public-pages.js';
import { SwrCache } from '../util/swr-cache.js';
import { MAX_REVIEW_ARTIFACT_BYTES, savedReviewArtifact } from '../store/review-artifacts.js';
import { readWorldFilePrefix } from '../world/file-prefix.js';
import { ArtifactUrls, artifactEdge } from './artifact-urls.js';
import { signArtifactEdgeToken } from '../edge/artifact-edge-token.js';
import { bufferSource, sendArtifact, type ArtifactSource } from './artifact-response.js';
import { TimingDelivery } from '../timing/delivery.js';
import { timingEnabled, installationTiming, withTiming, toolFailed } from '../timing/index.js';
import { probeConnection } from '../mcp/connections/probe.js';
import { McpConnections, validateMcpSelection } from '../mcp/connections/store.js';
import { registrySearch } from '../mcp/connections/registry.js';
import { beginOAuth, finishOAuth, mcpClientMetadata, MCP_CLIENT_METADATA_PATH } from '../mcp/connections/oauth.js';
import { AppGrants, isAppBearer, sessionCapabilities, type AppGrant } from '../auth/app-grants.js';
import { SignOutEverywhere } from '../platform/sign-out-everywhere.js';
import { OAuthServer } from '../auth/oauth-server.js';
import { OAuthRoutes, appGrantRouteCapability } from './oauth-routes.js';
import { publicModelFetch, publicUrl } from '../mcp/connections/http.js';
import { sharingPolicy, currentShare, createShare, revokeShare, publicShare, publicConversationHtml } from './conversation-sharing.js';
import http from 'node:http';
import { ServiceConnections, ConnectionError, accountSharing, type ServiceConnection } from '../integrations/service-connections.js';
import { scopeLabels } from '../domain/oauth-scopes.js';
import { ELICITATION_PREFIX, McpElicitations, type McpElicitation } from '../platform/mcp-elicitations.js';
import { CONNECTION_CARD, OPEN_CONNECTION } from '../integrations/connection-requests.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocket as WebSocketClient, WebSocketServer } from 'ws';
import type { Client } from '@temporalio/client';
import { KarmaxApi, CapabilityError, NotFoundError, ValidationError } from '../platform/api.js';
import type { ChildTaskSummary, FileRef, ImageRef, KarmaxEvent, Organization, PushSubscriptionRecord, TaskRecord, TaskView, WorldProviderConnection } from '../domain/types.js';
import { BRAND_FILES, brandIconOf, isBrandIcon, isSkin, isTaskList, siteNameError, siteNameOf, skinOf, taskListOf, BRAND } from '../domain/brand.js';
import { Store } from '../store/db.js';
import { publicErrorMessage } from '../domain/public-error.js';
import { ProjectTransfers, ProjectTransferError } from '../platform/project-transfer.js';
import { AttachmentStore, AttachmentError, MAX_FILE_BYTES, MAX_IMAGE_BYTES } from '../store/attachments.js';
import { ConversationImportError, MAX_CONVERSATION_IMPORT_BYTES } from '../store/conversation-imports.js';
import { importConversationShare, importConversationUpload } from '../agent/conversation-sources.js';
import { KarmaxBus } from '../contrib/bus.js';
import { TokenAuthority, type ScopedToken } from '../platform/tokens.js';
import { resolveAuthorizationSummary } from '../platform/authorization-summary.js';
import { participantAuthorization } from '../platform/agent-authority.js';
import { compactTaskView, platformRequestPathError } from '../platform/platform-request.js';
import { CONVERSATION_WINDOW_MAX, conversationAfter, conversationAround, conversationSlice, conversationWindowSize, windowedConversation } from '../platform/conversation-window.js';
import { ContributionRegistry } from '../contrib/registry.js';
import { Overlays } from '../store/overlays.js';
import { manifest } from '../contrib/manifests.js';
import { LOCAL_WORLD_KINDS, NO_COMPUTER, isComputerless, machineShape, runsOnHost } from '../domain/computer.js';
import { projectSettingsFor, globalSettingsFor, settingsToProjectConfig, resolveParams, effectiveRepos } from '../platform/params.js';
import { defaultProvider } from '../agent/adapters.js';
import { exportLocalOpenCodeSession } from '../agent/fork-at.js';
import { hostAcpSessionFile, readHostAcpSession } from '../agent/remote-acp.js';
import { validAcpSessionId } from '../agent/remote-process.js';
import { findProviderSession } from '../agent/fork.js';
import { localCodexFiles } from '../agent/codex-history-files.js';
import { validCodexSessionId } from '../agent/codex-history.js';
import { conversionWarningsHeader, exportConversationWithPanagent, PanagentError, type PanagentWarning } from '../agent/panagent.js';
import { DEFAULT_MCP_CONNECTIONS, defaultModel, defaultEffort, organizationProfileId, projectProfileId, roleDefaultProfile } from '../agent/profiles.js';
import { repositoryBranchDefaults } from '../platform/branch-defaults.js';
import { projectRepositorySource, sameRepository } from '../world/repository-identity.js';
import { QRY_AGENT_QUEUE, accountCoordinatorId, agentQueueId } from '../coordinators/names.js';
import { COMPUTE_PRICE_MULTIPLIER, hostedMonthlyPriceCents } from '../domain/entitlements.js';
import { computeCredit, computeMonth, startComputeTrial } from '../world/managed-compute.js';
import { MANAGED_COMPUTE } from '../world/connections.js';
import { SIG as WORKFLOW_SIG } from '../workflows/names.js';
import { findFreePortFrom } from '../util/ports.js';
import { expandPath } from '../util/expand.js';
import { withTimeout } from '../util/timeout.js';
import { AgentAuthority, AgentSpec, AuthorizationSelection, Provider, Project, ProjectConfig, PrincipalRef, ProjectPrincipalRef, ResourceAttachment, ResourceRevision, ResourceTarget, WorldLocation, normalizeUrgency } from '../domain/types.js';
import { dotenvFile, dotenvSecretName, parseDotenv } from '../domain/dotenv.js';
import { CLOUD_WORLD_PROVIDERS } from '../domain/computer.js';
import { accountUse } from '../world/account-room.js';
import { accountKey, waiters } from '../world/compute-queue.js';
import { confirmLayersOf } from '../domain/confirm.js';
import { ReviewActionRunner } from './review-actions.js';
import { MIN_CLI_VERSION, WorkspaceService } from '../world/workspace.js';
import { validGitBranch } from '../util/git-ref.js';
import { HOSTED_GIT_ROUTE, hostedRepositoryUrl, isHostedRepository, isValidHostedName, landsByPushOnTavya } from '../domain/hosted-repository.js';
import { materializeGitCredential } from '../world/git-credential.js';
type Repository = import('../domain/types.js').Repository;
import { projectArtifactGallery, projectBookmarkGallery, type GalleryEntry } from '../platform/artifact-gallery.js';
import { checkOfflinePins, OFFLINE_CHECK_MAX } from '../world/offline-files.js';
import { FileAccessError, FileNotFoundError, ManifestTooLargeError, ProjectFiles, projectRepositoryCredential, splitPath, type FileNode, type FileView, type OpenedFile } from '../world/project-files.js';
import { attemptKey, filesViewOpens, linkedTaskView, listTaskBranchViews, projectTaskByKey, taskBranchView, taskViewLabel } from '../platform/task-branch-views.js';
import { CHANGE_LIMITS, FileConflictError, ProjectFileChanges, type FileChange, type FileKeeping, type OfflineEditOrigin } from '../world/project-file-changes.js';
import { createFileShare, currentFileShare, projectFileShares, publicFileShare, publicFilesHtml, revokeFileShare, type FileShare } from './file-sharing.js';
import { cliVersionOf, olderVersion } from '../domain/cli-version.js';
import { ResourceTooLargeError, WorkspaceConflict, WorldNotRunningError, changesToPublish, reviewedResource } from '../world/resources.js';
import { acpModels, ANTIGRAVITY_MODELS, KIMI_CODE_MODELS, claudeModelCatalog, claudeModels, codexModelCatalog, codexModels, KIMI_HARNESS_MODELS, opencodeModels,
  openCodeKeyModels, openCodeLoginModels, mergeModels,
  modelDiscoveryFailureReason, type ModelCatalog } from '../agent/models.js';
import { ARTIFICIAL_ANALYSIS_KEY_ENV, ArtificialAnalysis, toBenchmarks, type ModelBenchmarks } from '../agent/model-benchmarks.js';
import type { IdentityService } from '../auth/identity.js';
import type { RepositoryFiles } from '../store/project-environment.js';
import { AuthorizationGrantError, ORGANIZATION_GRANT_CEILING, type AuthorizationService } from '../platform/authorization.js';
import { ORGANIZATION_OWNER_CAPABILITY, PROJECT_OWNER_CAPABILITY, type OwnerPower } from '../platform/owner-authority.js';
import { ownerOnlyText, personalAvatar, personalDecider, setPersonalAvatar } from '../platform/personal-owner.js';
import { offeredOwners, personalRequestTitle } from '../platform/task-asks.js';
import { DEFAULT_SHARING, normalizeSharing, sharingShows, widensSharing, type OwnerView } from '../domain/personal-items.js';
import { TOOL_CAPABILITY, CAPABILITY_GROUPS, OWN_TASK_CAPABILITIES, ORGANIZATION_WIKI_WRITE_DENIED, allows, type Capability, type KnownCapability } from '../platform/capabilities.js';
import { engineFor, type Decision, type Principal } from '../platform/authz/index.js';
import { PLATFORM_API_CATALOG } from '../platform/catalog.js';
import { EXPLANATIONS_ENABLED, RESOLVE_AGENT_ENABLED } from '../config/features.js';
import { hostLocal } from '../config/deployment.js';
import { releaseRevision } from '../config/revision.js';
import { FEATURE_FLAGS, flagTermsTip } from '../config/feature-flags.js';
import { enabledFeatures, featureEnabled, hasEarlyAccess, isRolloutStage, rolloutStages, setEarlyAccess, setRolloutStage } from '../platform/early-access.js';
import { apiKeyEnv, canonicalModelProvider, credentialAliases, HARNESS_FLAGS, isAgentProvider, isLoginProvider, MODEL_PROVIDERS, OPENCODE_SUBSCRIPTIONS,
  openCodeSubscription, planAllowed, planFlag, profilePlanFlag } from '../agent/provider-registry.js';
import { WorldRegistry } from '../world/registry.js';
import { worldHandleForView } from '../world/resolve.js';
import { AGENT_DIAGNOSTIC_ROLES, readAgentDiagnostics } from '../agent/home-diagnostics.js';
import { LocalObjectStore, type ObjectStore } from '../store/objects.js';
import { ConversationExportExpired, createCodexConversationExport, readCodexConversationExport } from '../store/conversation-exports.js';
import type { AccessMode, AccessStatus, VaultFieldName, VaultItem, VaultItemType } from '../autonomy/vault-items.js';
import { localTaskBrowserUrl, WORLD_CDP_URL } from '../autonomy/task-browser.js';
import { newId } from '../util/id.js';
import { DurableEventFanout, MAX_RESUME_EVENTS, type FanoutAudience, type FanoutSubscription } from './fanout.js';
import { APPLE_APP_SITE_ASSOCIATION_PATH, ASSET_LINKS_PATH, appLinkSettings, appStores, appleAppSiteAssociation, assetLinks, parseAppLinkSettings,
  saveAppLinkSettings } from '../platform/app-links.js';
import { ChangeNotices, changeNoticeFor, clientId, filesChangedByEvent, filesChangedByRequest, writtenScope, type NumberedNotice } from './change-notices.js';
import { affects, authorityChanged, authoritySeq, changedSince, onAuthorityChange, type AuthorityChange, type AuthoritySubject } from '../store/authorization-epoch.js';
import { AGENT_MAIL_MAX_BYTES, MAIL_FROM_HEADER, MAIL_SIGNATURE_HEADER, MAIL_TO_HEADER, verifyMail } from '../edge/agent-mail-signature.js';
import { configuredPreviewOrigin, hashPreviewToken, newPreviewToken, previewCookieHeader,
  previewCookieValue, previewLeaseUrl, previewOrigins, previewTokenMatches } from './previews.js';
import type { RemoteAccessController } from '../remote/access.js';
import { GithubEvents } from '../integrations/github-events.js';
import { CHAT_CREDENTIALS } from '../integrations/chat-platforms.js';
import { GITHUB_APP_PUBLIC_URL_KEY, GitHubInstallationNotAdministeredError,
  type GithubVaultPushEvent } from '../integrations/github-app.js';
import { scanProjectResources } from '../world/resource-scan.js';
import { credentialResource, resourceDriverCatalog, resourceSecretHandle, snapshotResource } from '../domain/resource-drivers.js';
import { managedRepoPath } from '../world/worktree.js';
import { paths } from '../config/paths.js';
import { ensureProjectWikiRepositoryAsync } from '../wiki/repository.js';
import { ensureProjectWikiRemote, moveProjectWikiToGithub } from '../wiki/project-wiki-remote.js';
import { worldRepos, worldWorkingDirectory, worldWorkingRelativePath, type WorldHandle } from '../world/types.js';
import { enumerateCredentials, normalizePolicy, resolveCredentials } from '../platform/credentials.js';
import { clientWentAway, errorStatus } from './error-status.js';
import { decidedText, decidingPrincipal, withDecisionMaker } from '../platform/decision-maker.js';
import { ELICITATION_POLICY_LABELS, elicitationPolicy, isElicitationPolicy, loosens, setElicitationPolicy } from '../platform/elicitation-policy.js';
import { defaultAgentProfile, projectReadiness, usableAgentCredentials, type ReadinessDeps } from '../platform/readiness.js';
import { ComputeQuoteChanged } from '../platform/computer-route.js';
import { errorReporter, reportError, reportFromPerson } from '../platform/error-reports.js';
import { errorReportSettings, saveErrorReportSettings } from '../platform/error-fixer.js';
import { includedModel, includedModelView, removeIncludedModelKey, saveIncludedModel } from '../agent/included-model.js';
import { deleteModelGateway, GATEWAY_PROXY_PATH, modelGatewaysView, saveModelGateway } from '../agent/model-gateways.js';
import { proxyModelGateway } from './model-gateway-proxy.js';
import type { Effort } from '../agent/effort.js';
import { credPolicyKey, gatherCredentialSources, parsePolicy, readPolicyLayers, remapCredentialPolicy } from '../platform/credential-sources.js';
import { ITEM_FIELDS, VaultItems, itemHandle, loosensPolicy, relatedVaultItems, searchVaultItems, weakensProtection } from '../autonomy/vault-items.js';
import { MANAGER_NAMES, browseManager, getManager, linkManager, listManagers, managerView, unlinkManager } from '../autonomy/password-managers.js';
import { INSTALLATION_SCOPE, organizationScope } from '../autonomy/vault-keys.js';
import { pushEndpointAllowed, pushKeyBytes } from '../collaboration/web-push.js';
import type { CredentialAccessRequest } from '../autonomy/vault-items.js';
import { PermissionRequests } from '../platform/permission-requests.js';
import { SETTLES_REQUESTS } from '../platform/settled-requests.js';
import { AuthorizationRequests } from '../platform/authorization-requests.js';
import { RepositoryAccessRequests } from '../integrations/repository-access.js';
import { inheritPersonalGithubProfile } from '../autonomy/git-profiles.js';
import { actorPrincipal, identityAuditDetail, requireHumanSubject, requireInteractiveHuman,
  resolveCallerIdentity, type CallerIdentity } from '../platform/identity.js';
import { DEFAULT_EXPLANATION_SETTINGS, explanationProvider, knownProviderEndpoint, normalizeExplanationSettings,
  requestExplanation, type ExplanationSettings } from '../agent/explanation.js';
import { avatarAllows, avatarCallableBy } from '../platform/avatars.js';
import { AccountErasureService, ErasureError } from '../privacy/account-erasure.js';
import { hostedOnboardingKey, hostedOnboardingRequired, hostedOnboardingStatus, parseHostedOnboardingRecord,
  parseHostedOnboardingDisplay, type HostedOnboardingFacts } from './hosted-onboarding.js';
import { CHECKOUT_DISCLOSURES, assertPaidLaunchReady, assertPolicyAcceptance,
  policyDocument, publicLaunchInfo } from '../launch/legal.js';

export interface GatewayDeps {
  /** Primary startup/recovery and worker liveness, independent of DB health. */
  runtimeReady?: () => boolean;
  /** The separate activity process's Store transaction timings, if any. */
  workerStoreMetrics?: () => import('../store/transaction-metrics.js').StoreMetricsSnapshot | undefined;
  /** The worker's memory for /api/metrics (RT-35): its child's last report,
   * or the in-process worker's workflow heap and cache. */
  memory?: MemorySource;
  serviceConnections?: ServiceConnections;
  api: KarmaxApi;
  store: Store;
  bus: KarmaxBus;
  tokens: TokenAuthority;
  contributions: ContributionRegistry;
  overlays: Overlays;
  client: Client;
  taskQueue: string;
  staticDir: string;
  agentInfo: { provider: Provider; reason: string };
  broker?: import('../autonomy/broker.js').CredentialBroker;
  email?: import('../autonomy/email.js').EmailService;
  managedStorage?: import('../world/managed-storage.js').ManagedStorageService;
  /** Agent conversation records moved to the object store (wiki features/agent-history-archive). */
  histories?: import('../agent/history-archive.js').HistoryArchive;
  payments?: import('../autonomy/payments.js').PaymentProvider;
  paymentRegistry?: import('../autonomy/payments.js').PaymentRegistry;
  login?: import('../autonomy/login.js').LoginManager;
  configHomes?: import('../autonomy/config-homes.js').ConfigHomeManager;
  password?: string;
  version?: string;
  identity?: IdentityService;
  authorization?: AuthorizationService;
  worlds: WorldRegistry;
  githubApp?: import('../integrations/github-app.js').GitHubAppService;
  providerConnections?: import('../world/connections.js').WorldProviderConnectionService;
  workflows?: import('../packages/manager.js').WorkflowManager;
  handoffs?: import('../world/handoff.js').WorldHandoffService;
  runners?: import('../world/runners.js').RunnerPoolService;
  worldAccess?: import('../world/access.js').WorldAccessService;
  objects?: ObjectStore;
  resources?: import('../world/resources.js').ProjectResourceService;
  /** Repositories tavya hosts, served at /git/ (world/hosted-git.ts). */
  hostedGit?: import('../world/hosted-git.js').HostedGit;
  /** Releases chunked task checkpoints when their project is deleted. */
  checkpoints?: import('../world/checkpoint.js').WorldCheckpointService;
  /** The project Files reader (wiki features/project-files); built lazily when absent (tests). */
  projectFiles?: ProjectFiles;
  subscriptions?: import('../billing/subscriptions.js').SubscriptionBillingService;
  /** Auto top-up of managed compute (wiki features/managed-compute § Auto top-up). */
  computeTopUps?: import('../billing/compute-topups.js').ComputeTopUps;
  paidLaunchSettings?: import('../launch/settings.js').PaidLaunchSettingsService;
  /** Installation → Service limits (operator accounts and this host against their plans). */
  serviceLimits?: import('../ops/service-limits.js').ServiceLimitsService;
  /** Compares the managed bucket with the database (store/object-reconciliation.ts). */
  storageReconciler?: import('../store/object-reconciliation.js').ObjectReconciler;
  cellId?: string;
  hosted?: boolean;
  /** Whether the browser and the host are the same machine (see `hostLocal`).
   *  Defaults to detecting it from how the gateway is served. */
  hostLocal?: boolean;
  /** Inbox delivery channels with a registered adapter. The console disables the
   *  rest rather than offering a switch that silently cannot deliver. */
  deliveryChannels?: string[];
  /** The installation's VAPID key pair for Web Push (src/collaboration/push-delivery.ts vaultVapidKeys). */
  pushKeys?: () => Promise<import('../collaboration/web-push.js').VapidKeyPair>;
  /** The phone apps' native push (FCM; src/collaboration/native-push.ts): usable once its Firebase key is set. */
  nativePush?: import('../collaboration/native-push.js').NativePush;
  /** The desktop apps' push over their `/ws` connections (src/collaboration/desktop-push.ts), shared with the push adapter. */
  desktopPush?: import('../collaboration/desktop-push.js').DesktopPushSockets;
  remoteAccess?: RemoteAccessController;
  /** Fetches OAuth client ID metadata documents (default: the outbound SSRF guard). */
  oauthMetadataFetch?: typeof fetch;
  /** The desktop apps' releases behind /download/desktop/ (default: GitHub, KARMAX_DESKTOP_RELEASES_REPO). */
  desktopReleases?: DesktopReleases;
  /** Model benchmarks for the model picker (default: the bundled snapshot,
   *  refreshed daily when ARTIFICIAL_ANALYSIS_API_KEY is set). */
  artificialAnalysis?: ArtificialAnalysis;
  /** Web analytics of the public site (default: counted into `store`). */
  siteAnalytics?: SiteAnalytics;
}

/** Coarse HTTP operation → capability binding. KarmaxApi performs the same check
 * again for task operations; this layer covers the direct administrative routes.
 * Returns the required capability, `'none'` for routes that intentionally need
 * no capability, or undefined for a route this catalog does not know — callers
 * apply the conservative fallback, and tests assert the catalog stays complete. */
/** The capability a route requires. Typed as the catalogue, so a route can
 * never require something a grant cannot name (or a `*` grant held back from
 * a task without a computer could silently lose). */
export function routeCapability(method: string, p: string, url?: URL): KnownCapability | 'none' | undefined {
  const read = method === 'GET';
  if (p === '/api/connections/config') return read ? 'credential:read' : 'settings:write';
  // Allowing (or ignoring) a request for a person's account is its owner's (or
  // their Avatār's) whatever their level (wiki features/personal-items): the
  // handler checks who decides; an Ignore otherwise needs the asking task's
  // edit authority or its project's maintainers', checked there too.
  if (/^\/api\/connections\/[^/]+\/(?:allow|dismiss)$/.test(p)) return 'none';
  if (p.startsWith('/api/connections')) return p.endsWith('/execute') || p.endsWith('/resources/read') || p === '/api/connections/request' ? 'connection:use' : 'credential:read';
  if (/^\/api\/organizations\/[^/]+\/conversation-sharing$/.test(p)) return read ? 'organization:read' : 'organization:edit';
  if (/^\/api\/organizations\/[^/]+\/early-access$/.test(p)) return read ? 'organization:read' : 'organization:edit';
  if (p === '/api/settings/feature-flags') return read ? 'settings:read' : 'settings:write';
  if (/^\/api\/projects\/[^/]+\/conversation-sharing$/.test(p)) return read ? 'project:settings:read' : 'project:settings:write';
  if (/^\/api\/tasks\/[^/]+\/conversation-share$/.test(p)) return 'task:conversation:share';
  if (p === MCP_CLIENT_METADATA_PATH && read) return 'none';
  if (p === '/api/meta' || p === '/api/session' || p.startsWith('/api/health/')) return 'none';
  const appGrantRoute = appGrantRouteCapability(p);
  if (appGrantRoute) return appGrantRoute;
  if (p === '/api/settings/access') return url?.searchParams.get('projectId') ? 'project:read' : 'organization:read';
  if (p === '/api/platform') return 'workflow:read';
  if (p === '/api/resource-drivers') return 'workflow:read';
  if (p.startsWith('/api/resource-uploads/')) return 'project:settings:write';
  if (p === '/api/logout') return 'none';
  if (p === '/api/remote-access') return read ? 'settings:read' : 'settings:write';
  if (p.startsWith('/api/diagnostics')) return 'diagnostic:read';
  if (p === '/api/metrics') return 'diagnostic:read';
  if (p.startsWith('/api/processes')) return read ? 'process:read' : 'process:kill';
  if (p === '/api/users/erasure-cases' || /^\/api\/users\/[^/]+\/erasure(?:\/export)?$/.test(p)) return 'user:write';
  // What it would stop lists someone's tasks everywhere: as much as doing it.
  if (/^\/api\/users\/[^/]+\/sign-out-everywhere$/.test(p)) return 'user:write';
  if (p.startsWith('/api/users')) return read ? 'user:read' : 'user:write';
  // Anyone signed in may report an error they saw (wiki features/error-reports);
  // a task's is read from the task, which the handler checks they can see.
  if (p === '/api/error-reports' && !read) return 'none';
  // The save it relays is checked as its own request (Gateway.asCaller).
  if (p === '/api/message-forms/save' && !read) return 'none';
  if (p === '/api/user/export' || p === '/api/user/default-organization' || p === '/api/user/preferences' || p === '/api/user/paid-subscriptions' || p === '/api/user/plans'
    || p === '/api/user/onboarding' || p === '/api/user/onboarding/reset' || p === '/api/user/account-deletion-request') return 'none';
  // A signed-in person always owns their own Git identity. It is not an
  // organization credential grant and must remain editable after they join a
  // project only as a Developer (or before they join any project at all).
  if (/^\/api\/user\/(?:git-profiles|github-accounts)(?:\/|$)/.test(p)) return 'none';
  // A person's own items and who decides for them (wiki features/personal-items):
  // theirs whatever their level anywhere; the handler takes the human subject.
  if (/^\/api\/user\/vault\/items(?:\/[^/]+(?:\/reveal)?)?$/.test(p) || p === '/api/user/personal-avatars') return 'none';
  if (/^\/api\/user\/connections(?:\/[^/]+)?$/.test(p)) return 'none';
  if (/^\/api\/user\/password-managers(?:\/[^/]+(?:\/items)?)?$/.test(p)) return 'none';
  if (/^\/api\/user\/cards(?:\/[^/]+)?$/.test(p)) return 'none';
  // A spend is decided by who decides its card: payment:write for an
  // organization's or project's, only its owner for a person's (the handler checks).
  if (/^\/api\/payments\/requests\/[^/]+\/(?:approve|deny|route)$/.test(p)
    || /^\/api\/organizations\/[^/]+\/payments\/requests\/[^/]+\/(?:approve|deny)$/.test(p)) return 'none';
  // A person's own chat accounts (src/integrations/chat-links.ts): the handler
  // takes the human subject; linking needs the person themself.
  if (p === '/api/chat-links' || p === '/api/chat-links/pending' || /^\/api\/user\/chat-links(?:\/[^/]+)?$/.test(p)) return 'none';
  // A person's own devices, and the public key they subscribe with.
  if (p === '/api/push/key' || /^\/api\/user\/push-subscriptions(?:\/[^/]+)?$/.test(p)) return 'none';
  // The person's own sessions and work; the handler requires unscoped personal access.
  if (p === '/api/user/sign-out-everywhere') return 'none';
  if (p === '/api/invitations/accept') return 'none';
  if (p.startsWith('/api/inbox')) return read ? 'inbox:read' : 'inbox:write';
  if (p === '/api/organization-directory' && read) return 'none';
  if (p === '/api/organizations') return read ? 'organization:read' : 'organization:create';
  // The organization task list spans its projects; like global search, each
  // project is authorized in searchableProjects / searchOrganizationTasks.
  if (/^\/api\/organizations\/[^/]+\/search$/.test(p) && read) return 'none';
  // The organization home's saved views are task-list queries, like a project's.
  if (/^\/api\/organizations\/[^/]+\/views$/.test(p)) return read ? 'task:read' : 'task:edit';
  // Templates are saved task forms: whoever may create tasks may save one.
  if (/^\/api\/organizations\/[^/]+\/templates$/.test(p)) return read ? 'task:read' : 'task:create';
  // Ask (wiki features/computerless-tasks): a task in the organization's
  // co-ordinator project, made on first use by whoever may create tasks there.
  if (/^\/api\/organizations\/[^/]+\/ask$/.test(p) && !read) return 'task:create';
  if (/^\/api\/organizations\/[^/]+\/ask-settings$/.test(p)) return read ? 'organization:read' : 'organization:edit';
  if (/^\/api\/organizations\/[^/]+\/projects/.test(p)) return read ? 'project:read' : 'project:create';
  if (/^\/api\/organizations\/[^/]+\/runner-pools/.test(p)) return read ? 'organization:read' : 'organization:edit';
  if (/^\/api\/organizations\/[^/]+\/world-providers/.test(p)) return read ? 'organization:read' : 'organization:edit';
  // Each project is authorized in listComputers (task:read), as search's are.
  if (/^\/api\/organizations\/[^/]+\/computers$/.test(p) && read) return 'none';
  if (/^\/api\/organizations\/[^/]+\/usage-policy/.test(p)) return read ? 'organization:read' : 'organization:edit';
  if (/^\/api\/organizations\/[^/]+\/usage/.test(p)) return 'payment:read';
  // Insights are every member's view of the organization's work; money inside
  // them is included only for callers who also hold payment:read (handler).
  if (/^\/api\/organizations\/[^/]+\/insights$/.test(p)) return 'organization:read';
  // Each project's artifacts are then filtered by task:read (and repository:read for their latest version).
  if (/^\/api\/organizations\/[^/]+\/artifacts$/.test(p)) return 'organization:read';
  if (/^\/api\/organizations\/[^/]+\/entitlements$/.test(p)) return 'organization:read';
  if (/^\/api\/organizations\/[^/]+\/subscription\/status$/.test(p)) return 'organization:read';
  if (/^\/api\/organizations\/[^/]+\/subscription\/(?:gift|gift-storage|gift-compute|compute-markup)$/.test(p)) return 'subscription:gift';
  if (/^\/api\/organizations\/[^/]+\/subscription\/(?:checkout|portal|change|cancel|resume|seats|sync-seats|storage-packs|compute-packs|auto-top-up|reconcile)$/.test(p))
    return 'payment:write';
  if (/^\/api\/organizations\/[^/]+\/payments\/stripe\/platform$/.test(p)) return read ? 'settings:read' : 'settings:write';
  if (/^\/api\/organizations\/[^/]+\/payments(?:\/|$)/.test(p)) return read ? 'payment:read' : 'payment:write';
  if (/^\/api\/tasks\/[^/]+\/payments$/.test(p)) return read ? 'task:read' : 'payment:write';
  if (/^\/api\/organizations\/[^/]+\/settings\/payments$/.test(p)) return read ? 'payment:read' : 'payment:write';
  if (/^\/api\/organizations\/[^/]+\/repositories/.test(p)) return read ? 'repository:read' : 'repository:write';
  if (/^\/api\/organizations\/[^/]+\/github\/app-manifest$/.test(p)) return 'settings:write';
  if (/^\/api\/organizations\/[^/]+\/github\/app$/.test(p)) return read ? 'repository:read' : 'settings:write';
  if (/^\/api\/organizations\/[^/]+\/github\/(?:authorize|install-url|connect-existing|refresh|identity)/.test(p)) return read ? 'repository:read' : 'repository:write';
  if (/^\/api\/organizations\/[^/]+\/git-connections/.test(p)) return read ? 'repository:read' : 'repository:write';
  if (/^\/api\/organizations\/[^/]+\/teams/.test(p)) return read ? 'team:read' : 'team:write';
  // Even what it would stop is the member's work: for those who may change members.
  if (/^\/api\/organizations\/[^/]+\/members\/[^/]+\/sign-out-everywhere$/.test(p)) return 'organization:member:write';
  if (/^\/api\/organizations\/[^/]+\/(members|invitations)/.test(p)) return read ? 'organization:member:read' : 'organization:member:write';
  // A full-tenant export dumps every project, the whole tasks table (prompts and
  // results included), memberships, settings and executions. `organization:read`
  // is inside PROJECT_GRANT_CEILING and the developer profile, so gating on it
  // let a deliberately project-ceilinged agent read every sibling project. This
  // is an administrative operation, not a read.
  if (/^\/api\/organizations\/[^/]+\/export$/.test(p)) return 'organization:edit';
  // The storage contents name every project's data across the organization,
  // so even reading them is above the project-grant ceiling (like export).
  if (/^\/api\/organizations\/[^/]+\/storage-contents(?:\/|$)/.test(p)) return 'organization:edit';
  if (/^\/api\/organizations\/[^/]+\/(?:accounts|git-profiles|credentials)(?:\/|$)/.test(p))
    return read ? 'credential:read' : 'credential:write';
  if (/^\/api\/organizations\/[^/]+\/workflows(?:\/|$)/.test(p))
    return read ? 'workflow:read' : (p.includes('/install') ? 'workflow:install' : 'workflow:edit');
  // The wiki is the skills store: reads need the scope's read capability.
  // Project edits reuse skill:write (agents and developers can both grow it);
  // organization pages reach every task, so they need organization-wide authority.
  if (/^\/api\/organizations\/[^/]+\/wiki(?:\/|$)/.test(p)) return read ? 'organization:read' : 'organization:wiki:write';
  if (/^\/api\/organizations\/[^/]+\/avatar-settings$/.test(p)) return read ? 'organization:read' : 'organization:edit';
  // The agent mailbox is a credential surface, org-scoped by its path (the
  // token/session check enforces the tenant boundary from requestScope).
  if (/^\/api\/organizations\/[^/]+\/agent-mail(?:\/|$)/.test(p)) return read ? 'credential:read' : 'credential:write';
  // Generating spends the organization's credit through tavya's own
  // OpenRouter connection: the capability of using a connected app.
  if (/^\/api\/organizations\/[^/]+\/generations(?:\/|$)/.test(p)) return 'connection:use';
  if (p === '/api/generation-models' && read) return 'none';
  // Dictation (wiki features/push-and-voice § Server-side dictation): anyone of
  // the organization, since it only turns their own voice into their own words;
  // its few cents a minute are on the organization's credit, rate-limited per person.
  if (p === '/api/speech/transcriptions') return 'organization:read';
  if (/^\/api\/projects\/[^/]+\/wiki(?:\/|$)/.test(p)) return read ? 'project:read' : 'skill:write';
  if (/^\/api\/projects\/[^/]+\/avatar-settings$/.test(p)) return read ? 'project:read' : 'project:settings:write';
  if (/^\/api\/projects\/[^/]+\/avatars(?:\/[^/]+)?$/.test(p)) return read ? 'project:read' : 'task:create';
  if (/^\/api\/organizations\/[^/]+$/.test(p) && method === 'DELETE') return 'organization:delete';
  if (/^\/api\/organizations\/[^/]+/.test(p)) return read ? 'organization:read' : 'organization:edit';
  if (/^\/api\/tasks\/[^/]+\/(responsibility|subscribers)/.test(p)) return p.endsWith('/subscribers') ? 'task:subscribe' : 'task:assign';
  // Requesting an explanation spends the organization's model credit and
  // appends to the timeline, so it is a conversation write, not a read.
  if (/^\/api\/tasks\/[^/]+\/explanations$/.test(p)) return read ? 'task:conversation:read' : 'task:conversation:message';
  // Every caller may learn its own authority; the answer never widens it.
  if (p === '/api/authorization/me') return read ? 'none' : undefined;
  // Why the caller may (or may not) do something: it explains only what the caller may already see.
  if (p === '/api/authorization/explain') return read ? 'none' : undefined;
  // The engine's measured cost (and, on staging, its shadow comparisons): the installation's operators.
  if (p === '/api/authorization/engine') return read ? 'diagnostic:read' : undefined;
  if (p === '/api/authorization/profiles' && read) return 'task:create';
  if (p === '/api/authorization/escalation-targets' || p === '/api/authorization-requests')
    return read ? 'task:read' : 'task:create';
  if (/^\/api\/authorization-requests\/[^/]+\/resolve$/.test(p)) return 'task:read';
  if (p.startsWith('/api/authorization') || p.startsWith('/api/audit')) return read ? 'authorization:read' : 'authorization:write';
  if (p.startsWith('/api/accounts') || p.startsWith('/api/git-profiles')) return read ? 'credential:read' : 'credential:write';
  if (p === '/api/credentials/policy') {
    if (url?.searchParams.get('taskId')) return 'task:edit';
    if (url?.searchParams.get('projectId')) return 'project:settings:write';
    return 'credential:write';
  }
  if (p.startsWith('/api/credentials')) return read ? 'credential:read' : 'credential:write';
  // Vault items (wiki plans/PLAN-passwords): admin CRUD is credential:write; agent
  // write-back is the narrower vault:store; use/reveal/fill/request attempts
  // need only credential:read — the per-item grant + policy check happens in
  // the handler against the caller's own capability set.
  if (p === '/api/vault/store' || p === '/api/vault/passkey/save' || p === '/api/vault/session/save') return 'vault:store';
  // Deciding a credential request is credential:write, checked in the handler,
  // which also lets a sub-task's parent decline one (src/platform/sub-task-asks.ts).
  // A person's own item is decided by them whatever their level (wiki
  // features/personal-items), so the handler checks credential:read itself
  // for everything else.
  if (/^\/api\/vault\/requests\/[^/]+\/resolve$/.test(p)) return 'none';
  if (p === '/api/vault/import/bitwarden') return 'credential:write';
  // A project's own items are its settings (owner-authority.ts): the handler
  // then checks the item is that project's, or that the caller holds the
  // organization's vault authority for it.
  if (p.startsWith('/api/vault/items')) return read ? 'credential:read' : url?.searchParams.get('projectId') ? 'project:settings:write' : 'credential:write';
  // Linked password managers (password-managers.ts): as the items they back.
  if (p.startsWith('/api/vault/password-managers')) return read ? 'credential:read' : url?.searchParams.get('projectId') ? 'project:settings:write' : 'credential:write';
  // Connectors: describe is read; connect/sync/config/write-back are admin.
  if (p.startsWith('/api/vault/connectors')) return read ? 'credential:read' : 'credential:write';
  if (p.startsWith('/api/vault')) return 'credential:read';
  // The agent-mail inbound webhook authenticates with its own shared secret
  // (like the GitHub webhook), so it needs no capability.
  if (p === '/api/agent-mail/ingest') return 'none';
  // A model gateway's proxy authenticates each request with its turn's token.
  if (p === '/api/model-gateway' || p.startsWith('/api/model-gateway/')) return 'none';
  // Incoming webhooks authenticate each delivery with the hook's own secret.
  if (/^\/api\/hooks\/[^/]+$/.test(p)) return 'none';
  if (p === '/api/payments/stripe/callback' || p === '/api/payments/stripe/webhook') return 'none';
  if (p === '/api/subscriptions/webhook' || p === '/api/subscriptions/paddle/webhook'
    || p === '/api/subscriptions/paddle/checkout-config') return 'none';
  if (p.startsWith('/api/cards') || p.startsWith('/api/payments')) return read ? 'payment:read' : 'payment:write';
  // Installation-wide outbound email is operator configuration (settings:write),
  // like the mailbox provider. The connected secret never leaves the vault.
  if (p === '/api/email' || p.startsWith('/api/email/')) return read ? 'settings:read' : 'settings:write';
  if (/^\/api\/settings\/project\//.test(p)) return read ? 'project:settings:read' : 'project:settings:write';
  if (p.startsWith('/api/settings')) return read ? 'settings:read' : 'settings:write';
  if (p.startsWith('/api/defaults/')) return 'task:read';
  if (p === '/api/mcp' || p.startsWith('/api/mcp/')) {
    return read ? 'profile:read' : url?.searchParams.get('projectId') ? 'project:settings:write' : 'organization:edit';
  }
  if (p.startsWith('/api/profiles')) {
    const scoped = Boolean(url?.searchParams.get('projectId') || url?.searchParams.get('organizationId'));
    return scoped ? (read ? 'profile:read' : 'profile:write') : (read ? 'settings:read' : 'settings:write');
  }
  if (p === '/api/models' || p === '/api/models/benchmarks' || p === '/api/schema' || p === '/api/events/catalog' || p === '/api/contributions') return 'workflow:read';
  if (p === '/api/search' && read) return 'none'; // each project is authorized in searchEverywhere
  if (p === '/api/search/fields') return 'task:read';
  if (p === '/api/attachments' || p === '/api/files') return 'task:create';
  if (p === '/api/conversation-imports' || p === '/api/conversation-imports/share') return 'task:create';
  // Reading one back is a read of the task content it belongs to. The exact match
  // above does not cover `/api/attachments/:id`, which therefore fell through to the
  // conservative fallback — an implicit binding for a route that serves task bytes.
  if (p.startsWith('/api/attachments/')) return 'task:read';
  if (p.startsWith('/api/workflows')) return read ? 'workflow:read' : (p.includes('/install') ? 'workflow:install' : 'workflow:edit');
  // `/api/agent-queue*` is a queue surface too, but it does NOT start with
  // `/api/queue`, so it used to fall through to the conservative fallback:
  // `settings:write` at the gateway against `queue:write` in the service layer,
  // which 403'd a maintainer who legitimately holds `queue:*`.
  if (p.startsWith('/api/agent-queue')) return read ? 'queue:read' : 'queue:write';
  // Agent work in quota order, and the places people drag it to (wiki features/quota-scheduling).
  if (p.startsWith('/api/scheduling/')) return read ? 'queue:read' : 'queue:write';
  if (p.startsWith('/api/queue')) return read ? 'queue:read' : 'queue:write';
  if (p === '/api/projects') return read ? 'project:read' : 'project:create';
  if (/^\/api\/projects\/[^/]+$/.test(p)) return read ? 'project:read' : method === 'DELETE' ? 'project:delete' : 'project:edit';
  if (/^\/api\/projects\/[^/]+\/transfer$/.test(p)) return 'project:read';
  if (/^\/api\/projects\/[^/]+\/folder$/.test(p)) return 'project:edit';
  if (/^\/api\/projects\/[^/]+\/reorder$/.test(p)) return 'project:edit';
  if (/^\/api\/projects\/[^/]+\/execution-policy$/.test(p)) return read ? 'project:settings:read' : 'project:settings:write';
  if (/^\/api\/projects\/[^/]+\/(defaults|settings)/.test(p)) return read ? 'project:settings:read' : 'project:settings:write';
  if (/^\/api\/projects\/[^/]+\/explanation-settings$/.test(p)) return read ? 'project:settings:read' : 'project:settings:write';
  if (/^\/api\/projects\/[^/]+\/members/.test(p)) return read ? 'project:read' : 'project:edit';
  // The tavya CLI (wiki planned/tavya-cli). Grants to read a resource are a
  // read, whatever the method; saving one is a settings write (or a task edit).
  if (/^\/api\/projects\/[^/]+\/workspace$/.test(p) || /^\/api\/projects\/[^/]+\/git-credential$/.test(p)) return 'repository:read';
  // The Files page: data under it also needs project:settings:read, checked there.
  if (/^\/api\/projects\/[^/]+\/files(?:\/raw|\/views|\/manifest)?$/.test(p)) return 'repository:read';
  // The apps' offline files (wiki features/offline-files): each pin's project is authorized in the handler.
  if (p === '/api/offline-files/check' && method === 'POST') return 'none';
  // Changing Files: who may write where (a task's world, a branch) is decided there.
  if (/^\/api\/projects\/[^/]+\/files\/(?:changes|uploads(?:\/[^/]+)?|plan)$/.test(p)) return 'repository:read';
  if (/^\/api\/tasks\/[^/]+\/file-location$/.test(p)) return 'task:read';
  // Another task's files: whoever may read its conversation, decided in the service (a task it cannot see answers as none).
  if (/^\/api\/tasks\/[^/]+\/files(?:\/read|\/search)?$/.test(p) && read) return 'none';
  if (/^\/api\/projects\/[^/]+\/artifacts$/.test(p)) return 'task:read';
  // Public links to a snapshot of a path: anyone who reads Files sees them; making or revoking one is its own capability.
  if (/^\/api\/projects\/[^/]+\/file-shares$/.test(p)) return read ? 'repository:read' : 'project:files:share';
  if (/^\/api\/organizations\/[^/]+\/cli-git-credentials$/.test(p)) return read ? 'organization:read' : 'organization:edit';
  if (/^\/api\/projects\/[^/]+\/secrets\/values$/.test(p)) return 'project:secret:use';
  if (/^\/api\/projects\/[^/]+\/resources\/[^/]+\/read-grant$/.test(p)) return 'project:settings:read';
  if (/^\/api\/tasks\/[^/]+\/workspace$/.test(p) || /^\/api\/tasks\/[^/]+\/resources\/[^/]+\/read-grant$/.test(p)) return 'task:read';
  // A fixed, read-only look at what the task's agents left in its world: what
  // diagnosing a live task needs, without exec's task:edit (any command).
  if (/^\/api\/tasks\/[^/]+\/agent-diagnostics$/.test(p) && read) return 'diagnostic:read';
  if (/^\/api\/tasks\/[^/]+\/resources\/[^/]+\/append-grant$/.test(p) || /^\/api\/tasks\/[^/]+\/(?:import-local|exec)$/.test(p)) return 'task:edit';
  if (/^\/api\/projects\/[^/]+\/(?:repositories|repository-sources|checkout)(?:\/|$)/.test(p))
    return read ? 'repository:read' : 'repository:write';
  if (/^\/api\/projects\/[^/]+\/github-merge-eligibility$/.test(p)) return 'project:read';
  if (/^\/api\/projects\/[^/]+\/resources/.test(p)) return read ? 'project:settings:read' : 'project:settings:write';
  if (/^\/api\/projects\/[^/]+\/(?:secrets|services|environment)(?:\/|$)/.test(p))
    return read ? 'project:settings:read' : 'project:settings:write';
  if (/^\/api\/tasks\/[^/]+\/resources/.test(p)) return read ? 'task:read' : 'task:review:execute';
  if (/^\/api\/tasks\/[^/]+\/resource-candidates/.test(p)) return read ? 'task:read' : 'task:review:execute';
  if (/^\/api\/projects\/[^/]+\/readiness$/.test(p)) return 'task:read';
  // The computer quote (wiki features/compute-routing § Quote): a read; raising a task's ceiling edits it.
  if (/^\/api\/(?:projects|tasks)\/[^/]+\/computer-route$/.test(p)) return 'task:read';
  if (/^\/api\/tasks\/[^/]+\/computer-price$/.test(p)) return 'task:edit';
  // Making a project run itself rewrites its Task defaults (wiki features/autonomy).
  if (/^\/api\/projects\/[^/]+\/autonomy$/.test(p)) return read ? 'project:read' : 'project:settings:write';
  // A co-ordinator's default role text, for the task form (wiki features/coordinator § Role prompt).
  if (/^\/api\/projects\/[^/]+\/coordinator-role$/.test(p)) return 'project:read';
  if (/^\/api\/projects\/[^/]+\/tasks/.test(p)) return read ? 'task:read' : 'task:create';
  // Project events: reading needs the event stream; emitting can start runs.
  if (/^\/api\/projects\/[^/]+\/events$/.test(p)) return read ? 'task:event:read' : 'task:create';
  if (p === '/api/events' && !read) return 'task:create';
  if (/^\/api\/project-events\/[^/]+$/.test(p)) return 'task:event:read';
  if (/^\/api\/tasks\/[^/]+\/follow-up-triggers(?:\/[^/]+)?$/.test(p)) return read ? 'task:read' : 'task:edit';
  // A task's to-do list (wiki features/task-todos): whoever may message it may change it.
  if (/^\/api\/tasks\/[^/]+\/todos(?:\/[^/]+)?$/.test(p)) return read ? 'task:read' : 'task:conversation:message';
  // A task's bookmarks (wiki features/bookmarks): shared pins, changed by whoever may message it.
  if (/^\/api\/tasks\/[^/]+\/bookmarks(?:\/[^/]+)?$/.test(p)) return read ? 'task:read' : 'task:conversation:message';
  // An MCP server's question to a person (wiki features/mcp-elicitation): whoever reads the task sees it;
  // the handler lets only the people it asks answer, in a live session.
  if (/^\/api\/tasks\/[^/]+\/elicitations(?:\/[^/]+(?:\/dismiss)?)?$/.test(p)) return 'task:read';
  // A series' keys: a run of the series may correct them, so the API decides who may write.
  if (/^\/api\/tasks\/[^/]+\/keys$/.test(p)) return 'task:read';
  if (/^\/api\/projects\/[^/]+\/(?:task-store|automations)(?:\/[^/]+)?$/.test(p)) return read ? 'task:read' : 'task:create';
  if (/^\/api\/projects\/[^/]+\/webhooks$/.test(p)) return read ? 'project:settings:read' : 'project:settings:write';
  if (/^\/api\/webhooks\/[^/]+(?:\/rotate)?$/.test(p)) return 'project:settings:write';
  if (/^\/api\/projects\/[^/]+\/search$/.test(p)) return 'task:read';
  if (/^\/api\/projects\/[^/]+\/(tags|views)$/.test(p)) return read ? 'task:read' : 'task:edit';
  if (/^\/api\/(tags|views)\//.test(p)) return read ? 'task:read' : 'task:edit';
  if (/^\/api\/projects\/[^/]+\/templates$/.test(p) || /^\/api\/templates\/[^/]+$/.test(p)) return read ? 'task:read' : 'task:create';
  // Reading the task is what the gateway checks; saving where it is asked to, the API.
  if (/^\/api\/tasks\/[^/]+\/template$/.test(p)) return 'task:read';
  if (/^\/api\/projects\/[^/]+\/workflow-pins$/.test(p)) return read ? 'workflow:read' : 'workflow:edit';
  if (/^\/api\/projects\/[^/]+\/propose-workflow-edit$/.test(p)) return 'workflow:edit';
  if (/\/(events|timing)$/.test(p) || p === '/api/activity') return 'task:event:read';
  if (/\/(sessions|agents|conversation(?:\.jsonl)?|fork-history)$/.test(p)) return 'task:conversation:read';
  if (/\/fork-agent$/.test(p)) return 'task:conversation:fork';
  if (p === '/api/agent/git/publish') return 'task:git:publish';
  if (p === '/api/agent/git/import' || p === '/api/agent/git/refresh-upstream') return 'task:git:import';
  if (p.startsWith('/api/agent/github/actions')) return read ? 'github:actions:read' : 'github:actions:write';
  if (p === '/api/agent/resource-candidates') return 'task:review:write';
  if (p === '/api/agent/escalate' || p === '/api/agent/escalation-targets'
    || p === '/api/agent/permission-requests' || /^\/api\/agent\/permission-requests\/[^/]+\/withdraw$/.test(p)) return 'task:escalate';
  if (p === '/api/permission-requests' || /^\/api\/permission-requests\/[^/]+\/resolve$/.test(p)) return 'task:read';
  if (p === '/api/repository-access-requests' || /^\/api\/repository-access-requests\/[^/]+\/resolve$/.test(p)) return 'task:read';
  if (p === '/api/agent/notify') return 'task:conversation:message';
  if (p === '/api/agent/collaboration/request'
    || /^\/api\/agent\/collaboration\/[^/]+\/cancel$/.test(p)) return 'task:conversation:message';
  if (/\/(?:file|open-command|file-checkout)$/.test(p)) return 'task:conversation:read';
  if (/\/review-action/.test(p) || /\/artifact$/.test(p) || /\/preview\//.test(p) || /\/desktop$/.test(p)) return 'task:review:execute';
  if (/\/artifacts(?:\/promote)?$/.test(p) || /^\/api\/artifacts\//.test(p)) return read ? 'task:read' : 'task:review:execute';
  if (/\/preview-leases$/.test(p) || /^\/api\/preview-leases\//.test(p)) return read ? 'task:read' : 'task:review:execute';
  if (/\/signal$/.test(p) || /^\/api\/tasks\/[^/]+\/agents\/[^/]+\/stop$/.test(p)) return 'task:signal';
  if (/^\/api\/tasks\/[^/]+\/pending-messages$/.test(p)) return 'task:conversation:read';
  if (/^\/api\/tasks\/[^/]+\/messages(?:\/[^/]+)?$/.test(p)) return 'task:conversation:message';
  if (/\/escalate$/.test(p)) return 'task:escalate';
  if (p.startsWith('/api/tasks/')) return read ? 'task:read' : method === 'DELETE' ? 'task:delete' : 'task:edit';
  if (p === '/api/skills') return 'skill:write';
  return undefined;
}

// Constant-time string comparison for secrets, so a caller can't recover a
// secret byte-by-byte from response timing. Length is compared first (its
// leakage is negligible for high-entropy secrets).
function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function capabilityForRequest(method: string, p: string, url?: URL): string | undefined {
  const explicit = routeCapability(method, p, url);
  if (explicit) return explicit === 'none' ? undefined : explicit;
  // Uncataloged routes fail toward broad-read / admin-write rather than open.
  return method === 'GET' ? 'project:read' : 'settings:write';
}

type DownloadableProvider = 'claude' | 'codex';
/** Pending decisions per task: those that still notify, and all of them. */
type ApprovalCounts = Map<string, { notify: number; pending: number }>;
/** Opens the calling task's page on one of `domains`, origin-verified. */
type TaskPageOpener = (domains: string[]) => Promise<{ session: import('../autonomy/cdp.js').CdpSession; origin: string }>;

function downloadableProvider(value: unknown): DownloadableProvider | undefined {
  return value === 'claude' || value === 'codex' ? value : undefined;
}

/** Stable UUID for a generated native history. Keeping it stable means repeated
 * downloads produce the same install/fork command and overwrite the same local
 * session file instead of littering the CLI history on every click. */
function conversationExportSessionId(taskId: string, role: string, provider: DownloadableProvider): string {
  const hex = crypto.createHash('sha256').update(`karmax-conversation/${taskId}/${role}/${provider}`).digest('hex').slice(0, 32).split('');
  hex[12] = '4';
  hex[16] = ['8', '9', 'a', 'b'][Number.parseInt(hex[16]!, 16) % 4]!;
  const value = hex.join('');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

function providerHomeFromSessionFile(provider: DownloadableProvider, filename: string): string | undefined {
  const marker = `${path.sep}${provider === 'codex' ? 'sessions' : 'projects'}${path.sep}`;
  const at = filename.indexOf(marker);
  return at > 0 ? filename.slice(0, at) : undefined;
}

/** Resolve stored session metadata without searching other config homes. A task
 * with legacy metadata that lacks its source home falls back to a generated
 * transcript export instead of sweeping the installation by opaque id. */
async function storedConversationSession(store: Store, taskId: string, intentId: string | undefined, role: string,
  providerHint?: unknown, metadataOnly = false, histories?: HistoryArchive): Promise<{ id?: string; provider?: DownloadableProvider; home?: string; source?: string }> {
  const sessionTaskId = role === 'confirm' ? (intentId ?? taskId) : taskId;
  const id = (await store.kvGet(`session:${sessionTaskId}:${role}`)) || undefined;
  let home: string | undefined;
  let metadataProvider: DownloadableProvider | undefined;
  try {
    const meta = JSON.parse((await store.kvGet(`sessionmeta:${sessionTaskId}:${role}`)) ?? '{}');
    home = meta.home ? String(meta.home) : undefined;
    metadataProvider = downloadableProvider(meta.provider);
  } catch { /* legacy metadata can be incomplete or malformed */ }
  const hinted = downloadableProvider(providerHint);
  if (!id) return { provider: hinted ?? metadataProvider, home };
  // A record moved to the object store is fetched back to be read, but only
  // looked up to say whether it can be (wiki features/agent-history-archive).
  if (metadataOnly) {
    const archived = await histories?.archivedProvider(id);
    if (archived) return { id, provider: archived, ...(home ? { home } : {}), source: 'archived' };
  } else await histories?.restore(id);
  const candidates = [...new Set([hinted, metadataProvider, 'codex', 'claude'])]
    .filter((provider): provider is DownloadableProvider => provider === 'codex' || provider === 'claude');
  for (const provider of candidates) {
    // Discovery for the task page only needs availability. Full copy/lineage
    // validation belongs to the explicit export, which can read a large history.
    const source = metadataOnly && provider === 'codex'
      ? (home && validCodexSessionId(id) ? localCodexFiles(home).find(file => path.basename(file).endsWith(`${id}.jsonl`)) : undefined)
      : findProviderSession({ provider, session: id, srcHome: home });
    if (source) return { id, provider, home: home ?? providerHomeFromSessionFile(provider, source), source };
  }
  return { id, provider: hinted ?? metadataProvider, home };
}

/** An OpenCode agent's session, which is kept as its export (a cloud world's)
 * or in this machine's own OpenCode: `opencode import` takes it as it is. */
async function storedOpenCodeSession(store: Store, taskId: string, role: string):
  Promise<{ id: string; available: boolean; read: () => Promise<Buffer | undefined> } | undefined> {
  const id = (await store.kvGet(`session:${taskId}:${role}`)) || undefined;
  let meta: { provider?: string; home?: string } = {};
  try { meta = JSON.parse((await store.kvGet(`sessionmeta:${taskId}:${role}`)) ?? '{}'); } catch { /* legacy metadata */ }
  if (!id || meta.provider !== 'opencode' || !validAcpSessionId(id)) return undefined;
  const kept = fs.existsSync(hostAcpSessionFile('opencode', id));
  return { id, available: kept || !store.hosted,
    read: async () => readHostAcpSession('opencode', id) ?? (store.hosted ? undefined : await exportLocalOpenCodeSession(meta.home || undefined, id)) };
}

function requestHeaders(headers: Record<string, string | string[] | undefined>): Headers {
  const out = new Headers();
  for (const [key, value] of Object.entries(headers)) {
    if (Array.isArray(value)) for (const v of value) out.append(key, v);
    else if (value !== undefined) out.set(key, value);
  }
  return out;
}

function principalFromBody(value: unknown): PrincipalRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('principal is required');
  const candidate = value as Record<string, unknown>;
  if (candidate.kind === 'user' && typeof candidate.userId === 'string' && candidate.userId) return { kind: 'user', userId: candidate.userId };
  if (candidate.kind === 'team' && typeof candidate.teamId === 'string' && candidate.teamId) return { kind: 'team', teamId: candidate.teamId };
  if (candidate.kind === 'task-agent' && typeof candidate.taskId === 'string' && typeof candidate.role === 'string' && candidate.taskId && candidate.role)
    return { kind: 'task-agent', taskId: candidate.taskId, role: candidate.role };
  if (candidate.kind === 'avatar' && typeof candidate.avatarId === 'string' && candidate.avatarId)
    return { kind: 'avatar', avatarId: candidate.avatarId };
  throw new Error('invalid principal reference');
}

function projectPrincipalFromBody(value: unknown, organizationId: string): ProjectPrincipalRef {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const candidate = value as Record<string, unknown>;
    if (candidate.kind === 'organization' && candidate.organizationId === organizationId)
      return { kind: 'organization', organizationId };
  }
  return principalFromBody(value);
}

/** What a refused grant tells the client: which agent, so the console can ask
 * about exactly that one (`chooseAuthorizationGrant`). */
function grantRefusal(e: unknown): { code?: string; participant?: string; authorization?: AuthorizationSelection; credentialGrants?: string[] } {
  const error = e as { code?: unknown; participant?: unknown; authorization?: AuthorizationSelection; credentialGrants?: unknown } | undefined;
  return {
    ...(error?.code ? { code: String(error.code) } : {}),
    ...(typeof error?.participant === 'string' ? { participant: error.participant,
      ...(error.authorization ? { authorization: error.authorization } : {}) } : {}),
    ...(Array.isArray(error?.credentialGrants) ? { credentialGrants: error.credentialGrants.map(String) } : {}),
  };
}

/** `credentialGrants` of a gap or request body: vault grants, else absent. */
function credentialGrantsFromBody(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.length ? value.map(String) : undefined;
}

/** `acceptAttenuation`: `true` for every agent, or the participant keys. */
function attenuationAcceptance(value: unknown): boolean | string[] | undefined {
  if (value === true) return true;
  return Array.isArray(value) ? value.map(String) : undefined;
}

function authorizationSelectionFromBody(value: unknown): AuthorizationSelection | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.level !== 'string' || typeof candidate.scope !== 'string') return undefined;
  return {
    level: candidate.level,
    scope: candidate.scope as AuthorizationSelection['scope'],
    ...(Array.isArray(candidate.projectIds) ? { projectIds: candidate.projectIds.map(String) } : {}),
  };
}

function legacyAuthorizationSelection(profileId: unknown): AuthorizationSelection {
  const level = String(profileId ?? 'developer');
  if (level === 'god') return { level: 'god', scope: 'global' };
  if (level === 'administrator' || level === 'operator') return { level: 'administrator', scope: 'organization' };
  return { level: ['viewer', 'developer', 'maintainer'].includes(level) ? level : 'developer', scope: 'organization' };
}

function isWorldHandle(value: unknown): value is Record<string, unknown> & { kind: string; id: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.kind === 'string' && candidate.kind.length > 0
    && typeof candidate.id === 'string'
    && typeof candidate.root === 'string'
    && typeof candidate.branch === 'string'
    && typeof candidate.base === 'string';
}

function worldHandleIsRemote(handle: { kind: string; provider?: unknown }): boolean {
  const provider = typeof handle.provider === 'string' ? handle.provider : handle.kind;
  return !LOCAL_WORLD_KINDS.includes(provider);
}

function isTaskView(value: Record<string, unknown>): boolean {
  return typeof value.taskId === 'string'
    && typeof value.workflow === 'string'
    && typeof value.stage === 'string'
    && typeof value.status === 'string'
    && Array.isArray(value.actions)
    && !!value.state
    && typeof value.state === 'object';
}

// SPA path for an organization's settings page (/<org>/settings). Falls back to
// the pre-organization /settings alias, which the client still resolves, when the
// org (or its slug) is unknown.
async function organizationSettingsPath(store: Store, organizationId: string): Promise<string> {
  const slug = (await store.getOrganization(organizationId))?.slug;
  return slug ? `/${slug}/settings` : '/settings';
}

async function userProfilePath(store: Store, organizationId: string): Promise<string> {
  const slug = (await store.getOrganization(organizationId))?.slug;
  return slug ? `/${slug}/profile` : '/profile';
}

/**
 * Build the public wire projection of gateway data. Provider handles are
 * capabilities: even though they contain no API key, exposing sandbox ids,
 * repository locations, or recovery metadata creates an unnecessary second
 * interface to the execution plane. Clients get only availability + provider;
 * every operation remains an authenticated gateway request scoped to a task.
 */
export function toPublicPayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toPublicPayload);
  if (!value || typeof value !== 'object' || Buffer.isBuffer(value)) return value;
  if (isWorldHandle(value)) return { kind: value.kind };
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return value;

  const input = value as Record<string, unknown>;
  const taskView = isTaskView(input);
  const state = input.state && typeof input.state === 'object' && !Array.isArray(input.state)
    ? input.state as Record<string, unknown>
    : undefined;
  const handle = isWorldHandle(input.world)
    ? input.world
    : isWorldHandle(state?.recoveryWorld) ? state.recoveryWorld : undefined;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(input)) {
    if (key === 'recoveryWorld' && isWorldHandle(item)) continue;
    if (taskView && key === 'world') continue;
    if (taskView && key === 'worldPath' && handle && (worldHandleIsRemote(handle) || isComputerless(handle.kind))) continue;
    out[key] = toPublicPayload(item);
  }
  if (taskView) {
    // A failure a task waits on is shown as every error answer is: in plain
    // words, without the command that failed or this server's folders.
    const waiting = out.waitingFor as { reason?: unknown; detail?: unknown } | undefined;
    if (waiting?.reason === 'error' && typeof waiting.detail === 'string')
      out.waitingFor = { ...waiting, detail: publicErrorMessage(waiting.detail, serverRoots()) };
    // A task without a computer has no workspace: no terminal, files or previews.
    out.worldAvailable = !(handle && isComputerless(handle.kind)) && Boolean(handle || input.worldPath);
    if (handle) {
      out.worldProvider = handle.provider ?? handle.kind;
      const handleMeta = handle.meta && typeof handle.meta === 'object'
        ? handle.meta as Record<string, unknown>
        : undefined;
      if (handleMeta?.environmentFlavor === 'desktop') out.worldDesktop = true;
      // The wiki checkout's folder name (never its location), so citations of
      // wiki files link to the wiki view rather than to a file handoff.
      const wiki = worldRepos(handle as unknown as WorldHandle).find((repo) => repo.role === 'project-wiki');
      if (wiki?.root) out.worldWiki = wiki.root.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop();
    }
  }
  return out;
}

/** The folders this server keeps its own things in, never named to a caller (publicErrorMessage). */
function serverRoots(): string[] {
  return [paths().home, paths().content, os.tmpdir(), process.cwd()];
}

/** Conventional gateway port. If it's taken we walk upward (findFreePortFrom),
 *  so the UI URL stays stable across restarts. Override with KARMAX_PORT. */
export const DEFAULT_GATEWAY_PORT = 4505;
/** Online password guessing: this many failures per address or account lock sign-in for the window. */
const LOGIN_MAX_FAILURES = 10;
const LOGIN_FAILURE_WINDOW_MS = 15 * 60_000;
const GIT_PASS_AUTO_SYNC_BACKSTOP_MS = 15 * 60_000;
/** How long a live event socket reuses a task visibility decision (LT-15)
 * when nothing in this process has changed authorization: the bound for
 * revocations made by another replica. */
const SOCKET_DECISION_TTL_MS = 5_000;
/** How often an event socket finds its organizations again without a local change (grants another process wrote). */
const SOCKET_REACH_REFRESH_MS = 30_000;
/** The console tab a request came from; that tab's own socket is not told of its writes. */
const CONSOLE_CLIENT_HEADER = 'x-tavya-client';
/** A browser's event socket can die without a close (sleep, network change,
 * NAT expiry). Each side checks the other this often: the gateway with protocol
 * pings, the console with an application `ping` it can see answered. */
/** Messages a /ws client may send before the gateway has authorized it; more are dropped. */
const EARLY_SOCKET_MESSAGES = 16;
const EVENT_SOCKET_PING_MS = 30_000;
/** Past this much unsent data a socket gets only the latest streamed text. */
const LIVE_OUTPUT_BUFFER_BYTES = 64 * 1024;
/** A watching socket gets these only for the task it shows (RQ-16)… */
const WATCHED_TASK_EVENTS = new Set(['agent.output', 'timing']);
/** …and these only from its own project; lifecycle events still reach inbox and insights. */
const TASK_DETAIL_EVENTS = new Set([...WATCHED_TASK_EVENTS, 'agent.activity', 'conversation.message', 'conversation.explanation']);
/** The longest an Ask waits for its reply (`waitMs`): a voice assistant's patience. */
const ASK_REPLY_WAIT_MAX_MS = 10_000;
const EXPLANATIONS_OFF = 'Explanations are turned off';

const USER_CAPS = ['*'];
const PREVIEW_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const MAX_PREVIEW_REQUEST_BYTES = 16 * 1024 * 1024;
const MAX_TERMINAL_TICKETS_PER_SESSION = 8;
const PREVIEW_REQUEST_HEADERS = new Set([
  'accept', 'accept-language', 'content-type', 'if-match', 'if-modified-since',
  'if-none-match', 'if-unmodified-since', 'range', 'user-agent',
]);

/** See `Gateway.routeDecision`. `required` is absent for routes that need no capability. */
type RouteDecision =
  | { required?: undefined; allowed: true; scope: { projectId?: string; taskId?: string; organizationId?: string } }
  | { required: string; allowed: boolean; scope: { projectId?: string; taskId?: string; organizationId?: string };
    checked: Awaited<ReturnType<TokenAuthority['check']>> };

/** What a task agent would ask for with `request_permission` to get past a
 * refusal: the missing capability, or the project its scope lacks. People
 * have no task to extend, and other organizations cannot be requested. */
function permissionRequestFor(checked: { ok: boolean; missing?: string; reason?: string },
  record: ScopedToken | undefined, target?: { projectId?: string; organizationId?: string }): { capabilities: string[]; projectIds?: string[] } | undefined {
  if (checked.ok || !record || record.kind !== 'agent' || record.taskId === '*') return undefined;
  if (checked.missing) return checked.missing.includes('*') ? undefined : { capabilities: [checked.missing] };
  if (target?.projectId && record.projectIds?.length && !record.projectIds.includes(target.projectId)
    && target.organizationId && target.organizationId === record.organizationId)
    return { capabilities: [], projectIds: [target.projectId] };
  return undefined;
}

/** Runs in a world: `ok` when the folder exists inside the world root (links resolved). */
const TERMINAL_CWD_PROBE = `const fs = require('node:fs'), path = require('node:path');
const [root, dir] = JSON.parse(process.argv[1]);
try { const r = fs.realpathSync(root), d = fs.realpathSync(dir);
  if ((d === r || d.startsWith(r + path.sep)) && fs.statSync(d).isDirectory()) process.stdout.write('ok'); } catch {}`;

interface Session {
  user: string;
  apiToken: string;
  userId?: string;
  /** The browser (identity) session this one stands for, when it does. */
  identitySessionId?: string;
  email?: string;
  expiresAt?: number;
  /** The app grant (CLI login, MCP client, personal token) this session stands for. */
  appGrant?: AppGrant;
}

/** Enterprise SSO as the sign-in card shows it: configured, and whether its
 * provider is registered yet (audit R-11). While the IdP is unreachable the
 * button stays visible but disabled, so an organization that requires SSO sees
 * why nobody can sign in rather than no way in at all. */
function ssoSession(identity: { oidcProviderId?: string; ssoAvailable: boolean } | undefined) {
  return identity?.oidcProviderId
    ? { providerId: identity.oidcProviderId, ...(identity.ssoAvailable ? {} : { unavailable: true }) } : null;
}

/** `merge` of an offline edit's write: where and when it was made, for a copy's name; undefined when malformed. */
function offlineEditOrigin(raw: unknown): OfflineEditOrigin | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw === true ? {} : undefined;
  const value = raw as Record<string, unknown>;
  if (value.device !== undefined && typeof value.device !== 'string') return undefined;
  if (value.at !== undefined && !Number.isFinite(value.at)) return undefined;
  if (value.tz !== undefined && !Number.isFinite(value.tz)) return undefined;
  return { ...(value.device ? { device: String(value.device).slice(0, 80) } : {}), ...(value.at !== undefined ? { at: Number(value.at) } : {}),
    ...(value.tz !== undefined ? { tz: Number(value.tz) } : {}) };
}

export class Gateway {
  private sessions = new Map<string, Session>();
  private passwordlessSession?: Promise<{ sid: string; session: Session }>;
  private closing = false;
  private terminalStarts = new Set<Promise<void>>();
  private terminalStops = new Set<() => Promise<void>>();
  private requestGuards = new WeakMap<http.IncomingMessage, () => Promise<void>>();
  private terminalTickets = new Map<string, { taskId: string; session: Session; expiresAt: number }>();
  private personDecisions = new Map<string, { caps: Promise<Capability[] | undefined>; until: number; seq: number; subject: AuthoritySubject }>();
  private requestLimits = new ClientRequestLimits();
  /** Visits to the public site, and what crawlers fetch of it (wiki features/site-analytics). */
  private siteAnalytics!: SiteAnalytics;
  /** Which beacon paths are public pages, by the gateway's own routing: path → canonical path or null, briefly cached. */
  private sitePaths = new Map<string, { page: string | null; until: number }>();
  private artifactUrlSigner?: ArtifactUrls;
  private get artifactUrls(): ArtifactUrls { return this.artifactUrlSigner ??= new ArtifactUrls(this.deps.broker); }
  /** Failed sign-ins per client address and per account. Better Auth's own
   *  limiter only sees `auth.handler` traffic; `/api/login` calls the API
   *  directly, so without this a password could be guessed online. */
  private loginFailures = new Map<string, { count: number; until: number }>();
  private server?: http.Server;
  /** Host-machine affordances (`pass` import, host filesystem paths, a local
   *  checkout to `cd` into) are only offered to the machine karmax runs on. */
  private get hostLocal(): boolean { return this.deps.hostLocal ?? hostLocal(); }
  private get siteName(): Promise<string> { return (async () => { return siteNameOf((await this.deps.store.getSettings('global', 'appearance')));  })(); }
  /** Runs review "run" actions (dev servers, scripts) in the task's world. */
  private reviewActions!: ReviewActionRunner;
  private attachments = new AttachmentStore();
  /** Discovery spawns provider CLIs (seconds): pages read the last catalog while
   *  one background load per organization refreshes it. */
  private modelCatalog = new SwrCache<string, ModelCatalog>((organizationId) => this.discoverModels(organizationId), 5 * 60_000);
  private get artificialAnalysis(): ArtificialAnalysis {
    return this.deps.artificialAnalysis ??= new ArtificialAnalysis({ apiKey: process.env[ARTIFICIAL_ANALYSIS_KEY_ENV] });
  }
  private identityTokens = new Map<string, { apiToken: string; fingerprint: string; expiresAt: number; userId: string }>();
  private fanout!: DurableEventFanout;
  private changes = new ChangeNotices();
  /** Remotes verified during this gateway process. Persisted links are retried
   * once after every restart so interrupted first pushes self-heal. */
  private wikiWork = new Set<Promise<void>>();
  /** Projects whose local wiki repository this gateway process has ensured. */
  private wikiLocalReady = new Set<string>();
  /** App grants and the OAuth server they come from (`oauth-routes.ts`). */
  private appGrants!: AppGrants;
  private signOutService?: SignOutEverywhere;
  private signOutEverywhere(): SignOutEverywhere {
    return this.signOutService ??= new SignOutEverywhere({ store: this.deps.store, api: this.deps.api, grants: this.appGrants,
      identity: this.deps.identity });
  }

  /** An administrator signed someone out everywhere (an installation's) or
   * stopped what acts for them in `organizationId` (an organization's): they
   * are told by email, as a security notice. */
  private async tellSignedOut(req: http.IncomingMessage, userId: string, by: string, organizationId?: string): Promise<void> {
    try {
      if (!this.deps.email || !(await this.deps.email.configured())) return;
      const user = (await this.deps.identity?.userById(userId));
      if (!user?.email) return;
      const site = (await this.siteName);
      const organization = organizationId ? (await this.deps.store.getOrganization(organizationId))?.name ?? 'an organization' : undefined;
      const who = by.startsWith('user:') ? ((await this.deps.identity?.userById(by.slice(5)))?.name ?? 'An administrator') : 'An administrator\'s agent';
      const link = `${this.publicUrl(req)}/`;
      const { emailHtml } = await import('../auth/identity.js');
      const [subject, heading, text, next] = organization
        ? [`Your tasks in ${organization} were stopped`, 'Your tasks were stopped',
          `${who}, an administrator of ${organization}, stopped every task there that acted for you and revoked your tokens for it.`,
          'Authorize again what you want to keep:']
        : [`You were signed out of ${site} everywhere`, 'You were signed out everywhere',
          `${who}, an administrator of ${site}, signed you out everywhere. Your tasks that acted for you have stopped.`,
          'Sign in again to carry on, and authorize again what you want to keep:'];
      await this.deps.email.send({ to: user.email, subject, text: `${text}\n\n${next}\n\n${link}`,
        html: emailHtml(heading, text, organization ? 'Open' : 'Sign in', link,
          'If you did not expect this, reply to your administrator.', site) });
    } catch (error) { console.error('[sign-out] notice failed:', error instanceof Error ? error.message : error); }
  }
  private oauthRoutes!: OAuthRoutes;
  private desktopReleases!: DesktopReleases;
  /** Marks the remote MCP server's loopback `/api` calls as this gateway's own. */
  private loopbackSecret = crypto.randomBytes(24).toString('hex');
  private loopbackUrl?: string;
  private wikiRemotesReady = new Set<string>();
  private wikiRemotesProvisioning = new Set<string>();
  private wikiRemoteRetryAfter = new Map<string, number>();
  /** Holds CDP sessions across a passkey enroll/login click (PLAN-passwords §8). */
  private passkeys?: import('../autonomy/passkey.js').PasskeyManager;
  private pendingPolicyAcceptances = new Map<string, { versions: Record<string, string>; expiresAt: number }>();
  private stopLoginPoolSync?: () => void;
  private gitPassAutoSyncTimer?: AsyncInterval;
  /** Preserve every observed push while keeping one Git/GPG operation per
   *  organization in flight. A push arriving mid-sync queues one more refresh. */
  private gitPassAutoSyncRuns = new Map<string, Promise<void>>();

  /** The permission engine (src/platform/authz): every access decision here goes through it. */
  private get authz() { return this.deps.api?.engine ?? engineFor(this.deps); }

  constructor(private deps: GatewayDeps) {
  }

  static async create(deps: GatewayDeps) {
    const instance = new Gateway(deps);
    await instance.initialize(deps);
    return instance;
  }

  private async initialize(deps: GatewayDeps) {
    this.siteAnalytics = deps.siteAnalytics ?? new SiteAnalytics(deps.store);
    // The API reads other tasks' files through the same reader as Files (wiki features/task-files).
    // Lazily, so a reader is built only when one is read; a partial API (tests) has no such hook.
    if (deps.api && 'setProjectFiles' in deps.api) deps.api.setProjectFiles(() => this.projectFiles());

    // A phone app's grant is a handle on its console session (wiki features/phone-apps).
    const identity = deps.identity;
    this.appGrants = new AppGrants(deps.store, identity ? { sessions: {
      state: (id) => identity.sessionState(id), end: (id) => identity.endSession(id) } } : {});
    this.desktopReleases = deps.desktopReleases ?? new DesktopReleases({ repo: process.env.KARMAX_DESKTOP_RELEASES_REPO });
    this.oauthRoutes = new OAuthRoutes({ store: deps.store, grants: this.appGrants, authorization: deps.authorization,
      oauth: new OAuthServer(deps.store, this.appGrants, { fetchMetadata: deps.oauthMetadataFetch }),
      hostLocal: () => this.hostLocal,
      bearerValid: async (token) => isAppBearer(token) ? !!(await this.appGrantAuth(token)) : !!(await deps.tokens.verify(token)),
      loopback: () => this.loopbackUrl ? { baseUrl: this.loopbackUrl, headers: { 'x-karmax-loopback': this.loopbackSecret } } : undefined,
      userName: async (userId) => deps.identity?.userById(userId),
      startAppSession: identity ? (userId, headers) => identity.startAppSession(userId, headers) : undefined });
    if (deps.identity) {
      // A principal token minted for an app grant names the grant as its session.
      deps.tokens.connectIdentitySessions((sessionId, userId) => sessionId.startsWith('grant_')
        ? this.appGrants.live(sessionId, userId) : deps.identity!.sessionActive(sessionId, userId));
      deps.identity.connectSessionRevocation?.(async userId => {
        // Sessions live in the identity database, outside the Store's watch:
        // the person's connections check theirs again.
        authorityChanged({ principals: [`user:${userId}`] });
        for (const [key, cached] of this.identityTokens) if (cached.userId === userId) {
          this.identityTokens.delete(key);
          await deps.tokens.revoke(cached.apiToken);
        }
      });
      deps.identity.connectOrganizationNames(async () => (await deps.store.organizationNameReservations()));
      deps.identity.connectAccountClosure?.(async id => Boolean(await deps.store.kvGet(`account-closed:${id}`)));
      deps.store.connectUserNames(async () => (await deps.identity!.listUsers()));
    }
    this.reviewActions = new ReviewActionRunner(deps.worlds, deps.store, deps.runners, deps.worldAccess, deps.resources,
      (taskId) => this.taskSecrets(taskId));
    this.fanout = (await DurableEventFanout.create(deps.store, deps.bus));
    // A task landing or a branch moving changes its project's files (change-notices.ts):
    // one listener for the whole gateway, whichever process recorded the event.
    this.fanout.on((event, projectId) => {
      if (projectId && filesChangedByEvent(event)) return this.filesChanged([projectId]);
    });
    // Device OAuth finishes in the provider CLI after `/accounts/connect` has
    // returned. Refreshing only in that request races the eventual auth.json and
    // leaves a visibly connected login absent from the runnable coordinator pool.
    this.stopLoginPoolSync = deps.login?.onStateChange(async (state) => {
      await this.refreshLoginPool();
      // A renewed sign-in withdraws its "sign in again" notice at once.
      const { notifyCredentialAttention } = await import('../agent/credential-health.js');
      await notifyCredentialAttention({ store: this.deps.store, configHomes: this.deps.configHomes }, Date.now(), [state.organizationId])
        .catch(() => undefined);
      if (!state.loggedIn) return;
      const credential = enumerateCredentials(await gatherCredentialSources({
        configHomes: this.deps.configHomes,
        broker: this.deps.broker,
        organizationId: state.organizationId,
      })).find((candidate) => candidate.provider === state.provider && candidate.account === state.account);
      // A completed provider login is not enough to clear quarantine on its own:
      // prove the new credential can read live subscription usage, then let the
      // coordinator's compare-and-set transition only needs-attention → available.
      if (credential) await this.refreshUsage(credential.key, state.organizationId).catch(() => undefined);
    });
  }

  private timingListeners = new Set<(enabled: boolean) => void>();
  private operationalMetrics?: GatewayMetrics;
  private timingPoll?: AsyncInterval;
  private timingValue = false;
  private timingReadAt = -Infinity;
  private timingRead?: Promise<void>;
  private async cachedTimingEnabled(): Promise<boolean> {
    if (Date.now() - this.timingReadAt >= 1000) {
      this.timingRead ??= this.refreshTiming().finally(() => { this.timingRead = undefined; });
      await this.timingRead;
    }
    return this.timingValue;
  }
  private async refreshTiming(): Promise<void> {
    const enabled = await timingEnabled(this.deps.store);
    this.timingReadAt = Date.now();
    if (enabled === this.timingValue) return;
    this.timingValue = enabled;
    for (const listener of this.timingListeners) listener(enabled);
  }
  /** One poll per gateway, shared by all sockets; catches other gateway writes. */
  private async watchTiming(listener: (enabled: boolean) => void): Promise<() => void> {
    (await this.refreshTiming());
    this.timingListeners.add(listener);
    listener(this.timingValue);
    this.timingPoll ??= new AsyncInterval(() => this.refreshTiming(), 1000);
    return () => {
      this.timingListeners.delete(listener);
      if (!this.timingListeners.size) { void this.timingPoll?.stop(); this.timingPoll = undefined; }
    };
  }

  /** Tell the projects' readers their files changed (`area: 'files'`; wiki
   * features/live-updates): the apps' offline copies re-check their pins. */
  private async filesChanged(projectIds: Iterable<string>, client?: unknown): Promise<void> {
    for (const projectId of new Set(projectIds)) {
      const organizationId = await this.deps.store.projectOrganizationAsync(projectId).catch(() => undefined);
      const tab = clientId(client);
      if (organizationId) this.changes.publish({ area: 'files', organizationId, projectId, ...(tab ? { client: tab } : {}) });
    }
  }

  /** The live event stream (`/ws`): every durable event the caller may read. */
  private async eventStream(ws: import('ws').WebSocket, req: http.IncomingMessage): Promise<void> {
    const lifetime = socketLifetime(ws);
    // What a console sends as its socket opens (its watch, the desktop app's
    // push device) arrives while this still reads who the socket is: held
    // until the handler below listens, or it would be dropped (CI #3338).
    const early: import('ws').RawData[] = [];
    let handle: ((data: import('ws').RawData) => Promise<void>) | undefined;
    ws.on('message', (data: import('ws').RawData) => {
      if (handle) void handle(data);
      else if (early.length < EARLY_SOCKET_MESSAGES) early.push(data);
    });

    const url = new URL(req.url ?? '/', 'http://localhost');
    const auth = await this.socketAuth(req, url);
    if (!auth) { ws.close(4401, 'unauthorized'); return; }
    if (ws.readyState !== WebSocketClient.OPEN) return;
    // A person's socket stands on their session and their access, anything
    // else on its token (and its ancestors and delegations). It decides again
    // when a change touches what it stands on, never for another principal's
    // token churn: every agent turn revokes its token, and re-deciding every
    // socket each time was the 2026-10 load test's first wall.
    const person = !!(auth.userId && this.deps.authorization);
    const dependencies = person ? undefined : await this.deps.tokens.dependencies(auth.apiToken);
    const scoped = person ? await this.deps.tokens.verify(auth.apiToken) : dependencies?.record;
    if (!person && !scoped) { ws.close(4401, 'unauthorized'); return; }
    const subject = { principals: new Set(dependencies?.principals ?? [`user:${auth.userId}`]), projects: new Set(dependencies?.projects),
      organizations: new Set(dependencies?.organizations), tokens: dependencies?.tokens, delegations: dependencies?.delegations } satisfies AuthoritySubject;
    const delivery = new TimingDelivery(async row => (await this.deps.store.appendEvent({ taskId: row.taskId,
      type: 'timing', ts: row.wallMs, payload: { ...row } })), async () => (await this.cachedTimingEnabled()),
      async (context, sink) => (await installationTiming(this.deps.store, context, sink)));
    const syncTiming = (enabled: boolean) => {
      try { ws.send(JSON.stringify({ type: 'timing.setting', enabled })); } catch { /* disconnected */ }
    };
    const offTiming = (await this.watchTiming(syncTiming));
    lifetime.add(offTiming);
    if (lifetime.closed) return;
    // What this tab shows (RQ-16). Until it says, it gets every readable event.
    // A page reconnecting names it in the address, so what it missed is
    // filtered as its live events are.
    const urlId = (name: string) => url.searchParams.get(name) || null;
    let watch: { projectId: string | null; taskId: string | null } | undefined =
      url.searchParams.has('project') || url.searchParams.has('task') ? { projectId: urlId('project'), taskId: urlId('task') } : undefined;
    let answered = true;
    let forgetPushDevice: (() => void) | undefined;
    lifetime.add(() => forgetPushDevice?.());
    ws.on('pong', () => { answered = true; });
    const pinger = setInterval(() => {
      try {
        if (!answered) { ws.terminate(); return; }
        answered = false;
        ws.ping();
      } catch { /* closing */ }
    }, EVENT_SOCKET_PING_MS);
    pinger.unref?.();
    lifetime.add(() => clearInterval(pinger));
    handle = async (data: import('ws').RawData) => {
      if (data.toString().length > 1024) return;
      try {
        const message = JSON.parse(data.toString());
        if (message?.type === 'ping') {
          if (ws.readyState === WebSocketClient.OPEN) ws.send('{"type":"pong"}');
          return;
        }
        // The desktop app's console names its push device (desktop-push.ts): only its person's own, one per socket.
        if (message?.type === 'push-device') {
          const sockets = this.deps.desktopPush;
          if (!sockets || !person || typeof message.deviceId !== 'string') return;
          const device = (await this.deps.store.listPushSubscriptions(auth.userId!)).find((entry) => entry.id === message.deviceId);
          forgetPushDevice?.();
          forgetPushDevice = undefined;
          if (device?.kind !== 'desktop' || lifetime.closed) return;
          forgetPushDevice = sockets.announce(device.id, auth.userId!, (push) => {
            if (ws.readyState !== WebSocketClient.OPEN || ws.bufferedAmount > 2 * 1024 * 1024) return false;
            ws.send(JSON.stringify(push));
            return true;
          });
          return;
        }
        if (message?.type === 'watch') {
          const id = (value: unknown) => value == null ? null : typeof value === 'string' ? value : undefined;
          const projectId = id(message.projectId), taskId = id(message.taskId);
          if (projectId !== undefined && taskId !== undefined) watch = { projectId, taskId };
          return;
        }
        (await delivery.acknowledge(message));
      } catch { /* invalid observation */ }
    };
    for (const data of early.splice(0)) void handle(data);
    const watched = (ev: KarmaxEvent, projectId?: string) => !watch || ev.taskId === watch.taskId
      || (projectId === watch.projectId ? !WATCHED_TASK_EVENTS.has(ev.type) : !TASK_DETAIL_EVENTS.has(ev.type));
    // Decide visibility once and reuse it (LT-15): a streaming agent publishes
    // several events a second. A person's decision depends on the project, a
    // token's on the task too (task:manage-own). It lasts until a change
    // touches what this socket stands on, until a token-based socket's token
    // expires, and at most SOCKET_DECISION_TTL_MS, which bounds changes made
    // by another process or replica.
    let generation = 0;
    const decisions = new Map<string, { allowed: Promise<boolean>; until: number; generation: number }>();
    const mayRead = (projectId: string | undefined, taskId: string): Promise<boolean> => {
      const key = person ? projectId ?? '' : `${projectId ?? ''}\0${taskId}`;
      const cached = decisions.get(key);
      if (cached && cached.until > Date.now() && cached.generation === generation) return cached.allowed;
      if (decisions.size >= 4096) decisions.clear();
      if (projectId) subject.projects.add(projectId);
      // Read before deciding: a change committed while the check runs moves it again.
      const decidedIn = generation;
      const allowed = (async () => {
        // A person's socket decides from their grants as they stand now: its
        // token keeps the capabilities it was minted with for ten minutes, so
        // a narrowed grant would otherwise wait for it to rotate (GW-13).
        if (person) return !!projectId && allows((await this.personCaps(auth, projectId)), 'task:event:read');
        return (await this.authz.check(auth.apiToken, 'task:event:read', projectId ? { projectId, taskId } : undefined)).ok;
      })();
      // A failed lookup is not a decision: the next event asks again.
      allowed.catch(() => { if (decisions.get(key)?.allowed === allowed) decisions.delete(key); });
      // A person's decision does not depend on the socket token, so it does not
      // expire with it; a token's does.
      decisions.set(key, { allowed, generation: decidedIn, until: Math.min(Date.now() + SOCKET_DECISION_TTL_MS,
        person ? Infinity : scoped?.expiresAt ?? Infinity) });
      return allowed;
    };
    // Streamed text supersedes itself, so a client that has fallen behind gets
    // only each agent's latest text once its buffer drains, never every window
    // (#396 review item 2). Everything else keeps its order and the hard bound.
    const heldOutput = new Map<string, { ev: KarmaxEvent & { seq?: number }; projectId?: string; siblingAttempt?: boolean }>();
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const releaseHeld = () => {
      drainTimer ??= setTimeout(() => {
        drainTimer = undefined;
        if (ws.readyState !== WebSocketClient.OPEN) return;
        if (ws.bufferedAmount > LIVE_OUTPUT_BUFFER_BYTES) { releaseHeld(); return; }
        const held = [...heldOutput.values()];
        heldOutput.clear();
        for (const { ev, projectId, siblingAttempt } of held) void deliver(ev, projectId, siblingAttempt);
      }, 100);
      drainTimer.unref?.();
    };
    lifetime.add(() => { if (drainTimer) clearTimeout(drainTimer); });
    const deliver = async (ev: KarmaxEvent & { seq?: number }, projectId?: string, siblingAttempt?: boolean) => {
      // Reconnect/backfill from durable state rather than allowing a slow
      // browser's send queue to grow without bound.
      if (ws.readyState !== WebSocketClient.OPEN) return;
      if (!watched(ev, projectId)) return;
      if (ev.type === 'agent.output' && (ev.payload as { source?: unknown }).source === 'assistant') {
        const key = `${ev.taskId}\0${String((ev.payload as { role?: unknown }).role ?? '')}`;
        heldOutput.delete(key);
        if (ws.bufferedAmount > LIVE_OUTPUT_BUFFER_BYTES) { heldOutput.set(key, { ev, projectId, siblingAttempt }); releaseHeld(); return; }
      }
      if (ws.bufferedAmount > 2 * 1024 * 1024) {
        ws.close(1013, 'Client fell behind; reconnect to refresh');
        return;
      }
      if (ev.type === 'timing' && !(await this.cachedTimingEnabled())) return;
      if (scoped?.projectId && projectId !== scoped.projectId) return;
      if (!(await mayRead(projectId, ev.taskId).catch(() => false))) return;
      try {
        const payload = ev.payload as Record<string, unknown>;
        const timingDeliveryId = (ev.type === 'agent.activity' && payload.kind === 'message' && payload.title
          || ev.type === 'agent.output' && payload.source === 'assistant' && payload.text)
          ? (await delivery.offer({ taskId: ev.taskId, turnId: typeof payload.turnId === 'string' ? payload.turnId : undefined,
            workflowRunId: typeof payload.workflowRunId === 'string' ? payload.workflowRunId : undefined,
            attempt: typeof payload.attempt === 'number' ? payload.attempt : undefined })) : undefined;
        if (ws.readyState !== WebSocketClient.OPEN) return;
        ws.send(JSON.stringify({ ...(toPublicPayload(ev) as Record<string, unknown>), projectId,
          ...(siblingAttempt ? { siblingAttempt } : {}), ...(timingDeliveryId ? { timingDeliveryId } : {}) }));
      } catch { /* ignore */ }
    };
    // The organizations whose events this socket is offered: its person's
    // (their grants and memberships, and their teams'), or its token's. Every
    // event is still decided above; this only keeps other tenants' away.
    const audience = async (): Promise<FanoutAudience> => {
      if (person) {
        const reach = await this.deps.store.personReachAsync(auth.userId!);
        subject.principals = new Set([`user:${auth.userId}`, ...reach.teams.map((id) => `team:${id}`), ...reach.memberOf.map((id) => `organization:${id}`)]);
        subject.organizations = new Set(reach.organizations);
        return reach.all ? 'all' : new Set(reach.organizations);
      }
      if (scoped!.organizationId) return new Set([scoped!.organizationId]);
      const projects = [scoped!.projectId, ...(scoped!.projectIds ?? [])].filter((id): id is string => !!id);
      if (!projects.length) return 'all';
      const organizations = new Set<string>();
      for (const projectId of projects) {
        const organizationId = await this.deps.store.projectOrganizationAsync(projectId);
        if (organizationId) { organizations.add(organizationId); subject.organizations.add(organizationId); }
      }
      return organizations;
    };
    let routed: FanoutAudience;
    try { routed = await audience(); } catch { ws.close(1013, 'Try again later'); return; }
    if (lifetime.closed) return;
    // Writes no event describes (change-notices.ts): to the connections of
    // whoever may read what was written, except the tab that wrote it. A
    // person's own state (their inbox) reaches only their own connections.
    const tab = clientId(url.searchParams.get('client'));
    const self = scoped ? resolveCallerIdentity(scoped, auth.userId).humanSubject?.userId : auth.userId;
    let subscription: FanoutSubscription | undefined;
    const sendNotice = async (notice: NumberedNotice) => {
      if (ws.readyState !== WebSocketClient.OPEN || (notice.client && notice.client === tab)) return;
      if (notice.personal) { if (notice.personal !== self) return; }
      else {
        const organizations = subscription?.reads() ?? routed;
        if (!notice.organizationId || (organizations !== 'all' && !organizations.has(notice.organizationId))) return;
        if (scoped?.projectId && notice.projectId !== scoped.projectId) return;
        // What a project holds is its readers'; an organization-wide write
        // (a project made, a view saved) is told to its people, not to tokens.
        if (notice.projectId ? !(await mayRead(notice.projectId, notice.taskId ?? '').catch(() => false)) : !person) return;
      }
      if (ws.readyState !== WebSocketClient.OPEN || ws.bufferedAmount > 2 * 1024 * 1024) return;
      const { personal, client: _client, seq, ...scope } = notice;
      try { ws.send(JSON.stringify({ type: 'changed', ...scope, ...(personal ? { own: true } : {}), cursor: `${this.changes.epoch}:${seq}` })); } catch { /* closing */ }
    };
    // Catching up (wiki features/live-updates § Catching up): a page that lost
    // its socket names the last event and notice it had. It hears what it
    // missed, then `hello` with where the live stream starts — or, when that
    // cannot be told (too much, or another gateway process), `resync`, and it
    // reads again what it shows. Live notices wait for the missed ones.
    const after = url.searchParams.get('after');
    const resuming = after !== null;
    const noticeCursor = url.searchParams.get('notices') ?? '';
    const missedNotices = resuming ? this.changes.since(noticeCursor) : [];
    const noticeHead = this.changes.head();
    const noticesSent = (async () => { for (const notice of missedNotices ?? []) await sendNotice(notice); })();
    lifetime.add(this.changes.on(async (notice) => { await noticesSent; await sendNotice(notice); }));
    subscription = this.fanout.on(deliver, () => ws.close(1013, 'Client fell behind; reconnect to refresh'), routed, {
      // A cursor of another gateway process (a deploy: every page at once)
      // reads the page again anyway: no use reading the log for it.
      after: resuming && missedNotices ? Number(after) : -1, limit: MAX_RESUME_EVENTS,
      caughtUp: async (replayed, head) => {
        await noticesSent;
        if (ws.readyState !== WebSocketClient.OPEN) return;
        const resync = resuming && (!replayed || !missedNotices);
        try { ws.send(JSON.stringify({ type: 'hello', seq: head, cursor: `${this.changes.epoch}:${noticeHead}`, ...(resync ? { resync } : {}) })); } catch { /* closing */ }
      },
    });
    lifetime.add(subscription);
    // A change to what the socket stands on drops its decisions and finds its
    // organizations again (a failed lookup keeps the previous ones); so does a
    // slow timer, for grants another process wrote.
    let reaching = false, reachAgain = false;
    const reach = () => {
      if (reaching) { reachAgain = true; return; }
      reaching = true;
      void (async () => {
        do {
          reachAgain = false;
          try { const next = await audience(); if (!lifetime.closed) subscription!.audience(next); } catch { /* the next change or tick retries */ }
        } while (reachAgain && !lifetime.closed);
      })().finally(() => { reaching = false; });
    };
    const relevant = (change: AuthorityChange) => affects(change, subject);
    lifetime.add(onAuthorityChange((change) => { if (relevant(change)) { generation++; reach(); } }));
    const reachTimer = setInterval(reach, SOCKET_REACH_REFRESH_MS);
    reachTimer.unref?.();
    lifetime.add(() => clearInterval(reachTimer));
    // The credential the socket was opened with: a revoked token, a signed-out
    // session, a closed account ends it.
    keepAuthorized(ws, lifetime, async () => person ? this.sessionLive(auth) : !!(await this.deps.tokens.verify(auth.apiToken)),
      { relevant, code: 4401, reason: 'credential no longer valid' });
  }

  /** Whether a review-action process id was started for `taskId`. Ids are
   *  guessable, so the task in the route is the authority, not the id. */
  private async reviewActionBelongsTo(procId: string, taskId: string): Promise<boolean> {
    const live = this.reviewActions.get(procId);
    if (live) return live.taskId === taskId;
    const durable = (await this.deps.store.execution(procId));
    return !!durable && durable.taskId === taskId && durable.kind === 'review-action';
  }

  private githubWebhookSweep?: Promise<void>;
  private githubEventsIngest?: GithubEvents;
  private connectionTimer?: ReturnType<typeof setInterval>;
  private connectionSweep?: Promise<void>;
  private connections(): ServiceConnections | undefined {
    if (!this.deps.serviceConnections && this.deps.broker) {
      const githubApp = this.deps.githubApp;
      // MCP servers that authorize through GitHub sign in with the deployment's GitHub App.
      this.deps.serviceConnections = new ServiceConnections(this.deps.store, this.deps.broker, undefined, undefined, githubApp && {
        account: (userId) => githubApp.activeUserAccountId(userId),
        token: (userId, accountId) => githubApp.userAccessToken(userId, { accountId }),
        authorizationUrl: async (organizationId, userId) => githubApp.userAuthorizationUrl(
          (await this.deps.store.createGithubInstallState(organizationId, userId, { returnTo: 'connection' })), (await this.githubPublicUrl())),
      });
    }
    const service = this.deps.serviceConnections;
    if (service && !service.elicitations) service.elicitations = this.elicitations();
    return service;
  }
  private elicitationService?: McpElicitations;
  /** MCP servers' questions to people (wiki features/mcp-elicitation): cards, answers, and telling the agent. */
  private elicitations(): McpElicitations | undefined {
    if (!this.deps.broker) return undefined;
    return this.elicitationService ??= new McpElicitations({ store: this.deps.store, broker: this.deps.broker, authorization: this.deps.authorization,
      emit: (event) => this.emitTaskEvent(event),
      tell: (taskId, role, text) => this.deps.api.resumeAfterCredentialDecision(taskId, text, role) });
  }
  private sweepConnections(): void {
    if (!this.githubWebhookSweep && this.deps.githubApp?.retryWebhooks) {
      this.githubWebhookSweep = this.deps.githubApp.retryWebhooks(async (result) => { await this.dispatchGithubWebhook(result); })
        .catch((error) => console.warn('[github] webhook retry failed', error))
        .finally(() => { this.githubWebhookSweep = undefined; });
    }
    if (this.connectionSweep || !this.connections()) return;
    this.connectionSweep = this.connections()!.reconcile(async (c) => {
      const task = (await this.deps.store.getTask(c.taskId!));
      if (!task || ['done', 'cancelled', 'failed'].includes(task.lastView?.status ?? '')) return true;
      // A sign-in that did not finish leaves its card up to try again (admin_docs #6):
      // asking again only refreshes it, so the agent is told not to.
      const unfinished = c.status === 'expired' && (c.attempt || c.reconnects || c.mcp)
        ? `the sign-in did not finish${c.attempt?.error ? ` — ${c.attempt.error}` : ''}` : undefined;
      const stays = 'Its card stays in this task’s Approval requests for another try, and the task resumes once it is connected; do not request it again (that only re-sends the same card).';
      const message = c.status === 'active' && c.reconnects
        ? `${c.label} was signed in again${c.scopes?.length ? `, asking for ${scopeLabels(c.scopes).map((s) => s.label).join('; ')}` : ''}. Retry with connection ${c.id}: it and every connection to this account now use the new sign-in.`
        : c.status === 'active'
        ? `${c.label} is connected. Use list_connections, search_connection_tools, and execute_connection_tool with connection ${c.id}. The account is authorized for this task; continue the requested work.`
        : c.reconnects
        ? `${c.label} was not signed in again (${unfinished ?? 'declined'}); the account works as before.${unfinished ? ` ${stays}` : ''} Continue without the missing access or explain what it needs.`
        : unfinished
        ? `${c.label}: ${unfinished}. ${stays} Continue independent work, or tell the person what stops the sign-in.`
        : `${c.label} connection is ${c.status}. Continue without it or explain the remaining connection step.`;
      const result = await this.deps.api.resumeAfterCredentialDecision(c.taskId!, message, c.role ?? 'do');
      if (result.resumed) (await this.emitTaskEvent({ taskId: c.taskId!, type: 'connection.resolved', ts: Date.now(),
        payload: { requestId: c.id, connectionId: c.id, status: c.status } }));
      return result.resumed;
    }).catch((error) => console.warn('[connections] sweep failed; the next one retries:', error instanceof Error ? error.message : String(error)))
      .finally(() => { this.connectionSweep = undefined; });
  }

  /** Read each organization request ledger once per response, not once per row.
   * Task list projections must never hydrate every task's transcript again.
   * `notify` leaves out decisions dismissed from the inbox; `pending` keeps them,
   * because a dismissed decision still blocks its agent. */
  private async approvalCounts(organizationId: string): Promise<ApprovalCounts> {
    const counts: ApprovalCounts = new Map();
    const add = (taskId: string | undefined, dismissed = false) => {
      if (!taskId) return;
      const count = counts.get(taskId) ?? { notify: 0, pending: 0 };
      count.pending += 1;
      if (!dismissed) count.notify += 1;
      counts.set(taskId, count);
    };
    for (const request of (await new VaultItems(this.deps.store, this.deps.broker, undefined, organizationId)
      .requests({ status: 'pending' }))) add(request.taskId, !!request.dismissed);
    for (const request of (await new PermissionRequests(this.deps.store, organizationId).requests({ status: 'pending' })))
      add(request.taskId, !!request.dismissed);
    for (const request of (await new AuthorizationRequests(this.deps.store, organizationId).requests({ status: 'pending' })))
      if (request.target.kind === 'task') add(request.target.taskId, !!request.dismissed);
    for (const connection of (await this.connections()?.all()) ?? [])
      if (['requested', 'connecting'].includes(connection.status)) add(connection.taskId, !!connection.dismissed);
    if (this.deps.githubApp) for (const request of (await new RepositoryAccessRequests({ store: this.deps.store, githubApp: this.deps.githubApp })
      .requests(organizationId, { status: 'pending' }))) add(request.taskId, !!request.dismissed);
    // MCP servers' open questions (wiki features/mcp-elicitation).
    for (const { value } of (await this.deps.store.kvEntries(ELICITATION_PREFIX))) {
      try {
        const r = JSON.parse(value) as McpElicitation;
        if (r.organizationId === organizationId && r.status === 'open') add(r.taskId, !!r.dismissed);
      } catch { /* unreadable: skipped */ }
    }
    return counts;
  }

  /** A list row says what it waits for now — a machine, or why a model login is not given yet — as the task's page does (KarmaxApi.withLiveWait). */
  private async liveWait(taskId: string, view: TaskView | undefined, waits: Map<string, MachineWait>): Promise<TaskView | undefined> {
    return view ? this.deps.api.withLiveWait(taskId, view, waits) : view;
  }

  private async withApprovalRequests(view: TaskView | undefined, taskId: string,
    counts?: ApprovalCounts): Promise<TaskView | undefined> {
    if (!view) return view;
    if (!counts) {
      const organizationId = (await this.deps.store.taskAttribution(taskId))?.organizationId;
      counts = organizationId ? (await this.approvalCounts(organizationId)) : new Map();
    }
    // A task that is done or cancelled waits on nobody (settleTaskRequests):
    // whatever it asked for is no longer an approval anyone owes it.
    const asking = (status?: string) => !SETTLES_REQUESTS.has(status ?? '');
    const count = asking(view.status) ? counts.get(taskId) : undefined;
    // Sub-task and fork lineage panels flag a task's approval exactly as its list row does.
    const flag = <T extends ChildTaskSummary>(summary: T): T => {
      const approvalRequests = asking(summary.lastView?.status) ? counts.get(summary.id)?.notify : undefined;
      return approvalRequests && summary.lastView ? { ...summary, lastView: { ...summary.lastView, approvalRequests } } : summary;
    };
    const subTaskSummaries = view.subTaskSummaries?.map(flag);
    const forkSummaries = view.forkSummaries?.map(flag);
    const forkSourceSummaries = view.forkSourceSummaries?.map(flag);
    return { ...view, ...(subTaskSummaries ? { subTaskSummaries } : {}), ...(forkSummaries ? { forkSummaries } : {}),
      ...(forkSourceSummaries ? { forkSourceSummaries } : {}),
      approvalRequests: count?.notify || undefined, pendingDecisions: count?.pending || undefined };
  }

  private async credentialRequestView(request: CredentialAccessRequest, organizationId: string, readerUserId?: string): Promise<CredentialAccessRequest> {
    const task = (await this.deps.store.getTask(request.taskId));
    const project = task && (await this.deps.store.getProject(task.projectId));
    if (!task || project?.organizationId !== organizationId) return request;
    // A person's item: whose it is, and the ask in words (wiki features/personal-items).
    const found = request.ownerUserId && request.itemId
      ? await new VaultItems(this.deps.store, undefined, undefined, organizationId).decisionItem(request.itemId).catch(() => undefined) : undefined;
    // Only my tasks: nobody but its owner learns even its name.
    const personal = found && found.ownerUserId !== readerUserId && normalizeSharing(found.sharing).visibility === 'private'
      ? { ...found, label: 'a private item', domains: [] } : found;
    if (personal !== found) request = { ...request, name: undefined, domain: undefined };
    const requester = personal?.ownerUserId ? await this.deps.store.taskPersonUserId(task.id) : undefined;
    const owner = personal?.ownerUserId ? { owner: { userId: personal.ownerUserId, name: (await this.deps.store.userDisplayName(personal.ownerUserId)) ?? 'a member' },
      ...(requester ? { requester: { userId: requester, name: (await this.deps.store.userDisplayName(requester)) ?? 'a member' } } : {}),
      ask: await personalRequestTitle(this.deps.store, task.id, request.mode, personal.ownerUserId, personal.label, personal.type), label: personal.label } : {};
    return { ...(await withDecisionMaker(this.deps.store, request)), ...owner, task: { id: task.id, ...(task.num != null ? { num: task.num } : {}),
      title: task.title, projectId: task.projectId } };
  }

  private async emitTaskEvent(event: { taskId: string; type: string; ts: number; payload: Record<string, unknown> }): Promise<number> {
    const seq = (await this.deps.store.appendEvent(event));
    this.deps.bus.emit({ ...event, seq });
    return seq;
  }

  private async explanationSettings(projectId?: string, organizationId?: string): Promise<{
    organizationId: string;
    organizationOwn: Partial<ExplanationSettings>;
    projectOwn: Partial<ExplanationSettings>;
    inherited: ExplanationSettings;
    effective: ExplanationSettings;
  }> {
    const project = projectId ? (await this.deps.store.getProject(projectId)) : undefined;
    const orgId = project?.organizationId ?? organizationId ?? 'org_personal';
    const organizationOwn = ((await this.deps.store.getSettings(`organization:${orgId}`, 'explanation'))
      ?? (orgId === 'org_personal' ? (await this.deps.store.getSettings('global', 'explanation')) : undefined)
      ?? {}) as Partial<ExplanationSettings>;
    const projectOwn = ((projectId ? (await this.deps.store.getSettings(projectId, 'explanation')) : undefined)
      ?? {}) as Partial<ExplanationSettings>;
    const inherited = normalizeExplanationSettings(organizationOwn, DEFAULT_EXPLANATION_SETTINGS);
    const effective = normalizeExplanationSettings(projectOwn, inherited);
    return { organizationId: orgId, organizationOwn, projectOwn, inherited, effective };
  }

  private explanationSettingsOwn(value: unknown, fallback: ExplanationSettings): Partial<ExplanationSettings> {
    const body = value && typeof value === 'object' ? value as Record<string, unknown> : {};
    const own: Partial<ExplanationSettings> = {};
    for (const key of ['endpoint', 'model', 'prompt'] as const) {
      if (typeof body[key] === 'string' && body[key].trim()) own[key] = body[key].trim();
    }
    // Validate the partial overlay in its inherited context before persisting it.
    try {
      const effective = normalizeExplanationSettings(own, fallback);
      // A hosted cell calls only public HTTPS endpoints (publicModelFetch): say so now, not on first use.
      if (this.deps.hosted && own.endpoint) publicUrl(effective.endpoint);
    } catch (error) {
      throw new ValidationError(error instanceof Error ? error.message : String(error));
    }
    return own;
  }

  private async explanationApiKey(provider: string, organizationId: string, projectId: string, taskId: string): Promise<string | undefined> {
    const aliases = credentialAliases(provider);
    const credentials = enumerateCredentials(await gatherCredentialSources({
      configHomes: this.deps.configHomes,
      broker: this.deps.broker,
      organizationId,
    }));
    const ordered = resolveCredentials(credentials, (await readPolicyLayers(
      async (key) => (await this.deps.store.kvGet(key)), { organizationId, projectId, taskId },
    ))).filter((credential) => credential.kind === 'key');
    const credential = ordered.find((candidate) => aliases.includes(candidate.provider));
    if (!credential) return undefined;
    if (credential.apiKeyHandle) {
      if (!this.deps.broker) return undefined;
      return await this.deps.broker.resolve(credential.apiKeyHandle, { taskId, caps: ['use-credential:*'] });
    }
    return process.env[apiKeyEnv(credential.provider)];
  }

  private async remapCredentialPolicies(organizationId: string, from: string, to?: string): Promise<void> {
    const keys = [credPolicyKey.organization(organizationId)];
    if (organizationId === 'org_personal') keys.push(credPolicyKey.global());
    for (const project of (await this.deps.store.listProjects()).filter((candidate) => candidate.organizationId === organizationId)) {
      keys.push(credPolicyKey.project(project.id));
      for (const task of (await this.deps.store.listTasks(project.id))) keys.push(credPolicyKey.task(task.id));
    }
    for (const key of keys) {
      const policy = parsePolicy((await this.deps.store.kvGet(key)));
      if (policy) (await this.deps.store.kvSet(key, JSON.stringify(remapCredentialPolicy(policy, from, to))));
    }
    // These caches/settings share the stable credential id. Carry them across a
    // rename and remove them on delete so a future key cannot inherit stale state.
    for (const prefix of ['concurrency:', 'usage:']) {
      const value = (await this.deps.store.kvGet(`${prefix}${from}`));
      if (value !== undefined && to) (await this.deps.store.kvSet(`${prefix}${to}`, value));
      (await this.deps.store.kvDelete(`${prefix}${from}`));
    }
  }

  private clientAddress(req: http.IncomingMessage): string {
    return clientAddress(req);
  }

  /** How a person's request was signed in, for its audit row: the browser
   * session or app grant (CLI login, MCP client, personal token) by id, never
   * its secret, and from where. Without it a CLI request and a click in the
   * console were the same row (#737, #747). */
  private requestOrigin(req: http.IncomingMessage, session: Session): Record<string, unknown> {
    const grant = session.appGrant;
    const via = grant ? { kind: grant.kind, grantId: grant.id, name: grant.name }
      : session.identitySessionId ? { kind: 'browser', sessionId: session.identitySessionId } : undefined;
    const userAgent = String(req.headers['user-agent'] ?? '').slice(0, 200);
    return { ...(via ? { via } : {}), ip: this.clientAddress(req), ...(userAgent ? { userAgent } : {}) };
  }
  private loginBlocked(keys: string[]): boolean {
    const now = Date.now();
    for (const [key, record] of this.loginFailures) if (record.until <= now) this.loginFailures.delete(key);
    return keys.some((key) => (this.loginFailures.get(key)?.count ?? 0) >= LOGIN_MAX_FAILURES);
  }
  private noteLoginFailure(keys: string[]): void {
    const now = Date.now();
    for (const key of keys) {
      const record = this.loginFailures.get(key);
      if (record && record.until > now) record.count += 1;
      else this.loginFailures.set(key, { count: 1, until: now + LOGIN_FAILURE_WINDOW_MS });
    }
  }
  private clearLoginFailures(keys: string[]): void {
    for (const key of keys) this.loginFailures.delete(key);
  }

  private async newSession(user = 'me'): Promise<{ sid: string; session: Session }> {
    // Passwordless/password-only local mode predates Better Auth, but still uses
    // the same tenant invariants as hosted mode. Materialize its stable local
    // principal as owner of the migrated personal organization.
    (await this.deps.store.claimPersonalOrganization(user, user === 'me' ? undefined : user));
    for (const project of (await this.deps.store.listProjects()).filter((candidate) => candidate.organizationId === 'org_personal')) {
      if (!(await this.deps.store.userIsProjectMember(project.id, user)))
        (await this.deps.store.setProjectMembership(project.id, { kind: 'user', userId: user }, 'owner'));
    }
    const sid = `s_${crypto.randomBytes(18).toString('hex')}`;
    const apiToken = (await this.deps.tokens.mintPrincipal(`user:${user}`, USER_CAPS)).token;
    const session: Session = { user, userId: user, apiToken, expiresAt: Date.now() + 12 * 60 * 60_000 };
    for (const [key, value] of this.sessions) if ((value.expiresAt ?? Infinity) <= Date.now()) {
      this.sessions.delete(key);
      await this.deps.tokens.revoke(value.apiToken);
    }
    this.sessions.set(sid, session);
    while (this.sessions.size > 128) {
      const [key, value] = this.sessions.entries().next().value!;
      this.sessions.delete(key);
      await this.deps.tokens.revoke(value.apiToken);
    }
    return { sid, session };
  }

  private enqueueGitPassAutoSync(organizationId: string, work: () => Promise<void>): void {
    const prior = this.gitPassAutoSyncRuns.get(organizationId) ?? Promise.resolve();
    const next = prior.catch(() => undefined).then(work).catch((error) => {
      console.warn(`[vault] Git-backed pass automatic sync failed for ${organizationId}: ${error instanceof Error ? error.message : String(error)}`);
    }).finally(() => {
      if (this.gitPassAutoSyncRuns.get(organizationId) === next) this.gitPassAutoSyncRuns.delete(organizationId);
    });
    this.gitPassAutoSyncRuns.set(organizationId, next);
  }

  private async enqueueGitPassPush(event: GithubVaultPushEvent): Promise<void> {
    if (!this.deps.broker || !this.deps.githubApp) return;
    const repository = (await this.deps.store.getRepository(event.repositoryId));
    if (!repository || repository.organizationId !== event.organizationId) return;
    this.enqueueGitPassAutoSync(event.organizationId, async () => {
      const { defaultConnectors } = await import('../autonomy/connectors.js');
      const vault = new VaultItems(this.deps.store, this.deps.broker, undefined, event.organizationId);
      await defaultConnectors(this.deps.store, vault, this.deps.broker, event.organizationId,
        { hostLocal: this.hostLocal, hosted: this.deps.hosted, githubApp: this.deps.githubApp })
        .autoSyncGitPush(repository, event.revision);
    });
  }

  private async enqueueGitPassBackstop(): Promise<void> {
    if (!this.deps.broker) return;
    for (const { id: organizationId } of (await this.deps.store.listOrganizations())) {
      this.enqueueGitPassAutoSync(organizationId, async () => {
        const { defaultConnectors } = await import('../autonomy/connectors.js');
        const vault = new VaultItems(this.deps.store, this.deps.broker, undefined, organizationId);
        const connectors = defaultConnectors(this.deps.store, vault, this.deps.broker, organizationId,
          { hostLocal: this.hostLocal, hosted: this.deps.hosted, githubApp: this.deps.githubApp });
        await connectors.retryWrites({dueOnly:true});
        await connectors.autoSync('pass-git', 'backstop');
      });
    }
  }

  private async dispatchGithubWebhook(result: import('../integrations/github-app.js').GithubWebhookResult): Promise<number> {
    for (const event of result.events ?? []) {
      await this.emitTaskEvent({ taskId: event.taskId, type: event.type, ts: Date.now(), payload: event.payload });
      const task = await this.deps.store.getTask(event.taskId);
      if (task && ['software-dev', 'goal'].includes(task.workflow)
        && Number(String(task.workflowVersion).split('.')[1] ?? 0) >= 20)
        await this.deps.client.workflow.getHandle(event.taskId).signal(WORKFLOW_SIG.providerChanged).catch(() => undefined);
    }
    const recorded = await this.githubEvents.ingest(result);
    for (const event of result.vaultPushes ?? []) await this.enqueueGitPassPush(event);
    // A push to a project's repository (or its wiki's) changes what its Files shows.
    for (const push of result.pushes ?? []) await this.filesChanged([...await this.deps.store.projectIdsForRepository(push.repositoryId),
      ...await this.deps.store.projectIdsForWikiRepository(push.repositoryId)]).catch(() => undefined);
    return recorded;
  }

  /** GitHub deliveries and workflow failures into the project event inbox
   *  (src/integrations/github-events.ts); the deployment monitor uses it too. */
  get githubEvents(): GithubEvents {
    return this.githubEventsIngest ??= new GithubEvents({ api: this.deps.api, store: this.deps.store, tokens: this.deps.tokens });
  }

  private async upgradePrincipal(req: http.IncomingMessage, url: URL): Promise<string | undefined> {
    const preview = await this.previewTarget(req, url);
    if (preview) {
      const lease = preview.lease;
      if (!lease || lease.revokedAt || lease.expiresAt <= Date.now()) return;
      if (!preview.ownHost && configuredPreviewOrigin()) return;
      const current = await this.deps.store.currentWorld(lease.worldId);
      if (!current || (current.generation ?? 1) !== lease.generation) return;
      if (lease.tokenHash) {
        if (!previewTokenMatches(lease.tokenHash, previewCookieValue(req.headers.cookie, lease.id))) return;
      } else {
        const auth = await this.auth(req, lease.projectId, lease.organizationId);
        if (!auth || !(await this.authz.check(auth.apiToken, 'task:read', { projectId: lease.projectId, taskId: lease.taskId })).ok) return;
      }
      return `preview:${lease.id}`;
    }
    if (!['/ws', '/ws/terminal', '/ws/review-action'].includes(url.pathname) || !this.sameOriginRequest(req)) return;
    const ticket = url.pathname === '/ws/terminal' ? this.terminalTickets.get(url.searchParams.get('ticket') ?? '') : undefined;
    // A live ticket admits its person while the session that asked for it is
    // signed in: signing out any other session revokes its cached token early.
    if (ticket && ticket.taskId === url.searchParams.get('taskId') && ticket.expiresAt > Date.now() && ticket.session.userId)
      return await this.sessionLive(ticket.session) ? `user:${ticket.session.userId}` : undefined;
    const auth = ticket && ticket.taskId === url.searchParams.get('taskId') && ticket.expiresAt > Date.now()
      ? ticket.session : await this.socketAuth(req, url);
    if (!auth) return;
    const record = await this.deps.tokens.verify(auth.apiToken);
    return record ? record.principal : undefined;
  }

  async listen(preferredPort = DEFAULT_GATEWAY_PORT): Promise<{ url: string; internalUrl: string; port: number; close: () => Promise<void> }> {
    const port = await findFreePortFrom(preferredPort);
    const bindHost = process.env.KARMAX_HOST?.trim() || '127.0.0.1';
    this.operationalMetrics = new GatewayMetrics(this.deps.memory);
    const server = http.createServer((req, res) => {
      const finish = this.operationalMetrics!.begin(req.url ?? '/');
      res.once('finish', () => finish(res.statusCode));
      res.once('close', () => finish(res.writableFinished ? res.statusCode : 499));
      void this.handle(req, res).catch((e) => this.fail(res, e, req));
    });
    this.server = server;

    // Two WebSocket endpoints, routed by path on upgrade:
    //  /ws          — the live event stream (SPEC §3.3 transport).
    //  /ws/terminal — a PTY against the task's world (cheap check-in, SPEC §5.5).
    const wssEvents = new WebSocketServer({ noServer: true, maxPayload: 4096 });
    const wssTerm = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
    const wssAction = new WebSocketServer({ noServer: true, maxPayload: 4096 });
    const wssPreview = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
    let pendingUpgrades = 0;
    const socketCounts = new Map<string, number>();
    server.on('upgrade', (req, socket, head) => {
      const total = wssEvents.clients.size + wssTerm.clients.size + wssAction.clients.size + wssPreview.clients.size;
      if (this.closing || this.deps.runtimeReady?.() === false || pendingUpgrades >= 64 || total + pendingUpgrades >= 1024) {
        socket.destroy(); return;
      }
      pendingUpgrades++;
      void (async () => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        const principal = await withTimeout(this.upgradePrincipal(req, url), 5000);
        if (!principal || socket.destroyed || this.closing || (socketCounts.get(principal) ?? 0) >= 32) { socket.destroy(); return; }
        const onPreviewOrigin = Boolean(configuredPreviewOrigin() && this.requestIsPreviewOrigin(req));
        const wss = onPreviewOrigin || (url.pathname.startsWith('/preview/') && !configuredPreviewOrigin()) ? wssPreview
          : url.pathname === '/ws' ? wssEvents
          : url.pathname === '/ws/terminal' ? wssTerm : url.pathname === '/ws/review-action' ? wssAction : undefined;
        if (!wss) { socket.destroy(); return; }
        socketCounts.set(principal, (socketCounts.get(principal) ?? 0) + 1);
        socket.once('close', () => {
          const count = (socketCounts.get(principal) ?? 1) - 1;
          if (count) socketCounts.set(principal, count); else socketCounts.delete(principal);
        });
        wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
      })().catch(() => socket.destroy()).finally(() => { pendingUpgrades--; });
    });
    wssEvents.on('connection', (ws, req) => {
      ws.on('error', () => {});
      void this.eventStream(ws, req).catch(() => { try { ws.close(); } catch {} });
    });
    wssTerm.on('connection', (ws, req) => {
      ws.on('error', () => {});
      const starting = this.terminal(ws, req).catch(() => { try { ws.close(); } catch {} });
      this.terminalStarts.add(starting);
      void starting.then(() => this.terminalStarts.delete(starting));
    });
    wssAction.on('connection', (ws, req) => {
      ws.on('error', () => {});
      void this.reviewActionStream(ws, req).catch(() => { try { ws.close(); } catch {} });
    });
    wssPreview.on('connection', (ws, req) => {
      ws.on('error', () => {});
      void this.previewWebSocket(ws, req).catch(() => { try { ws.close(1011, 'preview unavailable'); } catch {} });
    });

    // Wiki repair is best-effort; project/task mutations initialize their own
    // canonical wiki before use, so unrelated projects never delay binding.
    this.trackWikiWork((async () => {
      for (const project of await this.deps.store.listProjects()) {
        if (this.closing) break;
        await this.ensureProjectWiki(project).catch(error => console.warn('[wiki] startup repair failed:', error));
      }
    })().catch(error => console.warn('[wiki] startup scan failed:', error)));
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      server.once('error', onError);
      server.listen(port, bindHost, () => {
        server.off('error', onError);
        // Keep an operational listener after the startup race; errors are exposed
        // by endpoint-specific handling instead of becoming uncaught events.
        server.on('error', () => {});
        resolve();
      });
    });
    const internalUrl = `http://127.0.0.1:${port}`;
    const directHost = bindHost === '0.0.0.0' || bindHost === '::' ? '127.0.0.1' : bindHost;
    this.loopbackUrl = `http://${directHost.includes(':') ? `[${directHost}]` : directHost}:${port}`;
    const publicUrl = process.env.KARMAX_PUBLIC_URL?.trim().replace(/\/$/, '') || `http://${directHost}:${port}`;
    // A hosted installation with a public address tells search engines which
    // of its public pages changed with this release (IndexNow). Best effort.
    const announced = process.env.KARMAX_PUBLIC_URL?.trim().replace(/\/$/, '');
    if (this.deps.hosted && announced?.startsWith('https://')) void (async () => {
      const submitted = await announceChangedPages({ store: this.deps.store, origin: announced,
        entries: publicEntries(await this.publicPageContext()), log: (message) => console.warn(`[search] ${message}`) });
      if (submitted.length) console.log(`[search] announced ${submitted.length} changed public pages`);
    })().catch((error) => console.warn('[search] announcing changed pages failed:', error instanceof Error ? error.message : error));
    // Webhooks give GitHub-backed stores low latency; this durable-state scan is
    // the recovery rail for missed deliveries, restarts, and non-GitHub remotes.
    this.sweepConnections();
    this.connectionTimer = setInterval(() => this.sweepConnections(), 5000);
    this.connectionTimer.unref();
    this.siteAnalytics.start();
    (await this.enqueueGitPassBackstop());
    this.gitPassAutoSyncTimer = new AsyncInterval(() => this.enqueueGitPassBackstop(), GIT_PASS_AUTO_SYNC_BACKSTOP_MS);
    this.gitPassAutoSyncTimer.unref();
    return {
      url: publicUrl,
      internalUrl,
      port,
      close: async () => {
          this.closing = true;
          while (this.wikiWork.size) await Promise.allSettled([...this.wikiWork]);
          await this.siteAnalytics.stop();
          if (this.connectionTimer) clearInterval(this.connectionTimer);
          this.stopLoginPoolSync?.();
          this.stopLoginPoolSync = undefined;
          await this.gitPassAutoSyncTimer?.stop();
          await this.timingPoll?.stop();
          this.gitPassAutoSyncTimer = undefined;
          try { await this.reviewActions.stopAll(); } finally {
          this.fanout.close();
          this.operationalMetrics?.close();
          // `WebSocketServer.close()` does not terminate existing upgraded
          // sockets, and `http.Server.close()` waits for them forever. A stale
          // browser/test connection therefore used to wedge shutdown and leave
          // the Temporal worker/runtime installed. Close clients explicitly,
          // then force any remaining HTTP keep-alive sockets to drain.
          for (const wss of [wssEvents, wssTerm, wssAction, wssPreview]) {
            for (const ws of wss.clients) ws.terminate();
          }
          wssEvents.close();
          wssTerm.close();
          wssAction.close();
          wssPreview.close();
          await Promise.all([
            new Promise<void>((resolve, reject) => {
              server.close(error => error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve());
              server.closeAllConnections();
            }),
            (async () => {
              await Promise.all([...this.terminalStarts]);
              await Promise.allSettled([...this.terminalStops].map(stop => stop()));
            })(),
          ]);
          }
        },
    };
  }

  /** PTY check-in (SPEC §5.5): an ephemeral provider-owned terminal in the task world. */
  /** Everything this task received, resolved by this process (SS-3): stored
   * and served output about the task is scrubbed of it. */
  private async taskSecrets(taskId: string): Promise<TaskSecrets> {
    return new TaskSecrets({ store: this.deps.store, broker: this.deps.broker,
      cardDetails: paymentCardDetails(this.deps.store, this.deps.paymentRegistry) }, (await secretScope(this.deps.store, taskId)));
  }

  private async terminal(ws: import('ws').WebSocket, req: http.IncomingMessage) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const taskId = url.searchParams.get('taskId') ?? '';
    const task = (await this.deps.store.getTask(taskId));
    const ticket = url.searchParams.get('ticket') ?? '';
    const ticketRecord = ticket ? this.terminalTickets.get(ticket) : undefined;
    if (ticketRecord) this.terminalTickets.delete(ticket); // one connection only
    const auth = ticketRecord && ticketRecord.taskId === taskId && ticketRecord.expiresAt > Date.now()
      ? ticketRecord.session
      : await this.socketAuth(req, url, task?.projectId);
    if (!auth) { ws.close(4401, 'unauthorized'); return; }
    // The same decision the open shell is re-checked with (keepAuthorized below).
    if (!(task && await this.sessionMay(auth, 'task:edit', task.projectId, taskId))) {
      ws.close(4403, 'forbidden'); return;
    }
    const projectRecord = task ? (await this.deps.store.getProject(task.projectId)) : undefined;
    const project = projectRecord ? (await this.deps.store.effectiveProjectConfig(projectRecord)) : undefined;
    const handle = worldHandleForView(task?.lastView, taskId, project);
    if (!handle) {
      ws.send(JSON.stringify({ type: 'data', data: 'No world for this task yet.\r\n' }));
      ws.close();
      return;
    }
    if (!task || !projectRecord?.organizationId) { ws.close(4404, 'task project unavailable'); return; }
    let term: import('../world/types.js').WorldPty;
    let worldLeaseId: string | undefined;
    const executionId = newId('execution');
    try {
      if (this.deps.worlds.get(handle.kind).capabilities?.remote && projectRecord && this.deps.runners) {
        const lease = await this.deps.runners.acquire({ project: projectRecord, taskId, worldId: handle.id, provider: handle.kind });
        worldLeaseId = lease.leaseId;
      }
      (await this.deps.store.createExecution({ id: executionId, organizationId: projectRecord.organizationId,
        projectId: projectRecord.id, taskId, worldId: handle.id, generation: handle.generation ?? 1,
        kind: 'terminal', label: 'Interactive terminal', command: '$SHELL', server: false,
        openUrls: [], runnerLeaseId: worldLeaseId }));
      const opened = await this.deps.worlds.open(handle);
      const world = this.deps.resources ? await this.deps.resources.prepare(opened) : opened;
      // Check-in targets a BRANCH, not just the world: a multi-PR task holds
      // several checkouts side by side and the user must be able to open a
      // terminal in any of them (SPEC §11.1). This is the whole cost of that on
      // every backend — the branches are directories in the one world, so a cwd
      // is all it takes, and the remote case needs no second sandbox. An unknown
      // name falls back to the world's default rather than escaping the boundary.
      const wanted = url.searchParams.get('checkout');
      const checkout = wanted
        ? worldRepos(world.handle as import('../world/types.js').WorldHandle).find((r) => r.name === wanted)
        : undefined;
      // The Files page opens it in the folder it shows (`cwd`, relative to the
      // world root); a path that is not a folder inside the world opens at the default.
      const files = url.searchParams.get('cwd');
      let cwd = checkout?.root;
      if (files) {
        try {
          const segments = splitPath(files);
          if (!segments.some((segment) => segment === '.karmax-injection' || segment === '.git')) {
            const wantedDir = path.posix.join(world.handle.root, ...segments);
            const probe = await world.exec('node', ['-e', TERMINAL_CWD_PROBE, JSON.stringify([world.handle.root, wantedDir])], { cwd: world.handle.root });
            if (probe.code === 0 && probe.stdout.trim() === 'ok') cwd = wantedDir;
          }
        } catch { /* the default folder */ }
      }
      term = await world.openPty({ cols: 80, rows: 24, ...(cwd ? { cwd } : {}) });
      (await this.deps.store.setExecutionRunning(executionId));
      (await this.deps.store.appendExecutionFrame(executionId, 'Terminal opened.\n', 'system'));
    } catch (error) {
      if ((await this.deps.store.execution(executionId))) {
        (await this.deps.store.appendExecutionFrame(executionId, `${String((error as Error)?.message ?? error)}\n`, 'system'));
        (await this.deps.store.finishExecution(executionId, null, 'failed'));
      }
      if (worldLeaseId && this.deps.worldAccess) await this.deps.worldAccess.releaseLeaseAndParkIfIdle(handle, worldLeaseId);
      else if (worldLeaseId) (await this.deps.runners?.release(worldLeaseId, handle.kind));
      ws.send(JSON.stringify({ type: 'data', data: `Terminal unavailable: ${String((error as Error)?.message ?? error)}\r\n` }));
      ws.close();
      return;
    }
    // Task-manager registry: the PTY (and anything the user runs in it) shows up
    // in the dashboard Processes panel under its task, and can be killed there.
    const { trackProcess } = await import('../util/processes.js');
    const untrack = term.pid
      ? trackProcess({
          pid: term.pid,
          kind: 'terminal',
          label: 'task terminal (bash)',
          taskId,
          startedAt: Date.now(),
          kill: async () => { try { void (await term.close()); } catch { /* already gone */ } },
        })
      : () => {};
    let finalizing: Promise<void> | undefined;
    let clientClosed = false;
    // Stored for reconnect and exported with the organization: scrubbed. The
    // live stream to the person at the shell is not.
    const output = new ExecutionOutput(data => this.deps.store.appendExecutionFrame(executionId, data), undefined,
      (await this.taskSecrets(taskId)));
    const heartbeat = new AsyncInterval(() => this.deps.store.heartbeatExecution(executionId), 30_000);
    heartbeat.unref();
    const finish = (code: number | null, cancelled = false): Promise<void> => {
      if (finalizing) return finalizing;
      finalizing = (async () => {
        await heartbeat.stop();
        untrack();
        let outputFailed = false;
        try { await output.close(); } catch { outputFailed = true; }
        try { await this.deps.store.finishExecution(executionId, code, outputFailed ? 'failed' : cancelled ? 'cancelled' : undefined); }
        finally {
          if (worldLeaseId && this.deps.worldAccess) await this.deps.worldAccess.releaseLeaseAndParkIfIdle(handle, worldLeaseId);
          else if (worldLeaseId) await this.deps.runners?.release(worldLeaseId, handle.kind);
        }
      })();
      void finalizing.then(() => this.terminalStops.delete(stopTerminal), () => this.terminalStops.delete(stopTerminal));
      return finalizing;
    };
    const failed = (error: unknown) => console.error('[terminal] execution failed:', error);
    let stopping: Promise<void> | undefined;
    const stopTerminal = (): Promise<void> => {
      clientClosed = true;
      return stopping ??= (async () => { try { await term.close(); } finally { await finish(null, true); } })();
    };
    this.terminalStops.add(stopTerminal);
    term.onData((data: string) => {
      output.append(data);
      try { ws.send(JSON.stringify({ type: 'data', data })); } catch {}
    });
    term.onExit(code => {
      void finish(code, clientClosed).catch(failed).finally(() => { try { ws.close(); } catch {} });
    });
    ws.on('message', raw => {
      // A socket that is closing (access withdrawn, say) no longer drives the shell.
      if (ws.readyState !== WebSocketClient.OPEN) return;
      let msg: any;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      try {
        if (msg.type === 'input') void Promise.resolve(term.write(msg.data)).catch(failed);
        else if (msg.type === 'resize') void Promise.resolve(term.resize(msg.cols || 80, msg.rows || 24)).catch(failed);
      } catch (error) { failed(error); }
    });
    // Close the provider stream first, then drain accepted output. Natural exit
    // and socket close share one finalization promise and one lease release.
    ws.on('close', () => { void stopTerminal().catch(failed); });
    // The shell lasts only as long as its principal may edit the task. A
    // `karmax attach` connects with a ticket and no cookie; its person is
    // decided from their current grants, not the ticket's 10-minute token.
    const lifetime = socketLifetime(ws);
    lifetime.add(() => stopTerminal());
    keepAuthorized(ws, lifetime, async () => {
      // The ticket's session when it authorised the connection, and only while
      // it is still signed in; otherwise the request's own.
      const current = auth === ticketRecord?.session
        ? (await this.sessionLive(auth) ? auth : undefined)
        : await this.socketAuth(req, url, task.projectId);
      return !!current && await this.sessionMay(current, 'task:edit', task.projectId, taskId);
    }, { relevant: await this.socketRelevance(auth, task.projectId) });
    if (this.closing || ws.readyState !== 1) await stopTerminal();
  }

  /** Stream a running review action's output to the UI. `procId` names a process
   *  the client already started via POST /review-action. We replay the buffered
   *  output first, then push the live tail until it exits or the socket closes. */
  private async reviewActionStream(ws: import('ws').WebSocket, req: http.IncomingMessage) {
    const lifetime = socketLifetime(ws);
    const url = new URL(req.url ?? '/', 'http://localhost');
    const procId = url.searchParams.get('procId') ?? '';
    const rec = (await this.reviewActions.status(procId));
    if (!rec) {
      try { ws.send(JSON.stringify({ type: 'exit', code: -1, data: 'No such action process.\n' })); } catch {}
      ws.close();
      return;
    }
    const task = (await this.deps.store.getTask(rec.taskId));
    const auth = await this.socketAuth(req, url, task?.projectId);
    if (!auth) { ws.close(4401, 'unauthorized'); return; }
    if (!(await this.authz.check(auth.apiToken, 'task:review:execute', { projectId: task?.projectId, taskId: rec.taskId })).ok) {
      ws.close(4403, 'forbidden'); return;
    }
    const send = (obj: unknown) => { try { ws.send(JSON.stringify(obj)); } catch {} };
    if (rec.output) send({ type: 'data', data: rec.output });
    if (!rec.running) {
      send({ type: 'exit', code: rec.exitCode });
      ws.close();
      return;
    }
    const off = (await this.reviewActions.attach(procId, (chunk, done, code) => {
      if (chunk) send({ type: 'data', data: chunk });
      if (done) { send({ type: 'exit', code }); try { ws.close(); } catch {} }
    }));
    lifetime.add(off);
    keepAuthorized(ws, lifetime, async () => {
      const current = await this.socketAuth(req, url, task?.projectId);
      return !!current && await this.sessionMay(current, 'task:review:execute', task?.projectId, rec.taskId);
    }, { relevant: await this.socketRelevance(auth, task?.projectId) });
  }

  // ─── request handling ────────────────────────────────────────────────────────
  private secureRequest(req: http.IncomingMessage): boolean {
    return this.deps.hosted === true || process.env.KARMAX_PUBLIC_URL?.startsWith('https://') === true
      || (req.socket as { encrypted?: boolean })?.encrypted === true;
  }

  private sessionCookie(req: http.IncomingMessage, sid: string): string {
    return `krmax_session=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${sid ? 43200 : 0}${this.secureRequest(req) ? '; Secure' : ''}`;
  }

  private sameOriginRequest(req: http.IncomingMessage): boolean {
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') return false;
    const origin = req.headers.origin;
    if (!origin) return true; // Non-browser API clients do not send Origin.
    try {
      const expected = process.env.KARMAX_PUBLIC_URL?.trim()
        || `${(req.socket as { encrypted?: boolean }).encrypted ? 'https' : 'http'}://${req.headers.host}`;
      return new URL(origin).origin === new URL(expected).origin;
    } catch { return false; }
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    // A URL parser reads `//x/api/login` (or with backslashes) as host `x` and
    // path `/api/login`; the edge's matchers read another path, so it passed
    // their limits. The edge refuses these too (deploy/Caddyfile).
    if (/^[/\\]{2}/.test(req.url ?? '/')) return void res.writeHead(400).end('bad request');
    const receivedAt = req.method === 'POST' && (await this.cachedTimingEnabled()) ? { monoMs: performance.now(), wallMs: Date.now() } : undefined;
    const url = new URL(req.url ?? '/', 'http://localhost');
    const p = url.pathname;
    // Resource repositories: restic in task worlds (and the worker), with
    // grants of their own, never a session; each grant is metered on its own
    // (GrantLimits), not by the address it came from.
    if (p.startsWith(REPOSITORY_ROUTE) && this.deps.resources?.repositoryServer)
      return this.deps.resources.repositoryServer.handle(req, res, p.slice(REPOSITORY_ROUTE.length) + url.search);
    // Repositories tavya hosts: Git clients with a token as the password, never a session.
    if (p.startsWith(HOSTED_GIT_ROUTE) && this.deps.hostedGit) {
      await this.deps.hostedGit.handle(req, res, p.slice(HOSTED_GIT_ROUTE.length) + url.search,
        (token, repository, access) => this.hostedGitAllows(token, repository, access));
      // A push to a hosted repository changes the Files of the projects that use it.
      const pushed = p.match(/\/(repo_[a-z0-9]+)\/[A-Za-z0-9._-]+?(?:\.git)?\/git-receive-pack$/)?.[1];
      if (pushed && res.statusCode < 400) await this.filesChanged([...await this.deps.store.projectIdsForRepository(pushed),
        ...await this.deps.store.projectIdsForWikiRepository(pushed)]).catch(() => undefined);
      return;
    }
    const sensitiveNavigation = /^\/api\/tasks\/[^/]+\/(desktop|preview\/)/.test(p);
    if (p.startsWith('/api/') && (!['GET', 'HEAD', 'OPTIONS'].includes(req.method ?? 'GET') || sensitiveNavigation)
      && !this.sameOriginRequest(req)) return this.json(res, 403, { error: 'cross-origin request forbidden' });
    const previewOrigin = configuredPreviewOrigin();
    const onPreviewOrigin = Boolean(previewOrigin && this.requestIsPreviewOrigin(req));
    // Repository applications are untrusted. In hosted mode they get an origin
    // that exposes only opaque preview leases, never Karmax API/static routes or
    // the reviewer's authenticated application cookies.
    if (onPreviewOrigin) return this.serveLeasedPreview(req, res, url);
    if (p.startsWith('/api/') && p !== '/api/health/live' && this.deps.runtimeReady?.() === false)
      return this.json(res, 503, { ok: false, error: 'runtime is not ready', ts: Date.now() });
    if (previewOrigin && !onPreviewOrigin && p.startsWith('/preview/')) {
      const leaseId = p.match(/^\/preview\/([^/]+)/)?.[1];
      if (!leaseId) return this.json(res, 404, { error: 'not found' });
      const id = decodeURIComponent(leaseId);
      const rest = p.slice(`/preview/${leaseId}`.length) || '/';
      res.writeHead(307, { location: previewLeaseUrl((await this.deps.store.previewLease(id)) ?? id, `${rest}${url.search}`), 'referrer-policy': 'no-referrer' });
      return void res.end();
    }
    if (p.startsWith('/preview/')) return this.serveLeasedPreview(req, res, url);
    // Caddy's on-demand TLS policy asks only for the exact opaque hostname of a
    // live preview lease. This replaces manual wildcard certificates while
    // preventing arbitrary public certificate issuance through the catch-all.
    if (p === '/api/tls/preview-allow' && req.method === 'GET') {
      const domain = (url.searchParams.get('domain') ?? '').trim().toLowerCase();
      const allowed = (await this.deps.store.previewHostnameAllowed(domain));
      // Counted toward Let's Encrypt's weekly limit (Installation → Service limits).
      if (allowed) await this.deps.store.recordPreviewCertificateRequest(domain).catch(() => {});
      res.writeHead(allowed ? 204 : 403, { 'cache-control': 'no-store', 'content-length': '0' });
      return void res.end();
    }
    // The remote MCP server's own `/api` calls were counted as its `/mcp` request.
    const loopback = req.headers['x-karmax-loopback'] === this.loopbackSecret;
    const exceeded = this.deps.hosted && !loopback && !p.startsWith('/api/health/')
      ? this.requestLimits.exceeded(this.clientAddress(req), p, Date.now(), req.method) : undefined;
    if (exceeded) {
      // As the edge answers (deploy/Caddyfile, karmax_limited).
      res.setHeader('retry-after', String(exceeded.retryAfter));
      return this.json(res, 429, exceeded.zone === 'signup' ? { error: 'Too many new accounts from this network' }
        : exceeded.zone === 'auth' ? { error: 'Too many sign-in attempts from this network' }
          : exceeded.zone === 'static' ? { error: 'Too many files requested from this network' }
            : { error: 'Too many requests from this network', code: 'network_limit' });
    }
    if (await this.oauthRoutes.handlePublic(req, res, url)) return;
    // Verified links for the phone apps (src/platform/app-links.ts): JSON at these exact paths, never a redirect.
    if ((p === ASSET_LINKS_PATH || p === APPLE_APP_SITE_ASSOCIATION_PATH) && (req.method === 'GET' || req.method === 'HEAD')) {
      const settings = await appLinkSettings(this.deps.store);
      const document = p === ASSET_LINKS_PATH ? assetLinks(settings) : appleAppSiteAssociation(settings);
      if (!document) return this.json(res, 404, { error: 'not found' });
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'public, max-age=300' });
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify(document));
      return;
    }
    if (p.startsWith('/share/conversations/')) {
      const share = req.method === 'GET' ? (await publicShare(this.deps.store, p.slice('/share/conversations/'.length))) : undefined;
      const signedIn = !!(await this.deps.identity?.session(requestHeaders(req.headers)).catch(() => null));
      res.writeHead(share ? 200 : 404, { 'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex, nofollow',
        'content-security-policy': `default-src 'none'; script-src 'self' ${MATHJAX_SCRIPT_SOURCE}; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'` });
      return void res.end(publicConversationHtml(share, { siteName: await this.siteName, signedIn,
        skin: skinOf(await this.deps.store.getSettings('global', 'appearance')) }));
    }
    // A shared snapshot of project files: the page, and what it reads (no sign-in).
    const sharedFilesPage = p.match(/^\/share\/files\/([A-Za-z0-9_-]+)(?:\/.*)?$/);
    if (sharedFilesPage) {
      const share = req.method === 'GET' ? await publicFileShare(this.deps.store, sharedFilesPage[1]!) : undefined;
      const signedIn = !!(await this.deps.identity?.session(requestHeaders(req.headers)).catch(() => null));
      res.writeHead(share ? 200 : 404, { 'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex, nofollow',
        'content-security-policy': `default-src 'none'; script-src 'self' ${MATHJAX_SCRIPT_SOURCE}; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' blob:; media-src 'self'; frame-src blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'` });
      return void res.end(publicFilesHtml(share, { siteName: await this.siteName, signedIn,
        skin: skinOf(await this.deps.store.getSettings('global', 'appearance')) }));
    }
    const sharedFiles = p.match(/^\/api\/shared-files\/([A-Za-z0-9_-]+)(\/raw)?$/);
    if (sharedFiles && (req.method === 'GET' || req.method === 'HEAD')) return this.serveSharedFiles(req, res, url, sharedFiles[1]!, !!sharedFiles[2]);
    if (p.startsWith('/scim/v2/')) return this.scim(req, res, url);
    if (p.startsWith('/brand/')) return this.brand(p, res, req);
    // The desktop apps' downloads and update feed (wiki features/desktop-apps).
    if (await serveDesktopDownload(req, res, p, this.desktopReleases)) return;
    if (p === '/app.webmanifest' && req.method === 'GET') return (await this.webManifest(res));
    // A CLI older than this server speaks to is told to update, not left to misread a newer API.
    const cliVersion = cliVersionOf(req.headers['user-agent']);
    if (p.startsWith('/api/') && cliVersion && olderVersion(cliVersion, MIN_CLI_VERSION))
      return this.json(res, 426, { error: `tavya ${cliVersion} is too old for this server, which needs ${MIN_CLI_VERSION} or newer` });
    if (p.startsWith('/api/')) return (await this.api(req, res, url, receivedAt));
    if (p === '/ws') return; // handled by ws
    return (await this.static(p, res, req));
  }

  private async api(req: http.IncomingMessage, res: http.ServerResponse, url: URL, receivedAt?: { monoMs: number; wallMs: number }) {
    const p = url.pathname;
    const method = req.method ?? 'GET';

    // A public OAuth application identity, derived only from operator configuration.
    // Never reflect Host/Origin or tenant data into redirect URIs.
    if (p === MCP_CLIENT_METADATA_PATH && method === 'GET') {
      const metadata = mcpClientMetadata();
      return this.json(res, metadata ? 200 : 404, metadata ?? { error: 'A public HTTPS installation URL is required' });
    }
    // ── unauthenticated endpoints ──
    if (p === '/api/session' && method === 'GET') {
      if (this.deps.identity) {
        const current = await this.deps.identity.session(requestHeaders(req.headers));
        if (current) {
          (await this.consumeSignupPolicyAcceptance(req, current.user.id, current.user.email));
          if (((await this.deps.paidLaunchSettings?.publicLaunchInfo()) ?? publicLaunchInfo()).paidLaunch && !(await this.deps.store.policyAcceptances(current.user.id))
            .some((acceptance) => acceptance.context === 'signup')) {
            return this.json(res, 200, { authRequired: true, authenticated: false, policyAcceptanceRequired: true,
              user: current.user, sso: ssoSession(this.deps.identity),
              google: this.deps.identity.googleEnabled, github: this.deps.identity.githubEnabled });
          }
          const onboardingKey = `git:onboarding:${current.user.id}`;
          // Better Auth creates social-login users inside its callback route,
          // bypassing /api/signup. Complete the same karmax-side provisioning on
          // their first authenticated session. The helper is idempotent.
          if ((await this.provisionPersonalWorkspace(current.user.id, current.user.name))) {
            (await this.deps.store.kvSet(onboardingKey, 'pending'));
          }
          const gitOnboarding = (await this.deps.store.kvGet(onboardingKey)) === 'pending';
          if (gitOnboarding) (await this.deps.store.kvSet(onboardingKey, 'seen'));
          return this.json(res, 200, { authRequired: true, authenticated: true, user: current.user, gitOnboarding,
          preferences: (await this.deps.store.userPreferences(current.user.id)),
          emailDelivery: (await this.deps.identity.canSendEmail?.()) ?? false,
          sso: ssoSession(this.deps.identity),
          google: this.deps.identity.googleEnabled,
          github: this.deps.identity.githubEnabled });
        }
        return this.json(res, 200, {
          authRequired: true,
          authenticated: false,
          setupRequired: !(await this.deps.identity.hasUsers()),
          signupAvailable: (await this.deps.identity.hasUsers()),
          // Whether "Forgot password?" can deliver anything.
          emailDelivery: (await this.deps.identity.canSendEmail?.()) ?? false,
          sso: ssoSession(this.deps.identity),
          google: this.deps.identity.googleEnabled,
          github: this.deps.identity.githubEnabled,
        });
      }
      // Legacy sessions are single-user by construction; minting one on a
      // hosted multi-tenant cell would hand out owner access to a stranger.
      if (this.deps.hosted) return this.json(res, 503, { error: 'hosted mode requires the identity service' });
      const authRequired = !!this.deps.password;
      if (!authRequired) {
        if (this.passwordlessSession) {
          const previous = await this.passwordlessSession;
          if (!this.sessions.has(previous.sid) || (previous.session.expiresAt ?? 0) <= Date.now()) this.passwordlessSession = undefined;
        }
        const { sid } = await (this.passwordlessSession ??= this.newSession().catch(error => {
          this.passwordlessSession = undefined; throw error;
        }));
        res.setHeader('set-cookie', this.sessionCookie(req, sid));
        return this.json(res, 200, { authRequired: false, token: sid, user: 'me', preferences: (await this.deps.store.userPreferences('me')) });
      }
      return this.json(res, 200, { authRequired: true });
    }
    // A person's view of a public page, from the console (web/app.js siteView).
    if (p === '/api/site-analytics/view' && method === 'POST') return this.siteView(req, res);
    if (p === '/api/launch' && method === 'GET') {
      const info = (await this.deps.paidLaunchSettings?.publicLaunchInfo((await this.siteName)))
        ?? publicLaunchInfo(process.env, undefined, (await this.siteName));
      return this.json(res, 200, { ...info, managedCompute: await this.managedComputeProviders(),
        // The phone apps' store listings (Installation → Phone apps), for /download.
        appStores: await appStores(this.deps.store) });
    }
    const legalMatch = p.match(/^\/api\/legal\/([^/]+)$/);
    if (legalMatch && method === 'GET') {
      const document = (await this.deps.paidLaunchSettings?.policyDocument(legalMatch[1]!, (await this.siteName)))
        ?? policyDocument(legalMatch[1]!, process.env, undefined, (await this.siteName));
      return document ? this.json(res, 200, document) : this.json(res, 404, { error: 'policy not found' });
    }
    if (p === '/api/legal/preaccept' && method === 'POST') {
      try {
        const body = await this.body(req);
        const versions = assertPolicyAcceptance('signup', body.accepted, body.versions);
        const token = crypto.randomBytes(32).toString('base64url');
        const hash = crypto.createHash('sha256').update(token).digest('hex');
        const now = Date.now();
        for (const [key, pending] of this.pendingPolicyAcceptances) {
          if (pending.expiresAt < now) this.pendingPolicyAcceptances.delete(key);
        }
        if (this.pendingPolicyAcceptances.size >= 10_000)
          return this.json(res, 429, { error: 'too many pending signup attempts; try again shortly' });
        this.pendingPolicyAcceptances.set(hash, { versions, expiresAt: now + 15 * 60_000 });
        res.setHeader('set-cookie', `krmax_policy_acceptance=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=900${this.secureRequest(req) ? '; Secure' : ''}`);
        return this.json(res, 200, { ok: true, versions });
      } catch (error) {
        return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (p === '/api/legal/complete-signup' && method === 'POST' && this.deps.identity) {
      const current = await this.deps.identity.session(requestHeaders(req.headers));
      if (!current) return this.json(res, 401, { error: 'sign in before completing policy acceptance' });
      try {
        const body = await this.body(req);
        const versions = assertPolicyAcceptance('signup', body.accepted, body.versions);
        (await this.deps.store.recordPolicyAcceptance({ userId: current.user.id, email: current.user.email,
          context: 'signup', versions }));
        return this.json(res, 200, { ok: true, versions });
      } catch (error) {
        return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (p.startsWith('/api/auth/') && this.deps.identity) {
      // Public account creation goes through /api/signup, where the immutable
      // policy-version evidence is validated and recorded. Better Auth's direct
      // sign-up route would otherwise be an undocumented acceptance bypass.
      if (p === '/api/auth/sign-up/email') return this.json(res, 404, { error: 'use /api/signup to create an account' });
      const forwardedProto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]?.trim();
      const origin = process.env.KARMAX_PUBLIC_URL || `${forwardedProto || 'http'}://${req.headers.host || 'localhost'}`;
      const body = method === 'GET' || method === 'HEAD' ? undefined : await this.rawBody(req, 2 * 1024 * 1024);
      const response = await this.deps.identity.auth.handler(new Request(new URL(`${p}${url.search}`, origin), {
        method, headers: requestHeaders(req.headers), ...(body ? { body } : {}),
      }));
      return this.sendWebResponse(res, response);
    }
    // Stripe signs this exact raw byte sequence. It cannot pass through the
    // session gate or JSON parsing before signature verification.
    if (p === '/api/payments/stripe/webhook' && method === 'POST') {
      try {
        const provider = this.deps.paymentRegistry?.get('stripe');
        const { StripeIssuingProvider } = await import('../autonomy/payments.js');
        if (!(provider instanceof StripeIssuingProvider))
          return this.json(res, 503, { error: 'Stripe Issuing is unavailable' });
        const raw = await this.rawBody(req, 2 * 1024 * 1024);
        const result = (await provider.handleWebhook(raw,
          typeof req.headers['stripe-signature'] === 'string' ? req.headers['stripe-signature'] : undefined));
        const body = JSON.stringify(result.body);
        res.writeHead(result.status, {
          'content-type': 'application/json; charset=utf-8',
          ...(result.stripeVersion ? { 'stripe-version': result.stripeVersion } : {}),
          'x-karmax-cell': this.deps.cellId ?? 'local',
        });
        return void res.end(body);
      } catch (error) {
        return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) });
      }
    }
    // SaaS subscription billing has its own secret, provider, and ledger. Keep
    // this pre-auth raw-body route separate from the Stripe Issuing webhook
    // above so customer subscription events can never authorize agent spend.
    if (p === '/api/subscriptions/paddle/checkout-config' && method === 'GET') {
      const c = await this.deps.paidLaunchSettings?.paddleConfig();
      if (!c?.clientToken) return this.json(res, 503, { error: 'Paddle checkout is unavailable' });
      res.setHeader('Cache-Control', 'no-store');
      return this.json(res, 200, { environment: c.environment, clientToken: c.clientToken });
    }
    if ((p === '/api/subscriptions/webhook' || p === '/api/subscriptions/paddle/webhook') && method === 'POST') {
      try {
        if (!this.deps.subscriptions) return this.json(res, 503, { error: 'subscription billing is unavailable' });
        const raw = await this.rawBody(req, 2 * 1024 * 1024);
        const paddle = p === '/api/subscriptions/paddle/webhook';
        const signature = req.headers[paddle ? 'paddle-signature' : 'stripe-signature'];
        const result = (await this.deps.subscriptions.handleWebhook(raw,
          typeof signature === 'string' ? signature : undefined, paddle ? 'paddle-billing' : undefined));
        return this.json(res, 200, { received: true, ...result });
      } catch (error) {
        return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (p === '/api/payments/stripe/callback' && method === 'GET') {
      const callbackSession = await this.auth(req);
      if (!callbackSession?.userId) return this.json(res, 401, { error: 'sign in to complete Stripe connection' });
      const code = url.searchParams.get('code') ?? '';
      const state = url.searchParams.get('state') ?? '';
      const oauthError = url.searchParams.get('error_description') ?? url.searchParams.get('error');
      if (oauthError) return (await this.paymentCallbackPage(res, 400, `Stripe connection was not completed: ${oauthError}`));
      if (!code || !state) return (await this.paymentCallbackPage(res, 400, 'The Stripe callback is incomplete.'));
      try {
        const provider = this.deps.paymentRegistry?.get('stripe');
        const { StripeIssuingProvider } = await import('../autonomy/payments.js');
        if (!(provider instanceof StripeIssuingProvider)) throw new Error('Stripe Issuing is unavailable');
        const connection = await provider.completeOAuth(state, code, callbackSession.userId);
        const destination = `${(await organizationSettingsPath(this.deps.store, connection.organizationId))}?payments=stripe-connected&organizationId=${encodeURIComponent(connection.organizationId)}`;
        res.writeHead(303, { location: destination });
        return void res.end();
      } catch (error) {
        return (await this.paymentCallbackPage(res, 502,
          `Stripe could not be connected: ${error instanceof Error ? error.message : String(error)}`));
      }
    }
    if (p === '/api/sso/start' && method === 'POST' && this.deps.identity) {
      try {
        const b = await this.body(req);
        return this.sendWebResponse(res, await this.deps.identity.beginSso(String(b.callbackURL ?? '/'), requestHeaders(req.headers)));
      } catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
    }
    if (p === '/api/github/webhook' && method === 'POST' && this.deps.githubApp) {
      try {
        const raw = await this.rawBody(req, 2 * 1024 * 1024);
        const deliveryId = String(req.headers['x-github-delivery'] ?? '');
        let recorded = 0;
        const result = await this.deps.githubApp.deliverWebhook(
          String(req.headers['x-github-event'] ?? ''), deliveryId, raw,
          typeof req.headers['x-hub-signature-256'] === 'string' ? req.headers['x-hub-signature-256'] : undefined,
          async (result) => { recorded = await this.dispatchGithubWebhook(result); },
        );
        return this.json(res, 200, { accepted: result.accepted,
          ...(result.reconciled !== undefined ? { reconciled: result.reconciled } : {}),
          ...(result.events?.length ? { dispatched: result.events.length } : {}),
          ...(recorded ? { recorded } : {}),
          ...(result.vaultPushes?.length ? { vaultSyncsQueued: result.vaultPushes.length } : {}),
        });
      } catch (error) {
        // Verified failures remain in the durable inbox for local retry.
        const message = error instanceof Error ? error.message : String(error);
        return this.json(res, /webhook signature/i.test(message) ? 401 : 500, { error: message });
      }
    }
    // Incoming webhook delivery (wiki features/events-and-automations):
    // one project event per delivery, recorded before the sender is answered.
    const hookMatch = p.match(/^\/api\/hooks\/([^/]+)$/);
    if (hookMatch && (method === 'POST' || method === 'GET')) {
      try {
        const raw = method === 'POST' ? await this.rawBody(req, 1024 * 1024) : Buffer.alloc(0);
        const result = await this.deps.api.receiveIncomingWebhook(decodeURIComponent(hookMatch[1]!), {
          method, raw, contentType: typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined,
          headers: req.headers, query: url.searchParams,
        });
        if (result.answer?.text) {
          res.writeHead(result.answer.status, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end(String(result.answer.body));
        }
        if (result.answer) return this.json(res, result.answer.status, result.answer.body);
        const [first] = result.events;
        return this.json(res, 202, { accepted: true, ...(first ? { event: first.event.id, duplicate: first.duplicate } : {}),
          ...(result.events.length > 1 ? { events: result.events.map(({ event, duplicate }) => ({ id: event.id, duplicate })) } : {}) });
      } catch (error) {
        return this.fail(res, error, req);
      }
    }
    // A model gateway's proxy (wiki features/model-gateways): an agent's harness
    // sends model requests with a token good for its turn, not a session.
    if (p === GATEWAY_PROXY_PATH || p.startsWith(`${GATEWAY_PROXY_PATH}/`)) {
      try { return await proxyModelGateway({ store: this.deps.store, broker: this.deps.broker }, req, res, (req.url ?? p).slice(GATEWAY_PROXY_PATH.length)); }
      catch (error) { return this.fail(res, error, req); }
    }
    // Agent mailbox inbound webhook (wiki plans/PLAN-passwords §8): authenticated by a
    // configured shared secret, not a karmax session — so it sits with the other
    // unauthenticated endpoints, before the session gate.
    if (p === '/api/agent-mail/ingest' && method === 'POST') {
      const mailMod = await import('../autonomy/agent-mail.js');
      // The installation's own mail domain (KARMAX_AGENT_MAIL_DOMAIN): the
      // Cloudflare Email Worker posts each message as raw MIME, signed with the
      // key it shares with this installation (src/edge/agent-mail-worker.ts).
      const signature = req.headers[MAIL_SIGNATURE_HEADER];
      if (typeof signature === 'string') {
        if (Number(req.headers['content-length'] ?? 0) > AGENT_MAIL_MAX_BYTES)
          return this.json(res, 413, { error: 'message too large' });
        let raw: Buffer;
        try { raw = await this.rawBody(req, AGENT_MAIL_MAX_BYTES); } catch { return this.json(res, 413, { error: 'message too large' }); }
        const to = String(req.headers[MAIL_TO_HEADER] ?? '').trim().toLowerCase();
        const from = String(req.headers[MAIL_FROM_HEADER] ?? '').trim().toLowerCase();
        if (!(await verifyMail(mailMod.agentMailIngestKey(), signature, to, from, raw)))
          return this.json(res, 401, { error: 'invalid mail signature' });
        // Only the installation's mail domain arrives this way; every other
        // address (an organization's own provider) has its own route.
        const domain = process.env.KARMAX_AGENT_MAIL_DOMAIN?.trim().toLowerCase();
        if (!domain || !to.endsWith(`@${domain}`)) return this.json(res, 200, { delivered: false });
        const mail = mailMod.parseRawMail(raw.toString('utf8'));
        const { delivered } = await new mailMod.AgentMail(this.deps.store).ingest({ to, from: mailMod.cleanAddress(from),
          subject: mail.subject, text: mail.text, ...(mail.messageId ? { sourceId: `message-id:${mail.messageId}` } : {}) });
        return this.json(res, 200, { delivered });
      }
      // Auth: the minted secret (in the copy-pasted webhook URL or a Bearer
      // header) — forwarding services can rarely set custom headers, so the
      // query form is the primary one. Legacy env secret stays accepted.
      const presented = url.searchParams.get('secret')
        ?? (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : undefined);
      // The secret names the organization it may deliver to (compared in constant
      // time inside); an installation-wide legacy secret still reaches every one.
      const scope = (await mailMod.ingestScope(this.deps.store, presented, process.env.KARMAX_AGENT_MAIL_SECRET));
      if (!scope)
        return this.json(res, 401, { error: `agent-mail ingest requires the webhook secret (the ?secret= in the URL ${(await this.siteName)} shows the operator)` });
      // Providers POST different shapes/encodings; parse by content-type and
      // normalize (karmax JSON, Postmark, CloudMailin, Mailgun, SendGrid, raw
      // MIME from the Cloudflare Email Worker).
      const rawBody = await this.rawBody(req, 8 * 1024 * 1024);
      const contentType = String(req.headers['content-type'] ?? '');
      let fields: Record<string, any> = {};
      try {
        if (contentType.includes('multipart/form-data')) fields = mailMod.parseMultipart(rawBody.toString('utf8'), contentType);
        else if (contentType.includes('application/x-www-form-urlencoded')) fields = mailMod.parseUrlEncoded(rawBody.toString('utf8'));
        else fields = JSON.parse(rawBody.toString('utf8'));
      } catch {
        return this.json(res, 400, { error: 'unparseable body (expected JSON, form-urlencoded, or multipart/form-data)' });
      }
      const msg = mailMod.normalizeInbound(fields);
      if (!msg.to || !msg.from) return this.json(res, 400, { error: 'could not find a recipient/sender in the payload' });
      // Routed by recipient to the owning organization; unknown recipients are
      // dropped (never leaked into any tenant's inbox). Never echo the message.
      const { delivered } = (await new mailMod.AgentMail(this.deps.store)
        .ingest({ to: mailMod.cleanAddress(msg.to), from: mailMod.cleanAddress(msg.from), subject: msg.subject ? String(msg.subject) : undefined, text: String(msg.text ?? '') },
          scope.organizationId));
      return this.json(res, 200, { delivered });
    }
    const githubManifestCallback = p.match(/^\/api\/github\/manifest\/callback(?:\/([^/]+))?$/);
    if (githubManifestCallback && method === 'GET' && this.deps.githubApp && this.deps.identity) {
      const code = url.searchParams.get('code') ?? '';
      // Query-form state remains accepted for setup links created by the prior
      // release; new manifests use the validator-safe path form.
      const state = githubManifestCallback[1] ? decodeURIComponent(githubManifestCallback[1]) : url.searchParams.get('state') ?? '';
      const identity = await this.deps.identity.session(requestHeaders(req.headers));
      if (!identity || !code || !state) return (await this.githubCallbackPage(res, 400, 'The GitHub App setup callback is incomplete.'));
      const pending = (await this.deps.store.consumeGithubInstallState(state, identity.user.id));
      // Only a state minted by the App-creation route (which requires
      // settings:write and an unconfigured App) may configure the shared App:
      // any member can mint an ordinary GitHub state, and on a hosted cell this
      // App serves every tenant.
      if (!pending || pending.purpose !== 'manifest')
        return (await this.githubCallbackPage(res, 400, 'This GitHub App setup link is invalid, expired, or belongs to another user.'));
      if (await this.deps.githubApp.configured())
        return (await this.githubCallbackPage(res, 409, 'A GitHub App is already configured.'));
      try {
        await this.deps.githubApp.convertManifest(code);
        const installState = (await this.deps.store.createGithubInstallState(pending.organizationId, identity.user.id,
          pending.returnTo === 'profile' ? { returnTo: 'profile', selectAccount: pending.selectAccount,
            githubAccountId: pending.githubAccountId, githubLogin: pending.githubLogin } : {}));
        res.writeHead(303, { location: await this.deps.githubApp.installationUrl(installState) });
        return void res.end();
      } catch (error) {
        return (await this.githubCallbackPage(res, 502, `GitHub App setup failed: ${error instanceof Error ? error.message : String(error)}`));
      }
    }
    if (p === '/api/github/oauth/callback' && method === 'GET' && this.deps.githubApp && this.deps.identity) {
      const code = url.searchParams.get('code') ?? '';
      const state = url.searchParams.get('state') ?? '';
      const identity = await this.deps.identity.session(requestHeaders(req.headers));
      if (!identity || !code || !state) return (await this.githubCallbackPage(res, 400, 'The GitHub authorization callback is incomplete.'));
      const pending = (await this.deps.store.consumeGithubInstallState(state, identity.user.id));
      if (!pending) return (await this.githubCallbackPage(res, 400, 'This GitHub authorization link is invalid, expired, or belongs to another user.'));
      try {
        const githubIdentity = await this.deps.githubApp.authorizeUser(identity.user.id, code, (await this.githubPublicUrl(req)), {
          expectedAccountId: pending.githubAccountId,
          // Linked to vouch for or make an installation, an account does not
          // take over as the one the person works as (the first one linked still does).
          makeActive: !pending.installationId && pending.returnTo !== 'installation'
            && (pending.selectAccount || !pending.githubAccountId),
        });
        await this.saveGithubIdentity(identity.user.id, githubIdentity);
        const activeAccountId = (await this.deps.githubApp.activeUserAccountId(identity.user.id));
        if (activeAccountId) {
          const { GitProfiles, userGitScope } = await import('../autonomy/git-profiles.js');
          (await new GitProfiles(this.deps.store, this.deps.broker, undefined, userGitScope(identity.user.id))
            .setActiveGithub(activeAccountId));
        }
        if (pending.installationId) {
          // Back from confirming the account an installation was made with (the installation callback).
          await this.deps.githubApp.connectExistingInstallation(pending.organizationId, identity.user.id, pending.installationId);
          const destination = pending.returnTo === 'profile'
            ? (await userProfilePath(this.deps.store, pending.organizationId))
            : (await organizationSettingsPath(this.deps.store, pending.organizationId));
          res.writeHead(303, { location: `${destination}?github=connected&organizationId=${encodeURIComponent(pending.organizationId)}` });
          return void res.end();
        }
        if (pending.returnTo === 'connection') {
          // Started from a task's Connect button: its pending GitHub connections finish now.
          await this.linkPersonalGithubInstallation(identity.user.id, githubIdentity, false);
          this.sweepConnections();
          return (await this.githubCallbackPage(res, 200, 'GitHub is connected. You can close this tab and return to your task.'));
        }
        if (pending.returnTo !== 'installation') {
          const installUrl = (await this.linkPersonalGithubInstallation(identity.user.id, githubIdentity, pending.returnTo === 'profile'));
          if (installUrl) {
            res.writeHead(303, { location: installUrl });
            return void res.end();
          }
          for (const project of (await this.deps.store.listProjects()).filter((candidate) => candidate.organizationId === pending.organizationId))
            await this.ensureProjectWiki(project, identity.user.id);
        }
        if (pending.returnTo === 'installation') {
          // GitHub has said which account the person means. The App already on
          // it (or on an organization it administers) is offered for this
          // organization; otherwise GitHub's installer opens, as that account.
          // Never the installer first: for an account the App is already on,
          // GitHub shows its settings page, which never returns here.
          const installUrl = await this.installationStep(pending.organizationId, identity.user.id, githubIdentity.id);
          if (installUrl) {
            res.writeHead(303, { location: installUrl });
            return void res.end();
          }
        }
        const destination = pending.returnTo === 'profile'
          ? (await userProfilePath(this.deps.store, pending.organizationId))
          : (await organizationSettingsPath(this.deps.store, pending.organizationId));
        res.writeHead(303, { location: `${destination}?github=${pending.returnTo === 'installation' ? 'choose-installation' : 'ready'}&organizationId=${encodeURIComponent(pending.organizationId)}${pending.returnTo === 'installation' ? '#settings-code' : ''}` });
        return void res.end();
      } catch (error) {
        return (await this.githubCallbackPage(res, 502, `GitHub authorization failed: ${error instanceof Error ? error.message : String(error)}`));
      }
    }
    if (p === '/api/github/callback' && method === 'GET' && this.deps.githubApp && this.deps.identity) {
      const installationId = url.searchParams.get('installation_id') ?? '';
      const state = url.searchParams.get('state') ?? '';
      const identity = await this.deps.identity.session(requestHeaders(req.headers));
      if (!identity || !installationId || !state) return (await this.githubCallbackPage(res, 400, 'The GitHub installation callback is incomplete.'));
      const pending = (await this.deps.store.consumeGithubInstallState(state, identity.user.id));
      if (!pending) return (await this.githubCallbackPage(res, 400, 'This GitHub installation link is invalid, expired, or belongs to another user.'));
      try {
        // `installation_id` is a public number in a URL anyone can forge, and on
        // a hosted cell the App's installations belong to every tenant. Link
        // one only when this person can administer it on GitHub.
        const verification = (await this.deps.githubApp.status(identity.user.id));
        if (verification.userAuthorized) {
          try { await this.deps.githubApp.connectExistingInstallation(pending.organizationId, identity.user.id, installationId); }
          catch (error) {
            if (!(error instanceof GitHubInstallationNotAdministeredError) || !verification.oauthConfigured) throw error;
            // Installed with a GitHub account the person has not linked (often
            // another of their own): GitHub says which account they are
            // signed in to, that account is linked, and the installation is
            // connected if it administers it (the OAuth callback).
            const oauthState = (await this.deps.store.createGithubInstallState(pending.organizationId, identity.user.id,
              { returnTo: pending.returnTo === 'profile' ? 'profile' : 'installation', selectAccount: true, installationId }));
            res.writeHead(303, { location: await this.deps.githubApp.userAuthorizationUrl(oauthState, (await this.githubPublicUrl(req)),
              { selectAccount: true }) });
            return void res.end();
          }
        } else if (verification.oauthConfigured) {
          // Verify through GitHub first; they then pick the installation they just made.
          const oauthState = (await this.deps.store.createGithubInstallState(pending.organizationId, identity.user.id,
            { returnTo: 'installation' }));
          res.writeHead(303, { location: await this.deps.githubApp.userAuthorizationUrl(oauthState, (await this.githubPublicUrl(req))) });
          return void res.end();
        } else if (this.deps.hosted) {
          return (await this.githubCallbackPage(res, 403, 'Connect your GitHub account first, then install the App.'));
        } else {
          // A self-hosted App configured without OAuth cannot verify anything;
          // its installations are the operator's own.
          await this.deps.githubApp.connectInstallation(pending.organizationId, installationId);
        }
        const status = (await this.deps.githubApp.status(identity.user.id));
        // Sign-in that continued to installation already authorized this exact account.
        const authorized = Boolean(pending.githubAccountId && (await this.deps.githubApp.listUserAccounts(identity.user.id))
          .some((account) => account.id === pending.githubAccountId));
        if (pending.returnTo === 'profile' && status.oauthConfigured && !authorized) {
          const oauthState = (await this.deps.store.createGithubInstallState(pending.organizationId, identity.user.id,
            { returnTo: 'profile', selectAccount: pending.selectAccount,
              githubAccountId: pending.githubAccountId, githubLogin: pending.githubLogin }));
          const publicUrl = (await this.githubPublicUrl(req));
          res.writeHead(303, { location: await this.deps.githubApp.userAuthorizationUrl(oauthState, publicUrl, {
            login: pending.githubLogin, selectAccount: pending.selectAccount,
          }) });
          return void res.end();
        }
        // Repository provisioning needs a human user authorization. Installing
        // the organization App is still a complete repository-transport setup on
        // its own; defer wiki creation until a connected person is available.
        if (status.userAuthorized) {
          for (const project of (await this.deps.store.listProjects()).filter((candidate) => candidate.organizationId === pending.organizationId))
            await this.ensureProjectWiki(project, identity.user.id);
        }
        const destination = pending.returnTo === 'profile'
          ? (await userProfilePath(this.deps.store, pending.organizationId))
          : (await organizationSettingsPath(this.deps.store, pending.organizationId));
        res.writeHead(303, { location: `${destination}?github=connected&organizationId=${encodeURIComponent(pending.organizationId)}` });
        return void res.end();
      } catch (error) {
        return (await this.githubCallbackPage(res, 502, `GitHub could not be connected: ${error instanceof Error ? error.message : String(error)}`));
      }
    }
    if (p === '/api/login' && method === 'POST') {
      const b = await this.body(req);
      const email = String(b.email ?? '').trim().toLowerCase();
      const throttleKeys = [`ip:${this.clientAddress(req)}`, ...(email ? [`email:${email}`] : [])];
      if (this.loginBlocked(throttleKeys))
        return this.json(res, 429, { error: 'too many failed sign-in attempts; try again in a few minutes' });
      if (this.deps.identity) {
        try {
          const response = await this.deps.identity.signIn(String(b.email ?? ''), String(b.password ?? ''), requestHeaders(req.headers));
          if (response.ok) this.clearLoginFailures(throttleKeys); else this.noteLoginFailure(throttleKeys);
          return this.sendWebResponse(res, response);
        } catch { this.noteLoginFailure(throttleKeys); return this.json(res, 401, { error: 'invalid email or password' }); }
      }
      if (this.deps.hosted) return this.json(res, 503, { error: 'hosted mode requires the identity service' });
      // Constant-time, like the Stripe webhook and the agent-mail ingest secret:
      // this compares a shared secret on an unauthenticated route.
      if (this.deps.password && timingSafeEqualStr(String(b.password ?? ''), this.deps.password)) {
        this.clearLoginFailures(throttleKeys);
        const { sid } = (await this.newSession());
        res.setHeader('set-cookie', this.sessionCookie(req, sid));
        return this.json(res, 200, { token: sid, user: 'me' });
      }
      this.noteLoginFailure(throttleKeys);
      return this.json(res, 401, { error: 'invalid password' });
    }
    if (p === '/api/setup' && method === 'POST' && this.deps.identity) {
      if ((await this.deps.identity.hasUsers())) return this.json(res, 409, { error: `${(await this.siteName)} has already been set up` });
      const b = await this.body(req);
      try {
        const { response, user } = await this.deps.identity.bootstrap(
          { name: String(b.name ?? ''), email: String(b.email ?? ''), password: String(b.password ?? '') },
          requestHeaders(req.headers),
        );
        (await this.deps.authorization?.bootstrapAdministrator(user.id));
        (await this.deps.store.claimPersonalOrganization(user.id, user.name));
        (await this.deps.store.kvSet(`git:onboarding:${user.id}`, 'pending'));
        if (this.deps.hosted) (await this.enableHostedOnboarding(user.id, 'org_personal'));
        for (const project of (await this.deps.store.listProjects()).filter((candidate) => candidate.organizationId === 'org_personal')) {
          (await this.deps.store.setProjectMembership(project.id, { kind: 'user', userId: user.id }, 'owner'));
        }
        return this.sendWebResponse(res, response);
      } catch (e) { return this.json(res, 400, { error: e instanceof Error ? e.message : String(e) }); }
    }
    if (p === '/api/signup' && method === 'POST' && this.deps.identity) {
      // The first account must still go through /setup so it becomes the one
      // explicit trust root. Later self-signups each land in their own personal
      // workspace organization (provisioned below) — a usable app immediately,
      // and they can still be invited into other organizations.
      if (!(await this.deps.identity.hasUsers())) return this.json(res, 409, { error: 'set up the first administrator before signing up' });
      const b = await this.body(req);
      try {
        const versions = assertPolicyAcceptance('signup', b.acceptedPolicies, b.policyVersions);
        const response = await this.deps.identity.signUp(
          { name: String(b.name ?? ''), email: String(b.email ?? ''), password: String(b.password ?? '') },
          requestHeaders(req.headers),
        );
        if (!response.ok) {
          // Better Auth reports the real reason as `.message` (e.g. "User already
          // exists"). Surface it verbatim instead of the client's generic
          // fallback, so a duplicate email or weak password reads clearly.
          const detail = (await response.clone().json().catch(() => ({}))) as any;
          return this.json(res, response.status === 422 ? 409 : (response.status || 400),
            { error: detail?.message ?? 'could not create account' });
        }
        // A fresh identity gets its own personal-workspace organization so it
        // lands in a usable app immediately — no "no access yet" waiting room.
        const created = (await response.clone().json().catch(() => ({}))) as any;
        const userId = created?.user?.id ? String(created.user.id) : undefined;
        if (userId) {
          (await this.provisionPersonalWorkspace(userId, String(created?.user?.name ?? b.name ?? '')));
          (await this.deps.store.kvSet(`git:onboarding:${userId}`, 'pending'));
          (await this.deps.store.recordPolicyAcceptance({ userId, email: String(created?.user?.email ?? b.email ?? ''),
            context: 'signup', versions }));
        }
        return this.sendWebResponse(res, response);
      } catch (e) { return this.json(res, 400, { error: e instanceof Error ? e.message : String(e) }); }
    }
    if (p === '/api/meta' && method === 'GET') {
      const consoleRevision = staticAssetRevision(path.join(this.deps.staticDir, 'app.js'));
      return this.json(res, 200, {
        agent: this.deps.agentInfo,
        version: this.deps.version ?? '1.0.0',
        cli: { minVersion: MIN_CLI_VERSION },
        ...(consoleRevision ? { consoleRevision } : {}),
        timingEnabled: (await this.cachedTimingEnabled()),
        resolveAgentEnabled: RESOLVE_AGENT_ENABLED,
        explanationsEnabled: EXPLANATIONS_ENABLED,
        cellId: this.deps.cellId ?? 'local',
        hosted: this.deps.hosted ?? false,
        // Repositories tavya hosts can be made here (world/hosted-git.ts).
        hostsRepositories: Boolean(this.deps.hostedGit),
        hostLocal: this.hostLocal,
        siteName: (await this.siteName),
        skin: skinOf((await this.deps.store.getSettings('global', 'appearance'))),
        taskList: taskListOf((await this.deps.store.getSettings('global', 'appearance'))),
        worldProviders: this.deps.worlds.catalog(),
        // Which inbox delivery channels actually have an adapter wired. The console
        // used to render Email/Slack switches unconditionally and toast "saved" for
        // them, but `src/main.ts` only registers those adapters when
        // KARMAX_EMAIL_DELIVERY_URL / KARMAX_SLACK_DELIVERY_URL are set — so a user
        // could enable Email, be told it saved, and then simply never be notified
        // again (the failure was logged server-side only). Report the truth and let
        // the UI disable what cannot work.
        deliveryChannels: this.deps.deliveryChannels ?? ['browser'],
        sso: ssoSession(this.deps.identity),
        google: this.deps.identity?.googleEnabled ?? false,
        github: this.deps.identity?.githubEnabled ?? false,
        modelBenchmarks: this.artificialAnalysis.available,
        // The phone apps register for native push only once the installation's Firebase key is set (wiki features/phone-apps).
        nativePush: (await this.deps.nativePush?.available()) ?? false,
        // Dictation where the browser has no recognizer of its own (Electron,
        // Firefox) needs an OpenRouter key to pay for it (wiki features/push-and-voice).
        serverDictation: Boolean(process.env.OPENROUTER_API_KEY)
          || Boolean(this.deps.broker && await includedModel(this.deps.store, this.deps.broker).catch(() => undefined)),
        // Whether an error shown in the console can be reported (wiki features/error-reports).
        errorReports: Boolean(await errorReporter()?.destination().catch(() => undefined)),
        // Where an agent's form may save: the console draws forms by this, the
        // server's own list, so a tab open across a deploy reads the new one (wiki features/message-forms).
        messageForms: messageFormPolicy(),
      });
    }
    // The serving commit (public: the repository is) lets a deploy, the
    // staging smoke suite and the production check prove what is live.
    const revision = releaseRevision();
    const revisionField = revision ? { revision } : {};
    if (p === '/api/health/live' && method === 'GET') return this.json(res, 200, { ok: true, ...revisionField, ts: Date.now() });
    if (p === '/api/health/ready' && method === 'GET') {
      try {
        await withTimeout(this.deps.store.checkDatabaseAsync(), 2_000);
        await withTimeout(this.deps.client.workflowService.getSystemInfo({}), 2_000);
        return this.json(res, 200, { ok: true, database: 'ready', temporal: 'ready', ...revisionField, ts: Date.now() });
      } catch {
        return this.json(res, 503, { ok: false, ...revisionField, ts: Date.now() });
      }
    }

    // Browser attachments use HttpOnly session cookies; API clients use headers.
    const attGet = p.match(/^\/api\/attachments\/([^/]+)$/);
    if (attGet && method === 'GET') {
      const projectId = url.searchParams.get('projectId') ?? undefined;
      const attachmentSession = await this.auth(req, projectId);
      if (!attachmentSession) return this.json(res, 401, { error: 'unauthorized' });
      if (projectId && !(await this.authz.check(attachmentSession.apiToken, 'task:read', { projectId })).ok)
        return this.json(res, 403, { error: 'missing capability task:read' });
      // New uploads are project-scoped. Unscoped rows are legacy attachments
      // created before the ACL table existed and remain readable for migration.
      if ((await this.deps.store.attachmentIsScoped(attGet[1]!)) && (!projectId || !(await this.deps.store.attachmentAllowed(attGet[1]!, projectId))))
        return this.json(res, 404, { error: 'attachment not found' });
      const got = this.attachments.read(attGet[1]!);
      if (!got) return void res.writeHead(404).end('not found');
      res.writeHead(200, {
        'content-type': got.mediaType,
        'cache-control': 'private, max-age=31536000, immutable',
        ...(url.searchParams.get('name')
          ? { 'content-disposition': `attachment; filename="attachment"; filename*=UTF-8''${encodeURIComponent(url.searchParams.get('name')!)}` }
          : {}),
        'x-content-type-options': 'nosniff',
      });
      return void res.end(got.buf);
    }

    // A Review artifact through the signed URL `POST /review-action` minted: its
    // own credential, since a <video>/<img>/<iframe> cannot send a header and a
    // media element asks for each byte range anew. The trailing name is cosmetic.
    const signedArtifact = p.match(/^\/api\/artifact-content\/([^/]+)(?:\/[^/]*)?$/);
    if (signedArtifact && (method === 'GET' || method === 'HEAD')) {
      const grant = await this.artifactUrls.verify(signedArtifact[1]!);
      if (!grant) return this.json(res, 403, { error: 'this link has expired; open the artifact again' });
      const download = url.searchParams.has('download');
      if (!grant.artifact) return this.serveArtifact(req, res, grant.taskId, grant.path, false, download);
      // A saved copy's bytes never change: the browser keeps them while the URL lasts,
      // so reopening, seeking back, and the Review tile's own load cost nothing more.
      const saved = await this.deps.store.getPromotedArtifact(grant.artifact);
      if (!saved || saved.taskId !== grant.taskId || saved.expiresAt != null && saved.expiresAt <= Date.now())
        return this.json(res, 404, { error: 'this file is no longer kept; open the artifact again' });
      return this.serveSavedArtifact(req, res, saved, { download,
        cache: `private, max-age=${Math.max(0, Math.floor((grant.expiresAt - Date.now()) / 1000))}, immutable` });
    }

    // ── authenticated endpoints ──
    const requestedScope = await this.requestScope(p, url);
    const auditScope = requestedScope.projectId ? `project:${requestedScope.projectId}`
      : requestedScope.organizationId ? `organization:${requestedScope.organizationId}` : 'global';
    if (requestedScope.conflict) {
      (await this.deps.authorization?.audit('anonymous', 'http.denied.scope-conflict', auditScope, { path: p, method, reason: requestedScope.conflict }));
      return this.json(res, 403, { error: requestedScope.conflict });
    }
    const session = await this.auth(req, requestedScope.projectId, requestedScope.organizationId);
    if (!session) {
      // Denials are audited too: cross-tenant probing must be visible to an
      // administrator, not only successful requests.
      (await this.deps.authorization?.audit('anonymous', 'http.denied.unauthenticated', auditScope, { path: p, method }));
      return this.json(res, 401, { error: 'unauthorized' });
    }
    const token = session.apiToken;
    const { api, store } = this.deps;
    let authRecord = (await this.deps.tokens.verify(token));
    if (!authRecord) return this.json(res, 401, { error: 'unauthorized' });
    let callerIdentity = resolveCallerIdentity(authRecord, session.userId);
    const organizationResource = p.match(/^\/api\/organizations\/([^/]+)\/(accounts|git-profiles|credentials|workflows)(\/.*)?$/);
    // The legacy un-namespaced aliases (`/api/accounts`, `/api/git-profiles`,
    // `/api/credentials`) carry no organization, and `requestScope` derives none
    // for them — so this used to fall straight through to `org_personal` and
    // read/write ANOTHER tenant's credential handles and config-home logins with
    // the tenant guard inert. The bearer's own organization is the correct
    // default (the payments block at `/api/cards` already does exactly this).
    const resourceOrganizationId = organizationResource?.[1] ?? requestedScope.organizationId
      ?? authRecord?.organizationId ?? 'org_personal';
    const resourcePath = organizationResource
      ? `/api/${organizationResource[2]}${organizationResource[3] ?? ''}`
      : p;

    // Authorization is independent of actor type. Personal self-service routes
    // below require the same verified account subject for browsers and delegates.
    const decision = await this.routeDecision(token, authRecord, session, method, p, url, requestedScope);
    const required = decision.required;
    // A request that wrote says so to the pages that show what it addressed
    // (change-notices.ts): once it has answered, so a re-read finds the write.
    if (method !== 'GET' && method !== 'HEAD') res.once('finish', () => {
      void (async () => {
        const notice = changeNoticeFor({ method, path: p, status: res.statusCode, capability: required,
          scope: await writtenScope(requestedScope, authRecord, store),
          userId: callerIdentity.humanSubject?.userId, client: req.headers[CONSOLE_CLIENT_HEADER] });
        if (notice) this.changes.publish(notice);
        if (filesChangedByRequest({ method, path: p, status: res.statusCode })) {
          const scope = await writtenScope(requestedScope, authRecord, store);
          if (scope.projectId) await this.filesChanged([scope.projectId], req.headers[CONSOLE_CLIENT_HEADER]);
        }
      })().catch(() => { /* a page that missed it reads again when it next comes into view */ });
    });
    if (decision.required) {
      const { checked } = decision;
      const auditedIdentity = resolveCallerIdentity(checked.record ?? authRecord, session.userId);
      const principal = actorPrincipal(auditedIdentity.actor);
      if (!decision.allowed) {
        (await this.deps.authorization?.audit(principal, `http.denied.${required}`, auditScope,
          { path: p, method, reason: checked.reason ?? `missing capability ${required}`,
            ...identityAuditDetail(auditedIdentity), ...this.requestOrigin(req, session) }));
        return this.json(res, 403, { error: await this.routeRefusal(decision, authRecord) });
      }
      if (checked.ok && checked.record) {
        authRecord = checked.record;
        callerIdentity = resolveCallerIdentity(authRecord, session.userId);
      }
      if (method !== 'GET' && method !== 'HEAD')
        (await this.deps.authorization?.audit(principal, `http.${method.toLowerCase()}.${required}`, auditScope,
          { path: p, ...identityAuditDetail(auditedIdentity), ...this.requestOrigin(req, session) }));
    }

    if (required && requestedScope.projectId && !['GET', 'HEAD'].includes(method)) {
      const originalOrganization = (await store.getProject(requestedScope.projectId))?.organizationId;
      this.requestGuards.set(req, async () => {
        if ((await store.getProject(requestedScope.projectId!))?.organizationId !== originalOrganization)
          throw new ProjectTransferError('Project moved while this request was being prepared. Reload and retry.');
        const checked = await this.authz.check(token, required, requestedScope);
        if (!checked.ok) throw new CapabilityError(checked.reason ?? 'Access changed. Reload and retry.');
      });
    }
    try {
      if (await this.oauthRoutes.handleApi(req, res, url, { session, record: authRecord, identity: callerIdentity })) return;
      const sharingSettings = p.match(/^\/api\/(organizations|projects)\/([^/]+)\/conversation-sharing$/);
      if (sharingSettings) {
        const [, scope, id] = sharingSettings;
        const organization = scope === 'organizations';
        if (!(organization ? (await store.getOrganization(id!)) : (await store.getProject(id!)))) return this.json(res, 404, { error: 'scope not found' });
        const key = `conversation-sharing:${organization ? 'organization' : 'project'}:${id}`;
        if (method === 'PUT') {
          const body = await this.body(req);
          if (organization ? typeof body.enabled !== 'boolean' : !['inherit', 'disabled'].includes(body.value))
            return this.json(res, 400, { error: 'invalid sharing setting' });
          (await store.kvSet(key, organization ? (body.enabled ? 'enabled' : 'disabled') : body.value));
        } else if (method !== 'GET') return this.json(res, 405, { error: 'method not allowed' });
        return this.json(res, 200, { ...(organization ? { enabled: (await store.kvGet(key)) === 'enabled' } : (await sharingPolicy(store, id!))),
          canManage: (await this.authz.check(token, organization ? 'organization:edit' : 'project:settings:write', requestedScope)).ok });
      }
      // Early access (wiki features/early-access): the stage of each feature
      // flag, set by the operator, and an organization's opt-in.
      if (p === '/api/settings/feature-flags') {
        if (method !== 'GET' && method !== 'PUT') return this.json(res, 405, { error: 'method not allowed' });
        const write = method === 'PUT';
        if (!(await this.authz.check(token, write ? 'settings:write' : 'settings:read')).ok)
          return this.json(res, 403, { error: `Only a ${(await this.siteName)} installation operator can ${write ? 'change' : 'see'} feature rollouts` });
        if (write) {
          const body = await this.body(req);
          if (typeof body.name !== 'string' || !Object.hasOwn(FEATURE_FLAGS, body.name)) return this.json(res, 400, { error: 'no such feature flag' });
          if (!isRolloutStage(body.stage)) return this.json(res, 400, { error: 'stage is off, early or on' });
          (await setRolloutStage(store, body.name, body.stage));
        }
        const stages = (await rolloutStages(store));
        return this.json(res, 200, {
          flags: Object.entries(FEATURE_FLAGS).map(([name, flag]) => ({ name, title: flag.title, description: flag.description,
            ...(flag.terms ? { terms: flagTermsTip(flag), termsUrl: flag.terms.url } : {}),
            stage: stages[name], shippedStage: flag.stage })),
          earlyAccessOrganizations: (await store.kvEntries('early-access:organization:')).length,
          canManage: write || (await this.authz.check(token, 'settings:write')).ok,
        });
      }
      const earlyAccess = p.match(/^\/api\/organizations\/([^/]+)\/early-access$/);
      if (earlyAccess) {
        const organizationId = earlyAccess[1]!;
        if (!(await store.getOrganization(organizationId))) return this.json(res, 404, { error: 'organization not found' });
        if (method === 'PUT') {
          const body = await this.body(req);
          if (typeof body.enabled !== 'boolean') return this.json(res, 400, { error: 'enabled is true or false' });
          (await setEarlyAccess(store, organizationId, body.enabled));
        } else if (method !== 'GET') return this.json(res, 405, { error: 'method not allowed' });
        return this.json(res, 200, { enabled: (await hasEarlyAccess(store, organizationId)),
          features: (await enabledFeatures(store, organizationId)),
          canManage: (await this.authz.check(token, 'organization:edit', { organizationId })).ok });
      }
      const conversationShare = p.match(/^\/api\/tasks\/([^/]+)\/conversation-share$/);
      if (conversationShare) {
        const taskId = conversationShare[1]!;
        const task = (await store.getTask(taskId));
        if (!task) return this.json(res, 404, { error: 'task not found' });
        // Bind mutations and link discovery to the record itself, even when a
        // caller supplies a conflicting projectId query parameter.
        const actualScope = { taskId, projectId: task.projectId, organizationId: (await store.getProject(task.projectId))?.organizationId };
        if (!(await this.authz.check(token, 'task:conversation:share', actualScope)).ok)
          return this.json(res, 403, { error: 'conversation sharing is not allowed in this project' });
        const role = url.searchParams.get('role') ?? 'do';
        const policy = (await sharingPolicy(store, task.projectId));
        if (method === 'DELETE') {
          (await revokeShare(store, taskId, role));
          return this.json(res, 200, { revoked: true });
        }
        let share = (await currentShare(store, taskId, role));
        if (method === 'POST') {
          if (!policy.effective) return this.json(res, 403, { error: 'Public conversation sharing is disabled by organization or project settings' });
          const view = await api.getTaskView(token, taskId);
          const transcript = view?.transcripts?.find(t => t.role === role);
          const messages = transcript?.messages ?? (role === 'do' ? view?.messages : undefined);
          if (!messages?.length) return this.json(res, 404, { error: 'conversation not found' });
          share = (await createShare(store, taskId, role, messages));
        } else if (method !== 'GET') return this.json(res, 405, { error: 'method not allowed' });
        // Give the dialog an actionable destination for the policy that blocks
        // sharing. Match the settings endpoint's scope when checking management.
        const settings = policy.effective ? null : !policy.organization
          ? { scope: 'organization', id: actualScope.organizationId!, canManage: (await this.authz.check(token,
            'organization:edit', { organizationId: actualScope.organizationId })).ok }
          : { scope: 'project', id: task.projectId, canManage: (await this.authz.check(token,
            'project:settings:write', { projectId: task.projectId, organizationId: actualScope.organizationId })).ok };
        return this.json(res, 200, { enabled: policy.effective, settings,
          url: share ? `/share/conversations/${share.id}` : null, createdAt: share?.createdAt });
      }
      // Sign out everywhere (wiki features/sign-out-everywhere): GET says what
      // stops, POST does it. The person's own, with unscoped personal access
      // (a browser session, the CLI, an unlimited personal token): not an
      // agent acting for them, nor a token limited to some of their work.
      if (p === '/api/user/sign-out-everywhere' && (method === 'GET' || method === 'POST')) {
        const subject = requireHumanSubject(callerIdentity);
        const grantCeiling = session.appGrant?.ceiling;
        if ((authRecord.taskId && authRecord.taskId !== '*') || authRecord.kind !== 'human'
          || (grantCeiling && (grantCeiling.level || grantCeiling.organizationId || grantCeiling.projectIds?.length)))
          return this.json(res, 403, { error: 'only you can sign yourself out everywhere: unscoped personal access is required' });
        const scope = { userId: subject.userId, by: `user:${subject.userId}` };
        if (method === 'GET') return this.json(res, 200, await this.signOutEverywhere().preview(scope));
        const result = await this.signOutEverywhere().run(scope);
        res.setHeader('set-cookie', this.sessionCookie(req, ''));
        return this.json(res, 200, result);
      }
      // An installation administrator signs someone out everywhere (a
      // compromised account): all of it, as if they had done it themselves.
      const userSignOut = p.match(/^\/api\/users\/([^/]+)\/sign-out-everywhere$/);
      if (userSignOut && (method === 'GET' || method === 'POST')) {
        const userId = userSignOut[1]!;
        if (!(await this.deps.identity?.userById(userId))) return this.json(res, 404, { error: 'no such user' });
        const by = actorPrincipal(callerIdentity.actor);
        const scope = { userId, by };
        if (method === 'GET') return this.json(res, 200, await this.signOutEverywhere().preview(scope));
        const result = await this.signOutEverywhere().run(scope);
        if (by !== `user:${userId}`) void this.tellSignedOut(req, userId, by);
        else res.setHeader('set-cookie', this.sessionCookie(req, ''));
        return this.json(res, 200, result);
      }
      // An organization's administrator stops what acts for a member here (its
      // tasks, tokens and sign-ins limited to it, chat links through its bots).
      // Their sessions are personal and span organizations, so they stay;
      // removing the member is what cuts a compromised account off from here.
      const memberSignOut = p.match(/^\/api\/organizations\/([^/]+)\/members\/([^/]+)\/sign-out-everywhere$/);
      if (memberSignOut && (method === 'GET' || method === 'POST')) {
        const [, organizationId, userId] = memberSignOut as unknown as [string, string, string];
        if (!(await store.organizationMembership(organizationId, userId))) return this.json(res, 404, { error: 'not a member of this organization' });
        const by = actorPrincipal(callerIdentity.actor);
        // As for removing them: nobody signs out someone they could not change.
        (await this.deps.authorization?.assertCanChangePrincipal(by, `user:${userId}`, organizationId,
          authRecord?.kind === 'human' ? undefined : authRecord?.caps));
        const scope = { userId, by, organizationId };
        if (method === 'GET') return this.json(res, 200, await this.signOutEverywhere().preview(scope));
        const result = await this.signOutEverywhere().run(scope);
        if (by !== `user:${userId}`) void this.tellSignedOut(req, userId, by, organizationId);
        return this.json(res, 200, result);
      }
      if (p === '/api/logout' && method === 'POST') {
        const bearer = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : undefined;
        const legacyId = bearer ?? req.headers.cookie?.split(';').map(value => value.trim())
          .find(value => value.startsWith('krmax_session='))?.slice('krmax_session='.length);
        if (legacyId) {
          const legacy = this.sessions.get(legacyId);
          this.sessions.delete(legacyId);
          if (legacy) await this.deps.tokens.revoke(legacy.apiToken);
        }
        res.setHeader('set-cookie', this.sessionCookie(req, ''));
        if (this.deps.identity) return this.sendWebResponse(res, await this.deps.identity.signOut(requestHeaders(req.headers)));
        return this.json(res, 200, { ok: true });
      }
      if (p === '/api/user/account-deletion-request' && method === 'POST') {
        const subject = requireHumanSubject(callerIdentity);
        const privacyContact = ((await this.deps.paidLaunchSettings?.publicLaunchInfo()) ?? publicLaunchInfo()).contacts.privacy;
        const request = { requestedAt: Date.now(), userId: subject.userId,
          email: (await this.deps.identity?.listUsers())?.find((user) => user.id === subject.userId)?.email ?? session.email };
        (await store.kvSet(`account-deletion:${subject.userId}`, JSON.stringify(request)));
        if (privacyContact && this.deps.email && (await this.deps.email.configured())) {
          await this.deps.email.send({ to: privacyContact, subject: `${(await this.siteName)} account deletion request`,
            text: `A signed-in user requested account deletion.\n\nUser id: ${subject.userId}\nEmail: ${request.email ?? 'not available'}\nRequested at: ${new Date(request.requestedAt).toISOString()}\n\nVerify ownership and organization/resource transfer before deleting data.` })
            .catch((error) => console.error('[privacy] deletion-request notification failed:', error instanceof Error ? error.message : error));
        }
        return this.json(res, 202, { ...request, privacyContact: privacyContact ?? null,
          next: 'We will verify ownership and organization/resource transfer needs before irreversible deletion.' });
      }
      if (p === '/api/user/paid-subscriptions' && method === 'GET') {
        const subject = requireHumanSubject(callerIdentity);
        // Personal billing metadata is cross-organization. A scoped agent must
        // not use its human delegation to enumerate unrelated organizations.
        if (authRecord.organizationId || authRecord.projectId || authRecord.projectIds?.length)
          return this.json(res, 403, { error: 'unscoped personal access is required' });
        if (!this.deps.subscriptions) return this.json(res, 503, { error: 'subscription billing is unavailable' });
        const subscriptions = [];
        for (const subscription of await this.deps.subscriptions.paidSubscriptionsForUser(subject.userId)) {
          const organization = await store.getOrganization(subscription.organizationId);
          if (!organization) continue;
          const membership = await store.organizationMembership(organization.id, subject.userId);
          const paymentAllowed = this.deps.identity && session.userId === subject.userId && this.deps.authorization
            ? allows(await this.personCaps(session, undefined, organization.id), 'payment:write')
            : (await this.authz.check(token, 'payment:write', { organizationId: organization.id })).ok;
          const canManage = membership?.role === 'owner' && paymentAllowed;
          subscriptions.push({ ...subscription, organizationName: organization.name, canManage: Boolean(canManage),
            settingsUrl: membership ? `${await organizationSettingsPath(store, organization.id)}#settings-plan` : null });
        }
        return this.json(res, 200, { subscriptions });
      }
      if (p === '/api/user/plans' && method === 'GET') {
        // The profile's Plans & billing: every organization one belongs to, its
        // plan (bought or gifted), its packs and its credits, and where to buy
        // more; plus subscriptions one paid for in organizations one has left.
        // Personal and cross-organization, like paid-subscriptions above.
        const subject = requireHumanSubject(callerIdentity);
        if (authRecord.organizationId || authRecord.projectId || authRecord.projectIds?.length)
          return this.json(res, 403, { error: 'unscoped personal access is required' });
        const managedProviders = ((await this.deps.providerConnections?.managedConnections()) ?? []).map((value) => value.provider);
        const organizations = [];
        for (const organization of await store.listOrganizations(subject.userId)) {
          const membership = await store.organizationMembership(organization.id, subject.userId);
          if (!membership) continue;
          const entitlements = await store.organizationEntitlements(organization.id);
          const paymentAllowed = this.deps.identity && session.userId === subject.userId && this.deps.authorization
            ? allows(await this.personCaps(session, undefined, organization.id), 'payment:write')
            : (await this.authz.check(token, 'payment:write', { organizationId: organization.id })).ok;
          const credit = entitlements.deployment === 'hosted' && managedProviders.length ? await computeCredit(store, organization.id) : null;
          organizations.push({ organizationId: organization.id, name: organization.name, slug: organization.slug, role: membership.role,
            plan: entitlements.plan, planName: entitlements.planName,
            gift: (await this.deps.subscriptions?.currentGift(organization.id)) ?? null,
            storagePacks: entitlements.storagePacks, giftedStoragePacks: entitlements.giftedStoragePacks,
            computePacks: entitlements.computePacks, giftedComputePacks: entitlements.giftedComputePacks,
            credits: credit ? { usedMicros: credit.usedMicros, heldMicros: credit.heldMicros, availableMicros: credit.availableMicros,
              totalMicros: (credit.creditMicros ?? 0) + credit.topUpMicros + (credit.trial?.monthMicros ?? 0) } : null,
            canManage: membership.role === 'owner' && Boolean(paymentAllowed),
            settingsUrl: `${await organizationSettingsPath(store, organization.id)}#settings-plan` });
        }
        const member = new Set(organizations.map((organization) => organization.organizationId));
        const formerSubscriptions = [];
        for (const subscription of (await this.deps.subscriptions?.paidSubscriptionsForUser(subject.userId)) ?? []) {
          if (member.has(subscription.organizationId)) continue;
          const organization = await store.getOrganization(subscription.organizationId);
          if (organization) formerSubscriptions.push({ ...subscription, organizationName: organization.name, canManage: false, settingsUrl: null });
        }
        return this.json(res, 200, { organizations, formerSubscriptions });
      }
      if (p === '/api/user/default-organization' && (method === 'GET' || method === 'PUT')) {
        const subject = requireHumanSubject(callerIdentity);
        const operator = allows(authRecord.caps, 'authorization:read');
        if (method === 'GET') {
          const organization = (await store.defaultOrganization(subject.userId, operator));
          return this.json(res, 200, { organizationId: organization?.id ?? null });
        }
        const b = await this.body(req);
        try {
          const organization = (await store.setDefaultOrganization(subject.userId, String(b.organizationId ?? ''), operator));
          return this.json(res, 200, { organizationId: organization.id });
        } catch (error) {
          return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      // Chat accounts linked to people (wiki planned/assistant §3).
      if (p === '/api/chat-links/pending' && method === 'GET') {
        requireHumanSubject(callerIdentity);
        return this.json(res, 200, await api.pendingChatLink(token, url.searchParams.get('t') ?? ''));
      }
      if (p === '/api/chat-links' && method === 'POST') {
        // A live session: a browser API token alone is not the person.
        requireInteractiveHuman(callerIdentity);
        const b = await this.body(req);
        return this.json(res, 201, await api.linkChatAccount(token, String(b.t ?? '')));
      }
      if (p === '/api/user/chat-links' && method === 'GET') {
        requireHumanSubject(callerIdentity);
        return this.json(res, 200, { links: await api.listChatLinks(token) });
      }
      const chatLinkMatch = p.match(/^\/api\/user\/chat-links\/([^/]+)$/);
      if (chatLinkMatch && method === 'DELETE') {
        requireHumanSubject(callerIdentity);
        return this.json(res, 200, await api.deleteChatLink(token, decodeURIComponent(chatLinkMatch[1]!)));
      }
      // A person's answer to an agent's secure form (wiki features/message-forms):
      // the form as the agent wrote it, and what they entered. Its save is made
      // here — checked against the one list of settings a form may write, and
      // filled from the form's own fields — then as the caller, through the
      // gateway's own front door, so it changes only what they could in Settings.
      if (p === '/api/message-forms/save' && method === 'POST') {
        const b = await this.body(req);
        const verdict = checkForm(String(b.form ?? ''));
        if (!verdict.ok) return this.json(res, 400, { error: `This form may not save: ${verdict.problem}.` });
        const save = verdict.form.save;
        if (!save) return this.json(res, 400, { error: 'This form saves nothing.' });
        return this.asCaller(req, res, save.method, save.path, fillFormTemplate(save.body, formValues(verdict.form, b.values)));
      }
      // Report an error seen in the console (wiki features/error-reports): a
      // task's current error ({taskId}), or one in the caller's words
      // ({message, where}). It is counted on the bug's event; `reported: false`
      // when this installation sends reports nowhere.
      if (p === '/api/error-reports' && method === 'POST') {
        const b = await this.body(req);
        const by = actorPrincipal(callerIdentity.actor);
        if (!this.errorReportAdmission.admit(by)) return this.json(res, 429, { error: 'too many reports; try again later' });
        let task: { id: string; projectId: string; error?: string; stage?: string; failedAt?: number } | undefined;
        if (typeof b.taskId === 'string' && b.taskId) {
          // The caller must be able to read the task where it lives: its
          // project and organization come from the record, never the request.
          // The route names no scope (the task is in the body), so a browser
          // session's token is for no organization in particular; read the task
          // with the session as it acts in the task's own project.
          const found = await store.taskMetadata(b.taskId);
          const project = found ? await store.getProject(found.projectId) : undefined;
          const inTask = found ? (await this.auth(req, found.projectId, project?.organizationId))?.apiToken ?? token : token;
          if (!found || !(await this.authz.check(inTask, 'task:read',
            { taskId: found.id, projectId: found.projectId, organizationId: project?.organizationId })).ok)
            return this.json(res, 404, { error: `no task ${b.taskId}` });
          const view = await api.getTaskView(inTask, found.id);
          // It has shown its error since it last changed, at the latest: a report made later is of then.
          const changed = [found.statusChangedAt, view?.updatedAt].filter((at): at is number => typeof at === 'number' && Number.isFinite(at));
          task = { id: found.id, projectId: found.projectId, ...(view?.error ? { error: String(view.error) } : {}), ...(view?.stage ? { stage: String(view.stage) } : {}),
            ...(changed.length ? { failedAt: Math.min(...changed) } : {}) };
        }
        const organizationId = task ? (await store.getProject(task.projectId))?.organizationId : undefined;
        const reported = await reportFromPerson(store, { by, ...(task ? { task } : {}), ...(organizationId ? { organizationId } : {}),
          ...(typeof b.message === 'string' ? { message: b.message } : {}), ...(typeof b.where === 'string' ? { where: b.where } : {}),
          ...(typeof b.note === 'string' ? { note: b.note } : {}) });
        return this.json(res, 200, { reported });
      }
      // A person's console preferences, the same on every device they sign in on.
      if (p === '/api/user/preferences' && (method === 'GET' || method === 'PATCH')) {
        const subject = requireHumanSubject(callerIdentity);
        if (method === 'GET') return this.json(res, 200, (await store.userPreferences(subject.userId)));
        const b = await this.body(req);
        const keys = (value: unknown) => value === undefined ? [] : Array.isArray(value) && value.length <= 50
          && value.every((key) => typeof key === 'string' && key.length > 0 && key.length <= 200) ? value as string[] : undefined;
        const dismiss = keys(b.dismiss), undismiss = keys(b.undismiss);
        if (!dismiss || !undismiss) return this.json(res, 400, { error: 'dismiss and undismiss are lists of up to 50 keys (strings of up to 200 characters)' });
        return this.json(res, 200, (await store.updateUserPreferences(subject.userId, { dismiss, undismiss })));
      }
      if (p === '/api/user/onboarding' && (method === 'GET' || method === 'PUT')) {
        const subject = requireHumanSubject(callerIdentity);
        const organizationId = String(url.searchParams.get('organizationId')
          ?? (await store.defaultOrganization(subject.userId, allows(authRecord.caps, 'authorization:read')))?.id ?? '');
        if (!organizationId || !(await store.organizationMembership(organizationId, subject.userId)))
          return this.json(res, 404, { error: 'organization not found' });
        const key = hostedOnboardingKey(subject.userId, organizationId);
        // Recover older accounts and interrupted signup provisioning on every read.
        if (this.deps.hosted) (await this.enableHostedOnboarding(subject.userId, organizationId));
        let record = parseHostedOnboardingRecord((await store.kvGet(key)));
        let finishReplay = false;
        if (method === 'PUT') {
          if (!this.deps.hosted || !record)
            return this.json(res, 404, { error: 'hosted onboarding is unavailable' });
          const b = await this.body(req);
          record = { ...record, display: parseHostedOnboardingDisplay(b.display) };
          finishReplay = b.finishReplay === true;
          (await store.kvSet(key, JSON.stringify(record)));
        }
        const enabledCredentials = await usableAgentCredentials(this.readinessDeps(), { organizationId });
        const clouds = await Promise.all(CLOUD_WORLD_PROVIDERS.map((provider) => store.getWorldProviderConnection(organizationId, provider)));
        const credit = await computeCredit(store, organizationId);
        const facts: HostedOnboardingFacts = {
          // This organization's own repository access; signing in with GitHub alone gives it none.
          github: (await store.listGitConnections(organizationId)).some((connection) => !connection.suspendedAt),
          // A login of its own: the trial's included model lets it work, but is not one.
          agentLogin: enabledCredentials.length > 0,
          ownCompute: (await Promise.all(clouds.map(async (connection) => !!connection?.enabled
            && !!await this.deps.broker?.hasHandle(connection.credentialHandle)))).some(Boolean),
          managedCompute: (await this.deps.subscriptions?.hasPaidSubscription(organizationId) ?? false)
            || (credit.creditMicros ?? 0) + credit.topUpMicros > 0,
          ...(credit.trial && credit.trial.leftMicros > 0 ? { computeTrial: { creditMicros: credit.trial.creditMicros,
            endsAt: credit.trial.endsAt, agents: !!(await includedModel(store, this.deps.broker)) } } : {}),
          vault: (await new VaultItems(store, this.deps.broker, undefined, organizationId).list())
            .some((item) => item.type === 'login' && item.fields.includes('password')),
          card: (await store.listOrganizationCards(organizationId)).length > 0,
          project: (await store.listOrganizationProjects(organizationId)).some((project) => !project.coordinator),
        };
        if (finishReplay && record?.replay && hostedOnboardingRequired(facts).every(Boolean)) {
          record = { display: record.display, completedAt: Date.now() };
          (await store.kvSet(key, JSON.stringify(record)));
        }
        let status = hostedOnboardingStatus({
          hosted: this.deps.hosted === true,
          organizationId,
          record,
          facts,
        });
        // Completion is sticky. Once all required live facts have been observed,
        // removing a provider later is maintenance, not a reason to onboard an
        // established account again.
        if (status.complete && record && !record.completedAt) {
          record = { ...record, completedAt: Date.now() };
          (await store.kvSet(key, JSON.stringify(record)));
          status = hostedOnboardingStatus({ hosted: true, organizationId, record, facts });
        }
        return this.json(res, 200, status);
      }
      if (p === '/api/user/export' && method === 'GET') {
        // Broad task-agent capabilities never imply ownership of a human's
        // personal archive. Require an authority-verified user subject.
        const subject = requireHumanSubject(callerIdentity);
        if (!this.deps.identity)
          return this.json(res, 401, { error: 'a signed-in user account is required' });
        const identityData = (await this.deps.identity.exportUserData(subject.userId));
        const { GitProfiles, userGitScope } = await import('../autonomy/git-profiles.js');
        const gitProfiles = new GitProfiles(store, this.deps.broker, undefined, userGitScope(subject.userId));
        const linked = (await store.exportUserData(subject.userId, String(identityData.profile.email ?? session.email ?? '')));
        const { format, version, exportedAt, security, ...linkedData } = linked;
        const value = {
          format,
          version,
          exportedAt,
          profile: identityData.profile,
          authentication: identityData.authentication,
          git: { defaultProfile: (await gitProfiles.defaultProfile()) ?? null, profiles: (await gitProfiles.list()) },
          security,
          policyAcceptances: (await store.policyAcceptances(subject.userId)),
          ...linkedData,
        };
        const label = String(identityData.profile.email ?? identityData.profile.name ?? 'user')
          .split('@')[0]!.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'user';
        return this.downloadJson(res, `${BRAND}-${label}-export-${new Date().toISOString().slice(0, 10)}.json`, value);
      }
      if (p === '/api/authorization/explain' && method === 'GET') {
        const reader = await this.authz.principalOf(authRecord, token);
        const explained = await this.explainAuthorization(reader, token, url);
        return this.json(res, explained.status, explained.body);
      }
      if (p === '/api/authorization/engine' && method === 'GET') {
        const { shadowCounts } = await import('../platform/authz/shadow.js');
        const { stats } = this.authz;
        return this.json(res, 200, { calls: stats.calls, meanMs: stats.calls ? stats.totalMs / stats.calls : 0, maxMs: stats.maxMs,
          byAction: Object.fromEntries(Object.entries(stats.byAction).map(([kind, entry]) => [kind, { calls: entry.calls, meanMs: entry.totalMs / entry.calls }])),
          shadow: shadowCounts() });
      }
      if (p === '/api/authorization/me' && method === 'GET') {
        const target = url.searchParams.get('path');
        const targetMethod = (url.searchParams.get('method') ?? 'GET').toUpperCase();
        if (target !== null && (!target.startsWith('/api/') || !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(targetMethod)))
          return this.json(res, 400, { error: 'path must be a /api/ path and method one of GET, POST, PUT, PATCH, DELETE' });
        const organizationId = authRecord.organizationId ?? requestedScope.organizationId
          ?? (authRecord.projectId ? await store.projectOrganizationAsync(authRecord.projectId) : undefined);
        const summary = await resolveAuthorizationSummary(store, this.deps.authorization, {
          caps: authRecord.caps, level: await this.callerLevel(authRecord, organizationId),
          projectId: authRecord.projectId, projectIds: authRecord.projectIds, organizationId,
        });
        return this.json(res, 200, {
          actor: authRecord.kind === 'agent' ? 'agent' : authRecord.kind,
          ...(summary.level ? { level: summary.level } : {}),
          scope: summary.scope,
          capabilities: summary.held,
          missing: summary.missing,
          ...(await this.heldBackOf(authRecord)),
          ...(target !== null ? { check: await this.routeCheck(req, authRecord, targetMethod, target) } : {}),
        });
      }
      if (p === '/api/settings/access' && method === 'GET') {
        if (!requestedScope.projectId && !requestedScope.organizationId)
          return this.json(res, 400, { error: 'Choose a project or organization.' });
        const allowed = async (capability: string, scope: { projectId?: string; organizationId?: string } = {}) =>
          (await this.authz.check(token, capability, scope)).ok;
        return this.json(res, 200, {
          organization: requestedScope.organizationId
            ? (await allowed('organization:edit', { organizationId: requestedScope.organizationId })) : false,
          project: requestedScope.projectId
            ? (await allowed('project:edit', { projectId: requestedScope.projectId })) : false,
          projectTransfer: requestedScope.projectId
            ? await allowed('project:transfer-out', { projectId: requestedScope.projectId, organizationId: requestedScope.organizationId }) : false,
          projectDelete: requestedScope.projectId
            ? (await allowed('project:delete', { projectId: requestedScope.projectId })) : false,
        });
      }
      if (p === '/api/settings/installation' && method === 'GET') {
        return this.json(res, 200, { canManage: (await this.authz.check(token, 'settings:write')).ok,
          hostLocal: this.hostLocal, siteName: (await this.siteName) });
      }
      if (p === '/api/settings/installation' && method === 'PUT') {
        const b = await this.body(req);
        const error = siteNameError(b.siteName);
        if (error) return this.json(res, 400, { error });
        const appearance = (await store.getSettings('global', 'appearance')) ?? {};
        const siteName = String(b.siteName).trim();
        (await store.setSettings('global', 'appearance', { ...appearance, siteName }));
        return this.json(res, 200, { ok: true, siteName });
      }
      // Installation-wide: operator accounts' usage is never an organization's
      // business, so the checks carry no organization or project scope.
      if (p === '/api/settings/service-limits' || p === '/api/settings/service-limits/check') {
        const service = this.deps.serviceLimits;
        if (!service) return this.json(res, 503, { error: 'service limits are unavailable' });
        const write = method !== 'GET';
        if (!['GET', 'PUT', 'POST'].includes(method) || (p.endsWith('/check') ? method !== 'POST' : method === 'POST'))
          return this.json(res, 405, { error: 'method not allowed' });
        if (!(await this.authz.check(token, write ? 'settings:write' : 'settings:read')).ok)
          return this.json(res, 403, { error: `Only a ${(await this.siteName)} installation operator can ${write ? 'change' : 'see'} service limits` });
        if (method === 'PUT') {
          const { ServiceLimitsInputError } = await import('../ops/service-limits.js');
          try { (await service.configure(await this.body(req))); }
          catch (error) {
            if (error instanceof ServiceLimitsInputError) return this.json(res, 400, { error: error.message });
            throw error;
          }
        }
        const view = method === 'GET' ? (await service.view()) : (await service.run());
        return this.json(res, 200, { ...view, canManage: write || (await this.authz.check(token, 'settings:write')).ok });
      }
      // Web analytics of the public site (wiki features/site-analytics):
      // installation operators (settings:read, the route table) read what this
      // and every other gateway process counted, written first if pending here.
      if (p === '/api/settings/site-analytics') {
        if (method !== 'GET') return this.json(res, 405, { error: 'method not allowed' });
        const today = new Date().toISOString().slice(0, 10);
        const to = url.searchParams.get('to') || today;
        const toMs = parseDay(to);
        const from = url.searchParams.get('from') || (toMs === undefined ? '' : new Date(toMs - 29 * 86_400_000).toISOString().slice(0, 10));
        const fromMs = parseDay(from);
        if (fromMs === undefined || toMs === undefined || fromMs > toMs)
          return this.json(res, 400, { error: 'from and to must be days (YYYY-MM-DD), from on or before to' });
        if (toMs - fromMs > 366 * 86_400_000) return this.json(res, 400, { error: 'at most a year at a time' });
        await this.siteAnalytics.flush();
        const identity = this.deps.identity as { userCreationTimes?: () => Promise<number[]> } | undefined;
        return this.json(res, 200, await siteAnalyticsReport(store, { from, to,
          ...(identity?.userCreationTimes ? { accountsCreated: () => identity.userCreationTimes!() } : {}) }));
      }
      // Error reports (wiki features/error-reports): GET where they go and the
      // task that fixes them; PUT {projectId} sends them there and makes that
      // task if the project has none, {projectId: null} turns them off.
      if (p === '/api/settings/error-reports') {
        if (method === 'GET') return this.json(res, 200, { settings: await errorReportSettings(store) });
        if (method !== 'PUT') return this.json(res, 405, { error: 'method not allowed' });
        const b = await this.body(req);
        if (b.projectId !== null && typeof b.projectId !== 'string') return this.json(res, 400, { error: 'projectId must be a project id or null' });
        if (b.projectId && !(await store.getProject(b.projectId))) return this.json(res, 404, { error: `no project ${b.projectId}` });
        const settings = await saveErrorReportSettings(store, api, token, b.projectId || null);
        await this.deps.authorization?.audit(actorPrincipal(callerIdentity.actor), 'error-reports.save', 'installation:error-reports',
          { ...settings, ...identityAuditDetail(callerIdentity) });
        return this.json(res, 200, { settings });
      }
      // Sign-in apps (wiki features/service-connections § Sign-in apps): OAuth
      // apps an operator registered with authorization servers that register no
      // clients on demand (Google's, behind its Workspace MCP servers). GET lists
      // them (never a secret) and where they send people back; PUT {clientId,
      // clientSecret?} to /:server registers one, DELETE removes it.
      if (p === '/api/settings/oauth-apps' || p.startsWith('/api/settings/oauth-apps/')) {
        if (!this.deps.broker) return this.json(res, 503, { error: 'the vault is unavailable' });
        const { OAuthApps } = await import('../mcp/connections/oauth-apps.js');
        const apps = new OAuthApps(store, this.deps.broker);
        const server = p === '/api/settings/oauth-apps' ? undefined : decodeURIComponent(p.slice('/api/settings/oauth-apps/'.length));
        if (!server) {
          if (method !== 'GET') return this.json(res, 405, { error: 'method not allowed' });
          const origin = process.env.KARMAX_PUBLIC_URL ?? (hostLocal() ? url.origin : undefined);
          return this.json(res, 200, { apps: await apps.list(), redirectUri: origin ? new URL('/mcp-callback', origin).href : undefined });
        }
        try {
          if (method === 'PUT') {
            const view = await apps.save(server, await this.body(req));
            await this.deps.authorization?.audit(actorPrincipal(callerIdentity.actor), 'oauth-app.save', `installation:oauth-app:${view.server}`,
              { clientId: view.clientId, ...identityAuditDetail(callerIdentity) });
            return this.json(res, 200, view);
          }
          if (method === 'DELETE') {
            await apps.remove(server);
            await this.deps.authorization?.audit(actorPrincipal(callerIdentity.actor), 'oauth-app.delete', `installation:oauth-app:${server}`,
              { ...identityAuditDetail(callerIdentity) });
            return this.json(res, 200, { apps: await apps.list() });
          }
        } catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
        return this.json(res, 405, { error: 'method not allowed' });
      }
      // Verified links for the phone apps (src/platform/app-links.ts): GET the
      // signing details the .well-known files name, PUT replaces them.
      if (p === '/api/settings/app-links') {
        if (method === 'GET') return this.json(res, 200, { settings: await appLinkSettings(store) });
        if (method !== 'PUT') return this.json(res, 405, { error: 'method not allowed' });
        const settings = parseAppLinkSettings(await this.body(req));
        if (typeof settings === 'string') return this.json(res, 400, { error: settings });
        await saveAppLinkSettings(store, settings);
        await this.deps.authorization?.audit(actorPrincipal(callerIdentity.actor), 'app-links.save', 'installation:app-links',
          { ...settings, ...identityAuditDetail(callerIdentity) });
        return this.json(res, 200, { settings });
      }
      // Native push for the phone apps (wiki features/phone-apps): GET whether
      // the Firebase service account is set (never the key), PUT {serviceAccount}
      // saves it once Google accepts it, DELETE removes it.
      if (p === '/api/settings/native-push') {
        const nativePush = this.deps.nativePush;
        if (!nativePush) return this.json(res, 503, { error: 'the vault is unavailable' });
        if (method === 'GET') return this.json(res, 200, await nativePush.view());
        if (method === 'PUT') {
          const b = await this.body(req);
          if (typeof b.serviceAccount !== 'string' || !b.serviceAccount.trim())
            return this.json(res, 400, { error: 'serviceAccount must be the Firebase service account key file (JSON)' });
          let view;
          try { view = await nativePush.configure(b.serviceAccount); }
          catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
          await this.deps.authorization?.audit(actorPrincipal(callerIdentity.actor), 'native-push.save', 'installation:native-push',
            { projectId: view.projectId, clientEmail: view.clientEmail, ...identityAuditDetail(callerIdentity) });
          return this.json(res, 200, view);
        }
        if (method === 'DELETE') {
          await nativePush.remove();
          await this.deps.authorization?.audit(actorPrincipal(callerIdentity.actor), 'native-push.delete', 'installation:native-push',
            { ...identityAuditDetail(callerIdentity) });
          return this.json(res, 200, await nativePush.view());
        }
        return this.json(res, 405, { error: 'method not allowed' });
      }
      // tavya's included model (wiki features/included-model): GET its
      // settings and this month's use; PUT {managementKey?, model?, effort?, enabled?}
      // (the OpenRouter management key write-only).
      if (p === '/api/settings/included-model') {
        if (!this.deps.broker) return this.json(res, 503, { error: 'the vault is unavailable' });
        if (method === 'GET') return this.json(res, 200, { settings: await includedModelView(store, this.deps.broker, computeMonth(Date.now())) });
        if (method !== 'PUT') return this.json(res, 405, { error: 'method not allowed' });
        const b = await this.body(req);
        try {
          const saved = await saveIncludedModel(store, this.deps.broker, {
            ...(b.managementKey ? { managementKey: String(b.managementKey) } : {}),
            ...(b.model !== undefined ? { model: String(b.model) } : {}),
            ...(b.effort !== undefined ? { effort: String(b.effort ?? '') } : {}),
            ...(b.enabled !== undefined ? { enabled: b.enabled !== false } : {}) });
          this.modelCatalog.invalidate();
          await this.deps.authorization?.audit(actorPrincipal(callerIdentity.actor), 'included-model.save', 'installation:included-model',
            { ...saved, keyChanged: Boolean(b.managementKey), ...identityAuditDetail(callerIdentity) });
        } catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
        return this.json(res, 200, { settings: await includedModelView(store, this.deps.broker, computeMonth(Date.now())) });
      }
      // Generation providers besides OpenRouter (wiki features/generate §
      // Other providers): fal.ai and Unifically, each with its key (write-only)
      // and a switch. GET lists them with this month's use; PUT …/:id {apiKey?,
      // enabled?}; DELETE …/:id removes the key and switches it off.
      const generationProviderRoute = p.match(/^\/api\/settings\/generation-providers(?:\/([a-z]+))?$/);
      if (generationProviderRoute) {
        if (!this.deps.broker) return this.json(res, 503, { error: 'the vault is unavailable' });
        const providers = await import('../agent/generation-providers.js');
        const id = generationProviderRoute[1];
        const view = async () => providers.taskProvidersView(store, this.deps.broker!, computeMonth(Date.now()));
        if (!id && method === 'GET') return this.json(res, 200, { providers: await view() });
        if (!id || !(providers.TASK_PROVIDERS as readonly string[]).includes(id)) return this.json(res, 404, { error: `no generation provider ${id ?? ''}` });
        if (method === 'DELETE') await providers.removeTaskProvider(store, this.deps.broker, id as typeof providers.TASK_PROVIDERS[number]);
        else if (method === 'PUT') {
          const b = await this.body(req);
          try { await providers.saveTaskProvider(store, this.deps.broker, id, { ...(b.apiKey ? { apiKey: String(b.apiKey) } : {}),
            ...(b.enabled !== undefined ? { enabled: b.enabled === true } : {}) }); }
          catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
        } else return this.json(res, 405, { error: 'method not allowed' });
        await this.deps.authorization?.audit(actorPrincipal(callerIdentity.actor), `generation-provider.${method === 'DELETE' ? 'delete' : 'save'}`,
          `installation:generation-provider:${id}`, { ...identityAuditDetail(callerIdentity) });
        return this.json(res, 200, { providers: await view() });
      }
      // Model gateways (wiki features/model-gateways): Anthropic- or
      // OpenAI-compatible endpoints the operator adds, which run Claude Code and
      // Codex on organizations' compute credit; each off until turned on. GET
      // lists them with this month's use; POST adds one, PUT …/:id changes it,
      // DELETE …/:id removes it (the key write-only).
      const modelGatewayRoute = p.match(/^\/api\/settings\/model-gateways(?:\/([A-Za-z0-9_-]+))?$/);
      if (modelGatewayRoute) {
        if (!this.deps.broker) return this.json(res, 503, { error: 'the vault is unavailable' });
        const id = modelGatewayRoute[1];
        const view = async () => modelGatewaysView(store, this.deps.broker!, computeMonth(Date.now()));
        if (!id && method === 'GET') return this.json(res, 200, { gateways: await view() });
        if (id && method === 'DELETE') {
          if (!(await deleteModelGateway(store, this.deps.broker, id))) return this.json(res, 404, { error: `no model gateway ${id}` });
          this.modelCatalog.invalidate();
          await this.deps.authorization?.audit(actorPrincipal(callerIdentity.actor), 'model-gateway.delete', `installation:model-gateway:${id}`,
            { ...identityAuditDetail(callerIdentity) });
          return this.json(res, 200, { gateways: await view() });
        }
        if ((!id && method !== 'POST') || (id && method !== 'PUT')) return this.json(res, 405, { error: 'method not allowed' });
        const b = await this.body(req);
        let saved;
        try {
          saved = await saveModelGateway(store, this.deps.broker, id, {
            ...(b.name !== undefined ? { name: String(b.name) } : {}),
            ...(b.harnesses !== undefined ? { harnesses: Array.isArray(b.harnesses) ? b.harnesses.map(String) as any : [] } : {}),
            ...(b.baseUrl !== undefined ? { baseUrl: String(b.baseUrl) } : {}),
            ...(b.models !== undefined ? { models: Array.isArray(b.models) ? b.models.map(String) : String(b.models).split(/[\s,]+/) } : {}),
            ...(b.priceMultiplier !== undefined ? { priceMultiplier: Number(b.priceMultiplier) } : {}),
            ...(b.enabled !== undefined ? { enabled: b.enabled === true } : {}),
            ...(b.apiKey ? { apiKey: String(b.apiKey) } : {}) });
        } catch (error) { return this.json(res, (error as any)?.status ?? 400, { error: error instanceof Error ? error.message : String(error) }); }
        this.modelCatalog.invalidate();
        await this.deps.authorization?.audit(actorPrincipal(callerIdentity.actor), 'model-gateway.save', `installation:model-gateway:${saved.id}`,
          { ...saved, keyChanged: Boolean(b.apiKey), ...identityAuditDetail(callerIdentity) });
        return this.json(res, id ? 200 : 201, { gateway: saved, gateways: await view() });
      }
      // Managed compute (wiki features/managed-compute): the installation's
      // own provider accounts, which organizations without their own use and
      // are charged for. GET lists them with this month's use; PUT saves one
      // (key write-only; `config.limits.pool` its budget where the provider
      // cannot say it, `config.share` an organization's fair share); POST …/test
      // checks the key and reads the account's limits.
      const managedCompute = p.match(/^\/api\/settings\/managed-compute(?:\/([a-z0-9-]+)(\/test)?)?$/);
      if (managedCompute) {
        const connections = this.deps.providerConnections;
        if (!connections) return this.json(res, 503, { error: 'provider connections are unavailable' });
        const provider = managedCompute[1];
        try {
          if (!provider && method === 'GET') {
            const month = computeMonth(Date.now());
            const costs = await store.managedComputeCosts(month.from, month.to);
            const accounts = await connections.list(MANAGED_COMPUTE);
            return this.json(res, 200, { from: month.from, to: month.to, multiplier: COMPUTE_PRICE_MULTIPLIER,
              providers: await Promise.all(accounts.map(async (account) => {
                const rows = costs.filter((row) => row.provider === account.provider);
                const costMicros = rows.reduce((total, row) => total + row.costMicros, 0);
                // What runs and exists on it now, as admission counts it (account-room.ts).
                const use = await accountUse(store, account.provider, null);
                return { ...account, running: use.machines, runningCpus: use.cpu, diskGb: use.diskGb,
                  waiting: (await waiters(store)).filter((waiter) => accountKey(MANAGED_COMPUTE, account.provider) in waiter.accounts).length,
                  organizations: rows.length,
                  costMicros, chargedMicros: rows.reduce((total, row) => total + row.chargedMicros, 0), seconds: rows.reduce((total, row) => total + row.seconds, 0) };
              })) });
          }
          if (provider && managedCompute[2] && method === 'POST') return this.json(res, 200, await connections.test(MANAGED_COMPUTE, provider));
          if (provider && !managedCompute[2] && method === 'PUT') {
            const b = await this.body(req);
            const saved = await connections.save({ organizationId: MANAGED_COMPUTE, provider,
              apiKey: b.apiKey ? String(b.apiKey) : undefined,
              config: b.config && typeof b.config === 'object' ? b.config as WorldProviderConnection['config'] : {}, enabled: b.enabled !== false });
            await this.deps.authorization?.audit(actorPrincipal(callerIdentity.actor), 'managed-compute.save', `installation:${provider}`,
              { enabled: saved.enabled, pool: saved.config.limits?.pool, share: saved.config.share, keyChanged: Boolean(b.apiKey), ...identityAuditDetail(callerIdentity) });
            return this.json(res, 200, saved);
          }
          if (provider && !managedCompute[2] && method === 'DELETE') {
            const running = await store.runningManagedWorlds(provider);
            const held = (await store.listWorldInstances('ready')).concat(await store.listWorldInstances('parked'))
              .filter(({ handle }) => (handle.provider ?? handle.kind) === provider && (handle as { meta?: Record<string, unknown> }).meta?.funding === 'managed');
            if (running || held.length) return this.json(res, 409, { error: `${held.length || running} task computer(s) still run on it; disable it instead, so they finish` });
            const deleted = Boolean(await connections.delete(MANAGED_COMPUTE, provider));
            await this.deps.authorization?.audit(actorPrincipal(callerIdentity.actor), 'managed-compute.delete', `installation:${provider}`,
              { ...identityAuditDetail(callerIdentity) });
            return this.json(res, 200, { deleted });
          }
          return this.json(res, 405, { error: 'method not allowed' });
        } catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
      }
      // The last comparison of the managed bucket with the database, per
      // organization; POST lists the bucket now. `dryRun` never deletes, even
      // when KARMAX_STORAGE_RECONCILE=delete.
      if (p === '/api/settings/storage-reconciliation') {
        const reconciler = this.deps.storageReconciler;
        if (!reconciler) return this.json(res, 503, { error: 'storage reconciliation is unavailable' });
        if (method !== 'GET' && method !== 'POST') return this.json(res, 405, { error: 'method not allowed' });
        if (!(await this.authz.check(token, method === 'GET' ? 'settings:read' : 'settings:write')).ok)
          return this.json(res, 403, { error: `Only a ${(await this.siteName)} installation operator can reconcile storage` });
        if (method === 'GET') return this.json(res, 200, { report: (await reconciler.report()) ?? null });
        const body = (await this.body(req).catch(() => ({}))) as { dryRun?: unknown } | undefined;
        return this.json(res, 200, { report: await reconciler.reconcile({ dryRun: body?.dryRun === true }) });
      }
      // Finished tasks' data holds that existed before they were released
      // automatically (wiki features/managed-storage): GET lists what releasing
      // them would let the retention delete, item by item; POST is the
      // approved run, releasing exactly the approved holds and deleting
      // exactly the approved versions ({dryRun: true} only checks).
      // Agent conversation records in the object store (wiki
      // features/agent-history-archive): GET what is archived and the policy;
      // POST runs the hourly archive now ({dryRun: true} only reports).
      if (p === '/api/settings/agent-histories') {
        const histories = this.deps.histories;
        if (!histories) return this.json(res, 503, { error: 'agent history archiving is unavailable' });
        if (method !== 'GET' && method !== 'POST') return this.json(res, 405, { error: 'method not allowed' });
        if (!(await this.authz.check(token, method === 'GET' ? 'settings:read' : 'settings:write')).ok)
          return this.json(res, 403, { error: `Only a ${(await this.siteName)} installation operator can manage agent conversation records` });
        const { historyArchiveDays } = await import('../agent/history-archive.js');
        const days = historyArchiveDays();
        const enabled = process.env.KARMAX_OBJECT_STORE === 's3' && days > 0;
        if (method === 'GET') return this.json(res, 200, { enabled, days, archived: await this.deps.store.agentHistoryArchiveTotals() });
        const body = (await this.body(req).catch(() => ({}))) as { dryRun?: unknown; maxBytes?: unknown } | undefined;
        const dryRun = body?.dryRun === true;
        if (!enabled && !dryRun) return this.json(res, 409, { error: 'archiving is off: it needs an object store off this host (KARMAX_OBJECT_STORE=s3) and KARMAX_AGENT_HISTORY_ARCHIVE_DAYS above 0' });
        const maxBytes = typeof body?.maxBytes === 'number' && body.maxBytes > 0 ? body.maxBytes : undefined;
        return this.json(res, 200, { days, report: await histories.run({ days: days > 0 ? days : 30, dryRun, ...(maxBytes ? { maxBytes } : {}) }) });
      }
      if (p === '/api/settings/storage-retention/earlier-holds') {
        const managed = this.deps.managedStorage;
        if (!managed) return this.json(res, 503, { error: 'managed storage is unavailable' });
        if (method !== 'GET' && method !== 'POST') return this.json(res, 405, { error: 'method not allowed' });
        if (!(await this.authz.check(token, method === 'GET' ? 'settings:read' : 'settings:write')).ok)
          return this.json(res, 403, { error: `Only a ${(await this.siteName)} installation operator can release stored data` });
        // ?keep=<version id>,…: versions to keep (a production test fixture): the holds keeping them stay.
        if (method === 'GET') return this.json(res, 200, await managed.previewEarlierHolds(Date.now(),
          (url.searchParams.get('keep') ?? '').split(',').map((id) => id.trim()).filter(Boolean)));
        const body = (await this.body(req).catch(() => ({}))) as { holds?: unknown; revisions?: unknown; batch?: unknown; dryRun?: unknown } | undefined;
        const strings = (value: unknown) => Array.isArray(value) && value.every((each) => typeof each === 'string') ? value as string[] : undefined;
        const holds = strings(body?.holds), revisions = strings(body?.revisions);
        if (!holds || !revisions) return this.json(res, 400, { error: 'send the approved list: {holds: [...], revisions: [...]}' });
        return this.json(res, 200, await managed.releaseApproved({ holds, revisions },
          { dryRun: body?.dryRun === true, ...(typeof body?.batch === 'number' ? { batch: body.batch } : {}) }));
      }
      if (p === '/api/settings/paid-launch/paddle/provision' && method === 'POST') {
        if (!(await this.authz.check(token, 'settings:write')).ok)
          return this.json(res, 403, { error: 'installation administrator access is required' });
        if (!this.deps.paidLaunchSettings) return this.json(res, 503, { error: 'paid-launch settings are unavailable' });
        try {
          return this.json(res, 200, await this.deps.paidLaunchSettings.provisionPaddle(this.publicUrl(req), await this.siteName));
        } catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
      }
      if (p === '/api/settings/paid-launch') {
        if (!this.deps.paidLaunchSettings)
          return this.json(res, 503, { error: 'paid-launch settings are unavailable' });
        const publicUrl = this.publicUrl(req);
        if (method === 'GET') return this.json(res, 200, {
          ...(await this.deps.paidLaunchSettings.status(publicUrl)),
          canManage: (await this.authz.check(token, 'settings:write')).ok,
        });
        if (method === 'PUT') {
          if (!(await this.authz.check(token, 'settings:write')).ok)
            return this.json(res, 403, { error: `Only a ${(await this.siteName)} installation administrator can configure paid launch` });
          try {
            return this.json(res, 200, { ...(await this.deps.paidLaunchSettings.configure(await this.body(req), publicUrl)),
              canManage: true });
          } catch (error) {
            return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) });
          }
        }
      }
      if (p === '/api/platform' && method === 'GET') return this.json(res, 200, PLATFORM_API_CATALOG);
      if (p === '/api/resource-drivers' && method === 'GET') return this.json(res, 200, resourceDriverCatalog());
      // Remote access drives `tailscale`/`pkexec` ON THE HOST. That is a
      // host-machine affordance, so it follows `hostLocal` (the console hides it
      // on the same predicate), not `hosted` — a self-host served on a public URL
      // is `hosted:false, hostLocal:false` and must not offer it.
      if (p === '/api/remote-access' && method === 'GET') {
        if (!this.hostLocal || !this.deps.remoteAccess) return this.json(res, 503, { error: 'remote access is unavailable' });
        return this.json(res, 200, await this.deps.remoteAccess.setupStatus());
      }
      if (p === '/api/remote-access' && method === 'POST') {
        if (!this.hostLocal || !this.deps.remoteAccess) return this.json(res, 503, { error: 'remote access is unavailable' });
        const b = await this.body(req);
        if (b.action === 'setup') return this.json(res, 202, this.deps.remoteAccess.beginSetup());
        if (b.action === 'enable') return this.json(res, 200, await this.deps.remoteAccess.enable());
        if (b.action === 'disable') return this.json(res, 200, await this.deps.remoteAccess.disable());
        return this.json(res, 400, { error: 'action must be setup, enable, or disable' });
      }

      // Organization is the hosted tenant boundary. Collection discovery is
      // filtered by membership; every nested request was minted an
      // organization-scoped token above, so identifiers cannot cross tenants.
      if (p === '/api/organization-directory' && method === 'GET') {
        const subject = requireHumanSubject(callerIdentity);
        return this.json(res, 200, (await store.organizationDirectory(subject.userId,
          allows(authRecord.caps, 'authorization:read'))));
      }
      if (p === '/api/organizations' && method === 'GET') {
        const listed = async (): Promise<Organization[]> => {
          const canAuditAll = Boolean(authRecord && allows(authRecord.caps, 'authorization:read'));
          if (canAuditAll) return store.listOrganizations();
          if (authRecord.organizationId)
            return [(await store.getOrganization(authRecord.organizationId))].filter((o): o is Organization => Boolean(o));
          const scopedOrganizationIds = new Set([
            ...(authRecord.projectId ? [(await store.getProject(authRecord.projectId))?.organizationId] : []),
            ...(await __asyncCollections.map((authRecord.projectIds ?? []), async (projectId) => (await store.getProject(projectId))?.organizationId)),
          ].filter((value): value is string => Boolean(value)));
          if (scopedOrganizationIds.size)
            return (await __asyncCollections.map([...scopedOrganizationIds], async (id) => (await store.getOrganization(id))))
              .filter((o): o is Organization => Boolean(o));
          // A limited app grant lists only the organization it is limited to.
          const grantOrganization = session.appGrant?.ceiling?.organizationId;
          return (await store.listOrganizations(callerIdentity.humanSubject?.userId))
            .filter((organization) => !grantOrganization || organization.id === grantOrganization);
        };
        const organizations = (await store.withPreviousSlugs((await listed())));
        // The features each has on (wiki features/early-access), for the console's featureOn().
        if (!Object.keys(FEATURE_FLAGS).length) return this.json(res, 200, organizations);
        return this.json(res, 200, (await __asyncCollections.map(organizations, async (organization) =>
          ({ ...organization, features: (await enabledFeatures(store, organization.id)) }))));
      }
      if (p === '/api/organizations' && method === 'POST') {
        const subject = requireHumanSubject(callerIdentity);
        const b = await this.body(req);
        let organization;
        try {
          organization = (await store.createOrganization({ name: String(b.name ?? 'My organization'),
            slug: b.slug ? String(b.slug) : undefined, kind: b.kind === 'personal' ? 'personal' : 'team', ownerUserId: subject.userId,
            ...(this.deps.hosted ? { maxOwned: 10 } : {}) }));
        } catch (error) { return this.badRequest(res, error); }
        (await this.deps.authorization?.bootstrapOrganizationOwner(actorPrincipal(callerIdentity.actor), subject.userId, organization.id));
        (await this.deps.resources?.storageLocationService()?.ensureManaged(organization.id));
        (await this.linkOwnGithubInstallation(subject.userId, organization));
        if (this.deps.hosted) {
          (await this.enableHostedOnboarding(subject.userId, organization.id));
          (await startComputeTrial(store, organization.id, subject.userId));
        }
        // Every organization has a co-ordinator project (where Ask's tasks live).
        const { project } = await store.ensureOrganizationCoordinatorProject(organization.id);
        await this.giveCeo(project.id, subject.userId);
        if (b.autonomous !== true) return this.json(res, 200, organization);
        // An autonomous organization's co-ordinator runs everything from it, set
        // up with the organization's whole authority.
        (await store.setProjectMembership(project.id, { kind: 'user', userId: subject.userId }, 'owner'));
        await this.ensureProjectWiki(project, subject.userId);
        const inOrganization = (await this.auth(req, undefined, organization.id))?.apiToken ?? token;
        return this.json(res, 200, { ...organization, project, ...(await this.autonomous(inOrganization, project.id, 'organization')) });
      }
      if (p === '/api/invitations/accept' && method === 'POST') {
        const subject = requireHumanSubject(callerIdentity);
        const subjectEmail = (await this.deps.identity?.listUsers())?.find((user) => user.id === subject.userId)?.email;
        if (!subjectEmail) return this.json(res, 400, { error: 'a verified account is required' });
        const b = await this.body(req);
        try {
          const invitationToken = String(b.token ?? '');
          const membership = (await store.acceptOrganizationInvitation(invitationToken, subject.userId, subjectEmail));
          (await this.deps.authorization?.replacePrincipalAuthorization('system:invitation', `user:${subject.userId}`,
            membership.organizationId, membership.authorization ?? legacyAuthorizationSelection(membership.profileId), ['*']));
          // Someone who joins through an invitation came for that team: it becomes
          // where they land, unless their own workspace already holds projects.
          const home = (await store.defaultOrganization(subject.userId));
          if (!home || (home.kind === 'personal' && !(await store.listOrganizationProjects(home.id)).some((project) => !project.coordinator)))
            (await store.setDefaultOrganization(subject.userId, membership.organizationId));
          void this.deps.subscriptions?.syncSeats(membership.organizationId).catch((error) =>
            console.error('[subscription] seat sync failed:', error instanceof Error ? error.message : String(error)));
          return this.json(res, 200, membership);
        } catch (e) {
          // Expired / already-used / wrong-email are user-facing, not 500s.
          return this.json(res, 400, { error: e instanceof Error ? e.message : String(e) });
        }
      }

      const organizationRoles = p.match(/^\/api\/organizations\/([^/]+)\/roles$/);
      if (organizationRoles && this.deps.authorization) {
        const organizationId = organizationRoles[1]!;
        const actor = actorPrincipal(callerIdentity.actor);
        const caps = authRecord.caps;
        if (method === 'GET') return this.json(res, 200, {
          profiles: (await this.deps.authorization.profiles(undefined, organizationId)),
          capabilityGroups: CAPABILITY_GROUPS,
          creatableCapabilities: CAPABILITY_GROUPS.flatMap((group) => group.capabilities)
            .filter((cap) => allows(ORGANIZATION_GRANT_CEILING, cap.id)
              && allows(caps, cap.id)).map((cap) => cap.id),
          canCreate: allows(caps, 'organization:edit'),
        });
        if (method === 'POST') {
          const body = await this.body(req);
          try { return this.json(res, 201, (await this.deps.authorization.createOrganizationRole(actor, organizationId, body, caps))); }
          catch (error) { return this.json(res, error instanceof AuthorizationGrantError ? 403 : 400, { error: (error as Error).message }); }
        }
      }
      const organizationMatch = p.match(/^\/api\/organizations\/([^/]+)$/);
      if (organizationMatch && method === 'GET') return this.json(res, 200, (await store.getOrganization(organizationMatch[1]!)) ?? null);
      const organizationEntitlementsMatch = p.match(/^\/api\/organizations\/([^/]+)\/entitlements$/);
      if (organizationEntitlementsMatch && method === 'GET') {
        const organizationId = organizationEntitlementsMatch[1]!;
        if (!(await store.getOrganization(organizationId))) return this.json(res, 404, { error: 'organization not found' });
        const entitlements = (await store.organizationEntitlements(organizationId));
        const activeUsers = (await store.listOrganizationMemberships(organizationId)).length;
        let activeAgentRuns = 0;
        let queuedAgentRuns = 0;
        if (entitlements.deployment === 'hosted') {
          try {
            const queue = await this.deps.client.workflow.getHandle(agentQueueId(organizationId))
              .query(QRY_AGENT_QUEUE) as { current: unknown[]; queue: unknown[] };
            activeAgentRuns = queue.current.length;
            queuedAgentRuns = queue.queue.length;
          } catch { /* The organization has not run an agent yet. */ }
        }
        // What the plan's limits are against: stored bytes, and this month's
        // managed compute (only where the installation offers it).
        const managedLocation = (await store.listStorageLocations(organizationId)).find((location) => location.kind === 'managed');
        const managedProviders = ((await this.deps.providerConnections?.managedConnections()) ?? []).map((value) => value.provider);
        const compute = entitlements.deployment === 'hosted' && managedProviders.length
          ? { ...(await computeCredit(store, organizationId)), providers: managedProviders,
            includedModel: (await includedModel(store, this.deps.broker))?.model ?? null } : null;
        return this.json(res, 200, {
          ...entitlements,
          gift: await this.deps.subscriptions?.currentGift(organizationId) ?? null,
          activeUsers,
          storageUsedBytes: managedLocation ? (await store.storageLocationUsage(managedLocation.id)).retainedBytes : null,
          compute,
          currentMonthlyPriceCents: entitlements.plan
            ? hostedMonthlyPriceCents(entitlements.plan, activeUsers, entitlements.storagePacks, entitlements.computePacks)
            : null,
          activeAgentRuns,
          queuedAgentRuns,
        });
      }
      const subscription = p.match(/^\/api\/organizations\/([^/]+)\/subscription\/(status|checkout|portal|change|cancel|resume|seats|sync-seats|storage-packs|compute-packs|auto-top-up|reconcile|gift|gift-storage|gift-compute|compute-markup)$/);
      if (subscription) {
        const organizationId = subscription[1]!;
        const action = subscription[2]!;
        if (!(await store.getOrganization(organizationId))) return this.json(res, 404, { error: 'organization not found' });
        const billing = this.deps.subscriptions;
        if (!billing) return this.json(res, 503, { error: 'subscription billing is unavailable' });
        if (action === 'status') {
          if (method !== 'GET') return this.json(res, 405, { error: 'method not allowed' });
          const billingUserId = callerIdentity.humanSubject?.userId;
          const canManage = Boolean(billingUserId
            && (await this.authz.check(token, 'payment:write', { organizationId })).ok
            && (await store.organizationMembership(organizationId, billingUserId))?.role === 'owner');
          const canGift = (await this.authz.check(token, 'subscription:gift', { organizationId })).ok;
          const autoTopUp = (await this.deps.computeTopUps?.status(organizationId)) ?? null;
          return this.json(res, 200, { ...(await billing.current(organizationId)), autoTopUp, canManage, canGift });
        }
        if (method !== 'POST') return this.json(res, 405, { error: 'method not allowed' });
        if (action === 'compute-markup') {
          try {
            const body = await this.body(req);
            const key = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : '';
            const actor = actorPrincipal(callerIdentity.actor);
            const result = await billing.setComputeMarkup(organizationId, body.markupPercent, actor, key);
            await this.deps.authorization?.audit(actor, 'subscription.compute-markup', `organization:${organizationId}`,
              { markupPercent: body.markupPercent, requestKey: key, ...identityAuditDetail(callerIdentity) });
            return this.json(res, 200, result);
          } catch (error) {
            return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) });
          }
        }
        if (action === 'gift-storage' || action === 'gift-compute') {
          try {
            const body = await this.body(req);
            const key = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : '';
            const actor = actorPrincipal(callerIdentity.actor);
            const result = action === 'gift-storage' ? await billing.giftStoragePacks(organizationId, body.packs, actor, key)
              : await billing.giftComputePacks(organizationId, body.packs, actor, key);
            await this.deps.authorization?.audit(actor, `subscription.${action}`, `organization:${organizationId}`,
              { packs: body.packs, requestKey: key, ...identityAuditDetail(callerIdentity) });
            return this.json(res, 200, result);
          } catch (error) {
            return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) });
          }
        }
        if (action === 'gift') {
          try {
            const body = await this.body(req);
            const key = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : '';
            const actor = actorPrincipal(callerIdentity.actor);
            const result = await billing.gift(organizationId, body.plan, actor, key, body.seats);
            await this.deps.authorization?.audit(actor, 'subscription.gift', `organization:${organizationId}`,
              { plan: body.plan, ...(body.seats === undefined ? {} : { seats: body.seats }), requestKey: key, ...identityAuditDetail(callerIdentity) });
            return this.json(res, 200, result);
          } catch (error) {
            return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) });
          }
        }
        // Billing requires payment authority and a verified owner subject,
        // including securely delegated agents.
        const billingSubject = requireHumanSubject(callerIdentity);
        if ((await store.organizationMembership(organizationId, billingSubject.userId))?.role !== 'owner')
          return this.json(res, 403, { error: 'organization owner access is required to administer its subscription' });
        const idempotencyKey = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : '';
        const settingsBase = `${this.publicUrl(req)}${(await organizationSettingsPath(store, organizationId))}`;
        const settingsUrl = `${settingsBase}#settings-billing`;
        try {
          if (action === 'checkout') {
            const body = await this.body(req);
            if (this.deps.paidLaunchSettings) (await this.deps.paidLaunchSettings.assertReady());
            else assertPaidLaunchReady();
            const versions = assertPolicyAcceptance('checkout', body.acceptedPolicies, body.policyVersions);
            const urls = { success: `${settingsBase}?billing=success#settings-billing`,
              cancel: `${settingsBase}?billing=canceled#settings-billing` };
            // {plan}, or {storagePacks, computePacks, seats} beside a gifted plan.
            const result = body.plan === undefined && (body.storagePacks !== undefined || body.computePacks !== undefined || body.seats !== undefined)
              ? await billing.checkoutPacks(organizationId, body, urls, idempotencyKey)
              : await billing.checkout(organizationId, String(body.plan ?? ''), urls, idempotencyKey);
            (await store.recordPolicyAcceptance({
              userId: billingSubject.userId,
              email: (await this.deps.identity?.listUsers())?.find((user) => user.id === billingSubject.userId)?.email ?? session.email,
              organizationId,
              context: 'checkout',
              versions,
              checkoutRequestReference: result.checkoutRequestReference,
              checkoutSessionReference: result.checkoutSessionReference,
              commercialTerms: { ...result.commercialTerms, ...CHECKOUT_DISCLOSURES,
                checkoutProvider: result.checkoutProvider },
            }));
            return this.json(res, 200, result);
          }
          if (action === 'portal') return this.json(res, 200, await billing.portal(organizationId, settingsUrl, idempotencyKey));
          if (action === 'change') {
            const body = await this.body(req);
            return this.json(res, 202, await billing.changePlan(organizationId,
              String(body.plan ?? ''), idempotencyKey));
          }
          if (action === 'cancel') return this.json(res, 202, await billing.cancel(organizationId, idempotencyKey));
          if (action === 'resume') return this.json(res, 202, await billing.resume(organizationId, idempotencyKey));
          if (action === 'seats')
            return this.json(res, 202, await billing.seats(organizationId, (await this.body(req)).seats, idempotencyKey));
          if (action === 'storage-packs')
            return this.json(res, 202, await billing.storagePacks(organizationId, (await this.body(req)).packs, idempotencyKey));
          if (action === 'compute-packs')
            return this.json(res, 202, await billing.computePacks(organizationId, (await this.body(req)).packs, idempotencyKey));
          if (action === 'auto-top-up') {
            if (!this.deps.computeTopUps) return this.json(res, 503, { error: 'auto top-up is unavailable' });
            const body = await this.body(req);
            const result = await this.deps.computeTopUps.configure(organizationId, { enabled: body.enabled, capCents: body.capCents },
              billingSubject.userId);
            await this.deps.authorization?.audit(actorPrincipal(callerIdentity.actor), 'subscription.auto-top-up', `organization:${organizationId}`,
              { enabled: result.enabled, capCents: result.capCents, ...identityAuditDetail(callerIdentity) });
            return this.json(res, 200, result);
          }
          if (action === 'reconcile') return this.json(res, 200, await billing.reconcilePending(organizationId));
          await billing.syncSeats(organizationId);
          return this.json(res, 202, { syncing: true });
        } catch (error) {
          return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      // What managed storage holds and the over-quota state (GET), and the
      // clean-up actions; all need organization:edit (routeCapability).
      const storageContents = p.match(/^\/api\/organizations\/([^/]+)\/storage-contents(?:\/(resources|projects)\/([^/]+)\/(older-versions|finished-workspaces))?$/);
      if (storageContents) {
        const organizationId = storageContents[1]!;
        const managed = this.deps.managedStorage;
        if (!(await store.getOrganization(organizationId))) return this.json(res, 404, { error: 'organization not found' });
        if (!managed) return this.json(res, 503, { error: 'managed storage is unavailable' });
        try {
          if (method === 'GET' && !storageContents[2]) return this.json(res, 200, (await managed.contents(organizationId)));
          if (method === 'DELETE' && storageContents[2] === 'resources' && storageContents[4] === 'older-versions') {
            const attachment = (await store.getResourceAttachment(storageContents[3]!));
            if (!attachment || attachment.organizationId !== organizationId) return this.json(res, 404, { error: 'data resource not found' });
            return this.json(res, 200, (await managed.deleteOlderVersions(attachment.id)));
          }
          if (method === 'DELETE' && storageContents[2] === 'projects' && storageContents[4] === 'finished-workspaces')
            return this.json(res, 200, (await managed.deleteFinishedWorkspaces(organizationId, storageContents[3]!)));
          return this.json(res, 405, { error: 'method not allowed' });
        } catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
      }
      const organizationStorage = p.match(/^\/api\/organizations\/([^/]+)\/storage(?:\/([^/]+))?(?:\/(test|default))?$/);
      if (organizationStorage) {
        const organizationId = organizationStorage[1]!;
        const storage = this.deps.resources?.storageLocationService();
        if (!(await store.getOrganization(organizationId))) return this.json(res, 404, { error: 'organization not found' });
        if (!storage) return this.json(res, 503, { error: 'organization storage is unavailable' });
        try {
          if (method === 'GET' && !organizationStorage[2]) return this.json(res, 200, (await storage.list(organizationId)));
          if (method === 'POST' && !organizationStorage[2]) {
            const b = await this.body(req);
            const location = await storage.connectS3(organizationId, {
              name: String(b.name ?? 'Customer S3'), endpoint: String(b.endpoint ?? ''), bucket: String(b.bucket ?? ''),
              region: b.region == null ? undefined : String(b.region), prefix: b.prefix == null ? undefined : String(b.prefix),
              accessKeyId: b.accessKeyId == null ? undefined : String(b.accessKeyId),
              secretAccessKey: b.secretAccessKey == null ? undefined : String(b.secretAccessKey),
              sessionToken: b.sessionToken == null ? undefined : String(b.sessionToken),
            });
            return this.json(res, 200, (await storage.view(organizationId, location.id)));
          }
          const id = organizationStorage[2]!;
          if (method === 'PUT' && organizationStorage[3] === 'default')
            return this.json(res, 200, (await storage.view(organizationId, (await storage.setDefault(organizationId, id)).id)));
          if (method === 'POST' && organizationStorage[3] === 'test')
            return this.json(res, 200, (await storage.view(organizationId, (await storage.test(organizationId, id)).id)));
          if (method === 'PUT' && !organizationStorage[3]) {
            const b = await this.body(req);
            const location = await storage.connectS3(organizationId, { id,
              name: String(b.name ?? 'Customer S3'), endpoint: String(b.endpoint ?? ''), bucket: String(b.bucket ?? ''),
              region: b.region == null ? undefined : String(b.region), prefix: b.prefix == null ? undefined : String(b.prefix),
              accessKeyId: b.accessKeyId == null ? undefined : String(b.accessKeyId),
              secretAccessKey: b.secretAccessKey == null ? undefined : String(b.secretAccessKey),
              sessionToken: b.sessionToken == null ? undefined : String(b.sessionToken),
            });
            return this.json(res, 200, (await storage.view(organizationId, location.id)));
          }
          if (method === 'DELETE' && !organizationStorage[3]) {
            (await storage.delete(organizationId, id)); return this.json(res, 200, { deleted: true });
          }
        } catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
      }
      if (organizationMatch && method === 'PATCH') {
        const b = await this.body(req);
        if (b.nameVisibility !== undefined && b.nameVisibility !== 'members' && b.nameVisibility !== 'public')
          return this.json(res, 400, { error: 'nameVisibility must be members or public' });
        if (b.name !== undefined && typeof b.name !== 'string')
          return this.json(res, 400, { error: 'organization name must be a string' });
        if (b.name === undefined && b.nameVisibility === undefined)
          return this.json(res, 400, { error: 'organization name or nameVisibility is required' });
        try {
          const id = organizationMatch[1]!;
          if (b.name !== undefined) (await store.renameOrganization(id, b.name));
          if (b.nameVisibility !== undefined) (await store.setOrganizationNameVisibility(id, b.nameVisibility));
          return this.json(res, 200, (await store.getOrganization(id)));
        } catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
      }
      const organizationExecution = p.match(/^\/api\/organizations\/([^/]+)\/execution-policy$/);
      if (organizationExecution) {
        const organizationId = organizationExecution[1]!;
        if (method === 'GET') return this.json(res, 200, (await store.getOrganizationExecutionPolicy(organizationId)));
        if (method === 'PUT') {
          const b = await this.body(req);
          const policy = b.policy && typeof b.policy === 'object' ? b.policy : {};
          try {
            if (policy.worldProvider && !LOCAL_WORLD_KINDS.includes(String(policy.worldProvider))
              && !(await this.deps.providerConnections?.available(organizationId, String(policy.worldProvider))))
              throw new Error(`${policy.worldProvider} is not connected and verified`);
            if (policy.resources && typeof policy.resources === 'object')
              (await this.deps.providerConnections?.assertFits?.(organizationId,
                String(policy.worldProvider ?? (await store.getOrganizationExecutionPolicy(organizationId)).worldProvider ?? ''), machineShape({ resources: policy.resources })));
            if (policy.runnerPoolId) {
              const pool = (await store.getRunnerPool(String(policy.runnerPoolId)));
              if (!pool || pool.organizationId !== organizationId) throw new Error('runner pool does not belong to this organization');
              if (policy.worldProvider && pool.provider !== policy.worldProvider) throw new Error('runner pool provider must match the default provider');
            }
            return this.json(res, 200, (await store.setOrganizationExecutionPolicy(organizationId, policy)));
          } catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
        }
      }
      const organizationExport = p.match(/^\/api\/organizations\/([^/]+)\/export$/);
      if (organizationExport && method === 'GET') {
        const organizationId = organizationExport[1]!;
        const organization = (await store.getOrganization(organizationId));
        const value = (await store.exportOrganization(organizationId));
        const label = String(organization?.slug || organizationId).toLowerCase()
          .replace(/[^a-z0-9._-]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'organization';
        return this.downloadJson(res,
          `${BRAND}-${label}-export-${new Date().toISOString().slice(0, 10)}.json`, value);
      }
      if (organizationMatch && method === 'DELETE') {
        const organizationId = organizationMatch[1]!;
        const organization = (await store.getOrganization(organizationId));
        if (!organization) return this.json(res, 404, { error: 'organization not found' });
        if (organization.kind === 'personal' || organization.id === 'org_personal')
          return this.json(res, 400, { error: 'the installation personal organization cannot be deleted' });
        const b = await this.body(req);
        if (String(b.confirmSlug ?? '') !== organization.slug)
          return this.json(res, 400, { error: `type the organization slug (${organization.slug}) to confirm deletion` });
        try { (await this.deps.subscriptions?.assertOrganizationDeletionAllowed(organizationId)); }
        catch (error) {
          return this.json(res, 409, { error: error instanceof Error ? error.message : String(error) });
        }

        // External resources go first. These operations are idempotent, so an
        // outage never commits a deceptively successful partial deletion.
        return this.withDeletionFence([], organizationId, async (projectIds) => {
        const resources = (await store.organizationResources(organizationId));
        for (const projectId of projectIds) await this.removeProjectExternalResources(projectId, 'organization deleted');
        for (const connection of (await store.listPaymentConnections(organizationId))) {
          const provider = this.deps.paymentRegistry?.get(connection.provider) as any;
          if (provider && typeof provider.disconnect === 'function') await provider.disconnect(organizationId);
        }
        await this.deps.githubApp?.disconnectOrganization(organizationId);
        // Repositories tavya hosts for it: their packs and caches (its key is shredded below too).
        for (const repository of (await store.listRepositories(organizationId)).filter(isHostedRepository))
          await this.deps.hostedGit?.remove(repository);
        // Its key for tavya's included model, at OpenRouter (wiki features/included-model).
        if (this.deps.broker) await removeIncludedModelKey(store, this.deps.broker, organizationId);
        for (const connection of (await this.deps.providerConnections?.list(organizationId)) ?? [])
          if (!connection.managed) (await this.deps.providerConnections?.delete(organizationId, connection.provider));
        const storageLocations = this.deps.resources?.storageLocationService();
        for (const location of (await storageLocations?.list(organizationId)) ?? [])
          if (location.kind === 's3') (await storageLocations!.delete(organizationId, location.id));
        await this.deps.resources?.deleteOrganizationKey(organizationId);
        const { GitProfiles } = await import('../autonomy/git-profiles.js');
        const gitProfiles = new GitProfiles(store, this.deps.broker, undefined, organizationId);
        for (const profile of (await gitProfiles.list())) (await gitProfiles.delete(profile.name));
        const { agentAccountHandles } = await import('../platform/credential-sources.js');
        for (const handle of agentAccountHandles(await this.deps.broker?.listHandles() ?? [], organizationId))
          (await this.deps.broker?.deleteHandle(handle));
        await this.deps.configHomes?.removeOrganization(organizationId);
        await this.deps.workflows?.removeOrganization(organizationId);
        const { deleteOrganizationAutonomy } = await import('../autonomy/cleanup.js');
        await deleteOrganizationAutonomy(store, this.deps.broker, organizationId);
        // Before the metadata, so a failed removal leaves the ids a retry needs.
        await this.deps.api.removeTenantContent({ organizationId, projectIds });
        (await store.deleteOrganization(organizationId));
        for (const attachmentId of resources.attachmentIds)
          if (!(await store.attachmentIsScoped(attachmentId))) this.attachments.delete(attachmentId);
        return this.json(res, 200, { deleted: true, organizationId });
        });
      }
      const identityPolicy = p.match(/^\/api\/organizations\/([^/]+)\/identity-policy$/);
      if (identityPolicy) {
        if (method === 'GET') return this.json(res, 200, (await store.getOrganizationIdentityPolicy(identityPolicy[1]!)));
        if (method === 'PUT') {
          const b = await this.body(req);
          return this.json(res, 200, (await store.setOrganizationIdentityPolicy({ organizationId: identityPolicy[1]!,
            oidcProviderId: b.oidcProviderId ? String(b.oidcProviderId) : undefined,
            verifiedDomains: Array.isArray(b.verifiedDomains) ? b.verifiedDomains.map(String) : [], enforceSso: Boolean(b.enforceSso) })));
        }
      }
      const scimToken = p.match(/^\/api\/organizations\/([^/]+)\/scim-token$/);
      if (scimToken && method === 'POST') return this.json(res, 200, (await store.rotateScimToken(scimToken[1]!)));
      const organizationMembers = p.match(/^\/api\/organizations\/([^/]+)\/members$/);
      if (organizationMembers) {
        const organizationId = organizationMembers[1]!;
        if (method === 'GET') {
          const users = new Map(((await this.deps.identity?.listUsers()) ?? []).map((user) => [user.id, user]));
          return this.json(res, 200, (await __asyncCollections.map((await store.listOrganizationMemberships(organizationId)), async (membership) => {
            const user = users.get(membership.userId);
            const authorization = (await this.deps.authorization?.selectionForPrincipal(`user:${membership.userId}`, organizationId))
              ?? (membership.role === 'owner' ? { level: 'superadmin', scope: 'organization' } : undefined);
            return { ...membership, authorization, profileId: authorization?.level ?? 'viewer',
              protectedOwner: membership.role === 'owner', ...(user ? { user: { id: user.id, name: user.name, email: user.email } } : {}) };
          })));
        }
        if (method === 'POST') {
          const b = await this.body(req);
          const authorization = authorizationSelectionFromBody(b.authorization) ?? legacyAuthorizationSelection(b.profileId);
          (await this.deps.authorization?.assertCanGrantSelection(actorPrincipal(callerIdentity.actor),
            organizationId, authorization, authRecord?.kind === 'human' ? undefined : authRecord?.caps));
          const existing = (await store.organizationMembership(organizationId, String(b.userId)));
          const membership = (await store.setOrganizationMembership(organizationId, String(b.userId), existing?.role === 'owner' ? 'owner' : 'member'));
          (await this.deps.authorization?.replacePrincipalAuthorization(actorPrincipal(callerIdentity.actor),
            `user:${membership.userId}`, organizationId, authorization,
            authRecord?.kind === 'human' ? undefined : authRecord?.caps));
          void this.deps.subscriptions?.syncSeats(organizationId).catch((error) =>
            console.error('[subscription] seat sync failed:', error instanceof Error ? error.message : String(error)));
          return this.json(res, 200, { ...membership, authorization });
        }
      }
      const organizationMember = p.match(/^\/api\/organizations\/([^/]+)\/members\/([^/]+)$/);
      if (organizationMember && method === 'DELETE') {
        (await this.deps.authorization?.assertCanChangePrincipal(actorPrincipal(callerIdentity.actor),
          `user:${organizationMember[2]!}`, organizationMember[1]!, authRecord?.kind === 'human' ? undefined : authRecord?.caps));
        (await store.deprovisionOrganizationUser(organizationMember[1]!, organizationMember[2]!));
        (await this.deps.authorization?.revoke(actorPrincipal(callerIdentity.actor), `user:${organizationMember[2]!}`, `organization:${organizationMember[1]!}`));
        void this.deps.subscriptions?.syncSeats(organizationMember[1]!).catch((error) =>
          console.error('[subscription] seat sync failed:', error instanceof Error ? error.message : String(error)));
        return this.json(res, 200, { ok: true });
      }
      const invitations = p.match(/^\/api\/organizations\/([^/]+)\/invitations$/);
      if (invitations) {
        const organizationId = invitations[1]!;
        if (method === 'GET') return this.json(res, 200, (await store.listOrganizationInvitations(organizationId)));
        if (method === 'POST') {
          const b = await this.body(req);
          const authorization = authorizationSelectionFromBody(b.authorization) ?? legacyAuthorizationSelection(b.profileId);
          (await this.deps.authorization?.assertCanGrantSelection(actorPrincipal(callerIdentity.actor),
            organizationId, authorization, authRecord?.kind === 'human' ? undefined : authRecord?.caps));
          const result = (await store.createOrganizationInvitation({ organizationId, email: String(b.email ?? ''),
            role: 'member', authorization, invitedBy: actorPrincipal(callerIdentity.actor) }));
          // Auto-deliver the invite when outbound email is configured; the copyable
          // link is still returned as a fallback (and for email-less installs).
          let emailed = false;
          if (this.deps.email && (await this.deps.email.configured()) && result.invitation.email) {
            const link = `${this.publicUrl(req)}/invite?token=${encodeURIComponent(result.token)}`;
            const organization = (await store.getOrganization(organizationId));
            const orgName = organization?.name ?? `a ${(await this.siteName)} organization`;
            const { emailHtml } = await import('../auth/identity.js');
            try {
              await this.deps.email.send({
                to: result.invitation.email,
                subject: `You've been invited to ${orgName} on ${(await this.siteName)}`,
                text: `You've been invited to join ${orgName} on ${(await this.siteName)}.\n\nAccept the invitation:\n\n${link}\n\nThis is a one-time link. If you weren't expecting this, you can ignore it.`,
                html: emailHtml(`You've been invited to ${orgName}`,
                  `You've been invited to join ${orgName} on ${(await this.siteName)}. Accept the invitation to get started.`,
                  'Accept invitation', link, `This is a one-time link. If you weren't expecting this, you can ignore it.`,
                  (await this.siteName)),
              });
              emailed = true;
            } catch (e) { console.error('[invite] email send failed:', e instanceof Error ? e.message : e); }
          }
          return this.json(res, 200, { ...result, emailed });
        }
      }
      const organizationTeams = p.match(/^\/api\/organizations\/([^/]+)\/teams$/);
      if (organizationTeams) {
        const organizationId = organizationTeams[1]!;
        if (method === 'GET') return this.json(res, 200, (await store.listTeams(organizationId, url.searchParams.get('projectId') ?? undefined)));
        if (method === 'POST') {
          const b = await this.body(req);
          return this.json(res, 200, (await store.createTeam({ organizationId, name: String(b.name ?? ''),
            projectId: b.projectId ? String(b.projectId) : undefined, slug: b.slug ? String(b.slug) : undefined })));
        }
      }
      const organizationTeam = p.match(/^\/api\/organizations\/([^/]+)\/teams\/([^/]+)$/);
      if (organizationTeam) {
        const team = (await store.getTeam(organizationTeam[2]!));
        if (!team || team.organizationId !== organizationTeam[1]) return this.json(res, 404, { error: 'team not found' });
        try {
          if (method === 'PATCH') {
            const b = await this.body(req);
            return this.json(res, 200, (await store.updateTeam(team.id, { name: String(b.name ?? '') })));
          }
          if (method === 'DELETE') {
            (await store.deleteTeam(team.id));
            return this.json(res, 200, { ok: true });
          }
        } catch (error) { return this.json(res, 409, { error: error instanceof Error ? error.message : String(error) }); }
      }
      const teamMembers = p.match(/^\/api\/organizations\/([^/]+)\/teams\/([^/]+)\/members$/);
      if (teamMembers) {
        if ((await store.getTeam(teamMembers[2]!))?.organizationId !== teamMembers[1]) return this.json(res, 404, { error: 'team not found' });
        if (method === 'GET') {
          const users = new Map(((await this.deps.identity?.listUsers()) ?? []).map((user) => [user.id, user]));
          return this.json(res, 200, (await store.listTeamMemberships(teamMembers[2]!)).map((membership) => {
            const user = users.get(membership.userId);
            return { ...membership, ...(user ? { user: { id: user.id, name: user.name, email: user.email } } : {}) };
          }));
        }
        if (method === 'POST') {
          const b = await this.body(req);
          return this.json(res, 200, (await store.setTeamMembership(teamMembers[2]!, String(b.userId))));
        }
      }
      const teamMember = p.match(/^\/api\/organizations\/([^/]+)\/teams\/([^/]+)\/members\/([^/]+)$/);
      if (teamMember && method === 'DELETE') {
        if ((await store.getTeam(teamMember[2]!))?.organizationId !== teamMember[1]) return this.json(res, 404, { error: 'team not found' });
        (await store.removeTeamMembership(teamMember[2]!, teamMember[3]!));
        return this.json(res, 200, { ok: true });
      }
      const gitConnections = p.match(/^\/api\/organizations\/([^/]+)\/git-connections(?:\/([^/]+))?$/);
      if (gitConnections) {
        const organizationId = gitConnections[1]!;
        const connectionId = gitConnections[2] ? decodeURIComponent(gitConnections[2]) : undefined;
        if (method === 'GET' && !connectionId) {
          const connections = (await store.listGitConnections(organizationId));
          if (!this.deps.githubApp) return this.json(res, 200, connections);
          return this.json(res, 200, await Promise.all(connections.map(async (connection) => ({
            ...connection,
            permissionStatus: await this.deps.githubApp!.permissionStatus(connection)
              .catch((error) => ({ ready: false, unavailable: true,
                error: error instanceof Error ? error.message : String(error) })),
          }))));
        }
        if (method === 'DELETE' && connectionId) {
          const connections = (await store.listGitConnections(organizationId));
          if (!connections.some((connection) => connection.id === connectionId))
            return this.json(res, 404, { error: 'GitHub connection not found' });
          if (this.deps.githubApp) (await this.deps.githubApp.disconnectInstallation(connectionId));
          else (await store.deleteGitConnection(connectionId));
          return this.json(res, 200, { ok: true });
        }
      }
      const githubIdentity = p.match(/^\/api\/organizations\/([^/]+)\/github\/identity$/);
      if (githubIdentity) {
        const { GitProfiles } = await import('../autonomy/git-profiles.js');
        const gp = new GitProfiles(store, this.deps.broker, undefined, githubIdentity[1]!);
        if (method === 'GET') return this.json(res, 200, { profile: (await gp.automationIdentity()) ?? null });
        if (method === 'PUT') {
          const b = await this.body(req);
          try {
            return this.json(res, 200, { profile: (await gp.saveAutomationIdentity({
              userName: b.userName ? String(b.userName) : undefined,
              userEmail: b.userEmail ? String(b.userEmail) : undefined,
              signingKey: b.signingKey ? String(b.signingKey) : undefined,
              removeSigningKey: b.removeSigningKey === true,
            })) ?? null });
          } catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
        }
      }
      const githubAppSetup = p.match(/^\/api\/organizations\/([^/]+)\/github\/app$/);
      if (githubAppSetup) {
        if (!this.deps.githubApp) return this.json(res, 503, { error: 'GitHub integration is unavailable' });
        if (method === 'GET') {
          const status = (await this.deps.githubApp.status(callerIdentity.humanSubject?.userId));
          const permissionStatus = status.configured
            ? await this.deps.githubApp.permissionStatus()
              .catch((error) => ({ ready: false, unavailable: true,
                error: error instanceof Error ? error.message : String(error) }))
            : undefined;
          return this.json(res, 200, { ...status, ...(permissionStatus ? { permissionStatus } : {}) });
        }
        if (method === 'PUT') {
          if (!(await this.authz.check(token, 'settings:write')).ok)
            return this.json(res, 403, { error: `Only a ${(await this.siteName)} installation administrator can configure the shared GitHub App` });
          const b = await this.body(req);
          try {
            return this.json(res, 200, (await this.deps.githubApp.configure({ appId: b.appId, appSlug: String(b.appSlug ?? ''),
              privateKey: String(b.privateKey ?? '').replace(/\\n/g, '\n'), webhookSecret: b.webhookSecret ? String(b.webhookSecret) : undefined,
              clientId: b.clientId ? String(b.clientId) : undefined, clientSecret: b.clientSecret ? String(b.clientSecret) : undefined })));
          } catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
        }
      }
      const githubManifest = p.match(/^\/api\/organizations\/([^/]+)\/github\/app-manifest$/);
      if (githubManifest && method === 'POST') {
        const subject = requireHumanSubject(callerIdentity);
        if (!this.deps.githubApp) return this.json(res, 503, { error: 'GitHub integration is unavailable' });
        if (!(await this.authz.check(token, 'settings:write')).ok)
          return this.json(res, 403, { error: `Only a ${(await this.siteName)} installation administrator can create the shared GitHub App` });
        if (await this.deps.githubApp.configured()) return this.json(res, 409, { error: 'a GitHub App is already configured' });
        const b = await this.body(req);
        const state = (await store.createGithubInstallState(githubManifest[1]!, subject.userId,
          { purpose: 'manifest', ...(b.returnTo === 'profile' ? { returnTo: 'profile' as const, selectAccount: true } : {}) }));
        try {
          const publicUrl = (await this.githubPublicUrl(req, b.publicUrl));
          return this.json(res, 200, this.deps.githubApp.manifest(publicUrl, state));
        }
        catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
      }
      const githubAuthorize = p.match(/^\/api\/organizations\/([^/]+)\/github\/authorize$/);
      if (githubAuthorize && method === 'POST') {
        const subject = requireHumanSubject(callerIdentity);
        if (!this.deps.githubApp) return this.json(res, 503, { error: 'GitHub integration is unavailable' });
        const b = await this.body(req);
        const reconnectAccountId = b.accountId ? String(b.accountId) : undefined;
        let reconnectLogin: string | undefined;
        if (reconnectAccountId) {
          const account = (await this.deps.githubApp.listUserAccounts(subject.userId))
            .find((candidate) => candidate.id === reconnectAccountId);
          if (!account) return this.json(res, 404, { error: 'GitHub account is not connected' });
          reconnectLogin = account.login;
        }
        const state = (await store.createGithubInstallState(githubAuthorize[1]!, subject.userId,
          b.returnTo === 'profile' || b.returnTo === 'installation' ? { returnTo: b.returnTo, githubAccountId: reconnectAccountId,
            githubLogin: reconnectLogin, selectAccount: b.mode === 'add' } : {}));
        try { return this.json(res, 200, { url: await this.deps.githubApp.userAuthorizationUrl(state, (await this.githubPublicUrl(req)), {
          login: reconnectLogin, selectAccount: b.mode === 'add',
        }) }); }
        catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
      }
      const githubInstallUrl = p.match(/^\/api\/organizations\/([^/]+)\/github\/install-url$/);
      if (githubInstallUrl && method === 'POST') {
        const subject = requireHumanSubject(callerIdentity);
        const githubApp = this.deps.githubApp;
        if (!githubApp || !await githubApp.configured()) return this.json(res, 503, { error: 'Set up the GitHub App first' });
        const state = (await store.createGithubInstallState(githubInstallUrl[1]!, subject.userId));
        const status = await githubApp.status(subject.userId);
        const authorize = async () => {
          const oauthState = await store.createGithubInstallState(githubInstallUrl[1]!, subject.userId, { returnTo: 'installation' });
          return this.json(res, 200, { url: await githubApp.userAuthorizationUrl(oauthState, await this.githubPublicUrl(req)) });
        };
        if (!status.userAuthorized && status.oauthConfigured) return authorize();
        try {
          const installations = status.userAuthorized ? await githubApp.administeredInstallations(subject.userId) : [];
          const login = status.userAuthorized
            ? (await githubApp.listUserAccounts(subject.userId).catch(() => [])).find((account) => account.active)?.login : undefined;
          return this.json(res, 200, { url: await githubApp.installationUrl(state), installations, canAuthorize: status.oauthConfigured,
            ...(login ? { login } : {}) });
        } catch (error) {
          // A revoked/expired user token may be removed during discovery. Resume
          // authorization instead of sending an existing installation to GitHub's dead end.
          if (status.oauthConfigured && !(await githubApp.status(subject.userId)).userAuthorized) return authorize();
          throw error;
        }
      }
      const githubConnectExisting = p.match(/^\/api\/organizations\/([^/]+)\/github\/connect-existing$/);
      if (githubConnectExisting && method === 'POST') {
        const subject = requireHumanSubject(callerIdentity);
        if (!this.deps.githubApp || !await this.deps.githubApp.configured()) return this.json(res, 503, { error: 'Set up the GitHub App first' });
        if (!(await store.organizationMembership(githubConnectExisting[1]!, subject.userId)))
          return this.json(res, 403, { error: 'user is not an organization member' });
        const body = await this.body(req);
        try {
          return this.json(res, 200, await this.deps.githubApp.connectExistingInstallation(
            githubConnectExisting[1]!, subject.userId, String(body.installationId ?? '')));
        } catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
      }
      const githubRefresh = p.match(/^\/api\/organizations\/([^/]+)\/github\/refresh$/);
      if (githubRefresh && method === 'POST') {
        if (!this.deps.githubApp || !await this.deps.githubApp.configured()) return this.json(res, 503, { error: 'Set up and install the GitHub App first' });
        try {
          const repositories: import('../domain/types.js').Repository[] = [];
          for (const connection of (await store.listGitConnections(githubRefresh[1]!)))
            repositories.push(...await this.deps.githubApp.reconcile(connection));
          for (const project of (await store.listProjects()).filter((candidate) => candidate.organizationId === githubRefresh[1]))
            await this.ensureProjectWiki(project, callerIdentity.humanSubject?.userId);
          return this.json(res, 200, { repositories, count: repositories.length });
        } catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
      }
      const organizationRepositories = p.match(/^\/api\/organizations\/([^/]+)\/repositories$/);
      if (organizationRepositories) {
        const organizationId = organizationRepositories[1]!;
        if (method === 'GET') return this.json(res, 200,
          (await __asyncCollections.filter((await store.listRepositories(organizationId)), async (repository) => !(await store.repositoryIsWiki(repository.id)))));
        if (method === 'POST') {
          if (this.deps.hosted) return this.json(res, 400, { error: 'Hosted repositories must be imported through the GitHub App' });
          const b = await this.body(req);
          return this.json(res, 200, (await store.upsertRepository({ organizationId, provider: 'github',
            providerId: b.providerId ? String(b.providerId) : undefined, owner: String(b.owner ?? ''), name: String(b.name ?? ''),
            sshUrl: String(b.sshUrl ?? ''), defaultBranch: String(b.defaultBranch ?? 'main'), private: b.private !== false,
            gitConnectionId: b.gitConnectionId ? String(b.gitConnectionId) : undefined })));
        }
      }
      const createOrganizationRepository = p.match(/^\/api\/organizations\/([^/]+)\/repositories\/create$/);
      const repositoryRequest = createOrganizationRepository && method === 'POST' ? await this.body(req) : undefined;
      if (createOrganizationRepository && repositoryRequest?.provider === 'tavya') {
        // A repository tavya hosts: no GitHub account involved.
        const b = repositoryRequest;
        const organizationId = createOrganizationRepository[1]!;
        if (!this.deps.hostedGit) return this.json(res, 503, { error: 'this installation does not host repositories' });
        const name = String(b.name ?? '').trim();
        if (!isValidHostedName(name)) return this.json(res, 400, { error: 'Use letters, digits, ".", "-" and "_" for the name' });
        if ((await store.listRepositories(organizationId)).some((repository) => repository.provider === 'tavya' && repository.name.toLowerCase() === name.toLowerCase()))
          return this.json(res, 409, { error: `There is already a repository named ${name}` });
        const id = newId('repo');
        const defaultBranch = typeof b.defaultBranch === 'string' && validGitBranch(b.defaultBranch) ? b.defaultBranch : 'main';
        const repository = await store.upsertRepository({ id, organizationId, provider: 'tavya', owner: organizationId, name,
          sshUrl: hostedRepositoryUrl(id, name), defaultBranch, private: true });
        try { await this.deps.hostedGit.create(repository); }
        catch (error) {
          await store.deleteRepository(repository.id).catch(() => undefined);
          return this.json(res, 502, { error: error instanceof Error ? error.message : String(error) });
        }
        return this.json(res, 200, repository);
      }
      if (createOrganizationRepository && method === 'POST') {
        const subject = requireHumanSubject(callerIdentity);
        if (!this.deps.githubApp || !await this.deps.githubApp.configured()) return this.json(res, 503, { error: 'Set up and install the GitHub App first' });
        const b = repositoryRequest!;
        const connection = (await store.getGitConnection(String(b.gitConnectionId ?? '')));
        if (!connection || connection.organizationId !== createOrganizationRepository[1])
          return this.json(res, 404, { error: 'GitHub connection not found in this organization' });
        try {
          // Honor an explicit account scope for either actor; otherwise use
          // the represented user's active account, including after onboarding.
          const githubAccountId = subject.externalIdentities?.githubAccountId;
          return this.json(res, 200, await this.deps.githubApp.createRepository(connection.id, subject.userId,
            { name: String(b.name ?? ''), description: b.description ? String(b.description) : undefined,
              private: b.private !== false, autoInit: b.autoInit !== false,
              ...(b.defaultBranch ? { defaultBranch: String(b.defaultBranch) } : {}) }, { accountId: githubAccountId }));
        } catch (error) {
          const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 400;
          return this.json(res, status, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      // A repository tavya hosts: deleted (once no project uses it), or moved to
      // GitHub, every branch and tag, taking its place in every project using it.
      const organizationRepository = p.match(/^\/api\/organizations\/([^/]+)\/repositories\/([^/]+)(\/move-to-github)?$/);
      if (organizationRepository && ((method === 'DELETE' && !organizationRepository[3]) || (method === 'POST' && organizationRepository[3]))) {
        const repository = await store.getRepository(organizationRepository[2]!);
        if (!repository || repository.organizationId !== organizationRepository[1]) return this.json(res, 404, { error: 'repository not found' });
        if (!isHostedRepository(repository) || !this.deps.hostedGit)
          return this.json(res, 400, { error: 'Only repositories tavya hosts are deleted or moved here' });
        const projectIds = await store.projectIdsForRepository(repository.id);
        if (method === 'DELETE') {
          if (projectIds.length) {
            const names = (await Promise.all(projectIds.map((id) => store.getProject(id)))).map((project) => project?.name).filter(Boolean);
            return this.json(res, 409, { error: `Detach it from ${names.join(', ')} first` });
          }
          await this.deps.hostedGit.remove(repository);
          await store.deleteRepository(repository.id);
          return this.json(res, 200, { deleted: true });
        }
        const subject = requireHumanSubject(callerIdentity);
        if (!this.deps.githubApp || !await this.deps.githubApp.configured()) return this.json(res, 503, { error: 'Set up and install the GitHub App first' });
        const b = await this.body(req);
        const connection = await store.getGitConnection(String(b.gitConnectionId ?? ''));
        if (!connection || connection.organizationId !== repository.organizationId)
          return this.json(res, 404, { error: 'GitHub connection not found in this organization' });
        // A task's world knows the repository by its tavya: URL, and lands there.
        let running = 0;
        for (const projectId of projectIds)
          running += (await store.listTasks(projectId)).filter((task) => task.lastView && !['done', 'cancelled', 'failed'].includes(task.lastView.status ?? '')).length;
        if (running) return this.json(res, 409, { error: `Finish or stop the ${running} task${running === 1 ? '' : 's'} using it first` });
        let moved: Repository;
        try {
          moved = await this.deps.githubApp.createRepository(connection.id, subject.userId,
            { name: String(b.name ?? repository.name), private: b.private !== false, autoInit: false, defaultBranch: repository.defaultBranch },
            { accountId: subject.externalIdentities?.githubAccountId });
        } catch (error) {
          const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 400;
          return this.json(res, status, { error: error instanceof Error ? error.message : String(error) });
        }
        const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-move-'));
        try {
          const credential = await this.deps.githubApp.brokerCredentials(moved);
          await this.deps.hostedGit.exportTo(repository, moved.sshUrl, materializeGitCredential(scratch, credential).env);
        } catch (error) {
          return this.json(res, 502, { error: `Created ${moved.owner}/${moved.name} on GitHub, but could not copy the repository there: ${error instanceof Error ? error.message : String(error)}` });
        } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
        await store.replaceProjectRepository(repository.id, moved.id);
        await this.deps.hostedGit.remove(repository);
        await store.deleteRepository(repository.id);
        // A project now wholly on GitHub takes its wiki there too: one host per
        // project (no task of it is unfinished, checked above).
        for (const projectId of projectIds) {
          const project = await store.getProject(projectId);
          if (!project) continue;
          try {
            await moveProjectWikiToGithub({ store, githubApp: this.deps.githubApp, siteName: await this.siteName }, project,
              await ensureProjectWikiRepositoryAsync(paths().content, project.id), connection.id, subject.userId);
          } catch (error) {
            console.warn(`[karmax] could not move the wiki of ${project.id} to GitHub:`, error instanceof Error ? error.message : error);
          }
        }
        await this.deps.authorization?.audit(actorPrincipal(callerIdentity.actor), 'repository.moved-to-github', `repository:${moved.id}`,
          { from: repository.id, to: `${moved.owner}/${moved.name}`, projects: projectIds, ...identityAuditDetail(callerIdentity) });
        return this.json(res, 200, moved);
      }
      const organizationAsk = p.match(/^\/api\/organizations\/([^/]+)\/ask$/);
      if (organizationAsk && method === 'POST') {
        const organizationId = organizationAsk[1]!;
        if (!(await store.getOrganization(organizationId))) return this.json(res, 404, { error: 'organization not found' });
        const b = await this.body(req);
        const prompt = typeof b.prompt === 'string' ? b.prompt.trim() : '';
        if (!prompt) return this.json(res, 400, { error: 'prompt is required' });
        // `waitMs`: hold the answer until the agent's reply, for at most that long
        // (a voice assistant speaks it; wiki features/phone-apps § Siri).
        if (b.waitMs !== undefined && (typeof b.waitMs !== 'number' || !Number.isFinite(b.waitMs) || b.waitMs < 0))
          return this.json(res, 400, { error: `waitMs is a number of milliseconds (at most ${ASK_REPLY_WAIT_MAX_MS})` });
        const waitMs = Math.min(Number(b.waitMs ?? 0), ASK_REPLY_WAIT_MAX_MS);
        // Every organization has one; one older than that gets it now.
        const { project } = await store.ensureOrganizationCoordinatorProject(organizationId);
        await this.wikiForTaskStart(project, callerIdentity.humanSubject?.userId);
        const images = Array.isArray(b.images) ? b.images : undefined, files = Array.isArray(b.files) ? b.files : undefined;
        // Watching starts before the question is sent, so only a reply to it counts.
        const replies = waitMs > 0 ? await this.watchReplies(organizationId) : undefined;
        // Only a quick task's reply is the answer: a CEO may be mid-turn on another
        // person's message, and its next turn's output would answer that instead.
        const answer = async (asked: TaskRecord & { awaitingApproval?: unknown }, extra: Record<string, unknown>) => {
          const reply = replies && !extra.ceo && !asked.awaitingApproval ? await replies.next(asked.id, waitMs) : undefined;
          return this.json(res, 200, { ...asked, ...extra, ...(reply ? { reply } : {}) });
        };
        try {
          if (askTarget(await store.getSettings(`organization:${organizationId}`, ASK_SETTINGS)) === 'ceo') {
            const ceo = await this.askCeo(token, callerIdentity, project.id, prompt, images, files);
            // Someone the CEO holds more than asks a quick task of their own instead.
            if (ceo) return await answer(ceo, { project, ceo: true });
          }
          const task = await api.createTask(token, { projectId: project.id, workflow: 'software-dev', prompt, ownAuthority: true,
            ...(images ? { images } : {}), ...(files ? { files } : {}),
            params: { computer: { provider: NO_COMPUTER } } }, receivedAt);
          return await answer(task, { project });
        } finally { replies?.close(); }
      }
      // Where the organization's Ask goes (wiki features/computerless-tasks § Ask).
      const askSettings = p.match(/^\/api\/organizations\/([^/]+)\/ask-settings$/);
      if (askSettings) {
        const organizationId = askSettings[1]!;
        if (!(await store.getOrganization(organizationId))) return this.json(res, 404, { error: 'organization not found' });
        const scopeKey = `organization:${organizationId}`;
        if (method === 'PUT') {
          const body = await this.body(req);
          if (!ASK_TARGETS.includes(body.target)) return this.json(res, 400, { error: `target is ${ASK_TARGETS.map((t) => `"${t}"`).join(' or ')}` });
          (await store.setSettings(scopeKey, ASK_SETTINGS, { ...(await store.getSettings(scopeKey, ASK_SETTINGS)), to: body.target }));
        } else if (method !== 'GET') return this.json(res, 405, { error: 'method not allowed' });
        // Where an Ask lands, known before it is sent: the composer uploads its
        // attachments there and offers that project's wiki [[ pages. Every
        // organization gets its CEO project when made and at boot (ensureEveryCeo);
        // a read never makes one, so null when that failed (POST …/ask makes it).
        const project = await store.organizationCoordinatorProject(organizationId);
        return this.json(res, 200, { target: askTarget(await store.getSettings(scopeKey, ASK_SETTINGS)),
          canManage: (await this.authz.check(token, 'organization:edit', { organizationId })).ok,
          // Whether POST …/ask lets them (its route's check): without it, Ask goes to a project of their own.
          projectId: project?.id ?? null, canAsk: (await this.authz.check(token, 'task:create', { organizationId })).ok });
      }
      const organizationProjects = p.match(/^\/api\/organizations\/([^/]+)\/projects$/);
      if (organizationProjects) {
        const organizationId = organizationProjects[1]!;
        if (method === 'GET') {
          // Same per-project filter as GET /api/projects: an organization member
          // sees the projects they can read, not every project in the tenant.
          const person = session.userId && this.deps.authorization && !authRecord?.projectId;
          return this.json(res, 200, (await __asyncCollections.filter((await store.listProjects()), async (project) => project.organizationId === organizationId
            && (!person || allows((await this.personCaps(session, project.id, project.organizationId)), 'project:read')))));
        }
        if (method === 'POST') {
          const b = await this.body(req);
          let project;
          try {
            // `repos` attach as in Git & GitHub settings, checked before anything is created.
            const repos = await this.requestedRepositorySources(b.repos, organizationId);
            project = (await store.createProject(String(b.name ?? 'New project'),
              normalizeConfig(b.config, false, this.deps.hosted === true), organizationId,
              { creator: callerIdentity.humanSubject?.userId }));
            if (repos.length) project = await store.setProjectRepositorySources(project.id, repos);
          } catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
          await this.ensureProjectWiki(project, callerIdentity.humanSubject?.userId);
          await this.installDefaultTasks(project);
          await this.giveCeo(project.id, callerIdentity.humanSubject?.userId);
          return this.json(res, 200, b.autonomous === true ? { ...project, ...(await this.autonomous(token, project.id, 'project')) } : project);
        }
      }
      const runnerPools = p.match(/^\/api\/organizations\/([^/]+)\/runner-pools$/);
      if (runnerPools) {
        const organizationId = runnerPools[1]!;
        if (method === 'GET') return this.json(res, 200, (await store.listRunnerPools(organizationId)));
        if (method === 'POST') {
          const b = await this.body(req);
          if (b.mode === 'managed') return this.json(res, 400, {
            error: 'centrally funded remote runner pools require a separate installation authorization boundary; organization BYOK is the supported default',
          });
          const provider = String(b.provider ?? 'e2b');
          const hostedCustomerWorld = this.deps.hosted === true
            && !LOCAL_WORLD_KINDS.includes(provider);
          return this.json(res, 200, (await store.createRunnerPool({ organizationId, name: String(b.name ?? 'Runner pool'),
            provider, region: b.region ? String(b.region) : undefined,
            mode: b.mode === 'managed' ? 'managed' : 'customer', enabled: b.enabled !== false,
            capacity: { activeWorlds: hostedCustomerWorld
              ? (await store.getOrganizationUsagePolicy(organizationId)).maxActiveWorlds
              : Math.max(1, Number(b.capacity?.activeWorlds ?? 20)),
              cpu: Math.max(1, Number(b.capacity?.cpu ?? 40)), memoryMb: Math.max(128, Number(b.capacity?.memoryMb ?? 81920)),
              gpu: Math.max(0, Number(b.capacity?.gpu ?? 0)) } })));
        }
      }
      const runnerPool = p.match(/^\/api\/organizations\/([^/]+)\/runner-pools\/([^/]+)$/);
      if (runnerPool) {
        const current = (await store.getRunnerPool(runnerPool[2]!));
        if (!current || current.organizationId !== runnerPool[1]) return this.json(res, 404, { error: 'runner pool not found' });
        if (method === 'PATCH') {
          const b = await this.body(req);
          try {
            const hostedCustomerWorld = this.deps.hosted === true && current.mode === 'customer'
              && !LOCAL_WORLD_KINDS.includes(current.provider);
            return this.json(res, 200, (await store.createRunnerPool({ ...current,
              name: b.name == null ? current.name : String(b.name),
              region: b.region === null ? undefined : b.region == null ? current.region : String(b.region),
              enabled: b.enabled == null ? current.enabled : Boolean(b.enabled),
              capacity: b.capacity && typeof b.capacity === 'object' ? {
                activeWorlds: hostedCustomerWorld
                  ? (await store.getOrganizationUsagePolicy(current.organizationId)).maxActiveWorlds
                  : Math.max(1, Number(b.capacity.activeWorlds ?? current.capacity.activeWorlds)),
                cpu: Math.max(1, Number(b.capacity.cpu ?? current.capacity.cpu)),
                memoryMb: Math.max(128, Number(b.capacity.memoryMb ?? current.capacity.memoryMb)),
                gpu: Math.max(0, Number(b.capacity.gpu ?? current.capacity.gpu)),
              } : current.capacity })));
          } catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
        }
        if (method === 'DELETE') {
          try { return this.json(res, 200, { deleted: Boolean((await store.deleteRunnerPool(current.id))) }); }
          catch (error) { return this.json(res, 409, { error: error instanceof Error ? error.message : String(error) }); }
        }
      }
      const heldComputers = p.match(/^\/api\/organizations\/([^/]+)\/computers$/);
      if (heldComputers && method === 'GET') {
        try { return this.json(res, 200, await api.listComputers(token, heldComputers[1]!)); }
        catch (e) {
          const status = (e as { status?: number })?.status;
          return this.json(res, status === 403 || status === 404 ? status : 400, { error: e instanceof Error ? e.message : String(e) });
        }
      }
      // Managed compute accounts belong to the installation: only
      // /api/settings/managed-compute reaches them, never an organization path.
      if (/^\/api\/organizations\/installation\/world-providers(?:\/|$)/.test(p))
        return this.json(res, 404, { error: 'organization not found' });
      const worldProviders = p.match(/^\/api\/organizations\/([^/]+)\/world-providers$/);
      if (worldProviders && method === 'GET') {
        return this.json(res, 200, (await this.deps.providerConnections?.list(worldProviders[1]!)) ?? []);
      }
      const worldProvider = p.match(/^\/api\/organizations\/([^/]+)\/world-providers\/([^/]+)$/);
      if (worldProvider) {
        const organizationId = worldProvider[1]!;
        const provider = worldProvider[2]!;
        if (!this.deps.providerConnections) return this.json(res, 503, { error: 'provider connections are unavailable' });
        if (method === 'PUT') {
          const b = await this.body(req);
          try {
            return this.json(res, 200, (await this.deps.providerConnections.save({ organizationId, provider,
              apiKey: b.apiKey ? String(b.apiKey) : undefined, name: b.name ? String(b.name) : undefined,
              config: b.config && typeof b.config === 'object' ? b.config as any : {}, enabled: b.enabled !== false })));
          } catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
        }
        if (method === 'DELETE') {
          const active = await store.worldsOnOwnConnection(organizationId, provider);
          if (active.length) return this.json(res, 409, { error: `${active.length} task world(s) still use ${provider}; finish or delete them first` });
          return this.json(res, 200, { deleted: Boolean((await this.deps.providerConnections.delete(organizationId, provider))) });
        }
      }
      const testWorldProvider = p.match(/^\/api\/organizations\/([^/]+)\/world-providers\/([^/]+)\/test$/);
      if (testWorldProvider && method === 'POST') {
        if (!this.deps.providerConnections) return this.json(res, 503, { error: 'provider connections are unavailable' });
        try { return this.json(res, 200, await this.deps.providerConnections.test(testWorldProvider[1]!, testWorldProvider[2]!)); }
        catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
      }
      const insights = p.match(/^\/api\/organizations\/([^/]+)\/insights$/);
      if (insights && method === 'GET') {
        const organizationId = insights[1]!;
        const { organizationInsights } = await import('../platform/insights.js');
        const may = async (capability: Capability, scope?: { organizationId: string }) => (await this.authz.check(token, capability, scope)).ok;
        // Managed compute (wiki features/insights): the month's credit where it is
        // offered; each account's budget only for the installation's operators.
        const managed = (await this.deps.providerConnections?.managedConnections()) ?? [];
        return this.json(res, 200, await organizationInsights(store, organizationId, {
          days: Number(url.searchParams.get('days') ?? 30),
          utcOffsetMinutes: Number(url.searchParams.get('utcOffset') ?? 0),
          includeSpend: await may('payment:read', { organizationId }),
          includeLogins: await may('credential:read', { organizationId }),
          computeCredit: store.hosted && managed.length > 0,
          ...(managed.length && await may('settings:read')
            ? { managedBudgets: managed.map((account) => ({ provider: account.provider, ...(account.limits?.pool ? { pool: account.limits.pool } : {}) })) } : {}),
        }));
      }
      // Every project's artifact gallery, as one (each project the caller may read the tasks of).
      const organizationArtifacts = p.match(/^\/api\/organizations\/([^/]+)\/artifacts$/);
      if (organizationArtifacts && method === 'GET') {
        const projects = await store.listOrganizationProjects(organizationArtifacts[1]!);
        res.setHeader('cache-control', 'private, no-cache');
        return this.json(res, 200, { artifacts: await this.artifactGallery(token, projects.map((project) => project.id)) });
      }
      const usage = p.match(/^\/api\/organizations\/([^/]+)\/usage$/);
      if (usage && method === 'GET') {
        const now = Date.now();
        const date = new Date(now);
        const monthStart = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
        const from = Number(url.searchParams.get('from') ?? monthStart);
        const to = Number(url.searchParams.get('to') ?? now);
        const sync = (await __asyncCollections.map((await store.listWorldProviderConnections(usage[1]!)), async (connection) => {
          try { return { provider: connection.provider,
            ...JSON.parse((await store.kvGet(`usage-sync:${usage[1]}:${connection.provider}`)) ?? '{"status":"pending"}') }; }
          catch { return { provider: connection.provider, status: 'pending' }; }
        }));
        return this.json(res, 200, { ...(await store.usageSummary(usage[1]!, from, to)), from, to, sync });
      }
      const usagePolicy = p.match(/^\/api\/organizations\/([^/]+)\/usage-policy$/);
      if (usagePolicy) {
        const organizationId = usagePolicy[1]!;
        if (method === 'GET') return this.json(res, 200, (await store.getOrganizationUsagePolicy(organizationId)));
        if (method === 'PUT') {
          const b = await this.body(req);
          const policy = b.policy && typeof b.policy === 'object' ? b.policy : {};
          const currentPolicy = (await store.getOrganizationUsagePolicy(organizationId));
          const ownerOnlyChange = Object.prototype.hasOwnProperty.call(policy, 'maxActiveAgentTurns')
            && (policy as any).maxActiveAgentTurns !== (currentPolicy.maxActiveAgentTurns ?? null);
          if (ownerOnlyChange) {
            const subject = requireHumanSubject(callerIdentity);
            if ((await store.organizationMembership(organizationId, subject.userId))?.role !== 'owner')
              return this.json(res, 403, { error: 'only an organization owner can change agent concurrency guardrails' });
          }
          try { return this.json(res, 200, (await store.setOrganizationUsagePolicy(organizationId, policy))); }
          catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
        }
      }

      if (p === '/api/inbox' && method === 'GET') {
        const subject = requireHumanSubject(callerIdentity);
        if (!requestedScope.organizationId) return this.json(res, 400, { error: 'organizationId is required' });
        const items = (await store.listInbox(subject.userId, requestedScope.organizationId,
          { unreadOnly: url.searchParams.get('unread') === '1', limit: Number(url.searchParams.get('limit') ?? 200) }));
        const headers = await store.taskHeaders(items.map((item) => item.taskId));
        const asks = await store.inboxAsks(items);
        return this.json(res, 200, (await __asyncCollections.map(items, async (item) => {
          return { ...item, task: headers.get(item.taskId), ...(asks.has(item.id) ? { ask: asks.get(item.id) } : {}) };
        })));
      }
      if (p === '/api/inbox' && method === 'PATCH') {
        const subject = requireHumanSubject(callerIdentity);
        if (!requestedScope.organizationId) return this.json(res, 400, { error: 'organizationId is required' });
        const body = await this.body(req);
        if (!Array.isArray(body.ids) || body.ids.length > 500 || body.ids.some((id: unknown) => typeof id !== 'string'))
          return this.json(res, 400, { error: 'Pass up to 500 inbox item IDs' });
        return this.json(res, 200, await store.markInboxMany(subject.userId, requestedScope.organizationId, body.ids));
      }
      const inboxItem = p.match(/^\/api\/inbox\/([^/]+)$/);
      if (inboxItem && method === 'PATCH') {
        const subject = requireHumanSubject(callerIdentity);
        const b = await this.body(req);
        return this.json(res, 200, (await store.markInbox(subject.userId, inboxItem[1]!, b.unread !== false)) ?? null);
      }
      if (p === '/api/inbox/preferences') {
        const subject = requireHumanSubject(callerIdentity);
        if (!requestedScope.organizationId) return this.json(res, 400, { error: 'organizationId is required' });
        if (method === 'GET') return this.json(res, 200, (await store.getDeliveryPreferences(subject.userId, requestedScope.organizationId)));
        if (method === 'PUT') {
          const b = await this.body(req);
          const byUrgency = (value: unknown) => value === undefined || Boolean(value) && typeof value === 'object' && !Array.isArray(value)
            && Object.entries(value as object).every(([key, on]) => ['low', 'normal', 'high', 'critical'].includes(key) && typeof on === 'boolean');
          for (const field of ['emailUrgencies', 'pushUrgencies'])
            if (!byUrgency(b[field])) return this.json(res, 400, { error: `${field} must map urgency levels to booleans` });
          const previous = (await store.getDeliveryPreferences(subject.userId, requestedScope.organizationId));
          return this.json(res, 200, (await store.setDeliveryPreferences({ userId: subject.userId, organizationId: requestedScope.organizationId,
            emailUrgencies: b.emailUrgencies ?? previous.emailUrgencies,
            pushUrgencies: { ...previous.pushUrgencies, ...b.pushUrgencies },
            browser: b.browser !== false, email: Boolean(b.email), slack: Boolean(b.slack), routine: b.routine !== false })));
        }
      }

      // Web Push (wiki features/push-and-voice): the key browsers subscribe
      // with, and each person's own devices.
      if (p === '/api/push/key' && method === 'GET') {
        if (!this.deps.pushKeys) return this.json(res, 404, { error: 'Push notifications are not available on this installation.' });
        return this.json(res, 200, { publicKey: (await this.deps.pushKeys()).publicKey });
      }
      const pushSubscription = p.match(/^\/api\/user\/push-subscriptions(?:\/([^/]+))?$/);
      if (pushSubscription) {
        const subject = requireHumanSubject(callerIdentity);
        // Neither a browser's keys, a phone's FCM token nor a desktop's key is read back: each is how the server reaches that device.
        const shown = (device: PushSubscriptionRecord) => {
          const { userId: _userId, ...rest } = device;
          if (rest.kind === 'fcm') { const { token: _token, ...phone } = rest; return phone; }
          if (rest.kind === 'desktop') { const { key: _key, ...desktop } = rest; return desktop; }
          const { keys: _keys, ...browser } = rest;
          return browser;
        };
        if (!pushSubscription[1] && method === 'GET')
          return this.json(res, 200, (await store.listPushSubscriptions(subject.userId)).map(shown));
        if (!pushSubscription[1] && method === 'POST') {
          const b = await this.body(req);
          if (b.label !== undefined && typeof b.label !== 'string') return this.json(res, 400, { error: 'label must be text' });
          // A phone app (wiki features/phone-apps): its FCM registration token.
          if (b.kind === 'fcm') {
            if (!(await this.deps.nativePush?.available()))
              return this.json(res, 409, { error: 'Push to the phone app isn’t set up on this installation (Installation → Phone apps).' });
            const token = typeof b.token === 'string' ? b.token : '';
            if (!/^[A-Za-z0-9_:.-]{20,4096}$/.test(token)) return this.json(res, 400, { error: 'token must be an FCM registration token' });
            if (b.platform !== 'android' && b.platform !== 'ios') return this.json(res, 400, { error: 'platform must be android or ios' });
            if (b.replaces !== undefined && typeof b.replaces !== 'string') return this.json(res, 400, { error: 'replaces must be a device id' });
            return this.json(res, 200, shown(await store.savePushSubscription(subject.userId,
              { kind: 'fcm', token, platform: b.platform, label: b.label, ...(b.replaces ? { replaces: b.replaces } : {}) })));
          }
          // A desktop app (wiki features/desktop-apps): reached over its own /ws connection while it runs.
          if (b.kind === 'desktop') {
            if (!this.deps.desktopPush) return this.json(res, 404, { error: 'Push to the desktop app is not available on this installation.' });
            const key = typeof b.key === 'string' ? b.key : '';
            if (!/^[A-Za-z0-9_-]{16,64}$/.test(key)) return this.json(res, 400, { error: 'key must be 16–64 letters, digits, - or _ that the app keeps' });
            return this.json(res, 200, shown(await store.savePushSubscription(subject.userId, { kind: 'desktop', key, label: b.label })));
          }
          if (b.kind !== undefined && b.kind !== 'web') return this.json(res, 400, { error: 'kind must be web, fcm or desktop' });
          if (!this.deps.pushKeys) return this.json(res, 404, { error: 'Push notifications are not available on this installation.' });
          const endpoint = typeof b.endpoint === 'string' ? b.endpoint : '';
          if (endpoint.length > 2048 || !pushEndpointAllowed(endpoint))
            return this.json(res, 400, { error: 'endpoint must be a browser push service URL (PushSubscription.endpoint)' });
          try { pushKeyBytes(b.keys); } catch (error) {
            return this.json(res, 400, { error: `keys: ${error instanceof Error ? error.message : String(error)}` });
          }
          return this.json(res, 200, shown(await store.savePushSubscription(subject.userId,
            { endpoint, keys: { p256dh: String(b.keys.p256dh), auth: String(b.keys.auth) }, label: b.label })));
        }
        if (pushSubscription[1] && method === 'DELETE') {
          if (!(await store.deletePushSubscription(subject.userId, decodeURIComponent(pushSubscription[1]))))
            return this.json(res, 404, { error: 'No such device' });
          return this.json(res, 200, { ok: true });
        }
        return this.json(res, 405, { error: 'method not allowed' });
      }

      // Multiple human accounts + karmax authorization. Better Auth owns the
      // account/session records; these routes only attach karmax grants.
      const erasureRoute = p.match(/^\/api\/users\/([^/]+)\/erasure(?:\/(export))?$/);
      if (p === '/api/users/erasure-cases' || erasureRoute) {
        // The inventory spans tenants and potentially sensitive privacy cases.
        // Possessing user:write in a narrowed task is not installation authority.
        if (authRecord.organizationId || authRecord.projectId || authRecord.projectIds?.length)
          return this.json(res, 403, { error: 'Account erasure requires unscoped installation user:write authority.' });
        if (!this.deps.identity) return this.json(res, 503, { error: 'identity service unavailable' });
        const service = new AccountErasureService(store, this.deps.identity, this.deps.broker);
        try {
          if (p === '/api/users/erasure-cases' && method === 'GET') return this.json(res, 200, await service.list());
          if (!erasureRoute) return this.json(res, 405, { error: 'method not allowed' });
          const userId = erasureRoute[1]!;
          if (erasureRoute[2] === 'export' && method === 'GET') {
            const record = await service.get(userId);
            if (!record) return this.json(res, 404, { error: 'case not found' });
            return this.downloadJson(res, `account-erasure-${userId}.json`, { format: 'karmax-erasure-suppression', version: 1, case: record,
              restoreInstructions: 'Store securely outside the backup restore set. Before restoring service, reapply the account closure fence and documented erasure/redaction actions to all restored copies. Review retained records and outstanding decisions. This manifest does not execute a restore or claim external erasure.' });
          }
          if (method === 'GET') return this.json(res, 200, await service.preview(userId));
          if (method !== 'POST' || erasureRoute[2]) return this.json(res, 405, { error: 'method not allowed' });
          const body = await this.body(req), actor = actorPrincipal(callerIdentity.actor);
          if (body.action === 'close') {
            if (userId === callerIdentity.humanSubject?.userId || actor === `user:${userId}`)
              return this.json(res, 400, { error: 'Another operator must close the current account.' });
            return this.json(res, 200, await service.close(userId, body, actor));
          }
          if (body.action === 'decision') return this.json(res, 200, await service.decide(userId, body, actor));
          if (body.action === 'complete') return this.json(res, 200, await service.complete(userId, body.revision, body.confirmation, actor));
          return this.json(res, 400, { error: 'action must be close, decision or complete' });
        } catch (error) {
          if (error instanceof ErasureError) return this.json(res, error.status, { error: error.message });
          throw error;
        }
      }
      if (p === '/api/users' && method === 'GET') {
        return this.json(res, 200, (await __asyncCollections.map(((await this.deps.identity?.listUsers()) ?? []), async (u) => ({ ...u, grants: (await this.deps.authorization?.grants(`user:${u.id}`)) ?? [] }))));
      }
      if (p === '/api/users' && method === 'POST') {
        if (!this.deps.identity) return this.json(res, 400, { error: 'identity service unavailable' });
        const b = await this.body(req);
        if (b.profileId) {
          const profile = (await this.deps.authorization?.profile(String(b.profileId), b.projectId));
          if (!profile) return this.json(res, 400, { error: 'unknown authorization profile' });
          if (!b.projectId && (authRecord.projectId || authRecord.projectIds?.length || authRecord.organizationId))
            return this.json(res, 403, { error: 'this token cannot delegate global access' });
          for (const capability of profile.capabilities) {
            if (!(await this.authz.check(token, capability, { projectId: b.projectId,
              organizationId: b.projectId ? (await store.getProject(String(b.projectId)))?.organizationId : undefined })).ok)
              return this.json(res, 403, { error: `you cannot delegate ${capability}` });
          }
        }
        const user = await this.deps.identity.createUser({ name: String(b.name ?? ''), email: String(b.email ?? ''), password: String(b.password ?? '') });
        if (b.profileId) (await this.deps.authorization?.grant(actorPrincipal(callerIdentity.actor), { principalId: `user:${user.id}`, scopeKey: b.projectId ? `project:${b.projectId}` : 'global', profileId: String(b.profileId) }));
        return this.json(res, 200, user);
      }
      const resetOnboarding = p.match(/^\/api\/users\/([^/]+)\/onboarding\/reset$/);
      if ((resetOnboarding || p === '/api/user/onboarding/reset') && method === 'POST') {
        if (!this.deps.hosted)
          return this.json(res, 404, { error: 'hosted onboarding is unavailable' });
        // The self-service route takes its target solely from the verified subject.
        // The operator route retains its user:write capability requirement.
        const userId = resetOnboarding?.[1] ?? requireHumanSubject(callerIdentity).userId;
        if (!(await this.deps.identity?.listUsers())?.some((user) => user.id === userId))
          return this.json(res, 404, { error: 'user not found' });
        // Only presentation state changes. Live setup facts and user work remain intact.
        for (const organization of (await store.listOrganizations(userId)))
          (await store.kvSet(hostedOnboardingKey(userId, organization.id), JSON.stringify({ display: 'expanded', replay: true })));
        return this.json(res, 200, { ok: true });
      }
      const userMatch = p.match(/^\/api\/users\/([^/]+)$/);
      if (userMatch && method === 'DELETE') {
        return this.json(res, 409, { error: 'Preview /api/users/:id/erasure, then explicitly confirm account closure. Direct identity deletion bypasses ownership and privacy safeguards.' });
      }
      if (p === '/api/authorization/profiles' && method === 'GET') {
        const projectId = url.searchParams.get('projectId') ?? undefined;
        return this.json(res, 200, {
          profiles: (await this.deps.authorization?.profiles(projectId)) ?? [],
          defaultProfile: (await this.deps.authorization?.defaultProfile(projectId)),
          capabilityGroups: CAPABILITY_GROUPS,
        });
      }
      if (p === '/api/authorization/profiles' && method === 'PUT') {
        const b = await this.body(req);
        const scopeKey = (b.projectId ? `project:${b.projectId}` : 'global') as import('../platform/authorization.js').AuthorizationScope;
        return this.json(res, 200, (await this.deps.authorization?.saveProfile(actorPrincipal(callerIdentity.actor), scopeKey, b.profile)));
      }
      if (p === '/api/authorization/default' && method === 'PUT') {
        const b = await this.body(req);
        (await this.deps.authorization?.setDefault(actorPrincipal(callerIdentity.actor), String(b.profileId), b.projectId ? String(b.projectId) : undefined));
        return this.json(res, 200, { ok: true });
      }
      if (p === '/api/authorization/grants' && method === 'GET') return this.json(res, 200, (await this.deps.authorization?.grants()) ?? []);
      if (p === '/api/authorization/grants' && method === 'PUT') {
        const b = await this.body(req);
        return this.json(res, 200, (await this.deps.authorization?.grant(actorPrincipal(callerIdentity.actor), {
          principalId: String(b.principalId), scopeKey: b.projectId ? `project:${b.projectId}` : 'global',
          profileId: String(b.profileId), ...(Array.isArray(b.capabilities) ? { capabilities: b.capabilities } : {}),
        })));
      }
      if (p === '/api/audit' && method === 'GET') return this.json(res, 200, (await store.auditSince(Number(url.searchParams.get('since') ?? 0), Number(url.searchParams.get('limit') ?? 500))));

      // Host diagnostics + agent-turn admission state (SPEC §12): loadavg,
      // free/total memory, and whether either pressure gate is currently holding
      // new agent leases back. Reporting only — the gate itself lives in
      // src/activities/agent-slots.ts (same process as the worker).
      if (p === '/api/diagnostics' && method === 'GET') {
        const { hostStats, agentSlotStats } = await import('../activities/agent-slots.js');
        const { runtimeAuditTrail } = await import('../util/runtime-lifecycle.js');
        const safety = agentSlotStats();
        const scoped = !!(authRecord.organizationId || authRecord.projectId || authRecord.projectIds?.length
          || requestedScope.organizationId || requestedScope.projectId);
        // The panel needs only counts. `agentQueueView` is bound to `queue:read`
        // (it is a queue surface), so a principal holding `diagnostic:read`
        // alone still gets host stats rather than a blanket 403.
        const queue = await api.agentQueueView(token).catch(async () => ({
          capacity: Number((await store.getSettings('global', 'agent-queue'))?.capacity) || 3,
          queue: [] as unknown[], current: [] as unknown[],
        }));
        return this.json(res, 200, {
          host: hostStats(),
          agentSlots: { ...safety, capacity: queue.capacity, inUse: queue.current.length, waiting: queue.queue.length },
          ...(scoped ? {} : { controlPlane: await store.operationalSnapshot() }),
          runtimeLifecycle: scoped ? [] : await runtimeAuditTrail(store),
          providers: this.deps.worlds.catalog(),
          ts: Date.now(),
        });
      }
      if (p === '/api/metrics' && method === 'GET') {
        const pool = store.asyncReadStats;
        const value = prometheusMetrics((await store.operationalSnapshot())) + (this.operationalMetrics?.prometheus(this.deps.workerStoreMetrics?.()) ?? '')
          + `# TYPE karmax_database_pending gauge\nkarmax_database_pending ${pool.pending}\n`
          + `# TYPE karmax_database_connections gauge\nkarmax_database_connections ${pool.connections}\n`
          + `# TYPE karmax_database_waiting gauge\nkarmax_database_waiting ${pool.waiting}\n`;
        res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8',
          'content-length': String(Buffer.byteLength(value)), 'cache-control': 'no-store' });
        return void res.end(value);
      }

      // Task manager (dashboard Processes panel): every process karmax is
      // responsible for — agent subprocesses and their tool children, embedded-
      // terminal PTYs and what runs in them, the Temporal server, git/exec
      // helpers — grouped by owning entity with live CPU/RSS. See
      // src/util/processes.ts for the coverage model.
      if (p === '/api/processes' && method === 'GET') {
        const { sampleProcesses } = await import('../util/processes.js');
        const sample = sampleProcesses();
        const scoped = !!(authRecord.organizationId || authRecord.projectId || authRecord.projectIds?.length
          || requestedScope.organizationId || requestedScope.projectId);
        const groups = scoped ? await __asyncCollections.filter(sample.groups, async (group) => {
          if (!group.taskId) return false;
          const projectId = await store.taskProjectIdAsync(group.taskId);
          if (!projectId || (requestedScope.projectId && requestedScope.projectId !== projectId)) return false;
          const organizationId = await store.projectOrganizationAsync(projectId);
          if (requestedScope.organizationId && requestedScope.organizationId !== organizationId) return false;
          return (await this.authz.check(token, 'process:read', { projectId, organizationId })).ok;
        }) : sample.groups;
        return this.json(res, 200, { ...sample, groups,
          canKill: !scoped && allows(authRecord.caps, 'process:kill'),
          totals: groups.reduce((sum, group) => ({ procs: sum.procs + group.procs.length,
            cpuPct: sum.cpuPct + group.cpuPct, rssMb: sum.rssMb + group.rssMb }), { procs: 0, cpuPct: 0, rssMb: 0 }),
        });
      }
      if (p === '/api/processes/kill' && method === 'POST') {
        const b = await this.body(req);
        const { killTracked } = await import('../util/processes.js');
        const out = await killTracked(Number(b.pid), b.signal === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM',
          (taskId) => api.signalTask(token, taskId, 'cancel'));
        return this.json(res, out.ok ? 200 : 400, out);
      }

      // image attachments (image prompts). The ONLY endpoints that handle raw
      // image bytes; everything downstream carries lightweight ImageRef handles.
      if (p === '/api/attachments' && method === 'POST') {
        const ctype = String(req.headers['content-type'] ?? '');
        try {
          let ref;
          if (ctype.includes('application/json')) {
            const b = await this.body(req);
            if (typeof b.dataUrl !== 'string') return this.json(res, 400, { error: 'expected { dataUrl }' });
            ref = this.attachments.putDataUrl(b.dataUrl);
          } else {
            // Raw binary upload — content-type is the image MIME.
            const buf = await this.rawBody(req, MAX_IMAGE_BYTES);
            ref = this.attachments.put(buf, ctype || undefined);
          }
          if (requestedScope.projectId) (await store.grantAttachment(ref.id, requestedScope.projectId));
          return this.json(res, 200, ref);
        } catch (e) {
          if (e instanceof AttachmentError) return this.json(res, 400, { error: e.message });
          throw e;
        }
      }

      // Ordinary prompt files use the same durable, content-addressed store as
      // images but are not sent to a model API. Agent turns materialize them into
      // `.karmax-injection/attachments/` inside the task world.
      if (p === '/api/files' && method === 'POST') {
        if (!requestedScope.projectId) return this.json(res, 400, { error: 'projectId is required' });
        try {
          const data = await this.rawBody(req, MAX_FILE_BYTES);
          let name = 'attachment';
          try { name = decodeURIComponent(String(req.headers['x-file-name'] || name)); } catch { /* use default */ }
          const ref = this.attachments.putFile(data, name, String(req.headers['content-type'] ?? ''));
          (await store.grantAttachment(ref.id, requestedScope.projectId));
          return this.json(res, 200, ref);
        } catch (error) {
          if (error instanceof AttachmentError)
            return this.json(res, /too large/i.test(error.message) ? 413 : 400, { error: error.message });
          throw error;
        }
      }

      // Uploaded Codex/Claude histories are stored out of workflow params; the
      // task carries only this project-scoped content-addressed reference.
      // A share link is read now, and kept the same way (a snapshot). Both answer
      // what panagent read (title, messages), or 400 saying what to do.
      if ((p === '/api/conversation-imports' || p === '/api/conversation-imports/share') && method === 'POST') {
        if (!requestedScope.projectId) return this.json(res, 400, { error: 'projectId is required' });
        if (!(await store.getProject(requestedScope.projectId))) return this.json(res, 404, { error: 'project not found' });
        if (!this.deps.objects) return this.json(res, 503, { error: 'conversation import storage is unavailable' });
        try {
          if (p === '/api/conversation-imports/share') {
            const { url: link } = (await this.body(req)) as { url?: unknown };
            if (typeof link !== 'string' || !link.trim()) return this.json(res, 400, { error: 'url is required' });
            return this.json(res, 200, await importConversationShare({ store, objects: this.deps.objects }, requestedScope.projectId, link.trim()));
          }
          const data = await this.rawBody(req, MAX_CONVERSATION_IMPORT_BYTES);
          let name = 'conversation.jsonl';
          try { name = decodeURIComponent(String(req.headers['x-file-name'] || name)); } catch { /* use default */ }
          return this.json(res, 200, await importConversationUpload(this.deps.objects, requestedScope.projectId, data, name));
        } catch (error) {
          if (error instanceof ConversationImportError || error instanceof AttachmentError || error instanceof PanagentError)
            return this.json(res, 400, { error: error.message });
          throw error;
        }
      }

      // Whether Avatars (tasks whose forks act with their authorization) may be
      // called: on unless the organization or the project turns them off.
      const organizationAvatarSettings = p.match(/^\/api\/organizations\/([^/]+)\/avatar-settings$/);
      if (organizationAvatarSettings) {
        const organizationId = organizationAvatarSettings[1]!;
        if (!(await store.getOrganization(organizationId))) return this.json(res, 404, { error: 'organization not found' });
        if (method === 'GET') return this.json(res, 200, {
          enabled: (await store.kvGet(`avatars:organization:${organizationId}`)) !== 'disabled',
        });
        if (method === 'PUT') {
          const b = await this.body(req);
          if (typeof b.enabled !== 'boolean') return this.json(res, 400, { error: 'enabled must be a boolean' });
          (await store.kvSet(`avatars:organization:${organizationId}`, b.enabled === false ? 'disabled' : 'enabled'));
          (await store.appendAudit({ principalId: actorPrincipal(callerIdentity.actor), action: 'avatar.organization-policy.changed',
            scopeKey: `organization:${organizationId}`, detail: { enabled: b.enabled !== false } }));
          return this.json(res, 200, { enabled: b.enabled !== false });
        }
      }
      const projectAvatarSettings = p.match(/^\/api\/projects\/([^/]+)\/avatar-settings$/);
      if (projectAvatarSettings) {
        const projectId = projectAvatarSettings[1]!;
        if (!(await store.getProject(projectId))) return this.json(res, 404, { error: 'project not found' });
        if (method === 'GET') return this.json(res, 200, (await store.avatarAvailability(projectId)));
        if (method === 'PUT') {
          const b = await this.body(req);
          const value = String(b.value ?? 'inherit');
          if (!['inherit', 'enabled', 'disabled'].includes(value))
            return this.json(res, 400, { error: 'value must be inherit | enabled | disabled' });
          if (value === 'inherit') (await store.kvSet(`avatars:project:${projectId}`, 'inherit'));
          else (await store.kvSet(`avatars:project:${projectId}`, value));
          (await store.appendAudit({ principalId: actorPrincipal(callerIdentity.actor), action: 'avatar.project-policy.changed',
            scopeKey: `project:${projectId}`, detail: { value } }));
          return this.json(res, 200, (await store.avatarAvailability(projectId)));
        }
      }
      // A project's Avatars: its tasks marked Avatar (src/platform/avatars.ts),
      // each with whether the caller may call it. They are made and edited as tasks.
      const avatarsMatch = p.match(/^\/api\/projects\/([^/]+)\/avatars$/);
      if (avatarsMatch && method === 'GET') {
        const projectId = avatarsMatch[1]!;
        const project = (await store.getProject(projectId));
        if (!project) return this.json(res, 404, { error: 'project not found' });
        if (!(await this.authz.check(token, 'task:read', { projectId, organizationId: project.organizationId ?? 'org_personal' })).ok)
          return this.json(res, 403, { error: 'you cannot see this project\'s tasks' });
        const subjectId = callerIdentity.humanSubject?.userId;
        const avatars = await __asyncCollections.map((await store.listAvatars(projectId)), async (avatar) => ({
          id: avatar.id, ...(avatar.num != null ? { num: avatar.num } : {}), name: avatar.name,
          ownerUserId: avatar.ownerUserId, callableBy: avatar.callableBy, forksMayBeAvatars: avatar.forksMayBeAvatars,
          callable: Boolean(subjectId && (await avatarCallableBy(store, avatar, subjectId))),
        }));
        return this.json(res, 200, { availability: (await store.avatarAvailability(projectId)), avatars });
      }

      // projects
      if (p === '/api/projects' && method === 'GET') {
        const projects = (await store.listProjects());
        if (authRecord?.projectId) return this.json(res, 200, projects.filter((x) => x.id === authRecord!.projectId));
        if (authRecord?.projectIds?.length) return this.json(res, 200,
          projects.filter((x) => authRecord!.projectIds!.includes(x.id)));
        // An organization-scoped token discovers its own tenant's projects only.
        if (authRecord?.organizationId) return this.json(res, 200,
          projects.filter((x) => (x.organizationId ?? 'org_personal') === authRecord!.organizationId));
        if (session.userId && this.deps.authorization)
          return this.json(res, 200, (await __asyncCollections.filter(projects, async (x) => allows((await this.personCaps(session, x.id, x.organizationId)), 'project:read'))));
        // Identity-backed deployments never legitimately reach here: a session
        // that cannot be attributed to a user or a scoped token sees nothing.
        // The bare return is single-user legacy mode (no identity service).
        if (this.deps.identity) return this.json(res, 200, []);
        return this.json(res, 200, projects);
      }
      if (p === '/api/projects' && method === 'POST') {
        if (this.deps.hosted)
          return this.json(res, 400, { error: 'hosted projects must be created inside an organization' });
        const b = await this.body(req);
        let project;
        try {
          const repos = await this.requestedRepositorySources(b.repos, 'org_personal');
          // The legacy unhosted collection route creates inside the personal
          // organization. Its creator owns it, so the same durable membership
          // authorization used by the production project listing finds it.
          project = (await store.createProject(b.name ?? 'New project',
            normalizeConfig(b.config, true, false), undefined, { creator: callerIdentity.humanSubject?.userId }));
          if (repos.length) project = await store.setProjectRepositorySources(project.id, repos);
        } catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
        await this.ensureProjectWiki(project, callerIdentity.humanSubject?.userId);
        await this.installDefaultTasks(project);
        await this.giveCeo(project.id, callerIdentity.humanSubject?.userId);
        return this.json(res, 200, b.autonomous === true ? { ...project, ...(await this.autonomous(token, project.id, 'project')) } : project);
      }
      const projectAutonomyRoute = p.match(/^\/api\/projects\/([^/]+)\/autonomy$/);
      if (projectAutonomyRoute) {
        const projectId = projectAutonomyRoute[1]!;
        if (method === 'GET') return this.json(res, 200, { autonomy: await api.autonomy(token, projectId) });
        if (method === 'POST') {
          const b = await this.body(req);
          if (b.scope !== undefined && b.scope !== 'project' && b.scope !== 'organization')
            return this.json(res, 400, { error: 'scope must be "project" or "organization"' });
          return this.json(res, 200, { autonomy: await api.makeAutonomous(token, projectId, b.scope ?? 'project') });
        }
        return this.json(res, 405, { error: 'Method not allowed.' });
      }
      const coordinatorRole = p.match(/^\/api\/projects\/([^/]+)\/coordinator-role$/);
      if (coordinatorRole) {
        if (method !== 'GET') return this.json(res, 405, { error: 'Method not allowed.' });
        const project = await store.getProject(coordinatorRole[1]!);
        if (!project) return this.json(res, 404, { error: 'Project not found.' });
        const taskId = url.searchParams.get('taskId');
        const task = taskId ? await store.getTask(taskId) : undefined;
        const kind = await coordinatorRoleKind(store, project, task?.projectId === project.id ? task.params : undefined);
        return this.json(res, 200, { kind, version: COORDINATOR_ROLE_VERSION, prompt: coordinatorRolePrompt(kind) });
      }
      const projectTransfer = p.match(/^\/api\/projects\/([^/]+)\/transfer$/);
      if (projectTransfer) {
        if (!['GET', 'POST'].includes(method)) return this.json(res, 405, { error: 'Method not allowed.' });
        const projectId = projectTransfer[1]!;
        const project = await store.getProject(projectId);
        if (!project) return this.json(res, 404, { error: 'Project not found.' });
        const body = method === 'POST' ? await this.body(req) : {};
        const destination = method === 'POST' ? body.destinationOrganizationId : url.searchParams.get('destinationOrganizationId');
        if (destination != null && (typeof destination !== 'string' || !destination || destination.length > 200))
          return this.json(res, 400, { error: 'Choose a destination organization.' });
        if (method === 'POST' && (typeof body.previewId !== 'string' || !destination))
          return this.json(res, 400, { error: 'Preview the move before confirming it.' });
        // Cookie sessions may independently authorize both orgs. Bearers always
        // retain their exact minted scope; never reload a delegated human's grants.
        const orgSessions = new Map<string, Session>();
        const candidates = destination ? [destination, project.organizationId!] : (await store.listOrganizations()).map(o => o.id);
        if (method === 'POST') {
          const saved = await store.kvGet(`project-transfer:${body.previewId}`);
          if (saved) candidates.push(JSON.parse(saved).sourceOrganizationId);
        }
        for (const org of new Set(candidates)) {
          const orgSession = await this.auth(req, undefined, org);
          if (orgSession) orgSessions.set(org, orgSession);
        }
        const authorize = async (cap: string, org: string) => {
          const scoped = orgSessions.get(org);
          const checked = scoped && await this.authz.check(scoped.apiToken, cap, { organizationId: org });
          if (!checked?.ok || checked.record?.projectId || checked.record?.projectIds?.length)
            throw new CapabilityError(`Missing organization permission ${cap}.`);
          if (scoped?.userId && this.deps.identity && this.deps.authorization
            && !allows(await this.personCaps(scoped, undefined, org), cap))
            throw new CapabilityError(`Missing organization permission ${cap}.`);
        };
        if (!destination) {
          await authorize('project:transfer-out', project.organizationId!);
          return this.json(res, 200, { organizations: (await __asyncCollections.filter(await store.listOrganizations(), async o => {
            if (o.id === project.organizationId) return false;
            try { await authorize('project:transfer-in', o.id); return true; } catch { return false; }
          })).map(o => ({ id: o.id, name: o.name })) });
        }
        const transfers = new ProjectTransfers(store, {
          principal: actorPrincipal(callerIdentity.actor), authorize,
          workflowClosed: async taskId => {
            try {
              const description = await withTimeout(this.deps.client.workflow.getHandle(taskId).describe(), 5_000);
              return ['COMPLETED', 'FAILED', 'CANCELED', 'TERMINATED', 'TIMED_OUT'].includes(description.status.name);
            } catch (error) {
              if (isWorkflowGone(error)) return true;
              throw new ProjectTransferError('Could not verify task workflows. Retry when the workflow service is available.', 503);
            }
          },
        });
        return this.json(res, 200, method === 'GET' ? await transfers.preview(projectId, destination)
          : await transfers.move(projectId, destination, body.previewId));
      }
      const projMatch = p.match(/^\/api\/projects\/([^/]+)$/);
      if (projMatch) {
        const id = projMatch[1]!;
        if (method === 'GET') return this.json(res, 200, (await store.getProject(id)) ?? null);
        if (method === 'PATCH') {
          const b = await this.body(req);
          try {
            // A project name may be a full sidebar path ("Work/Clients/Site").
            // The store atomically derives folder=Work/Clients and name=Site.
            // Folder-only PATCH remains for API clients that mirror drag moves.
            if (Object.prototype.hasOwnProperty.call(b, 'name') || Object.prototype.hasOwnProperty.call(b, 'folder')) {
              if (Object.prototype.hasOwnProperty.call(b, 'config'))
                throw new Error('update the project name and configuration separately');
              if (Object.prototype.hasOwnProperty.call(b, 'name')) {
                if (typeof b.name !== 'string') throw new Error('project name is required');
                if (Object.prototype.hasOwnProperty.call(b, 'folder'))
                  throw new Error('include the folder in the project name, for example "Work/Project"');
                return this.json(res, 200, (await store.renameProject(id, b.name)));
              }
              return this.json(res, 200, (await store.setProjectFolder(id, String(b.folder ?? ''))));
            }
            const config = normalizeConfig(b.config, false, this.deps.hosted === true);
            const project = (await store.getProject(id));
            if (config.worldProvider && !LOCAL_WORLD_KINDS.includes(config.worldProvider) && project?.organizationId &&
                !(await this.deps.providerConnections?.available(project.organizationId, config.worldProvider))) {
              throw new Error(`${config.worldProvider} is not connected. Connect and verify it in Organization settings first.`);
            }
            if (config.runnerPoolId) {
              const pool = (await store.getRunnerPool(config.runnerPoolId));
              if (!pool || pool.organizationId !== project?.organizationId) throw new Error('runner pool does not belong to this project organization');
              if (config.worldProvider && pool.provider !== config.worldProvider) throw new Error('runner pool provider must match the execution provider');
            }
            return this.json(res, 200, (await store.updateProjectConfig(id, config)));
          } catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
        }
        if (method === 'DELETE') {
          const project = await store.getProject(id);
          if (!project) return this.json(res, 404, { error: 'project not found' });
          if (project.coordinator) return this.json(res, 400, { error: `The ${project.name} project belongs to the organization and cannot be deleted.` });
          // Named, as an organization's deletion is: one confirm() (that Enter
          // accepts) once nearly deleted tavya's own project (#737, #747).
          if (String((await this.body(req))?.confirmName ?? '') !== project.name)
            return this.json(res, 400, { error: `type the project name (${project.name}) to confirm deletion` });
          return this.withDeletionFence([id], undefined, async () => {
            await this.requestGuards.get(req)?.();
            const resources = await this.removeProjectExternalResources(id, 'project deleted');
            await this.deps.api.removeTenantContent({ projectIds: [id] });
            await store.deleteProject(id);
            for (const attachmentId of resources.attachmentIds)
              if (!(await store.attachmentIsScoped(attachmentId))) this.attachments.delete(attachmentId);
            return this.json(res, 200, { deleted: true, projectId: id });
          });
        }
      }
      // Folder headers are projections of project.folder, not separate records.
      // Renaming one therefore rewrites every project in that subtree atomically.
      // The route is anchored to one member project for tenant scoping, then the
      // explicit loop prevents that one grant from conferring write access to
      // sibling projects the caller can only read.
      const projectFolder = p.match(/^\/api\/projects\/([^/]+)\/folder$/);
      if (projectFolder && method === 'PATCH') {
        const b = await this.body(req);
        try {
          const projects = (await store.projectFolderProjects(projectFolder[1]!, b.folder));
          // Browser tokens are minted for the request's anchor project. Resolve
          // the signed-in user's grants independently for each sibling instead
          // of treating that token's scope as the user's full authority. Bearers
          // (including delegated agents) must remain within their minted scope.
          const forbidden = (await __asyncCollections.find(projects, async (project) => {
            if (session.userId && this.deps.authorization)
              return !allows((await this.personCaps(session, project.id, project.organizationId)), 'project:edit');
            return !(await this.authz.check(token, 'project:edit', {
              projectId: project.id,
              organizationId: project.organizationId,
            })).ok;
          }));
          if (forbidden)
            return this.json(res, 403, { error: 'Renaming this folder requires edit access to every project it contains.' });
          return this.json(res, 200, (await store.renameProjectFolder(projectFolder[1]!, b.folder, b.name)));
        } catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
      }
      // Sidebar order. The drop tells us which project the dragged one now sits
      // above (`before`); omitting it means "last". Sending the neighbour rather
      // than an absolute index keeps a drag correct against a list that changed
      // under the user, and the store re-densifies the organization's positions.
      // A drop may also land in a folder: `folder` carries the destination path
      // ('' = top level) so the one gesture persists as one request.
      const projReorder = p.match(/^\/api\/projects\/([^/]+)\/reorder$/);
      if (projReorder && method === 'POST') {
        const b = await this.body(req);
        try {
          return this.json(res, 200, (await store.reorderProject(projReorder[1]!, b.before ?? undefined,
            typeof b.folder === 'string' ? b.folder : undefined)));
        } catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
      }
      // Whether this project's tasks can start: an agent login for each named
      // agent (`agent=<harness>[:<model>[:<effort>]]`, repeatable) and a computer.
      // The computer quote: where a task would run now and what an hour costs (read-only).
      const computerRouteMatch = p.match(/^\/api\/(projects|tasks)\/([^/]+)\/computer-route$/);
      if (computerRouteMatch && method === 'GET') {
        const query = url.searchParams;
        const computer = computerQuery(query);
        return this.json(res, 200, computerRouteMatch[1] === 'projects'
          ? await api.computerRoute(token, computerRouteMatch[2]!, computer)
          : await api.taskComputerRoute(token, computerRouteMatch[2]!, computer));
      }
      const computerPriceMatch = p.match(/^\/api\/tasks\/([^/]+)\/computer-price$/);
      if (computerPriceMatch && method === 'POST') {
        const b = (await this.body(req)) as { maxPriceMicrosPerHour?: unknown };
        const value = b.maxPriceMicrosPerHour;
        return this.json(res, 200, await api.setComputerPrice(token, computerPriceMatch[1]!, value === null ? null : Number(value)));
      }
      const projectReadinessMatch = p.match(/^\/api\/projects\/([^/]+)\/readiness$/);
      if (projectReadinessMatch && method === 'GET') {
        const project = (await store.getProject(projectReadinessMatch[1]!));
        if (!project) return this.json(res, 404, { error: 'no project' });
        const agents = url.searchParams.getAll('agent').slice(0, 8).map((value) => {
          const at = value.indexOf(':');
          if (at < 0) return { provider: value };
          // A trailing effort name is the effort; model ids' own suffixes (`:free`) are not efforts.
          const [, model, effort] = value.slice(at + 1).match(/^(.*?)(?::(low|medium|high|xhigh|max))?$/)!;
          return { provider: value.slice(0, at), ...(model ? { model } : {}), ...(effort ? { effort: effort as Effort } : {}) };
        }).filter((agent): agent is { provider: Provider; model?: string; effort?: Effort } => isAgentProvider(agent.provider));
        return this.json(res, 200, (await projectReadiness(this.readinessDeps(),
          { organizationId: project.organizationId ?? 'org_personal', projectId: project.id }, agents,
          { computerless: url.searchParams.get('computer') === 'none' })));
      }
      const projectExecution = p.match(/^\/api\/projects\/([^/]+)\/execution-policy$/);
      if (projectExecution) {
        const project = (await store.getProject(projectExecution[1]!));
        if (!project) return this.json(res, 404, { error: 'no project' });
        if (method === 'GET') return this.json(res, 200, {
          override: pickExecutionConfig(project.config),
          organization: (await store.getOrganizationExecutionPolicy(project.organizationId!)),
          effective: pickExecutionConfig((await store.effectiveProjectConfig(project))),
        });
        if (method === 'PUT') {
          const b = await this.body(req);
          const override = b.override && typeof b.override === 'object' ? b.override : {};
          try {
            const candidate = { ...project, config: applyExecutionOverride(project.config, override) };
            const effective = (await store.effectiveProjectConfig(candidate));
            if (effective.worldProvider && !LOCAL_WORLD_KINDS.includes(effective.worldProvider)
              && !(await this.deps.providerConnections?.available(project.organizationId!, effective.worldProvider)))
              throw new Error(`${effective.worldProvider} is not connected and verified in Organization settings`);
            if (override.resources && typeof override.resources === 'object')
              (await this.deps.providerConnections?.assertFits?.(project.organizationId!, effective.worldProvider, machineShape({ resources: override.resources })));
            if (effective.runnerPoolId) {
              const pool = (await store.getRunnerPool(effective.runnerPoolId));
              if (!pool || pool.organizationId !== project.organizationId) throw new Error('runner pool does not belong to this organization');
              if (pool.provider !== effective.worldProvider) throw new Error('runner pool provider must match the execution provider');
            }
            const saved = (await store.setProjectExecutionPolicy(project.id, override));
            return this.json(res, 200, { override: pickExecutionConfig(saved.config), organization: (await store.getOrganizationExecutionPolicy(project.organizationId!)), effective: pickExecutionConfig(effective) });
          } catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
        }
      }
      // Product-facing secret view over typed resource attachments. Values are
      // write-only; .env example files provide lazy suggestions.
      const projectSecrets = p.match(/^\/api\/projects\/([^/]+)\/secrets(?:\/([^/]+))?$/);
      if (projectSecrets && ['GET', 'POST', 'DELETE'].includes(method)) {
        const project = (await store.getProject(projectSecrets[1]!));
        if (!project?.organizationId) return this.json(res, 404, { error: 'project not found' });
        if (!this.deps.broker || !this.deps.resources)
          return this.json(res, 503, { error: 'project resources are unavailable' });
        const resources = (await store.listResourceAttachments(project.id, true))
          .filter((resource) => resource.driver === 'secret@1' && !stagedResourceCandidate(resource));
        const encodedName = projectSecrets[2] ? decodeURIComponent(projectSecrets[2]) : undefined;
        if (method === 'GET' && !encodedName) {
          const repositories = await projectRepositoryNames(project, store);
          const declared = (name: string, repository: string) => resources.some((resource) => resource.target.kind === 'environment'
            && resource.target.name === name && (!resource.target.dotenv
              || anchorLocation(resource.target.dotenv, repositories).repository === repository));
          // Suggestions are a convenience: GitHub being unreachable must not hide the secrets.
          const suggested = (await discoverEnvironmentNames(project, store, this.deps.githubApp).catch(() => []))
            .filter(({ name, repository }) => !declared(name, repository));
          return this.json(res, 200, { secrets: resources.map((resource) => ({
            ...redactResource(resource), ...secretDestination(resource.target),
          })), repositories, suggested, suggestions: [...new Set(suggested.map(({ name }) => name))].sort() });
        }
        if (method === 'POST' && !encodedName) {
          const body = await this.body(req);
          const repositories = await projectRepositoryNames(project, store);
          let entries: SecretEntry[];
          try { entries = secretEntries(body, repositories); }
          catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
          if (!entries.length) return this.json(res, 400, { error: 'name/value or pasted env required' });
          try {
            const { saved, kept } = await this.saveSecretEntries(project, resources, entries, repositories,
              { overwrite: body.overwrite !== false, discovered: typeof body.env === 'string' });
            return this.json(res, 200, { imported: saved.map(redactResource), secrets: saved.map(redactResource), kept });
          } catch (error) {
            return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) });
          }
        }
        if (method === 'DELETE' && encodedName) {
          const resource = resources.find((candidate) => candidate.id === encodedName || candidate.name === encodedName
            || (candidate.target.kind === 'environment' && candidate.target.name === encodedName));
          if (!resource) return this.json(res, 404, { error: 'secret not found' });
          await this.deps.resources.deleteAttachment(resource.id);
          return this.json(res, 200, { deleted: true });
        }
      }

      // Environment recipe, repo-derived proposal, and immutable provider build.
      const projectEnvironment = p.match(/^\/api\/projects\/([^/]+)\/environment(?:\/(proposal|build(?:\/recover)?))?$/);
      if (projectEnvironment && ['GET', 'PUT', 'POST'].includes(method)) {
        const project = (await store.getProject(projectEnvironment[1]!));
        if (!project?.organizationId) return this.json(res, 404, { error: 'project not found' });
        const buildScope = { organizationId: project.organizationId,
          transferGeneration: (await store.kvGet(`project-transfer-current:${project.id}`)) ?? '' };
        const { ProjectEnvironment, proposeEnvironment, beginEnvironmentBuild, finishEnvironmentBuild,
          recoverEnvironmentBuild, environmentBuildRevision, environmentBuildIsActive, recordEnvironmentBuilder,
        } = await import('../store/project-environment.js');
        const environments = new ProjectEnvironment(store);
        const sub = projectEnvironment[2];
        try {
          if (method === 'GET' && !sub) {
            const spec = (await environments.spec(project.id));
            const repositories = await projectRepositoryNames(project, store);
            const { environmentBase } = await import('../world/project-runtime.js');
            const bases = new Map<string, string | undefined>();
            const builds = [];
            for (const build of (await environments.builds(project.id))) {
              if (!bases.has(build.provider)) bases.set(build.provider, await environmentBase(store, project.id, build.provider));
              const base = bases.get(build.provider);
              // Worlds skip a build made on another template (selectProjectEnvironment).
              builds.push({ ...build, recoveryRevision: environmentBuildRevision(build),
                ...(base !== undefined && build.base !== base ? { stale: true } : {}) });
            }
            return this.json(res, 200, { spec: spec ?? null, repositories,
              digest: spec ? environments.digest(spec) : null, builds });
          }
          if (method === 'PUT' && !sub) {
            const body = await this.body(req);
            const list = (value: unknown) => Array.isArray(value) ? value.map(String)
              : typeof value === 'string' ? value.split('\n') : [];
            const spec = (await environments.setSpec(project.id, { image: body.image ? String(body.image) : undefined,
              setup: list(body.setup), install: body.install && typeof body.install === 'object' && !Array.isArray(body.install)
                ? Object.fromEntries(Object.entries(body.install).map(([name, commands]) => [name, list(commands)])) : undefined,
              boot: list(body.boot), includeDocker: Boolean(body.includeDocker) }));
            return this.json(res, 200, { spec, digest: environments.digest(spec) });
          }
          if (method === 'GET' && sub === 'proposal') {
            const repos = await projectRepositoryFiles(project, store, this.deps.githubApp);
            const { ProjectServices } = await import('../store/project-services.js');
            return this.json(res, 200, await proposeEnvironment(repos, {
              hasPerWorldServices: (await new ProjectServices(store).list(project.id))
                .some((service) => service.kind === 'per-world'),
            }));
          }
          if (method === 'POST' && sub === 'build/recover') {
            const body = await this.body(req);
            if (typeof body.provider !== 'string' || typeof body.digest !== 'string' || typeof body.revision !== 'string'
              || typeof body.cleanupNote !== 'string') return this.json(res, 400, { error: 'Inspect the build and confirm provider cleanup before recovering it.' });
            await recoverEnvironmentBuild(store, project.id, buildScope, body, actorPrincipal(callerIdentity.actor));
            return this.json(res, 200, { recovered: true });
          }
          if (method === 'POST' && sub === 'build') {
            const spec = (await environments.spec(project.id));
            if (!spec) return this.json(res, 400, { error: 'accept or configure an environment proposal first' });
            const body = await this.body(req);
            const executionConfig = (await store.effectiveProjectConfig(project));
            let provider = String(body.provider ?? executionConfig.worldProvider ?? 'worktree');
            // "Any": build for the computer it tries first among those that
            // bake environments (E2B, Daytona); a VM world runs setup live.
            if (provider === 'any') {
              const reach = (await this.deps.providerConnections?.reachable(project.organizationId ?? 'org_personal')) ?? [];
              const ordered = [...reach].sort((a, b) => Number(!!a.managed) - Number(!!b.managed));
              const chosen = ordered.find((view) => view.features.environmentBuilds) ?? ordered[0];
              if (!chosen) return this.json(res, 400, { error: 'connect a computer in Settings → Computers first' });
              provider = chosen.provider;
            }
            const digest = environments.digest(spec);
            const connection = ['e2b', 'daytona'].includes(provider)
              ? (await this.deps.providerConnections?.resolve(project.organizationId, provider)) : undefined;
            const { buildEnvironment } = await import('../world/environment-build.js');
            const attempt = await beginEnvironmentBuild(store, project.id, buildScope, provider, digest);
            void buildEnvironment({ provider, projectId: project.id, digest, spec, buildId: attempt.buildId,
              resources: (await store.effectiveProjectConfig(project)).resources,
              onBuilderCreated: id => recordEnvironmentBuilder(store, attempt, id),
              assertActive: async () => { if (!await environmentBuildIsActive(store, attempt)) throw new Error('Environment build was invalidated.'); },
              ...(connection ? { connection: { apiKey: connection.apiKey,
                apiUrl: (connection.config as any)?.apiUrl, target: (connection.config as any)?.target,
                template: (connection.config as any)?.template } } : {}) })
              .then((result) => finishEnvironmentBuild(store, attempt, { ref: result.ref, ...(result.base ? { base: result.base } : {}), status: 'ready' }),
                (error) => finishEnvironmentBuild(store, attempt,
                  { status: 'failed', error: String(error instanceof Error ? error.message : error).slice(0, 800) }))
              .catch(error => console.error('Failed to persist environment build completion', error));
            return this.json(res, 202, { building: { provider, digest } });
          }
        } catch (error) {
          return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }

      // Service recipes. Per-world services consume Task 253 resources as
      // optional read-only seeds; they never introduce a parallel object store.
      const projectServices = p.match(/^\/api\/projects\/([^/]+)\/services(?:\/(compose-import))?$/);
      if (projectServices && ['GET', 'POST', 'DELETE'].includes(method)) {
        const project = (await store.getProject(projectServices[1]!));
        if (!project) return this.json(res, 404, { error: 'project not found' });
        const { ProjectServices, composeServiceProposals } = await import('../store/project-services.js');
        const services = new ProjectServices(store);
        try {
          if (method === 'GET' && projectServices[2] === 'compose-import') {
            const { localRepositoryFiles, readDevcontainer } = await import('../store/project-environment.js');
            const proposals = [];
            for (const dir of projectRepositoryDirectories(project)) {
              const devcontainer = await readDevcontainer(localRepositoryFiles(dir, path.basename(dir)));
              const candidates = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml',
                ...(devcontainer?.composeFiles ?? []),
                '.devcontainer/docker-compose.yml', '.devcontainer/docker-compose.yaml'];
              for (const candidate of candidates) {
                const filename = path.join(dir, candidate);
                if (!fs.existsSync(filename)) continue;
                proposals.push(...composeServiceProposals(fs.readFileSync(filename, 'utf8')));
                break;
              }
            }
            const existing = new Set((await services.list(project.id)).map((service) => service.name));
            return this.json(res, 200, { proposals: proposals.filter((service) => !existing.has(service.name)) });
          }
          if (method === 'GET') return this.json(res, 200, { services: (await services.list(project.id)) });
          if (method === 'POST' && !projectServices[2]) {
            const body = await this.body(req);
            if (body.seedResourceId) {
              const resource = (await store.getResourceAttachment(String(body.seedResourceId)));
              if (!resource || resource.projectId !== project.id || !resource.enabled
                || stagedResourceCandidate(resource) || resource.target.kind !== 'path')
                return this.json(res, 400, { error: 'seed resource must be a path resource in this project' });
            }
            if (body.connectionResourceId) {
              const resource = (await store.getResourceAttachment(String(body.connectionResourceId)));
              if (!resource || resource.projectId !== project.id || !resource.enabled
                || stagedResourceCandidate(resource) || !credentialResource(resource))
                return this.json(res, 400, { error: 'connection resource must be a secret/service attachment in this project' });
            }
            return this.json(res, 200, { service: (await services.save(project.id, body as any)) });
          }
          if (method === 'DELETE') {
            const name = url.searchParams.get('name');
            if (!name) return this.json(res, 400, { error: 'name required' });
            (await services.delete(project.id, name));
            return this.json(res, 200, { deleted: true });
          }
        } catch (error) {
          return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }

      const projectResources = p.match(/^\/api\/projects\/([^/]+)\/resources$/);
      if (projectResources) {
        const project = (await store.getProject(projectResources[1]!));
        if (!project?.organizationId) return this.json(res, 404, { error: 'project not found' });
        if (!this.deps.resources) return this.json(res, 503, { error: 'project resources are unavailable' });
        if (method === 'GET') return this.json(res, 200, (await __asyncCollections.map((await store.listResourceAttachments(project.id, true))
          .filter((resource) => !stagedResourceCandidate(resource)), async (resource) => ({
          ...redactResource(resource),
          revision: resource.currentRevisionId ? redactResourceRevision((await store.getResourceRevision(resource.currentRevisionId))) : undefined,
        }))));
        if (method === 'POST') {
          const b = await this.body(req);
          const id = newId('resource');
          const driver = String(b.driver ?? 'volume@1');
          const secret = typeof b.secret === 'string' ? b.secret : undefined;
          const credentialHandles: string[] = [];
          if (credentialResource(driver)) {
            if (!secret) return this.json(res, 400, { error: 'secret value is required for this resource driver' });
            if (!this.deps.broker) return this.json(res, 503, { error: 'credential broker is unavailable' });
            const handle = resourceSecretHandle(id);
            (await this.deps.broker.registerHandle(handle, secret, organizationScope(project.organizationId)));
            credentialHandles.push(handle);
          }
          try {
            const resource = (await store.createResourceAttachment({ id, organizationId: project.organizationId,
              projectId: project.id, name: String(b.name ?? 'Resource'), driver,
              target: normalizeResourceTarget(b.target, driver, String(b.name ?? 'resource')),
              access: b.access === 'write' ? 'write' : 'read', isolation: b.isolation === 'shared' ? 'shared' : 'fork',
              source: b.source && typeof b.source === 'object' ? b.source : {}, credentialHandles,
              storageLocationId: isSnapshotResourceDriver(driver)
                ? (await this.deps.resources.storageLocationFor(project.organizationId, b.storageLocationId == null ? undefined : String(b.storageLocationId)))
                : undefined,
              publish: b.publish === 'review' ? 'review' : 'discard', ...(b.onDemand ? { onDemand: true } : {}) }));
            let revision;
            if (isSnapshotResourceDriver(driver)) {
              if (typeof b.sourcePath === 'string') {
                // A host filesystem path only means something when the browser and
                // the host are the same machine. Gating on `hosted` alone let a
                // remote caller on a public self-host import `/etc` or `~/.ssh`
                // and download it back as a resource revision.
                if (!this.hostLocal) throw new Error(`resource imports must upload bytes; a browser-local path is not available unless ${(await this.siteName)} runs on your machine`);
                revision = await this.deps.resources.importDirectory(resource.id, expandPath(b.sourcePath));
              } else if (Array.isArray(b.files)) {
                revision = await this.deps.resources.importFiles(resource.id, decodeResourceFiles(b.files));
              }
            }
            (await store.appendAudit({ principalId: actorPrincipal(callerIdentity.actor),
              action: 'resource:create', scopeKey: `project:${project.id}`, detail: { resourceId: resource.id, driver } }));
            return this.json(res, 200, { ...redactResource((await store.getResourceAttachment(resource.id))!),
              revision: redactResourceRevision(revision) });
          } catch (error) {
            for (const handle of credentialHandles) (await this.deps.broker?.deleteHandle(handle));
            (await store.deleteResourceAttachment(id));
            return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) });
          }
        }
      }
      const copyGlobsMigration = p.match(/^\/api\/projects\/([^/]+)\/resources\/import-copyglobs$/);
      if (copyGlobsMigration && method === 'POST') {
        const project = (await store.getProject(copyGlobsMigration[1]!));
        if (!project?.organizationId) return this.json(res, 404, { error: 'project not found' });
        // `hostLocal`, not `hosted` — the same gate as the scan/import routes above,
        // and for the same reason: this walks the HOST filesystem
        // (ProjectResourceService.migrateCopyGlobs readdir/reads the project's repo
        // roots) and turns what it finds into resources that materialize into the
        // task world, where the caller can read them from a terminal. `hosted` and
        // `hostLocal` are orthogonal, so a self-host on a public URL
        // (`hosted:false, hostLocal:false`) was serving this to remote callers.
        // The console already hides it on `hostLocal()`; this was the missing half.
        if (!this.hostLocal) return this.json(res, 400,
          { error: 'copyGlobs migration requires access to the project’s local or managed checkout' });
        if (!this.deps.resources) return this.json(res, 503, { error: 'project resources are unavailable' });
        try {
          return this.json(res, 200, await this.deps.resources.migrateCopyGlobs(project));
        } catch (error) {
          return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      const resourceVerification = p.match(/^\/api\/projects\/([^/]+)\/resources\/([^/]+)\/revisions\/([^/]+)\/verify$/);
      if (resourceVerification && method === 'GET') {
        // The common request gate requires project:settings:read in the URL's project scope.
        if (!this.deps.resources) return this.json(res, 503, { error: 'project resources are unavailable' });
        const [, projectId, resourceId, revisionId] = resourceVerification;
        const resource = (await store.getResourceAttachment(resourceId!));
        const revision = (await store.getResourceRevision(revisionId!));
        const project = (await store.getProject(projectId!));
        // Use canonical ownership here, regardless of optional scope query parameters.
        if (project && !(await this.authz.check(token, 'project:settings:read',
          { projectId: project.id, organizationId: project.organizationId })).ok)
          return this.json(res, 403, { error: 'forbidden' });
        if (!project || !resource || resource.projectId !== project.id
          || resource.organizationId !== project.organizationId || !revision || revision.attachmentId !== resource.id)
          return this.json(res, 404, { error: 'resource revision not found' });
        if (stagedResourceCandidate(resource)) return this.json(res, 409,
          { error: 'this staged resource must be adopted or discarded from its task Review' });
        const offset = Number(url.searchParams.get('offset') ?? 0);
        const limit = Number(url.searchParams.get('limit') ?? 100);
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
          return this.json(res, 400, { error: 'offset must be a nonnegative integer; limit must be 1–1000' });
        res.setHeader('Cache-Control', 'no-store');
        try {
          return this.json(res, 200, await this.deps.resources.verifyRevision(projectId!, resourceId!, revisionId!, offset, limit));
        } catch {
          return this.json(res, 422, { error: 'resource revision verification is unsupported or unavailable' });
        }
      }
      const projectResource = p.match(/^\/api\/projects\/([^/]+)\/resources\/(?!scan$)([^/]+)$/);
      if (projectResource) {
        const resource = (await store.getResourceAttachment(projectResource[2]!));
        if (!resource || resource.projectId !== projectResource[1]) return this.json(res, 404, { error: 'resource not found' });
        if (stagedResourceCandidate(resource)) return this.json(res, 409,
          { error: 'this staged resource must be adopted or discarded from its task Review' });
        if (method === 'GET') return this.json(res, 200, { ...redactResource(resource),
          revisions: (await store.listResourceRevisions(resource.id)).map(redactResourceRevision) });
        if (method === 'PATCH') {
          const b = await this.body(req);
          // The server alone decides which vault handles a resource uses, since
          // the resource grants itself their use (AU-40).
          if (b.credentialHandles !== undefined)
            return this.json(res, 400, { error: 'a resource\'s credential is set by sending its secret, not a vault handle' });
          try {
            let secretUpdate: { handle: string; value: string } | undefined;
            let source = b.source && typeof b.source === 'object' ? withReservedSource(b.source, resource.source) : undefined;
            if (typeof b.secret === 'string') {
              if (!this.deps.broker) throw new Error('credential broker is unavailable');
              // A new value becomes the resource's own secret, never the handle
              // it names: that may be a vault item's or someone else's.
              const handle = resourceSecretHandle(resource.id);
              b.credentialHandles = [handle];
              source = withoutVaultProjection(source ?? resource.source);
              secretUpdate = { handle, value: b.secret };
            }
            const next = (await store.updateResourceAttachment(resource.id, {
              ...(b.name !== undefined ? { name: String(b.name) } : {}),
              ...(b.target !== undefined ? { target: normalizeResourceTarget(b.target, resource.driver, resource.name) } : {}),
              ...(b.access !== undefined ? { access: b.access } : {}), ...(b.isolation !== undefined ? { isolation: b.isolation } : {}),
              ...(b.publish !== undefined ? { publish: b.publish } : {}), ...(b.enabled !== undefined ? { enabled: Boolean(b.enabled) } : {}),
              ...(b.onDemand !== undefined ? { onDemand: Boolean(b.onDemand) } : {}),
              ...(source ? { source } : {}),
              ...(b.storageLocationId !== undefined && isSnapshotResourceDriver(resource.driver)
                ? { storageLocationId: (await this.deps.resources?.storageLocationFor(resource.organizationId, String(b.storageLocationId))) }
                : {}),
              ...(b.credentialHandles ? { credentialHandles: b.credentialHandles } : {}),
            }));
            if (secretUpdate) (await this.deps.broker!.registerHandle(secretUpdate.handle, secretUpdate.value, organizationScope(resource.organizationId)));
            return this.json(res, 200, redactResource(next));
          } catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
        }
        if (method === 'DELETE') {
          await this.deps.resources?.deleteAttachment(resource.id);
          if (!this.deps.resources) {
            if (resource.credentialHandles.includes(resourceSecretHandle(resource.id)))
              (await this.deps.broker?.deleteHandle(resourceSecretHandle(resource.id)));
            (await store.deleteResourceAttachment(resource.id));
          }
          return this.json(res, 200, { deleted: true, resourceId: resource.id });
        }
      }
      const projectResourceScan = p.match(/^\/api\/projects\/([^/]+)\/resources\/scan$/);
      if (projectResourceScan && method === 'GET') {
        const project = (await store.getProject(projectResourceScan[1]!));
        if (!project) return this.json(res, 404, { error: 'project not found' });
        // `hosted` and `hostLocal` are orthogonal: a self-host served on a public
        // URL is `hosted:false, hostLocal:false`. This route reads the HOST
        // filesystem, and the console hides it on `hostLocal()` — gate the server
        // on the same predicate, or a remote user still gets the host's file tree.
        if (!this.hostLocal) return this.json(res, 200, { proposals: [], unavailable: project.config.repos ?? [],
          note: `${(await this.siteName)} is not running on your machine, so it cannot see this workstation’s ignored files. Choose files or use the uploader.` });
        return this.json(res, 200, await scanProjectResources(project));
      }
      const resourceUploadCreate = p.match(/^\/api\/projects\/([^/]+)\/resources\/([^/]+)\/uploads$/);
      if (resourceUploadCreate && method === 'POST') {
        const resource = (await store.getResourceAttachment(resourceUploadCreate[2]!));
        if (!resource || resource.projectId !== resourceUploadCreate[1]) return this.json(res, 404, { error: 'resource not found' });
        if (stagedResourceCandidate(resource)) return this.json(res, 409,
          { error: 'staged resource candidates cannot be modified before Review' });
        if (!isSnapshotResourceDriver(resource.driver) || !this.deps.objects || !this.deps.resources)
          return this.json(res, 400, { error: 'resumable uploads require a snapshot resource and object store' });
        await cleanupExpiredResourceUploads(store, this.deps.resources, this.deps.objects);
        const id = newId('resource-upload');
        const storageLocationId = (await this.deps.resources.storageLocationFor(resource.organizationId, resource.storageLocationId));
        const upload: ResourceUploadSession = { id, organizationId: resource.organizationId, projectId: resource.projectId,
          attachmentId: resource.id, storageLocationId, files: {}, bytes: 0, createdAt: Date.now(), expiresAt: Date.now() + 24 * 60 * 60_000 };
        (await store.kvSet(resourceUploadKey(id), JSON.stringify(upload)));
        if (storageLocationId) (await this.deps.resources.storageLocationService()
          ?.reserveUpload(id, resource.organizationId, storageLocationId, 0, upload.expiresAt));
        return this.json(res, 200, { id, partBytes: RESOURCE_UPLOAD_PART_BYTES, expiresAt: upload.expiresAt });
      }
      const resourceUpload = p.match(/^\/api\/resource-uploads\/([^/]+)$/);
      if (resourceUpload) {
        const upload = (await resourceUploadSession(store, resourceUpload[1]!));
        if (!upload || upload.projectId !== url.searchParams.get('projectId')) return this.json(res, 404, { error: 'resource upload not found' });
        if (!this.deps.resources) return this.json(res, 503, { error: 'resource upload services unavailable' });
        const attachment = (await store.getResourceAttachment(upload.attachmentId));
        if (!attachment || attachment.organizationId !== upload.organizationId) return this.json(res, 410, { error: 'resource upload target no longer exists' });
        const uploadObjects = (await this.deps.resources.objectStoreFor({ ...attachment, storageLocationId: upload.storageLocationId }));
        if (upload.expiresAt < Date.now()) {
          await discardResourceUpload(store, upload, uploadObjects, this.deps.resources.storageLocationService());
          return this.json(res, 410, { error: 'resource upload expired' });
        }
        if (method === 'PUT') {
          const relative = String(url.searchParams.get('path') ?? '');
          const part = Number(url.searchParams.get('part'));
          if (!safeUploadPath(relative) || !Number.isInteger(part) || part < 0) return this.json(res, 400, { error: 'invalid upload path or part' });
          const data = await this.rawBody(req, RESOURCE_UPLOAD_PART_BYTES);
          // A zero-byte first part represents an empty file.
          if (!data.length && part !== 0) return this.json(res, 400, { error: 'empty upload part' });
          const record = upload.files[relative] ?? { parts: [], bytes: 0 };
          if (part !== record.parts.length) return this.json(res, 409, { error: `expected part ${record.parts.length}` });
          const objectKey = resourceUploadObjectKey(upload, relative, part);
          const previousBytes = upload.bytes;
          try {
            if (upload.storageLocationId) (await this.deps.resources.storageLocationService()
              ?.reserveUpload(upload.id, upload.organizationId, upload.storageLocationId,
                previousBytes + data.length, upload.expiresAt));
            await uploadObjects.put(objectKey, data);
          }
          catch (error) {
            if (upload.storageLocationId) (await this.deps.resources.storageLocationService()
              ?.reserveUpload(upload.id, upload.organizationId, upload.storageLocationId, previousBytes, upload.expiresAt));
            const message = error instanceof Error ? error.message : String(error);
            return this.json(res, /quota exceeded/i.test(message) ? 413 : 502, { error: message });
          }
          record.parts.push({ objectKey, bytes: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') });
          record.bytes += data.length; upload.bytes += data.length; upload.files[relative] = record;
          (await store.kvSet(resourceUploadKey(upload.id), JSON.stringify(upload)));
          return this.json(res, 200, { path: relative, part, bytes: data.length, totalBytes: upload.bytes });
        }
        if (method === 'POST') {
          try {
            if (!Object.keys(upload.files).length) throw new Error('upload has no files');
            const revision = await this.deps.resources.importFiles(upload.attachmentId,
              Object.entries(upload.files).map(([relative, record]) => ({ path: relative, bytes: record.bytes,
                data: uploadedFileChunks(uploadObjects, record.parts) })));
            await Promise.allSettled(Object.values(upload.files).flatMap((record) => record.parts)
              .map((part) => uploadObjects.delete(part.objectKey)));
            (await store.kvDelete(resourceUploadKey(upload.id)));
            (await this.deps.resources.storageLocationService()?.releaseUpload(upload.id));
            return this.json(res, 200, redactResourceRevision(revision));
          } catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
        }
        if (method === 'DELETE') {
          await discardResourceUpload(store, upload, uploadObjects, this.deps.resources.storageLocationService());
          return this.json(res, 200, { deleted: true });
        }
      }
      const resourceImport = p.match(/^\/api\/projects\/([^/]+)\/resources\/([^/]+)\/import$/);
      if (resourceImport && method === 'POST') {
        const resource = (await store.getResourceAttachment(resourceImport[2]!));
        if (!resource || resource.projectId !== resourceImport[1]) return this.json(res, 404, { error: 'resource not found' });
        if (stagedResourceCandidate(resource)) return this.json(res, 409,
          { error: 'staged resource candidates cannot be modified before Review' });
        if (!this.deps.resources) return this.json(res, 503, { error: 'project resources are unavailable' });
        const b = await this.body(req);
        try {
          const revision = typeof b.sourcePath === 'string'
            // Same host-filesystem gate as the create path above: `hostLocal`,
            // not `hosted`.
            ? !this.hostLocal ? (await (async () => { throw new Error(`imports require uploaded files unless ${(await this.siteName)} runs on your machine`); })())
              : await this.deps.resources.importDirectory(resource.id, expandPath(b.sourcePath))
            : await this.deps.resources.importFiles(resource.id, decodeResourceFiles(b.files));
          return this.json(res, 200, redactResourceRevision(revision));
        } catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
      }
      const taskResources = p.match(/^\/api\/tasks\/([^/]+)\/resources$/);
      if (taskResources && method === 'GET') {
        const task = (await store.getTask(taskResources[1]!));
        if (!task || !this.deps.resources) return this.json(res, task ? 503 : 404, { error: task ? 'project resources are unavailable' : 'task not found' });
        const summaries = [];
        const review = await store.resourceReview(task.id);
        const candidates = (await store.listResourceCandidates(task.id));
        // Only what Review decides on: resources whose files this task changed
        // (and any that could not be compared). `summary=metadata` is what the
        // task's world held when last saved; without it, it is inspected now.
        if (url.searchParams.get('summary') === 'metadata') {
          for (const { resource, ...changes } of await this.deps.resources.reviewChanges(task.id))
            summaries.push({ resource: redactResource(resource), ...changes,
              ...(changes.summary || changes.error ? {} : { pendingInspection: true }) });
        } else {
          const proposed = new Set(candidates.map((candidate) => candidate.attachmentId));
          for (const resource of (await store.listResourceAttachments(task.projectId))) {
            if (proposed.has(resource.id) || !reviewedResource(resource)) continue;
            try {
              const summary = await this.deps.resources.summarize(task.id, resource.id);
              if (changesToPublish(summary)) summaries.push({ resource: redactResource(resource), summary });
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              summaries.push(message.includes('no active lease')
                ? { resource: redactResource(resource), discarded: true }
                : { resource: redactResource(resource), error: message });
            }
          }
        }
        for (const candidate of candidates) {
          const resource = (await store.getResourceAttachment(candidate.attachmentId));
          summaries.push({ candidate,
            ...(resource ? { resource: redactResource(resource), revision: resource.currentRevisionId
              ? redactResourceRevision((await store.getResourceRevision(resource.currentRevisionId))) : undefined }
              : { resource: { id: candidate.attachmentId, name: 'Resource candidate' } }) });
        }
        return this.json(res, 200, summaries.map((item) => ({ ...item,
          excluded: review.excluded.includes(item.resource.id), automaticReview: !!review.reviewId, selectionFrozen: review.frozen })));
      }
      const taskResourceInventory = p.match(/^\/api\/tasks\/([^/]+)\/resources\/inventory$/);
      if (taskResourceInventory && method === 'GET') {
        if (!this.deps.resources) return this.json(res, 503, { error: 'project resources are unavailable' });
        try { return this.json(res, 200, await this.deps.resources.ignoredInventory(taskResourceInventory[1]!, 100, undefined, { wake: false })); }
        catch (error) {
          const checkpointed = (await store.latestWorldCheckpoint(taskResourceInventory[1]!))?.ignored;
          if (checkpointed) return this.json(res, 200, checkpointed);
          // A parked world was checkpointed as it parked; one with nothing ignored records none.
          if (error instanceof WorldNotRunningError) return this.json(res, 200, { entries: [], truncated: false });
          return this.json(res, 409, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      const taskResourceSelection = p.match(/^\/api\/tasks\/([^/]+)\/resources\/([^/]+)\/selection$/);
      if (taskResourceSelection && method === 'PUT') {
        if (!this.deps.resources) return this.json(res, 503, { error: 'project resources are unavailable' });
        const body = await this.body(req);
        if (typeof body.excluded !== 'boolean') return this.json(res, 400, { error: 'excluded must be a boolean' });
        const task = await store.getTask(taskResourceSelection[1]!);
        if (task?.lastView?.stage !== 'review' || task.lastView.state?.applyingResources)
          return this.json(res, 409, { error: 'resource choices can only be changed before Review is confirmed' });
        if (!(await store.resourceReview(task.id)).reviewId) return this.json(res, 409, { error: 'this historical review requires an explicit Adopt or Discard decision' });
        try { return this.json(res, 200, await this.deps.resources.setReviewExcluded(task.id, taskResourceSelection[2]!, body.excluded)); }
        catch (error) { return this.json(res, 409, { error: error instanceof Error ? error.message : String(error) }); }
      }
      const taskResourcePromote = p.match(/^\/api\/tasks\/([^/]+)\/resources\/([^/]+)\/promote$/);
      if (taskResourcePromote && method === 'POST') {
        if (!this.deps.resources) return this.json(res, 503, { error: 'project resources are unavailable' });
        try {
          const promoted = await this.deps.resources.promote(taskResourcePromote[1]!, taskResourcePromote[2]!);
          return this.json(res, 200, { ...promoted, attachment: redactResource(promoted.attachment),
            revision: redactResourceRevision(promoted.revision) });
        }
        catch (error) { return this.json(res, 409, { error: error instanceof Error ? error.message : String(error) }); }
      }
      const taskResourceDiscard = p.match(/^\/api\/tasks\/([^/]+)\/resources\/([^/]+)\/discard$/);
      if (taskResourceDiscard && method === 'POST') {
        if (!this.deps.resources) return this.json(res, 503, { error: 'project resources are unavailable' });
        try {
          await this.deps.resources.discard(taskResourceDiscard[1]!, taskResourceDiscard[2]!);
          return this.json(res, 200, { discarded: true });
        } catch (error) { return this.json(res, 409, { error: error instanceof Error ? error.message : String(error) }); }
      }
      const taskResourceCandidate = p.match(/^\/api\/tasks\/([^/]+)\/resource-candidates\/([^/]+)\/(adopt|discard)$/);
      if (taskResourceCandidate && method === 'POST') {
        try {
          const result = taskResourceCandidate[3] === 'adopt'
            ? await api.adoptProjectResource(token, taskResourceCandidate[1]!, taskResourceCandidate[2]!)
            : await api.discardProjectResource(token, taskResourceCandidate[1]!, taskResourceCandidate[2]!);
          return this.json(res, 200, result);
        } catch (error) { return this.json(res, errorStatus(error, 409),
          { error: error instanceof Error ? error.message : String(error) }); }
      }
      const projectMembers = p.match(/^\/api\/projects\/([^/]+)\/members$/);
      if (projectMembers) {
        const projectId = projectMembers[1]!;
        if (method === 'GET') return this.json(res, 200, (await __asyncCollections.map((await store.listProjectMemberships(projectId)), async (membership) => {
          if (membership.principal.kind !== 'user') return { ...membership,
            profileId: (await this.deps.authorization?.profile(membership.role, projectId))?.id
              ?? (membership.role === 'owner' || membership.role === 'admin' ? 'maintainer' : 'developer') };
          const grant = (await this.deps.authorization?.grants(`user:${membership.principal.userId}`))?.find((candidate) => candidate.scopeKey === `project:${projectId}`);
          return { ...membership, profileId: grant?.profileId ?? (membership.role === 'owner' || membership.role === 'admin' ? 'maintainer' : 'developer'), protectedOwner: membership.role === 'owner' };
        })));
        if (method === 'POST') {
          const b = await this.body(req);
          const project = (await store.getProject(projectId));
          if (!project?.organizationId) return this.json(res, 404, { error: 'project organization not found' });
          const principal = projectPrincipalFromBody(b.principal, project.organizationId);
          const profileId = String(b.profileId ?? 'developer');
          if (!['viewer', 'developer', 'maintainer'].includes(profileId)
            && !(await store.getAuthorizationProfile(`organization:${project.organizationId}`, profileId)))
            return this.json(res, 400, { error: 'choose a project authorization role' });
          (await this.deps.authorization?.assertCanGrantSelection(actorPrincipal(callerIdentity.actor),
            project.organizationId, { level: profileId, scope: 'projects', projectIds: [projectId] },
            authRecord?.kind === 'human' ? undefined : authRecord?.caps));
          const previous = (await store.listProjectMemberships(projectId)).find((member) => JSON.stringify(member.principal) === JSON.stringify(principal));
          const membership = (await store.setProjectMembership(projectId, principal, previous?.role === 'owner' ? 'owner'
            : principal.kind === 'user' ? 'member' : profileId));
          if (principal.kind === 'user') {
            (await this.deps.authorization?.grant(actorPrincipal(callerIdentity.actor), { principalId: `user:${principal.userId}`,
              scopeKey: `project:${projectId}`, profileId }));
          }
          return this.json(res, 200, membership);
        }
      }
      const projectMember = p.match(/^\/api\/projects\/([^/]+)\/members\/(user|team|organization)\/([^/]+)$/);
      if (projectMember && method === 'DELETE') {
        const principal = projectMember[2] === 'user'
          ? { kind: 'user' as const, userId: projectMember[3]! }
          : projectMember[2] === 'team' ? { kind: 'team' as const, teamId: projectMember[3]! }
          : { kind: 'organization' as const, organizationId: projectMember[3]! };
        (await store.removeProjectMembership(projectMember[1]!, principal));
        if (principal.kind === 'user') {
          (await this.deps.authorization?.revoke(actorPrincipal(callerIdentity.actor),
            `user:${principal.userId}`, `project:${projectMember[1]!}`));
          // Left with no access to the project (not an organization admin, say):
          // tasks there stop acting for them, for good (Store.revokePersonDelegations).
          if (this.deps.authorization && !(await this.deps.authorization.capabilities(`user:${principal.userId}`, projectMember[1]!)).length)
            (await store.revokePersonDelegations(principal.userId, { projectId: projectMember[1]! }));
        }
        return this.json(res, 200, { ok: true });
      }
      const projectRepositories = p.match(/^\/api\/projects\/([^/]+)\/repositories$/);
      if (projectRepositories) {
        const projectId = projectRepositories[1]!;
        if (method === 'GET') return this.json(res, 200, (await store.listProjectRepositories(projectId)));
        if (method === 'POST') {
          const b = await this.body(req);
          try {
            const attached = await api.attachProjectRepository(token, {
              projectId, repositoryId: String(b.repositoryId),
              baseBranch: b.baseBranch ? String(b.baseBranch) : undefined,
              targetBranch: b.targetBranch ? String(b.targetBranch) : undefined,
              order: Number.isFinite(Number(b.order)) ? Number(b.order) : undefined,
            });
            const project = (await store.getProject(projectId));
            if (project) await this.ensureProjectWiki(project, callerIdentity.humanSubject?.userId);
            return this.json(res, 200, attached);
          } catch (error) {
            return this.json(res, errorStatus(error, 409),
              { error: error instanceof Error ? error.message : String(error) });
          }
        }
      }
      // `tavya git-credential`: the organization lends its GitHub App to members'
      // Git (opt-in, off by default). One repository of the project, contents
      // only, write when the caller may write to repositories, else read.
      const gitCredential = p.match(/^\/api\/projects\/([^/]+)\/git-credential$/);
      if (gitCredential && method === 'POST') {
        const project = await store.getProject(gitCredential[1]!);
        if (!project?.organizationId) return this.json(res, 404, { error: 'project not found' });
        if ((await store.kvGet(cliGitCredentialsKey(project.organizationId))) !== 'enabled')
          return this.json(res, 403, { error: `${(await store.getOrganization(project.organizationId))?.name ?? 'This organization'} does not lend its GitHub access to the CLI; `
            + 'use your own GitHub credentials, or ask an administrator to allow it (Organization settings → GitHub)' });
        if (!this.deps.githubApp) return this.json(res, 503, { error: 'GitHub is not connected' });
        const body = await this.body(req);
        const wanted = typeof body.repository === 'string' ? body.repository : '';
        const wiki = (await store.projectWiki(project.id))?.repository;
        const repository = [...(await store.listProjectRepositories(project.id)).map((entry) => entry.repository), ...(wiki ? [wiki] : [])]
          .find((candidate) => { try { return sameRepository(candidate.sshUrl, wanted); } catch { return false; } });
        if (!repository) return this.json(res, 404, { error: 'repository is not part of this project' });
        const access = (await this.authz.check(token, 'repository:write', { projectId: project.id })).ok ? 'write' : 'read';
        try {
          const credential = await this.deps.githubApp.repositoryCredential(repository, access);
          (await store.appendAudit({ principalId: actorPrincipal(callerIdentity.actor), action: 'github:cli-credential',
            scopeKey: `project:${project.id}`, detail: { repositoryId: repository.id, access } }));
          res.setHeader('cache-control', 'no-store');
          return this.json(res, 200, { username: 'x-access-token', password: credential.token, expiresAt: credential.expiresAt, access });
        } catch (error) { return this.json(res, 502, { error: error instanceof Error ? error.message : String(error) }); }
      }
      const cliGitCredentials = p.match(/^\/api\/organizations\/([^/]+)\/cli-git-credentials$/);
      if (cliGitCredentials && ['GET', 'PUT'].includes(method)) {
        const organizationId = cliGitCredentials[1]!;
        if (!(await store.getOrganization(organizationId))) return this.json(res, 404, { error: 'organization not found' });
        if (method === 'PUT') {
          const body = await this.body(req);
          if (typeof body.enabled !== 'boolean') return this.json(res, 400, { error: 'enabled must be true or false' });
          if (body.enabled) (await store.kvSet(cliGitCredentialsKey(organizationId), 'enabled'));
          else (await store.kvDelete(cliGitCredentialsKey(organizationId)));
        }
        return this.json(res, 200, { enabled: (await store.kvGet(cliGitCredentialsKey(organizationId))) === 'enabled' });
      }
      // Where a path an agent cited sits in its project's Files (its task's view).
      const fileLocation = p.match(/^\/api\/tasks\/([^/]+)\/file-location$/);
      if (fileLocation && method === 'GET') {
        const task = await store.getTask(fileLocation[1]!);
        if (!task) return this.json(res, 404, { error: 'task not found' });
        let relative: string;
        try { relative = await this.citedFilePath(session.apiToken, task, url.searchParams.get('path') ?? ''); }
        catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
        // `key` names this attempt as `?task=`/`?from=` do (the number names the principal).
        return this.json(res, 200, { projectId: task.projectId, taskId: task.id, ...(task.num != null ? { num: task.num } : {}),
          key: await attemptKey(store, task), path: relative });
      }
      // Public links to a snapshot of a file or folder (wiki features/project-files).
      const fileShares = p.match(/^\/api\/projects\/([^/]+)\/file-shares$/);
      if (fileShares) {
        const projectId = fileShares[1]!;
        const project = await store.getProject(projectId);
        if (!project) return this.json(res, 404, { error: 'project not found' });
        const scope = { projectId, organizationId: project.organizationId };
        const shareUrl = (share: FileShare) => `/share/files/${share.id}`;
        if (method === 'GET' && !url.searchParams.has('path')) {
          return this.json(res, 200, { shares: (await projectFileShares(store, projectId)).map((share) => ({ path: share.path, kind: share.kind,
            url: shareUrl(share), createdAt: share.createdAt })) });
        }
        let filePath: string;
        try { filePath = splitPath(url.searchParams.get('path') ?? '').join('/'); }
        catch (error) { return this.json(res, 404, { error: error instanceof Error ? error.message : String(error) }); }
        const policy = await sharingPolicy(store, projectId);
        if (method === 'DELETE') {
          await revokeFileShare(store, projectId, filePath);
          await this.deps.authorization?.audit(actorPrincipal(callerIdentity.actor), 'files.share.revoke', `project:${projectId}`, { path: filePath });
          return this.json(res, 200, { revoked: true });
        }
        let share = await currentFileShare(store, projectId, filePath);
        if (method === 'POST') {
          if (!policy.effective) return this.json(res, 403, { error: 'Public links are turned off in organization or project settings' });
          const data = (await this.authz.check(token, 'project:settings:read', scope)).ok;
          try {
            share = await createFileShare(store, projectId, filePath, actorPrincipal(callerIdentity.actor), async () => {
              const { pins, node } = await this.projectFiles().snapshot(projectId, filePath, { data });
              return { pins, kind: node.kind };
            });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return this.json(res, error instanceof FileNotFoundError ? 404 : error instanceof FileAccessError ? 403 : 502, { error: message });
          }
          await this.deps.authorization?.audit(actorPrincipal(callerIdentity.actor), 'files.share.create', `project:${projectId}`, { path: filePath });
        } else if (method !== 'GET') return this.json(res, 405, { error: 'method not allowed' });
        // Where to turn links on, for the dialog, when they are off.
        const settings = policy.effective ? null : !policy.organization
          ? { scope: 'organization', id: project.organizationId!, canManage: (await this.authz.check(token,
            'organization:edit', { organizationId: project.organizationId })).ok }
          : { scope: 'project', id: projectId, canManage: (await this.authz.check(token, 'project:settings:write', scope)).ok };
        return this.json(res, 200, { enabled: policy.effective, canShare: (await this.authz.check(token, 'project:files:share', scope)).ok,
          settings, url: share ? shareUrl(share) : null, createdAt: share?.createdAt ?? null, kind: share?.kind ?? null });
      }
      // Files Review attached that nothing superseded (wiki features/project-files).
      const projectArtifacts = p.match(/^\/api\/projects\/([^/]+)\/artifacts$/);
      if (projectArtifacts && method === 'GET') {
        const projectId = projectArtifacts[1]!;
        if (!(await store.getProject(projectId))) return this.json(res, 404, { error: 'project not found' });
        res.setHeader('cache-control', 'private, no-cache');
        return this.json(res, 200, { artifacts: await this.artifactGallery(session.apiToken, [projectId]) });
      }
      // Changing Files (wiki features/project-files): bytes are staged first
      // (one upload per file, streamed), then one batch of changes names them.
      const fileUploads = p.match(/^\/api\/projects\/([^/]+)\/files\/uploads$/);
      if (fileUploads && method === 'POST') {
        const projectId = fileUploads[1]!;
        if (!(await store.getProject(projectId))) return this.json(res, 404, { error: 'project not found' });
        try { return this.json(res, 200, await this.stageFileUpload(req, projectId, session.apiToken)); }
        catch (error) { return this.json(res, (error as { status?: number }).status ?? 400, { error: error instanceof Error ? error.message : String(error) }); }
      }
      // An upload given up on (cancelled, or the rest of its batch failed): its bytes go now, not in an hour.
      const fileUpload = p.match(/^\/api\/projects\/([^/]+)\/files\/uploads\/([^/]+)$/);
      if (fileUpload && method === 'DELETE') {
        const upload = this.fileUploads.get(decodeURIComponent(fileUpload[2]!));
        const principal = (await this.deps.tokens.verify(session.apiToken))?.principal ?? '';
        if (upload && upload.projectId === fileUpload[1] && upload.principal === principal) this.dropFileUpload(decodeURIComponent(fileUpload[2]!));
        res.writeHead(204);
        return void res.end();
      }
      // Where uploads are best kept: Git, data or a secret (the upload dialog's recommendation).
      const filePlan = p.match(/^\/api\/projects\/([^/]+)\/files\/plan$/);
      if (filePlan && method === 'POST') {
        const projectId = filePlan[1]!;
        if (!(await store.getProject(projectId))) return this.json(res, 404, { error: 'project not found' });
        const view = await this.filesView(session.apiToken, projectId, url);
        if ('error' in view) return this.json(res, view.status, { error: view.error });
        const body = await this.body(req, 4 * 1024 * 1024);
        const items = (Array.isArray(body.items) ? body.items : []).slice(0, CHANGE_LIMITS.files)
          .filter((item: any) => typeof item?.path === 'string').map((item: any) => ({ path: String(item.path), size: Number(item.size) || 0 }));
        try {
          return this.json(res, 200, { items: await this.fileChanges().plan(projectId, view, items),
            canKeep: view.kind !== 'task' && (await this.authz.check(session.apiToken, 'project:settings:write', { projectId })).ok });
        } catch (error) {
          return this.json(res, error instanceof FileNotFoundError ? 404 : error instanceof FileAccessError ? 403 : 502,
            { error: error instanceof Error ? error.message : String(error) });
        }
      }
      const fileChanges = p.match(/^\/api\/projects\/([^/]+)\/files\/changes$/);
      if (fileChanges && method === 'POST') {
        const projectId = fileChanges[1]!;
        if (!(await store.getProject(projectId))) return this.json(res, 404, { error: 'project not found' });
        const view = await this.filesView(session.apiToken, projectId, url);
        if ('error' in view) return this.json(res, view.status, { error: view.error });
        const body = await this.body(req, 16 * 1024 * 1024);
        const changes: FileChange[] = [];
        const used: string[] = [];
        const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-file-text-'));
        try {
          const list = Array.isArray(body.changes) ? body.changes : [];
          if (!list.length || list.length > CHANGE_LIMITS.changes) return this.json(res, 400, { error: `changes must list 1 to ${CHANGE_LIMITS.changes} changes` });
          const principal = (await this.deps.tokens.verify(session.apiToken))?.principal ?? '';
          for (const raw of list) {
            const change = await this.fileChange(raw, projectId, session, scratch, changes.length, used, principal);
            if ('error' in change) return this.json(res, change.status, { error: change.error });
            changes.push(change);
          }
          const refusal = view.kind === 'task' && !(await this.sessionMay(session, 'task:edit', projectId, view.taskId))
            ? 'Changing a task’s files needs task:edit on it.' : undefined;
          if (refusal) return this.json(res, 403, { error: refusal });
          // An edit made offline (wiki features/offline-files § Offline edits): one write, merged if it changed meanwhile.
          const merging = list.some((raw: any) => raw?.merge !== undefined);
          const origin = merging ? offlineEditOrigin(list[0]?.merge) : undefined;
          if (merging && (list.length !== 1 || changes[0]!.op !== 'write' || typeof (changes[0] as { expect?: unknown }).expect !== 'string' || !origin || view.kind === 'task'))
            return this.json(res, 400, { error: 'merge is one write of the default or a branch view, with expect: the version it started from, and merge: {device?, at?, tz?}' });
          const data = (await this.authz.check(session.apiToken, 'project:settings:read', { projectId })).ok;
          const applyOptions = {
            data, mayCommit: async (branch: string) => (await this.authz.check(session.apiToken, `merge-into:${branch}`, { projectId })).ok,
            mayKeep: async () => (await this.authz.check(session.apiToken, 'project:settings:write', { projectId })).ok };
          const changer = this.fileChanges(() => actorPrincipal(callerIdentity.actor));
          const author = await this.commitAuthor(session);
          const result = origin
            ? await changer.applyOffline(projectId, view, changes[0] as Extract<FileChange, { op: 'write' }>, origin, author, applyOptions)
            : await changer.apply(projectId, view, changes, author, applyOptions);
          await this.deps.authorization?.audit(actorPrincipal(callerIdentity.actor), 'files.change', `project:${projectId}`,
            { view, changes: changes.map((change) => ({ op: change.op, ...('path' in change ? { path: change.path } : { from: change.from, to: change.to }) })), commits: result.commits,
              ...('merge' in result ? { merge: result.merge } : {}) });
          return this.json(res, 200, result);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return this.json(res, error instanceof FileNotFoundError ? 404 : error instanceof FileConflictError ? 409
            : error instanceof FileAccessError || error instanceof ResourceTooLargeError ? 403 : 502, { error: message });
        } finally {
          fs.rmSync(scratch, { recursive: true, force: true });
          for (const id of used) this.dropFileUpload(id);
        }
      }
      // The project as a file tree (wiki features/project-files).
      // The apps' offline files: many pins checked in one call (wiki features/offline-files).
      if (p === '/api/offline-files/check' && method === 'POST') {
        const body = await this.body(req);
        const pins = Array.isArray(body.pins) ? body.pins : undefined;
        if (!pins || pins.length > OFFLINE_CHECK_MAX) return this.json(res, 400, { error: `pins must list up to ${OFFLINE_CHECK_MAX} pins` });
        const access = new Map<string, Promise<{ read: boolean; data: boolean } | undefined>>();
        const accessTo = (projectId: string) => access.get(projectId) ?? access.set(projectId, (async () => {
          if (!(await store.getProject(projectId))) return undefined;
          const [read, data] = await Promise.all([this.authz.check(session.apiToken, 'repository:read', { projectId }),
            this.authz.check(session.apiToken, 'project:settings:read', { projectId })]);
          return { read: read.ok, data: data.ok };
        })()).get(projectId)!;
        const checkedAt = Date.now();
        const results = await checkOfflinePins(pins, { access: accessTo, revision: (pin, data) => this.projectFiles().revision(pin.projectId, pin.path,
          { data, view: pin.branch ? { kind: 'branch', name: pin.branch } : { kind: 'default' } }) });
        res.setHeader('cache-control', 'private, no-store');
        return this.json(res, 200, { checkedAt, results });
      }
      const projectFiles = p.match(/^\/api\/projects\/([^/]+)\/files(\/raw|\/views|\/manifest)?$/);
      if (projectFiles && (method === 'GET' || method === 'HEAD')) {
        const projectId = projectFiles[1]!;
        if (projectFiles[2] === '/views') {
          if (!(await store.getProject(projectId))) return this.json(res, 404, { error: 'project not found' });
          const [repositories, tasks] = await Promise.all([
            this.projectFiles().branches(projectId).catch((error) => ({ error: error instanceof Error ? error.message : String(error) })),
            (await this.authz.check(session.apiToken, 'task:read', { projectId })).ok
              ? listTaskBranchViews(this.deps.store, projectId, filesViewOpens, { limit: 100 })
                .then((views) => views.map((task) => ({ ...task, live: task.state === 'ready' }))) : []]);
          res.setHeader('cache-control', 'private, no-cache');
          return this.json(res, 200, Array.isArray(repositories) ? { repositories, tasks } : { repositories: [], tasks, error: repositories.error });
        }
        const data = (await this.authz.check(session.apiToken, 'project:settings:read', { projectId })).ok;
        let relative = url.searchParams.get('path') ?? '';
        const view = await this.filesView(session.apiToken, projectId, url);
        if ('error' in view) return this.json(res, view.status, { error: view.error });
        // `cited`: a path as the task's agent wrote it (an image in its message).
        if (view.kind === 'task' && url.searchParams.has('cited')) {
          try { relative = await this.citedFilePath(session.apiToken, (await store.getTask(view.taskId))!, relative); }
          catch (error) { return this.json(res, 404, { error: error instanceof Error ? error.message : String(error) }); }
        }
        try {
          if (!projectFiles[2]) {
            res.setHeader('cache-control', 'private, no-cache');
            const node = await this.projectFiles().stat(projectId, relative, { data, view });
            // A task's view names the attempt and branch it shows, as the picker does.
            const named = view.kind === 'task' && node.view?.kind === 'task' ? await this.taskViewName(view.taskId) : undefined;
            return this.json(res, 200, { ...node, ...(named ? { view: { ...node.view, ...named } } : {}),
              writable: await this.filesWritable(session, projectId, view, node) });
          }
          if (projectFiles[2] === '/manifest') {
            res.setHeader('cache-control', 'private, no-cache');
            return this.json(res, 200, await this.projectFiles().manifest(projectId, relative, { data, view }));
          }
          return await this.projectFiles().open(projectId, relative, { data, view },
            (file) => this.sendProjectFile(req, res, file, url.searchParams.has('download')));
        } catch (error) {
          if (res.headersSent) return void res.destroy();
          const message = error instanceof Error ? error.message : String(error);
          return this.json(res, error instanceof FileNotFoundError ? 404 : error instanceof FileAccessError ? 403
            : error instanceof ManifestTooLargeError ? 413 : /project not found/.test(message) ? 404 : 502, { error: message });
        }
      }
      const projectWorkspace = p.match(/^\/api\/projects\/([^/]+)\/workspace$/);
      if (projectWorkspace && method === 'GET') {
        try { return this.json(res, 200, await this.workspaces().project(projectWorkspace[1]!)); }
        catch (error) { return this.json(res, 404, { error: error instanceof Error ? error.message : String(error) }); }
      }
      const secretValues = p.match(/^\/api\/projects\/([^/]+)\/secrets\/values$/);
      if (secretValues && method === 'POST') {
        if (!this.deps.resources) return this.json(res, 503, { error: 'project resources are unavailable' });
        const body = await this.body(req);
        const names = Array.isArray(body.names) ? body.names.map(String) : undefined;
        res.setHeader('cache-control', 'no-store');
        try { return this.json(res, 200, { secrets: await this.deps.resources.workspaceSecretValues(secretValues[1]!, actorPrincipal(callerIdentity.actor), names) }); }
        catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
      }
      const workspaceGrant = p.match(/^\/api\/(projects|tasks)\/([^/]+)\/resources\/([^/]+)\/(read|append)-grant$/);
      if (workspaceGrant && method === 'POST') {
        if (!this.deps.resources) return this.json(res, 503, { error: 'project resources are unavailable' });
        const [, kind, scopeId, attachmentId, access] = workspaceGrant;
        // A project's append grant is a settings write (routeCapability); a task's is
        // only for the task's own world, so only resources a task may write.
        const projectId = kind === 'projects' ? scopeId! : (await store.getTask(scopeId!))?.projectId;
        const attachment = await store.getResourceAttachment(attachmentId!);
        if (!attachment || !projectId || attachment.projectId !== projectId) return this.json(res, 404, { error: 'resource not found' });
        if (kind === 'tasks' && access === 'append' && attachment.access !== 'write')
          return this.json(res, 403, { error: `resource "${attachment.name}" is read-only in tasks` });
        const body = await this.body(req);
        try {
          const revisionId = typeof body.revisionId === 'string' ? body.revisionId
            : kind === 'tasks' && access === 'read' ? await this.deps.resources.workspaceRevision(attachment, scopeId) : undefined;
          res.setHeader('cache-control', 'no-store');
          return this.json(res, 200, await this.deps.resources.workspaceGrant(attachment.id, { access: access as 'read' | 'append',
            ...(revisionId ? { revisionId } : {}), ...(typeof body.baseRevisionId === 'string' ? { baseRevisionId: body.baseRevisionId } : {}),
            publicUrl: this.publicUrl(req) }));
        } catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
      }
      const workspaceRevision = p.match(/^\/api\/projects\/([^/]+)\/resources\/([^/]+)\/revisions$/);
      if (workspaceRevision && method === 'POST') {
        if (!this.deps.resources) return this.json(res, 503, { error: 'project resources are unavailable' });
        const attachment = await store.getResourceAttachment(workspaceRevision[2]!);
        if (!attachment || attachment.projectId !== workspaceRevision[1]) return this.json(res, 404, { error: 'resource not found' });
        if (stagedResourceCandidate(attachment)) return this.json(res, 409, { error: 'staged resource candidates cannot be modified before Review' });
        const body = await this.body(req);
        if (typeof body.snapshot !== 'string') return this.json(res, 400, { error: 'snapshot is required' });
        try {
          const adopted = await this.deps.resources.adoptWorkspaceSnapshot(attachment.id, body.snapshot,
            typeof body.baseRevisionId === 'string' ? body.baseRevisionId : null, actorPrincipal(callerIdentity.actor));
          return this.json(res, 200, { unchanged: adopted.unchanged, revision: redactResourceRevision(adopted.revision) });
        } catch (error) {
          if (error instanceof WorkspaceConflict)
            return this.json(res, 409, { error: error.message, code: 'resource_changed', currentRevisionId: error.currentRevisionId });
          return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      const projectCheckout = p.match(/^\/api\/projects\/([^/]+)\/checkout$/);
      if (projectCheckout && method === 'GET') {
        if (!this.deps.handoffs) return this.json(res, 503, { error: 'local checkout handoff is unavailable' });
        try { return this.json(res, 200, (await this.deps.handoffs.projectCheckout(projectCheckout[1]!))); }
        catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
      }
      const githubMergeEligibility = p.match(/^\/api\/projects\/([^/]+)\/github-merge-eligibility$/);
      if (githubMergeEligibility && method === 'GET') {
        const project = (await store.getProject(githubMergeEligibility[1]!));
        if (!project) return this.json(res, 404, { error: 'project not found' });
        const subject = requireHumanSubject(callerIdentity);
        if (!this.deps.githubApp) return this.json(res, 200, {
          remotePolicy: (await store.effectiveProjectConfig(project)).remote ?? 'none', repositories: [], creatorCanMerge: false, eligibleUserIds: [],
          detail: `GitHub is not connected for this ${(await this.siteName)} organization.`,
        });
        const repositories = [...new Set([
          ...(await store.listProjectRepositories(project.id)).map((linked) => `${linked.repository.owner}/${linked.repository.name}`),
          ...((await store.projectWiki(project.id))?.repository
            ? [`${(await store.projectWiki(project.id))!.repository!.owner}/${(await store.projectWiki(project.id))!.repository!.name}`]
            : []),
        ])];
        if (!repositories.length) return this.json(res, 200, {
          remotePolicy: (await store.effectiveProjectConfig(project)).remote ?? 'none', repositories, creatorCanMerge: false, eligibleUserIds: [],
          detail: 'No GitHub repositories are connected to this project.',
        });
        const users = (await __asyncCollections.filter((project.organizationId ? (await store.listOrganizationMemberships(project.organizationId)) : [])
          .map((membership) => membership.userId), async (userId) => (await store.userIsProjectMember(project.id, userId))));
        const eligibleUserIds: string[] = [];
        const errors: Record<string, string> = {};
        for (const userId of users) {
          const accountId = (await this.deps.githubApp.activeUserAccountId(userId));
          if (!accountId) continue;
          const permissions = await Promise.all(repositories.map(async (slug) => {
            try { return await this.deps.githubApp!.repositoryPermission(userId, slug, accountId); }
            catch (error) { errors[userId] = error instanceof Error ? error.message : String(error); return undefined; }
          }));
          if (permissions.every((permission) => permission?.canMerge)) eligibleUserIds.push(userId);
        }
        return this.json(res, 200, {
          remotePolicy: (await store.effectiveProjectConfig(project)).remote ?? 'none',
          repositories,
          creatorCanMerge: eligibleUserIds.includes(subject.userId),
          eligibleUserIds,
          ...(errors[subject.userId] ? { detail: errors[subject.userId] } : {}),
        });
      }
      const projectRepositorySources = p.match(/^\/api\/projects\/([^/]+)\/repository-sources$/);
      if (projectRepositorySources) {
        const project = (await store.getProject(projectRepositorySources[1]!));
        if (!project) return this.json(res, 404, { error: 'project not found' });
        if (method === 'GET') return this.json(res, 200, { repos: project.config.repos ?? [] });
        if (method === 'PUT') {
          const b = await this.body(req);
          try {
            const repos = await this.requestedRepositorySources(b.repos, project.organizationId!);
            const saved = (await store.setProjectRepositorySources(project.id, repos));
            await this.ensureProjectWiki(saved, callerIdentity.humanSubject?.userId);
            return this.json(res, 200, saved); }
          catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
        }
      }
      const projectRepository = p.match(/^\/api\/projects\/([^/]+)\/repositories\/([^/]+)$/);
      if (projectRepository && method === 'DELETE') {
        (await store.detachProjectRepository(projectRepository[1]!, projectRepository[2]!));
        return this.json(res, 200, { ok: true });
      }
      const tasksMatch = p.match(/^\/api\/projects\/([^/]+)\/tasks$/);
      if (tasksMatch) {
        const projectId = tasksMatch[1]!;
        if (method === 'GET') {
          if (url.searchParams.get('page') === '1') {
            const limit = Number(url.searchParams.get('limit') ?? '200');
            const offset = Number(url.searchParams.get('offset') ?? '0');
            if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(offset) || offset < 0)
              return this.json(res, 400, { error: 'limit must be 1–200 and offset a nonnegative integer' });
            const result = await api.taskSummaryPage(token, projectId, {
              includeArchived: url.searchParams.get('includeArchived') === '1', limit, offset,
            });
            const organizationId = (await store.getProject(projectId))?.organizationId;
            const counts: ApprovalCounts = organizationId ? (await this.approvalCounts(organizationId)) : new Map();
            const waits = await machineWaits(store).catch(() => new Map<string, MachineWait>());
            return this.json(res, 200, { ...result, tasks: (await __asyncCollections.map(result.tasks, async task => ({ ...task,
              lastView: (await this.withApprovalRequests(await this.liveWait(task.id, task.lastView, waits), task.id, counts)) }))) });
          }
          const all = await api.listTaskSummaries(token, projectId);
          // Archived tasks are hidden from the default list (SPEC §11 housekeeping).
          const includeArchived = url.searchParams.get('includeArchived') === '1';
          const filtered = includeArchived ? all : all.filter((t) => !t.params?.archived);
          // Optional pagination (?limit=&offset=); returns the page + total count.
          const limit = Number(url.searchParams.get('limit') ?? '0');
          const offset = Number(url.searchParams.get('offset') ?? '0');
          const page = limit > 0 ? filtered.slice(offset, offset + limit) : filtered;
          // The list only needs each task's chip/queue fields (stage/status/state/
          // waitingFor/mergeQueue/…), never its conversation. Dropping the heavy view
          // fields — `messages`, `transcripts`, `reviewInfo` — shrinks this response by
          // ~80% (they were the bulk of a multi-MB payload for a few hundred tasks).
          // It matters because loadTasks() refetches the whole list on navigation AND
          // on every WS-debounced refresh, so the fat body was paid over and over. The
          // full view is still served per task by /api/tasks/:id when a task is opened.
          const trimListView = (v: TaskView | undefined) => {
            if (!v) return v;
            const { messages: _m, transcripts: _t, reviewInfo: _r, ...rest } = v;
            return rest;
          };
          // listTasks already returns the durable lastView snapshot written by
          // publishView. Never call getTaskView once per row here: enriching 300+
          // rows computed attempt/stage metadata independently and turned one list
          // request into thousands of synchronous SQLite reads. Drawer-only fields
          // (including stageTransitions) are resolved by the single-task endpoint.
          const organizationId = (await store.getProject(projectId))?.organizationId;
          const approvalCounts: ApprovalCounts = organizationId ? (await this.approvalCounts(organizationId)) : new Map();
          const waits = await machineWaits(store).catch(() => new Map<string, MachineWait>());
          const listed = (await __asyncCollections.map(page, async (t) => ({
            ...t,
            lastView: trimListView((await this.withApprovalRequests(await this.liveWait(t.id, t.lastView, waits), t.id, approvalCounts))),
          })));
          if (limit > 0) return this.json(res, 200, { tasks: listed, total: filtered.length, offset });
          return this.json(res, 200, listed);
        }
        if (method === 'POST') {
          const b = await this.body(req);
          const project = (await store.getProject(projectId));
          if (project) await this.wikiForTaskStart(project, callerIdentity.humanSubject?.userId);
          const task = await api.createTask(token, { projectId, ...b }, receivedAt);
          return this.json(res, 200, task);
        }
      }

      // ── search / organization (a view is a saved query) ──
      // The searchable-field registry the UI reads to build its filter/sort/group menus.
      if (p === '/api/search' && method === 'GET') {
        if ((url.searchParams.get('q') ?? '').length > 2000) return this.json(res, 400, { error: 'Search is too long' });
        return await this.searchEverywhere(res, session, url);
      }
      if (p === '/api/search/fields' && method === 'GET') return this.json(res, 200, (await api.searchFields(token)));
      const organizationSearch = p.match(/^\/api\/organizations\/([^/]+)\/search$/);
      if (organizationSearch && method === 'GET') {
        if ((url.searchParams.get('q') ?? '').length > 2000) return this.json(res, 400, { error: 'Search is too long' });
        return await this.searchOrganization(res, session, decodeURIComponent(organizationSearch[1]!), url);
      }

      // Evaluate a query against a project: `?q=<query string>` (Linear-style token
      // syntax) → { tasks, groups, total }. Every list surface — the default list
      // included — is just an evaluation of one of these. `limit`/`offset` page it
      // like an organization's list (the console asks for 200 rows at a time: a
      // project's whole archive was megabytes); without them it is every row.
      const searchMatch = p.match(/^\/api\/projects\/([^/]+)\/search$/);
      if (searchMatch && method === 'GET') return await this.searchProject(res, token, searchMatch[1]!, url);

      // Project events (the inbox) and the incoming webhooks that feed it.
      const projectEventsMatch = p.match(/^\/api\/projects\/([^/]+)\/events$/);
      if (projectEventsMatch) {
        const projectId = projectEventsMatch[1]!;
        if (method === 'GET') {
          const before = url.searchParams.get('before');
          return this.json(res, 200, await api.listProjectEvents(token, projectId, {
            ...(url.searchParams.get('limit') ? { limit: Number(url.searchParams.get('limit')) } : {}),
            ...(before ? { before: Number(before) } : {}),
            ...(url.searchParams.get('type') ? { type: url.searchParams.get('type')! } : {}),
            ...(url.searchParams.get('source') ? { source: url.searchParams.get('source')! } : {}),
          }));
        }
        if (method === 'POST') {
          const b = await this.body(req);
          const result = await api.emitProjectEvent(token, projectId, { type: b.type, key: b.key, subject: b.subject, occurredAt: b.occurredAt, payload: b.payload, distinct: b.distinct });
          return this.json(res, result.duplicate ? 200 : 201, result);
        }
      }
      if (p === '/api/events' && method === 'POST') {
        const b = await this.body(req);
        const result = await api.emitProjectEvent(token, undefined, { type: b.type, key: b.key, subject: b.subject, occurredAt: b.occurredAt, payload: b.payload, distinct: b.distinct });
        return this.json(res, result.duplicate ? 200 : 201, result);
      }
      // The task store (src/domain/task-store.ts); `automations` is its former name.
      const storeMatch = p.match(/^\/api\/projects\/([^/]+)\/(?:task-store|automations)(?:\/([^/]+))?$/);
      if (storeMatch) {
        if (!storeMatch[2] && method === 'GET') {
          const tasks = await api.listTaskStore(token, storeMatch[1]!);
          return this.json(res, 200, p.endsWith('/automations') ? { automations: tasks } : { tasks });
        }
        if (storeMatch[2] && method === 'POST') {
          const { projectId: _project, templateId: _template, ...overrides } = await this.body(req);
          return this.json(res, 201, await api.runStoreTask(token, storeMatch[1]!, storeMatch[2], overrides));
        }
      }
      const todosMatch = p.match(/^\/api\/tasks\/([^/]+)\/todos(?:\/([^/]+))?(\/dismiss)?$/);
      if (todosMatch) {
        const taskId = todosMatch[1]!;
        const itemId = todosMatch[2] ? decodeURIComponent(todosMatch[2]) : undefined;
        if (todosMatch[3]) {
          if (itemId && method === 'POST') return this.json(res, 200, await api.dismissTodo(token, taskId, itemId));
          return this.json(res, 405, { error: 'POST /api/tasks/:id/todos/:itemId/dismiss' });
        }
        if (!itemId && method === 'GET') return this.json(res, 200, await api.listTodos(token, taskId));
        if (!itemId && method === 'PUT') return this.json(res, 200, await api.orderTodos(token, taskId, (await this.body(req)).order));
        if (!itemId && method === 'POST') {
          const added = await api.addTodo(token, taskId, await this.body(req));
          return this.json(res, added.created ? 201 : 200, added.item);
        }
        if (itemId && method === 'PATCH') return this.json(res, 200, await api.updateTodo(token, taskId, itemId, await this.body(req)));
        if (itemId && method === 'DELETE') {
          await api.deleteTodo(token, taskId, itemId);
          return this.json(res, 200, { ok: true });
        }
      }
      const bookmarksMatch = p.match(/^\/api\/tasks\/([^/]+)\/bookmarks(?:\/([^/]+))?$/);
      if (bookmarksMatch) {
        const taskId = bookmarksMatch[1]!;
        const messageId = bookmarksMatch[2] ? decodeURIComponent(bookmarksMatch[2]) : undefined;
        const role = url.searchParams.get('role') || 'do';
        if (!messageId && method === 'GET') return this.json(res, 200, await api.listBookmarks(token, taskId, { text: url.searchParams.get('text') === '1' }));
        if (!messageId && method === 'POST') {
          const added = await api.addBookmark(token, taskId, await this.body(req));
          return this.json(res, added.created ? 201 : 200, added.bookmark);
        }
        if (messageId && method === 'GET') return this.json(res, 200, await api.getBookmark(token, taskId, messageId, role));
        if (messageId && method === 'DELETE') return this.json(res, 200, await api.removeBookmark(token, taskId, messageId, role));
        return this.json(res, 405, { error: 'GET|POST /api/tasks/:id/bookmarks, GET|DELETE /api/tasks/:id/bookmarks/:messageId' });
      }
      const elicitationMatch = p.match(/^\/api\/tasks\/([^/]+)\/elicitations(?:\/([^/]+))?(\/dismiss)?$/);
      if (elicitationMatch) {
        const service = this.elicitations();
        if (!service) return this.json(res, 503, { error: 'Credential vault unavailable' });
        const task = await store.getTask(elicitationMatch[1]!);
        if (!task || !(await this.authz.check(token, 'task:read', { projectId: task.projectId })).ok) return this.json(res, 404, { error: 'Task not found' });
        // A person reads it as one of those it asks (or not); an agent, by the agents' rule (wiki features/mcp-elicitation § Who answers).
        // An Avatār's principal alone proves nothing (every fork of it has it, whoever
        // started it): only a fork tavya started to decide answers as the Avatār.
        const decisionFork = authRecord.kind !== 'human' && authRecord.principal.startsWith('avatar:') && authRecord.taskId && authRecord.taskId !== '*'
          && (await store.getTask(authRecord.taskId))?.params?._avatarRole === 'decide';
        const agentReader = authRecord.kind !== 'human' && authRecord.taskId && authRecord.taskId !== '*'
          ? { taskId: authRecord.taskId, ...(decisionFork ? { avatarId: authRecord.principal.slice(7) } : {}) } : undefined;
        const reader = agentReader ?? callerIdentity.humanSubject?.userId;
        if (!elicitationMatch[2] && method === 'GET')
          return this.json(res, 200, await Promise.all((await service.records(task.id)).map((record) => service.view(record, reader))));
        if (elicitationMatch[2] && method === 'POST') {
          const b = elicitationMatch[3] ? {} : await this.body(req);
          const elicitationId = decodeURIComponent(elicitationMatch[2]);
          const content = b.content && typeof b.content === 'object' && !Array.isArray(b.content) ? b.content : undefined;
          try {
            if (agentReader) {
              // An agent answers only as the Avatār the card was routed to, or for an approval the account's policy makes automatic;
              // never the asking task's own agent, which is the party being checked.
              const record = await service.get(task.id, elicitationId);
              if (!record) return this.json(res, 404, { error: 'Request not found' });
              if (elicitationMatch[3]) return this.json(res, 403, { error: 'An agent cannot ignore an app\'s request; it stays for the people it asks.' });
              const refusal = await service.agentRefusal(record, agentReader, b.action);
              if (refusal) return this.json(res, 403, { error: refusal });
              const avatarRouted = !!agentReader.avatarId && record.route?.avatar === agentReader.avatarId;
              return this.json(res, 200, await service.answer(task.id, elicitationId,
                avatarRouted ? { avatarId: agentReader.avatarId! } : { auto: true, requestedBy: decidingPrincipal(authRecord) }, b.action, content));
            }
            // A person decides only from a live session of one of the people it asks.
            const subject = requireInteractiveHuman(callerIdentity);
            if (elicitationMatch[3]) return this.json(res, 200, await service.dismiss(task.id, elicitationId, subject.userId));
            return this.json(res, 200, await service.answer(task.id, elicitationId, subject.userId, b.action, content, { always: b.always === true }));
          } catch (error) {
            const status = (error as { status?: number }).status;
            if (status) return this.json(res, status, { error: (error as Error).message });
            throw error;
          }
        }
        return this.json(res, 405, { error: 'GET /api/tasks/:id/elicitations, POST /api/tasks/:id/elicitations/:elicitationId {action, content} or …/dismiss' });
      }
      const followUpsMatch = p.match(/^\/api\/tasks\/([^/]+)\/follow-up-triggers(?:\/([^/]+))?$/);
      if (followUpsMatch) {
        const taskId = followUpsMatch[1]!;
        if (!followUpsMatch[2] && method === 'GET') return this.json(res, 200, { triggers: await api.listFollowUpTriggers(token, taskId) });
        if (!followUpsMatch[2] && method === 'POST') return this.json(res, 201, await api.addFollowUpTrigger(token, taskId, await this.body(req)));
        if (followUpsMatch[2] && method === 'DELETE') {
          await api.removeFollowUpTrigger(token, taskId, followUpsMatch[2]);
          return this.json(res, 200, { ok: true });
        }
      }
      // One task per key (wiki features/events-and-automations § Keys): which
      // task holds each key of a series; PUT {key, taskId} gives a key to a
      // task (merge), DELETE ?key= frees it (its next event starts its own).
      const keysMatch = p.match(/^\/api\/tasks\/([^/]+)\/keys$/);
      if (keysMatch) {
        const seriesId = keysMatch[1]!;
        if (method === 'GET') return this.json(res, 200, { keys: await api.listKeyedRuns(token, seriesId) });
        if (method === 'PUT') {
          const b = await this.body(req);
          return this.json(res, 200, { key: await api.assignKeyedRun(token, seriesId, String(b.key ?? ''), String(b.taskId ?? '')) });
        }
        if (method === 'DELETE') return this.json(res, 200, await api.releaseKeyedRun(token, seriesId, url.searchParams.get('key') ?? ''));
      }
      const projectEventMatch = p.match(/^\/api\/project-events\/([^/]+)$/);
      if (projectEventMatch && method === 'GET') return this.json(res, 200, await api.getProjectEvent(token, projectEventMatch[1]!));
      const projectWebhooksMatch = p.match(/^\/api\/projects\/([^/]+)\/webhooks$/);
      if (projectWebhooksMatch) {
        const projectId = projectWebhooksMatch[1]!;
        if (method === 'GET') return this.json(res, 200, { webhooks: await api.listIncomingWebhooks(token, projectId),
          urlBase: `${this.publicUrl(req)}/api/hooks/`, platforms: CHAT_CREDENTIALS });
        if (method === 'POST') {
          const b = await this.body(req);
          const hookUrl = (hookId: string) => `${this.publicUrl(req)}/api/hooks/${hookId}`;
          const created = await api.createIncomingWebhook(token, projectId,
            { name: b.name, type: b.type, kind: b.kind, credentials: b.credentials }, { hookUrl });
          return this.json(res, 201, { ...created, url: hookUrl(created.hook.id) });
        }
      }
      const webhookMatch = p.match(/^\/api\/webhooks\/([^/]+)(\/rotate)?$/);
      if (webhookMatch) {
        const hookId = webhookMatch[1]!;
        if (webhookMatch[2] && method === 'POST') return this.json(res, 200, await api.rotateIncomingWebhook(token, hookId));
        if (!webhookMatch[2] && method === 'PATCH') {
          const b = await this.body(req);
          return this.json(res, 200, await api.updateIncomingWebhook(token, hookId, { ...(b.name !== undefined ? { name: String(b.name) } : {}), ...(b.type !== undefined ? { type: String(b.type) } : {}),
            ...(b.allowed !== undefined ? { allowed: b.allowed } : {}), ...(b.anyone !== undefined ? { anyone: b.anyone === true } : {}),
            ...(Array.isArray(b.dismiss) ? { dismiss: b.dismiss.map(String) } : {}),
            ...(Array.isArray(b.unlink) ? { unlink: b.unlink.map(String) } : {}) }));
        }
        if (!webhookMatch[2] && method === 'DELETE') return this.json(res, 200, await api.deleteIncomingWebhook(token, hookId));
      }

      // Tags (labels + topics, hierarchical) — project-scoped catalogue.
      const tagsMatch = p.match(/^\/api\/projects\/([^/]+)\/tags$/);
      if (tagsMatch) {
        const projectId = tagsMatch[1]!;
        if (method === 'GET') return this.json(res, 200, await api.listTags(token, projectId));
        if (method === 'POST') {
          const b = await this.body(req);
          return this.json(res, 200, await api.createTag(token, { projectId, name: b.name, parentId: b.parentId, color: b.color, kind: b.kind, description: b.description }));
        }
      }
      const tagMatch = p.match(/^\/api\/tags\/([^/]+)$/);
      if (tagMatch) {
        const id = tagMatch[1]!;
        if (method === 'PATCH') {
          const b = await this.body(req);
          try {
            return this.json(res, 200, await api.updateTag(token, id, b));
          } catch (e) {
            return this.badRequest(res, e);
          }
        }
        if (method === 'DELETE') {
          await api.deleteTag(token, id);
          return this.json(res, 200, { ok: true });
        }
      }

      // Saved views — named, persisted queries shown in the project's view switcher.
      const viewsMatch = p.match(/^\/api\/projects\/([^/]+)\/views$/);
      if (viewsMatch) {
        const projectId = viewsMatch[1]!;
        if (method === 'GET') return this.json(res, 200, await api.listViews(token, projectId));
        if (method === 'POST') {
          const b = await this.body(req);
          return this.json(res, 200, await api.createView(token, { projectId, name: b.name, query: b.query ?? {}, icon: b.icon }));
        }
      }
      // The organization home's views: the same, over every project of the organization.
      const organizationViewsMatch = p.match(/^\/api\/organizations\/([^/]+)\/views$/);
      if (organizationViewsMatch) {
        const organizationId = decodeURIComponent(organizationViewsMatch[1]!);
        if (method === 'GET') return this.json(res, 200, await api.listOrganizationViews(token, organizationId));
        if (method === 'POST') {
          const b = await this.body(req);
          return this.json(res, 200, await api.createOrganizationView(token, { organizationId, name: b.name, query: b.query ?? {}, icon: b.icon }));
        }
      }
      const savedViewMatch = p.match(/^\/api\/views\/([^/]+)$/);
      if (savedViewMatch) {
        const id = savedViewMatch[1]!;
        if (method === 'PATCH') {
          const b = await this.body(req);
          return this.json(res, 200, await api.updateView(token, id, b));
        }
        if (method === 'DELETE') {
          await api.deleteView(token, id);
          return this.json(res, 200, { ok: true });
        }
      }
      // Task templates — saved task forms, a project's and its organization's.
      const projectTemplatesMatch = p.match(/^\/api\/projects\/([^/]+)\/templates$/);
      if (projectTemplatesMatch) {
        const projectId = decodeURIComponent(projectTemplatesMatch[1]!);
        if (method === 'GET') return this.json(res, 200, await api.listProjectTemplates(token, projectId));
        if (method === 'POST') return this.json(res, 200, await api.createTemplate(token, { ...(await this.body(req)), organizationId: undefined, projectId }));
      }
      const organizationTemplatesMatch = p.match(/^\/api\/organizations\/([^/]+)\/templates$/);
      if (organizationTemplatesMatch) {
        const organizationId = decodeURIComponent(organizationTemplatesMatch[1]!);
        if (method === 'GET') return this.json(res, 200, await api.listOrganizationTemplates(token, organizationId));
        if (method === 'POST') return this.json(res, 200, await api.createTemplate(token, { ...(await this.body(req)), projectId: undefined, organizationId }));
      }
      const templateMatch = p.match(/^\/api\/templates\/([^/]+)$/);
      if (templateMatch) {
        const id = decodeURIComponent(templateMatch[1]!);
        if (method === 'PATCH') return this.json(res, 200, await api.updateTemplate(token, id, await this.body(req)));
        if (method === 'DELETE') {
          await api.deleteTemplate(token, id);
          return this.json(res, 200, { ok: true });
        }
      }
      const taskTemplateMatch = p.match(/^\/api\/tasks\/([^/]+)\/template$/);
      if (taskTemplateMatch && method === 'POST') {
        const b = await this.body(req);
        return this.json(res, 200, await api.createTemplateFromTask(token, decodeURIComponent(taskTemplateMatch[1]!), { name: b.name, scope: b.scope }));
      }
      const viewReorderMatch = p.match(/^\/api\/views\/([^/]+)\/reorder$/);
      if (viewReorderMatch && method === 'POST') {
        const b = await this.body(req);
        await api.reorderView(token, viewReorderMatch[1]!, Number(b.ord ?? 0));
        return this.json(res, 200, { ok: true });
      }

      // Per-task organization: tag set + priority (both purely organizational —
      // never assembled into any agent prompt, so editable at any lifecycle stage).
      const taskTagsMatch = p.match(/^\/api\/tasks\/([^/]+)\/tags$/);
      if (taskTagsMatch && method === 'PUT') {
        const b = await this.body(req);
        const tags = await api.setTaskTags(token, taskTagsMatch[1]!, Array.isArray(b.tagIds) ? b.tagIds : []);
        return this.json(res, 200, { tags });
      }
      // Agent-facing add/remove by tag name or path (used by the platform MCP).
      const tagEditMatch = p.match(/^\/api\/tasks\/([^/]+)\/tag$/);
      if (tagEditMatch && method === 'POST') {
        const b = await this.body(req);
        try {
          const out = await api.tagTask(token, tagEditMatch[1]!, { add: b.add, remove: b.remove });
          return this.json(res, 200, out);
        } catch (e) {
          return this.badRequest(res, e);
        }
      }
      const priorityMatch = p.match(/^\/api\/tasks\/([^/]+)\/priority$/);
      if (priorityMatch && method === 'PUT') {
        const b = await this.body(req);
        await api.setTaskPriority(token, priorityMatch[1]!, Number(b.priority ?? 0));
        return this.json(res, 200, { ok: true });
      }
      const responsibilityMatch = p.match(/^\/api\/tasks\/([^/]+)\/responsibility$/);
      if (responsibilityMatch) {
        if (method === 'GET') {
          const task = (await store.getTask(responsibilityMatch[1]!));
          return this.json(res, 200, task ? { createdBy: task.createdBy, assignee: task.assignee,
            delegate: task.delegate, confirmationPolicy: task.confirmationPolicy, subscribers: task.subscribers } : null);
        }
        if (method === 'PATCH') {
          const b = await this.body(req);
          return this.json(res, 200, (await store.setTaskResponsibility(responsibilityMatch[1]!, {
            assignee: b.assignee === null ? null : b.assignee === undefined ? undefined : principalFromBody(b.assignee),
            delegate: b.delegate === null ? null : b.delegate === undefined ? undefined : principalFromBody(b.delegate),
            confirmationPolicy: b.confirmationPolicy === null ? null : b.confirmationPolicy,
          })));
        }
      }
      const subscribersMatch = p.match(/^\/api\/tasks\/([^/]+)\/subscribers$/);
      if (subscribersMatch) {
        if (method === 'GET') return this.json(res, 200, (await store.subscribersFor(subscribersMatch[1]!)));
        if (method === 'POST' || method === 'DELETE') {
          const b = await this.body(req);
          const principal = principalFromBody(b.principal);
          if (method === 'POST') (await store.subscribeTask(subscribersMatch[1]!, principal));
          else (await store.unsubscribeTask(subscribersMatch[1]!, principal));
          return this.json(res, 200, { subscribers: (await store.subscribersFor(subscribersMatch[1]!)) });
        }
      }

      // tasks
      // Resolve a per-project sequential number (SPEC §10.6) → its canonical id, so a
      // `/projects/<name>/tasks/<num>` permalink can be opened even when the task
      // isn't in the client's loaded list (e.g. an archived task).
      const byNumMatch = p.match(/^\/api\/projects\/([^/]+)\/tasks\/by-num\/(\d+)$/);
      if (byNumMatch && method === 'GET') {
        // `attempt` names another attempt than the principal, which the number alone opens.
        const attempt = url.searchParams.get('attempt');
        if (attempt !== null && !/^[1-9]\d{0,8}$/.test(attempt)) return this.json(res, 400, { error: 'attempt must be a positive number' });
        const rec = await store.taskPointerByNumAsync(byNumMatch[1]!, Number(byNumMatch[2]!), attempt === null ? undefined : Number(attempt));
        if (!rec) return this.json(res, 404, { error: 'no such task' });
        return this.json(res, 200, rec);
      }
      // A task's readable address, from its id.
      const addressMatch = p.match(/^\/api\/tasks\/([^/]+)\/address$/);
      if (addressMatch && method === 'GET') {
        const pointer = await store.taskPointerAsync(addressMatch[1]!);
        const project = pointer && await store.getProject(pointer.projectId);
        if (!pointer || !project) return this.json(res, 404, { error: 'no such task' });
        const organization = project.organizationId ? await store.getOrganization(project.organizationId) : undefined;
        return this.json(res, 200, { ...pointer, path: taskPath(pointer, project, organization) });
      }
      const viewMatch = p.match(/^\/api\/tasks\/([^/]+)$/);
      if (viewMatch && method === 'GET') {
        const rec = await store.taskMetadataAsync(viewMatch[1]!);
        // Draft attempts have no Temporal execution, but are still selectable in
        // the drawer. Keep that synthetic projection separate from getTaskView so
        // list snapshots continue to truthfully report no execution view.
        const view = rec?.params?.draft
          ? await api.getDraftViewAsync(token, viewMatch[1]!)
          : await api.getTaskView(token, viewMatch[1]!);
        if (!view) return this.json(res, 200, null);
        // Mirror the record's sequential number onto the view (the workflow only
        // knows the opaque id) so the drawer can show `#num` + a permalink.
        const projected = (await this.withApprovalRequests(view, viewMatch[1]!))!;
        const numbered = rec?.num != null ? { ...projected, num: rec.num } : projected;
        // `messages=N`: the console's task page reads the newest N messages, and
        // nothing of them when `known` names the revision it holds (wiki
        // ops/performance-history). Without it, the whole conversation.
        const size = conversationWindowSize(url.searchParams.get('messages'));
        if (size === null) return this.json(res, 400, { error: `messages must be a whole number from 1 to ${CONVERSATION_WINDOW_MAX}` });
        return this.json(res, 200, size ? windowedConversation(numbered, size, url.searchParams.get('known') ?? undefined) : numbered);
      }
      // More of a transcript, for a page that read a window of it: the messages
      // `before` an index, `after` one (a gap filled downward), or `around` a
      // message (a jump to one far back: wiki features/bookmarks).
      const transcriptMatch = p.match(/^\/api\/tasks\/([^/]+)\/transcript$/);
      if (transcriptMatch && method === 'GET') {
        const around = url.searchParams.get('around');
        const at = Number(url.searchParams.get(url.searchParams.has('after') ? 'after' : 'before'));
        const limit = conversationWindowSize(url.searchParams.get('limit'));
        if ((around === null && (!Number.isSafeInteger(at) || at < 0)) || (around !== null && !around) || !limit)
          return this.json(res, 400, { error: `name a message (around) or an index (before, after), and limit a whole number from 1 to ${CONVERSATION_WINDOW_MAX}` });
        // Authorized before anything is looked up: a caller who may not read the
        // task learns nothing of it, nor of its messages.
        const view = await api.getTaskView(token, transcriptMatch[1]!);
        if (!view) return this.json(res, 404, { error: 'this task has no conversation yet' });
        const role = url.searchParams.get('role') ?? 'do';
        if (around !== null) {
          const window = conversationAround(view, role, around, limit);
          return window ? this.json(res, 200, window) : this.json(res, 404, { error: 'That message is not in this conversation.' });
        }
        return this.json(res, 200, url.searchParams.has('after') ? conversationAfter(view, role, at, limit) : conversationSlice(view, role, at, limit));
      }
      // Agent-authored review HTML is its own document under the untrusted-content
      // sandbox; as a srcdoc it would inherit the console's policy and lose its script.
      const reviewHtmlMatch = p.match(/^\/api\/tasks\/([^/]+)\/review-info\.html$/);
      if (reviewHtmlMatch && method === 'GET') {
        const html = (await api.getTaskView(token, reviewHtmlMatch[1]!))?.reviewInfo?.html;
        if (!html) return this.json(res, 404, { error: 'no review HTML' });
        res.writeHead(200, { ...untrustedContentHeaders('text/html; charset=utf-8', 'review.html'),
          'content-length': String(Buffer.byteLength(html)), 'cache-control': 'private, no-store' });
        return void res.end(html);
      }
      if (viewMatch && method === 'DELETE') {
        (await api.deleteTask(token, viewMatch[1]!));
        return this.json(res, 200, { ok: true });
      }
      const principalMatch = p.match(/^\/api\/tasks\/([^/]+)\/principal$/);
      if (principalMatch && method === 'POST') {
        try {
          return this.json(res, 200, (await api.setPrincipalAttempt(token, principalMatch[1]!)));
        } catch (e) { return this.badRequest(res, e); }
      }
      const attemptsMatch = p.match(/^\/api\/tasks\/([^/]+)\/attempts$/);
      if (attemptsMatch && method === 'GET') {
        const group = (await api.attemptGroup(token, attemptsMatch[1]!));
        return this.json(res, 200, group ? {
          ...group,
          attempts: (await __asyncCollections.map(group.attempts, async (attempt) => ({
            ...attempt,
            lastView: (await this.withApprovalRequests(attempt.lastView, attempt.id)),
          }))),
        } : null);
      }
      if (attemptsMatch && method === 'POST') {
        try {
          return this.json(res, 200, await api.addAttempt(token, attemptsMatch[1]!));
        } catch (e) {
          return this.json(res, 409, { error: e instanceof Error ? e.message : String(e) });
        }
      }
      const queueMatch = p.match(/^\/api\/tasks\/([^/]+)\/queue$/);
      if (queueMatch && method === 'POST') {
        const queued = (await store.getTask(queueMatch[1]!));
        const project = queued ? (await store.getProject(queued.projectId)) : undefined;
        if (project) await this.wikiForTaskStart(project, callerIdentity.humanSubject?.userId);
        const b = (await this.body(req)) as { computerQuote?: unknown };
        return this.json(res, 200, await api.queueTask(token, queueMatch[1]!, { computerQuote: b?.computerQuote }));
      }
      const subTasksMatch = p.match(/^\/api\/tasks\/([^/]+)\/sub-tasks$/);
      if (subTasksMatch && method === 'POST') {
        const body = (await this.body(req)) as { title?: unknown; prompt?: unknown; params?: unknown };
        return this.json(res, 200, await api.createSubTaskDraft(token, subTasksMatch[1]!, body ?? {}));
      }
      const taskPayments = p.match(/^\/api\/tasks\/([^/]+)\/payments$/);
      if (taskPayments && (method === 'GET' || method === 'PUT')) {
        const task = (await store.getTask(taskPayments[1]!));
        if (!task) return this.json(res, 404, { error: 'no such task' });
        const { BudgetService, resolvePaymentPolicy } = await import('../autonomy/payments.js');
        let released: string[] = [];
        if (method === 'PUT') {
          const body = await this.body(req);
          await api.setTaskPaymentPolicy(token, task.id, body);
          if (this.deps.paymentRegistry || this.deps.payments) {
            const service = new BudgetService(store, this.deps.paymentRegistry ?? this.deps.payments!);
            // The budget may be a pool (an Avatār's, shared by its forks): what
            // now fits anywhere in it is released, each task told of its own.
            const family = (await store.paymentBudgetFamily(task.id)).taskIds;
            for (const memberId of [task.id, ...family.filter((id) => id !== task.id)]) {
              const member = memberId === task.id ? task : (await store.getTask(memberId));
              if (!member) continue;
              const results = await service.reconcileTask({ projectId: member.projectId, taskId: member.id });
              const granted = results.filter(r => r.status === 'granted').map(r => r.requestId!);
              if (member.id === task.id) released = granted;
              if (granted.length) await api.signalTask(token, member.id, 'followUp',
                `Payment requests ${granted.join(', ')} now fit the task budget and are ready. Continue using the same requests.`).catch(() => undefined);
            }
          }
        }
        const policy = (await resolvePaymentPolicy(store, task.projectId, task.id));
        const cards = (await store.listCards(task.projectId)).filter(card => policy.cardIds.includes(card.id))
          .map(({ id, label, last4, status, currency }) => ({ id, label, last4, status, currency }));
        return this.json(res, 200, { ...policy, cards,
          canEdit: (!!task.params?.avatar || !['done', 'cancelled', 'failed'].includes(task.lastView?.status ?? ''))
            && (await this.authz.check(token, 'payment:write', { projectId: task.projectId })).ok,
          // An Avatār's budget is shared by its forks: what all of them spent.
          spent: (await store.paymentSpent(task.id, !!task.params?.avatar, policy.currency)), released });
      }
      const deliverData = p.match(/^\/api\/tasks\/([^/]+)\/deliver-data$/);
      if (deliverData && method === 'POST') {
        try { return this.json(res, 200, await api.deliverSubTaskData(token, deliverData[1]!)); }
        catch (e) {
          const status = (e as { status?: number })?.status;
          return this.json(res, status === 403 || status === 404 ? status : 400, { error: e instanceof Error ? e.message : String(e) });
        }
      }
      const releaseComputer = p.match(/^\/api\/tasks\/([^/]+)\/release-computer$/);
      if (releaseComputer && method === 'POST') {
        try { return this.json(res, 200, await api.releaseComputer(token, releaseComputer[1]!)); }
        catch (e) {
          const status = (e as { status?: number })?.status;
          return this.json(res, status === 403 || status === 404 ? status : 400, { error: e instanceof Error ? e.message : String(e) });
        }
      }
      const biggerDisk = p.match(/^\/api\/tasks\/([^/]+)\/bigger-disk$/);
      if (biggerDisk && method === 'POST') {
        const b = await this.body(req);
        try {
          return this.json(res, 200, await api.biggerDisk(token, biggerDisk[1]!, b.diskGb == null ? undefined : Number(b.diskGb)));
        } catch (e) {
          const status = (e as { status?: number })?.status;
          return this.json(res, status === 403 || status === 404 ? status : 400, { error: e instanceof Error ? e.message : String(e) });
        }
      }
      const editMatch = p.match(/^\/api\/tasks\/([^/]+)\/params$/);
      // Its form as stored — the only read of a task that has not started.
      if (editMatch && method === 'GET') {
        try { return this.json(res, 200, await api.taskParams(token, editMatch[1]!)); }
        catch (e) { return this.fail(res, e, req); }
      }
      if (editMatch && method === 'PATCH') {
        const b = await this.body(req);
        const id = editMatch[1]!;
        const t = (await store.getTask(id));
        if (!t) return this.json(res, 404, { error: 'no such task' });
        const attenuation = { allowAttenuation: b.allowAttenuation === true, acceptAttenuation: attenuationAcceptance(b.acceptAttenuation) };
        // A draft has no running workflow — edit its stored params in place; they
        // re-resolve at queue time (SPEC §10.4). Checked first: a draft with
        // Repeatable ticked or a schedule stays a draft until it is run.
        if (t.params?.draft) {
          try {
            // Use the same full-form replacement path as armed tasks. Besides
            // preserving platform metadata, it keeps the shared confirmer snapshot
            // in sync when a reset removes the sparse task-level override.
            const updated = await api.updateArmedParams(token, id, b.params ?? {}, {
              replace: b.replace === true,
              keepArmed: false,
              ...attenuation,
            });
            return this.json(res, 200, updated);
          } catch (e) {
            return this.json(res, grantRefusal(e).code ? 403 : 409, { error: e instanceof Error ? e.message : String(e), ...grantRefusal(e) });
          }
        }
        // A waiting (armed) task or a repeatable series hasn't started its own
        // workflow — edit its stored params + triggers in place, then re-arm (or
        // drop to a draft). `keepArmed:false` (Return to draft, or Save draft) disarms it.
        if (t.params?.triggerState === 'armed' || t.params?.repeatable) {
          try {
            const updated = await api.updateArmedParams(token, id, b.params ?? {}, { replace: b.replace === true, keepArmed: b.keepArmed !== false, ...attenuation });
            return this.json(res, 200, updated);
          } catch (e) {
            // An error that names its status keeps it (a refused disarm is a 409,
            // a started task a 409, a missing one a 404); a grant's refusal is a 403.
            return this.json(res, errorStatus(e, grantRefusal(e).code ? 403 : 400), { error: e instanceof Error ? e.message : String(e), ...grantRefusal(e) });
          }
        }
        // Once queued, params are frozen except the ones the workflow declares
        // in-flight-editable (SPEC §4.5/§5.5). Forward to its validated update and
        // let the validator reject anything frozen — a clear 409, never a silent
        // no-op on the stored record (which the running workflow would ignore).
        try {
          const applied = await api.updateParams(token, id, b.params ?? {}, { acceptAttenuation: attenuation.acceptAttenuation, replace: b.replace === true });
          // Authoritative read: reflect the just-applied update, not a snapshot that
          // may pre-date the workflow's next publish.
          // Without its conversation (compactTaskView): every reply carried it whole, 100k+ characters.
          return this.json(res, 200, { ...applied, view: compactTaskView(await api.getTaskView(token, id, { live: true }) as Record<string, unknown> | undefined) });
        } catch (e) {
          // A coded refusal is a grant's (403) unless it says otherwise: `task_started` is a 409.
          const status = (e as { status?: unknown }).status === 409 || !grantRefusal(e).code ? 409 : 403;
          return this.json(res, status, { error: e instanceof Error ? e.message : String(e), ...grantRefusal(e) });
        }
      }
      // One agent's own authority (not the main agent's, which is the task's
      // authorization below): the Responder, a Reviewer, or an agent called in.
      const agentAuthorityMatch = p.match(/^\/api\/tasks\/([^/]+)\/agents\/([^/]+)\/authority$/);
      if (agentAuthorityMatch && (method === 'PUT' || method === 'DELETE')) {
        const b = method === 'PUT' ? await this.body(req) : {};
        try {
          return this.json(res, 200, await api.setAgentAuthority(token, agentAuthorityMatch[1]!, decodeURIComponent(agentAuthorityMatch[2]!),
            method === 'PUT' ? b.authority as AgentAuthority | undefined : undefined,
            { allowAttenuation: b.allowAttenuation === true, acceptAttenuation: b.acceptAttenuation === true }));
        } catch (e) { return this.fail(res, e, req); }
      }
      const workflowMatch = p.match(/^\/api\/tasks\/([^/]+)\/workflow$/);
      if (workflowMatch && method === 'PATCH') {
        const b = await this.body(req);
        try {
          return this.json(res, 200, await api.changeWorkflow(token, workflowMatch[1]!, String(b.workflow ?? '')));
        } catch (e) {
          return this.json(res, 409, { error: e instanceof Error ? e.message : String(e) });
        }
      }
      const taskAuthMatch = p.match(/^\/api\/tasks\/([^/]+)\/authorization$/);
      // The grants it ended with: what "Re-authorize previous grants?" gives a fork.
      if (taskAuthMatch && method === 'GET') return this.json(res, 200, await api.taskEndedGrants(token, taskAuthMatch[1]!));
      if (taskAuthMatch && method === 'PATCH') {
        const b = await this.body(req);
        try {
          return this.json(res, 200, await api.setTaskAuthorization(token, taskAuthMatch[1]!,
            authorizationSelectionFromBody(b.authorization) ?? String(b.profileId ?? ''),
            Array.isArray(b.credentialGrants) ? b.credentialGrants.map(String) : undefined,
            b.credentialPolicies && typeof b.credentialPolicies === 'object' && !Array.isArray(b.credentialPolicies)
              ? b.credentialPolicies as any : undefined,
            { allowAttenuation: b.allowAttenuation === true, acceptAttenuation: b.acceptAttenuation === true }));
        } catch (e) {
          // Frozen in-flight (cancelled / past the point of no return / finished),
          // or a stale draft edit — the workflow validator's reason is authoritative.
          return this.json(res, errorStatus(e, 409), {
            error: e instanceof Error ? e.message : String(e),
            ...((e as any)?.code ? { code: (e as any).code } : {}),
            ...(e instanceof AuthorizationGrantError ? e.gap : {}),
          });
        }
      }
      const archiveMatch = p.match(/^\/api\/tasks\/([^/]+)\/archive$/);
      if (archiveMatch && method === 'POST') {
        const b = await this.body(req);
        const t = (await store.getTask(archiveMatch[1]!));
        if (!t) return this.json(res, 404, { error: 'no such task' });
        const archived = b.archived !== false; // default: archive
        // Archiving only hides from the default list; it never touches the task's
        // execution. It applies to the logical task, not just the selected attempt:
        // list/search project one principal row, so divergent sibling flags would
        // make the task appear in the wrong section after principal re-election.
        // A running task keeps running while hidden, and the built-in `is:archived`
        // view (or `includeArchived=1`) brings it back into view at any time.
        (await store.setTaskArchived(archiveMatch[1]!, archived));
        return this.json(res, 200, { ok: true, archived });
      }
      const notesMatch = p.match(/^\/api\/tasks\/([^/]+)\/notes$/);
      if (notesMatch && method === 'PATCH') {
        const b = await this.body(req);
        const t = (await store.getTask(notesMatch[1]!));
        if (!t) return this.json(res, 404, { error: 'no such task' });
        // Purely cosmetic human notes — stored on the record, never sent to any agent.
        const notes = typeof b.notes === 'string' ? b.notes : '';
        (await store.setTaskNotes(notesMatch[1]!, notes));
        return this.json(res, 200, { ok: true, notes });
      }
      const signalMatch = p.match(/^\/api\/tasks\/([^/]+)\/signal$/);
      if (signalMatch && method === 'POST') {
        const b = await this.body(req);
        const message = await api.signalTask(token, signalMatch[1]!, b.signal, b.text, b.role, b.images, b.files, { otherAttempts: b.otherAttempts, saveOtherAttemptsDefault: b.saveOtherAttemptsDefault }, receivedAt);
        return this.json(res, 200, { ok: true, ...(message ? { message, role: b.role ?? 'do' } : {}) });
      }
      const stopAgentMatch = p.match(/^\/api\/tasks\/([^/]+)\/agents\/([^/]+)\/stop$/);
      if (stopAgentMatch && method === 'POST')
        return this.json(res, 200, { ok: true, ...(await api.stopAgent(token, stopAgentMatch[1]!, decodeURIComponent(stopAgentMatch[2]!))) });
      // What waits for a task not started yet: a draft's form shows it (wiki features/queued-messages).
      const pendingMatch = p.match(/^\/api\/tasks\/([^/]+)\/pending-messages$/);
      if (pendingMatch && method === 'GET')
        return this.json(res, 200, { pendingMessages: await api.pendingMessagesOf(token, pendingMatch[1]!) });
      // Take back a message that is still waiting for its task (wiki features/queued-messages).
      const unsendMatch = p.match(/^\/api\/tasks\/([^/]+)\/messages\/([^/]+)$/);
      if (unsendMatch && method === 'DELETE')
        return this.json(res, 200, { ok: true, ...(await api.unsendMessage(token, unsendMatch[1]!, decodeURIComponent(unsendMatch[2]!))) });
      const messageMatch = p.match(/^\/api\/tasks\/([^/]+)\/messages$/);
      if (messageMatch && method === 'POST') {
        const b = await this.body(req);
        // Recipients (@ mentions) and agents added for them: one shared conversation.
        if (Array.isArray(b.to) || (b.agents && typeof b.agents === 'object')) {
          const posted = await api.postTaskMessage(token, messageMatch[1]!, {
            text: String(b.text ?? ''),
            ...(Array.isArray(b.to) ? { to: b.to.map(String) } : {}),
            ...(b.agents && typeof b.agents === 'object' && !Array.isArray(b.agents) ? { agents: b.agents } : {}),
            ...(Array.isArray(b.images) ? { images: b.images } : {}),
            ...(Array.isArray(b.files) ? { files: b.files } : {}),
            ...(b.urgency ? { urgency: normalizeUrgency(b.urgency) } : {}),
          });
          return this.json(res, 200, { ok: true, ...posted });
        }
        const sent = await api.messageAgent(token, messageMatch[1]!, String(b.text ?? ''), b.role);
        return this.json(res, 200, { ok: true, ...sent, ...(sent.message ? { role: b.role ?? 'do' } : {}) });
      }
      const mergeEligibilityMatch = p.match(/^\/api\/tasks\/([^/]+)\/merge-eligibility$/);
      if (mergeEligibilityMatch && method === 'GET') {
        try {
          const answer = await api.mergeEligibility(token, mergeEligibilityMatch[1]!);
          const names = new Map(((await this.deps.identity?.listUsers()) ?? []).map((user) => [user.id, { name: user.name, email: user.email }]));
          return this.json(res, 200, { ...answer, people: answer.eligibleUserIds.map((id) => ({ id, selector: `user:${id}`, ...names.get(id) })) });
        } catch (e) { return this.badRequest(res, e); }
      }
      const escalateMatch = p.match(/^\/api\/tasks\/([^/]+)\/escalate$/);
      if (escalateMatch && method === 'POST') {
        const b = await this.body(req);
        try {
          return this.json(res, 200, await api.escalateToHuman(token, {
            taskId: escalateMatch[1]!,
            audience: Array.isArray(b.audience) ? b.audience.map(String) : [],
            message: String(b.message ?? ''),
          }));
        } catch (e) {
          return this.json(res, 409, { error: e instanceof Error ? e.message : String(e) });
        }
      }
      const stageMatch = p.match(/^\/api\/tasks\/([^/]+)\/stage$/);
      if (stageMatch && method === 'POST') {
        const b = await this.body(req);
        try {
          return this.json(res, 200, await api.moveTaskStage(token, stageMatch[1]!, String(b.target ?? '')));
        } catch (e) {
          return this.json(res, 409, { error: e instanceof Error ? e.message : String(e) });
        }
      }
      const targetMatch = p.match(/^\/api\/tasks\/([^/]+)\/target$/);
      if (targetMatch && method === 'POST') {
        const b = await this.body(req);
        return this.json(res, 200, { ok: await api.setTarget(token, targetMatch[1]!, b.branch) });
      }
      const cancelTrigMatch = p.match(/^\/api\/tasks\/([^/]+)\/cancel-trigger$/);
      if (cancelTrigMatch && method === 'POST') {
        return this.json(res, 200, await api.cancelTrigger(token, cancelTrigMatch[1]!));
      }
      const runNowMatch = p.match(/^\/api\/tasks\/([^/]+)\/run-now$/);
      if (runNowMatch && method === 'POST') {
        return this.json(res, 200, await api.runArmedNow(token, runNowMatch[1]!));
      }
      const runAgainMatch = p.match(/^\/api\/tasks\/([^/]+)\/run-again$/);
      if (runAgainMatch && method === 'POST') {
        return this.json(res, 200, await api.runAgain(token, runAgainMatch[1]!));
      }
      const delegationMatch = p.match(/^\/api\/tasks\/([^/]+)\/delegation$/);
      if (delegationMatch && method === 'DELETE') {
        return this.json(res, 200, await api.revokeTaskDelegation(token, delegationMatch[1]!));
      }
      if (delegationMatch && method === 'GET') {
        return this.json(res, 200, await api.taskDelegationState(token, delegationMatch[1]!));
      }
      const runsMatch = p.match(/^\/api\/tasks\/([^/]+)\/runs$/);
      if (runsMatch && method === 'GET') {
        return this.json(res, 200, (await store.runsOf(runsMatch[1]!)));
      }
      const executionsMatch = p.match(/^\/api\/tasks\/([^/]+)\/executions$/);
      if (executionsMatch && method === 'GET') {
        return this.json(res, 200, (await store.listExecutions(executionsMatch[1]!)));
      }
      const terminalTicketMatch = p.match(/^\/api\/tasks\/([^/]+)\/terminal-ticket$/);
      if (terminalTicketMatch && method === 'POST') {
        const taskId = terminalTicketMatch[1]!;
        if (!(await store.getTask(taskId))) return this.json(res, 404, { error: 'task not found' });
        const ticket = crypto.randomBytes(24).toString('base64url');
        const ttlMs = 5 * 60_000;
        const expiresAt = Date.now() + ttlMs;
        // Each ticket holds its session until it is used or expires: bound what one
        // session can keep outstanding, oldest first, and drop each at expiry (PS-14c).
        const own = [...this.terminalTickets].filter(([, record]) => record.session.apiToken === session.apiToken);
        for (const [candidate] of own.slice(0, Math.max(0, own.length - (MAX_TERMINAL_TICKETS_PER_SESSION - 1))))
          this.terminalTickets.delete(candidate);
        this.terminalTickets.set(ticket, { taskId, session, expiresAt });
        setTimeout(() => this.terminalTickets.delete(ticket), ttlMs).unref();
        // A path into this install's checkout only means something to the machine it lives on.
        const attachArgv = this.hostLocal ? [process.execPath, fileURLToPath(new URL('../../bin/tavya.js', import.meta.url))] : [BRAND];
        return this.json(res, 200, { taskId, ticket, expiresAt, gatewayUrl: this.publicUrl(req), attachArgv });
      }
      // `tavya diagnose`: what the task's agents left in their homes in its
      // world, read by one fixed program (src/agent/home-diagnostics.ts).
      const agentDiagnosticsMatch = p.match(/^\/api\/tasks\/([^/]+)\/agent-diagnostics$/);
      if (agentDiagnosticsMatch && method === 'GET') {
        const taskId = agentDiagnosticsMatch[1]!;
        const task = await store.getTask(taskId);
        if (!task) return this.json(res, 404, { error: 'task not found' });
        // diagnostic:read is the route's; seeing the task at all is task:read's.
        if (!(await this.authz.check(token, 'task:read', { projectId: task.projectId, taskId })).ok)
          return this.json(res, 403, { error: 'missing capability task:read' });
        const viewHandle = worldHandleForView(task.lastView, taskId, await store.effectiveProjectConfig(task.projectId));
        if (!viewHandle) return this.json(res, 404, { error: 'this task has no world yet' });
        const handle = ((await store.currentWorld(viewHandle.id)) ?? viewHandle) as WorldHandle;
        try { return this.json(res, 200, await this.agentDiagnostics(task, handle)); }
        catch (error) {
          if (!(error instanceof WorldNotRunningError)) throw error;
          const state = (error as WorldNotRunningError & { state?: string }).state ?? 'not running';
          return this.json(res, 409, { error: `The task's computer is not running (${state}). Its agent diagnostics are only in it, and reading them never starts it.`, state });
        }
      }
      // `tavya exec`: one command in the task's world, its output streamed as
      // NDJSON ({type: output|exit}). It runs as a review action does (same lease,
      // execution record and stored, scrubbed output), with the terminal's authority.
      const execMatch = p.match(/^\/api\/tasks\/([^/]+)\/exec$/);
      if (execMatch && method === 'POST') {
        const taskId = execMatch[1]!;
        const task = await store.getTask(taskId);
        const body = await this.body(req);
        const command = typeof body.command === 'string' ? body.command : '';
        if (!command.trim()) return this.json(res, 400, { error: 'command is required' });
        const handle = worldHandleForView(task?.lastView, taskId, task ? await store.effectiveProjectConfig(task.projectId) : undefined);
        if (!task || !handle) return this.json(res, 404, { error: 'this task has no world yet' });
        const workdir = worldWorkingDirectory(handle);
        const cwd = typeof body.cwd === 'string' && body.cwd ? path.posix.resolve(workdir, body.cwd) : workdir;
        if (cwd !== handle.root && !cwd.startsWith(`${handle.root.replace(/\/+$/, '')}/`)) return this.json(res, 400, { error: 'cwd is outside the task world' });
        let rec;
        try { rec = await this.reviewActions.start({ taskId, world: handle, label: 'tavya exec', command, kind: 'command', cwd }); }
        catch (error) { return this.json(res, 409, { error: error instanceof Error ? error.message : String(error) }); }
        res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
        if (rec.output) res.write(`${JSON.stringify({ type: 'output', data: rec.output })}\n`);
        let off: (() => void) | undefined;
        const end = (code: number | null) => { if (!res.writableEnded) res.end(`${JSON.stringify({ type: 'exit', code })}\n`); off?.(); };
        off = await this.reviewActions.attach(rec.procId, (chunk, done, code) => {
          if (chunk && !res.writableEnded) res.write(`${JSON.stringify({ type: 'output', data: chunk })}\n`);
          if (done) end(code);
        });
        if (!rec.running) end(rec.exitCode);
        res.on('close', () => { if (!res.writableEnded) void this.reviewActions.stop(rec.procId); off?.(); });
        return;
      }
      const taskWorkspace = p.match(/^\/api\/tasks\/([^/]+)\/workspace$/);
      if (taskWorkspace && method === 'GET') {
        try { return this.json(res, 200, await this.workspaces().task(taskWorkspace[1]!)); }
        catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
      }
      const importLocal = p.match(/^\/api\/tasks\/([^/]+)\/import-local$/);
      if (importLocal && method === 'POST') {
        if (!this.deps.handoffs) return this.json(res, 503, { error: 'local checkout handoff is unavailable' });
        const taskId = importLocal[1]!;
        const body = await this.body(req);
        const resources = Array.isArray(body.resources) ? body.resources
          .filter((entry: any) => typeof entry?.id === 'string' && typeof entry?.snapshot === 'string')
          .map((entry: any) => ({ id: String(entry.id), snapshot: String(entry.snapshot) })) : [];
        const view = (await api.getTaskView(token, taskId, { live: true }).catch(liveViewUnavailable)) ?? (await store.getTask(taskId))?.lastView;
        if (!view) return this.json(res, 404, { error: 'task view is unavailable' });
        try { return this.json(res, 200, await this.deps.handoffs.importLocal(taskId, view, { git: body.git !== false, resources })); }
        catch (error) { return this.json(res, 409, { error: error instanceof Error ? error.message : String(error) }); }
      }
      const checkoutMatch = p.match(/^\/api\/tasks\/([^/]+)\/checkout$/);
      if (checkoutMatch && method === 'GET') {
        // Deliberately NOT gated on `hostLocal`: this is the *Git* handoff — a
        // `git clone` script into a relative workspace dir, built from the
        // project's own repository URLs. It exposes no host path, and it is
        // precisely what `materialize-local` tells a non-host-local user to use
        // instead. Gating it would remove the only checkout a remote user has.
        if (!this.deps.handoffs) return this.json(res, 503, { error: 'local checkout handoff is unavailable' });
        try { return this.json(res, 200, (await this.deps.handoffs.checkout(checkoutMatch[1]!))); }
        catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
      }
      const materializeMatch = p.match(/^\/api\/tasks\/([^/]+)\/materialize-local$/);
      if (materializeMatch && method === 'POST') {
        if (!this.deps.handoffs) return this.json(res, 503, { error: 'local checkout handoff is unavailable' });
        if (!this.hostLocal) return this.json(res, 409, { error: `use the Git checkout handoff when ${(await this.siteName)} is not running on your machine` });
        const taskId = materializeMatch[1]!;
        const view = (await api.getTaskView(token, taskId, { live: true }).catch(liveViewUnavailable)) ?? (await store.getTask(taskId))?.lastView;
        if (!view) return this.json(res, 404, { error: 'task view is unavailable' });
        try { return this.json(res, 200, await this.deps.handoffs.materialize(taskId, view)); }
        catch (error) { return this.json(res, 409, { error: error instanceof Error ? error.message : String(error) }); }
      }
      const openCommandMatch = p.match(/^\/api\/tasks\/([^/]+)\/open-command$/);
      if (openCommandMatch && method === 'POST') {
        if (!this.deps.handoffs) return this.json(res, 503, { error: 'local checkout handoff is unavailable' });
        if (!this.hostLocal) return this.json(res, 409, { error: `file open commands are available only on the machine running ${(await this.siteName)}` });
        const taskId = openCommandMatch[1]!;
        const view = (await api.getTaskView(token, taskId, { live: true }).catch(liveViewUnavailable)) ?? (await store.getTask(taskId))?.lastView;
        if (!view) return this.json(res, 404, { error: 'task view is unavailable' });
        const body = await this.body(req);
        const line = body.line == null ? undefined : Number(body.line);
        if (line !== undefined && (!Number.isInteger(line) || line < 1))
          return this.json(res, 400, { error: 'line must be a positive integer' });
        const wiki = await this.deps.handoffs.wikiCitation(taskId, String(body.path ?? ''));
        if (wiki) return this.json(res, 200, wiki);
        try { return this.json(res, 200, await this.deps.handoffs.openFile(taskId, view, String(body.path ?? ''), line)); }
        catch (error) { return this.json(res, 409, { error: error instanceof Error ? error.message : String(error) }); }
      }
      const fileCheckoutMatch = p.match(/^\/api\/tasks\/([^/]+)\/file-checkout$/);
      if (fileCheckoutMatch && method === 'POST') {
        if (!this.deps.handoffs) return this.json(res, 503, { error: 'local checkout handoff is unavailable' });
        const taskId = fileCheckoutMatch[1]!;
        const view = (await api.getTaskView(token, taskId, { live: true }).catch(liveViewUnavailable)) ?? (await store.getTask(taskId))?.lastView;
        if (!view) return this.json(res, 404, { error: 'task view is unavailable' });
        const body = await this.body(req);
        const line = body.line == null ? undefined : Number(body.line);
        if (line !== undefined && (!Number.isInteger(line) || line < 1))
          return this.json(res, 400, { error: 'line must be a positive integer' });
        const wiki = await this.deps.handoffs.wikiCitation(taskId, String(body.path ?? ''));
        if (wiki) return this.json(res, 200, wiki);
        try { return this.json(res, 200,
          (await this.deps.handoffs.fileCheckout(taskId, view, String(body.path ?? ''), line))); }
        catch (error) { return this.json(res, 409, { error: error instanceof Error ? error.message : String(error) }); }
      }
      if (p === '/api/agent/git/publish' && method === 'POST') {
        try { return this.json(res, 200, await api.publishTaskBranch(token)); }
        catch (error) { return this.json(res, 409, { error: error instanceof Error ? error.message : String(error) }); }
      }
      if (p === '/api/agent/github/actions/workflows' && method === 'GET') {
        try { return this.json(res, 200, await api.listGithubActionsWorkflows(token, {
          taskId: url.searchParams.get('taskId') ?? undefined,
          repository: url.searchParams.get('repository') ?? undefined,
          page: url.searchParams.has('page') ? Number(url.searchParams.get('page')) : undefined,
          perPage: url.searchParams.has('perPage') ? Number(url.searchParams.get('perPage')) : undefined,
        })); } catch (error) { return this.json(res, errorStatus(error, 409),
          { error: error instanceof Error ? error.message : String(error) }); }
      }
      if (p === '/api/agent/github/actions/runs' && method === 'GET') {
        try {
          return this.json(res, 200, await api.listGithubActionsRuns(token, {
            taskId: url.searchParams.get('taskId') ?? undefined,
          repository: url.searchParams.get('repository') ?? undefined,
            branch: url.searchParams.get('branch') ?? undefined,
            event: url.searchParams.get('event') ?? undefined,
            status: (url.searchParams.get('status') as any) ?? undefined,
            workflow: url.searchParams.get('workflow') ?? undefined,
            page: url.searchParams.has('page') ? Number(url.searchParams.get('page')) : undefined,
            perPage: url.searchParams.has('perPage') ? Number(url.searchParams.get('perPage')) : undefined,
          }));
        } catch (error) { return this.json(res, errorStatus(error, 409),
          { error: error instanceof Error ? error.message : String(error) }); }
      }
      const githubActionsRun = p.match(/^\/api\/agent\/github\/actions\/runs\/(\d+)$/);
      if (githubActionsRun && method === 'GET') {
        try { return this.json(res, 200, await api.inspectGithubActionsRun(token, {
          taskId: url.searchParams.get('taskId') ?? undefined,
          repository: url.searchParams.get('repository') ?? undefined, runId: Number(githubActionsRun[1]),
          view: (url.searchParams.get('view') ?? undefined) as any,
          attempt: url.searchParams.has('attempt') ? Number(url.searchParams.get('attempt')) : undefined,
          jobId: url.searchParams.has('jobId') ? Number(url.searchParams.get('jobId')) : undefined,
          page: url.searchParams.has('page') ? Number(url.searchParams.get('page')) : undefined,
          perPage: url.searchParams.has('perPage') ? Number(url.searchParams.get('perPage')) : undefined,
          offsetLines: url.searchParams.has('offsetLines') ? Number(url.searchParams.get('offsetLines')) : undefined,
          tailLines: url.searchParams.has('tailLines') ? Number(url.searchParams.get('tailLines')) : undefined,
          maxChars: url.searchParams.has('maxChars') ? Number(url.searchParams.get('maxChars')) : undefined,
        })); }
        catch (error) { return this.json(res, errorStatus(error, 409),
          { error: error instanceof Error ? error.message : String(error) }); }
      }
      if (githubActionsRun && method === 'POST') {
        const b = await this.body(req);
        try { return this.json(res, 200, await api.manageGithubActionsRun(token, {
          taskId: b.taskId, repository: b.repository ? String(b.repository) : undefined, runId: Number(githubActionsRun[1]),
          action: String(b.action ?? '') as any,
        })); }
        catch (error) { return this.json(res, errorStatus(error, 409),
          { error: error instanceof Error ? error.message : String(error) }); }
      }
      if (p === '/api/agent/github/actions/dispatch' && method === 'POST') {
        const b = await this.body(req);
        try { return this.json(res, 200, await api.dispatchGithubActionsWorkflow(token, {
          taskId: b.taskId, repository: b.repository ? String(b.repository) : undefined,
          workflow: typeof b.workflow === 'number' ? b.workflow : String(b.workflow ?? ''),
          ref: String(b.ref ?? ''), inputs: b.inputs && typeof b.inputs === 'object' && !Array.isArray(b.inputs) ? b.inputs : undefined,
        })); }
        catch (error) { return this.json(res, errorStatus(error, 409),
          { error: error instanceof Error ? error.message : String(error) }); }
      }
      if (p === '/api/agent/git/import' && method === 'POST') {
        const b = await this.body(req);
        const attempt = b.attempt === undefined || b.attempt === null ? undefined : Number(b.attempt);
        try { return this.json(res, 200, await api.importTaskBranch(token, String(b.sourceTaskId ?? ''), Number.isInteger(attempt) ? { attempt } : {})); }
        catch (error) { return this.json(res, errorStatus(error, 409), { error: error instanceof Error ? error.message : String(error) }); }
      }
      // Another task's files, read-only, from its latest state (wiki features/task-files).
      const taskFiles = p.match(/^\/api\/tasks\/([^/]+)\/files(?:\/(read|search))?$/);
      if (taskFiles && method === 'GET') {
        const key = decodeURIComponent(taskFiles[1]!);
        const attemptText = url.searchParams.get('attempt');
        const attempt = attemptText ? Number(attemptText) : undefined;
        if (attempt !== undefined && !(Number.isInteger(attempt) && attempt > 0)) return this.json(res, 400, { error: 'attempt must be a positive whole number' });
        const number = (name: string) => { const value = url.searchParams.get(name); return value ? Number(value) : undefined; };
        const common = { ...(attempt !== undefined ? { attempt } : {}), ...(url.searchParams.get('projectId') ? { projectId: url.searchParams.get('projectId')! } : {}) };
        const path = url.searchParams.get('path') ?? '';
        try {
          res.setHeader('cache-control', 'private, no-store');
          if (taskFiles[2] === 'read') return this.json(res, 200, await api.readTaskFile(token, key, { ...common, path,
            ...(number('offset') ? { offset: number('offset') } : {}), ...(number('limit') ? { limit: number('limit') } : {}) }));
          if (taskFiles[2] === 'search') return this.json(res, 200, await api.searchTaskFiles(token, key, { ...common, path, query: url.searchParams.get('q') ?? '' }));
          return this.json(res, 200, await api.listTaskFiles(token, key, { ...common, path }));
        } catch (error) {
          return this.json(res, errorStatus(error, 502), { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (p === '/api/agent/git/refresh-upstream' && method === 'POST') {
        const b = await this.body(req);
        try { return this.json(res, 200, await api.refreshUpstream(token, b.branch ? String(b.branch) : undefined)); }
        catch (error) { return this.json(res, 409, { error: error instanceof Error ? error.message : String(error) }); }
      }
      if (p === '/api/agent/resource-candidates' && method === 'POST') {
        const b = await this.body(req);
        try { return this.json(res, 200, await api.proposeProjectResource(token, b as any)); }
        catch (error) { return this.json(res, errorStatus(error, 409),
          { error: error instanceof Error ? error.message : String(error) }); }
      }
      if (p === '/api/agent/escalate' && method === 'POST') {
        const b = await this.body(req);
        try {
          return this.json(res, 200, await api.escalateToHuman(token, {
            ...(typeof b.taskId === 'string' && b.taskId ? { taskId: b.taskId } : {}),
            audience: Array.isArray(b.audience) ? b.audience.map(String) : [],
            message: String(b.message ?? ''),
            ...(b.urgency ? { urgency: normalizeUrgency(b.urgency) } : {}),
          }));
        } catch (error) {
          return this.json(res, 409, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (p === '/api/agent/notify' && method === 'POST') {
        const b = await this.body(req);
        return this.json(res, 200, await api.notify(token, {
          to: Array.isArray(b.to) ? b.to.map(String) : [],
          message: String(b.message ?? ''),
          ...(b.urgency ? { urgency: normalizeUrgency(b.urgency) } : {}),
          ...(Array.isArray(b.agents) ? { agents: b.agents } : {}),
        }));
      }
      if (p === '/api/agent/permission-requests' && method === 'POST') {
        const b = await this.body(req);
        try {
          return this.json(res, 200, await api.requestPermission(token, {
            ...(b.projectIds !== undefined ? { projectIds: b.projectIds as string[] } : {}),
            ...(b.taskId ? { taskId: String(b.taskId) } : {}),
            capabilities: Array.isArray(b.capabilities) ? b.capabilities.map(String) : [],
            audience: Array.isArray(b.audience) ? b.audience.map(String) : [],
            reason: String(b.reason ?? ''),
            ...(b.urgency ? { urgency: normalizeUrgency(b.urgency) } : {}),
          }));
        } catch (error) {
          return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      const permissionWithdrawal = p.match(/^\/api\/agent\/permission-requests\/([^/]+)\/withdraw$/);
      if (permissionWithdrawal && method === 'POST') {
        const b = await this.body(req);
        try {
          return this.json(res, 200, await api.withdrawPermissionRequest(token, {
            requestId: decodeURIComponent(permissionWithdrawal[1]!),
            ...(b.reason ? { reason: String(b.reason) } : {}),
            ...(url.searchParams.get('organizationId') ? { organizationId: url.searchParams.get('organizationId')! } : {}),
          }));
        } catch (error) { return this.badRequest(res, error); }
      }
      // The project these act in decides the caller's authority, so it must be
      // in the URL (`?projectId=`), where the gateway scopes the session to it.
      const bodyScopedProject = (b: any) => requestedScope.projectId
        && (b.projectId === undefined || String(b.projectId) === requestedScope.projectId) ? requestedScope.projectId : undefined;
      const unscopedProject = 'pass the project as ?projectId= (it must match any projectId in the body)';
      if (p === '/api/authorization/escalation-targets' && method === 'POST') {
        const b = await this.body(req);
        const authorization = authorizationSelectionFromBody(b.authorization);
        if (!authorization) return this.json(res, 400, { error: 'authorization is required' });
        const projectId = bodyScopedProject(b);
        if (!projectId) return this.json(res, 400, { error: unscopedProject });
        try {
          const result = (await api.authorizationEscalationTargets(token, {
            projectId, authorization, credentialGrants: credentialGrantsFromBody(b.credentialGrants),
          }));
          const names = new Map(((await this.deps.identity?.listUsers()) ?? []).map((user) =>
            [user.id, { name: user.name, email: user.email }]));
          return this.json(res, 200, {
            ...result,
            users: result.users.map((user) => ({ ...user, ...names.get(user.id) })),
          });
        } catch (error) {
          return this.json(res, Number((error as any)?.status ?? 400), { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (p === '/api/authorization-requests') {
        if (method === 'POST') {
          const b = await this.body(req);
          const authorization = authorizationSelectionFromBody(b.authorization);
          if (!authorization || !b.target || typeof b.target !== 'object')
            return this.json(res, 400, { error: 'target and authorization are required' });
          const projectId = bodyScopedProject(b);
          if (!projectId) return this.json(res, 400, { error: unscopedProject });
          try {
            return this.json(res, 200, await api.requestAuthorization(token, {
              projectId, target: b.target as any, authorization,
              credentialGrants: credentialGrantsFromBody(b.credentialGrants),
              audience: Array.isArray(b.audience) ? b.audience.map(String) : [],
              reason: b.reason == null ? undefined : String(b.reason),
            }));
          } catch (error) {
            return this.json(res, Number((error as any)?.status ?? 400), { error: error instanceof Error ? error.message : String(error) });
          }
        }
        if (method === 'GET') {
          const organizationId = String(url.searchParams.get('organizationId') ?? '');
          if (!organizationId) return this.json(res, 400, { error: 'organizationId is required' });
          try {
            return this.json(res, 200, (await api.listAuthorizationRequests(token, {
              organizationId,
              status: (url.searchParams.get('status') || undefined) as any,
              taskId: url.searchParams.get('taskId') || undefined,
            })));
          } catch (error) {
            return this.json(res, Number((error as any)?.status ?? 400), { error: error instanceof Error ? error.message : String(error) });
          }
        }
      }
      const authorizationResolution = p.match(/^\/api\/authorization-requests\/([^/]+)\/resolve$/);
      if (authorizationResolution && method === 'POST') {
        const b = await this.body(req);
        const organizationId = String(url.searchParams.get('organizationId') ?? '');
        if (!organizationId) return this.json(res, 400, { error: 'organizationId is required' });
        if (b.action !== 'approve' && b.action !== 'deny' && b.action !== 'dismiss')
          return this.json(res, 400, { error: 'action must be approve | deny | dismiss' });
        try {
          return this.json(res, 200, await api.resolveAuthorizationRequest(token, {
            organizationId, requestId: authorizationResolution[1]!, action: b.action,
          }));
        } catch (error) {
          return this.json(res, Number((error as any)?.status ?? 400), { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (p === '/api/agent/escalation-targets' && method === 'GET') {
        // With what you would ask for: only those who can grant it, nearest first.
        const list = (name: string) => url.searchParams.getAll(name).flatMap((value) => value.split(',')).map((value) => value.trim()).filter(Boolean);
        const capabilities = list('capabilities');
        const projectIds = list('projectIds');
        try {
          if (capabilities.length || projectIds.length)
            return this.json(res, 200, await api.permissionGrantorsFor(token, { capabilities, projectIds }));
          return this.json(res, 200, (await api.humanEscalationTargets(token)));
        }
        catch (error) { return this.json(res, 409, { error: error instanceof Error ? error.message : String(error) }); }
      }
      if (p === '/api/permission-requests' && method === 'GET') {
        const organizationId = String(url.searchParams.get('organizationId') ?? '');
        const taskId = String(url.searchParams.get('taskId') ?? '');
        if (!organizationId || !taskId)
          return this.json(res, 400, { error: 'organizationId and taskId are required' });
        try {
          return this.json(res, 200, (await api.listPermissionRequests(token, {
            organizationId,
            taskId,
            status: (url.searchParams.get('status') as any) ?? undefined,
          })));
        } catch (error) {
          return this.json(res, error instanceof CapabilityError ? 403 : 400,
            { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (p === '/api/repository-access-requests' && method === 'GET') {
        const organizationId = String(url.searchParams.get('organizationId') ?? '');
        const taskId = String(url.searchParams.get('taskId') ?? '');
        if (!organizationId || !taskId) return this.json(res, 400, { error: 'organizationId and taskId are required' });
        try { return this.json(res, 200, await api.listRepositoryAccessRequests(token, { organizationId, taskId })); }
        catch (error) { return this.badRequest(res, error); }
      }
      const repositoryAccessResolution = p.match(/^\/api\/repository-access-requests\/([^/]+)\/resolve$/);
      if (repositoryAccessResolution && method === 'POST') {
        const organizationId = String(url.searchParams.get('organizationId') ?? '');
        const action = String((await this.body(req)).action ?? '');
        if (!organizationId) return this.json(res, 400, { error: 'organizationId is required' });
        if (action !== 'approve' && action !== 'deny' && action !== 'dismiss')
          return this.json(res, 400, { error: 'action must be approve | deny | dismiss' });
        try {
          return this.json(res, 200, await api.resolveRepositoryAccessRequest(token,
            { organizationId, requestId: repositoryAccessResolution[1]!, action }));
        } catch (error) { return this.badRequest(res, error); }
      }
      const permissionResolution = p.match(/^\/api\/permission-requests\/([^/]+)\/resolve$/);
      if (permissionResolution && method === 'POST') {
        const organizationId = String(url.searchParams.get('organizationId') ?? '');
        const b = await this.body(req);
        const action = String(b.action ?? '');
        if (!organizationId) return this.json(res, 400, { error: 'organizationId is required' });
        if (action !== 'approve' && action !== 'deny' && action !== 'dismiss')
          return this.json(res, 400, { error: 'action must be approve | deny | dismiss' });
        try {
          return this.json(res, 200, await api.resolvePermissionRequest(token, {
            organizationId,
            requestId: permissionResolution[1]!,
            action,
          }));
        } catch (error) {
          // 403 not routed to you, 404 no such request, 409 already decided.
          return this.json(res, errorStatus(error, 400), { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (p === '/api/agent/collaboration/request' && method === 'POST') {
        const b = await this.body(req);
        try {
          return this.json(res, 202, await api.requestAgentAction(token, {
            taskId: String(b.taskId ?? ''),
            role: b.role ? String(b.role) : undefined,
            action: String(b.action ?? '') as 'publish_branch',
            message: b.message ? String(b.message) : undefined,
          }));
        } catch (error) {
          return this.json(res, error instanceof CapabilityError ? 403 : 409, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      const collaborationCancel = p.match(/^\/api\/agent\/collaboration\/([^/]+)\/cancel$/);
      if (collaborationCancel && method === 'POST') {
        try {
          return this.json(res, 200, await api.cancelAgentAction(token, collaborationCancel[1]!));
        } catch (error) {
          return this.json(res, error instanceof CapabilityError ? 403 : 409, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      const desktopMatch = p.match(/^\/api\/tasks\/([^/]+)\/desktop$/);
      if (desktopMatch && method !== 'POST') return this.json(res, 405, { error: 'use POST to open a desktop' });
      if (desktopMatch && method === 'POST') {
        const taskId = desktopMatch[1]!;
        const task = (await store.getTask(taskId));
        const handle = worldHandleForView(task?.lastView, taskId, task ? (await store.effectiveProjectConfig(task.projectId)) : undefined);
        if (!handle) return this.json(res, 404, { error: 'no world for this task' });
        let access: Awaited<ReturnType<NonNullable<GatewayDeps['worldAccess']>['open']>> | undefined;
        try {
          access = this.deps.worldAccess
            ? await this.deps.worldAccess.open(taskId, handle, { dedicated: true })
            : undefined;
          const world = access?.world ?? await this.deps.worlds.open(handle);
          if (!world.desktopSession) throw new Error('this world has no desktop experience');
          const desktop = await world.desktopSession();
          const expiresAt = Date.now() + 5 * 60_000;
          if (access?.runnerLeaseId && task) {
            const project = (await store.getProject(task.projectId))!;
            (await store.createPreviewLease({ id: newId('desktop'), organizationId: project.organizationId!,
              projectId: project.id, taskId, worldId: access.handle.id, generation: access.handle.generation ?? 1,
              port: 6080, public: false, runnerLeaseId: access.runnerLeaseId, provider: access.handle.kind,
              createdBy: authRecord?.principal ?? session.user, createdAt: Date.now(), expiresAt }));
          }
          return this.json(res, 200, { ...desktop, expiresAt });
        } catch (error) {
          await access?.release();
          return this.json(res, 409, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      const refreshFromGithub = p.match(/^\/api\/tasks\/([^/]+)\/refresh-from-github$/);
      if (refreshFromGithub && method === 'POST') {
        if (!this.deps.handoffs) return this.json(res, 503, { error: 'local checkout handoff is unavailable' });
        const taskId = refreshFromGithub[1]!;
        const view = (await api.getTaskView(token, taskId, { live: true }).catch(liveViewUnavailable)) ?? (await store.getTask(taskId))?.lastView;
        if (!view) return this.json(res, 404, { error: 'task view is unavailable' });
        try { return this.json(res, 200, await this.deps.handoffs.refresh(taskId, view)); }
        catch (error) { return this.json(res, 409, { error: error instanceof Error ? error.message : String(error) }); }
      }
      // ── review actions (SPEC §5.5): click-to-verify affordances ──
      // Start a "run" action (or resolve an "open" one). The command is looked up
      // from the task's stored review info by index — the client only sends the
      // index, so it can never inject an arbitrary command. A file is opened by
      // its target (which must be an attached one): attaching again may have
      // moved it from the index an older page knows.
      const raStartMatch = p.match(/^\/api\/tasks\/([^/]+)\/review-action$/);
      if (raStartMatch && method === 'POST') {
        const taskId = raStartMatch[1]!;
        const b = await this.body(req);
        // Opening a file needs only its target, which the stored view (what the
        // page shows) names: no workflow query, which costs seconds when the
        // workflow must replay. Anything else is resolved from the AUTHORITATIVE
        // live view (the stored lastView can lag the workflow), by index — the
        // client never supplies the command, so only agent-authored actions are runnable.
        const record = await store.getTask(taskId);
        const stored = record?.lastView;
        const shown = stored && (await store.withPendingReviewInfoAsync(taskId, stored));
        const target = typeof b.target === 'string' ? b.target : undefined;
        const requested = (from: typeof stored) => target === undefined ? from?.reviewInfo?.actions?.[Number(b.index)]
          : from?.reviewInfo?.actions?.find((a) => a.kind === 'open' && a.target === target);
        const opensFile = requested(shown)?.kind === 'open';
        // Skipping the query must not skip what it checks: reading the task.
        if (opensFile) {
          const readable = await this.authz.check(token, 'task:read', { projectId: record!.projectId, taskId });
          if (!readable.ok) throw new CapabilityError(readable.reason ?? 'denied: task:read');
        }
        const view = opensFile ? shown
          : (await api.getTaskView(token, taskId, { live: true }).catch(liveViewUnavailable)) ?? stored;
        const action = requested(view);
        if (!action) return this.json(res, 404, { error: target === undefined ? 'no such review action' : 'This file is no longer attached' });
        const task = record;
        if (action.kind === 'payment') {
          const request = action.requestId ? (await store.getPaymentSpendRequest(action.requestId)) : undefined;
          const organizationId = task ? (await store.getProject(task.projectId))?.organizationId : undefined;
          if (!request || request.taskId !== taskId || request.organizationId !== organizationId)
            return this.json(res, 404, { error: 'spend request not found for this task' });
          // Who decides it is its card's (decideSpend); a page that still showed
          // the buttons (another tab, a second click) tells the agent nothing twice (#960).
          const decided = await this.decideSpend(token, authRecord!, callerIdentity, request,
            action.operation === 'deny' ? 'deny' : 'approve', { always: action.operation === 'always' });
          return this.json(res, decided.status, decided.status === 200 ? { kind: 'payment', ...decided.body } : decided.body);
        }
        const handle = worldHandleForView(view, taskId, task ? (await store.effectiveProjectConfig(task.projectId)) : undefined);
        if (action.kind === 'open') {
          const target = String(action.target ?? '');
          if (/^https?:\/\//i.test(target)) return this.json(res, 200, { kind: 'open', url: target, external: true });
          if (!target) return this.json(res, 400, { error: 'open action has no target' });
          // A signed URL, so the viewer can play, show or download it with
          // no header (and nothing is fetched here); the type it will be served
          // as decides how the viewer presents it.
          const saved = await savedReviewArtifact(store, taskId, target);
          const name = saved?.name ?? (path.posix.basename(target.replace(/\\/g, '/')) || 'artifact');
          const mediaType = untrustedContentHeaders(saved?.mediaType
            ?? ARTIFACT_MIME[path.extname(name).toLowerCase()] ?? 'application/octet-stream', name)['content-type']!;
          // A saved file comes from the artifact edge when there is one: the
          // nearest Cloudflare location reads it from the bucket, instead of
          // every byte crossing this server (wiki features/review-artifacts).
          const edge = saved && artifactEdge();
          const headers = saved && untrustedContentHeaders(saved.mediaType, saved.name);
          const signed = edge && saved && headers
            ? `${edge.url}/${await signArtifactEdgeToken({ key: saved.objectKey, bytes: saved.bytes, sha256: saved.sha256,
              type: headers['content-type']!, disposition: headers['content-disposition']!.startsWith('attachment') ? 'attachment' : 'inline',
              csp: headers['content-security-policy']!, name: saved.name, expiresAt: Date.now() + ArtifactUrls.TTL_MS }, edge.key)}/${encodeURIComponent(name)}`
            : `/api/artifact-content/${await this.artifactUrls.mint({ taskId, path: target,
              ...(saved ? { artifact: saved.id } : {}) })}/${encodeURIComponent(name)}`;
          return this.json(res, 200, { kind: 'open', url: signed, external: false, name, mediaType,
            ...(saved ? { bytes: saved.bytes, artifact: saved.id } : {}) });
        }
        // kind: 'run'
        if (!action.command) return this.json(res, 400, { error: 'run action has no command' });
        if (!handle) return this.json(res, 400, { error: 'no world for this task yet' });
        const rec = await this.reviewActions.start({
          taskId,
          world: handle,
          label: action.label,
          command: action.command,
          server: action.server,
          openUrls: action.openUrls,
        });
        return this.json(res, 200, { kind: 'run', procId: rec.procId, server: rec.server, openUrls: rec.openUrls });
      }
      // The capability check above scoped to the task in the path; the process
      // id must belong to that task too, or a caller could read (or stop) another
      // tenant's review action — or interactive terminal — by guessing its id.
      const raStopMatch = p.match(/^\/api\/tasks\/([^/]+)\/review-action\/([^/]+)\/stop$/);
      if (raStopMatch && method === 'POST') {
        if (!(await this.reviewActionBelongsTo(raStopMatch[2]!, raStopMatch[1]!))) return this.json(res, 404, { error: 'no such action process' });
        return this.json(res, 200, { ok: (await this.reviewActions.stop(raStopMatch[2]!)) });
      }
      const raStatusMatch = p.match(/^\/api\/tasks\/([^/]+)\/review-action\/([^/]+)$/);
      if (raStatusMatch && method === 'GET') {
        const st = (await this.reviewActionBelongsTo(raStatusMatch[2]!, raStatusMatch[1]!)) ? (await this.reviewActions.status(raStatusMatch[2]!)) : undefined;
        return this.json(res, st ? 200 : 404, st ?? { error: 'no such action process' });
      }
      const artifactMatch = p.match(/^\/api\/tasks\/([^/]+)\/artifact$/);
      if (artifactMatch && (method === 'GET' || method === 'HEAD')) {
        return this.serveArtifact(req, res, artifactMatch[1]!, url.searchParams.get('path') ?? '');
      }
      const artifactList = p.match(/^\/api\/tasks\/([^/]+)\/artifacts$/);
      if (artifactList && method === 'GET') return this.json(res, 200, (await store.listPromotedArtifacts(artifactList[1]!)));
      const artifactPromote = p.match(/^\/api\/tasks\/([^/]+)\/artifacts\/promote$/);
      if (artifactPromote && method === 'POST') {
        if (!this.deps.objects) return this.json(res, 503, { error: 'promoted artifact storage is not configured' });
        const taskId = artifactPromote[1]!;
        const task = (await store.getTask(taskId));
        const project = task ? (await store.getProject(task.projectId)) : undefined;
        const b = await this.body(req);
          const relPath = String(b.path ?? '');
        if (!task || !project?.organizationId || !relPath) return this.json(res, 400, { error: 'task and artifact path are required' });
        const handle = worldHandleForView(task.lastView, taskId, (await store.effectiveProjectConfig(project)));
        if (!handle) return this.json(res, 404, { error: 'no world for this task' });
        let access: Awaited<ReturnType<NonNullable<GatewayDeps['worldAccess']>['open']>> | undefined;
        try {
          access = this.deps.worldAccess ? await this.deps.worldAccess.open(taskId, handle) : undefined;
          const world = access?.world ?? await this.deps.worlds.open(handle);
          const data = await world.readFileBuffer(worldWorkingRelativePath(handle, relPath));
          if (data.length > MAX_REVIEW_ARTIFACT_BYTES) return this.json(res, 413, { error: 'artifact exceeds 100 MiB' });
          const id = newId('artifact');
          const name = String(b.name ?? path.basename(relPath)).slice(0, 240) || 'artifact';
          // The type is derived from the name, never taken from the request: a
          // caller-chosen `text/html` would be echoed back inline on this origin.
          const mediaType = ARTIFACT_MIME[path.extname(name).toLowerCase()] ?? 'application/octet-stream';
          const objectKey = `artifacts/${project.organizationId}/${project.id}/${taskId}/${id}`;
          const managedStorage = (await store.listStorageLocations(project.organizationId)).find((location) => location.kind === 'managed');
          if (managedStorage) (await store.reserveStorageUpload(`artifact:${id}`, project.organizationId, managedStorage.id,
            data.length, Date.now() + 60 * 60_000));
          try { await this.deps.objects.put(objectKey, data, mediaType); }
          catch (error) { if (managedStorage) (await store.releaseStorageUpload(`artifact:${id}`)); throw error; }
          const ttlMs = b.ttlMs == null ? undefined : Math.max(60_000, Math.min(Number(b.ttlMs), 365 * 24 * 60 * 60 * 1000));
          let artifact: Awaited<ReturnType<Store['savePromotedArtifact']>>;
          try {
            artifact = (await store.savePromotedArtifact({ id, organizationId: project.organizationId, projectId: project.id,
              taskId, objectKey, sha256: crypto.createHash('sha256').update(data).digest('hex'), bytes: data.length,
              mediaType, name, createdAt: Date.now(), ...(ttlMs ? { expiresAt: Date.now() + ttlMs } : {}) }));
            (await store.recordUsage({ id: `usage:artifact:${id}`, organizationId: project.organizationId,
              projectId: project.id, taskId, worldId: handle.id, provider: 'managed-object-store',
              kind: 'resource.storage', quantity: data.length, unit: 'byte', costMicros: 0, fundingSource: 'managed',
              startedAt: artifact.createdAt, endedAt: artifact.createdAt, metadata: { artifactId: id, mediaType } }));
          } catch (error) {
            await this.deps.objects.delete(objectKey).catch(() => undefined);
            throw error;
          } finally { if (managedStorage) (await store.releaseStorageUpload(`artifact:${id}`)); }
          return this.json(res, 200, artifact);
        } finally { await access?.release(); }
      }
      const promotedArtifact = p.match(/^\/api\/artifacts\/([^/]+)$/);
      if (promotedArtifact) {
        const artifact = (await store.getPromotedArtifact(promotedArtifact[1]!));
        if (!artifact || (artifact.expiresAt != null && artifact.expiresAt <= Date.now())) return this.json(res, 404, { error: 'artifact not found' });
        if (method === 'GET' || method === 'HEAD') return this.serveSavedArtifact(req, res, artifact);
        if (method === 'DELETE') {
          (await store.deletePromotedArtifact(artifact.id));
          await this.deps.objects?.delete(artifact.objectKey);
          return this.json(res, 200, { ok: true });
        }
      }
      const previewMatch = p.match(/^\/api\/tasks\/([^/]+)\/preview\/(\d+)(\/.*)?$/);
      if (previewMatch) return this.json(res, 405,
        { error: 'create a preview with POST /api/tasks/:id/preview-leases' });
      const previewLeases = p.match(/^\/api\/tasks\/([^/]+)\/preview-leases$/);
      if (previewLeases && method === 'GET') return this.json(res, 200,
        (await store.listPreviewLeases(previewLeases[1]!)).map((lease) => ({ ...lease, tokenHash: undefined })));
      if (previewLeases && method === 'POST') {
        const taskId = previewLeases[1]!;
        const task = (await store.getTask(taskId));
        const project = task ? (await store.getProject(task.projectId)) : undefined;
        const handle = worldHandleForView(task?.lastView, taskId, project ? (await store.effectiveProjectConfig(project)) : undefined);
        const b = await this.body(req);
        const port = Number(b.port);
        if (!task || !project?.organizationId || !handle) return this.json(res, 404, { error: 'task world not found' });
        if (!Number.isInteger(port) || port < 1 || port > 65_535) return this.json(res, 400, { error: 'invalid preview port' });
        if (!reviewPorts(task.lastView).has(port)) return this.json(res, 400, { error: 'port was not declared by a review action' });
        const ttlMs = Math.max(60_000, Math.min(Number(b.ttlMs ?? 60 * 60_000), 24 * 60 * 60_000));
        const isPublic = b.public === true;
        // Isolated previews cannot use the main-app session cookie by design,
        // so private and public leases both get a scoped bearer. Locally, a
        // private lease keeps the convenient authenticated-session behavior.
        const tokenRequired = isPublic || Boolean(configuredPreviewOrigin());
        const rawToken = tokenRequired ? newPreviewToken() : undefined;
        let runnerLeaseId: string | undefined;
        if (this.deps.worlds.get(handle.kind).capabilities?.remote && this.deps.runners)
          runnerLeaseId = (await this.deps.runners.acquire({ project, taskId, worldId: handle.id, provider: handle.kind })).leaseId;
        let lease: import('../domain/types.js').PreviewLease;
        try {
          lease = (await store.createPreviewLease({ id: newId('preview'), organizationId: project.organizationId,
            projectId: project.id, taskId, worldId: handle.id, generation: handle.generation ?? 1, port,
            public: isPublic, ...(rawToken ? { tokenHash: hashPreviewToken(rawToken) } : {}),
            runnerLeaseId, provider: handle.kind, createdBy: authRecord?.principal ?? session.user,
            createdAt: Date.now(), expiresAt: Date.now() + ttlMs }));
        } catch (error) {
          if (runnerLeaseId) (await this.deps.runners?.release(runnerLeaseId, handle.kind));
          throw error;
        }
        return this.json(res, 200, { ...lease, tokenHash: undefined,
          url: previewLeaseUrl(lease, '/', rawToken) });
      }
      const previewLease = p.match(/^\/api\/preview-leases\/([^/]+)$/);
      if (previewLease && method === 'DELETE') {
        const lease = (await store.revokePreviewLease(previewLease[1]!));
        if (!lease) return this.json(res, 404, { error: 'preview lease not found' });
        const handle = (await store.currentWorld(lease.worldId)) as import('../world/types.js').WorldHandle | undefined;
        if (handle && this.deps.worldAccess) await this.deps.worldAccess.releaseLeaseAndParkIfIdle(handle, lease.runnerLeaseId);
        else if (lease.runnerLeaseId) (await this.deps.runners?.release(lease.runnerLeaseId, lease.provider));
        return this.json(res, 200, { ok: true });
      }
      // Conversation file links are readable wherever the conversation itself
      // is readable. They use the same world confinement as review artifacts,
      // but unknown extensions default to inline text for a useful source view.
      const fileMatch = p.match(/^\/api\/tasks\/([^/]+)\/file$/);
      if (fileMatch && (method === 'GET' || method === 'HEAD')) {
        return this.serveArtifact(req, res, fileMatch[1]!, url.searchParams.get('path') ?? '', true);
      }
      const timingMatch = p.match(/^\/api\/tasks\/([^/]+)\/timing$/);
      if (timingMatch && method === 'GET') return this.json(res, 200, await api.taskTiming(token, timingMatch[1]!));
      const eventsMatch = p.match(/^\/api\/tasks\/([^/]+)\/events$/);
      if (eventsMatch && method === 'GET' && url.searchParams.has('steps')) {
        // `steps=N`: the console's task page reads steps, not events (src/platform/step-window.ts).
        const steps = conversationWindowSize(url.searchParams.get('steps'));
        const turn = url.searchParams.get('turn') ?? undefined;
        const before = url.searchParams.has('before') ? Number(url.searchParams.get('before')) : undefined;
        if (!steps || (before !== undefined && (!Number.isSafeInteger(before) || before < 0)))
          return this.json(res, 400, { error: `steps must be a whole number from 1 to ${CONVERSATION_WINDOW_MAX}, and before an event's seq` });
        return this.json(res, 200, await api.taskSteps(token, eventsMatch[1]!, { limit: steps, turn, before }));
      }
      if (eventsMatch && method === 'GET' && url.searchParams.has('turns')) {
        const turns = conversationWindowSize(url.searchParams.get('turns'));
        const before = Number(url.searchParams.get('before'));
        const after = url.searchParams.has('after') ? Number(url.searchParams.get('after')) : undefined;
        if (!turns || !Number.isSafeInteger(before) || before <= 0 || (after !== undefined && (!Number.isSafeInteger(after) || after < 0 || after > before)))
          return this.json(res, 400, { error: `turns must be a whole number from 1 to ${CONVERSATION_WINDOW_MAX}, and before (and after) times in milliseconds` });
        return this.json(res, 200, await api.taskTurns(token, eventsMatch[1]!, turns, before, after));
      }
      if (eventsMatch && method === 'GET') {
        const since = Number(url.searchParams.get('since') ?? '0');
        const rawLimit = Number(url.searchParams.get('limit') ?? '0');
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 1_000) : undefined;
        return this.json(res, 200, await api.taskEvents(token, eventsMatch[1]!, since, limit));
      }
      const agentsMatch = p.match(/^\/api\/tasks\/([^/]+)\/agents$/);
      if (agentsMatch && method === 'GET') return this.json(res, 200, await api.listTaskAgents(token, agentsMatch[1]!));
      const conversationMatch = p.match(/^\/api\/tasks\/([^/]+)\/conversation$/);
      if (conversationMatch && method === 'GET') return this.json(res, 200, await api.taskConversation(token, conversationMatch[1]!, url.searchParams.get('role') ?? 'do'));
      const forkHistoryMatch = p.match(/^\/api\/tasks\/([^/]+)\/fork-history$/);
      if (forkHistoryMatch && method === 'GET') return this.json(res, 200, await api.taskForkHistory(token, forkHistoryMatch[1]!, url.searchParams.get('role') ?? 'do'));
      const conversationDownloadMatch = p.match(/^\/api\/tasks\/([^/]+)\/conversation\.jsonl$/);
      if (conversationDownloadMatch && method === 'GET') {
        const taskId = conversationDownloadMatch[1]!;
        const task = (await store.getTask(taskId));
        if (!task) return this.json(res, 404, { error: 'task not found' });
        const requestedRole = url.searchParams.get('role') ?? 'do';
        if (!/^[a-z0-9_-]+$/i.test(requestedRole)) return this.json(res, 400, { error: 'invalid agent role' });
        // Keep the raw native file behind the same service-level authorization as
        // the ordinary conversation API. Native JSONL is what the provider CLI
        // can actually fork; a re-serialized UI transcript is not resumable.
        const conversation = await api.taskConversation(token, taskId, requestedRole);
        const view = await api.getTaskView(token, taskId).catch(() => task.lastView);
        try {
          const objects = this.deps.objects ?? new LocalObjectStore(paths().objects);
          const boundId = url.searchParams.get('exportId');
          let data: Buffer, filename: string, source: string, warnings: PanagentWarning[] = [];
          const openCode = boundId ? undefined : await storedOpenCodeSession(store, taskId, requestedRole);
          const openCodeData = await openCode?.read();
          if (openCode && openCodeData) {
            data = openCodeData;
            filename = `opencode-${openCode.id}.json`;
            source = 'native';
          } else if (boundId) {
            const exported = await readCodexConversationExport(objects, taskId, requestedRole, boundId, store);
            ({ data, filename, source, warnings } = exported);
          } else {
            const stored = (await storedConversationSession(store, taskId, task.intentId, requestedRole,
              view?.agents?.[requestedRole]?.provider, false, this.deps.histories));
            const provider = stored.provider;
            if (!provider || (!stored.source && !conversation.messages.length))
              return this.json(res, 404, { error: 'this agent does not have a downloadable conversation' });
            const sessionId = stored.id ?? conversationExportSessionId(taskId, requestedRole, provider);
            const generate = () => exportConversationWithPanagent({ messages: conversation.messages,
              provider, sessionId, title: `${task.title} · ${requestedRole}`, cwd: view?.worldPath });
            if (provider === 'codex') {
              const exported = await createCodexConversationExport(objects, taskId, requestedRole, sessionId,
                stored.home && stored.id ? { home: stored.home } : { generated: await generate() }, store,
                (await (await this.taskSecrets(taskId)).refresh()));
              ({ data, filename, source, warnings } = exported);
            } else {
              if (stored.source) data = await fs.promises.readFile(stored.source);
              else ({ data, warnings } = await generate());
              filename = `${provider}-${sessionId}.jsonl`.replace(/[^a-zA-Z0-9_.-]/g, '_');
              source = stored.source ? 'native' : 'generated';
            }
          }
          // The provider's own file stays intact for resume; the copy served is
          // masked byte for byte of everything the task received (SS-3).
          data = (await (await this.taskSecrets(taskId)).refresh()).mask(data);
          const warningsHeader = conversionWarningsHeader(warnings);
          res.writeHead(200, {
            'content-type': filename.endsWith('.json') ? 'application/json; charset=utf-8' : 'application/x-ndjson; charset=utf-8',
            'content-disposition': `attachment; filename="${filename}"`,
            'content-length': String(data.length),
            'cache-control': 'private, no-store',
            'x-content-type-options': 'nosniff',
            'x-karmax-conversation-source': source,
            ...(warningsHeader ? { 'x-karmax-conversation-warnings': warningsHeader } : {}),
            'x-karmax-cell': this.deps.cellId ?? 'local',
          });
          return void res.end(data);
        } catch (error) {
          if (error instanceof ConversationExportExpired) return this.json(res, 410, { error: error.message });
          return this.json(res, 409, { error: `conversation export failed: ${error instanceof Error ? error.message : String(error)}` });
        }
      }
      const explanationMatch = p.match(/^\/api\/tasks\/([^/]+)\/explanations$/);
      if (explanationMatch) {
        const taskId = explanationMatch[1]!;
        const task = (await store.getTask(taskId));
        if (!task) return this.json(res, 404, { error: 'task not found' });
        if (method === 'GET') {
          // Explanations are sparse and loaded outside the task page's bounded
          // event window. Recover the original provider message with each older
          // annotation so the browser can still place it directly beneath its
          // source instead of treating it as an orphan at the end of the thread.
          const explanations = (await __asyncCollections.map((await store.eventsOfType(taskId, 'conversation.explanation')), async (event) => {
            if (event.payload?.sourceEvent || !String(event.payload?.sourceKey ?? '').startsWith('activity:')) return event;
            const seq = Number(String(event.payload.sourceKey).slice('activity:'.length));
            const sourceEvent = Number.isSafeInteger(seq) ? (await store.eventBySeq(taskId, seq)) : undefined;
            if (sourceEvent?.type !== 'agent.activity' || sourceEvent.payload?.role !== event.payload?.role
              || sourceEvent.payload?.kind !== 'message') return event;
            return { ...event, payload: { ...event.payload, sourceEvent } };
          }));
          return this.json(res, 200, explanations);
        }
        if (method !== 'POST') return this.json(res, 405, { error: 'method not allowed' });
        if (!EXPLANATIONS_ENABLED) return this.json(res, 404, { error: EXPLANATIONS_OFF });
        const project = (await store.getProject(task.projectId));
        if (!project) return this.json(res, 404, { error: 'task project not found' });
        const body = await this.body(req);
        const role = typeof body.role === 'string' && /^[a-z0-9_-]+$/i.test(body.role) ? body.role : 'do';
        const sourceKey = typeof body.sourceKey === 'string' ? body.sourceKey.slice(0, 500) : '';
        const conversation = await api.taskConversation(token, taskId, role);
        let message: string | undefined;
        let sourceEvent: Awaited<ReturnType<typeof store.eventBySeq>>;
        let sourceRequest: { text: string; ts: number } | undefined;
        let userContext: string[] = [];
        if (sourceKey.startsWith('input-request:')) {
          const saved = (await store.eventsOfType(taskId, 'conversation.explanation'))
            .find((event) => event.payload?.role === role && event.payload?.sourceKey === sourceKey && event.payload?.sourceRequest);
          if (saved) {
            const source = saved.payload.sourceRequest as { text?: unknown; ts?: unknown };
            if (typeof source.text === 'string' && typeof source.ts === 'number') {
              sourceRequest = { text: source.text, ts: source.ts };
            }
          } else {
            const view = await api.getTaskView(token, taskId);
            const followUp = view?.actions.find((action) => action.name === 'followUp');
            const detail = view?.waitingFor?.detail?.trim();
            if (!view || view.status !== 'waiting' || view.waitingFor?.kind !== 'human' || !detail
              || !followUp || (followUp.roles?.length && !followUp.roles.includes(role))
              || sourceKey !== `input-request:${view.updatedAt}` || body.inputRequest !== detail) {
              return this.json(res, 409, { error: 'This input request has changed. Refresh the conversation and try again.' });
            }
            sourceRequest = { text: detail, ts: view.updatedAt };
          }
          message = sourceRequest?.text;
          userContext = conversation.messages.filter((item) => item.role === 'user'
            && (!Number(item.ts) || Number(item.ts) <= Number(sourceRequest?.ts))).map((item) => item.text);
        } else if (sourceKey.startsWith('message:')) {
          const id = sourceKey.slice('message:'.length);
          const index = conversation.messages.findIndex((item) => item.id === id && item.role === 'agent');
          if (index >= 0) {
            message = conversation.messages[index]!.text;
            userContext = conversation.messages.slice(0, index)
              .filter((item) => item.role === 'user').map((item) => item.text);
          }
        } else if (sourceKey.startsWith('activity:')) {
          const seq = Number(sourceKey.slice('activity:'.length));
          const candidate = Number.isSafeInteger(seq) ? (await store.eventBySeq(taskId, seq)) : undefined;
          const event = candidate?.type === 'agent.activity' && candidate.payload?.role === role
            && candidate.payload?.kind === 'message' ? candidate : undefined;
          if (event) {
            sourceEvent = event;
            message = String(event.payload.title ?? '');
            userContext = conversation.messages.filter((item) => item.role === 'user'
              && (!Number(item.ts) || Number(item.ts) <= Number(event.ts))).map((item) => item.text);
          }
        }
        if (!message?.trim()) return this.json(res, 404, { error: 'agent message not found' });
        if (message.length > 500_000) return this.json(res, 400, { error: 'agent message is too long to explain' });
        let totalContext = 0;
        userContext = userContext.slice(-100).reverse().filter((text) => {
          if (totalContext + text.length > 500_000) return false;
          totalContext += text.length;
          return true;
        }).reverse();
        const defaults = (await this.explanationSettings(project.id)).effective;
        let settings: ExplanationSettings;
        let provider: string;
        try {
          settings = normalizeExplanationSettings(body.settings, defaults);
          provider = explanationProvider(settings.endpoint);
        } catch (error) {
          return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
        // Where the organization's key goes is a settings decision (RT-2): anyone
        // explaining a message may switch between known providers' own APIs, but
        // any other endpoint needs the authority that could save it as the default.
        if (settings.endpoint !== defaults.endpoint && !knownProviderEndpoint(settings.endpoint)
          && !(await this.authz.check(token, 'project:settings:write',
            { projectId: project.id, organizationId: project.organizationId, taskId })).ok)
          return this.json(res, 403, { error: 'Only someone who can change this project\'s explanation settings can use another endpoint' });
        const apiKey = (await this.explanationApiKey(provider, project.organizationId ?? 'org_personal', project.id, taskId));
        if (!apiKey) return this.json(res, 400, {
          error: `API key for ${provider} not found`,
          code: 'explanation_api_key_missing',
          provider,
        });
        try {
          // A hosted cell shares its network with every tenant: only public
          // HTTPS endpoints, resolved once and pinned (no DNS rebinding).
          const explanation = await requestExplanation({ settings, apiKey, message, userContext,
            ...(this.deps.hosted ? { fetchImpl: publicModelFetch } : {}) });
          const event = { taskId, type: 'conversation.explanation', ts: Date.now(), payload: {
            role, sourceKey, text: explanation, provider, model: settings.model,
            ...(sourceEvent ? { sourceEvent } : {}),
            ...(sourceRequest ? { sourceRequest } : {}),
          } };
          const seq = (await this.emitTaskEvent(event));
          return this.json(res, 200, { ...event, seq });
        } catch (error) {
          return this.json(res, 502, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      const forkAgentMatch = p.match(/^\/api\/tasks\/([^/]+)\/fork-agent$/);
      if (forkAgentMatch && method === 'POST') {
        const b = await this.body(req);
        return this.json(res, 200, await api.forkTaskAgent(token, { ...b, taskId: forkAgentMatch[1]! }));
      }
      const sessMatch = p.match(/^\/api\/tasks\/([^/]+)\/sessions$/);
      if (sessMatch && method === 'GET') {
        const id = sessMatch[1]!;
        const metadataOnly = url.searchParams.get('metadata') === '1';
        const t = (await store.getTask(id));
        // Include the exact effective agent selection captured at queue time (and
        // kept current after an accepted in-flight retune). Besides powering the
        // CLI fork command, the expanded task form uses this to prefill a newly
        // selected fork with the source agent's provider/model/effort.
        const view = await api.getTaskView(token, id).catch(liveViewUnavailable);
        const agents = view?.agents;
        const transcriptRoles = (view?.transcripts ?? []).map((transcript) => transcript.role);
        const roles = [...new Set(['do', 'merge', ...(RESOLVE_AGENT_ENABLED ? ['resolve'] : []), 'confirm', ...transcriptRoles])];
        const out: Record<string, { id: string; home?: string; provider?: string; model?: string; effort?: AgentSpec['effort'];
          exportId?: string; downloadable?: boolean; generated?: boolean; filename?: string;
          downloadUrl?: string; requiredCodexVersion?: string; exportError?: string }> = {};
        for (const role of roles) {
          const sessionTaskId = role === 'confirm' ? (t?.intentId ?? id) : id;
          const s = (await store.kvGet(`session:${sessionTaskId}:${role}`));
          let home: string | undefined;
          let provider: string | undefined;
          let model: string | undefined;
          let effort: AgentSpec['effort'];
          const meta = (await store.kvGet(`sessionmeta:${sessionTaskId}:${role}`));
          if (meta) {
            try {
              const m = JSON.parse(meta);
              home = m.home || undefined;
              provider = m.provider || undefined;
              model = m.model || undefined;
              effort = m.effort || undefined;
            } catch { /* ignore */ }
          }
          const spec = agents?.[role];
          const openCode = await storedOpenCodeSession(store, id, role);
          if (openCode) {
            out[role] = { id: openCode.id, provider: 'opencode', ...(model ? { model } : {}), ...(effort ? { effort } : {}),
              ...(home ? { home } : {}), ...(openCode.available ? { downloadable: true, filename: `opencode-${openCode.id}.json` } : {}) };
            continue;
          }
          try {
            const stored = (await storedConversationSession(store, id, t?.intentId, role, spec?.provider ?? provider, metadataOnly,
              this.deps.histories));
            const resolvedProvider = stored.provider ?? spec?.provider ?? provider;
            const transcript = role === 'do'
              ? (view?.transcripts?.find((candidate) => candidate.role === role)?.messages ?? view?.messages ?? [])
              : (view?.transcripts?.find((candidate) => candidate.role === role)?.messages ?? []);
            const generated = !stored.source && !!downloadableProvider(resolvedProvider) && transcript.length > 0;
            let exportId = stored.source && stored.id
              ? stored.id
              : generated ? conversationExportSessionId(id, role, downloadableProvider(resolvedProvider)!) : undefined;
            let exportMetadata = {};
            if (!metadataOnly && resolvedProvider === 'codex' && (exportId || (stored.id && stored.home))) {
              const sessionId = stored.id ?? exportId!;
              const exported = await createCodexConversationExport(this.deps.objects ?? new LocalObjectStore(paths().objects),
                id, role, sessionId, stored.home && stored.id ? { home: stored.home } : {
                  generated: await exportConversationWithPanagent({ messages: transcript, provider: 'codex',
                    sessionId, title: `${t?.title} · ${role}`, cwd: view?.worldPath }),
                }, store, (await (await this.taskSecrets(id)).refresh()));
              exportId = exported.exportId;
              exportMetadata = { filename: exported.filename, requiredCodexVersion: exported.requiredCodexVersion,
                downloadUrl: `/api/tasks/${encodeURIComponent(id)}/conversation.jsonl?role=${encodeURIComponent(role)}&exportId=${exportId}` };
            }
            if (!s && !exportId) continue;
            out[role] = {
              id: s ?? exportId!,
              ...exportMetadata,
              ...((stored.home ?? home) ? { home: stored.home ?? home } : {}),
              ...(resolvedProvider ? { provider: resolvedProvider } : {}),
              ...(spec?.model || model ? { model: spec?.model ?? model } : {}),
              ...(spec?.effort || effort ? { effort: spec?.effort ?? effort } : {}),
              ...(exportId ? { ...(!metadataOnly ? { exportId } : {}), downloadable: true, ...(generated ? { generated: true } : {}) } : {}),
            };
          } catch (error) {
            if (s) out[role] = { id: s, provider: spec?.provider ?? provider, downloadable: false,
              exportError: error instanceof Error ? error.message : String(error) };
          }
        }
        return this.json(res, 200, out);
      }
      // Tier-2 declarative widgets (SPEC §10.2): resolve each contribution's
      // declared widget tree against the live view-model, server-side, so the UI
      // is a pure host widget library (draws descriptors, owns no resolve logic).
      const widgetsMatch = p.match(/^\/api\/tasks\/([^/]+)\/widgets$/);
      if (widgetsMatch && method === 'GET') {
        const id = widgetsMatch[1]!;
        const t = (await store.getTask(id));
        const live = (await api.getTaskView(token, id).catch(liveViewUnavailable)) ?? t?.lastView;
        if (!t || !live) return this.json(res, 200, []);
        const { cleanedReviewFiles } = await import('../domain/changed-files.js');
        const view = { ...live, reviewInfo: cleanedReviewFiles(live.reviewInfo) };
        const { resolveWidgets } = await import('../contrib/widgets.js');
        const slot = (url.searchParams.get('slot') ?? 'task-detail') as any;
        const groups = this.deps.contributions
          .slots(slot)
          .filter((s) => s.workflow === t.workflow && s.contribution.tier === 2 && s.contribution.widgets?.length)
          .map((s) => ({ workflow: s.workflow, title: s.contribution.title, widgets: resolveWidgets(s.contribution.widgets, view) }));
        return this.json(res, 200, groups);
      }

      // merge queue
      if (p === '/api/queue' && method === 'GET') {
        const domain = url.searchParams.get('domain') ?? '';
        return this.json(res, 200, await api.queueView(token, domain, url.searchParams.get('projectId') ?? undefined));
      }
      if (p === '/api/queue/prioritize' && method === 'POST') {
        const b = await this.body(req);
        await api.reorderQueue(token, b.domain, b.taskId);
        return this.json(res, 200, { ok: true });
      }
      if (p === '/api/queue/move' && method === 'POST') {
        const b = await this.body(req);
        await api.moveQueueItem(token, b.domain, b.taskId, b.beforeTaskId || undefined);
        return this.json(res, 200, { ok: true });
      }
      if (p === '/api/agent-queue' && method === 'GET') {
        return this.json(res, 200, await api.agentQueueView(token,
          url.searchParams.get('organizationId') ?? undefined));
      }
      if (p === '/api/agent-queue/move' && method === 'POST') {
        const b = await this.body(req);
        await api.moveAgentQueueItem(token, String(b.turnId), b.beforeTurnId ? String(b.beforeTurnId) : undefined,
          url.searchParams.get('organizationId') ?? undefined);
        return this.json(res, 200, { ok: true });
      }
      if (p === '/api/scheduling/queue' && method === 'GET') {
        return this.json(res, 200, await api.schedulingQueue(token, url.searchParams.get('organizationId') ?? undefined));
      }
      if (p === '/api/scheduling/order' && method === 'POST') {
        const b = await this.body(req);
        await api.placeInQueue(token, { taskId: String(b.taskId),
          ...(b.above ? { above: String(b.above) } : {}), ...(b.below ? { below: String(b.below) } : {}),
          ...(url.searchParams.get('organizationId') ? { organizationId: url.searchParams.get('organizationId')! } : {}) });
        return this.json(res, 200, { ok: true });
      }
      const placement = p.match(/^\/api\/scheduling\/order\/([^/]+)$/);
      if (placement && method === 'DELETE') {
        await api.clearQueuePlacement(token, decodeURIComponent(placement[1]!), url.searchParams.get('organizationId') ?? undefined);
        return this.json(res, 200, { ok: true });
      }
      const runNow = p.match(/^\/api\/scheduling\/run-now\/([^/]+)$/);
      if (runNow && (method === 'PUT' || method === 'DELETE')) {
        const id = decodeURIComponent(runNow[1]!), org = url.searchParams.get('organizationId') ?? undefined;
        await (method === 'PUT' ? api.runNow(token, id, org) : api.cancelRunNow(token, id, org));
        return this.json(res, 200, { ok: true });
      }
      // Wiki — org/project skills, memories, and general prompts. One route
      // family per scope; KarmaxApi enforces read/write capabilities and path
      // safety, so the wiki works identically for humans (UI) and agents
      // (read_wiki/search_wiki/platform_request, including from cloud worlds).
      const wikiMatch = p.match(/^\/api\/(organizations|projects)\/([^/]+)\/wiki(?:\/(page|search|suggest|refs|history|file))?$/);
      if (wikiMatch) {
        const scope = wikiMatch[1] === 'projects' ? ('project' as const) : ('organization' as const);
        const id = wikiMatch[2]!;
        const sub = wikiMatch[3];
        const selector = {
          ...(url.searchParams.get('taskId') ? { taskId: String(url.searchParams.get('taskId')) } : {}),
          // A task's version as `?task=` names it (its number, or an attempt's id), another attempt by `attempt`.
          ...(url.searchParams.get('task') ? { task: String(url.searchParams.get('task')) } : {}),
          ...(url.searchParams.get('attempt') ? { attempt: attemptParam(url.searchParams.get('attempt')!) } : {}),
          ...(url.searchParams.get('branch') ? { branch: String(url.searchParams.get('branch')) } : {}),
          // A link a task wrote without naming a branch: resolved by KarmaxApi on every request.
          ...(url.searchParams.get('from') ? { from: String(url.searchParams.get('from')) } : {}),
        };
        try {
          if (!sub && method === 'GET') return this.json(res, 200, await api.readWikiResolved(token, scope, id, url.searchParams.get('path') ?? '', selector));
          // A file a page shows (an image beside it): bytes, as untrusted content.
          if (sub === 'file' && method === 'GET') {
            const file = await api.readWikiFile(token, scope, id, url.searchParams.get('path') ?? '', selector);
            const type = ARTIFACT_MIME[path.extname(file.name).toLowerCase()] ?? (path.extname(file.name).toLowerCase() === '.svg' ? 'image/svg+xml' : 'application/octet-stream');
            res.writeHead(200, { ...artifactHeaders(type, file.name), 'cache-control': 'private, max-age=60', 'content-length': String(file.data.length) });
            return void res.end(file.data);
          }
          if (sub === 'page') {
            if (method === 'GET') {
              const asked = String(url.searchParams.get('path') ?? '');
              const read = await api.readWikiResolved(token, scope, id, asked, selector);
              // One page of the version asked for: a task's version that is gone is no page of it.
              const view = read.view as { gone?: true; notice?: string; taskId?: string; branch?: string } | undefined;
              if (view?.gone) return this.json(res, 404, { error: view.notice });
              return 'page' in read ? this.json(res, 200, read.page)
                : this.json(res, 404, { error: await wikiPageMissing(asked, view, this.deps.store) });
            }
            if (method === 'PUT') {
              const b = await this.body(req);
              return this.json(res, 200, await api.saveWikiPageResolved(token, scope, id, {
                path: String(b.path ?? ''), content: String(b.content ?? ''), kind: b.kind === 'memory' ? 'memory' : 'skill',
                create: b.create === true, prevPath: b.prevPath ? String(b.prevPath) : undefined,
              }, selector));
            }
            // `recursive=1` is the caller's explicit confirmation that removing a
            // section (and every entry under it) is intended; without it the wiki
            // layer refuses a section delete.
            if (method === 'DELETE') return this.json(res, 200, await api.deleteWikiPageResolved(token, scope, id,
              String(url.searchParams.get('path') ?? ''),
              { ...selector, recursive: ['1', 'true'].includes(String(url.searchParams.get('recursive') ?? '')) }));
          }
          if (sub === 'search' && method === 'GET') return this.json(res, 200, await api.searchWikiResolved(token, scope, id, String(url.searchParams.get('q') ?? ''), selector));
          if (sub === 'suggest' && method === 'GET') return this.json(res, 200, await api.suggestWikiResolved(token, scope, id, String(url.searchParams.get('q') ?? ''), selector));
          if (sub === 'refs' && method === 'GET' && scope === 'project') return this.json(res, 200, (await api.wikiViews(token, id)));
          if (sub === 'history' && method === 'GET' && scope === 'organization')
            return this.json(res, 200, (await api.organizationWikiHistory(token, id, url.searchParams.get('path') ?? undefined)));
        } catch (error) {
          if (error instanceof CapabilityError) throw error;
          const conflict = /already exists/.test(String((error as Error)?.message));
          const declaredStatus = Number((error as { status?: unknown })?.status);
          const status = Number.isInteger(declaredStatus) && declaredStatus >= 400 && declaredStatus <= 599
            ? declaredStatus
            : conflict ? 409 : 400;
          return this.json(res, status, { error: error instanceof Error ? error.message : String(error) });
        }
      }

      // platform API surface used by the MCP server (save skill / propose edit)
      if (p === '/api/skills' && method === 'POST') {
        const b = await this.body(req);
        return this.json(res, 200, await api.saveSkill(token, { name: String(b.name), content: String(b.content ?? '') }));
      }
      const proposeMatch = p.match(/^\/api\/projects\/([^/]+)\/propose-workflow-edit$/);
      if (proposeMatch && method === 'POST') {
        const b = await this.body(req);
        return this.json(res, 200, await api.proposeWorkflowEdit(token, { projectId: proposeMatch[1]!, title: b.title, repo: b.repo, branch: b.branch, target: b.target }));
      }

      // Installed + built-in workflows, and installing a new one from a git repo (§21d).
      if (resourcePath === '/api/workflows' && method === 'GET')
        return this.json(res, 200, (await api.listWorkflows(token, resourceOrganizationId)));
      if (resourcePath === '/api/workflows/install' && method === 'POST') {
        const b = await this.body(req);
        if (!b.url) return this.json(res, 400, { error: 'url required' });
        try {
          return this.json(res, 200, await api.installWorkflow(token, {
            url: String(b.url),
            ref: b.ref ? String(b.ref) : undefined,
            name: b.name ? String(b.name) : undefined,
          }, resourceOrganizationId));
        } catch (e) {
          if (e instanceof CapabilityError) throw e;
          // fetch/validation/collision failures are user-facing input errors
          return this.json(res, 400, { error: e instanceof Error ? e.message : String(e) });
        }
      }
      // Per-project version pins (§21d): hold a project on a specific version.
      const pinsMatch = p.match(/^\/api\/projects\/([^/]+)\/workflow-pins$/);
      if (pinsMatch && method === 'GET') return this.json(res, 200, (await api.workflowPins(token, pinsMatch[1]!)));
      if (pinsMatch && method === 'POST') {
        const b = await this.body(req);
        if (!b.workflow) return this.json(res, 400, { error: 'workflow required' });
        return this.json(res, 200, (await api.pinWorkflow(token, { projectId: pinsMatch[1]!, workflow: String(b.workflow), version: b.version ? String(b.version) : undefined })));
      }

      // Agent-role defaults resolve project → organization → bundled/legacy.
      // Unscoped access is reserved for the operator-owned fallback records.
      // The public registry is the same for every organization: no scope needed.
      if (p === '/api/mcp/registry' && method === 'GET') {
        try { return this.json(res, 200, await registrySearch(url.searchParams.get('search') ?? '', url.searchParams.get('cursor') ?? '')); }
        catch (e) { return this.json(res, e instanceof RangeError ? 400 : 502, { error: e instanceof Error ? e.message : String(e) }); }
      }
      if (p === '/api/mcp' || p.startsWith('/api/mcp/')) {
        const organizationId = requestedScope.organizationId;
        const projectId = requestedScope.projectId;
        if (!organizationId || !(await store.getOrganization(organizationId))) return this.json(res, 400, { error: 'Choose an organization or project' });
        if (projectId && (await store.getProject(projectId))?.organizationId !== organizationId) return this.json(res, 404, { error: 'Project not found in this organization' });
        if (!this.deps.broker) return this.json(res, 503, { error: 'Credential vault unavailable' });
        const connections = new McpConnections(store, this.deps.broker, organizationId);
        const actor = actorPrincipal(callerIdentity.actor);
        try {
          if (p === '/api/mcp/oauth-info' && method === 'GET') {
            const origin = process.env.KARMAX_PUBLIC_URL ?? (hostLocal() ? url.origin : undefined);
            return this.json(res, 200, { redirectUri: origin ? new URL('/mcp-callback', origin).href : undefined,
              clientMetadataUrl: mcpClientMetadata()?.client_id });
          }
          if (p === '/api/mcp' && method === 'GET') return this.json(res, 200, await Promise.all((await connections.list(projectId)).map(async (c) => ({ ...c,
            connected: c.auth === 'none' || (c.auth === 'secrets' ? c.secretNames.length > 0 : !!(await connections.secret(c)).tokens?.access_token) }))));
          if (p === '/api/mcp' && method === 'POST') {
            const saved = (await connections.save(await this.body(req), projectId));
            (await store.appendAudit({ principalId: actor, action: 'mcp.connection.saved', scopeKey: auditScope, detail: { id: saved.id, revision: saved.revision } }));
            return this.json(res, 200, saved);
          }
          const match = p.match(/^\/api\/mcp\/(mcp_[a-f0-9]{24})(?:\/(authorize|callback|test))?$/);
          if (match) {
            const c = (await connections.get(match[1]!, projectId));
            if (c.projectId !== projectId) return this.json(res, 403, { error: 'Manage this connection in its owning settings' });
            if (!match[2] && method === 'DELETE') {
              (await connections.remove(c.id, projectId));
              (await store.appendAudit({ principalId: actor, action: 'mcp.connection.deleted', scopeKey: auditScope, detail: { id: c.id } }));
              return this.json(res, 200, { ok: true });
            }
            if (match[2] === 'test' && method === 'POST') return this.json(res, 200, await probeConnection(connections, c));
            if (match[2] === 'authorize' && method === 'POST') {
              const origin = process.env.KARMAX_PUBLIC_URL ?? (hostLocal() ? url.origin : undefined);
              if (!origin) throw new Error('Configure the public Tavya URL before connecting OAuth');
              return this.json(res, 200, await beginOAuth(connections, c, actor, new URL('/mcp-callback', origin).href));
            }
            if (match[2] === 'callback' && method === 'POST') {
              const b = await this.body(req);
              await finishOAuth(connections, c, actor, b.state, b.code);
              (await store.appendAudit({ principalId: actor, action: 'mcp.connection.authorized', scopeKey: auditScope, detail: { id: c.id } }));
              return this.json(res, 200, { ok: true });
            }
          }
          return this.json(res, 404, { error: 'MCP route not found' });
        } catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : 'Connection failed' }); }
      }
      if (p === '/api/profiles' && method === 'GET') {
        // Annotate each profile with the workflow(s) that declare its role, so the
        // UI can show a role belongs to (e.g.) software-dev + merge-only (SPEC §7.1).
        const { roleDef } = await import('../contrib/manifests.js');
        const withRole = (pr: any) => {
          const definition = roleDef(pr.role);
          const {
            modelProvider: _legacyModelProvider,
            allowedAccounts: _legacyAllowedAccounts,
            auth: _legacyAuth,
            capabilities: _legacyCapabilities,
            ...visibleProfile
          } = pr;
          if (visibleProfile.inherited) {
            const {
              modelProvider: _legacyInheritedProvider,
              allowedAccounts: _legacyInheritedAllowedAccounts,
              auth: _legacyInheritedAuth,
              capabilities: _legacyInheritedCapabilities,
              ...visibleInherited
            } = visibleProfile.inherited;
            visibleProfile.inherited = {
              ...visibleInherited,
              ...(definition ? { name: definition.label } : {}),
            };
          }
          return {
            ...visibleProfile,
            // Role labels are manifest vocabulary, not user data. This also
            // upgrades stored "Do agent" rows without rewriting the database.
            ...(definition ? { name: definition.label } : {}),
            roleWorkflows: definition?.workflows ?? [],
          };
        };
        const visible = (pr: { role: string }) => !!roleDef(pr.role);
        const pid = url.searchParams.get('projectId') ?? undefined;
        const requestedOrganizationId = url.searchParams.get('organizationId') ?? undefined;
        const globals = (await store.listProfiles()).filter((pr) => !pr.id.includes('::') && visible(pr))
          .map(pr => ({ ...pr, mcpConnections: pr.mcpConnections ?? [...DEFAULT_MCP_CONNECTIONS] }));
        if (!pid && !requestedOrganizationId) return this.json(res, 200, globals.map(withRole));
        const organizationId = requestedOrganizationId ?? (pid ? (await store.getProject(pid))?.organizationId : undefined);
        if (!organizationId) return this.json(res, 404, { error: 'organization not found' });
        const organizations = (await __asyncCollections.map(globals, async (global) => {
          const own = (await store.getProfile(organizationProfileId(organizationId, global.role)));
          return withRole({ ...(own ?? global), ...(own?.mcpConnections === undefined && global.mcpConnections !== undefined ? { mcpConnections: global.mcpConnections } : {}), id: organizationProfileId(organizationId, global.role), role: global.role,
            scope: own ? 'organization' : 'inherited', inherited: global });
        }));
        if (!pid) return this.json(res, 200, organizations);
        const view = (await __asyncCollections.map(organizations, async (organization) => {
          const own = (await store.getProfile(projectProfileId(pid, organization.role)));
          return withRole({ ...(own ?? organization), id: projectProfileId(pid, organization.role), role: organization.role,
            scope: own ? 'project' : 'inherited', inherited: organization });
        }));
        return this.json(res, 200, view);
      }
      // Provider-native, account-aware model pickers. Both the Claude Agent SDK and
      // Codex app-server expose this metadata; cache it because each refresh boots a
      // short-lived provider subprocess for every distinct connected login.
      if (p === '/api/models' && method === 'GET') {
        return this.json(res, 200, await this.availableModels(
          url.searchParams.get('refresh') === '1',
          requestedScope.organizationId ?? 'org_personal',
        ));
      }
      // Intelligence, price and speed of the runnable models, for the picker's chart.
      if (p === '/api/models/benchmarks' && method === 'GET') {
        if (!this.artificialAnalysis.available) return this.json(res, 404, { error: 'Model benchmarks are not configured' });
        const organizationId = requestedScope.organizationId ?? 'org_personal';
        try {
          const [{ at, data }, catalog] = await Promise.all([
            this.artificialAnalysis.models(),
            this.modelCatalog.get(organizationId),
          ]);
          return this.json(res, 200, {
            source: { name: 'Artificial Analysis', url: 'https://artificialanalysis.ai/' },
            fetchedAt: at,
            models: toBenchmarks(data, catalog.value, at),
          } satisfies ModelBenchmarks);
        } catch (error) {
          console.warn(`[karmax] model benchmarks unavailable: ${error instanceof Error ? error.message : 'unknown error'}`);
          return this.json(res, 502, { error: 'Model benchmarks are unavailable right now' });
        }
      }
      if (p === '/api/profiles' && method === 'PUT') {
        const b = await this.body(req);
        if (!b.role) return this.json(res, 400, { error: 'profile needs a role' });
        try { validateMcpSelection(b.mcpConnections); } catch (e) { return this.json(res, 400, { error: (e as Error).message }); }
        if (b.provider !== undefined && !isAgentProvider(b.provider)) {
          return this.json(res, 400, { error: `unknown agent provider "${String(b.provider)}"` });
        }
        const { roleDef } = await import('../contrib/manifests.js');
        const definition = roleDef(String(b.role));
        if (!definition) return this.json(res, 400, { error: `unknown or disabled agent role "${String(b.role)}"` });
        const queryProjectId = url.searchParams.get('projectId') ?? undefined;
        const queryOrganizationId = url.searchParams.get('organizationId') ?? undefined;
        if (b.projectId && String(b.projectId) !== queryProjectId)
          return this.json(res, 400, { error: 'project profile scope must match the request' });
        if (b.organizationId && String(b.organizationId) !== queryOrganizationId)
          return this.json(res, 400, { error: 'organization profile scope must match the request' });
        const id = queryProjectId ? projectProfileId(queryProjectId, String(b.role))
          : queryOrganizationId ? organizationProfileId(queryOrganizationId, String(b.role)) : b.id;
        if (!id) return this.json(res, 400, { error: 'profile needs id or projectId' });
        const {
          projectId: _pid,
          organizationId: _oid,
          scope: _s,
          inherited: _i,
          modelProvider: _legacyModelProvider,
          allowedAccounts: _legacyAllowedAccounts,
          auth: _legacyAuth,
          // Task authorization owns permissions. A runtime profile must neither
          // narrow nor escalate the grant selected for the task.
          capabilities: _legacyCapabilities,
          ...rest
        } = b;
        (await store.upsertProfile({ provider: 'claude', ...rest, name: definition.label, id }));
        return this.json(res, 200, (await store.getProfile(id)) ?? null);
      }
      // Reset one scoped override back to the next inherited layer.
      const profDelMatch = p.match(/^\/api\/profiles\/(.+)$/);
      if (profDelMatch && method === 'DELETE') {
        const id = decodeURIComponent(profDelMatch[1]!);
        const queryProjectId = url.searchParams.get('projectId') ?? undefined;
        const queryOrganizationId = url.searchParams.get('organizationId') ?? undefined;
        if (queryProjectId && !id.startsWith(`${queryProjectId}::`))
          return this.json(res, 400, { error: 'project profile scope must match the request' });
        if (queryOrganizationId && !id.startsWith(`organization:${queryOrganizationId}::`))
          return this.json(res, 400, { error: 'organization profile scope must match the request' });
        if (!queryProjectId && !queryOrganizationId && id.includes('::'))
          return this.json(res, 400, { error: 'scoped profile deletion needs its project or organization' });
        (await store.deleteProfile(id));
        return this.json(res, 200, { ok: true });
      }

      // Payment rails (SPEC §7.6), resolved in the caller's organization. Local
      // needs no connection; incomplete external rails are reported honestly.
      const stripePlatform = p.match(/^\/api\/organizations\/([^/]+)\/payments\/stripe\/platform$/);
      if (stripePlatform) {
        const provider = this.deps.paymentRegistry?.get('stripe') as any;
        if (!provider || typeof provider.platformStatus !== 'function')
          return this.json(res, 503, { error: 'Stripe Issuing is unavailable' });
        const publicUrl = this.publicUrl(req);
        if (method === 'GET') return this.json(res, 200, {
          ...await provider.platformStatus(),
          canManage: (await this.authz.check(token, 'settings:write')).ok,
          callbackUrl: `${publicUrl}/api/payments/stripe/callback`,
          webhookUrl: `${publicUrl}/api/payments/stripe/webhook`,
        });
        if (method === 'PUT') {
          if (!(await this.authz.check(token, 'settings:write')).ok)
            return this.json(res, 403, { error: `Only a ${(await this.siteName)} installation administrator can configure the shared Stripe Connect application` });
          const b = await this.body(req);
          try {
            return this.json(res, 200, {
              ...await provider.configurePlatform({
                clientId: String(b.clientId ?? ''),
                secretKey: b.secretKey ? String(b.secretKey) : undefined,
                webhookSecret: b.webhookSecret ? String(b.webhookSecret) : undefined,
              }),
              canManage: true,
              callbackUrl: `${publicUrl}/api/payments/stripe/callback`,
              webhookUrl: `${publicUrl}/api/payments/stripe/webhook`,
            });
          } catch (error) {
            return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) });
          }
        }
      }
      const organizationPayments = p.match(/^\/api\/organizations\/([^/]+)\/payments\/(providers|connect)$/);
      if ((p === '/api/payments/providers' || organizationPayments?.[2] === 'providers') && method === 'GET') {
        const organizationId = authRecord?.organizationId ?? requestedScope.organizationId ?? 'org_personal';
        const context = { organizationId };
        const list = (await this.deps.paymentRegistry?.list(context))
          ?? (this.deps.payments ? [(await this.deps.payments.describe(context))] : []);
        const active = (await this.deps.paymentRegistry?.active(organizationId))?.name ?? this.deps.payments?.name ?? null;
        return this.json(res, 200, { providers: list, active });
      }
      if ((p === '/api/payments/connect' || organizationPayments?.[2] === 'connect') && method === 'POST') {
        const subject = requireHumanSubject(callerIdentity);
        const b = await this.body(req);
        const prov = this.deps.paymentRegistry?.get(b.provider) ?? this.deps.payments;
        if (!prov) return this.json(res, 400, { error: 'no payment provider configured' });
        const organizationId = authRecord?.organizationId ?? requestedScope.organizationId ?? 'org_personal';
        const result = await prov.connect({
          organizationId,
          userId: subject.userId,
          redirectUri: `${this.publicUrl(req)}/api/payments/stripe/callback`,
        });
        if (result.status === 'connected') {
          const current = (await store.getSettings(`organization:${organizationId}`, 'payments')) ?? {};
          (await store.setSettings(`organization:${organizationId}`, 'payments', { ...current, provider: prov.name }));
        }
        return this.json(res, result.status === 'unavailable' ? 400 : 200, result);
      }
      const paymentDisconnect = p.match(/^\/api\/organizations\/([^/]+)\/payments\/connections\/([^/]+)$/);
      if (paymentDisconnect && method === 'DELETE') {
        const organizationId = paymentDisconnect[1]!;
        const provider = this.deps.paymentRegistry?.get(paymentDisconnect[2]!);
        if (!provider) return this.json(res, 404, { error: 'payment provider not found' });
        const stripe = provider as any;
        if (typeof stripe.disconnect !== 'function') return this.json(res, 400, { error: 'this provider has no connection to remove' });
        await stripe.disconnect(organizationId);
        const current = (await store.getSettings(`organization:${organizationId}`, 'payments')) ?? {};
        (await store.setSettings(`organization:${organizationId}`, 'payments', { ...current, provider: 'mock' }));
        return this.json(res, 200, { ok: true });
      }
      const paymentBalance = p.match(/^\/api\/organizations\/([^/]+)\/payments\/balance$/);
      if (paymentBalance && method === 'GET') {
        const providerName = url.searchParams.get('provider')
          ?? ((await store.getSettings(`organization:${paymentBalance[1]}`, 'payments')) as any)?.provider
          ?? 'mock';
        const provider = this.deps.paymentRegistry?.get(providerName) ?? this.deps.payments;
        if (!provider) return this.json(res, 400, { error: 'no payment provider configured' });
        return this.json(res, 200, await provider.balance(paymentBalance[1]!));
      }
      const paymentCardholders = p.match(/^\/api\/organizations\/([^/]+)\/payments\/cardholders$/);
      if (paymentCardholders && method === 'GET') {
        const provider = this.deps.paymentRegistry?.get(url.searchParams.get('provider') ?? 'stripe');
        if (!provider) return this.json(res, 400, { error: 'payment provider not found' });
        // Only issuing rails mint cards against a compliance record.
        if (!provider.listCardholders) return this.json(res, 200, []);
        return this.json(res, 200, await provider.listCardholders(paymentCardholders[1]!));
      }
      if (paymentCardholders && method === 'POST') {
        const b = await this.body(req);
        const provider = this.deps.paymentRegistry?.get(String(b.provider ?? 'stripe'));
        if (!provider) return this.json(res, 400, { error: 'payment provider not found' });
        if (!provider.createCardholder)
          return this.json(res, 400, { error: `the ${provider.name} rail does not use cardholders` });
        try {
          return this.json(res, 200, await provider.createCardholder(paymentCardholders[1]!, {
            type: b.type === 'company' ? 'company' : 'individual',
            name: String(b.name ?? ''),
            email: b.email ? String(b.email) : undefined,
            phone: b.phone ? String(b.phone) : undefined,
            address: {
              line1: String(b.address?.line1 ?? ''),
              line2: b.address?.line2 ? String(b.address.line2) : undefined,
              city: String(b.address?.city ?? ''),
              state: b.address?.state ? String(b.address.state) : undefined,
              postalCode: String(b.address?.postalCode ?? ''),
              country: String(b.address?.country ?? ''),
            },
            firstName: b.firstName ? String(b.firstName) : undefined,
            lastName: b.lastName ? String(b.lastName) : undefined,
            dob: b.dob ? { day: Number(b.dob.day), month: Number(b.dob.month), year: Number(b.dob.year) } : undefined,
          }));
        } catch (error) {
          return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      const paymentRequests = p.match(/^\/api\/organizations\/([^/]+)\/payments\/requests$/);
      if (paymentRequests && method === 'GET')
        return this.json(res, 200, (await store.listPaymentSpendRequests({ organizationId: paymentRequests[1]! })));
      const paymentTransactions = p.match(/^\/api\/organizations\/([^/]+)\/payments\/transactions$/);
      if (paymentTransactions && method === 'GET')
        return this.json(res, 200, (await store.listPaymentTransactions(paymentTransactions[1]!)));
      // A spend's decision (approve | deny), and routing one on a person's card to its owner.
      const paymentResolve = p.match(/^\/api\/organizations\/([^/]+)\/payments\/requests\/([^/]+)\/(approve|deny)$/)
        ?? p.match(/^\/api\/payments\/requests\/()([^/]+)\/(approve|deny|route)$/);
      if (paymentResolve && method === 'POST') {
        const request = (await store.getPaymentSpendRequest(paymentResolve[2]!));
        const caller = authRecord!;
        // Without an organization in the path, who may decide is all decideSpend asks.
        if (!request || (paymentResolve[1] && request.organizationId !== paymentResolve[1]))
          return this.json(res, 404, { error: 'spend request not found in this organization' });
        if (paymentResolve[3] === 'route') {
          const routed = await this.routeSpend(caller, request);
          return this.json(res, routed.status, routed.body);
        }
        const b = await this.body(req);
        const decided = await this.decideSpend(token, caller, callerIdentity, request, paymentResolve[3] as 'approve' | 'deny', { always: b.always === true });
        const body = decided.body.result ? { ...(decided.body.result as object), resumed: decided.body.resumed,
          ...(decided.body.alreadyResolved ? { alreadyResolved: true } : {}) } : decided.body;
        return this.json(res, decided.status, body);
      }

      // Application connections. Derive tenant/task identity from the verified
      // token; body ids can only narrow the caller's existing authority.
      if (p === '/api/connections' || p.startsWith('/api/connections/')) {
        const service = this.connections();
        if (!service) return this.json(res, 503, { error: 'Connection storage is unavailable' });
        const org = authRecord.organizationId ?? requestedScope.organizationId ?? 'org_personal';
        const callerTaskId = authRecord.taskId && authRecord.taskId !== '*' ? authRecord.taskId : undefined;
        const taskId = callerTaskId ?? url.searchParams.get('taskId') ?? undefined;
        const task = taskId ? (await store.getTask(taskId)) : undefined;
        if (taskId && (!task || (await store.getProject(task.projectId))?.organizationId !== org ||
          !(await this.authz.check(token, 'task:read', { projectId: task.projectId, organizationId: org })).ok))
          return this.json(res, 403, { error: 'Task access denied' });
        const ownerId = callerIdentity.humanSubject?.userId;
        const requireOwner = () => requireHumanSubject(callerIdentity).userId;
        const projectId = task?.projectId ?? url.searchParams.get('projectId') ?? undefined;
        if (!task && projectId && ((await store.getProject(projectId))?.organizationId !== org || !(await this.authz.check(token, 'project:read', { projectId, organizationId: org })).ok)) return this.json(res, 403, { error: 'Project access denied' });
        const b = ['POST', 'PUT'].includes(method) ? await this.body(req) : {};
        // A project's own accounts are its maintainers' — people and agents alike
        // (owner-authority.ts): whoever may write that project's settings.
        const maintains = async (owner: string | undefined) => !!owner
          && (await this.authz.check(token, PROJECT_OWNER_CAPABILITY, { projectId: owner, organizationId: org })).ok;
        const actingPrincipal = callerTaskId ? `task:${callerTaskId}` : ownerId;
        /** A task's new card for an app: told to its parent and its project's Avatār, if any. */
        const routeRequest = async (asking: string, c: ServiceConnection) => {
          // A sub-task's new request comes through its parent, whose agent is told (src/platform/sub-task-asks.ts).
          if (c.via && c.status === 'requested' && c.taskId === asking) await api.tellParentOf(asking, { connection: c });
          // An autonomous project's Avatār may connect it for the project or decline it (wiki features/autonomy).
          // Best effort: people are told of the request either way.
          if (c.status === 'requested' && c.taskId === asking && typeof api.routeConnectionRequest === 'function')
            await api.routeConnectionRequest(token, c).catch((error: unknown) =>
              console.warn(`[autonomy] could not route connection request ${c.id} to the Avatār:`, error instanceof Error ? error.message : error));
        };
        try {
          if (p === '/api/connections/config') {
            if (method === 'PUT' && (b.apiKey !== undefined || b.instant === undefined)) await service.configure(String(b.apiKey ?? ''));
            if (method === 'PUT' && b.instant !== undefined) await service.setInstant(b.instant === true);
            if (method === 'GET' || method === 'PUT') return this.json(res, 200, { configured: await service.configured(), instant: await service.instantEnabled(),
              canConfigure: (await this.authz.check(token, 'settings:write')).ok });
          }
          if (p === '/api/connections/catalog' && method === 'GET')
            return this.json(res, 200, await service.catalog(url.searchParams.get('search') ?? ''));
          if (p === '/api/connections' && method === 'GET') {
            // A person lists their own accounts; anyone reading a project, the project's.
            if (!taskId && !ownerId && !projectId) requireOwner();
            const listed = await Promise.all((await service.list(org, { ownerId, taskId, projectId })).map(async (c) => {
              const canManage = c.ownerProjectId ? await maintains(c.ownerProjectId) : !!ownerId && c.ownerId === ownerId;
              // An open request someone else must answer says whom it waits on (task #1093):
              // a person's own account is theirs alone; a project's, its maintainers'.
              // A request for people's accounts waits on their owners (wiki features/personal-items).
              const offered = !c.ownerId && c.offers?.length && OPEN_CONNECTION.includes(c.status) && !(ownerId && (await this.offersOf(org, c, ownerId)).length)
                ? await this.offeredText(c) : undefined;
              const waitingOn = offered ?? (canManage || !CONNECTION_CARD.includes(c.status) || (!c.ownerId && !c.ownerProjectId) ? undefined
                : c.ownerProjectId ? await api.holdersText(org, [{ capabilities: [PROJECT_OWNER_CAPABILITY], projectId: c.ownerProjectId }])
                : (await store.userDisplayName(c.ownerId!)) ?? undefined);
              // Who answers its app's questions (wiki features/mcp-elicitation § Answer policy): an account's own setting.
              const answers = c.mcp && !c.grantedConnectionId && !c.instant && (c.ownerId || c.ownerProjectId) ? (await elicitationPolicy(store, c.id)).policy : undefined;
              return { ...c, canManage, ...(waitingOn ? { waitingOn } : {}), ...(answers ? { elicitationPolicy: answers } : {}),
                // Whose it is, as an agent is told (wiki features/personal-items § Resolution).
                ...(callerTaskId ? { owner: await this.connectionOwnerView(c, callerTaskId),
                  usable: c.status === 'active' && await service.usableBy(c as ServiceConnection, callerTaskId, projectId ?? '') } : {}) };
            }));
            // What a task's agent is told of each: never another person's sharing, projects or who allowed it.
            if (callerTaskId) for (const [index, c] of listed.entries())
              listed[index] = await this.connectionForTask(c as unknown as ServiceConnection, c, callerTaskId) as typeof c;
            // A person answering a task request may reuse their own connected account
            // (one the request asks for, first).
            if (!callerTaskId && ownerId && taskId) for (const c of listed as Array<typeof listed[number] & { reusable?: unknown }>)
              if (c.status === 'requested' && !c.reconnects && (!c.ownerId || c.ownerId === ownerId))
                c.reusable = (await service.reusable(org, ownerId, c)).sort((a, b) => Number(!!c.offers?.includes(b.id)) - Number(!!c.offers?.includes(a.id)))
                  .map(({ id, label, createdAt }) => ({ id, label, createdAt }));
            // A task's agent also sees the people's accounts it may ask for: its
            // person's own, and those other members show their organization.
            if (callerTaskId && task) for (const c of await service.discoverable(org, task.id, task.projectId))
              listed.push({ ...c, owner: await this.connectionOwnerView(c, task.id) } as unknown as typeof listed[number]);
            return this.json(res, 200, listed);
          }
          if (p === '/api/connections/request' && method === 'POST') {
            if (!callerTaskId || !task) return this.json(res, 400, { error: 'A task-agent token is required' });
            const why = String(b.why ?? '');
            const opened = new Set((await service.pending(task.id)).map((pending) => pending.id));
            // The task's cards before this ask: one it asks for again is refreshed, never doubled (admin_docs #6).
            const cards = new Map((await service.cards(task.id)).map((card) => [card.id, card.status]));
            let c;
            if (typeof b.reconnect === 'string' && b.reconnect) {
              // The account the task has falls short (a permission it lacks, access the provider withdrew): its owner signs in again.
              c = (await service.requestReconnect(org, b.reconnect, task.id, task.projectId, authRecord.role ?? 'do', why, await api.viaParent(task.id)));
            } else {
              // The account tavya picks for the need (wiki features/personal-items § Resolution),
              // or the very one the agent names (`connection`: another member's, say).
              const named = typeof b.connection === 'string' && b.connection ? (await service.get(org, b.connection)) : undefined;
              if (named?.mcp || (typeof b.mcp === 'string' && b.mcp.trim())) {
                const server = named?.mcp ? { transport: { type: named.mcp.type, url: named.mcp.url } as typeof named.mcp, label: named.label,
                  ...(named.mcp.registry ? { registry: named.mcp.registry } : {}) } : await service.resolveMcp(String(b.mcp));
                c = (await service.requestMcp(org, server, task.id, authRecord.role ?? 'do', why, await api.viaParent(task.id), named?.id));
              } else {
                const toolkit = named?.toolkit ?? String(b.toolkit ?? '');
                if (!toolkit) return this.json(res, 400, { error: 'Pass mcp (an MCP Registry name or HTTPS URL), a Composio toolkit, or connection (an account’s id from list_connections)' });
                c = (await service.request(org, toolkit, task.id, authRecord.role ?? 'do', why, await api.viaParent(task.id), named?.id));
              }
            }
            if (!opened.has(c.id)) await routeRequest(task.id, c);
            // Paid through Composio Instant: usable now, nobody to ask.
            if (c.status === 'active' && c.instant) return this.json(res, 200, { status: 'connected', connection: service.view(c),
              detail: 'No account needed: Composio pays for each call and it is charged to your organization’s credit.' });
            // An account this task may use now: its own, its person's, the project's…
            if (c.status === 'active' && !c.reconnects) {
              return this.json(res, 200, { status: 'connected',
                connection: { ...(await this.connectionForTask(c, service.view(c), task.id)), owner: await this.connectionOwnerView(c, task.id) } });
            }
            const refreshed = cards.has(c.id) && CONNECTION_CARD.includes(c.status);
            return this.json(res, 200, { status: c.status === 'denied' || c.status === 'disconnected' ? 'denied' : 'needs_connection',
              connection: service.view(c), ...(refreshed ? { refreshed: true } : {}), detail: refreshed
                ? `You already asked for this: the same request (${c.id}) is in this task’s Approval Requests${cards.get(c.id) === 'expired' ? ', asking again after its last sign-in did not finish' : ''}, now with your reason. Do not ask again; continue independent work, and the task resumes after sign-in.`
                : c.offers?.length
                ? `${await this.offeredText(c)} asked to allow it from this task’s Approval Requests: only they (or the Avatār they chose) decide. Continue independent work; the task resumes once it is allowed.`
                : c.reconnects
                ? 'The account’s owner is asked to sign in again from this task’s Approval Requests; the account keeps working meanwhile. Continue independent work; the task resumes after sign-in.'
                : 'A Connect button is available in this task’s Approval Requests. Continue independent work; the task resumes after sign-in.' });
          }
          if (p === '/api/connections/connect' && method === 'POST') {
            const target = b.id ? (await service.get(org, String(b.id))) : undefined;
            const ownerProjectId = typeof b.ownerProjectId === 'string' && b.ownerProjectId ? b.ownerProjectId : target?.ownerProjectId;
            if (ownerProjectId) {
              // The project's account: its maintainers connect it, agents included.
              if (!(await maintains(ownerProjectId))) {
                const who = await api.holdersText(org, [{ capabilities: [PROJECT_OWNER_CAPABILITY], projectId: ownerProjectId }]);
                return this.json(res, 403, { error: `Only this project’s maintainers${who ? ` (${who})` : ''} can connect its accounts` });
              }
              const origin = process.env.KARMAX_PUBLIC_URL ?? (hostLocal() ? url.origin : undefined);
              const result = await service.connect(org, callerTaskId ? undefined : ownerId, { id: b.id, toolkit: b.toolkit, label: b.label, restart: b.restart === true,
                ownerProjectId, redirect: origin ? new URL('/mcp-callback', origin).href : undefined });
              if (result.connection.status === 'active') this.sweepConnections();
              return this.json(res, 200, result);
            }
            const userId = requireOwner();
            if (callerTaskId) return this.json(res, 403, { error: 'Connect accounts from the Connections or task page' });
            if (b.id) {
              const c = (await service.get(org, String(b.id)));
              // A person's own account is theirs alone to sign in to (task #1093).
              if (c.ownerId && c.ownerId !== userId) {
                const owner = await store.userDisplayName(c.ownerId);
                if (owner) return this.json(res, 403, { error: `Only ${owner} can ${c.reconnects ? 'sign in again to' : 'sign in to'} their ${c.label} account.` });
              }
              if (c.taskId) {
                const t = (await store.getTask(c.taskId));
                if (!t || !(await this.authz.check(token, 'task:edit', { projectId: t.projectId, organizationId: org })).ok)
                  return this.json(res, 403, { error: 'Task access denied' });
              }
            }
            const origin = process.env.KARMAX_PUBLIC_URL ?? (hostLocal() ? url.origin : undefined);
            const result = await service.connect(org, userId, { id: b.id, toolkit: b.toolkit, label: b.label, restart: b.restart === true,
              useConnectionId: typeof b.useConnectionId === 'string' ? b.useConnectionId : undefined,
              redirect: origin ? new URL('/mcp-callback', origin).href : undefined });
            if (result.connection.status === 'active') this.sweepConnections();
            return this.json(res, 200, result);
          }
          // A resource an app tool linked (resource_link): opened with the same authority as a tool call on the account.
          const resource = p.match(/^\/api\/connections\/([^/]+)\/resources\/read$/);
          if (resource && method === 'POST') {
            if (!callerTaskId || !projectId) return this.json(res, 403, { error: 'A task-agent token is required' });
            const gone = new AbortController();
            res.once('close', () => { if (!res.writableFinished) gone.abort(); });
            return this.json(res, 200, await service.readResource(org, resource[1]!, callerTaskId, projectId, String(b.uri ?? ''),
              { role: authRecord.role ?? 'do', signal: gone.signal, asked: (card) => routeRequest(callerTaskId, card) }));
          }
          const match = p.match(/^\/api\/connections\/([^/]+)\/(refresh|access|disconnect|dismiss|callback|tools|execute|elicitation-policy|allow)$/);
          if (match) {
            const id = match[1]!; const action = match[2]!;
            const c = (await service.get(org, id));
            // An Ignore by the owner of an account a request asks for (wiki
            // features/personal-items): of a request asking only theirs, it is
            // silenced as any; asking others' too, only theirs is withdrawn —
            // their decline, not everyone's.
            if (action === 'dismiss' && method === 'POST' && !c.ownerId && c.taskId && c.offers?.length && OPEN_CONNECTION.includes(c.status) && authRecord) {
              const mine: string[] = [];
              for (const accountId of c.offers) {
                const owner = (await service.get(org, accountId).catch(() => undefined))?.ownerId;
                if (owner && (await personalDecider(store, authRecord, owner, org)) === 'owner') mine.push(accountId);
              }
              if (mine.length) {
                const by = decidingPrincipal(authRecord);
                let result: unknown;
                if (mine.length < c.offers.length) for (const accountId of mine) result = await service.declineOffer(org, id, accountId, by);
                else result = await service.dismiss(org, id, by);
                (await this.deps.api.connectionsChanged(c.taskId).catch(() => undefined));
                return this.json(res, 200, result);
              }
            }
            if (action === 'allow') {
              // A task's request answered with a person's own account: its owner
              // decides, or the Avatār they chose — never organization authority
              // or the organization's Avatār (wiki features/personal-items).
              if (method !== 'POST') return this.json(res, 405, { error: 'POST /api/connections/:id/allow {account?, action?: task|always|deny}' });
              const mine = ownerId ? await this.offersOf(org, c, ownerId) : [];
              const accountId = typeof b.account === 'string' && b.account ? b.account : c.offers?.length === 1 ? c.offers[0] : mine[0];
              if (!accountId) return this.json(res, 400, { error: 'account required: the id of the person’s account to allow' });
              const account = (await service.get(org, accountId));
              if (!account.ownerId || account.grantedConnectionId || account.ownerProjectId)
                return this.json(res, 400, { error: 'Only a person’s own account is allowed this way; a project’s is used by its tasks already' });
              // Its owner decides, or their Avatār — only what the request asks of them, as their sharing lets it,
              // and only while they still show it to the asking task's person (src/platform/authz/rules/requests.ts).
              const answer0 = b.action ?? 'task';
              const decider = await this.authz.principalOf(authRecord, token);
              const judged = await this.authz.authorize(decider, { kind: 'decide-request', type: 'connection', organizationId: org,
                verb: answer0 === 'deny' ? 'deny' : 'approve', request: { id: c.id, taskId: c.taskId, offers: c.offers, label: c.label },
                account: { id: account.id, ownerId: account.ownerId, label: account.label, sharing: accountSharing(account) } } as never);
              await this.authz.shadow('connection.allow', judged, async () => {
                const decides = authRecord ? await personalDecider(store, authRecord, account.ownerId!, org) : undefined;
                const asker = c.taskId ? await store.taskPersonUserId(c.taskId) : undefined;
                return decides === 'owner' || (decides === 'avatar' && !!c.offers?.includes(account.id) && accountSharing(account).decides === 'avatar'
                  && sharingShows(accountSharing(account), account.ownerId!, asker ?? undefined));
              }, { requestId: c.id, accountId: account.id });
              if (!judged.allow) return this.json(res, 403, { error: await this.authz.refusal(decider, judged) });
              const answer = b.action ?? 'task';
              if (!['task', 'always', 'deny'].includes(answer)) return this.json(res, 400, { error: 'action must be task, always or deny' });
              const by = decidingPrincipal(authRecord);
              const result = answer === 'deny' ? await service.declineOffer(org, id, account.id, by)
                : await service.allow(org, id, account.id, { by, always: answer === 'always' });
              this.sweepConnections();
              return this.json(res, 200, result);
            }
            if (action === 'elicitation-policy') {
              // Who answers the app's questions for this account (wiki features/mcp-elicitation § Answer policy).
              if (c.grantedConnectionId || c.instant || !(c.ownerId || c.ownerProjectId) || !c.mcp)
                return this.json(res, 400, { error: c.grantedConnectionId ? 'Set the answer policy on the account itself, not on a task’s use of it.'
                  : 'Only an app account connected through its MCP server asks questions, and so has an answer policy.' });
              const current = await elicitationPolicy(store, c.id);
              const view = (record: typeof current) => ({ connectionId: c.id, ...record, label: ELICITATION_POLICY_LABELS[record.policy] });
              if (method === 'GET') return this.json(res, 200, view(current));
              if (method !== 'PUT') return this.json(res, 405, { error: 'GET or PUT /api/connections/:id/elicitation-policy {policy: ask|avatar|auto}' });
              const policy: unknown = b.policy;
              if (!isElicitationPolicy(policy)) return this.json(res, 400, { error: 'policy must be ask, avatar or auto' });
              // The account's owner sets it; a project's account, its maintainers (people and agents alike).
              const manages = c.ownerProjectId ? await maintains(c.ownerProjectId) : !callerTaskId && !!ownerId && c.ownerId === ownerId;
              if (!manages) {
                const holders = c.ownerProjectId ? await api.holdersText(org, [{ capabilities: [PROJECT_OWNER_CAPABILITY], projectId: c.ownerProjectId }]) : undefined;
                const who = c.ownerProjectId ? `this project’s maintainers${holders ? ` (${holders})` : ''}` : (await store.userDisplayName(c.ownerId!)) ?? 'the account’s owner';
                return this.json(res, 403, { error: `Only ${who} can choose who answers ${c.label}'s requests.` });
              }
              // Loosening it is a person's choice: an agent may make an account more careful, never less.
              if (loosens(current.policy, policy) && (callerTaskId || authRecord.kind !== 'human'))
                return this.json(res, 403, { error: `Only a person can make ${c.label} ask less (from "${ELICITATION_POLICY_LABELS[current.policy]}" to "${ELICITATION_POLICY_LABELS[policy]}"); an agent may only make it ask more.` });
              if (loosens(current.policy, policy)) requireInteractiveHuman(callerIdentity);
              const by = callerTaskId ? decidingPrincipal(authRecord) : `user:${ownerId}`;
              return this.json(res, 200, view(await setElicitationPolicy(store, { connectionId: c.id, organizationId: org, policy: policy, by, from: current.policy })));
            }
            if (action === 'tools' || action === 'execute') {
              if (!callerTaskId || !projectId) return this.json(res, 403, { error: 'A task-agent token is required' });
              const trace = (await installationTiming(this.deps.store, { taskId: callerTaskId, role: authRecord.role,
                turnId: authRecord.executionId, workflowRunId: authRecord.executionRunId, attempt: authRecord.executionAttempt }, async row => {
                (await store.appendEvent({ taskId: callerTaskId, type: 'timing', ts: row.wallMs, payload: { ...row } }));
              }));
              if (action === 'tools' && method === 'GET') return this.json(res, 200,
                await withTiming(trace, () => trace.measure('service.discovery', () => service.tools(org, id, callerTaskId, projectId, url.searchParams.get('search') ?? ''))));
              if (action === 'execute' && method === 'POST') {
                if (!b.arguments || typeof b.arguments !== 'object' || Array.isArray(b.arguments))
                  return this.json(res, 400, { error: 'arguments must be an object' });
                // The agent hanging up stops the call (and its wait for a person's answer).
                const gone = new AbortController();
                res.once('close', () => { if (!res.writableFinished) gone.abort(); });
                return this.json(res, 200, await withTiming(trace, () => trace.measure('service.execution', () => service.execute(org, id, callerTaskId, projectId, String(b.tool ?? ''), b.arguments,
                  { role: authRecord.role ?? 'do', signal: gone.signal, asked: (card) => routeRequest(callerTaskId, card),
                    // An account whose answer policy lets the project's Avatār decide its app's questions (wiki features/mcp-elicitation).
                    ...(typeof api.elicitationAvatar === 'function' ? { elicitationAvatar: (account: ServiceConnection) => api.elicitationAvatar(token, callerTaskId, account) } : {}) }),
                  undefined, undefined, toolFailed)));
              }
            } else if (c.ownerProjectId) {
              // The project's account is its maintainers', people and agents alike.
              if (!(await maintains(c.ownerProjectId))) {
                const who = await api.holdersText(org, [{ capabilities: [PROJECT_OWNER_CAPABILITY], projectId: c.ownerProjectId }]);
                return this.json(res, 403, { error: `Only this project’s maintainers${who ? ` (${who})` : ''} can manage its accounts` });
              }
              if (action === 'callback' && method === 'POST') {
                // Back from the sign-in page with an error instead of a code: that sign-in is over, and the card says why.
                const result = typeof b.error === 'string' && b.error
                  ? await service.abandonMcp(org, id, callerTaskId ? undefined : ownerId, b.state, b.error, typeof b.errorDescription === 'string' ? b.errorDescription : undefined)
                  : await service.finishMcp(org, id, callerTaskId ? undefined : ownerId, b.state, b.code);
                this.sweepConnections();
                return this.json(res, 200, result);
              }
              if (action === 'refresh' && method === 'POST') { const result = await service.refresh(org, id); this.sweepConnections(); return this.json(res, 200, service.view(result)); }
              if (action === 'access' && method === 'PUT') return this.json(res, 200, await service.share(org, id, ownerId ?? '', []));
              if (action === 'disconnect' && method === 'POST') { const result = await service.disconnect(org, id, actingPrincipal); this.sweepConnections(); return this.json(res, 200, result); }
              if (action === 'dismiss' && method === 'POST') {
                const dismissed = (await service.dismiss(org, id, actingPrincipal ? (callerTaskId ? actingPrincipal : `user:${actingPrincipal}`) : 'system'));
                if (dismissed.taskId) (await this.deps.api.connectionsChanged(dismissed.taskId).catch(() => undefined));
                return this.json(res, 200, dismissed);
              }
            } else if (callerTaskId && action === 'disconnect' && method === 'POST' && !c.ownerId && c.taskId
              && OPEN_CONNECTION.includes(c.status) && (await store.getTask(c.taskId))?.parentTaskId === callerTaskId) {
              // A sub-task's request is its parent's to decline (src/platform/sub-task-asks.ts).
              return this.json(res, 200, await service.disconnect(org, id, `task:${callerTaskId}`));
            } else if (callerTaskId && ['disconnect', 'dismiss'].includes(action) && method === 'POST' && !c.ownerId && c.taskId
              && OPEN_CONNECTION.includes(c.status) && (await maintains((await store.getTask(c.taskId))?.projectId))) {
              // A request of a project's task is also its maintainers' to decline or ignore —
              // an autonomous project's Avatār among them (wiki features/autonomy).
              if (action === 'disconnect') return this.json(res, 200, await service.disconnect(org, id, `task:${callerTaskId}`));
              const dismissed = (await service.dismiss(org, id, `task:${callerTaskId}`));
              (await this.deps.api.connectionsChanged(c.taskId).catch(() => undefined));
              return this.json(res, 200, dismissed);
            } else {
              const userId = requireOwner();
              if (callerTaskId || (c.ownerId !== userId && !(['disconnect', 'dismiss'].includes(action) && !c.ownerId && c.taskId && (await this.authz.check(token, 'task:edit', { projectId: (await store.getTask(c.taskId))?.projectId, organizationId: org })).ok))) {
                // A person's own account is owner-based: nobody else signs in to it,
                // whatever their rank (task #1093). Say who can.
                const owner = c.ownerId ? (await store.userDisplayName(c.ownerId)) : undefined;
                return this.json(res, 403, { error: owner
                  ? `Only ${owner} can ${c.reconnects ? 'sign in again to' : 'manage'} their ${c.label} account.`
                  : 'Only the connection owner can manage this account' });
              }
              if (action === 'callback' && method === 'POST') {
                const result = typeof b.error === 'string' && b.error
                  ? await service.abandonMcp(org, id, userId, b.state, b.error, typeof b.errorDescription === 'string' ? b.errorDescription : undefined)
                  : await service.finishMcp(org, id, userId, b.state, b.code);
                this.sweepConnections();
                return this.json(res, 200, result);
              }
              if (action === 'refresh' && method === 'POST') {
                const result = await service.refresh(org, id); this.sweepConnections();
                return this.json(res, 200, service.view(result));
              }
              if (action === 'access' && method === 'PUT') {
                if (!Array.isArray(b.projectIds) || b.projectIds.some((id: unknown) => typeof id !== 'string'))
                  return this.json(res, 400, { error: 'projectIds must be an array of project IDs' });
                for (const projectId of b.projectIds) if (!(await this.authz.check(token, 'project:settings:write', { projectId, organizationId: org })).ok)
                  return this.json(res, 403, { error: 'Project settings access required to share an account' });
                return this.json(res, 200, await service.share(org, id, userId, b.projectIds));
              }
              if (action === 'disconnect' && method === 'POST') {
                const result = await service.disconnect(org, id, userId); this.sweepConnections();
                return this.json(res, 200, result);
              }
              if (action === 'dismiss' && method === 'POST') {
                const dismissed = (await service.dismiss(org, id, `user:${userId}`));
                if (dismissed.taskId) (await this.deps.api.connectionsChanged(dismissed.taskId).catch((error) =>
                  console.warn(`[connections] could not wake ${dismissed.taskId} after an ignored request`, error)));
                return this.json(res, 200, dismissed);
              }
            }
          }
          return this.json(res, 404, { error: 'Unknown connection operation' });
        } catch (e) {
          if (e instanceof ConnectionError) return this.json(res, e.status, { error: e.message });
          throw e;
        }
      }

      // ── vault items + credential access requests (wiki plans/PLAN-passwords §§4–7) ──
      if (p.startsWith('/api/vault')) {
        // Bind to the caller's own organization (tenant boundary). The token org
        // is authoritative and cannot be spoofed — auth() validated it against
        // membership; the query-param org only ever narrows within it.
        const organizationId = authRecord?.organizationId ?? requestedScope.organizationId ?? 'org_personal';
        // The project the caller acts within — a task's own, or the one a person
        // named — sees the organization's items and its own, no other project's.
        const scopeProject = requestedScope.projectId ?? authRecord?.projectId;
        // A task's agent also reaches its person's own items and those other
        // members show the organization (wiki features/personal-items).
        const reachTask = authRecord?.taskId && authRecord.taskId !== '*' ? authRecord.taskId : undefined;
        const vault = new VaultItems(store, this.deps.broker, undefined, organizationId, authRecord?.participant, scopeProject,
          reachTask ? { taskId: reachTask } : undefined);
        // Authority over an item is its owner's (owner-authority.ts): the
        // organization's vault capability, or for a project's own item writing
        // that project's settings.
        const ownerPower = async (owner: string | undefined, power: OwnerPower) =>
          (await this.authz.check(token, ORGANIZATION_OWNER_CAPABILITY[power], { organizationId })).ok
          || (!!owner && (await this.authz.check(token, PROJECT_OWNER_CAPABILITY, { projectId: owner, organizationId })).ok);
        const ownerRefusal = async (owner: string | undefined, power: OwnerPower, doing: string) => {
          if (await ownerPower(owner, power)) return undefined;
          const refused = (await this.refusal(token, ORGANIZATION_OWNER_CAPABILITY[power], { organizationId }))
            ?? `missing capability ${ORGANIZATION_OWNER_CAPABILITY[power]}`;
          return `You cannot ${doing}: ${refused}${owner ? ' Its project’s maintainers may.' : ''}`;
        };
        const caps = authRecord?.caps ?? [];
        // A human session's token is task-unscoped; per-task passes/extensions
        // only ever apply to real task-agent bearers.
        const callerTaskId = authRecord?.taskId && authRecord.taskId !== '*' ? authRecord.taskId : undefined;
        const principal = actorPrincipal(callerIdentity.actor);
        const defaultField = (type: string): any =>
          ({ login: 'password', 'api-key': 'secret', 'ssh-key': 'privateKey', env: 'env', passkey: 'passkey', session: 'session', note: 'note' })[type];
        // A saved browser session is never what a lookup by site means: it has no
        // field to fill or reveal, and must not shadow the site's login. Among a
        // site's several items, one this task may already use names the account
        // it works on; then one that holds the field asked for.
        const findItem = async (b: any, field?: string) => {
          if (b.itemId) return vault.get(String(b.itemId));
          if (!b.domain) return undefined;
          // In the order tavya picks (wiki features/personal-items § Resolution):
          // chosen on the task, its person's own, the project's, the
          // organization's, then (only if none of those) another person's;
          // within each, one this task may already use, then one with the field.
          const found = (await vault.findByDomain(String(b.domain))).filter((i) => i.type !== 'session');
          const ordered = await vault.inOrderFor(found, callerTaskId, caps);
          const ranked = await __asyncCollections.map(ordered, async (item, index) => ({ item, index,
            tier: await vault.tierFor(item, callerTaskId, caps),
            rank: ((await vault.covered(caps, callerTaskId, item)) ? 0 : 2) + (field && !item.fields.includes(field as VaultFieldName) ? 1 : 0) }));
          return ranked.sort((a, c) => a.tier - c.tier || a.rank - c.rank || a.index - c.index)[0]?.item;
        };
        // What an agent sees of an item it found, never a secret.
        const itemSummary = async (item: VaultItem) => ({
          id: item.id,
          type: item.type,
          label: item.label,
          ...(item.domains?.length ? { domains: item.domains } : {}),
          ...(item.username ? { username: item.username } : {}),
          ...(item.envVar ? { envVar: item.envVar } : {}),
          fields: item.fields,
          // Read live from a password manager at each use (never its token).
          ...(item.reference ? { from: MANAGER_NAMES[(await getManager(store, item.reference.managerId))?.kind ?? '1password'] } : {}),
          policy: (await vault.effectivePolicy(callerTaskId, item)),
          owner: (await this.vaultOwnerView(item, callerTaskId)),
        });
        // A lookup that found no item, or one without the field, says where else
        // the field may be, so an agent does not conclude the vault lacks it.
        const missing = async (b: any, field: VaultFieldName, item?: VaultItem) => {
          const host = b.domain ? String(b.domain) : item?.domains?.[0];
          const related = host ? relatedVaultItems((await vault.list()), host, field, item?.id) : [];
          const suggestions = await __asyncCollections.map(related, async (other) => ({ ...(await itemSummary(other)), granted: await vault.covered(caps, callerTaskId, other) }));
          const elsewhere = suggestions.length
            ? ` Other vault items hold a ${field} and may be the one: ${suggestions.map((s) => `"${s.label}" (${s.id})`).join(', ')}.`
            : ` Search the vault with list_credentials {query}, or ask for it with request_credential.`;
          return {
            status: 'not_in_vault',
            ...(item ? { itemId: item.id } : {}),
            reason: (item ? `"${item.label}" has no ${field}.` : 'No vault item matches.') + elsewhere,
            ...(suggestions.length ? { suggestions } : {}),
          };
        };
        // Reading an item regardless of its policy is its owner's read authority:
        // the organization's Super-administrators, or a project's maintainers for its own.
        const editRefusal = async (prior: VaultItem | undefined, next: { policy?: any; domains?: string[] }) => {
          const weakens = prior ? weakensProtection(prior, next) : undefined;
          return weakens ? (await ownerRefusal(prior!.ownerProjectId, 'reveal', weakens)) : undefined;
        };
        /** A project of this organization, named as an owner. */
        const ownerProject = async (value: unknown): Promise<string | null | undefined | Error> => {
          if (value === null || value === '') return null;
          if (typeof value !== 'string') return new Error('ownerProjectId must be a project id or null');
          return (await store.getProject(value))?.organizationId === organizationId ? value : new Error(`no project ${value} in this organization`);
        };

        if (p === '/api/vault/import/bitwarden' && method === 'POST') {
          try {
            // The browser sends a one-time plaintext JSON export. Keep it in
            // request memory only: the importer writes each supported secret
            // straight through VaultItems into the encrypted broker.
            const b = await this.body(req, 51 * 1024 * 1024);
            const source = b && typeof b === 'object' && Object.prototype.hasOwnProperty.call(b, 'export') ? b.export : b;
            const requestedPolicy = b?.policy && typeof b.policy === 'object' ? b.policy : undefined;
            const policy = requestedPolicy ? {
              use: requestedPolicy.use === 'ask' ? 'ask' as const : 'auto' as const,
              reveal: requestedPolicy.reveal === 'auto' || requestedPolicy.reveal === 'never'
                ? requestedPolicy.reveal as 'auto' | 'never'
                : 'ask' as const,
            } : undefined;
            const { importBitwardenExport } = await import('../autonomy/bitwarden-import.js');
            const result = (await importBitwardenExport(vault, source, policy));
            (await store.appendAudit({
              principalId: principal,
              action: 'vault.imported',
              scopeKey: organizationId,
              detail: {
                source: 'bitwarden',
                count: result.count,
                created: result.created,
                updated: result.updated,
                skipped: result.skipped.length,
              },
            }));
            return this.json(res, 200, result);
          } catch (e) {
            const status = e instanceof AttachmentError && /too large/i.test(e.message) ? 413 : 400;
            return this.json(res, status, { error: e instanceof Error ? e.message : String(e) });
          }
        }
        if (p === '/api/vault/available' && method === 'GET') {
          if (!callerTaskId) return this.json(res, 400, { error: 'a task-agent token is required' });
          // With a query, the whole vault is searched — what a task may not use
          // yet is exactly what it needs to find before asking for it.
          const query = url.searchParams.get('query')?.trim();
          if (query) return this.json(res, 200, (await __asyncCollections.map(searchVaultItems((await vault.list()), query),
            async (item) => ({ ...(await itemSummary(item)), granted: await vault.covered(caps, callerTaskId, item) }))));
          return this.json(res, 200, (await __asyncCollections.map((await __asyncCollections.filter((await vault.list()), async (item) => (await vault.covered(caps, callerTaskId, item)))), itemSummary)));
        }
        // Password managers linked live (password-managers.ts): the organization's
        // and, within a project, that project's own, managed by their owner's authority.
        const vaultManager = p.match(/^\/api\/vault\/password-managers(?:\/([^/]+)(\/items)?)?$/);
        if (vaultManager) {
          if (!this.deps.broker) return this.json(res, 400, { error: 'no credential broker configured' });
          const [, managerId, items] = vaultManager;
          if (!managerId) {
            if (method === 'GET') {
              const links = await listManagers(store, { organizationId, ...(scopeProject ? { projectId: scopeProject } : {}) });
              return this.json(res, 200, await Promise.all(links.map(async (link) => ({ ...managerView(link),
                canManage: await ownerPower(link.ownerProjectId, 'manage') }))));
            }
            if (method !== 'POST') return this.json(res, 405, { error: 'GET or POST /api/vault/password-managers' });
            // A link made within a project is the project's; otherwise the organization's.
            const owner = requestedScope.projectId;
            const refused = await ownerRefusal(owner, 'manage', 'link a password manager there');
            if (refused) return this.json(res, 403, { error: refused });
            const b = await this.body(req);
            const link = await linkManager(store, this.deps.broker, { kind: b.kind, label: b.label, token: b.token, bitwarden: b.bitwarden,
              principal, owner: { organizationId, ...(owner ? { projectId: owner } : {}) } });
            return this.json(res, 200, managerView(link));
          }
          const link = await getManager(store, managerId);
          // Another organization's, another project's or a person's link is not this caller's to know of.
          if (!link || link.ownerUserId || link.organizationId !== organizationId || (scopeProject && link.ownerProjectId && link.ownerProjectId !== scopeProject))
            return this.json(res, 404, { error: `no password manager ${managerId}` });
          const refused = await ownerRefusal(link.ownerProjectId, 'manage', items ? `browse “${link.label}”` : `unlink “${link.label}”`);
          if (refused) return this.json(res, 403, { error: refused });
          if (items) {
            if (method !== 'GET') return this.json(res, 405, { error: 'GET /api/vault/password-managers/:id/items' });
            return this.json(res, 200, await browseManager(this.deps.broker, link, url.searchParams.get('query') ?? '', Number(url.searchParams.get('limit')) || undefined));
          }
          if (method !== 'DELETE') return this.json(res, 405, { error: 'DELETE /api/vault/password-managers/:id' });
          const removedItems = await new VaultItems(store, this.deps.broker, undefined, organizationId).deleteReferencesTo(link.id);
          await unlinkManager(store, this.deps.broker, link, principal);
          return this.json(res, 200, { deleted: true, removedItems });
        }
        if (p === '/api/vault/items' && method === 'GET') {
          // What the caller may do with each, by owner, so the console offers only that.
          const powers = new Map<string, Promise<{ canManage: boolean; canReveal: boolean }>>();
          const powersOf = (owner: string | undefined) => powers.get(owner ?? '') ?? powers.set(owner ?? '', (async () => ({
            canManage: await ownerPower(owner, 'manage'), canReveal: await ownerPower(owner, 'reveal') }))()).get(owner ?? '')!;
          // A person's item says here whose it is, never whom else they let use it
          // (that is theirs to see, on Profile → Personal).
          const unshared = (item: VaultItem): VaultItem => item.ownerUserId && item.sharing?.people
            ? { ...item, sharing: { ...item.sharing, people: undefined } } : item;
          return this.json(res, 200, await Promise.all((await vault.listForSelection()).map(async (item) => ({ ...unshared(item), ...(await powersOf(item.ownerProjectId)) }))));
        }
        if (p === '/api/vault/items' && method === 'POST') {
          const b = await this.body(req);
          const domains = Array.isArray(b.domains) ? b.domains.map(String) : typeof b.domains === 'string' ? b.domains.split(/[,\s]+/).filter(Boolean) : undefined;
          const prior = b.id ? (await vault.get(String(b.id))) : undefined;
          if (b.id && !prior) return this.json(res, 404, { error: `no vault item ${b.id}` });
          if (prior?.ownerUserId) return this.json(res, 403, { error: await ownerOnlyText(store, prior.ownerUserId, prior.label, 'changing') });
          // A new item belongs where it is made — a project's settings make the
          // project's — unless the caller names an owner.
          const named = Object.prototype.hasOwnProperty.call(b, 'ownerProjectId') ? (await ownerProject(b.ownerProjectId)) : undefined;
          if (named instanceof Error) return this.json(res, 400, { error: named.message });
          const owner = prior ? prior.ownerProjectId : named === undefined ? requestedScope.projectId : named ?? undefined;
          const unmanaged = (await ownerRefusal(owner, 'manage', prior ? `change "${prior.label}"` : 'add a credential there'));
          if (unmanaged) return this.json(res, 403, { error: unmanaged });
          // Moving an item changes who sees, uses and decides it: the organization's call.
          const moves = !!prior && named !== undefined && (named ?? undefined) !== prior.ownerProjectId;
          if (moves) {
            const refused = (await ownerRefusal(undefined, 'manage', `move "${prior!.label}"`))
              ?? (named ? (await ownerRefusal(named, 'manage', `move "${prior!.label}" there`)) : undefined);
            if (refused) return this.json(res, 403, { error: refused });
          }
          const refused = (await editRefusal(prior, { policy: b.policy, domains }));
          if (refused) return this.json(res, 403, { error: refused });
          const saved = (await vault.save({
            id: b.id ? String(b.id) : undefined,
            ...(prior ? (moves ? { ownerProjectId: named ?? null } : {}) : owner ? { ownerProjectId: owner } : {}),
            type: vaultItemType(b.type),
            label: String(b.label ?? ''),
            domains,
            username: b.username ? String(b.username) : undefined,
            tags: Array.isArray(b.tags) ? b.tags.map(String) : typeof b.tags === 'string' ? b.tags.split(/[,\s]+/).filter(Boolean) : undefined,
            envVar: b.envVar ? String(b.envVar) : undefined,
            ...(typeof b.exclusive === 'boolean' ? { exclusive: b.exclusive } : {}),
            policy: b.policy,
            secrets: b.secrets,
            ...(b.reference !== undefined ? { reference: b.reference } : {}),
            provenance: { source: 'manual' },
          }));
          // A human rotating a secret propagates to its imported source or
          // agent-created write-back targets (field-level, notes preserved)
          // when the corresponding connector's write-back is on.
          let propagated;
          if (b.id && b.secrets && Object.keys(b.secrets).length) {
            try {
              const { defaultConnectors } = await import('../autonomy/connectors.js');
              propagated = await defaultConnectors(store, vault, this.deps.broker, organizationId,
                { hostLocal: this.hostLocal, hosted: this.deps.hosted, githubApp: this.deps.githubApp })
                .propagate(saved.id, Object.keys(b.secrets) as any);
            } catch (e) {
              propagated = { error: `vault updated, but pushing to the source store failed: ${e instanceof Error ? e.message : String(e)}` } as any;
            }
          }
          return this.json(res, 200, { ...saved, ...(propagated ? { propagated } : {}) });
        }
        // Explicit credential administration permits audited inspection for any
        // authorized actor. Ordinary task use still follows /api/vault/resolve
        // and its independent per-item grants and reveal policy.
        const viReveal = p.match(/^\/api\/vault\/items\/([^/]+)\/reveal$/);
        if (viReveal && method === 'POST') {
          const item = (await vault.get(viReveal[1]!));
          if (!item) return this.json(res, 404, { error: `no vault item ${viReveal[1]}` });
          // A person's item is revealed to its owner on their own page, to a task only through its owner's decision.
          if (item.ownerUserId) return this.json(res, 403, { error: await ownerOnlyText(store, item.ownerUserId, item.label, 'revealing') });
          const refused = (await ownerRefusal(item.ownerProjectId, 'reveal', `reveal "${item.label}"`));
          if (refused) return this.json(res, 403, { error: refused });
          const b = await this.body(req);
          const field = String(b.field ?? defaultField(item.type)) as any;
          if (!ITEM_FIELDS[item.type].includes(field))
            return this.json(res, 400, { error: `item type ${item.type} has no field ${field}` });
          if (!item.fields.includes(field))
            return this.json(res, 400, { error: `item "${item.label}" has no stored ${field}` });
          const value = (await vault.resolveField(item, field, { principal, mode: 'reveal', ...(callerTaskId ? { taskId: callerTaskId } : {}) }));
          res.setHeader('cache-control', 'private, no-store');
          return this.json(res, 200, { itemId: item.id, field, value });
        }
        const viDel = p.match(/^\/api\/vault\/items\/([^/]+)$/);
        if (viDel && method === 'DELETE') {
          const item = (await vault.get(viDel[1]!));
          if (item?.ownerUserId) return this.json(res, 403, { error: await ownerOnlyText(store, item.ownerUserId, item.label, 'deleting') });
          if (item) {
            const refused = (await ownerRefusal(item.ownerProjectId, 'manage', `delete "${item.label}"`));
            if (refused) return this.json(res, 403, { error: refused });
            (await vault.delete(item.id));
          } else if (scopeProject && (await new VaultItems(store, undefined, undefined, organizationId).get(viDel[1]!)))
            // Another project's item is not this caller's to know of, let alone delete.
            return this.json(res, 404, { error: `no vault item ${viDel[1]}` });
          return this.json(res, 200, { deleted: true });
        }
        // Agent write-back (§7 store_credential). Two distinct powers:
        //  • CREATE (and fully update items this same task created) — the
        //    narrow vault:store, as before.
        //  • ROTATE the SECRETS of any item the task's grant covers for use —
        //    when an agent changes a password on the site, the stored value is
        //    stale for everyone until it's updated, so rotation rides the same
        //    authorization as using the credential. Metadata/policy/label edits
        //    on someone else's item remain a human/credential:write action:
        //    the rotation path ignores everything except `secrets`.
        if (p === '/api/vault/store' && method === 'POST') {
          const b = await this.body(req);
          if (!callerTaskId && !allows(caps, 'credential:write')) return this.json(res, 400, { error: 'a task-agent token is required' });
          const prior = b.id ? (await vault.get(String(b.id))) : undefined;
          if (b.id && !prior) return this.json(res, 404, { error: `no vault item ${b.id}` });
          // A person's item is never the task's to edit: at most its secret is rotated (below).
          const ownItem = !prior || (!prior.ownerUserId && (!callerTaskId || prior.provenance.taskId === callerTaskId || (await ownerPower(prior.ownerProjectId, 'manage'))));
          // A credential an agent stores belongs to its task's project (its
          // maintainers decide and read it; it goes with the project), unless
          // the caller names an owner it manages.
          const taskProject = callerTaskId ? (await store.taskProjectIdAsync(callerTaskId)) : undefined;
          let storedOwner = prior ? undefined : taskProject ?? requestedScope.projectId;
          if (!prior && Object.prototype.hasOwnProperty.call(b, 'ownerProjectId')) {
            const named = (await ownerProject(b.ownerProjectId));
            if (named instanceof Error) return this.json(res, 400, { error: named.message });
            storedOwner = named ?? undefined;
            const refused = storedOwner === taskProject && storedOwner ? undefined : (await ownerRefusal(storedOwner, 'manage', 'store a credential there'));
            if (refused) return this.json(res, 403, { error: refused });
          }
          let saved;
          if (ownItem) {
            // An item this task created holds a secret it already knows.
            if (prior && !(callerTaskId && prior.provenance.taskId === callerTaskId)) {
              const refused = (await editRefusal(prior, { policy: b.policy, domains: Array.isArray(b.domains) ? b.domains.map(String) : undefined }));
              if (refused) return this.json(res, 403, { error: refused });
            }
            saved = (await vault.save({
              id: prior?.id,
              ...(storedOwner ? { ownerProjectId: storedOwner } : {}),
              type: vaultItemType(b.type),
              label: String(b.label ?? ''),
              domains: Array.isArray(b.domains) ? b.domains.map(String) : undefined,
              username: b.username ? String(b.username) : undefined,
              tags: Array.isArray(b.tags) ? b.tags.map(String) : undefined,
              envVar: b.envVar ? String(b.envVar) : undefined,
              policy: b.policy,
              secrets: b.secrets,
              provenance: { source: callerTaskId ? `task:${callerTaskId}` : 'manual', taskId: callerTaskId },
            }));
          } else {
            // Rotation of a foreign item: allowed iff the task's grant covers it.
            //
            // INTENDED: this is gated on the *use* grant, deliberately NOT on the
            // item's `reveal` policy — so a use-only task may rotate an item whose
            // policy is `reveal: 'never'`, and thereby know the value it just set.
            // That looks like a hole but the alternative is worse: an agent that
            // changes a password on a live site and then cannot write it back
            // leaves the vault holding a stale value and locks everyone out. Note
            // the "leaked" secret is one the agent chose, not one it learned, and
            // it is only a working credential if the agent really did change the
            // site — otherwise it has merely desynced the vault, which the audit
            // record below makes visible. Availability wins here; don't "fix" it
            // by gating on reveal.
            if (!(await vault.covered(caps, callerTaskId, prior!)))
              return this.json(res, 403, { error: 'this task was not granted this credential — request_credential first, or create your own item' });
            const secretFields = Object.keys(b.secrets ?? {});
            if (!secretFields.length)
              return this.json(res, 403, { error: 'only the secrets of a granted item can be updated (metadata and policy stay with its owner)' });
            saved = (await vault.save({ id: prior!.id, type: prior!.type, secrets: b.secrets }));
            (await store.appendAudit({ principalId: `task:${callerTaskId}`, action: 'vault.rotated',
              detail: { itemId: prior!.id, label: prior!.label, fields: secretFields } }));
          }
          // Best-effort propagation of rotated fields back to imported sources
          // and agent-created write-back targets (§9 updateSecret) — the vault
          // is already correct either way.
          let propagated;
          if (prior && b.secrets) {
            try {
              const { defaultConnectors } = await import('../autonomy/connectors.js');
              propagated = await defaultConnectors(store, vault, this.deps.broker, organizationId,
                { hostLocal: this.hostLocal, hosted: this.deps.hosted, githubApp: this.deps.githubApp })
                .propagate(saved.id, Object.keys(b.secrets) as any);
            } catch (e) {
              propagated = { error: `vault updated, but pushing to the source store failed: ${e instanceof Error ? e.message : String(e)}` } as any;
            }
          }
          // A newly registered account follows the operator's connector
          // write-back policy automatically. Requiring the task to call the
          // administrative connector endpoint would make the advertised
          // `vault:store` capability insufficient for its only purpose.
          let writeBack: Array<{ connector: string; externalId?: string; error?: string }> = [];
          if (!prior) {
            const { defaultConnectors } = await import('../autonomy/connectors.js');
            writeBack = await defaultConnectors(store, vault, this.deps.broker, organizationId,
              { hostLocal: this.hostLocal, hosted: this.deps.hosted, githubApp: this.deps.githubApp }).writeBackCreated(saved.id);
            for (const result of writeBack) {
              (await store.appendAudit({ principalId: callerTaskId ? `task:${callerTaskId}` : principal,
                action: result.error ? 'vault.write_back.failed' : 'vault.write_back',
                detail: { itemId: saved.id, ...result } }));
            }
          }
          // The task knows what it stored; keep it out of what is kept of the task.
          (await recordSecretRefs(store, callerTaskId, Object.keys(b.secrets ?? {})
            .filter((field): field is VaultFieldName => saved.fields.includes(field as VaultFieldName)).map((field) => handleRef(itemHandle(saved.id, field)))));
          return this.json(res, 200, { id: saved.id, label: saved.label, type: saved.type, fields: saved.fields,
            ...(propagated ? { propagated } : {}), ...(writeBack?.length ? { writeBack } : {}) });
        }
        // Plaintext reveal (§5C) — per-item grant + reveal policy, audited.
        // A TOTP field yields only the current one-time code, never the seed,
        // so it is blind use (§5B) like a browser fill, not a reveal.
        if (p === '/api/vault/resolve' && method === 'POST') {
          const b = await this.body(req);
          const item = (await findItem(b, b.field));
          if (!item) return this.json(res, 200, (await missing(b, (b.field as VaultFieldName) ?? 'password')));
          const seedOnly = item.type === 'login' && !item.fields.includes('password') && item.fields.includes('totp');
          const field = (b.field as any) ?? (seedOnly ? 'totp' : defaultField(item.type));
          if (!ITEM_FIELDS[item.type].includes(field)) return this.json(res, 400, { error: `item type ${item.type} has no field ${field}` });
          if (!item.fields.includes(field)) return this.json(res, 200, (await missing(b, field, item)));
          const mode: AccessMode = field === 'totp' ? 'use' : 'reveal';
          const decision = (await vault.access(caps, callerTaskId, item, mode, { consume: true }));
          if (decision.status !== 'granted')
            return this.json(res, 200, (await this.autoRaiseCredential(vault, decision, { token, caps, taskId: callerTaskId, projectId: authRecord?.projectId, item, field, mode, why: b.why })));
          const value = field === 'totp'
            ? (await vault.totp(item, { taskId: callerTaskId, principal }))
            : (await vault.resolveField(item, field, { taskId: callerTaskId, principal, mode: 'reveal' }));
          const notes = b.field == null && mode === 'reveal' && item.type === 'login' && item.fields.includes('note')
            ? (await vault.resolveField(item, 'note', { taskId: callerTaskId, principal, mode: 'reveal' })) : undefined;
          return this.json(res, 200, { status: 'granted', itemId: item.id, field, ...(item.username ? { username: item.username } : {}), value, ...(notes !== undefined ? { notes } : {}) });
        }
        // Zero-exposure browser fill (§5B) — the secret goes gateway → CDP,
        // never through the agent. `username` fills metadata; `totp` fills the
        // current code computed broker-side from the stored seed.
        if (p === '/api/vault/fill' && method === 'POST') {
          const b = await this.body(req);
          const asked = b.field ? String(b.field) : undefined;
          const item = (await findItem(b, asked === 'username' ? undefined : asked ?? 'password'));
          if (!item) return this.json(res, 200, (await missing(b, (asked && asked !== 'username' ? asked : 'password') as VaultFieldName)));
          // A key is pasted into a page as often as a password is typed (a CI
          // secret, a provider's settings): refusing it made agents copy keys
          // into login items just to fill them (tavya.error 4d9a1394a8db6a67).
          const fillable = BROWSER_FILL_FIELDS[item.type] ?? [];
          const field = asked ?? fillable.find((f) => f !== 'username') ?? 'password';
          if (!fillable.includes(field))
            return this.json(res, 400, { error: `browser fill types ${Object.entries(BROWSER_FILL_FIELDS).map(([type, fields]) => `${type}: ${fields.join(', ')}`).join('; ')} — "${item.label}" is a ${item.type}` });
          if (field !== 'username' && !item.fields.includes(field as VaultFieldName)) return this.json(res, 200, (await missing(b, field as VaultFieldName, item)));
          // The page origin is checked against the item's domains; an item without
          // any cannot be typed safely, but its one-time code can still be read.
          if (!item.domains?.length) return this.json(res, 400, { error: `browser fill requires credential domains; "${item.label}" has none${field === 'totp' ? ' — read its code with get_credential {itemId, field: "totp"} and type it' : ''}` });
          const decision = (await vault.access(caps, callerTaskId, item, 'use'));
          if (decision.status !== 'granted')
            return this.json(res, 200, (await this.autoRaiseCredential(vault, decision, { token, caps, taskId: callerTaskId, projectId: authRecord?.projectId, item, field: b.field, mode: 'use', why: b.why })));
          if (field === 'username' && !item.username) return this.json(res, 400, { error: `item "${item.label}" has no ${field}` });
          const resolveText = async () => {
            if (field === 'username') return item.username!;
            const granted = await vault.access(caps, callerTaskId, item, 'use', { consume: true });
            if (granted.status !== 'granted') throw new Error('credential approval is no longer available');
            return field === 'totp'
              ? await vault.totp(item, { taskId: callerTaskId, principal })
              : await vault.resolveField(item, field as any, { taskId: callerTaskId, principal, mode: 'use' });
          };
          try {
            const origin = await this.fillCredential(callerTaskId, {
              selector: String(b.selector ?? ''), expectDomains: item.domains, resolveText,
            });
            return this.json(res, 200, { status: 'granted', itemId: item.id, filled: true, origin });
          } catch (e) {
            return this.json(res, 400, { error: e instanceof Error ? e.message : String(e) });
          }
        }
        if (p === '/api/vault/requests' && method === 'GET') {
          const requests = (await vault.requests({
            taskId: url.searchParams.get('taskId') ?? undefined,
            status: (url.searchParams.get('status') as any) ?? undefined,
          }));
          // Within a project, its own tasks' requests only.
          const shown = scopeProject ? (await __asyncCollections.filter(requests, async (request) =>
            (await store.taskProjectIdAsync(request.taskId)) === scopeProject)) : requests;
          // Whether this reader may decide each pending one, as the resolve route
          // below would answer, so the console shows no button it then refuses (task #1093).
          // One rule, which a task's to-do list reads too (KarmaxApi.credentialDecisionView).
          const decision = (request: CredentialAccessRequest) => api.credentialDecisionView(token, authRecord, request, organizationId, requestedScope);
          const readerUser = authRecord?.humanSubject?.userId ?? (callerTaskId ? await store.taskPersonUserId(callerTaskId) : undefined);
          return this.json(res, 200, (await __asyncCollections.map(shown, async (request) =>
            ({ ...(await this.credentialRequestView(request, organizationId, readerUser)), ...(await decision(request)) }))));
        }
        // The pull model (§7): an agent escalates for an item it lacks.
        if (p === '/api/vault/requests' && method === 'POST') {
          const b = await this.body(req);
          if (!callerTaskId) return this.json(res, 400, { error: 'a task-agent token is required to request credential access' });
          // The vault announces a new request on the task itself.
          const decision = (await this.requestCredential(token, vault, {
            taskId: callerTaskId,
            projectId: authRecord?.projectId,
            caps,
            itemId: b.itemId ? String(b.itemId) : undefined,
            domain: b.domain ? String(b.domain) : undefined,
            field: b.field,
            mode: b.mode,
            kind: b.kind === 'reset' ? 'reset' : undefined,
            why: b.why ? String(b.why) : undefined,
            ...(b.urgency ? { urgency: normalizeUrgency(b.urgency) } : {}),
          }));
          return this.json(res, 200, decision);
        }
        const vres = p.match(/^\/api\/vault\/requests\/([^/]+)\/resolve$/);
        if (vres && method === 'POST') {
          const b = await this.body(req);
          const action = String(b.action ?? '');
          if (!['once', 'task', 'always', 'deny', 'dismiss'].includes(action)) return this.json(res, 400, { error: 'action must be once | task | always | deny | dismiss' });
          const asking = (await vault.requests()).find((candidate) => candidate.id === vres[1]);
          // Decided already: that is the answer, before whether this caller could have.
          if (asking && asking.status !== 'pending')
            return this.json(res, 409, { error: `credential request ${asking.id} was already ${await decidedText(store, asking)}; nothing to do` });
          // A person's item is decided by its owner (or the Avatār they chose)
          // alone, never by organization authority (wiki features/personal-items).
          // The asking task's parent may still decline, and anyone it asks may Ignore.
          // Who decides is the engine's (src/platform/authz/rules/requests.ts): the same rule the
          // request's buttons are shown by (credentialDecisionView).
          const personalItem = asking?.itemId ? (await vault.decisionItem(asking.itemId)) : undefined;
          const personalOwner = personalItem?.ownerUserId ?? asking?.ownerUserId;
          const verb = action === 'deny' ? 'deny' : action === 'dismiss' ? 'dismiss' : 'approve';
          const asker = authRecord ? await this.authz.principalOf(authRecord, token) : undefined;
          const chosenItemId = b.itemId ? String(b.itemId) : undefined;
          if (!asking) return this.json(res, 404, { error: `no credential request ${vres[1]}` });
          if (!asker) return this.json(res, 401, { error: 'unauthorized' });
          if (verb === 'approve' && !personalOwner && !(asking.itemId ?? chosenItemId))
            return this.json(res, 400, { error: 'bind this request to a vault item first (add the item, then resolve with its itemId)' });
          const decision = await this.authz.authorize(asker, { kind: 'decide-request', type: 'credential', request: asking, organizationId, verb,
            ...(chosenItemId ? { itemId: chosenItemId } : {}) } as never);
          await this.authz.shadow('vault.request.resolve', decision, async () => {
            const legacyItem = asking?.itemId ? (await vault.decisionItem(asking.itemId)) : undefined;
            const legacyOwner = legacyItem?.ownerUserId ?? asking?.ownerUserId;
            const legacyDecides = legacyOwner && authRecord ? (await personalDecider(store, authRecord, legacyOwner, organizationId)) : undefined;
            if (legacyOwner && !legacyDecides) {
              const parentDeclines = action === 'deny' && !!callerTaskId && !!asking
                && (await store.getTask(asking.taskId))?.parentTaskId === callerTaskId;
              const told = action === 'dismiss' && !!authRecord?.humanSubject && callerTaskId !== asking?.taskId
                && (asking?.audience ?? []).includes(`user:${authRecord.humanSubject.userId}`);
              if (!parentDeclines && !told)
                return false;
            }
            if (!legacyOwner) {
              const unreadable = (await this.refusal(token, 'credential:read', requestedScope));
              if (unreadable) return false;
            }
            const unwritable = legacyOwner ? undefined : (await this.refusal(token, 'credential:write', requestedScope));
            if (unwritable) {
              const parentDeclines = action === 'deny' && !!callerTaskId && !!asking
                && (await store.getTask(asking.taskId))?.parentTaskId === callerTaskId;
              // A project's maintainers decide what its tasks ask for: they may
              // refuse anything, and approve what the project owns (below).
              const askerProject = asking ? await store.taskProjectIdAsync(asking.taskId) : undefined;
              const maintainsAsker = !!asking && (await this.authz.check(token, PROJECT_OWNER_CAPABILITY,
                { projectId: askerProject, organizationId })).ok;
              // The vault's request is authority-based: anyone who holds it may decide,
              // and the refusal names them (task #1093).
              if (!parentDeclines && !maintainsAsker) {
                return false;
              }
            }
            // (In the old route Ignore returned before this: only approving needs the item's reveal authority.)
            if (action !== 'deny' && action !== 'dismiss' && !legacyOwner) {
              const itemId = asking?.itemId ?? chosenItemId;
              const item = itemId ? (await vault.get(itemId)) : undefined;
              if (item?.ownerUserId || !item) return false;
              if (!(await ownerPower(item.ownerProjectId, 'reveal'))) return false;
            }
            if (action === 'dismiss' && callerTaskId === asking.taskId) return false;
            return true;
          }, { requestId: asking.id, verb, principal: asker.id });
          if (!decision.allow) return this.json(res, 403, { error: await this.authz.refusal(asker, decision) });
          if (action === 'dismiss') {
            // Silencing an ask is for whoever it would notify, never the agent asking.
            const request = (await vault.requests()).find((candidate) => candidate.id === vres[1]);
            if (request && callerTaskId === request.taskId) return this.json(res, 403, { error: 'an agent cannot dismiss its own request' });
            try {
              const dismissed = (await vault.dismiss(vres[1]!, principal));
              const task = (await store.getTask(dismissed.taskId));
              if (task && (await store.getProject(task.projectId))?.organizationId === organizationId)
                (await this.emitTaskEvent({ taskId: dismissed.taskId, type: 'credential.approval-dismissed', ts: Date.now(),
                  payload: { requestId: dismissed.id } }));
              return this.json(res, 200, (await this.credentialRequestView(dismissed, organizationId)));
            } catch (e) {
              return this.json(res, 400, { error: e instanceof Error ? e.message : String(e) });
            }
          }
          try {
            const resolved = (await vault.resolve(vres[1]!, { action: action as any, by: personalOwner && authRecord ? decidingPrincipal(authRecord) : principal, itemId: b.itemId ? String(b.itemId) : undefined }));
            const item = resolved.itemId ? (await vault.decisionItem(resolved.itemId)) : undefined;
            const label = item?.label ?? resolved.domain ?? 'credential';
            const message = action === 'deny'
              ? `[${(await this.siteName)} credential decision]\n\nAccess to "${label}" was denied. Do not request it again; continue without it or explain why the task cannot proceed.`
              : `[${(await this.siteName)} credential decision]\n\nAccess to "${label}" was approved (${action}). Retry the blocked ${resolved.mode} operation now; the grant is already active.`;
            const resume = await api.resumeAfterCredentialDecision(resolved.taskId, message);
            const task = (await store.getTask(resolved.taskId));
            if (task && (await store.getProject(task.projectId))?.organizationId === organizationId) {
              (await this.emitTaskEvent({
                taskId: resolved.taskId,
                type: 'credential.approval-resolved',
                ts: Date.now(),
                payload: { requestId: resolved.id, itemId: resolved.itemId, action, resumed: resume.resumed },
              }));
            }
            return this.json(res, 200, { ...(await this.credentialRequestView(resolved, organizationId)), resume });
          } catch (e) {
            return this.json(res, 400, { error: e instanceof Error ? e.message : String(e) });
          }
        }

        // ── external store connectors (§9) ──
        if (p.startsWith('/api/vault/connectors')) {
          if (!this.deps.broker) return this.json(res, 400, { error: 'no credential broker configured' });
          const { defaultConnectors } = await import('../autonomy/connectors.js');
          const connectors = defaultConnectors(store, vault, this.deps.broker, organizationId,
            { hostLocal: this.hostLocal, hosted: this.deps.hosted, githubApp: this.deps.githubApp });
          if (p === '/api/vault/connectors' && method === 'GET') return this.json(res, 200, await connectors.describe());
          const connName = p.match(/^\/api\/vault\/connectors\/([^/]+)(?:\/([^/]+))?$/);
          if (connName && !connectors.get(connName[1]!)) return this.json(res, 404, { error: `no connector "${connName[1]}"` });
          if (connName && method === 'POST') {
            const b = await this.body(req);
            const action = connName[2];
            // A connector the vault writes back to receives its secrets: choosing
            // or redirecting one is vault read access. Importing is not.
            const exports = ['connect', 'write-back', 'retry-write-back', 'retry-writes'].includes(action ?? '')
              || (action === 'config' && b.writeBack === true) || (action === 'sync' && b.writeBack === true);
            if (exports) {
              const refused = (await ownerRefusal(undefined, 'reveal', `connect a password store the vault is copied to`));
              if (refused) return this.json(res, 403, { error: refused });
            }
            try {
              if (action === 'connect') {
                return this.json(res, 200, { connected: true, ...(await connectors.connect(connName[1]!, String(b.secret ?? ''))) });
              }
              if (action === 'config') {
                let config = typeof b.writeBack === 'boolean'
                  ? (await connectors.setConfig(connName[1]!, { writeBack: b.writeBack }))
                  : (await connectors.config(connName[1]!));
                if (b.autoSync && typeof b.autoSync === 'object') config = (await connectors.setAutoSync(connName[1]!, {
                  keepUpdated: b.autoSync.keepUpdated === true,
                  importNew: b.autoSync.importNew === true,
                  externalIds: Array.isArray(b.autoSync.externalIds) ? b.autoSync.externalIds.map(String) : [],
                  policy: b.autoSync.policy,
                }));
                return this.json(res, 200, config);
              }
              if (connName[1] === 'pass-git') {
                if (action === 'check') {
                  const secret = await connectors.secretFor('pass-git');
                  if (!secret) throw new Error('Connect a password store first');
                  return this.json(res, 200, await connectors.get('pass-git')!.validateSecret!(secret));
                }
                if (action === 'catalog') {
                  const { GitPassConnector } = await import('../autonomy/connectors.js');
                  const connector = connectors.get('pass-git');
                  if (connector instanceof GitPassConnector) return this.json(res, 200, await connector.catalog());
                }
                if (action === 'retry-write-back') return this.json(res, 200, await connectors.retryWriteBack(String(b.itemId ?? '')) ?? { skipped: 'write-back disabled' });
                if (action === 'accept-remote') return this.json(res, 200, await connectors.acceptRemote(String(b.itemId ?? '')));
              }
              if (action === 'list') return this.json(res, 200, await connectors.get(connName[1]!)!.list());
              if (action === 'sync') return this.json(res, 200, await connectors.sync(connName[1]!, Array.isArray(b.externalIds) ? b.externalIds.map(String) : [],
                { policy: b.policy, writeBack: typeof b.writeBack === 'boolean' ? b.writeBack : undefined }));
              if (action === 'discard-writes') return this.json(res, 200, {discarded:(await connectors.discardWrites(connName[1]!))});
              if (action === 'retry-writes') return this.json(res, 200, await connectors.retryWrites({connector:connName[1]!}));
              if (action === 'write-back') return this.json(res, 200, (await connectors.writeBack(connName[1]!, String(b.itemId ?? ''))) ?? { skipped: 'write-back disabled for this connector' });
            } catch (e) {
              return this.json(res, 400, { error: e instanceof Error ? e.message : String(e) });
            }
            return this.json(res, 404, { error: 'unknown connector action' });
          }
        }

        // ── saved browser sessions ──
        // A site's sign-in, captured from one task's browser and restored into
        // another's (browser-session.ts). This is how a site reached through
        // "Sign in with Google" is shared without the identity provider's
        // password, which would open every site federated through it. Holding
        // tasks refresh it after every turn (session-holds.ts).
        if (p === '/api/vault/session/save' || p === '/api/vault/session/use') {
          if (method !== 'POST') return this.json(res, 405, { error: 'use POST' });
          if (!callerTaskId) return this.json(res, 400, { error: 'sessions are saved from and restored into a task\'s own browser; call this with a task-agent token' });
          const b = await this.body(req);
          const { captureSession, restoreSession, parseSavedSession, sessionDomainError, sessionState } = await import('../autonomy/browser-session.js');
          const holds = await import('../autonomy/session-holds.js');
          const raise = (decision: { status: AccessStatus; reason?: string }, item: VaultItem) =>
            this.autoRaiseCredential(vault, decision, { token, caps, taskId: callerTaskId, projectId: authRecord?.projectId, item, mode: 'use', why: b.why });
          const busy = (item: VaultItem, heldBy: { taskId: string; num?: number; title?: string }) => this.json(res, 200, {
            status: 'busy', itemId: item.id, heldBy,
            reason: `${heldBy.num !== undefined ? `task #${heldBy.num}` : 'another task'} is signed in with "${item.label}", which works in one task at a time. Pause, then call use_session again; it frees up when that task's world parks or the task ends.`,
          });
          try {
            if (p === '/api/vault/session/save') {
              const prior = b.itemId ? (await vault.get(String(b.itemId))) : undefined;
              if (b.itemId && !prior) return this.json(res, 404, { error: `no vault item ${b.itemId}` });
              if (prior && prior.type !== 'session') return this.json(res, 400, { error: `vault item ${prior.id} is a ${prior.type}, not a saved session` });
              // Replacing another task's session takes the grant that using it does;
              // a person's own session takes theirs, whatever the organization grants.
              if (prior && prior.provenance.taskId !== callerTaskId && (prior.ownerUserId || !allows(caps, 'credential:write'))) {
                const decision = (await vault.access(caps, callerTaskId, prior, 'use'));
                if (decision.status !== 'granted') return this.json(res, 200, await raise(decision, prior));
              }
              const domains = prior?.domains ?? (Array.isArray(b.domains) ? b.domains.map(String) : b.domain ? [String(b.domain)] : []);
              if (!domains.length) return this.json(res, 400, { error: 'name the site, e.g. domain "notion.so"' });
              for (const domain of domains) {
                const error = sessionDomainError(domain);
                if (error) return this.json(res, 400, { error });
              }
              if (prior) {
                const lease = await holds.acquireLease(store, organizationId, prior, callerTaskId);
                if (!lease.granted) return busy(prior, lease.heldBy);
              }
              const opener = await this.taskPageOpener(callerTaskId, 'saved sessions');
              if ('error' in opener) return this.json(res, 400, { error: opener.error });
              const page = await opener.open(domains);
              let captured: Awaited<ReturnType<typeof captureSession>>;
              try { captured = await captureSession(page.session, domains); } finally { await page.session.close(); }
              if (!captured.saved.cookies.length && !captured.saved.storage.length)
                return this.json(res, 400, { error: `the browser holds no session for ${domains.join(', ')}; sign in on the site first` });
              const saved = (await vault.save({
                id: prior?.id,
                type: 'session',
                label: String(b.label ?? '').trim() || prior?.label || `${domains[0]} (signed in)`,
                domains,
                username: b.username ? String(b.username) : undefined,
                ...(typeof b.exclusive === 'boolean' ? { exclusive: b.exclusive } : {}),
                // A session skips the site's 2FA, so its value is never shown to an agent.
                ...(prior ? {} : { policy: { use: 'auto' as const, reveal: 'never' as const } }),
                secrets: { session: JSON.stringify(captured.saved) },
                provenance: { source: `task:${callerTaskId}`, taskId: callerTaskId },
              }));
              if (!prior && saved.exclusive) await holds.acquireLease(store, organizationId, saved, callerTaskId);
              await holds.recordHold(store, organizationId, callerTaskId, saved.id);
              (await store.appendAudit({ principalId: `task:${callerTaskId}`, action: 'vault.session.saved',
                detail: { itemId: saved.id, label: saved.label, cookies: captured.saved.cookies.length, replaced: !!prior } }));
              const storage = captured.saved.storage[0];
              return this.json(res, 200, { itemId: saved.id, label: saved.label, domains, cookies: captured.saved.cookies.length,
                localStorage: !!storage?.localStorage.length, sessionStorage: !!storage?.sessionStorage?.length,
                indexedDB: (storage?.indexedDB ?? []).map((db) => db.name),
                ...(saved.exclusive ? { exclusive: true } : {}), ...(captured.omitted.length ? { omitted: captured.omitted } : {}) });
            }
            const item = b.itemId ? (await vault.get(String(b.itemId)))
              : b.domain ? (await vault.findByDomain(String(b.domain))).find((i) => i.type === 'session') : undefined;
            if (!item || item.type !== 'session')
              return this.json(res, 200, { status: 'not_in_vault', reason: `no saved session${b.domain ? ` for ${b.domain}` : ''}; sign in on the site, then call save_session` });
            const domains = item.domains ?? [];
            // The site's own sign-in, for when the session no longer works.
            const fallback = (await vault.findByDomain(domains[0] ?? '')).filter((i) => i.type === 'login' || i.type === 'passkey')
              .map((i) => ({ itemId: i.id, label: i.label, type: i.type, tool: i.type === 'login' ? 'fill_credential' : 'use_passkey' }));
            const signInAgain = fallback.length
              ? `sign in with ${fallback.map((f) => `${f.tool} (itemId ${f.itemId}, "${f.label}")`).join(' or ')}, then call save_session with itemId ${item.id}`
              : `sign in again (or ask a person to, through this task's desktop), then call save_session with itemId ${item.id}`;
            const checked = (await vault.access(caps, callerTaskId, item, 'use'));
            if (checked.status !== 'granted') return this.json(res, 200, await raise(checked, item));
            const stored = await vault.readSecret(item, 'session');
            if (!stored || !sessionState(parseSavedSession(stored), domains).usable)
              return this.json(res, 200, { status: 'expired', itemId: item.id, ...(fallback.length ? { fallback } : {}), next: `the saved session has expired: ${signInAgain}` });
            const opener = await this.taskPageOpener(callerTaskId, 'saved sessions');
            if ('error' in opener) return this.json(res, 400, { error: opener.error });
            // Open the page before a one-shot grant is spent on a restore that cannot run.
            const page = await opener.open(domains);
            try {
              const lease = await holds.acquireLease(store, organizationId, item, callerTaskId);
              if (!lease.granted) return busy(item, lease.heldBy);
              const decision = (await vault.access(caps, callerTaskId, item, 'use', { consume: true }));
              if (decision.status !== 'granted') {
                await holds.releaseLease(store, organizationId, item.id, callerTaskId);
                return this.json(res, 200, await raise(decision, item));
              }
              const saved = parseSavedSession((await vault.resolveField(item, 'session', { taskId: callerTaskId, principal, mode: 'use' })));
              const restored = await restoreSession(page.session, domains, saved);
              await holds.recordHold(store, organizationId, callerTaskId, item.id);
              return this.json(res, 200, { status: 'granted', itemId: item.id, ...restored, capturedAt: saved.capturedAt,
                ...(fallback.length ? { fallback } : {}),
                next: `the page reloaded with the saved session. If it is still signed out, ${signInAgain}` });
            } finally { await page.session.close(); }
          } catch (e) {
            return this.json(res, 400, { error: e instanceof Error ? e.message : String(e) });
          }
        }

        // ── agent-enrolled passkeys (§8) ──
        if (p.startsWith('/api/vault/passkey')) {
          // A passkey ceremony runs in the calling task's own browser (AU-12,
          // AU-14): its world's, relayed over a world terminal, or on this host
          // the one its agent launched. Found before a one-shot grant is spent.
          let passkeyPage: TaskPageOpener = async () => { throw new Error('no browser session'); };
          if (p === '/api/vault/passkey/enroll' || p === '/api/vault/passkey/login') {
            const opener = await this.taskPageOpener(callerTaskId, 'passkeys');
            if ('error' in opener) return this.json(res, 400, { error: opener.error });
            passkeyPage = opener.open;
          }
          const passkeyOwner = JSON.stringify([organizationId, principal, callerTaskId]);
          if (!this.passkeys) {
            const { PasskeyManager } = await import('../autonomy/passkey.js');
            this.passkeys = new PasskeyManager();
          }
          const b = method === 'POST' ? await this.body(req) : {};
          const item = b.itemId ? (await vault.get(String(b.itemId))) : b.domain ? (await vault.findByDomain(String(b.domain))).find((i) => i.type !== 'session') : undefined;
          try {
            if (p === '/api/vault/passkey/enroll' && method === 'POST') {
              const domains = Array.isArray(b.domains) ? b.domains.map(String) : b.domain ? [String(b.domain)] : undefined;
              const started = await this.passkeys.begin(passkeyPage, { expectDomains: domains, mode: 'enroll', owner: passkeyOwner });
              return this.json(res, 200, { ...started, next: 'trigger the site\'s "create a passkey" button in the browser, then POST /api/vault/passkey/save with this authenticatorId' });
            }
            if (p === '/api/vault/passkey/save' && method === 'POST') {
              const creds = await this.passkeys.harvest(String(b.authenticatorId ?? ''), passkeyOwner);
              if (!creds.length) return this.json(res, 400, { error: 'no passkey was created on the page — trigger the site\'s enroll button first' });
              const saved = (await vault.save({
                type: 'passkey',
                label: String(b.label ?? (item?.label ? `${item.label} (passkey)` : 'passkey')),
                domains: Array.isArray(b.domains) ? b.domains.map(String) : creds[0]!.rpId ? [creds[0]!.rpId] : undefined,
                username: b.username ? String(b.username) : undefined,
                secrets: { passkey: JSON.stringify(creds) },
                provenance: { source: callerTaskId ? `task:${callerTaskId}` : 'manual', taskId: callerTaskId },
              }));
              const { defaultConnectors } = await import('../autonomy/connectors.js');
              const writeBack = await defaultConnectors(store, vault, this.deps.broker, organizationId,
                {hostLocal:this.hostLocal,hosted:this.deps.hosted,githubApp:this.deps.githubApp}).writeBackCreated(saved.id);
              for (const result of writeBack) (await store.appendAudit({principalId:callerTaskId ? `task:${callerTaskId}` : principal,
                action:result.error ? 'vault.write_back.failed' : 'vault.write_back',detail:{itemId:saved.id,...result}}));
              return this.json(res, 200, { itemId: saved.id, label: saved.label, count: creds.length, ...(writeBack.length ? {writeBack} : {}) });
            }
            if (p === '/api/vault/passkey/login' && method === 'POST') {
              if (!item) return this.json(res, 200, { status: 'not_in_vault', reason: 'no passkey item — enroll one first' });
              const checked = (await vault.access(caps, callerTaskId, item, 'use'));
              if (checked.status !== 'granted') return this.json(res, 200, { ...checked, itemId: item.id });
              // Open the page before a one-shot grant is spent on a ceremony that cannot run.
              const domains = item.domains;
              if (!domains?.length) return this.json(res, 400, { error: 'this passkey item has no domains' });
              // A slot is held before the page opens or the grant is spent.
              const releaseSlot = this.passkeys.reserve(passkeyOwner);
              try {
                const page = await passkeyPage(domains);
                let handedOff = false;
                try {
                  const decision = (await vault.access(caps, callerTaskId, item, 'use', { consume: true }));
                  if (decision.status !== 'granted') return this.json(res, 200, { ...decision, itemId: item.id });
                  const creds = JSON.parse((await vault.resolveField(item, 'passkey', { taskId: callerTaskId, principal, mode: 'use' }))) as PasskeyCredential[];
                  const started = await this.passkeys.begin(async () => page, { expectDomains: domains, mode: 'login', credential: creds[0], owner: passkeyOwner, reserved: true,
                    onCredentials: async updated => {
                      await store.transaction(async () => {
                        // The sign counter only grows: rewrite it under the vault lock.
                        await store.lock(`vault:${organizationId}`);
                        const current = await vault.get(item.id);
                        if (!current || current.type !== 'passkey') return;
                        const secret = await vault.readSecret(current, 'passkey');
                        if (secret === undefined) return;
                        const saved = JSON.parse(secret) as PasskeyCredential[];
                        for (const credential of saved) {
                          const next = updated.find(c => c.credentialId === credential.credentialId && c.privateKey === credential.privateKey);
                          if (next && Number.isSafeInteger(next.signCount) && next.signCount! > (credential.signCount ?? 0))
                            credential.signCount = next.signCount;
                        }
                        await vault.save({ id: current.id, type: 'passkey', secrets: { passkey: JSON.stringify(saved) } });
                      });
                    } });
                  handedOff = true; // held now; closing it twice on a failed begin is harmless
                  return this.json(res, 200, { status: 'granted', ...started, next: 'trigger "sign in with a passkey" in the browser, then POST /api/vault/passkey/release with this authenticatorId' });
                } finally { if (!handedOff) await page.session.close(); }
              } finally { releaseSlot(); }
            }
            if (p === '/api/vault/passkey/release' && method === 'POST') {
              (await this.passkeys.release(String(b.authenticatorId ?? ''), passkeyOwner));
              return this.json(res, 200, { released: true });
            }
          } catch (e) {
            return this.json(res, 400, { error: e instanceof Error ? e.message : String(e) });
          }
        }
      }

      // ── generation on the credit (wiki features/generate) ──
      // Text, images, video and speech from OpenRouter's models, paid with
      // the organization's own OpenRouter key or, on tavya's, from its credit.
      if (p === '/api/generation-models' && method === 'GET') {
        const generation = await import('../agent/generation.js');
        const provider = url.searchParams.get('provider') ?? 'openrouter';
        if (provider === 'fal' || provider === 'unifically') {
          try { return this.json(res, 200, { provider, models: await generation.providerModels({ store, broker: this.deps.broker }, provider, url.searchParams.get('q') ?? undefined) }); }
          catch (error) { if (error instanceof generation.GenerationUnavailable) return this.json(res, 409, { error: error.message }); throw error; }
        }
        const kind = url.searchParams.get('kind') ?? '';
        if (!(generation.GENERATION_KINDS as readonly string[]).includes(kind))
          return this.json(res, 400, { error: `kind must be one of ${generation.GENERATION_KINDS.join(', ')}` });
        return this.json(res, 200, { kind, models: await generation.generationModels(kind as typeof generation.GENERATION_KINDS[number]) });
      }
      // A phrase of dictation → its words (src/agent/transcription.ts): the
      // audio is the body, read into memory, sent on and dropped; never stored.
      if (p === '/api/speech/transcriptions') {
        if (method !== 'POST') return this.json(res, 405, { error: 'POST the audio of one phrase (≤ 30 s) as the body, Content-Type audio/webm, audio/ogg or audio/wav' });
        const organizationId = requestedScope.organizationId ?? authRecord.organizationId;
        if (!organizationId) return this.json(res, 400, { error: 'organizationId is required: the organization whose credit pays' });
        const transcription = await import('../agent/transcription.js');
        const dictation = this.transcriptionAdmission ??= new transcription.TranscriptionAdmission();
        const speaker = actorPrincipal(callerIdentity.actor);
        if (!dictation.admit(speaker)) {
          res.setHeader('retry-after', String(dictation.retryAfter(speaker)));
          return this.json(res, 429, { error: 'Too much dictation at once' });
        }
        const { GenerationRequestError, GenerationUnavailable } = await import('../agent/generation.js');
        const { ComputeCreditExhausted } = await import('../world/managed-compute.js');
        let audio: Buffer;
        try { audio = await this.rawBody(req, transcription.TRANSCRIPTION_MAX_BYTES); }
        catch (error) {
          if (error instanceof AttachmentError) return this.json(res, 413, { error: `send at most ${transcription.TRANSCRIPTION_MAX_SECONDS} s of audio a request (a phrase at a time)` });
          throw error;
        }
        try {
          const result = await transcription.transcribe({ store, broker: this.deps.broker, configHomes: this.deps.configHomes }, organizationId,
            { audio, contentType: String(req.headers['content-type'] ?? ''), ...(url.searchParams.get('language') ? { language: url.searchParams.get('language')! } : {}) });
          return this.json(res, 200, { text: result.text, ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}),
            ...(result.seconds !== undefined ? { seconds: result.seconds } : {}) });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (error instanceof ComputeCreditExhausted) return this.json(res, 402, { error: message });
          if (error instanceof GenerationUnavailable) return this.json(res, 409, { error: message });
          if (error instanceof GenerationRequestError) return this.json(res, error.status, { error: message });
          throw error;
        }
      }
      const orgGeneration = p.match(/^\/api\/organizations\/([^/]+)\/generations(?:\/([^/]+)(\/content)?)?$/);
      if (orgGeneration) {
        const organizationId = decodeURIComponent(orgGeneration[1]!);
        const jobId = orgGeneration[2] ? decodeURIComponent(orgGeneration[2]) : undefined;
        const generation = await import('../agent/generation.js');
        const { ComputeCreditExhausted } = await import('../world/managed-compute.js');
        const deps = { store, broker: this.deps.broker, configHomes: this.deps.configHomes };
        const callerTaskId = authRecord.taskId && authRecord.taskId !== '*' ? authRecord.taskId : undefined;
        const callerTask = callerTaskId ? await store.getTask(callerTaskId) : undefined;
        const task = callerTask && (await store.getProject(callerTask.projectId))?.organizationId === organizationId
          ? { taskId: callerTask.id, projectId: callerTask.projectId } : undefined;
        try {
          if (!jobId && method === 'POST') {
            const result = await generation.generate(deps, organizationId, generation.parseGenerationRequest(await this.body(req)), task);
            return this.json(res, result.jobId ? 202 : 200, result);
          }
          if (jobId && !orgGeneration[3] && method === 'GET')
            return this.json(res, 200, await generation.generationJob(deps, organizationId, jobId, { content: url.searchParams.get('content') === '1' }));
          if (jobId && orgGeneration[3] && method === 'GET') {
            const index = Math.max(0, Math.floor(Number(url.searchParams.get('index') ?? 0)) || 0);
            const content = await generation.generationJobContent(deps, organizationId, jobId, index);
            res.writeHead(200, { 'content-type': content.headers.get('content-type') ?? 'video/mp4',
              ...(content.headers.get('content-length') ? { 'content-length': content.headers.get('content-length')! } : {}),
              'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' });
            const { Readable } = await import('node:stream');
            const { pipeline } = await import('node:stream/promises');
            await pipeline(Readable.fromWeb(content.body as import('node:stream/web').ReadableStream<Uint8Array>), res).catch(() => { if (!res.writableEnded) res.destroy(); });
            return;
          }
          return this.json(res, 405, { error: 'use POST /generations, GET /generations/:jobId or GET /generations/:jobId/content' });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (error instanceof ComputeCreditExhausted) return this.json(res, 402, { error: message });
          if (error instanceof generation.GenerationUnavailable) return this.json(res, 409, { error: message });
          if (error instanceof generation.GenerationRequestError) return this.json(res, error.status, { error: message });
          throw error;
        }
      }

      // ── agent mailbox (§8): ORGANIZATION-scoped — each org connects its own
      // email backend (like world providers / payment cards). The org in the
      // path is enforced by requestScope + the token check, so one tenant can
      // neither configure nor read another's mail. (The inbound webhook is a
      // separate unauthenticated shared-secret route before the session gate.)
      const orgMail = p.match(/^\/api\/organizations\/([^/]+)\/agent-mail(?:\/(providers|connect))?$/);
      if (orgMail) {
        const organizationId = orgMail[1]!;
        const sub = orgMail[2];
        const { AgentMail } = await import('../autonomy/agent-mail.js');
        if (!sub && method === 'DELETE') {
          const { deleteAgentMail } = await import('../autonomy/cleanup.js');
          await deleteAgentMail(store, this.deps.broker, organizationId);
          return this.json(res, 200, { disconnected: true });
        }
        if (!sub && method === 'GET') {
          const config = (await this.mailboxConfig(organizationId));
          const mail = new AgentMail(
            store,
            (await this.mailboxDomain(organizationId)),
            (await this.mailboxFixedLocal(organizationId)),
            config.agentmailAddress,
          );
          return this.json(res, 200, { organizationId, address: (await mail.address(organizationId)), configured: mail.configured(),
            provider: config.provider, domain: (await this.mailboxDomain(organizationId)),
            messages: (await mail.recent(organizationId, { since: url.searchParams.get('since') ? Number(url.searchParams.get('since')) : undefined, match: url.searchParams.get('match') ?? undefined, limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined })) });
        }
        if (sub === 'providers' && method === 'GET') {
          const { defaultMailboxRegistry } = await import('../autonomy/mailbox.js');
          const { ingestSecret, cloudflareWorkerScript } = await import('../autonomy/agent-mail.js');
          const config = (await this.mailboxConfig(organizationId));
          if (!(await this.authz.check(token, 'credential:write')).ok)
            return this.json(res, 200, { providers: defaultMailboxRegistry().list(config), active: config.provider });
          // The push webhook URL (secret included) + Cloudflare worker are still
          // returned for the operator who wants them; the UI hides them for now.
          const base = process.env.KARMAX_GATEWAY_URL || `http://${req.headers.host ?? '127.0.0.1'}`;
          const webhookUrl = `${base}/api/agent-mail/ingest?secret=${(await ingestSecret(this.deps.store, organizationId))}`;
          return this.json(res, 200, { providers: defaultMailboxRegistry().list(config), active: config.provider, webhookUrl, cloudflareWorker: cloudflareWorkerScript(webhookUrl) });
        }
        if (sub === 'connect' && method === 'POST') {
          const { defaultMailboxRegistry } = await import('../autonomy/mailbox.js');
          const b = await this.body(req);
          const provider = defaultMailboxRegistry().get(String(b.provider ?? ''));
          if (!provider) return this.json(res, 400, { error: `unknown mailbox provider "${b.provider}"` });
          const result = provider.connect({
            domain: b.domain ? String(b.domain) : undefined,
            apiKey: b.apiKey ? String(b.apiKey) : undefined,
            address: b.address ? String(b.address) : undefined,
            imapHost: b.imapHost ? String(b.imapHost) : undefined,
            imapPort: b.imapPort ? Number(b.imapPort) : undefined,
            imapUser: b.imapUser ? String(b.imapUser) : undefined,
            imapSecure: b.imapSecure === undefined ? undefined : b.imapSecure !== false,
          });
          if (result.status === 'connected' && result.config) {
            if (result.config.provider === 'agentmail') {
              const { verifyAgentMailInbox } = await import('../autonomy/mail-pull.js');
              try {
                await verifyAgentMailInbox(String(b.apiKey), result.config.agentmailAddress!);
                await new AgentMail(store, undefined, undefined, result.config.agentmailAddress).address(organizationId);
              } catch (error) {
                return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) });
              }
            }
            // The provider secret (AgentMail key / IMAP password) → the vault under
            // an org-scoped handle the poller resolves; never echoed or stored raw.
            const apiKeyHandle = this.mailboxSecretHandle(organizationId, String(b.provider));
            if (b.apiKey && this.deps.broker) (await this.deps.broker.registerHandle(apiKeyHandle, String(b.apiKey), organizationScope(organizationId)));
            // REPLACE (not merge) so switching providers can't leave a stale field.
            const config = { ...result.config, ...(b.apiKey ? { apiKeyHandle } : {}) };
            (await this.setMailboxConfig(organizationId, config));
            if (config.provider === 'agentmail') {
              (await new AgentMail(store, config.agentmailDomain, undefined, config.agentmailAddress).address(organizationId));
            }
          }
          return this.json(res, result.status === 'unavailable' ? 400 : 200, result);
        }
      }

      // ── outbound email (installation-wide) — the operator connects ONE sender
      // (settings:write) and every organization's user mail (confirmation, reset,
      // invites) flows through it. The secret lives in the vault, never echoed.
      if (p === '/api/email' && method === 'GET') {
        const { describeOutboundProviders } = await import('../autonomy/email.js');
        const config = (await this.outboundEmailConfig());
        return this.json(res, 200, {
          provider: config.provider, from: config.from,
          configured: (await this.deps.email?.configured()) ?? false,
          canManage: (await this.authz.check(token, 'settings:write')).ok,
          providers: describeOutboundProviders(config),
        });
      }
      if (p === '/api/email/connect' && method === 'POST') {
        const { connectOutboundEmail } = await import('../autonomy/email.js');
        const b = await this.body(req);
        const result = connectOutboundEmail({
          provider: b.provider ? String(b.provider) : undefined,
          from: b.from ? String(b.from) : undefined,
          host: b.host ? String(b.host) : undefined,
          port: b.port ? Number(b.port) : undefined,
          secure: b.secure === undefined ? undefined : b.secure !== false,
          user: b.user ? String(b.user) : undefined,
          secret: b.secret ? String(b.secret) : undefined,
        });
        if (result.status === 'connected' && result.config) {
          const handle = 'email:outbound:auth';
          if (b.secret && this.deps.broker) (await this.deps.broker.registerHandle(handle, String(b.secret), INSTALLATION_SCOPE));
          // REPLACE, not merge, so switching providers can't leave a stale field.
          (await this.setOutboundEmailConfig({ ...result.config, secretHandle: handle }));
        }
        return this.json(res, result.status === 'unavailable' ? 400 : 200, result);
      }
      if (p === '/api/email/test' && method === 'POST') {
        if (!this.deps.email || !(await this.deps.email.configured())) return this.json(res, 400, { error: 'connect an email provider first' });
        const b = await this.body(req);
        const to = String(b.to ?? session.email ?? '').trim();
        if (!to) return this.json(res, 400, { error: 'no recipient — pass { to } or sign in with an email' });
        try {
          await this.deps.email.send({ to, subject: `${(await this.siteName)} test email`,
            text: `This is a test email from ${(await this.siteName)}. Outbound email is working.` });
          return this.json(res, 200, { ok: true, to });
        } catch (e) { return this.json(res, 502, { error: e instanceof Error ? e.message : String(e) }); }
      }

      // cards (payment resources; SPEC §7.6) — organization-scoped so a tenant
      // never spends from another's card. A project card narrows within its org.
      if (p === '/api/cards' && method === 'GET') {
        const pid = url.searchParams.get('projectId') ?? undefined;
        const cardOrg = authRecord?.organizationId ?? requestedScope.organizationId;
        if (pid && cardOrg && (await store.getProject(pid))?.organizationId !== cardOrg)
          return this.json(res, 404, { error: 'project not found in this organization' });
        const { cardRemaining, cardOwnerView, BudgetService } = await import('../autonomy/payments.js');
        // A task's agent (`list_payments`): the cards its task reaches, people's
        // own included, in the order tavya picks them, each saying whose it is
        // (wiki features/personal-items § Cards). Anyone else: the organization's.
        const callerTask = authRecord?.taskId && authRecord.taskId !== '*' ? await store.getTask(authRecord.taskId) : undefined;
        const rails = this.deps.paymentRegistry ?? this.deps.payments;
        const listed = callerTask && rails
          ? (await new BudgetService(store, rails).describeCards({ projectId: callerTask.projectId, taskId: callerTask.id,
            organizationId: cardOrg, capabilities: authRecord!.caps, participant: authRecord!.participant }))
          : await __asyncCollections.map((await store.listCards(pid, cardOrg)), async (card) => ({ card, owner: await cardOwnerView(store, card) }));
        // `available` is not what is left on the card — on an issuing rail it is
        // the organization's whole balance. Report the ceiling and what has been
        // counted against it, so the surface cannot claim more than the cap.
        return this.json(res, 200, (await __asyncCollections.map(listed, async ({ card, owner }) => {
          const spent = (await store.cardPaymentSpent(card.id));
          // An unregistered rail (a card left behind by a provider this
          // deployment no longer loads) still has a cap worth reporting.
          let enforces = true;
          try { enforces = card.scope === 'user' || this.deps.paymentRegistry?.forCard(card).enforcesCardCap !== false; } catch {}
          // A person's card says only what a task may know of it.
          const { sharing, ...shown } = card as typeof card & { sharing?: unknown };
          return { ...(card.scope === 'user' ? shown : card), owner, spent, remaining: cardRemaining(card, spent, enforces) };
        })));
      }
      if (p === '/api/cards' && method === 'POST') {
        if (!this.deps.paymentRegistry && !this.deps.payments)
          return this.json(res, 400, { error: 'no payment provider configured' });
        const b = await this.body(req);
        // A non-project card belongs to the caller's own organization (the old
        // installation-wide "global" card is gone in the multi-tenant model).
        const cardOrg = authRecord?.organizationId ?? requestedScope.organizationId
          ?? (b.projectId ? (await store.getProject(String(b.projectId)))?.organizationId : undefined) ?? 'org_personal';
        if (b.scope === 'project' && (!b.projectId || (await store.getProject(String(b.projectId)))?.organizationId !== cardOrg))
          return this.json(res, 400, { error: 'project does not belong to this organization' });
        const provider = b.provider
          ? this.deps.paymentRegistry?.get(String(b.provider))
          : (await this.deps.paymentRegistry?.active(cardOrg)) ?? this.deps.payments;
        if (!provider) return this.json(res, 400, { error: 'payment provider not found' });
        try {
          const name = String(b.label ?? 'Card').trim();
          if (!name || (await store.listOrganizationCards(cardOrg)).some(c => c.label.trim().toLowerCase() === name.toLowerCase()))
            return this.json(res, 400, { error: 'Card name must be unique in the organization' });
          const card = await provider.provisionCard({
            scope: b.scope === 'project' ? 'project' : 'organization',
            scopeId: b.scope === 'project' ? b.projectId : cardOrg,
            label: b.label ?? 'Card',
            cap: Number(b.cap ?? 0),
            merchantLock: Array.isArray(b.merchantLock) ? b.merchantLock : undefined,
            organizationId: cardOrg,
            currency: b.currency ? String(b.currency) : 'usd',
            cardholderId: b.cardholderId ? String(b.cardholderId) : undefined,
            // Only the vault-card rail consumes these; the secret half goes
            // straight into the vault and is never echoed back in the response.
            details: b.details ? {
              number: String(b.details.number ?? ''),
              cvc: String(b.details.cvc ?? ''),
              expMonth: Number(b.details.expMonth),
              expYear: Number(b.details.expYear),
              billing: b.details.billing,
            } : undefined,
          });
          return this.json(res, 200, card);
        } catch (error) {
          return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      const fundMatch = p.match(/^\/api\/cards\/([^/]+)\/fund$/);
      if (fundMatch && method === 'POST') {
        if (!this.deps.paymentRegistry && !this.deps.payments)
          return this.json(res, 400, { error: 'no payment provider configured' });
        const cardOrg = authRecord?.organizationId ?? requestedScope.organizationId ?? 'org_personal';
        const card = (await store.getCard(fundMatch[1]!));
        const belongs = card?.scope === 'organization'
          ? card.scopeId === cardOrg
          : card?.scope === 'project'
            ? Boolean(card.scopeId && (await store.getProject(card.scopeId))?.organizationId === cardOrg)
            : card?.scope === 'global' && cardOrg === 'org_personal';
        if (!belongs)
          return this.json(res, 404, { error: 'card not found in this organization' });
        const provider = this.deps.paymentRegistry?.forCard(card) ?? this.deps.payments;
        if (!provider) return this.json(res, 400, { error: 'payment provider not found' });
        const b = await this.body(req);
        try {
          await provider.fund(fundMatch[1]!, Number(b.amount ?? 0));
          return this.json(res, 200, (await store.getCard(fundMatch[1]!)) ?? null);
        } catch (error) {
          return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      const cardMatch = p.match(/^\/api\/cards\/([^/]+)$/);
      if (cardMatch && method === 'DELETE') {
        const cardOrg = authRecord?.organizationId ?? requestedScope.organizationId ?? 'org_personal';
        const card = (await store.getCard(cardMatch[1]!)) as import('../autonomy/payments.js').Card | undefined;
        const belongs = card?.scope === 'organization'
          ? card.scopeId === cardOrg
          : card?.scope === 'project'
            ? Boolean(card.scopeId && (await store.getProject(card.scopeId))?.organizationId === cardOrg)
            : card?.scope === 'global' && cardOrg === 'org_personal';
        if (!card || !belongs) return this.json(res, 404, { error: 'card not found in this organization' });
        const provider = this.deps.paymentRegistry?.forCard(card) ?? this.deps.payments;
        if (!provider) return this.json(res, 400, { error: 'payment provider not found' });
        await provider.revoke(card.id);
        return this.json(res, 200, (await store.getCard(card.id)));
      }

      // accounts: API-key handles (broker; secrets write-only) + config-home
      // logins (SPEC §7.3 — switchable per-account subscriptions).
      if (resourcePath === '/api/accounts' && method === 'GET') {
        const { agentAccountHandles } = await import('../platform/credential-sources.js');
        return this.json(res, 200, {
          handles: agentAccountHandles(await this.deps.broker?.listHandles() ?? [], resourceOrganizationId),
          // never expose the home's absolute path to the browser
          logins: (this.deps.configHomes?.list(resourceOrganizationId) ?? []).map((a) => ({
            provider: a.provider,
            account: a.account,
            loggedIn: a.loggedIn,
            key: resourceOrganizationId === 'org_personal'
              ? `login:${a.provider}:${a.account}`
              : `login:${resourceOrganizationId}:${a.provider}:${a.account}`,
          })),
        });
      }
      if (resourcePath === '/api/accounts' && method === 'POST') {
        const b = await this.body(req);
        if (!this.deps.broker) return this.json(res, 400, { error: 'no credential broker configured' });
        if (!b.provider || !b.account || !b.apiKey) return this.json(res, 400, { error: 'provider, account, apiKey required' });
        const provider = String(b.provider);
        if (!/^[a-z0-9][a-z0-9._-]*$/i.test(provider)) {
          return this.json(res, 400, { error: 'model provider must be a simple id (letters, numbers, dot, underscore, hyphen)' });
        }
        const account = String(b.account);
        if (!/^[a-z0-9][a-z0-9._-]*$/i.test(account)) {
          return this.json(res, 400, { error: 'account must be a simple id (letters, numbers, dot, underscore, hyphen)' });
        }
        // A plan's key (Kimi Code, Alibaba's Coding Plan) only where its switch is on.
        const keyFlag = planFlag({ provider, kind: 'key' });
        if (keyFlag && !(await featureEnabled(this.deps.store, resourceOrganizationId, keyFlag)))
          return this.json(res, 400, { error: `${FEATURE_FLAGS[keyFlag]!.title} is switched off on this installation` });
        const handle = resourceOrganizationId === 'org_personal'
          ? `${provider}:${account}`
          : `${provider}:${resourceOrganizationId}:${account}`;
        (await this.deps.broker.registerHandle(handle, String(b.apiKey), organizationScope(resourceOrganizationId)));
        await this.refreshLoginPool();
        return this.json(res, 200, { handle }); // never echoes the secret
      }
      // Edit (rename and/or rotate) and delete a write-only API-key handle. The
      // provider stays in the URL because changing vendors is a new credential.
      const apiKeyMatch = resourcePath.match(/^\/api\/accounts\/keys\/([^/]+)\/([^/]+)$/);
      if (apiKeyMatch && (method === 'DELETE' || method === 'PATCH')) {
        if (!this.deps.broker) return this.json(res, 400, { error: 'no credential broker configured' });
        const provider = decodeURIComponent(apiKeyMatch[1]!);
        const account = decodeURIComponent(apiKeyMatch[2]!);
        const simpleId = /^[a-z0-9][a-z0-9._-]*$/i;
        if (!simpleId.test(provider) || !simpleId.test(account))
          return this.json(res, 400, { error: 'provider and account must be simple ids' });
        const handleFor = (name: string) => resourceOrganizationId === 'org_personal'
          ? `${provider}:${name}`
          : `${provider}:${resourceOrganizationId}:${name}`;
        const handle = handleFor(account);
        if (!await this.deps.broker.hasHandle(handle)) return this.json(res, 404, { error: 'API key not found' });
        const credentialKey = `key:handle:${handle}`;
        if (method === 'DELETE') {
          (await this.deps.broker.deleteHandle(handle));
          (await this.remapCredentialPolicies(resourceOrganizationId, credentialKey));
          await this.refreshLoginPool();
          return this.json(res, 200, { ok: true });
        }
        const b = await this.body(req);
        const nextAccount = b.account === undefined ? account : String(b.account);
        if (!simpleId.test(nextAccount)) return this.json(res, 400, { error: 'account must be a simple id' });
        const nextHandle = handleFor(nextAccount);
        if (nextHandle !== handle && await this.deps.broker.hasHandle(nextHandle))
          return this.json(res, 409, { error: `API key ${provider}:${nextAccount} already exists` });
        const replacement = b.apiKey === undefined || b.apiKey === '' ? undefined : String(b.apiKey);
        (await this.deps.broker.updateHandle(handle, nextHandle, organizationScope(resourceOrganizationId), replacement));
        if (nextHandle !== handle)
          (await this.remapCredentialPolicies(resourceOrganizationId, credentialKey, `key:handle:${nextHandle}`));
        await this.refreshLoginPool();
        return this.json(res, 200, { ok: true, handle: nextHandle });
      }
      // connect an account login: mint a config home + launch the provider's own
      // OAuth, return the device URL for the user to complete (we never type creds).
      if (resourcePath === '/api/accounts/connect/code' && method === 'POST') {
        if (!this.deps.login) return this.json(res, 400, { error: 'no login manager configured' });
        const b = await this.body(req);
        if (!isLoginProvider(b.provider)) return this.json(res, 400, { error: `unsupported login provider: ${String(b.provider ?? '')}` });
        if (!b.account || !b.code) return this.json(res, 400, { error: 'provider, account, and code required' });
        const result = await this.deps.login.submitAuthorizationCode(
          b.provider,
          String(b.account),
          String(b.code),
          resourceOrganizationId,
        );
        await this.refreshLoginPool();
        const { configHome, ...safe } = result;
        return this.json(res, 200, safe);
      }
      if (resourcePath === '/api/accounts/connect' && method === 'POST') {
        if (!this.deps.login) return this.json(res, 400, { error: 'no login manager configured' });
        const b = await this.body(req);
        if (!isLoginProvider(b.provider)) return this.json(res, 400, { error: `unsupported login provider: ${String(b.provider ?? '')}` });
        const provider = b.provider;
        if (!b.account) return this.json(res, 400, { error: 'account required' });
        const modelProvider = b.modelProvider === undefined ? undefined : String(b.modelProvider);
        const authMethod = b.authMethod === undefined ? undefined : String(b.authMethod);
        // A plan's sign-in only where its switch is on (feature-flags.ts).
        const features = await enabledFeatures(this.deps.store, resourceOrganizationId);
        if (provider === 'opencode') {
          // Only the subscriptions tavya offers, each by its own sign-in method.
          const subscription = openCodeSubscription(modelProvider);
          if (!subscription || (authMethod !== undefined && authMethod !== subscription.method)
            || (subscription.flag && !features.includes(subscription.flag))) {
            const offered = Object.values(OPENCODE_SUBSCRIPTIONS).filter((entry) => !entry.flag || features.includes(entry.flag))
              .map((entry) => entry.label);
            return this.json(res, 400, { error: `Sign-in through OpenCode is offered for ${offered.length > 1 ? `${offered.slice(0, -1).join(', ')} and ${offered.at(-1)}` : offered[0]}; `
              + 'add other model vendors as an API key in Settings → Agents' });
          }
        }
        const harnessFlag = HARNESS_FLAGS[provider as Provider];
        if (harnessFlag && !features.includes(harnessFlag))
          return this.json(res, 400, { error: `${FEATURE_FLAGS[harnessFlag]!.title} is switched off on this installation` });
        const result = await this.deps.login.connect(provider, String(b.account), {
          modelProvider,
          authMethod: provider === 'opencode' ? openCodeSubscription(modelProvider)!.method : authMethod,
          force: b.force === true,
        }, resourceOrganizationId);
        // Seed the config home's MCP baseline (SPEC §7.5/§3.4): the karmax platform
        // MCP (always) + an optional browser MCP. The scoped token is injected at
        // spawn; here we bake in the gateway URL only.
        if (this.deps.configHomes) {
          const { platformMcpSpec } = await import('../autonomy/config-homes.js');
          const gatewayUrl = process.env.KARMAX_GATEWAY_URL || `http://${req.headers.host ?? '127.0.0.1'}`;
          this.deps.configHomes.writeMcpConfig(result.configHome, provider, {
            browser: b.browserMcp === 'chrome-devtools' || b.browserMcp === 'playwright' ? b.browserMcp : 'none',
            platform: platformMcpSpec(gatewayUrl),
          });
        }
        await this.refreshLoginPool();
        if (result.status === 'logged_in') {
          const credential = enumerateCredentials(await gatherCredentialSources({
            configHomes: this.deps.configHomes,
            broker: this.deps.broker,
            organizationId: resourceOrganizationId,
          })).find((candidate) => candidate.provider === provider && candidate.account === String(b.account));
          if (credential) await this.refreshUsage(credential.key, resourceOrganizationId).catch(() => undefined);
        }
        // strip the absolute configHome path from the response
        const { configHome, ...safe } = result;
        return this.json(res, 200, safe);
      }
      // edit (rename) / delete a connected login
      const loginMatch = resourcePath.match(/^\/api\/accounts\/logins\/([^/]+)\/(.+)$/);
      if (loginMatch && (method === 'DELETE' || method === 'PATCH')) {
        if (!this.deps.configHomes) return this.json(res, 400, { error: 'no config homes configured' });
        const rawProvider = loginMatch[1];
        if (!isLoginProvider(rawProvider)) return this.json(res, 400, { error: `unsupported login provider: ${rawProvider}` });
        const provider = rawProvider;
        const account = decodeURIComponent(loginMatch[2]!);
        if (method === 'DELETE') {
          await this.deps.configHomes.remove(provider, account, resourceOrganizationId);
        } else {
          const b = await this.body(req);
          if (!b.account) return this.json(res, 400, { error: 'new account name required' });
          await this.deps.configHomes.rename(provider, account, String(b.account), resourceOrganizationId);
        }
        await this.refreshLoginPool();
        return this.json(res, 200, { ok: true });
      }

      const githubAccountsResource = p.match(/^\/api\/user\/github-accounts(?:\/([^/]+)(?:\/(active|identity|token))?)?$/);
      if (githubAccountsResource) {
        const subject = requireHumanSubject(callerIdentity);
        if (!this.deps.githubApp || !this.deps.broker)
          return this.json(res, 503, { error: 'GitHub integration is unavailable' });
        const { GitProfiles, userGitScope } = await import('../autonomy/git-profiles.js');
        const gp = new GitProfiles(store, this.deps.broker, undefined, userGitScope(subject.userId));
        const accountId = githubAccountsResource[1] ? decodeURIComponent(githubAccountsResource[1]) : undefined;
        const action = githubAccountsResource[2];
        try {
          if (method === 'GET' && !accountId) {
            const accounts = await this.deps.githubApp.listUserAccounts(subject.userId);
            for (const account of accounts) (await gp.saveGithubIdentity(account));
            const active = accounts.find((account) => account.active);
            if (active) (await gp.setActiveGithub(active.id));
            (await inheritPersonalGithubProfile(store, this.deps.broker, subject.userId));
            return this.json(res, 200, {
              accounts: (await __asyncCollections.map(accounts, async (account) => ({ ...account, profile: (await gp.githubProfile(account.id)) ?? null }))),
              githubApp: (await this.deps.githubApp.status(subject.userId)),
            });
          }
          if (method === 'POST' && accountId && action === 'active') {
            await this.deps.githubApp.setActiveUserAccount(subject.userId, accountId);
            return this.json(res, 200, { profile: (await gp.setActiveGithub(accountId)) });
          }
          if (method === 'PUT' && accountId && action === 'identity') {
            const b = await this.body(req);
            return this.json(res, 200, { profile: (await gp.saveGithubCustomIdentity(accountId, {
              userName: b.userName ? String(b.userName) : undefined,
              userEmail: b.userEmail ? String(b.userEmail) : undefined,
              signingKey: b.signingKey ? String(b.signingKey) : undefined,
              removeSigningKey: b.removeSigningKey === true,
            })) });
          }
          if (method === 'PUT' && accountId && action === 'token') {
            const b = await this.body(req);
            const personal = String(b.token ?? '').trim();
            if (!personal) return this.json(res, 400, { error: 'token required' });
            await this.deps.githubApp.assertUserAccount(subject.userId, accountId);
            await this.deps.githubApp.verifyPersonalToken(accountId, personal);
            return this.json(res, 200, { profile: (await gp.saveGithubToken(accountId, personal)) });
          }
          if (method === 'DELETE' && accountId && action === 'token') {
            await this.deps.githubApp.assertUserAccount(subject.userId, accountId);
            return this.json(res, 200, { profile: (await gp.saveGithubToken(accountId, undefined)) });
          }
          if (method === 'DELETE' && accountId && !action) {
            const active = await this.deps.githubApp.removeUserAccount(subject.userId, accountId);
            (await gp.deleteGithubIdentity(accountId));
            (await gp.setActiveGithub(active));
            return this.json(res, 200, { ok: true, activeAccountId: active });
          }
        } catch (error) {
          return this.json(res, error instanceof Error && error.message === 'Connect a new GitHub account first' ? 409 : 400,
            { error: error instanceof Error ? error.message : String(error) });
        }
      }

      // ── a person's own vault items and the Avatār deciding for them (wiki features/personal-items) ──
      const userVault = p.match(/^\/api\/user\/vault\/items(?:\/([^/]+)(\/reveal)?)?$/);
      if (userVault || p === '/api/user/personal-avatars') return this.personalVaultRoute(req, res, method, url, callerIdentity, userVault);
      const userConnection = p.match(/^\/api\/user\/connections(?:\/([^/]+))?$/);
      if (userConnection) return this.personalConnectionsRoute(req, res, method, callerIdentity, userConnection[1]);
      const userManager = p.match(/^\/api\/user\/password-managers(?:\/([^/]+)(\/items)?)?$/);
      if (userManager) return this.personalManagersRoute(req, res, method, url, callerIdentity, userManager);
      const userCards = p.match(/^\/api\/user\/cards(?:\/([^/]+))?$/);
      if (userCards) return this.personalCardsRoute(req, res, method, callerIdentity, userCards[1]);

      // Git profiles: a person's development identity lives at /api/user/…;
      // organization profiles remain a distinct service/automation credential.
      // the repos karmax works on. The registry is public; secrets are write-only
      // into the vault (never echoed) and resolved JIT by the broker at use time.
      const userGitResource = p.match(/^\/api\/user\/git-profiles(\/.*)?$/);
      if (userGitResource || resourcePath.startsWith('/api/git-profiles')) {
      const gitResourcePath = userGitResource ? `/api/git-profiles${userGitResource[1] ?? ''}` : resourcePath;
      const { GitProfiles, userGitScope } = await import('../autonomy/git-profiles.js');
      const userGitSubject = userGitResource ? requireHumanSubject(callerIdentity) : undefined;
      const gitScope = userGitResource
        ? userGitScope(userGitSubject!.userId)
        : resourceOrganizationId;
      if (gitResourcePath === '/api/git-profiles' && method === 'GET') {
        const gp = new GitProfiles(store, this.deps.broker, undefined, gitScope!);
        const canManage = userGitResource ? true
          : (await this.authz.check(token, 'credential:write', { organizationId: resourceOrganizationId })).ok;
        return this.json(res, 200, {
          profiles: (await gp.list()), defaultProfile: (await gp.defaultProfile()) ?? null, canManage,
          ...(userGitResource && userGitSubject && this.deps.githubApp
            ? { githubApp: (await this.deps.githubApp.status(userGitSubject.userId)) }
            : {}),
        });
      }
      if (gitResourcePath === '/api/git-profiles' && method === 'POST') {
        const b = await this.body(req);
        if (!this.deps.broker) return this.json(res, 400, { error: 'no credential broker configured' });
        if (!b.name || !b.userName || !b.userEmail) return this.json(res, 400, { error: 'name, userName, userEmail required' });
        const gp = new GitProfiles(store, this.deps.broker, undefined, gitScope!);
        try {
          const rec = (await gp.save({
            name: String(b.name),
            userName: String(b.userName),
            userEmail: String(b.userEmail),
            sshKey: b.sshKey ? String(b.sshKey) : undefined,
            signingKey: b.signingKey ? String(b.signingKey) : undefined,
            githubToken: b.githubToken ? String(b.githubToken) : undefined,
          }));
          if (b.default || (userGitResource && !(await gp.defaultProfile()))) (await gp.setDefault(rec.name));
          return this.json(res, 200, { profile: rec }); // never echoes the secrets
        } catch (e) {
          return this.json(res, 400, { error: e instanceof Error ? e.message : String(e) });
        }
      }
      if (userGitResource && gitResourcePath === '/api/git-profiles/signing-key' && method === 'POST') {
        const b = await this.body(req);
        if (!this.deps.broker) return this.json(res, 400, { error: 'no credential broker configured' });
        if (!String(b.signingKey ?? '').trim()) return this.json(res, 400, { error: 'signing key required' });
        try {
          const gp = new GitProfiles(store, this.deps.broker, undefined, gitScope!);
          const profile = (await gp.resolve(undefined))?.github
            ? (await gp.saveGithubCustomIdentity((await gp.resolve(undefined))!.github!.id, { signingKey: String(b.signingKey) }))
            : (() => { throw new Error('Connect GitHub before adding a signing key'); })();
          return this.json(res, 200, { profile });
        } catch (error) {
          return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      const gitProfileMatch = gitResourcePath.match(/^\/api\/git-profiles\/([^/]+)$/);
      if (gitProfileMatch && method === 'DELETE') {
        (await new GitProfiles(store, this.deps.broker, undefined, gitScope!)
          .delete(decodeURIComponent(gitProfileMatch[1]!)));
        return this.json(res, 200, { ok: true });
      }
      // The doctor check (wiki plans/PLAN-git-config §7): which tier a project's remote
      // ops resolve to (profile / host fallback) and whether it can reach the
      // repos' remotes non-interactively. Read-only.
      if (!userGitResource && gitResourcePath === '/api/git-profiles/preflight' && method === 'GET') {
        const projectId = url.searchParams.get('projectId') ?? undefined;
        const project = projectId ? (await store.getProject(projectId)) : undefined;
        const organizationId = project?.organizationId ?? resourceOrganizationId;
        if (project && organizationId !== resourceOrganizationId)
          return this.json(res, 400, { error: 'project does not belong to this organization' });
        return this.json(res, 200, await new GitProfiles(store, this.deps.broker, undefined, organizationId).preflight(project?.config));
      }
      if (gitResourcePath === '/api/git-profiles/default' && method === 'POST') {
        const b = await this.body(req);
        (await new GitProfiles(store, this.deps.broker, undefined, gitScope!)
          .setDefault(b.name ? String(b.name) : undefined));
        return this.json(res, 200, { ok: true });
      }
      if (!userGitResource && gitResourcePath === '/api/git-profiles/reuse-user' && method === 'POST') {
        const subject = requireHumanSubject(callerIdentity);
        const organizationProfiles = new GitProfiles(store, this.deps.broker, undefined, resourceOrganizationId);
        try {
          const profile = (await organizationProfiles.reuseUserProfile(
            new GitProfiles(store, this.deps.broker, undefined, userGitScope(subject.userId))));
          return this.json(res, 200, { profile, defaultProfile: profile.name });
        } catch (error) {
          return this.json(res, 409, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      }

      // Manual availability override for an agent login (SPEC §6.2): force a login
      // on/off or edit its reset time (e.g. after upgrading a plan) without waiting
      // for the old refresh. Signals the account coordinator directly.
      if (resourcePath === '/api/accounts/availability' && method === 'POST') {
        if (!this.deps.client) return this.json(res, 400, { error: 'no temporal client' });
        const b = await this.body(req);
        if (!b.accountId || !b.status) return this.json(res, 400, { error: 'accountId and status required' });
        if (!(await this.organizationCredentialKeys(resourceOrganizationId)).includes(String(b.accountId)))
          return this.json(res, 404, { error: 'credential not found in this organization' });
        const status = ['available', 'manual-off', 'needs-attention', 'exhausted'].includes(b.status) ? b.status : 'exhausted';
        const { makeCoordinatorActivities } = await import('../activities/coordinator.js');
        await makeCoordinatorActivities({ client: this.deps.client, taskQueue: this.deps.taskQueue }).setAccountAvailability({
          accountId: String(b.accountId),
          status,
          ...(b.resetAt != null ? { resetAt: Number(b.resetAt) } : {}),
        });
        return this.json(res, 200, { ok: true });
      }

      // Per-login concurrency cap — how many agent turns may run on this login at once.
      // `max` = a positive integer, or null/empty for unlimited. Persisted + re-applied
      // to the coordinator immediately (concurrency doesn't cost extra quota).
      if (resourcePath === '/api/accounts/concurrency' && method === 'POST') {
        const b = await this.body(req);
        if (!b.accountId) return this.json(res, 400, { error: 'accountId required' });
        if (!(await this.organizationCredentialKeys(resourceOrganizationId)).includes(String(b.accountId)))
          return this.json(res, 404, { error: 'credential not found in this organization' });
        const { concurrencyKey } = await import('../platform/credential-sources.js');
        const { UNLIMITED_CONCURRENCY } = await import('../coordinators/names.js');
        const n = b.max == null || b.max === '' ? UNLIMITED_CONCURRENCY : Math.floor(Number(b.max));
        if (!Number.isFinite(n) || n < 1) return this.json(res, 400, { error: 'max must be a positive integer, or empty for unlimited' });
        (await store.kvSet(concurrencyKey(String(b.accountId)), String(n)));
        await this.refreshLoginPool();
        return this.json(res, 200, { ok: true, maxConcurrent: n });
      }

      // Proactive quota (#6): real usage % + reset for each pollable subscription.
      // GET returns the cached snapshots; recheck re-probes on demand (the button).
      // API-key/setup-token creds aren't pollable → they show reactive status.
      if (resourcePath === '/api/accounts/usage' && method === 'GET') {
        const { enumerateCredentials } = await import('../platform/credentials.js');
        const { gatherCredentialSources } = await import('../platform/credential-sources.js');
        const { isUsagePollable, isUsageStale, withStreamReadings } = await import('../agent/usage.js');
        const { kvJson, observedKey } = await import('../scheduling/state.js');
        const creds = enumerateCredentials(await gatherCredentialSources({
          configHomes: this.deps.configHomes,
          broker: this.deps.broker,
          organizationId: resourceOrganizationId,
        }));
        const usage: Record<string, unknown> = {};
        const pollable: string[] = [];
        for (const c of creds) {
          const canPoll = isUsagePollable(c);
          if (canPoll) pollable.push(c.key);
          const cached = (await store.kvGet(`usage:${c.key}`));
          // `stale` = a window already reset or the probe outlived its TTL; the
          // dashboard auto-rechecks stale snapshots instead of presenting them as
          // current (a week-old 15% once masqueraded as live while the login was
          // actually exhausted).
          if (cached) {
            const snap = withStreamReadings(JSON.parse(cached), await kvJson(store, observedKey(c.key)));
            usage[c.key] = canPoll ? { ...snap, stale: isUsageStale(snap, Date.now()) } : snap;
          }
          // Explain absence on a login that CAN'T be polled (setup-token, no full
          // native credential) so the dashboard shows a reason, not a blank.
          else if (!canPoll && c.kind !== 'key') usage[c.key] = { ok: false, reason: 'setup-token' };
        }
        return this.json(res, 200, { usage, pollable });
      }
      // Live leasing state of THIS organization's agent accounts — availability,
      // in-use/concurrency, quota resets and the last credential incident — the
      // account coordinator's view filtered to the organization's own credentials.
      // Any member who may read credentials may see it; this used to ride on the
      // operator-only dashboard payload, which org-scoped browser sessions never got.
      if (resourcePath === '/api/accounts/status' && method === 'GET') {
        return this.json(res, 200, { accounts: await this.organizationAccountStatus(resourceOrganizationId) });
      }
      if (resourcePath === '/api/accounts/usage/recheck' && method === 'POST') {
        const b = await this.body(req);
        const only = b.accountId ? String(b.accountId) : undefined;
        const usage = await this.refreshUsage(only, resourceOrganizationId);
        return this.json(res, 200, { usage });
      }

      // Credential policy (SPEC §7/§9): list every credential + its effective
      // enablement per scope (global→project→task), and set a scope's ordering /
      // enable-disable overrides.
      if (resourcePath === '/api/credentials' && method === 'GET') {
        const projectId = url.searchParams.get('projectId') ?? undefined;
        const taskId = url.searchParams.get('taskId') ?? undefined;
        const scopedProjectId = projectId ?? (taskId ? (await store.getTask(taskId))?.projectId : undefined);
        const scopedOrganizationId = scopedProjectId
          ? (await store.getProject(scopedProjectId))?.organizationId ?? resourceOrganizationId
          : resourceOrganizationId;
        if (scopedOrganizationId !== resourceOrganizationId)
          return this.json(res, 400, { error: 'credential scope does not belong to this organization' });
        const creds = enumerateCredentials(await gatherCredentialSources({
          configHomes: this.deps.configHomes,
          broker: this.deps.broker,
          organizationId: scopedOrganizationId,
        }));
        const g = parsePolicy((await store.kvGet(credPolicyKey.organization(scopedOrganizationId))))
          ?? (scopedOrganizationId === 'org_personal' ? parsePolicy((await store.kvGet(credPolicyKey.global()))) : undefined);
        const pr = projectId ? parsePolicy((await store.kvGet(credPolicyKey.project(projectId)))) : undefined;
        const tk = taskId ? parsePolicy((await store.kvGet(credPolicyKey.task(taskId)))) : undefined;
        const resolved = (layers: Parameters<typeof resolveCredentials>[1]) => ({
          enabled: resolveCredentials(creds, layers).map((c) => c.key),
        });
        const global = resolved({ global: g });
        const project = projectId ? resolved({ global: g, project: pr }) : undefined;
        const task = taskId ? resolved({ global: g, project: pr, task: tk }) : undefined;
        const { claudeSignInExpiresAt } = await import('../autonomy/config-homes.js');
        // Logins the provider signed out cannot run, but must stay visible so a
        // person can sign in again; hiding them made a login silently vanish.
        const loginKey = (provider: string, account: string) => scopedOrganizationId === 'org_personal'
          ? `login:${provider}:${account}` : `login:${scopedOrganizationId}:${provider}:${account}`;
        const signedOut = (this.deps.configHomes?.list(scopedOrganizationId) ?? [])
          .filter((login) => !login.loggedIn && isLoginProvider(login.provider) && login.account)
          .map((login) => ({ key: loginKey(login.provider, login.account), label: `${login.provider}:${login.account}`,
            provider: login.provider, kind: 'login' as const, account: login.account, signedOut: true }));
        return this.json(res, 200, {
          credentials: [
            ...creds.map((c) => {
              const signInExpiresAt = c.kind === 'login' && c.provider === 'claude' && c.configHome
                ? claudeSignInExpiresAt(c.configHome) : undefined;
              return { key: c.key, label: c.label, provider: c.provider, kind: c.kind, account: c.account,
                ...(signInExpiresAt ? { signInExpiresAt } : {}) };
            }),
            ...signedOut,
          ],
          global: { own: g ?? {}, ...global },
          ...(projectId && project ? { project: { own: pr ?? {}, ...project } } : {}),
          ...(taskId && task ? { task: { own: tk ?? {}, ...task } } : {}),
        });
      }
      if (resourcePath === '/api/credentials/policy' && method === 'POST') {
        const b = await this.body(req);
        const { credPolicyKey } = await import('../platform/credential-sources.js');
        let key: string;
        if (b.scope === 'task') {
          const task = b.taskId ? (await store.getTask(String(b.taskId))) : undefined;
          const project = task ? (await store.getProject(task.projectId)) : undefined;
          if (!task || project?.organizationId !== resourceOrganizationId)
            return this.json(res, 400, { error: 'credential scope does not belong to this organization' });
          key = credPolicyKey.task(task.id);
        } else if (b.scope === 'project') {
          const project = b.projectId ? (await store.getProject(String(b.projectId))) : undefined;
          if (!project || project.organizationId !== resourceOrganizationId)
            return this.json(res, 400, { error: 'credential scope does not belong to this organization' });
          key = credPolicyKey.project(project.id);
        } else if (b.scope === 'global' || b.scope === 'organization') {
          key = credPolicyKey.organization(resourceOrganizationId);
        } else {
          return this.json(res, 400, { error: 'scope must be organization, global, project, or task' });
        }
        (await store.kvSet(key, JSON.stringify(normalizePolicy(b.policy))));
        // Parked turns resolved their allow-lists under the old policy.
        if (this.deps.client) {
          const { makeCoordinatorActivities } = await import('../activities/coordinator.js');
          await makeCoordinatorActivities({ client: this.deps.client, taskQueue: this.deps.taskQueue }).relistAccountLeases();
        }
        return this.json(res, 200, { ok: true });
      }

      // workflow parameter schemas (SPEC §10.4) — drives task forms + settings forms
      if (p === '/api/schema' && method === 'GET') {
        // Built-in + installed workflows, so the New Task form offers both (§21d).
        return this.json(res, 200, api.workflowSchemas(requestedScope.organizationId ?? 'org_personal'));
      }
      if (p === '/api/events/catalog' && method === 'GET') {
        // Workflow + platform events for the event-trigger picker (SPEC §5).
        return this.json(res, 200, api.eventCatalog());
      }

      // A small model call outside task workflows: explanations are presentation
      // annotations, so their defaults inherit organization → project without
      // becoming workflow params or agent-session input.
      const organizationExplanation = p.match(/^\/api\/organizations\/([^/]+)\/explanation-settings$/);
      const projectExplanation = p.match(/^\/api\/projects\/([^/]+)\/explanation-settings$/);
      if (!EXPLANATIONS_ENABLED && (organizationExplanation || projectExplanation))
        return this.json(res, 404, { error: EXPLANATIONS_OFF });
      if (organizationExplanation) {
        const organizationId = organizationExplanation[1]!;
        const settings = (await this.explanationSettings(undefined, organizationId));
        if (method === 'GET') return this.json(res, 200, {
          own: settings.organizationOwn,
          inherited: DEFAULT_EXPLANATION_SETTINGS,
          effective: settings.inherited,
        });
        if (method === 'PUT') {
          const body = await this.body(req);
          const own = this.explanationSettingsOwn(body.values, DEFAULT_EXPLANATION_SETTINGS);
          (await store.setSettings(`organization:${organizationId}`, 'explanation', own));
          return this.json(res, 200, { own, effective: normalizeExplanationSettings(own) });
        }
      }
      if (projectExplanation) {
        const projectId = projectExplanation[1]!;
        const project = (await store.getProject(projectId));
        if (!project) return this.json(res, 404, { error: 'no project' });
        const settings = (await this.explanationSettings(projectId));
        if (method === 'GET') return this.json(res, 200, {
          own: settings.projectOwn,
          inherited: settings.inherited,
          effective: settings.effective,
        });
        if (method === 'PUT') {
          const body = await this.body(req);
          const own = this.explanationSettingsOwn(body.values, settings.inherited);
          (await store.setSettings(projectId, 'explanation', own));
          return this.json(res, 200, { own, effective: normalizeExplanationSettings(own, settings.inherited) });
        }
      }

      // resolved/inherited defaults per scope — drives form placeholders (SPEC §10.4)
      const defs = p.match(/^\/api\/defaults\/([^/]+)\/([^/]+)$/);
      if (defs && method === 'GET') {
        const projectId = defs[1]!;
        const wf = defs[2]!;
        const m = manifest(wf);
        if (!m) return this.json(res, 404, { error: 'no workflow' });
        const gs = async (s: string, w: string) => (await store.getSettings(s, w));
        const project = (await store.getProject(projectId));
        const organizationId = url.searchParams.get('organizationId') ?? project?.organizationId;
        let globalVals = { ...(await globalSettingsFor(gs, wf, organizationId ?? undefined)) };
        let projectVals = project ? { ...(await projectSettingsFor(gs, project, wf)) } : {};
        if (this.deps.hosted) {
          // Old hosted rows may have inherited or explicitly stored the former
          // local-only default. Show the effective hosted contract in every
          // settings form; newly started tasks are independently normalized in
          // KarmaxApi so an old client cannot bypass this presentation layer.
          if (globalVals.remote === undefined || globalVals.remote === 'none')
            globalVals = { ...globalVals, remote: 'pr' };
          if (projectVals.remote === 'none') projectVals = { ...projectVals, remote: 'pr' };
        }
        // Repositories tavya hosts land by push, whatever a row says (KarmaxApi
        // decides it the same way): what is inherited shows what tasks will do.
        // Never as a saved value, which would outlive a move to GitHub.
        const landsByPush = this.deps.hosted && !!project
          && landsByPushOnTavya(effectiveRepos(resolveParams(m, { project: projectVals, global: globalVals }), project.config));
        const pushed = (vals: Record<string, unknown>) => landsByPush ? { ...vals, remote: 'push' } : vals;
        // The Computer is the execution policy, not a settings row: project the
        // organization policy and the project override into each layer (§11).
        const computer = (await computerDefaults(store, organizationId ?? undefined, project));
        // Detect the effective repository policy so placeholders agree with the
        // branch provisioning and pull requests will actually use.
        const repo0 = project
          ? effectiveRepos(resolveParams(m, { project: projectVals, global: globalVals }), project.config)[0]
          : undefined;
        const branches = project ? await repositoryBranchDefaults(store, project, repo0) : undefined;
        // Each repository's own branches, for the per-repository list to start
        // from: what the common pair would mean in it (its real default branch,
        // unless a default names one explicitly).
        const repos = project && m.params.some((field) => field.type === 'repoBranches')
          ? effectiveRepos(resolveParams(m, { project: projectVals, global: globalVals }), project.config) : [];
        const repoDefaults = repos.length > 1
          ? await Promise.all(repos.map((source) => repositoryBranchDefaults(store, project!, source).catch(() => undefined)))
          : [];
        // A scope inherits from the layers below it only — never from its own
        // value, or a saved branch would match what it "inherits" and the next
        // save would drop it. Unset below, a task uses the repository's branch;
        // with no repository to name (organization settings), say nothing.
        const unset = (value: unknown) => value === undefined || value === null || value === '';
        const enrich = async (vals: Record<string, unknown>, below: Record<string, unknown>) => {
          const out = (await this.enrichAgentDefaults(m, vals, projectId, organizationId ?? undefined));
          const detectBase = unset(below.base);
          const detectTarget = unset(below.target);
          if (branches) {
            if (detectBase) out.base = branches.base;
            if (detectTarget) out.target = branches.target;
          } else if (!project) {
            if (detectBase) delete out.base;
            if (detectTarget) delete out.target;
          }
          if (repos.length > 1) out._repositoryBranches = repos.map((source, index) => ({ source,
            base: (detectBase && repoDefaults[index]?.base) || out.base,
            target: (detectTarget && repoDefaults[index]?.target) || out.target }));
          return out;
        };
        const hasComputer = m.params.some((field) => field.type === 'computer');
        const withComputer = (values: Record<string, unknown>, value: unknown) => {
          const { worldProvider: _legacy, computer: _stale, ...rest } = values;
          return hasComputer ? { ...rest, computer: value } : rest;
        };
        return this.json(res, 200, {
          task: { own: {}, inherited: pushed(withComputer((await enrich(resolveParams(m, { project: projectVals, global: globalVals }), { ...globalVals, ...projectVals })), computer.task.inherited)) },
          project: { own: withComputer(projectVals, computer.project.own), inherited: pushed(withComputer((await enrich(resolveParams(m, { global: globalVals }), globalVals)), computer.project.inherited)) },
          global: { own: withComputer(globalVals, computer.global.own), inherited: withComputer((await enrich(resolveParams(m, {}), {})), computer.global.inherited) },
        });
      }

      // settings (global + per-project, per workflow)
      const organizationSettings = p.match(/^\/api\/organizations\/([^/]+)\/settings\/([^/]+)$/);
      if (organizationSettings) {
        const [_, organizationId, wf] = organizationSettings;
        if (method === 'GET') return this.json(res, 200, (await globalSettingsFor(async (s, w) => (await store.getSettings(s, w)), wf!, organizationId)));
        if (method === 'PUT') {
          const b = await this.body(req);
          const { rest: values, computer } = splitComputerValues(hostedSettingsValues(b.values ?? {}, this.deps.hosted === true));
          // The Computer is the organization's execution policy (§11). Save it
          // first: a refused provider must not leave half the form saved.
          const options = { hosted: this.deps.hosted === true, providerConnections: this.deps.providerConnections };
          try {
            if (computer) (await saveOrganizationComputer(store, organizationId!, computer.value, options));
          } catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
          (await store.setSettings(`organization:${organizationId}`, wf!, values));
          return this.json(res, 200, { ok: true });
        }
      }
      const gset = p.match(/^\/api\/settings\/global\/([^/]+)$/);
      if (gset) {
        const wf = gset[1]!;
        if (method === 'GET') return this.json(res, 200, wf === 'timing' ? { enabled: (await this.cachedTimingEnabled()) } : (await globalSettingsFor(async (s, w) => (await store.getSettings(s, w)), wf)));
        if (method === 'PUT') {
          const b = await this.body(req);
          if (wf === 'timing' && typeof b.values?.enabled !== 'boolean') return this.json(res, 400, { error: 'enabled must be a boolean' });
          if (wf === 'agent-queue' && (!Number.isFinite(Number(b.values?.capacity)) || Number(b.values.capacity) < 1)) {
            return this.json(res, 400, { error: 'Concurrent agent turns must be at least 1' });
          }
          if (wf === 'appearance') {
            const v = b.values ?? {};
            if (!('icon' in v) && !('skin' in v) && !('taskList' in v)) return this.json(res, 400, { error: 'Choose a logo, a style or a task list layout' });
            if ('icon' in v && !isBrandIcon(v.icon)) return this.json(res, 400, { error: 'Unknown brand icon' });
            if ('skin' in v && !isSkin(v.skin)) return this.json(res, 400, { error: 'Unknown style' });
            if ('taskList' in v && !isTaskList(v.taskList)) return this.json(res, 400, { error: 'Unknown task list layout' });
          }
          const values = hostedSettingsValues(b.values ?? {}, this.deps.hosted === true);
          // Appearance is installation identity rather than a replace-all task
          // default. Its name and icon have separate controls and API routes, so
          // changing either must retain the other.
          (await store.setSettings('global', wf, wf === 'appearance'
            ? { ...((await store.getSettings('global', wf)) ?? {}), ...values }
            : values));
          if (wf === 'timing') (await this.refreshTiming());
          if (wf === 'agent-queue') await api.setAgentCapacity(token, Number(values.capacity));
          return this.json(res, 200, { ok: true });
        }
      }
      const pset = p.match(/^\/api\/settings\/project\/([^/]+)\/([^/]+)$/);
      if (pset) {
        const projectId = pset[1]!;
        const wf = pset[2]!;
        if (method === 'GET') {
          const project = (await store.getProject(projectId));
          if (!project) return this.json(res, 404, { error: 'no project' });
          return this.json(res, 200, (await projectSettingsFor(async (s, w) => (await store.getSettings(s, w)), project, wf)));
        }
        if (method === 'PUT') {
          const b = await this.body(req);
          const { rest: values, computer } = splitComputerValues(hostedSettingsValues(b.values ?? {}, this.deps.hosted === true));
          const project = (await store.getProject(projectId));
          if (!project) return this.json(res, 404, { error: 'no project' });
          // The Computer is the project's execution-policy override (§11); empty inherits the organization's.
          const options = { hosted: this.deps.hosted === true, providerConnections: this.deps.providerConnections };
          try {
            if (computer) (await saveProjectComputer(store, project, computer.value, options));
          } catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
          (await store.setSettings(projectId, wf, values));
          // Mirror bound-project fields into ProjectConfig for back-compat.
          const m = manifest(wf);
          if (m) (await store.updateProjectConfig(projectId, settingsToProjectConfig(m, values)));
          return this.json(res, 200, { ok: true });
        }
      }

      // contributions (slots / commands / event schemas)
      if (p === '/api/contributions' && method === 'GET') {
        return this.json(res, 200, {
          slots: this.deps.contributions.slots(),
          commands: this.deps.contributions.commands(),
          events: this.deps.contributions.eventSchemas(),
        });
      }

      // activity feed (all events)
      if (p === '/api/activity' && method === 'GET') {
        const since = Number(url.searchParams.get('since') ?? '0');
        // The event log is installation-wide; scope it to the caller's tenant.
        // A bearer pinned to one project sees that project; an organization- or
        // multi-project-scoped one sees its own organization/projects; a caller
        // with no resolvable scope sees nothing rather than everyone's events.
        const visibleProjects = authRecord?.projectId ? new Set([authRecord.projectId])
          : authRecord?.projectIds?.length ? new Set(authRecord.projectIds) : undefined;
        const visibleOrganization = authRecord?.organizationId ?? requestedScope.organizationId;
        if (!visibleProjects && !visibleOrganization) return this.json(res, 200, []);
        const projectCache = new Map<string, Project | undefined>();
        const projectOf = async (id: string) => {
          if (!projectCache.has(id)) projectCache.set(id, (await store.getProject(id)));
          return projectCache.get(id);
        };
        const recent = await store.allEventsSince(since, 300, !(await this.cachedTimingEnabled()));
        const taskProjects = await store.taskProjectIds(recent.map(event => event.taskId));
        const events = (await __asyncCollections.filter(recent, async (e) => {
          const projectId = taskProjects.get(e.taskId);
          if (!projectId) return false;
          if (visibleProjects) return visibleProjects.has(projectId);
          return ((await projectOf(projectId))?.organizationId ?? 'org_personal') === visibleOrganization;
        }));
        return this.json(res, 200, events);
      }

      return this.json(res, 404, { error: 'not found' });
    } catch (e) {
      // A status-bearing platform error (denied / not found / invalid input) is a
      // caller-facing answer, not a server fault: surface its own code rather
      // than letting `fail` flatten everything but CapabilityError to a 500.
      const declared = errorStatus(e, 0) || undefined;
      const code = (e as { code?: unknown })?.code;
      if (declared && !(e instanceof URIError)) return this.json(res, declared, { error: (e as Error).message,
        ...(code ? { code: String(code) } : {}), ...(e instanceof AuthorizationGrantError ? e.gap : {}),
        // A start refused because the computer now costs more: the new quote, to show.
        ...(e instanceof ComputeQuoteChanged ? { route: e.route } : {}) });
      throw e;
    }
  }

  /** A project's requested repository sources. Hosted projects may only use
   * repositories the organization's GitHub connection reaches. */
  /** The sources a project keeps for the repositories a request names, in any
   * spelling people paste (owner/name, a GitHub page, a clone URL). */
  private async requestedRepositorySources(value: unknown, organizationId: string): Promise<string[]> {
    const requested = Array.isArray(value) ? value.map(String) : [];
    if (!requested.length) return [];
    const catalog = await this.deps.store.listRepositories(organizationId);
    const repos = requested.map((repo) => projectRepositorySource(repo, catalog));
    if (this.deps.hosted) {
      const unknown = requested.filter((_, index) => !catalog.some((repository) => sameRepository(repository.sshUrl, repos[index]!)));
      if (unknown.length) throw new Error(`Hosted projects must select repositories available through the organization GitHub connection (not ${unknown.join(', ')})`);
    }
    return repos;
  }

  /** Initialize the local canonical wiki immediately. When GitHub is fully
   * connected and the creating human authorized, also create its private
   * companion remote; otherwise the local repo remains ready and this is
   * retried naturally when a project is next set up. */
  private trackWikiWork(work: Promise<void>): void {
    this.wikiWork.add(work);
    void work.finally(() => this.wikiWork.delete(work)).catch(() => {});
  }

  /** A task start needs its project's local wiki repository, and once this
   * gateway has ensured it, it exists. Ensuring it again waits in the wiki's
   * Git lane, which can sit behind a remote sync, so a start refreshes it
   * alongside rather than before creating the task (LT-16). */
  private async wikiForTaskStart(project: import('../domain/types.js').Project, userId?: string): Promise<void> {
    if (!this.wikiLocalReady.has(project.id)) return this.ensureProjectWiki(project, userId);
    this.trackWikiWork(this.ensureProjectWiki(project, userId).catch(error =>
      console.warn(`[karmax] could not refresh wiki for ${project.id}:`, error instanceof Error ? error.message : error)));
  }

  /** What every project comes with from the task store: the repair of failed
   *  deploys (src/integrations/github-events.ts). The project is made either way. */
  /**
   * Ask, where the organization sends it to its CEO (wiki features/coordinator
   * § CEOs). Every Ask is a message to it, never its prompt, which stays its
   * role. A CEO not started yet is started by the asker with its role as its
   * prompt — granting its fixed authority, which they must hold; one who does
   * not has it sent for approval to someone who can, and approval starts it —
   * and the Ask waits as its first message, theirs. A started CEO takes the Ask
   * as a message from someone who holds everything it holds and may write to
   * it. Undefined when the asker may not steer it: then they get a quick task
   * of their own.
   */
  private async askCeo(token: string, caller: ReturnType<typeof resolveCallerIdentity>, projectId: string, prompt: string,
    images?: ImageRef[], files?: FileRef[]): Promise<(TaskRecord & { awaitingApproval?: { requestId: string; audience: string[] } }) | undefined> {
    const { api, store, tokens } = this.deps;
    const userId = caller.humanSubject?.userId;
    const ceo = await ensureCeo({ api, store, tokens }, projectId, userId ? { createdBy: { kind: 'user', userId } } : {});
    if (!ceo.params?.draft) {
      // Telling a CEO what to do is acting with its authority: only someone who holds all of it may.
      const held = (ceo.params?._authorization as { capabilities?: string[] } | undefined)?.capabilities;
      const asker = (await tokens.verify(token))?.caps ?? [];
      if (!held || !held.every((capability) => allows(asker, capability as Capability))) return undefined;
      try { await api.followUpAsSender(token, ceo.id, prompt, images, files); }
      catch (error) { if (error instanceof CapabilityError) return undefined; throw error; } // may not write to it
      return (await store.getTask(ceo.id)) ?? ceo;
    }
    const ask = { text: prompt, ...(images?.length ? { images } : {}), ...(files?.length ? { files } : {}) };
    if (!String(ceo.params?.prompt ?? '').trim()) {
      // A draft from before the role was its prompt: it starts with its role.
      const organizationId = (await store.getProject(projectId))?.organizationId ?? 'org_personal';
      const { token: writer } = await tokens.mintPrincipal(CEO_PRINCIPAL, ['task:edit', 'task:read', 'project:read'], projectId, 60_000, organizationId);
      try {
        await api.updateArmedParams(writer, ceo.id, { prompt: coordinatorRolePrompt(await coordinatorRoleKind(store, (await store.getProject(projectId))!)) },
          { keepArmed: false, allowAttenuation: true });
      } finally { await tokens.revoke(writer); }
    }
    try {
      const started = await api.queueTask(token, ceo.id);
      await api.keepMessageFor(token, ceo.id, ask);
      return (await store.getTask(ceo.id)) ?? started;
    } catch (error) {
      if (!(error instanceof AuthorizationGrantError)) throw error;
      const asked = await api.requestAuthorization(token, { projectId, target: { kind: 'task', taskId: ceo.id, queueAfterApproval: true },
        authorization: ceoAuthorization(ceoScopeOf((await store.getProject(projectId))!), projectId), credentialGrants: [...CEO_CREDENTIAL_GRANTS],
        audience: [], reason: `Start the CEO, asked: ${prompt.length > 200 ? `${prompt.slice(0, 200)}…` : prompt}` });
      await api.keepMessageFor(token, ceo.id, ask);
      return { ...((await store.getTask(ceo.id)) ?? ceo), awaitingApproval: { requestId: asked.id, audience: asked.audience } };
    }
  }

  /** Agents' replies (a turn's output) in one organization from now on, so a
   *  request can wait a bounded time for the reply to what it just asked. */
  private async watchReplies(organizationId: string): Promise<{ next(taskId: string, ms: number): Promise<string | undefined>; close(): void }> {
    const outputs = new Map<string, string>();
    let wake: (() => void) | undefined;
    // The fan-out may still hold events from before: only later ones are replies.
    const after = await this.deps.store.latestEventSeq();
    const close = this.fanout.on((event) => {
      if (event.type !== 'turn.result' || (event.seq ?? 0) <= after) return;
      const output = (event.payload as { output?: unknown } | undefined)?.output;
      if (typeof output !== 'string' || !output.trim()) return;
      outputs.set(event.taskId, output.trim());
      wake?.();
    }, undefined, new Set([organizationId]));
    return {
      close,
      next: async (taskId, ms) => {
        const deadline = Date.now() + ms;
        while (!outputs.has(taskId)) {
          const left = deadline - Date.now();
          if (left <= 0) return undefined;
          await new Promise<void>((resolve) => { const timer = setTimeout(resolve, left); wake = () => { clearTimeout(timer); resolve(); }; });
        }
        return outputs.get(taskId);
      },
    };
  }

  /** The project's CEO draft (src/platform/ceo.ts), for the person who made the
   * project. Best effort: the project stands without it, and boot makes it. */
  private async giveCeo(projectId: string, userId?: string): Promise<void> {
    try { await ensureCeo({ api: this.deps.api, store: this.deps.store, tokens: this.deps.tokens }, projectId,
      userId ? { createdBy: { kind: 'user', userId } } : {}); }
    catch (error) { console.warn(`[karmax] could not give ${projectId} its CEO:`, error instanceof Error ? error.message : error); }
  }

  /** Set a just-created project up to run itself (wiki features/autonomy). The
   * project stays when that fails; the answer says why, for its creator to retry
   * from the project (POST /api/projects/:id/autonomy). */
  private async autonomous(token: string, projectId: string, scope: AutonomyScope): Promise<{ autonomy?: ProjectAutonomy; autonomyError?: string }> {
    try { return { autonomy: await this.deps.api.makeAutonomous(token, projectId, scope) }; }
    catch (error) { return { autonomyError: error instanceof Error ? error.message : String(error) }; }
  }

  async installDefaultTasks(project: import('../domain/types.js').Project): Promise<void> {
    // Repositories tavya hosts run no GitHub workflows to repair. Moved to
    // GitHub, the project gets it with its first failure (recordFailures).
    if (landsByPushOnTavya(project.config.repos)) return;
    try { await this.githubEvents.ensureRecoveryTask(project.id, project.organizationId ?? 'org_personal'); }
    catch (error) { console.warn(`[karmax] could not install the repair task in ${project.id}:`, error instanceof Error ? error.message : error); }
  }

  private async ensureProjectWiki(project: import('../domain/types.js').Project, userId?: string): Promise<void> {
    if (this.closing) return;
    const root = await ensureProjectWikiRepositoryAsync(paths().content, project.id);
    if (this.closing) return;
    if (!(await this.deps.store.projectWiki(project.id))) (await this.deps.store.setProjectWikiRepository(project.id));
    this.wikiLocalReady.add(project.id);
    if (this.wikiRemotesReady.has(project.id) && (await this.deps.store.projectWiki(project.id))?.repository) return;
    if ((this.wikiRemoteRetryAfter.get(project.id) ?? 0) > Date.now()) return;
    if (this.wikiRemotesProvisioning.has(project.id)) return;
    // Published on the host the project's code is on: tavya's own Git or a
    // private GitHub repository (src/wiki/project-wiki-remote.ts; a cloud
    // world's set-up does the same and waits for it). In the background: an
    // offline host must not hold up the request that asked.
    this.wikiRemotesProvisioning.add(project.id);
    this.trackWikiWork((async () => {
      try {
        const published = await ensureProjectWikiRemote({ store: this.deps.store, githubApp: this.deps.githubApp,
          siteName: await this.siteName }, project, root, { userId });
        if (published.repository && !published.reason) {
          this.wikiRemotesReady.add(project.id);
          this.wikiRemoteRetryAfter.delete(project.id);
        }
      } catch (error) {
        // An offline SSH endpoint should produce one bounded warning, not a retry
        // storm every time an old browser tab reloads project metadata.
        this.wikiRemoteRetryAfter.set(project.id, Date.now() + 5 * 60_000);
        console.warn(`[karmax] could not publish the wiki of ${project.id}:`, error instanceof Error ? error.message : error);
      } finally {
        this.wikiRemotesProvisioning.delete(project.id);
      }
    })());
  }

  private async availableModels(refresh = false, organizationId = 'org_personal'): Promise<{ providers: ModelCatalog; refreshedAt: number }> {
    const catalog = await this.modelCatalog.get(organizationId, { fresh: refresh });
    return { providers: catalog.value, refreshedAt: catalog.at };
  }

  private async discoverModels(organizationId: string): Promise<ModelCatalog> {
    const { gatherCredentialSources } = await import('../platform/credential-sources.js');
    const { enumerateCredentials } = await import('../platform/credentials.js');
    // A plan the operator keeps off here lists nothing (feature-flags.ts).
    const features = await enabledFeatures(this.deps.store, organizationId);
    const creds = enumerateCredentials(await gatherCredentialSources({
      configHomes: this.deps.configHomes,
      broker: this.deps.broker,
      organizationId,
    })).filter((credential) => planAllowed(credential, features));
    type CatalogProvider = Exclude<Provider, 'mock'>;
    const homes = (provider: CatalogProvider) => {
      const values = creds.filter((c) => c.provider === provider && c.kind !== 'key').map((c) => c.configHome);
      // No subscription login: let the provider process use the ambient API key.
      if (!values.length && creds.some((c) => credentialAliases(provider).includes(c.provider) && c.kind === 'key')) values.push(undefined);
      return [...new Set(values)];
    };
    const settled = async (provider: CatalogProvider) => {
      const fn =
        provider === 'claude' ? claudeModels
        : provider === 'codex' ? codexModels
        : provider === 'opencode' ? opencodeModels
        : (home?: string) => acpModels(provider, home);
      const results = await Promise.all(homes(provider).map((home) => fn(home).catch((error) => {
        // Discovery is best-effort, but a silent auth failure made connected
        // accounts appear to vanish with no causal trace. Log only a classified,
        // credential-safe reason; provider exceptions can contain sensitive data.
        console.warn(
          `[karmax] ${provider} model discovery failed for ${home ? 'a connected login' : 'an API credential'} `
          + `(${modelDiscoveryFailureReason(error)}); using the fallback catalog`,
        );
        return [];
      })));
      return mergeModels(results);
    };
    // OpenCode runs on a model vendor's API key, so it lists that vendor's
    // models whether or not an `opencode` binary exists here (hosted: none).
    // With the included model on, every OpenRouter model can run on the credit.
    const included = await includedModel(this.deps.store, this.deps.broker);
    const keyVendors = [...new Set([...creds.filter((c) => c.kind === 'key').map((c) => canonicalModelProvider(c.provider)),
      ...(included ? ['openrouter'] : [])])].filter((vendor) => (MODEL_PROVIDERS as readonly string[]).includes(vendor));
    const harnessOn = (provider: 'kimi' | 'antigravity') => features.includes(HARNESS_FLAGS[provider]!);
    const [claude, codex, opencodeLogins, opencodeKeys, kimi, antigravity] = await Promise.all([
      settled('claude'), settled('codex'), openCodeLoginModels(creds), openCodeKeyModels(keyVendors).catch(() => []),
      harnessOn('kimi') ? settled('kimi') : [], harnessOn('antigravity') ? settled('antigravity') : [],
    ]);
    // tavya's included model, first: it runs on the compute credit, with no
    // login or key of the organization's own (wiki features/included-model).
    const listed = included ? (await openCodeKeyModels(['openrouter']).catch(() => []))
      .find((model) => model.id === `openrouter/${included.model}`) : undefined;
    const includedEntry = included ? [{ id: `openrouter/${included.model}`,
      displayName: `${listed?.displayName ?? included.model} · included`,
      ...(listed?.effort ? { effort: listed.effort } : {}),
      description: 'Included: charged to your compute credit, no login needed' }] : [];
    const opencode = mergeModels([includedEntry, opencodeLogins, opencodeKeys]);
    // Discovery is best-effort (offline/old CLI/expired login). Keep the existing
    // safe presets so forms never degrade to an empty, non-actionable picker.
    const value: ModelCatalog = {
      // The SDK picker is account-aware but intentionally partial. Treat it as
      // metadata to add to the stable selections, not an exhaustive allowlist.
      claude: claudeModelCatalog(claude),
      codex: codexModelCatalog(codex),
      // With no OpenCode credential at all, a few real models show what a key
      // would unlock; a task on one waits for that key (Credentials).
      opencode: opencode.length ? opencode : [
        ...KIMI_CODE_MODELS,
        { id: 'anthropic/claude-sonnet-5' },
        { id: 'openrouter/anthropic/claude-sonnet-5' },
      ].filter((model) => { const flag = profilePlanFlag({ provider: 'opencode', model: model.id }); return !flag || features.includes(flag); }),
      // Kimi Code and Antigravity, where their plans' switches are on: what
      // their logins list, else their known models.
      kimi: harnessOn('kimi') ? mergeModels([kimi, KIMI_HARNESS_MODELS]) : [],
      antigravity: harnessOn('antigravity') ? mergeModels([antigravity, ANTIGRAVITY_MODELS]) : [],
      // Retained only for stored-profile/backward-compatible typing. Grok's
      // current ACP server does not advertise session/fork.
      grok: [],
      mock: [{ id: 'mock' }],
    };
    return value;
  }

  /** Re-register the connected-login pool with the account coordinator so lease
   *  rotation reflects the current set (called after connect/rename/delete). */
  private async refreshLoginPool(): Promise<void> {
    // Which models exist depends on which logins are connected.
    this.modelCatalog.invalidate();
    if (!this.deps.configHomes || !this.deps.client) return;
    const { concurrencyFor } = await import('../platform/credential-sources.js');
    const creds = (await Promise.all((await this.deps.store.listOrganizations()).map(async (organization) =>
      enumerateCredentials(await gatherCredentialSources({
        configHomes: this.deps.configHomes,
        broker: this.deps.broker,
        organizationId: organization.id,
      }))))).flat();
    const pool = (await __asyncCollections.map(creds, async (c) => {
      const maxConcurrent = (await concurrencyFor(async (k) => (await this.deps.store.kvGet(k)), c.key));
      const credentialProvider = c.kind === 'key' ? c.provider : c.modelProvider;
      return {
        id: c.key,
        configHome: c.configHome ?? '',
        provider: c.provider,
        kind: c.kind,
        ...(c.apiKeyHandle ? { apiKeyHandle: c.apiKeyHandle } : {}),
        ...(credentialProvider ? { credentialProvider } : {}),
        ...(maxConcurrent != null ? { maxConcurrent } : {}),
      };
    }));
    if (!pool.length) return;
    const { makeCoordinatorActivities } = await import('../activities/coordinator.js');
    await makeCoordinatorActivities({ client: this.deps.client, taskQueue: this.deps.taskQueue }).registerAccounts(pool).catch(() => undefined);
  }

  /** Probe usage for pollable subscription logins (all, or just `only`) and cache the
   *  snapshots in kv under `usage:<credKey>`. Concurrent Dashboard refreshes
   *  share the same in-flight provider probe. */
  private async refreshUsage(only?: string, organizationId = 'org_personal'): Promise<Record<string, unknown>> {
    const { refreshCredentialHealth } = await import('../agent/credential-health.js');
    return refreshCredentialHealth({
      store: this.deps.store,
      client: this.deps.client,
      taskQueue: this.deps.taskQueue,
      configHomes: this.deps.configHomes,
      broker: this.deps.broker,
    }, { organizationId, only });
  }

  private async organizationAccountStatus(organizationId: string): Promise<Array<Record<string, any>>> {
    const keys = new Set(await this.organizationCredentialKeys(organizationId));
    let view: { accounts?: Array<Record<string, any>> } = {};
    try {
      view = await withTimeout(this.deps.client.workflow.getHandle(accountCoordinatorId()).query('accounts'), 3000) as typeof view;
    } catch {
      /* coordinator not running or wedged — show empty rather than hang */
    }
    return __asyncCollections.map((view.accounts ?? []).filter((account) => keys.has(account.id)), async (account) => {
      const sourceTaskId = account.lastTransition?.sourceTaskId;
      const task = sourceTaskId ? (await this.deps.store.getTask(sourceTaskId)) : undefined;
      // A source task in another tenant stays an opaque id, never a title.
      const visible = task && ((await this.deps.store.getProject(task.projectId))?.organizationId ?? 'org_personal') === organizationId;
      return {
        ...account,
        ...(visible ? { lastTransition: {
          ...account.lastTransition,
          sourceTask: { id: task.id, num: task.num, title: task.title, projectId: task.projectId },
        } } : {}),
      };
    });
  }

  private async organizationCredentialKeys(organizationId: string): Promise<string[]> {
    return enumerateCredentials(await gatherCredentialSources({
      configHomes: this.deps.configHomes,
      broker: this.deps.broker,
      organizationId,
    })).map((credential) => credential.key);
  }

  private async enrichAgentDefaults(m: import('../contrib/manifests.js').WorkflowManifest, vals: Record<string, unknown>, projectId?: string, organizationId?: string) {
    const out = { ...vals };
    for (const f of m.params) {
      if ((f.type !== 'agent' && f.type !== 'confirmer' && f.type !== 'responder') || !f.role) continue;
      const spec = (out[f.name] as any) || {};
      // The project's role-default overlay overrides the global one (SPEC §9), so a
      // per-project model/provider default flows through to new tasks' inherited value;
      // one the organization can't run gives way to the included model.
      const prof = (await this.defaultAgent(f.role, projectId, organizationId));
      const provider = spec.provider ?? prof?.provider ?? defaultProvider().provider;
      const model = spec.model ?? prof?.model ?? defaultModel(provider);
      const effort = spec.effort ?? prof?.effort ?? defaultEffort(provider);
      const mcpConnections = spec.mcpConnections ?? prof?.mcpConnections;
      const agent = { ...(mcpConnections !== undefined ? { mcpConnections } : {}), provider, ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(spec.resumeFrom ? { resumeFrom: spec.resumeFrom } : {}) };
      // A confirmer carries the ordered confirm LAYERS (legacy {mode} values
      // normalize). Each agent layer gets the role-default agent knobs filled in,
      // same as a bare agent field; `agentDefault` rides along so the form can
      // prefill a NEWLY added agent layer the same way (display-only — collectForm
      // never stores it).
      out[f.name] = f.type === 'confirmer'
        ? {
            layers: confirmLayersOf(Object.keys(spec).length ? spec : (f.default as any)).map((l) => {
              if (l.kind !== 'agent') return { kind: l.kind };
              const lprov = l.provider ?? prof?.provider ?? defaultProvider().provider;
              const lmodel = l.model ?? prof?.model ?? defaultModel(lprov);
              const leffort = l.effort ?? prof?.effort ?? defaultEffort(lprov);
              return { ...l, ...(l.mcpConnections === undefined && prof?.mcpConnections !== undefined ? { mcpConnections: prof.mcpConnections } : {}), provider: lprov, ...(lmodel ? { model: lmodel } : {}), ...(leffort ? { effort: leffort } : {}) };
            }),
            agentDefault: agent,
          }
        : f.type === 'responder'
          ? spec.kind === 'agent'
            ? {
                ...spec,
                kind: 'agent',
                provider: spec.provider ?? prof?.provider ?? defaultProvider().provider,
                model: spec.model ?? prof?.model ?? defaultModel(spec.provider ?? prof?.provider ?? defaultProvider().provider),
                effort: spec.effort ?? prof?.effort ?? defaultEffort(spec.provider ?? prof?.provider ?? defaultProvider().provider),
                agentDefault: agent,
              }
            : {
                kind: 'human',
                audience: spec.audience?.length ? spec.audience : ['@creator'],
                agentDefault: agent,
              }
        : agent;
    }
    return out;
  }

  /** Brand assets, resolved per request against the instance-wide icon setting.
   * Serving them from one stable path is what lets the favicon, the installed
   * app icon and the pre-auth login mark all follow the setting with no client
   * knowledge of it — and no build step over `web/`. */
  private async brand(p: string, res: http.ServerResponse, req: http.IncomingMessage) {
    const name = p.slice('/brand/'.length);
    // `/brand/<file>` follows the setting; `/brand/<variant>/<file>` addresses one
    // variant directly, which is how the settings picker previews the choices.
    if (!BRAND_FILES.includes(name as (typeof BRAND_FILES)[number])) return (await this.static(p, res, req));
    const icon = brandIconOf((await this.deps.store.getSettings('global', 'appearance')));
    const file = path.join(this.deps.staticDir, 'brand', icon, name);
    // Favicons are cached hard by default; revalidating (by ETag) keeps a switch instant.
    if (await assetExists(this.deps.staticDir, file)) return serveStaticAsset(req, res, file);
    // A variant need not ship every format (only the diamond has an SVG); the
    // browser falls through to the next <link rel="icon"> on a miss.
    res.writeHead(404).end('not found');
  }

  /** Unlike the static asset shell, the installable-app name follows the live
   * installation setting. Icons keep their stable setting-resolved URLs. */
  private async webManifest(res: http.ServerResponse) {
    const name = (await this.siteName);
    const body = JSON.stringify({
      name,
      short_name: name,
      description: 'Your agent task board',
      start_url: '/',
      scope: '/',
      display: 'standalone',
      // The dark look's page colour: the splash and the installed app's bars
      // match the console instead of an indigo frame (the page's own
      // theme-color meta takes over once it loads).
      background_color: '#0f0f12',
      theme_color: '#0f0f12',
      icons: [
        { src: '/brand/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' },
        { src: '/brand/icon-192.png', sizes: '192x192', type: 'image/png' },
        { src: '/brand/icon-512.png', sizes: '512x512', type: 'image/png' },
      ],
    });
    res.writeHead(200, { 'content-type': MIME['.webmanifest']!, 'cache-control': 'no-cache',
      'content-length': String(Buffer.byteLength(body)) });
    res.end(body);
  }

  /** The providers this installation runs computers on for its customers: managed
   * compute is priced, and its free trial offered, only where there is one. */
  private async managedComputeProviders(): Promise<string[]> {
    return this.deps.store.hosted
      ? ((await this.deps.providerConnections?.managedConnections().catch(() => [])) ?? []).map((value) => value.provider) : [];
  }

  /** Everything the public pages are rendered from, for this request; the
   * policy document only for the policy page `pathname` names. */
  private async publicPageContext(req?: http.IncomingMessage, pathname = ''): Promise<PublicPageContext> {
    const siteName = (await this.siteName);
    const launch = (await this.deps.paidLaunchSettings?.publicLaunchInfo(siteName)) ?? publicLaunchInfo(process.env, undefined, siteName);
    const slug = policySlugOf(pathname);
    const document = slug ? ((await this.deps.paidLaunchSettings?.policyDocument(slug, siteName)) ?? policyDocument(slug, process.env, undefined, siteName)) : undefined;
    return { staticDir: this.deps.staticDir, siteName, launch, managedCompute: await this.managedComputeProviders(),
      policy: (wanted) => (wanted === document?.slug ? document : undefined),
      origin: req ? this.publicUrl(req) : process.env.KARMAX_PUBLIC_URL?.replace(/\/$/, '') ?? '' };
  }

  // ── site analytics (wiki features/site-analytics) ──
  /** POST {path, referrer}: a person's view of a public page, sent by the
   * console when it draws one. Counted once `path` is a page the gateway
   * serves as public (so a new public page needs no list here) or /login or
   * /signup; a bot's or headless browser's is ignored (204 like a counted
   * one). No cookie, no stored address. */
  private async siteView(req: http.IncomingMessage, res: http.ServerResponse) {
    const refuse = (status: number, error: string) => this.json(res, status, { error });
    const ip = this.clientAddress(req);
    if (!this.siteAnalytics.admit(ip)) return refuse(429, 'too many requests; try again later');
    let publicHost = '';
    try { publicHost = new URL(this.publicUrl(req)).host; } catch { /* a Host header that is no host */ }
    const ownHosts = [String(req.headers.host ?? ''), publicHost].filter(Boolean);
    const origin = req.headers.origin;
    if (origin && !ownHosts.some((host) => { try { return new URL(origin).host === host; } catch { return false; } }))
      return refuse(403, 'views are counted from this site only');
    let body: { path?: unknown; referrer?: unknown };
    try { body = JSON.parse((await this.rawBody(req, 2048)).toString('utf8')); }
    catch (error) { return error instanceof AttachmentError ? refuse(413, 'too large') : refuse(400, 'expected {path, referrer}'); }
    const { path: viewed, referrer = '' } = body ?? {};
    if (typeof viewed !== 'string' || typeof referrer !== 'string' || !viewed.startsWith('/') || viewed.startsWith('//') || viewed.length > 1000)
      return refuse(400, 'expected {path, referrer}');
    const page = await this.sitePage(new URL(viewed, 'http://site.invalid').pathname);
    if (!page) return refuse(400, 'not a public page');
    this.siteAnalytics.view({ path: page, source: beaconSource(viewed, referrer, ownHosts), ip,
      userAgent: String(req.headers['user-agent'] ?? '').slice(0, 512) });
    res.writeHead(204, { 'cache-control': 'no-store' });
    res.end();
  }

  /** The canonical path of the public page `pathname` is (or /login, /signup), by the gateway's own routing. */
  private async sitePage(pathname: string): Promise<string | undefined> {
    if (pathname === '/login' || pathname === '/signup') return pathname;
    if (!publicPath(pathname) || pathname.length > 300) return undefined;
    const now = Date.now();
    const cached = this.sitePaths.get(pathname);
    if (cached && cached.until > now) return cached.page ?? undefined;
    let page: string | null = null;
    try {
      const route = resolvePublicRoute(await this.publicPageContext(undefined, pathname), pathname);
      if (route.kind === 'page') page = route.page.path;
    } catch { /* not a page we can serve */ }
    if (this.sitePaths.size >= 1000) this.sitePaths.clear();
    this.sitePaths.set(pathname, { page, until: now + 60_000 });
    return page ?? undefined;
  }

  /** A known crawler fetched `path` of the public site. */
  private countCrawl(req: http.IncomingMessage | undefined, path: string) {
    if (req?.method !== 'GET') return;
    const crawler = crawlerOf(req.headers['user-agent']);
    if (crawler) this.siteAnalytics.crawl(crawler, path);
  }

  // ── static SPA ──
  private async static(p: string, res: http.ServerResponse, req?: http.IncomingMessage) {
    // Only a hosted installation's public pages are for search engines; a
    // self-hosted one is somebody's private console.
    const indexable = this.deps.hosted === true;
    if (p === '/robots.txt' || p === '/sitemap.xml') {
      const origin = req ? this.publicUrl(req) : '';
      if (p === '/sitemap.xml' && !indexable) return void res.writeHead(404).end('not found');
      const body = p === '/robots.txt' ? robotsTxt(origin, indexable) : sitemapXml(origin, publicEntries((await this.publicPageContext(req))));
      this.countCrawl(req, p);
      res.writeHead(200, { 'content-type': MIME[path.extname(p)]!, 'cache-control': 'no-cache', 'content-length': String(Buffer.byteLength(body)) });
      return void res.end(req?.method === 'HEAD' ? undefined : body);
    }
    // IndexNow's proof that this installation owns its host: its key, at /<key>.txt.
    const indexNow = await indexNowKeyFile(this.deps.store, p);
    if (indexNow) {
      res.writeHead(200, { 'content-type': MIME['.txt']!, 'cache-control': 'no-cache', 'x-robots-tag': 'noindex', 'content-length': String(indexNow.length) });
      return void res.end(req?.method === 'HEAD' ? undefined : indexNow);
    }
    if (p === '/llms-full.txt') {
      const origin = req ? this.publicUrl(req) : '';
      const body = llmsFullText(this.deps.staticDir, (await this.siteName), origin);
      this.countCrawl(req, p);
      res.writeHead(200, { 'content-type': MIME['.txt']!, 'cache-control': 'no-cache', 'content-length': String(Buffer.byteLength(body)) });
      return void res.end(req?.method === 'HEAD' ? undefined : body);
    }
    const rel = p === '/' ? '/index.html' : p === '/billing/checkout' ? '/paddle-checkout.html' : p;
    let file = path.join(this.deps.staticDir, rel);
    if (unpublishedAsset(file)) return void res.writeHead(404).end('not found');
    if (!(await assetExists(this.deps.staticDir, file))) file = path.join(this.deps.staticDir, 'index.html'); // SPA fallback
    const name = path.basename(file);
    // A page's Markdown source (agents read it) points search engines at the page.
    const origin = req ? this.publicUrl(req) : '';
    // Only a listed page's: any other .md falls through to the file or the console.
    const source = p.endsWith('.md') ? markdownSource(this.deps.staticDir, p, origin) : undefined;
    if (source) {
      this.countCrawl(req, p);
      res.writeHead(200, { 'content-type': MIME['.md']!, 'cache-control': 'no-cache', 'content-length': String(Buffer.byteLength(source.body)),
        link: `<${origin}${source.page}>; rel="canonical"` });
      return void res.end(req?.method === 'HEAD' ? undefined : source.body);
    }
    // The shell answers for its URL: a public page gets its own title,
    // description, canonical URL, social tags and a plain rendering of its
    // content; a public URL that names nothing is a 404; the console is not
    // for indexing. Branding the HTML itself also avoids a flash of the
    // default name. The checked-in shell remains a portable fallback.
    let shell: { status: number; headers: Record<string, string>; transform: (data: Buffer) => Promise<Buffer> } | undefined;
    if (name === 'index.html') {
      // A public page that cannot be rendered is still served, as the console.
      const context = publicPath(p) ? (await this.publicPageContext(req, p).catch(() => undefined)) : undefined;
      let route: PublicRoute = { kind: 'console' };
      try { if (context) route = resolvePublicRoute(context, p); } catch { /* the console renders it */ }
      if (route.kind === 'redirect') {
        const query = req?.url?.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
        res.writeHead(301, { location: `${route.location}${query}`, 'cache-control': 'no-cache' });
        return void res.end();
      }
      const page = route.kind === 'page' ? route.page : undefined;
      if (page) this.countCrawl(req, page.path);
      const site = context?.siteName ?? (await this.siteName);
      const siteName = escapeHtml(site);
      // The card names the product, so a renamed installation shows none.
      const socialImage = site === BRAND ? { path: '/social-card.png', alt: `${BRAND} — ${LANDING_TAGLINE}` } : undefined;
      shell = {
        status: route.kind === 'not-found' ? 404 : 200,
        headers: indexable && page ? {} : { 'x-robots-tag': 'noindex' },
        transform: async (data) => {
          // Replacer functions: a price ("$19") is not a replacement pattern.
          const description = escapeHtml(page?.description ?? `Do anything with agents. ${site} gives each task its own agent and computer, with your accounts and card; you approve. Use your Claude or ChatGPT plan.`);
          let html = versionedAssets(this.deps.staticDir, data.toString('utf8'))
            .replace(/(<meta name="description" content=")[^"]*(" \/>)/, (_, open: string, close: string) => `${open}${description}${close}`)
            .replace(/(<meta name="apple-mobile-web-app-title" content=")[^"]*(" \/>)/, (_, open: string, close: string) => `${open}${siteName}${close}`)
            .replace(/<title>[^<]*<\/title>/, () => `<title>${escapeHtml(page?.title ?? site)}</title>`);
          if (page && context) html = html
            .replace(/(\n\s*)<\/head>/, (_, indent: string) => `\n    ${publicHead(context, page, socialImage)}${indent}</head>`)
            .replace('<div id="app"></div>', () => `<div id="app">${publicBody(context, page)}</div>`);
          return Buffer.from(html);
        },
      };
    }
    // `llms.txt` is also public product copy. Keep its checked-in version a
    // useful default, then brand both its prose and same-origin links at the
    // edge so hosted and self-hosted installations describe themselves.
    if (p === '/llms.txt') this.countCrawl(req, p);
    const brandLlms = async (data: Buffer) => {
      const siteName = (await this.siteName);
      const origin = req ? this.publicUrl(req) : process.env.KARMAX_PUBLIC_URL?.replace(/\/$/, '') ?? '';
      const site = origin || 'https://tavya.io';
      // The pages it lists are the ones this installation serves.
      let pages = '';
      try { pages = llmsPageList(this.deps.staticDir, site); } catch { /* a static directory without the site's pages lists none */ }
      return Buffer.from(data.toString('utf8')
        .replace(/^# tavya$/m, `# ${siteName}`)
        .replace(/^> tavya is /m, `> ${siteName} is `)
        .replace(/^tavya gives /m, `${siteName} gives `)
        .replace(/https:\/\/tavya\.io/g, site)
        .replace(/^\{\{pages\}\}\n\n?/m, () => (pages ? `${pages}\n\n` : '')));
    };
    try {
      await serveStaticAsset(req, res, file, shell?.transform ?? (name === 'llms.txt' ? brandLlms : undefined),
        { ...(shell ? { status: shell.status, headers: shell.headers } : {}), root: this.deps.staticDir });
    } catch {
      if (!res.headersSent) res.writeHead(404).end('not found');
    }
  }

  /** Serve an artifact: the copy saved for Review if there is one, else the
   * file in its world, through the provider. The browser never receives a
   * host/sandbox path and remote worlds need no public filesystem endpoint.
   * Both stream, with byte ranges, so a video plays and seeks at once and the
   * gateway never holds a whole file. `sourceFile` (conversation file links)
   * defaults unknown extensions to an inline text view instead of a download,
   * for a useful source view. */
  private async serveArtifact(req: http.IncomingMessage, res: http.ServerResponse, taskId: string, relPath: string, sourceFile = false,
    download = false) {
    const task = (await this.deps.store.getTask(taskId));
    const saved = !sourceFile && task ? (await savedReviewArtifact(this.deps.store, taskId, relPath)) : undefined;
    if (saved) return this.serveSavedArtifact(req, res, saved, { download });
    const handle = worldHandleForView(task?.lastView, taskId, task ? (await this.deps.store.effectiveProjectConfig(task.projectId)) : undefined);
    if (!handle) return this.json(res, 404, { error: 'no world for this task' });
    if (!relPath) return this.json(res, 400, { error: 'missing path' });
    // Relative artifact paths are authored from the agent's default cwd, while
    // provider file APIs are rooted at the whole world boundary. Absolute
    // citations may name any checkout inside that boundary.
    const root = String(handle.root ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
    const normalized = relPath.replace(/\\/g, '/');
    if (normalized.startsWith('/')) {
      if (normalized !== root && !normalized.startsWith(`${root}/`))
        return this.json(res, 400, { error: 'path escapes world' });
      relPath = normalized.slice(root.length + 1) || '.';
    } else {
      try { relPath = worldWorkingRelativePath(handle, relPath); }
      catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
    }
    let access: Awaited<ReturnType<NonNullable<GatewayDeps['worldAccess']>['open']>> | undefined;
    try {
      access = this.deps.worldAccess ? await this.deps.worldAccess.open(taskId, handle) : undefined;
      const world = access?.world ?? await this.deps.worlds.open(handle);
      // A symlink inside a host-visible world must not read outside it (the
      // provider's lexical traversal guard cannot see link targets). Remote
      // sandboxes confine reads at the provider boundary instead.
      const hostBase = path.resolve(handle.root ?? '');
      const hostPath = relPath === '.' ? hostBase : path.resolve(hostBase, relPath);
      if (fs.existsSync(hostPath)) {
        const real = await fs.promises.realpath(hostPath);
        const realBase = await fs.promises.realpath(hostBase).catch(() => hostBase);
        if (real !== realBase && !real.startsWith(realBase + path.sep)) return this.json(res, 400, { error: 'path escapes world' });
      }
      let source: ArtifactSource;
      let head: Buffer;
      if (world.readFileStream && world.fileSize) {
        const size = await world.fileSize(relPath);
        const stream = world.readFileStream.bind(world);
        source = { bytes: size, read: (range) => stream(relPath, range) };
        head = sourceFile && !ARTIFACT_MIME[path.extname(relPath).toLowerCase()] ? await readWorldFilePrefix(world, relPath, 8192) : Buffer.alloc(0);
      } else {
        // A provider that cannot stream (Daytona, a container) is read whole,
        // so the cap keeps that bounded; one byte past it tells a larger file
        // apart without loading it all (AD-1).
        const data = await readWorldFilePrefix(world, relPath, MAX_REVIEW_ARTIFACT_BYTES + 1);
        if (data.length > MAX_REVIEW_ARTIFACT_BYTES) return this.json(res, 413, { error: 'file exceeds 100 MiB' });
        source = bufferSource(data);
        head = data.subarray(0, 8192);
      }
      const inferredType = ARTIFACT_MIME[path.extname(relPath).toLowerCase()];
      const looksTextual = !head.includes(0);
      await sendArtifact(req, res, source, {
        ...artifactHeaders(inferredType ?? (sourceFile && looksTextual ? 'text/plain; charset=utf-8' : 'application/octet-stream'),
          path.basename(relPath), download),
        'cache-control': 'private, no-store',
      });
    } catch (error) {
      if (res.headersSent) return void res.destroy();
      const message = String((error as Error)?.message ?? error);
      this.json(res, /escape|relative/i.test(message) ? 400 : 404, { error: /escape|relative/i.test(message) ? message : 'artifact not found' });
    } finally { await access?.release(); }
  }

  /** A saved Review artifact, streamed from the object store. Its bytes were
   * hashed when saved (and the store checked Content-MD5 on upload), so a read
   * checks the stored size before sending anything and hashes a whole-object
   * response as it passes, cutting it if the bytes differ (sendArtifact); a
   * partial response is checked by size alone. Re-hashing every range would
   * mean reading the whole object for each seek. */
  private async serveSavedArtifact(req: http.IncomingMessage, res: http.ServerResponse,
    artifact: { objectKey: string; sha256: string; bytes: number; mediaType: string; name: string },
    options: { download?: boolean; cache?: string } = {}) {
    const objects = this.deps.objects;
    if (!objects) return this.json(res, 503, { error: 'artifact storage is unavailable' });
    const integrity = new Error('artifact integrity check failed');
    const source: ArtifactSource = { bytes: artifact.bytes, sha256: artifact.sha256, read: async (range) => {
      if (!objects.getStream) {
        const data = await objects.get(artifact.objectKey);
        if (crypto.createHash('sha256').update(data).digest('hex') !== artifact.sha256) throw integrity;
        return bufferSource(data).read(range);
      }
      const stream = await objects.getStream(artifact.objectKey, range);
      if (stream.bytes !== artifact.bytes) {
        // Started and stopped, so its finally ends the read.
        const reading = stream.body[Symbol.asyncIterator]();
        await reading.next().then(() => reading.return?.(), () => undefined);
        throw integrity;
      }
      return stream.body;
    } };
    try {
      await sendArtifact(req, res, source, { ...artifactHeaders(artifact.mediaType, artifact.name, options.download),
        'cache-control': options.cache ?? 'private, no-store' });
    } catch (error) {
      if (res.headersSent) return void res.destroy();
      return error === integrity ? this.json(res, 502, { error: integrity.message })
        : this.json(res, 503, { error: 'saved artifact is unavailable' });
    }
  }

  /** Reverse proxy for services inside a remote world. Provider traffic tokens
   * stay server-side. Request credentials are deliberately not forwarded: the
   * repository application receives only a small HTTP header allowlist. */
  private async servePreview(req: http.IncomingMessage, res: http.ServerResponse, taskId: string,
    port: number, requestPath: string, proxyBase: string) {
    const task = (await this.deps.store.getTask(taskId));
    const handle = worldHandleForView(task?.lastView, taskId, task ? (await this.deps.store.effectiveProjectConfig(task.projectId)) : undefined);
    if (!handle) return this.json(res, 404, { error: 'no world for this task' });
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return this.json(res, 400, { error: 'invalid preview port' });
    const method = req.method ?? 'GET';
    if (!PREVIEW_METHODS.has(method)) {
      res.writeHead(405, { allow: [...PREVIEW_METHODS].join(', ') });
      return void res.end();
    }
    let access: Awaited<ReturnType<NonNullable<GatewayDeps['worldAccess']>['open']>> | undefined;
    try {
      const body = method === 'GET' || method === 'HEAD' ? undefined : await this.rawBody(req, MAX_PREVIEW_REQUEST_BYTES);
      access = this.deps.worldAccess ? await this.deps.worldAccess.open(taskId, handle) : undefined;
      const world = access?.world ?? await this.deps.worlds.open(handle);
      if (!world.fetchPort) throw new Error('this world provider does not expose remote previews');
      const forwarded: Record<string, string> = {};
      for (const name of PREVIEW_REQUEST_HEADERS) {
        const value = req.headers[name];
        if (typeof value === 'string') forwarded[name] = value;
        else if (Array.isArray(value)) forwarded[name] = value.join(', ');
      }
      const response = await world.fetchPort(port, requestPath, { method, headers: forwarded, body });
      const headers: Record<string, string> = {};
      for (const name of ['content-type', 'cache-control', 'etag', 'last-modified', 'location',
        'content-range', 'accept-ranges', 'vary']) {
        if (response.headers[name]) headers[name] = response.headers[name]!;
      }
      if (headers.location) headers.location = previewLocation(taskId, port, headers.location, proxyBase) ?? '';
      if (!headers.location) delete headers.location;
      headers['content-length'] = String(response.body.length);
      headers['referrer-policy'] = 'no-referrer';
      headers['x-content-type-options'] = 'nosniff';
      if (!configuredPreviewOrigin() || !this.requestIsPreviewOrigin(req))
        headers['content-security-policy'] = 'sandbox allow-scripts allow-forms allow-downloads';
      res.writeHead(response.status, headers);
      res.end(method === 'HEAD' ? undefined : response.body);
    } catch (error) {
      const tooLarge = error instanceof AttachmentError && /too large/i.test(error.message);
      this.json(res, tooLarge ? 413 : 502,
        { error: tooLarge ? error.message : `preview unavailable: ${String((error as Error)?.message ?? error)}` });
    } finally { await access?.release(); }
  }

  /** The lease a preview request is for, and the application path it asks
   * for. On a preview origin the host names the lease and the application is
   * at its root; a link from before that (/preview/<lease>/…) names it by path,
   * as it does when previews share the console's origin. */
  private async previewTarget(req: http.IncomingMessage, url: URL): Promise<{ lease?: import('../domain/types.js').PreviewLease; ownHost: boolean;
    prefixed: boolean; appPath: string } | undefined> {
    const match = url.pathname.match(/^\/preview\/([^/]+)(\/.*)?$/);
    const id = (() => { try { return match ? decodeURIComponent(match[1]!) : undefined; } catch { return undefined; } })();
    if (configuredPreviewOrigin() && this.requestIsPreviewOrigin(req)) {
      const host = (() => { try { return new URL(`http://${String(req.headers.host ?? '').trim()}`).hostname; } catch { return ''; } })();
      const lease = await this.deps.store.previewLeaseByHostname(host);
      const prefixed = !!lease && id === lease.id;
      return { lease, ownHost: true, prefixed, appPath: prefixed ? (match![2] ?? '/') : url.pathname };
    }
    if (!id) return undefined;
    return { lease: await this.deps.store.previewLease(id), ownHost: false, prefixed: true, appPath: match![2] ?? '/' };
  }

  private async serveLeasedPreview(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    const target = await this.previewTarget(req, url);
    const lease = target?.lease;
    if (!target || !lease || lease.revokedAt || lease.expiresAt <= Date.now()) return this.previewStopped(req, res, 404, 'preview not found or expired');
    // With a preview origin configured, a lease is served on its own host only.
    if (!target.ownHost && configuredPreviewOrigin()) return this.previewStopped(req, res, 404, 'preview not found or expired');
    const current = (await this.deps.store.currentWorld(lease.worldId));
    if (!current || (current.generation ?? 1) !== lease.generation) return this.previewStopped(req, res, 410, 'preview world generation is no longer current');
    const query = new URLSearchParams(url.searchParams);
    query.delete('token');
    const appPath = `${target.appPath}${query.size ? `?${query}` : ''}`;
    const navigation = req.method === 'GET' || req.method === 'HEAD';
    // On its own host, a link that still names the lease in its path lands at the root.
    const moved = target.ownHost && target.prefixed;
    if (lease.tokenHash) {
      const queryToken = url.searchParams.get('token') ?? '';
      const cookieToken = previewCookieValue(typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined, lease.id);
      const supplied = queryToken || cookieToken;
      if (!previewTokenMatches(lease.tokenHash, supplied))
        return this.json(res, 401, { error: 'invalid preview token' });
      // Exchange the URL bearer for an HttpOnly cookie (host-only on the lease's
      // own host). This makes root-relative CSS/JS and HMR sockets work without
      // leaking the token via Referer, browser history, or application JavaScript.
      if ((queryToken || moved) && navigation) {
        res.writeHead(303, { location: moved ? appPath : `${url.pathname}${query.size ? `?${query}` : ''}`,
          'set-cookie': previewCookieHeader(lease.id, supplied, lease.expiresAt, target.ownHost),
          'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
        return void res.end();
      }
      if (queryToken) res.setHeader('set-cookie', previewCookieHeader(lease.id, queryToken, lease.expiresAt, target.ownHost));
    } else {
      const session = await this.auth(req, lease.projectId, lease.organizationId);
      if (!session || !(await this.authz.check(session.apiToken, 'task:read', { projectId: lease.projectId, taskId: lease.taskId })).ok)
        return this.json(res, 401, { error: 'unauthorized' });
      if (moved && navigation) {
        res.writeHead(303, { location: appPath, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
        return void res.end();
      }
    }
    return this.servePreview(req, res, lease.taskId, lease.port, appPath,
      target.ownHost ? '' : `/preview/${encodeURIComponent(lease.id)}`);
  }

  /** Authenticated bidirectional proxy for HMR/live-reload sockets in a task
   * preview. The browser sees only Karmax; provider URLs and access tokens stay
   * on this side of the trust boundary. */
  private async previewWebSocket(browser: import('ws').WebSocket, req: http.IncomingMessage): Promise<void> {
    const lifetime = socketLifetime(browser);
    const url = new URL(req.url ?? '/', 'http://localhost');
    let taskId: string;
    let port: number;
    let requestPath: string;
    /** The connect-time decision, made again while the socket stays open. */
    let stillAllowed: () => Promise<boolean>;
    let previewProjectId: string | undefined;
    // On a preview origin every path belongs to the host's lease's application.
    const onPreviewOrigin = Boolean(configuredPreviewOrigin() && this.requestIsPreviewOrigin(req));
    const taskMatch = onPreviewOrigin ? null : url.pathname.match(/^\/api\/tasks\/([^/]+)\/preview\/(\d+)(\/.*)?$/);
    if (taskMatch) {
      if (configuredPreviewOrigin()) { browser.close(4403, 'use isolated preview origin'); return; }
      taskId = decodeURIComponent(taskMatch[1]!);
      port = Number(taskMatch[2]);
      const task = (await this.deps.store.getTask(taskId));
      previewProjectId = task?.projectId;
      const auth = await this.socketAuth(req, url, task?.projectId);
      stillAllowed = async () => {
        const current = task && await this.socketAuth(req, url, task.projectId);
        return !!current && await this.sessionMay(current, 'task:review:execute', task!.projectId, taskId);
      };
      if (!task || !auth || !(await this.authz.check(auth.apiToken, 'task:review:execute', { projectId: task.projectId, taskId })).ok) {
        browser.close(4403, 'forbidden'); return;
      }
      const query = new URLSearchParams(url.searchParams); query.delete('token');
      requestPath = `${taskMatch[3] ?? '/'}${query.size ? `?${query}` : ''}`;
    } else {
      const preview = await this.previewTarget(req, url);
      const lease = preview?.lease;
      stillAllowed = async () => {
        const current = await this.deps.store.previewLease(lease!.id);
        if (!current || current.revokedAt || current.expiresAt <= Date.now()) return false;
        if (((await this.deps.store.currentWorld(current.worldId))?.generation ?? 1) !== current.generation) return false;
        if (current.tokenHash) return true;
        const session = await this.auth(req, current.projectId, current.organizationId);
        return !!session && await this.sessionMay(session, 'task:read', current.projectId, current.taskId);
      };
      if (!lease || lease.revokedAt || lease.expiresAt <= Date.now()) { browser.close(4404, 'preview expired'); return; }
      previewProjectId = lease.projectId;
      if (!preview!.ownHost && configuredPreviewOrigin()) { browser.close(4404, 'preview expired'); return; }
      const current = (await this.deps.store.currentWorld(lease.worldId));
      if (!current || (current.generation ?? 1) !== lease.generation) { browser.close(4410, 'world changed'); return; }
      if (lease.tokenHash) {
        const queryToken = url.searchParams.get('token') ?? '';
        const cookieToken = previewCookieValue(typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined, lease.id);
        if (!previewTokenMatches(lease.tokenHash, queryToken || cookieToken)) {
          browser.close(4401, 'invalid token'); return;
        }
      } else {
        const auth = await this.auth(req, lease.projectId, lease.organizationId);
        if (!auth || !(await this.authz.check(auth.apiToken, 'task:read', { projectId: lease.projectId, taskId: lease.taskId })).ok) {
          browser.close(4401, 'unauthorized'); return;
        }
      }
      taskId = lease.taskId;
      port = lease.port;
      const query = new URLSearchParams(url.searchParams); query.delete('token');
      requestPath = `${preview!.appPath}${query.size ? `?${query}` : ''}`;
    }
    const task = (await this.deps.store.getTask(taskId));
    const handle = worldHandleForView(task?.lastView, taskId, task ? (await this.deps.store.effectiveProjectConfig(task.projectId)) : undefined);
    if (!handle) { browser.close(4404, 'world unavailable'); return; }
    const access = this.deps.worldAccess ? await this.deps.worldAccess.open(taskId, handle) : undefined;
    lifetime.add(() => access?.release());
    if (lifetime.closed) return;
    const world = access?.world ?? await this.deps.worlds.open(handle);
    if (!world.previewSocketTarget) { lifetime.close(); browser.close(4400, 'provider has no WebSocket previews'); return; }
    let target: Awaited<ReturnType<NonNullable<typeof world.previewSocketTarget>>>;
    try { target = await world.previewSocketTarget(port, requestPath); }
    catch { lifetime.close(); browser.close(1011, 'preview upstream unavailable'); return; }
    if (lifetime.closed) return;
    const protocols = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map((value) => value.trim()).filter(Boolean);
    const upstream = new WebSocketClient(target.url, protocols, { headers: target.headers });
    const pending: Array<{ data: import('ws').RawData; binary: boolean }> = [];
    browser.on('message', (data, binary) => {
      if (browser.readyState !== WebSocketClient.OPEN) return;
      if (upstream.readyState === WebSocketClient.OPEN) upstream.send(data, { binary });
      else if (upstream.readyState === WebSocketClient.CONNECTING && pending.length < 100) pending.push({ data, binary });
    });
    const release = () => lifetime.close();
    browser.on('close', (code, reason) => {
      release();
      if (upstream.readyState === WebSocketClient.CONNECTING) upstream.terminate();
      else if (upstream.readyState === WebSocketClient.OPEN) upstream.close(code || 1000, reason.toString());
    });
    browser.on('error', () => { release(); upstream.terminate(); });
    upstream.on('open', () => {
      for (const message of pending.splice(0)) upstream.send(message.data, { binary: message.binary });
    });
    upstream.on('message', (data, binary) => { if (browser.readyState === browser.OPEN) browser.send(data, { binary }); });
    upstream.on('close', (code, reason) => { release(); if (browser.readyState === browser.OPEN) browser.close(code || 1000, reason.toString()); });
    upstream.on('error', () => { release(); if (browser.readyState === browser.OPEN) browser.close(1011, 'preview upstream failed'); });
    lifetime.add(() => { if (upstream.readyState !== WebSocketClient.CLOSED) upstream.terminate(); });
    keepAuthorized(browser, lifetime, stillAllowed, { relevant: await this.socketRelevance(await this.socketAuth(req, url, previewProjectId), previewProjectId) });
  }

  /**
   * Which authority changes a long-lived socket must decide again for: those
   * touching its principal (and their teams and organizations), its token
   * (and the token's ancestors and delegations), or the project it acts in.
   * A revoked preview lease, a profile edit or any write the Store does not
   * recognise touches every socket. When what it stands on cannot be read,
   * every change is relevant.
   */
  private async socketRelevance(session: Session | undefined, projectId?: string): Promise<(change: AuthorityChange) => boolean> {
    try {
      const organizationId = projectId ? await this.deps.store.projectOrganizationAsync(projectId) : undefined;
      const dependencies = session ? await this.deps.tokens.dependencies(session.apiToken) : undefined;
      const principals = new Set(dependencies?.principals);
      if (session?.userId) {
        const reach = await this.deps.store.personReachAsync(session.userId);
        for (const principal of [`user:${session.userId}`, ...reach.teams.map((id) => `team:${id}`), ...reach.memberOf.map((id) => `organization:${id}`)])
          principals.add(principal);
      }
      const subject: AuthoritySubject = { principals, tokens: dependencies?.tokens, delegations: dependencies?.delegations,
        projects: new Set([...(projectId ? [projectId] : []), ...(dependencies?.projects ?? [])]),
        organizations: new Set([...(organizationId ? [organizationId] : []), ...(dependencies?.organizations ?? [])]) };
      return (change) => affects(change, subject);
    } catch { return () => true; }
  }

  /**
   * May a socket's session still do `capability`? A person is decided from
   * their current grants (with the account-closed and SSO checks), as their
   * event stream is: their socket token is minted for ten minutes, so it
   * would see a narrowed grant late and close a still-authorized session
   * once it expired. Decisions are shared for a second, so a pass over many
   * sockets of one person costs one lookup. Anything else is its token.
   */
  private async sessionMay(session: Session, capability: Capability, projectId: string | undefined, taskId: string): Promise<boolean> {
    if (!session.userId || !this.deps.authorization || !projectId)
      return (await this.authz.check(session.apiToken, capability, { projectId, taskId })).ok;
    const userId = session.userId;
    // Shared: what the person may do in the project. Per call: the task.
    const caps = await this.personCapabilities(session, projectId);
    if (!caps) return false;
    if (['task:edit', 'task:review:execute'].includes(capability) && await this.deps.store.kvGet(`project-transfer-history:${taskId}`))
      return false; // as tokens.check: history from before a project move
    if (allows(caps, capability)) return true;
    // `task:manage-own` covers the tasks this person created, and their sub-tasks.
    if (!OWN_TASK_CAPABILITIES.has(capability) || !allows(caps, 'task:manage-own')) return false;
    for (let id: string | undefined = taskId, seen = new Set<string>(); id && !seen.has(id);) {
      seen.add(id);
      const record = await this.deps.store.taskMetadataAsync(id);
      if (record?.createdBy?.kind === 'user' && record.createdBy.userId === userId) return true;
      id = record?.parentTaskId;
    }
    return false;
  }

  /** A person's capabilities in a project, or undefined when their account is
   * closed or SSO no longer admits them; shared across their sockets for a
   * second, until a change touches the person or the project. */
  private personCapabilities(session: Session, projectId: string): Promise<Capability[] | undefined> {
    const userId = session.userId!, email = session.email;
    const key = `${userId}\0${session.appGrant?.id ?? ''}\0${projectId}`;
    const now = Date.now();
    const cached = this.personDecisions.get(key);
    if (cached && cached.until > now && !changedSince(cached.seq, cached.subject)) return cached.caps;
    if (this.personDecisions.size > 1024) this.personDecisions.clear();
    const seq = authoritySeq();
    const subject = { principals: new Set([`user:${userId}`]), projects: new Set([projectId]), organizations: new Set<string>() };
    const caps = (async () => {
      if (await this.deps.store.kvGet(`account-closed:${userId}`)) return undefined;
      const organizationId = await this.deps.store.projectOrganizationAsync(projectId);
      if (organizationId) subject.organizations.add(organizationId);
      if (organizationId && !(await this.ssoAdmits(userId, email, organizationId))) return undefined;
      if (session.appGrant && !(await this.appGrants.live(session.appGrant.id, userId))) return undefined;
      return this.personCaps(session, projectId, organizationId);
    })();
    caps.catch(() => this.personDecisions.delete(key));
    this.personDecisions.set(key, { caps, until: now + 1_000, seq, subject });
    return caps;
  }

  /** Is the session a ticket was issued for still signed in? A browser
   * session can sign out, a local password session log out or expire. */
  private async sessionLive(session: Session): Promise<boolean> {
    if (session.identitySessionId && session.userId) return this.deps.tokens.identitySessionLive(session.identitySessionId, session.userId);
    // Passwordless local mode shares one session with no sign-in to protect:
    // its 12-hour expiry would only cut a shell off minutes after attaching.
    if ([...this.sessions.values()].includes(session))
      return (!this.deps.password && !this.deps.identity) || (session.expiresAt ?? Infinity) > Date.now();
    return !!(await this.deps.tokens.verify(session.apiToken)); // an API token: until it is revoked or expires
  }

  /** SCIM 2.0 provisioning boundary. A tenant-scoped bearer token is stored only
   * as a hash; deprovisioning removes every org/team/project grant and revokes
   * browser + platform sessions without deleting an identity used by another org. */
  private async scim(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    const match = url.pathname.match(/^\/scim\/v2\/([^/]+)\/(Users|Groups)(?:\/([^/]+))?$/);
    if (!match || !this.deps.identity) return this.scimJson(res, 404, { detail: 'resource not found' });
    const organizationId = decodeURIComponent(match[1]!);
    const token = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    if (!(await this.deps.store.verifyScimToken(organizationId, token))) return this.scimJson(res, 401, { detail: 'invalid bearer token' });
    const resource = match[2]!;
    const id = match[3] ? decodeURIComponent(match[3]) : undefined;
    const method = req.method ?? 'GET';
    try {
      const body = method === 'GET' || method === 'DELETE' ? {} : await this.body(req);
      if (resource === 'Users') {
        if (method === 'GET' && id) {
          const user = (await this.deps.identity.listUsers()).find((candidate) => candidate.id === id);
          if (!user || !(await this.deps.store.organizationMembership(organizationId, id))) return this.scimJson(res, 404, { detail: 'user not found' });
          return this.scimJson(res, 200, scimUser(user));
        }
        if (method === 'GET') {
          const filter = url.searchParams.get('filter')?.match(/^userName\s+eq\s+"([^"]+)"$/i)?.[1]?.toLowerCase();
          const members = new Set((await this.deps.store.listOrganizationMemberships(organizationId)).map((member) => member.userId));
          const users = (await this.deps.identity.listUsers()).filter((user) => members.has(user.id) && (!filter || user.email.toLowerCase() === filter));
          return this.scimJson(res, 200, scimList(users.map((user) => scimUser(user))));
        }
        if (method === 'POST') {
          const email = String(body.userName ?? body.emails?.find((entry: any) => entry.primary)?.value ?? '').trim().toLowerCase();
          if (!email) return this.scimJson(res, 400, { detail: 'userName is required' });
          let user = (await this.deps.identity.listUsers()).find((candidate) => candidate.email.toLowerCase() === email);
          if (!user) user = await this.deps.identity.createUser({ name: String(body.displayName ?? body.name?.formatted ?? email.split('@')[0]),
            email, password: crypto.randomBytes(24).toString('base64url') });
          (await this.deps.store.setOrganizationMembership(organizationId, user.id, 'member'));
          (await this.deps.authorization?.grant('system:scim', { principalId: `user:${user.id}`,
            scopeKey: `organization:${organizationId}`, profileId: 'developer',
            capabilities: ['organization:read', 'organization:member:read', 'team:read', 'repository:read', 'inbox:*'] }));
          void this.deps.subscriptions?.syncSeats(organizationId).catch(() => undefined);
          return this.scimJson(res, 201, scimUser(user));
        }
        if ((method === 'PATCH' || method === 'PUT') && id) {
          // An IdP administers its own organization's users only; `revokeUserSessions`
          // is installation-wide, so membership is checked before either branch.
          if (!(await this.deps.store.organizationMembership(organizationId, id))) return this.scimJson(res, 404, { detail: 'user not found' });
          const activeOperation = body.Operations?.find((operation: any) => String(operation.path ?? '').toLowerCase() === 'active');
          const active = activeOperation ? activeOperation.value !== false : body.active !== false;
          if (!active) {
            (await this.deps.store.deprovisionOrganizationUser(organizationId, id));
            (await this.deps.identity.revokeUserSessions(id));
          }
          void this.deps.subscriptions?.syncSeats(organizationId).catch(() => undefined);
          const user = (await this.deps.identity.listUsers()).find((candidate) => candidate.id === id);
          return this.scimJson(res, 200, user ? scimUser(user, active) : { id, active });
        }
        if (method === 'DELETE' && id) {
          if (!(await this.deps.store.organizationMembership(organizationId, id))) return this.scimJson(res, 404, { detail: 'user not found' });
          (await this.deps.store.deprovisionOrganizationUser(organizationId, id));
          (await this.deps.identity.revokeUserSessions(id));
          void this.deps.subscriptions?.syncSeats(organizationId).catch(() => undefined);
          res.writeHead(204); return void res.end();
        }
      }
      if (resource === 'Groups') {
        if (method === 'GET' && id) {
          const team = (await this.deps.store.getTeam(id));
          if (!team || team.organizationId !== organizationId) return this.scimJson(res, 404, { detail: 'group not found' });
          return this.scimJson(res, 200, scimGroup(team, (await this.deps.store.listTeamMemberships(team.id))));
        }
        if (method === 'GET') return this.scimJson(res, 200, scimList((await __asyncCollections.map((await this.deps.store.listTeams(organizationId)), async (team) => scimGroup(team, (await this.deps.store.listTeamMemberships(team.id)))))));
        if (method === 'POST') {
          const team = (await this.deps.store.createTeam({ organizationId, name: String(body.displayName ?? 'Team') }));
          for (const member of body.members ?? []) if ((await this.deps.store.organizationMembership(organizationId, String(member.value))))
            (await this.deps.store.setTeamMembership(team.id, String(member.value)));
          return this.scimJson(res, 201, scimGroup(team, (await this.deps.store.listTeamMemberships(team.id))));
        }
        if ((method === 'PUT' || method === 'PATCH') && id) {
          const team = (await this.deps.store.getTeam(id));
          if (!team || team.organizationId !== organizationId) return this.scimJson(res, 404, { detail: 'group not found' });
          const members = body.members ?? body.Operations?.find((operation: any) => String(operation.path ?? '').toLowerCase() === 'members')?.value;
          if (Array.isArray(members)) {
            (await this.deps.store.db.prepare('DELETE FROM team_memberships WHERE teamId=?').run(team.id));
            for (const member of members) if ((await this.deps.store.organizationMembership(organizationId, String(member.value))))
              (await this.deps.store.setTeamMembership(team.id, String(member.value)));
          }
          return this.scimJson(res, 200, scimGroup(team, (await this.deps.store.listTeamMemberships(team.id))));
        }
      }
      return this.scimJson(res, 405, { detail: 'method not supported' });
    } catch (error) {
      return this.scimJson(res, /owner/i.test(String((error as Error)?.message)) ? 409 : 400,
        { detail: error instanceof Error ? error.message : String(error) });
    }
  }

  private scimJson(res: http.ServerResponse, status: number, body: unknown) {
    const value = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/scim+json', 'content-length': String(Buffer.byteLength(value)) });
    res.end(value);
  }

  // ── helpers ──
  /** External deletion and tenant transfer must never overlap. A deletion fence
   * survives a gateway crash; retrying that same idempotent deletion replaces
   * it. It cannot expire underneath an outstanding provider delete request. */
  private async withDeletionFence<T>(projectIds: string[], organizationId: string | undefined, work: (projectIds: string[]) => Promise<T>): Promise<T> {
    const store = this.deps.store;
    const value = JSON.stringify({ id: crypto.randomUUID(), kind: 'delete', expiresAt: Number.MAX_SAFE_INTEGER });
    const keys = await store.transaction(async () => {
      // Built per attempt: a re-run transaction starts over.
      const keys: string[] = [];
      if (organizationId) {
        if (store.db.dialect === 'postgres') await store.db.prepare('SELECT id FROM organizations WHERE id=? FOR UPDATE').get(organizationId);
        projectIds = (await store.listProjects()).filter(p => p.organizationId === organizationId).map(p => p.id);
        keys.push(`organization-deleting:${organizationId}`);
      }
      keys.push(...projectIds.map(id => `project-transfer-lock:${id}`));
      for (const id of [...projectIds].sort()) {
        if (store.db.dialect === 'postgres') await store.db.prepare('SELECT id FROM projects WHERE id=? FOR UPDATE').get(id);
        const current = JSON.parse((await store.kvGet(`project-transfer-lock:${id}`)) ?? '{}');
        if (current.kind !== 'delete' && current.expiresAt > Date.now())
          throw new ProjectTransferError('A project move is in progress. Retry deletion when it finishes.');
      }
      for (const key of keys) await store.kvSet(key, value);
      return keys;
    });
    try { return await work(projectIds); }
    finally { for (const key of keys) await store.db.prepare('DELETE FROM kv WHERE k=? AND v=?').run(key, value); }
  }

  private async removeProjectExternalResources(projectId: string, reason: string) {
    const project = (await this.deps.store.getProject(projectId));
    if (!project) throw new Error('project not found');
    for (const card of (await this.deps.store.listCards(projectId, project.organizationId))
      .filter((candidate) => candidate.scope === 'project' && candidate.scopeId === projectId
        && candidate.status !== 'canceled')) {
      const provider = this.deps.paymentRegistry?.forCard(card)
        ?? (card.provider === this.deps.payments?.name ? this.deps.payments : undefined);
      if (!provider) throw new Error(`payment provider "${card.provider}" is unavailable; cannot safely revoke ${card.label}`);
      await provider.revoke(card.id);
    }
    const resources = (await this.deps.store.projectResources(projectId));
    for (const task of (await this.deps.store.listTasks(projectId))) {
      try { await this.deps.client.workflow.getHandle(task.id).terminate(reason); }
      catch (error) { if (!isWorkflowGone(error)) throw error; }
    }
    // Finalize billing before metadata disappears. Queued leases produce zero
    // usage; active leases keep the elapsed provider cost in the org ledger.
    for (const lease of resources.leases) {
      if (this.deps.runners) (await this.deps.runners.release(lease.id, lease.provider));
      else (await this.deps.store.releaseWorldLease(lease.id));
    }
    for (const ref of resources.worlds) {
      const handle = ref as import('../world/types.js').WorldHandle;
      const provider = this.deps.worlds.get(handle.kind);
      try {
        // Delete at the provider, never through the world: opening wakes a
        // parked VM (or resumes a sandbox) only to delete it, and fails for
        // one whose machine is already gone. Not through the registry either:
        // its recovery would restore a checkpoint just to destroy it.
        if (provider.destroy) await provider.destroy(handle);
        else await (await provider.open(handle)).destroy();
      } catch (error) {
        if (isWorldGone(error)) continue;
        // The lifecycle sweep's orphan reaper deletes a sandbox whose task no
        // longer exists, so one the provider can't delete now must not leave
        // the project half-deleted with its tasks already stopped (#737, #747).
        if (!provider.listSandboxes) throw error;
        console.warn(`[project-delete] ${projectId}: ${handle.kind} world ${handle.id} is left to the orphan reaper: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    await this.deps.resources?.deleteProject(projectId);
    if (this.deps.checkpoints) await this.deps.checkpoints.deleteProject(projectId);
    else if ((await this.deps.store.listProjectCheckpoints(projectId)).some(checkpoint => checkpoint.filesystemDelta?.format === 2))
      throw new Error('checkpoint storage is unavailable; project checkpoints were not deleted');
    if (resources.objectKeys.length && !this.deps.objects)
      throw new Error('object store is unavailable; project resources were not fully deleted');
    for (const key of resources.objectKeys) await this.deps.objects!.delete(key);
    // What the project owns of the organization's credentials goes with it:
    // its vault items, its app accounts (signed out at the provider), its tasks' requests.
    const { deleteProjectCredentials } = await import('../autonomy/cleanup.js');
    await deleteProjectCredentials(this.deps.store, this.deps.broker, project.organizationId ?? 'org_personal', projectId,
      { connections: this.connections() });
    return resources;
  }

  /** On a preview origin: the current one or one previews moved away from. */
  private requestIsPreviewOrigin(req: http.IncomingMessage): boolean {
    try {
      const requested = new URL(`http://${String(req.headers.host ?? '').trim()}`);
      return previewOrigins().some((origin) => {
        const base = new URL(origin);
        return (requested.hostname === base.hostname || requested.hostname.endsWith(`.${base.hostname}`))
          && requested.port === base.port;
      });
    } catch { return false; }
  }

  /**
   * A blocked fill/reveal attempt (§5B/§5C) auto-raises the access request (§7)
   * so it surfaces to the human immediately — the agent no longer has to make a
   * separate `request_credential` call after being told `needs_approval`. Only
   * `needs_approval` from a task-agent parks; `denied` is a hard no and never
   * parks, and human callers (no taskId) just get the status back. `park()`
   * dedupes, so repeated attempts collapse onto the one pending request.
   */
  private async autoRaiseCredential(
    vault: VaultItems,
    decision: { status: AccessStatus; reason?: string },
    ctx: { token: string; caps: string[]; taskId?: string; projectId?: string; item: { id: string }; field?: unknown; mode: AccessMode; why?: unknown },
  ): Promise<Record<string, unknown>> {
    const base: Record<string, unknown> = { ...decision, itemId: ctx.item.id };
    if (decision.status !== 'needs_approval' || !ctx.taskId) return base;
    const raised = (await this.requestCredential(ctx.token, vault, {
      taskId: ctx.taskId, projectId: ctx.projectId, caps: ctx.caps,
      itemId: ctx.item.id, field: ctx.field as VaultFieldName | undefined, mode: ctx.mode,
      why: ctx.why != null ? String(ctx.why) : undefined,
    }));
    // Asked again although a person decided an earlier request: say why (indike-org #36).
    const reason = [decision.reason, raised.reason].filter(Boolean).join('; ');
    return raised.requestId ? { ...base, ...(reason ? { reason } : {}), requestId: raised.requestId } : base;
  }

  /**
   * Approve or deny a waiting spend as `caller`. An organization's or a
   * project's card is decided with `payment:write` there; a person's only by
   * its owner — their own session or app grant — or the Avatār they chose
   * for it, never organization authority (wiki features/personal-items §
   * Cards); the asking task's parent may still decline it. `always` (a
   * person's card) lets the asking task's person pay with it from now on.
   */
  private async decideSpend(token: string, caller: ScopedToken, identity: CallerIdentity, request: any,
    decision: 'approve' | 'deny', opts: { always?: boolean } = {}): Promise<{ status: number; body: Record<string, unknown> }> {
    const store = this.deps.store;
    if (!this.deps.paymentRegistry && !this.deps.payments) return { status: 503, body: { error: 'payments are unavailable' } };
    const { BudgetService } = await import('../autonomy/payments.js');
    const budget = new BudgetService(store, this.deps.paymentRegistry ?? this.deps.payments!);
    // Who decides is the paying card's: one made before any card is bound to
    // the card that would pay it when that is a person's, and asks its owner.
    const bound = await budget.bindPersonalCard(request.id);
    if (bound) {
      request = await store.getPaymentSpendRequest(request.id);
      await this.routeToOwner(request, bound);
    }
    const card = await budget.cardFor(request);
    const owner = card?.scope === 'user' ? card.scopeId : undefined;
    // Out of the task's reach now (its owner left): over, whoever asks.
    const gone = card ? await budget.retireUnreachable(request, card) : undefined;
    if (gone) return { status: 200, body: { result: gone, resumed: false } };
    let principal = actorPrincipal(identity.actor);
    // Who decides is the engine's (src/platform/authz/rules/requests.ts), as the request's buttons show it.
    const decider = await this.authz.principalOf(caller, token);
    const judged = await this.authz.authorize(decider, { kind: 'decide-request', type: 'spend', verb: decision,
      organizationId: request.organizationId, request, ...(card ? { card } : {}) } as never);
    await this.authz.shadow('spend.decide', judged, async () => {
      if (owner) {
        const legacyDecider = await personalDecider(store, caller, owner, request.organizationId);
        const decides = legacyDecider === 'owner' || (legacyDecider === 'avatar' && normalizeSharing(card!.sharing).decides === 'avatar');
        const declines = decision === 'deny' && !!caller.taskId && caller.taskId !== '*'
          && (await store.getTask(request.taskId))?.parentTaskId === caller.taskId;
        if (!decides && !declines) return false;
      } else {
        const permission = (await this.authz.check(token, 'payment:write',
          { organizationId: request.organizationId, projectId: request.projectId, taskId: request.taskId }));
        if (!permission.ok) return false;
      }
      return true;
    }, { requestId: request.id, verb: decision });
    if (!judged.allow) return { status: 403, body: { error: await this.authz.refusal(decider, judged) } };
    if (owner) principal = decidingPrincipal(caller);
    const waiting = ['pending_approval', 'needs_funding'].includes(request.status);
    let result;
    try {
      // Either answers a request already decided with its outcome, changing nothing.
      result = decision === 'deny' ? await budget.deny(request.id, principal)
        : await budget.approve(request.id, principal, false, { always: !!owner && opts.always === true });
    } catch (error) {
      if (error instanceof CapabilityError) return { status: 403, body: { error: error.message } };
      throw error;
    }
    if (!waiting) return { status: 200, body: { result, resumed: false, alreadyResolved: true } };
    let resumed = false;
    if (result.status === 'granted') {
      const text = `Payment request ${request.id} is approved and ready. Continue the purchase using the same request.`;
      // The owner of a person's card need not be able to signal the task: tavya tells it.
      resumed = owner ? (await this.deps.api!.resumeAfterCredentialDecision(request.taskId, text)).resumed
        : await this.deps.api!.signalTask(token, request.taskId, 'followUp', text).then(() => true, () => false);
    }
    if (owner) (await this.emitTaskEvent({ taskId: request.taskId, type: 'spend.approval-resolved', ts: Date.now(),
      payload: { requestId: request.id, status: result.status, by: principal, ownerUserId: owner } }));
    // Its buttons are settled now (withSpendResolutions): every open page re-reads.
    await this.emitTaskEvent({ taskId: request.taskId, type: 'review.updated', ts: Date.now(), payload: { requestId: request.id } });
    return { status: 200, body: { result, resumed } };
  }

  /**
   * `POST /api/payments/requests/:id/route`: a spend on a person's card that
   * asks them goes to them — their inbox — and, when the card lets their
   * Avatār decide, to the Avatār they chose (called for them). Called by the
   * asking task's own agent turn once; again, it changes nothing.
   */
  private async routeSpend(caller: ScopedToken, request: any): Promise<{ status: number; body: Record<string, unknown> }> {
    const store = this.deps.store;
    if (caller.taskId !== request.taskId) return { status: 403, body: { error: 'only the asking task routes its spend request' } };
    const card = request.cardId ? (await store.getCard(request.cardId)) as import('../autonomy/payments.js').Card | undefined : undefined;
    if (card?.scope !== 'user' || !card.scopeId || request.status !== 'pending_approval') return { status: 200, body: { routed: false } };
    if (!this.deps.paymentRegistry && !this.deps.payments) return { status: 503, body: { error: 'payments are unavailable' } };
    const { BudgetService } = await import('../autonomy/payments.js');
    // Its owner gone (or the card no longer shared): nobody can approve it.
    const gone = await new BudgetService(store, this.deps.paymentRegistry ?? this.deps.payments!).retireUnreachable(request, card);
    if (gone) return { status: 200, body: { routed: false, status: gone.status, reason: gone.reason } };
    const routed = await this.routeToOwner(request, card);
    return { status: 200, body: routed ? { routed: true, ...routed } : { routed: true, again: true } };
  }

  /** Ask a person's card's owner (their inbox; their Avatār when the card says so), once per request. */
  private async routeToOwner(request: any, card: import('../autonomy/payments.js').Card): Promise<{ audience: string[]; avatarId?: string } | undefined> {
    const key = `spend-routed:${request.id}`;
    if (await this.deps.store.kvGet(key)) return undefined;
    await this.deps.store.kvSet(key, String(Date.now()));
    return this.deps.api!.routePersonalSpend(request, card);
  }

  /**
   * `/api/user/cards[/:id]`: a person's own payment cards (wiki
   * features/personal-items § Cards). They themself (session or CLI) register
   * cards and widen who reaches them; an agent acting for them may list,
   * rename, narrow, lower a cap or remove one. Card details are write-only.
   */
  private async personalCardsRoute(req: http.IncomingMessage, res: http.ServerResponse, method: string,
    identity: CallerIdentity, id: string | undefined) {
    const store = this.deps.store;
    let userId: string;
    try { userId = requireHumanSubject(identity).userId; }
    catch { return this.json(res, 403, { error: 'a person (or an agent acting for one) is required' }); }
    if (!this.deps.paymentRegistry) return this.json(res, 400, { error: 'no payment provider configured' });
    const interactive = identity.actor.kind === 'interactive-human';
    const onlyYou = (what: string) => this.json(res, 403, { error: `Only you can ${what}, from your own session or the CLI; an agent acting for you cannot.` });
    const { PersonalCards } = await import('../autonomy/personal-cards.js');
    const cards = new PersonalCards(store, this.deps.paymentRegistry);
    const audit = (action: string, detail: Record<string, unknown>) => store.appendAudit({ principalId: actorPrincipal(identity.actor), action, detail: { ...detail, owner: userId } });
    const failed = (error: unknown) => this.json(res, error instanceof NotFoundError ? 404 : 400, { error: error instanceof Error ? error.message : String(error) });
    if (!id) {
      if (method === 'GET') return this.json(res, 200, await cards.list(userId));
      if (method !== 'POST') return this.json(res, 405, { error: 'GET or POST /api/user/cards' });
      if (!interactive) return onlyYou('register a card');
      const b = await this.body(req);
      try {
        const card = await cards.register(userId, { label: String(b.label ?? ''), cap: Number(b.cap ?? 0),
          currency: b.currency ? String(b.currency) : undefined, sharing: b.sharing,
          merchantLock: Array.isArray(b.merchantLock) ? b.merchantLock.map(String) : undefined,
          details: b.details ? { number: String(b.details.number ?? ''), cvc: String(b.details.cvc ?? ''),
            expMonth: Number(b.details.expMonth), expYear: Number(b.details.expYear), billing: b.details.billing } : undefined as never });
        await audit('payment.personal-card.created', { cardId: card.id, label: card.label });
        return this.json(res, 200, card);
      } catch (error) { return failed(error); }
    }
    const card = await cards.get(userId, id);
    if (!card) return this.json(res, 404, { error: `no card ${id} of yours` });
    if (method === 'PATCH') {
      const b = await this.body(req);
      try {
        if (!interactive) {
          const next = b.sharing === undefined ? card.sharing! : normalizeSharing(b.sharing, card.sharing);
          const widens = widensSharing(card.sharing!, next)
            ?? (b.cap !== undefined && Number(b.cap) > card.cap ? 'raise its limit' : undefined);
          if (widens) return onlyYou(widens);
        }
        const saved = await cards.update(userId, id, { label: b.label, cap: b.cap, sharing: b.sharing });
        await audit('payment.personal-card.updated', { cardId: id, label: saved.label });
        return this.json(res, 200, saved);
      } catch (error) { return failed(error); }
    }
    if (method === 'DELETE') {
      await cards.remove(userId, id);
      await audit('payment.personal-card.deleted', { cardId: id, label: card.label });
      return this.json(res, 200, { deleted: true });
    }
    return this.json(res, 405, { error: 'PATCH or DELETE /api/user/cards/:id' });
  }

  /**
   * `/api/user/vault/items[/:id[/reveal]]` and `/api/user/personal-avatars`:
   * a person's own vault. Their session or app grant (the CLI) does
   * everything; an agent acting for them may add a private item, rotate or
   * narrow, never widen who reaches one, reveal one or choose their Avatār.
   */
  private async personalVaultRoute(req: http.IncomingMessage, res: http.ServerResponse, method: string, url: URL,
    identity: CallerIdentity, match: RegExpMatchArray | null) {
    const store = this.deps.store;
    let userId: string;
    try { userId = requireHumanSubject(identity).userId; }
    catch { return this.json(res, 403, { error: 'a person (or an agent acting for one) is required' }); }
    const interactive = identity.actor.kind === 'interactive-human';
    const onlyYou = (what: string) => this.json(res, 403, { error: `Only you can ${what}, from your own session or the CLI; an agent acting for you cannot.` });
    if (!match) {
      if (method === 'GET') {
        const organizations = [];
        for (const organizationId of (await store.personReachAsync(userId)).memberOf) {
          const candidates = [];
          for (const project of await store.listOrganizationProjects(organizationId))
            for (const avatar of await store.listAvatars(project.id))
              if (avatar.ownerUserId === userId && !avatar.duties && avatarAllows(avatar, 'decide'))
                candidates.push({ id: avatar.id, name: avatar.name, projectId: avatar.projectId, ...(avatar.num != null ? { num: avatar.num } : {}) });
          const chosen = await personalAvatar(store, userId, organizationId);
          organizations.push({ organizationId, name: (await store.getOrganization(organizationId))?.name ?? organizationId,
            avatarId: chosen?.id ?? null, candidates });
        }
        return this.json(res, 200, { organizations });
      }
      if (method === 'PUT') {
        if (!interactive) return onlyYou('choose who decides for your items');
        const b = await this.body(req);
        if (typeof b.organizationId !== 'string') return this.json(res, 400, { error: 'organizationId required' });
        if (b.avatarId !== null && typeof b.avatarId !== 'string') return this.json(res, 400, { error: 'avatarId must be an Avatār task id or null' });
        await setPersonalAvatar(store, userId, b.organizationId, b.avatarId);
        return this.json(res, 200, { organizationId: b.organizationId, avatarId: b.avatarId });
      }
      return this.json(res, 405, { error: 'GET or PUT /api/user/personal-avatars' });
    }
    if (!this.deps.broker) return this.json(res, 400, { error: 'no credential broker configured' });
    const vault = VaultItems.personal(store, this.deps.broker, userId);
    const [, id, reveal] = match;
    if (!id) {
      if (method === 'GET') return this.json(res, 200, await Promise.all((await vault.list()).map(async (item) => {
        // Whose tasks use it without asking, by name.
        const people = Object.keys(item.sharing?.people ?? {});
        return people.length ? { ...item, peopleNames: Object.fromEntries(await Promise.all(people.map(async (id) =>
          [id, (await store.userDisplayName(id)) ?? 'a former member'] as const))) } : item;
      })));
      if (method !== 'POST') return this.json(res, 405, { error: 'GET or POST /api/user/vault/items' });
      const b = await this.body(req);
      const prior = b.id ? await vault.get(String(b.id)) : undefined;
      if (b.id && !prior) return this.json(res, 404, { error: `no personal vault item ${b.id}` });
      const domains = Array.isArray(b.domains) ? b.domains.map(String) : typeof b.domains === 'string' ? b.domains.split(/[,\s]+/).filter(Boolean) : undefined;
      const sharing = normalizeSharing(b.sharing ?? (prior || interactive ? undefined : { visibility: 'private' }), prior?.sharing ?? DEFAULT_SHARING);
      if (!interactive) {
        // An agent acting for the person may add a private item, update one, or narrow it; never widen.
        // Nor add one from their password manager: it would read a secret it never knew, asking nobody.
        if (b.reference !== undefined) return onlyYou('add an item from your password manager');
        const widens = prior ? widensSharing(prior.sharing!, sharing) ?? weakensProtection(prior, { policy: b.policy, domains })
          : sharing.visibility === 'organization' || sharing.people || sharing.decides !== 'me' ? 'share it'
          : loosensPolicy({ use: 'auto', reveal: 'ask' }, b.policy) ? 'loosen its policy' : undefined;
        if (widens) return onlyYou(widens);
      }
      const saved = await vault.save({
        id: prior?.id, type: b.type === undefined ? undefined : vaultItemType(b.type), label: b.label === undefined ? undefined : String(b.label),
        domains, username: b.username !== undefined ? String(b.username) : undefined,
        tags: Array.isArray(b.tags) ? b.tags.map(String) : undefined, envVar: b.envVar !== undefined ? String(b.envVar) : undefined,
        policy: b.policy, sharing, secrets: b.secrets, provenance: { source: 'manual' },
        ...(b.reference !== undefined ? { reference: b.reference } : {}),
      });
      (await store.appendAudit({ principalId: actorPrincipal(identity.actor), action: prior ? 'vault.personal.updated' : 'vault.personal.created',
        detail: { itemId: saved.id, label: saved.label, owner: userId } }));
      return this.json(res, 200, saved);
    }
    const item = await vault.get(id);
    if (!item) return this.json(res, 404, { error: `no personal vault item ${id}` });
    if (reveal) {
      if (method !== 'POST') return this.json(res, 405, { error: 'POST /api/user/vault/items/:id/reveal' });
      if (!interactive) return onlyYou('reveal your items');
      const b = await this.body(req);
      const field = String(b.field ?? ({ login: 'password', 'api-key': 'secret', 'ssh-key': 'privateKey', env: 'env', passkey: 'passkey', session: 'session', note: 'note' } as Record<string, string>)[item.type]) as VaultFieldName;
      if (!item.fields.includes(field)) return this.json(res, 400, { error: `item "${item.label}" has no stored ${field}` });
      const value = await vault.resolveField(item, field, { principal: `user:${userId}`, mode: 'reveal' });
      res.setHeader('cache-control', 'private, no-store');
      return this.json(res, 200, { itemId: item.id, field, value });
    }
    if (method !== 'DELETE') return this.json(res, 405, { error: 'DELETE /api/user/vault/items/:id' });
    await vault.delete(item.id);
    (await store.appendAudit({ principalId: actorPrincipal(identity.actor), action: 'vault.personal.deleted', detail: { itemId: item.id, label: item.label, owner: userId } }));
    return this.json(res, 200, { deleted: true });
  }

  /**
   * `GET /api/user/connections` and `PATCH /api/user/connections/:id`: a
   * person's own app accounts in every organization they belong to (Profile →
   * Personal), and who reaches each (wiki features/personal-items § App
   * connections). Each stays connected within its organization. An agent
   * acting for the person may narrow one, never widen it.
   */
  private async personalConnectionsRoute(req: http.IncomingMessage, res: http.ServerResponse, method: string,
    identity: CallerIdentity, id: string | undefined) {
    const store = this.deps.store;
    const service = this.connections();
    if (!service) return this.json(res, 503, { error: 'Connection storage is unavailable' });
    let userId: string;
    try { userId = requireHumanSubject(identity).userId; }
    catch { return this.json(res, 403, { error: 'a person (or an agent acting for one) is required' }); }
    const memberOf = new Set((await store.personReachAsync(userId)).memberOf);
    const names = async (people: Record<string, unknown> | undefined) => Object.fromEntries(await Promise.all(Object.keys(people ?? {})
      .map(async (person) => [person, (await store.userDisplayName(person)) ?? 'a former member'] as const)));
    const shown = async (c: Awaited<ReturnType<ServiceConnections['personalAccounts']>>[number]) => ({
      id: c.id, label: c.label, toolkit: c.toolkit, ...(c.mcp ? { mcp: { type: c.mcp.type, url: c.mcp.url } } : {}), status: c.status,
      organizationId: c.organizationId, organizationName: (await store.getOrganization(c.organizationId))?.name ?? c.organizationId,
      projectIds: c.projectIds, sharing: c.sharing, createdAt: c.createdAt,
      ...(Object.keys(c.sharing.people ?? {}).length ? { peopleNames: await names(c.sharing.people) } : {}) });
    const mine = (await service.personalAccounts(userId)).filter((c) => memberOf.has(c.organizationId));
    if (!id) {
      if (method !== 'GET') return this.json(res, 405, { error: 'GET /api/user/connections' });
      return this.json(res, 200, await Promise.all(mine.map(shown)));
    }
    if (method !== 'PATCH') return this.json(res, 405, { error: 'PATCH /api/user/connections/:id {sharing}' });
    const prior = mine.find((c) => c.id === id);
    if (!prior) return this.json(res, 404, { error: `no app account ${id} of yours` });
    const b = await this.body(req);
    let sharing;
    try { sharing = normalizeSharing(b.sharing, prior.sharing); }
    catch (error) { return this.json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
    const widens = widensSharing(prior.sharing, sharing);
    if (widens && identity.actor.kind !== 'interactive-human')
      return this.json(res, 403, { error: `Only you can ${widens}, from your own session or the CLI; an agent acting for you cannot.` });
    await service.setSharing(prior.organizationId, id, userId, sharing);
    return this.json(res, 200, await shown((await service.personalAccounts(userId)).find((c) => c.id === id)!));
  }

  /** Whose an app account is, as an agent is told: a project's or a person's
   * (`you` when it is the task's own person's); none for a request or a paid tool. */
  private async connectionOwnerView(c: Pick<ServiceConnection, 'ownerId' | 'ownerProjectId'>, taskId: string): Promise<OwnerView | undefined> {
    if (!c.ownerId && !c.ownerProjectId) return undefined;
    return this.vaultOwnerView({ ownerUserId: c.ownerId, ownerProjectId: c.ownerProjectId } as VaultItem, taskId);
  }
  /** What a task's agent is told of a connection record: another task's record
   * says nothing of that task, and a person's account (or a grant of one) that
   * is not the task's own person's says nothing of its sharing, the projects it
   * is shared with or who allowed it. */
  private async connectionForTask<V extends object>(c: Pick<ServiceConnection, 'taskId' | 'ownerId'>, view: V, taskId: string): Promise<Partial<V>> {
    const out = { ...view } as Record<string, unknown>;
    if (c.taskId !== taskId) for (const key of ['why', 'taskId', 'role', 'via', 'audience', 'supersedes', 'offers']) delete out[key];
    if (c.ownerId && c.ownerId !== (await this.deps.store.taskPersonUserId(taskId))) for (const key of ['sharing', 'projectIds', 'grantedBy']) delete out[key];
    return out as Partial<V>;
  }
  /** "Abhimanyu", "Abhimanyu and Jane": the owners of the accounts a request asks for. */
  private async offeredText(c: Pick<ServiceConnection, 'offers'>): Promise<string> {
    const names = await Promise.all((await offeredOwners(this.deps.store, c)).map(async (id) => (await this.deps.store.userDisplayName(id)) ?? 'a member'));
    return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0] ?? 'Its owner';
  }
  /** The accounts of `userId` a request asks for. */
  private async offersOf(org: string, c: Pick<ServiceConnection, 'offers'>, userId: string): Promise<string[]> {
    const service = this.connections();
    const mine: string[] = [];
    for (const id of c.offers ?? []) if ((await service?.get(org, id).catch(() => undefined))?.ownerId === userId) mine.push(id);
    return mine;
  }

  /**
   * `/api/user/password-managers[/:id[/items]]`: the password managers a
   * person linked (password-managers.ts). Linking hands tavya a token to their
   * vault, so only they do it (their session or the CLI); an agent acting for
   * them may list, browse (metadata only) and unlink.
   */
  private async personalManagersRoute(req: http.IncomingMessage, res: http.ServerResponse, method: string, url: URL,
    identity: CallerIdentity, match: RegExpMatchArray) {
    const store = this.deps.store;
    let userId: string;
    try { userId = requireHumanSubject(identity).userId; }
    catch { return this.json(res, 403, { error: 'a person (or an agent acting for one) is required' }); }
    if (!this.deps.broker) return this.json(res, 400, { error: 'no credential broker configured' });
    const principal = actorPrincipal(identity.actor);
    const [, managerId, items] = match;
    if (!managerId) {
      if (method === 'GET') return this.json(res, 200, (await listManagers(store, { userId })).map(managerView));
      if (method !== 'POST') return this.json(res, 405, { error: 'GET or POST /api/user/password-managers' });
      if (identity.actor.kind !== 'interactive-human')
        return this.json(res, 403, { error: 'Only you can link a password manager, from your own session or the CLI; an agent acting for you cannot.' });
      const b = await this.body(req);
      const link = await linkManager(store, this.deps.broker, { kind: b.kind, label: b.label, token: b.token, bitwarden: b.bitwarden, principal, owner: { userId } });
      return this.json(res, 200, managerView(link));
    }
    const link = await getManager(store, managerId);
    if (!link || link.ownerUserId !== userId) return this.json(res, 404, { error: `no password manager ${managerId} of yours` });
    if (items) {
      if (method !== 'GET') return this.json(res, 405, { error: 'GET /api/user/password-managers/:id/items' });
      return this.json(res, 200, await browseManager(this.deps.broker, link, url.searchParams.get('query') ?? '', Number(url.searchParams.get('limit')) || undefined));
    }
    if (method !== 'DELETE') return this.json(res, 405, { error: 'DELETE /api/user/password-managers/:id' });
    const removedItems = await VaultItems.personal(store, this.deps.broker, userId).deleteReferencesTo(link.id);
    await unlinkManager(store, this.deps.broker, link, principal);
    return this.json(res, 200, { deleted: true, removedItems });
  }

  /** Whose a vault item is, as an agent (and the console) is told:
   * the organization's, a project's (by name), or a person's (by name; `you`
   * when it is the task's own person's). Never anything secret. */
  private async vaultOwnerView(item: VaultItem, taskId?: string): Promise<OwnerView> {
    const store = this.deps.store;
    if (item.ownerUserId) {
      const person = taskId ? await store.taskPersonUserId(taskId) : undefined;
      return { kind: 'person', userId: item.ownerUserId, name: (await store.userDisplayName(item.ownerUserId)) ?? 'a member',
        ...(person === item.ownerUserId ? { you: true as const } : {}) };
    }
    if (item.ownerProjectId) return { kind: 'project', projectId: item.ownerProjectId, name: (await store.getProject(item.ownerProjectId))?.name ?? item.ownerProjectId };
    return { kind: 'organization' };
  }

  /** Every credential request an agent raises: a sub-task's comes through its
   * parent, whose agent is told (src/platform/sub-task-asks.ts). */
  private async requestCredential(token: string, vault: VaultItems, args: Parameters<VaultItems['request']>[0] & { taskId: string }) {
    const { raised, ...decision } = (await vault.request({ ...args, via: await this.deps.api.viaParent(args.taskId) }));
    if (raised?.via) {
      const item = raised.itemId ? await vault.get(raised.itemId) : undefined;
      await this.deps.api.tellParentOf(args.taskId, { credential: raised, label: item?.label ?? raised.domain ?? raised.name ?? 'credential' });
    }
    // An autonomous project's Avatār decides it when it may (wiki features/autonomy).
    // Best effort: people are told of the request either way, so a failure to call
    // the Avatār in never refuses the agent's request.
    if (raised && typeof this.deps.api?.routeCredentialRequest === 'function')
      await this.deps.api.routeCredentialRequest(token, raised).catch((error: unknown) =>
        console.warn(`[autonomy] could not route credential request ${raised.id} to the Avatār:`, error instanceof Error ? error.message : error));
    return decision;
  }

  /**
   * Type a resolved secret into the agent's browser (§5B). For a LOCAL world the
   * gateway drives CDP directly (agent + gateway share the host). For a REMOTE
   * world the browser lives in the sandbox with no private path from the host,
   * so the fill runs INSIDE the world via `world.exec`, the secret handed over
   * stdin (never argv/env/a file). The agent still controls its browser. Either way
   * the live page origin is re-verified against the item's domains before typing.
   * The browser is always the calling task's own, never one the agent names
   * (AU-14): its world's, or on the host the one its agent launched.
   */
  private async fillCredential(callerTaskId: string | undefined, args: {
    selector: string; expectDomains?: string[]; resolveText: () => string | Promise<string>;
  }): Promise<string> {
    const handle = await this.taskWorldHandle(callerTaskId);
    if (handle && this.agentRunsInWorld(handle)) {
      let access: Awaited<ReturnType<NonNullable<GatewayDeps['worldAccess']>['open']>> | undefined;
      try {
        access = this.deps.worldAccess ? await this.deps.worldAccess.open(callerTaskId!, handle) : undefined;
        const world = access?.world ?? await this.deps.worlds.open(handle);
        const { fillInWorld } = await import('../autonomy/world-fill.js');
        return (await fillInWorld(world, { selector: args.selector, expectDomains: args.expectDomains, cdpUrl: WORLD_CDP_URL, resolveText: args.resolveText })).origin;
      } finally {
        await access?.release();
      }
    }
    const { fillViaCdp } = await import('../autonomy/fill.js');
    return (await fillViaCdp({ cdpUrl: localTaskBrowserUrl(callerTaskId), selector: args.selector, resolveText: args.resolveText, expectDomains: args.expectDomains })).origin;
  }

  /** A page session in the task world's browser, holding the world open until it closes. */
  /** How to open a page on the calling task's own browser (AU-12, AU-14): its
   *  world's, relayed over a world terminal, or on this host the one its agent
   *  launched. `what` names the feature in the refusal. */
  private async taskPageOpener(callerTaskId: string | undefined, what: string): Promise<{ open: TaskPageOpener } | { error: string }> {
    const handle = await this.taskWorldHandle(callerTaskId);
    if (!handle) return { error: `${what} run in a task's own browser; call this from a task that has a world` };
    const inWorld = this.agentRunsInWorld(handle);
    if (this.deps.hosted && !inWorld) return { error: `hosted ${what} run in the task's remote world` };
    if (inWorld) return { open: (domains) => this.openTaskWorldPage(callerTaskId!, handle, domains) };
    let browser: string;
    try { browser = localTaskBrowserUrl(callerTaskId); }
    catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
    return { open: async (domains) => (await import('../autonomy/cdp.js')).openPage(browser, { expectDomains: domains }) };
  }

  private async openTaskWorldPage(taskId: string, handle: WorldHandle, expectDomains: string[]) {
    const access = this.deps.worldAccess ? await this.deps.worldAccess.open(taskId, handle) : undefined;
    let released = false;
    const release = async () => { if (!released) { released = true; await access?.release(); } };
    try {
      const world = access?.world ?? await this.deps.worlds.open(handle);
      const { openWorldPage } = await import('../autonomy/world-fill.js');
      return await openWorldPage(world, { expectDomains, cdpUrl: WORLD_CDP_URL, onClose: release });
    } catch (e) {
      await release();
      throw e;
    }
  }

  private async taskWorldHandle(taskId: string | undefined) {
    const task = taskId ? (await this.deps.store.getTask(taskId)) : undefined;
    return task ? worldHandleForView(task.lastView, taskId!, (await this.deps.store.effectiveProjectConfig(task.projectId))) : undefined;
  }

  /** Does the task's agent — and so its browser — run inside its world (a cloud
   *  sandbox or a container) rather than on this host? */
  private agentRunsInWorld(handle: WorldHandle): boolean {
    return handle.kind === 'container' || worldHandleIsRemote(handle) || !!this.deps.worlds.get(handle.kind)?.capabilities?.remote;
  }

  /** `GET /api/tasks/:id/agent-diagnostics`: read from the world only while
   * it runs, by the store and by the provider's control plane (an E2B sandbox
   * pauses by itself at its runtime cap, and connecting would resume it). The
   * access held meanwhile keeps an idle park from stopping it mid-read. */
  private async agentDiagnostics(task: TaskRecord, handle: WorldHandle) {
    const notRunning = (state: string) => Object.assign(new WorldNotRunningError(), { state });
    const release = await this.deps.worlds.holdAccess(handle.id);
    try {
      const state = await this.deps.store.worldState(handle.id);
      const remote = this.deps.worlds.get(handle.kind).capabilities?.remote === true || worldHandleIsRemote(handle);
      if (remote ? state !== 'ready' : state !== undefined && state !== 'ready') throw notRunning(state ?? 'unknown');
      if (remote) {
        const probed = await this.deps.worlds.probe(handle).catch(() => undefined);
        if (probed && probed !== 'ready') throw notRunning(probed);
      } else if (!handle.root || !fs.existsSync(handle.root)) throw notRunning('missing');
      const world = await this.deps.worlds.open(handle, { wake: false });
      const secrets = await this.taskSecrets(task.id).then((loaded) => loaded.refresh()).catch(() => undefined);
      // Who may have worked here: the task, the task whose world a pull
      // request works in, and its pull requests (SPEC §11.1).
      const sharing = [task, ...(task.parentTaskId ? [await this.deps.store.getTask(task.parentTaskId)] : []),
        ...(await this.deps.store.childTasks(task.id)).slice(0, 200)].filter((entry): entry is TaskRecord => !!entry);
      const participants = (entry: TaskRecord) => [...new Set([...AGENT_DIAGNOSTIC_ROLES,
        ...((entry.lastView as TaskView | undefined)?.participants ?? []).map((participant) => participant.key)])];
      return await readAgentDiagnostics(world, { taskId: task.id,
        agents: sharing.flatMap((entry) => participants(entry).map((key) => `${entry.id}:${key}`)),
        ...(secrets ? { scrub: (text: string) => secrets.scrub(text) } : {}) });
    } finally { release(); }
  }

  private workspaceService?: WorkspaceService;
  private workspaces(): WorkspaceService {
    return this.workspaceService ??= new WorkspaceService(this.deps.store, this.deps.resources, this.deps.handoffs);
  }

  private projectFilesService?: ProjectFiles;
  private projectFiles(): ProjectFiles {
    return this.projectFilesService ??= this.deps.projectFiles ?? new ProjectFiles({ store: this.deps.store, workspaces: this.workspaces(),
      resources: this.deps.resources, gitCredential: projectRepositoryCredential(this.deps.store, { hosted: this.deps.hosted, githubApp: this.deps.githubApp }),
      ...(this.deps.checkpoints ? { checkpoints: this.deps.checkpoints } : {}),
      openWorld: async (taskId, handle) => {
        if (this.deps.worldAccess) { const access = await this.deps.worldAccess.open(taskId, handle, { wake: false }); return { world: access.world, release: () => access.release(false) }; }
        return { world: await this.deps.worlds.open(handle, { wake: false }), release: async () => {} };
      } });
  }

  /** The artifact galleries of `projectIds` the caller may read the tasks of, as one, newest first. */
  private async artifactGallery(token: string, projectIds: string[]): Promise<GalleryEntry[]> {
    const galleries = await Promise.all(projectIds.map(async (projectId): Promise<GalleryEntry[]> => {
      if (!(await this.authz.check(token, 'task:read', { projectId })).ok) return [];
      const repository = (await this.authz.check(token, 'repository:read', { projectId })).ok;
      // Files tasks attached for review, and messages people bookmarked (wiki features/bookmarks).
      const [files, messages] = await Promise.all([projectArtifactGallery({ store: this.deps.store, files: this.projectFiles() }, projectId, { repository }),
        projectBookmarkGallery(this.deps.store, projectId)]);
      return [...files, ...messages];
    }));
    return galleries.flat().sort((a, b) => b.at - a.at);
  }

  /** Store secret entries for a project: a stored one at the same place is
   * replaced unless `overwrite` is false (a secret has no older version to go
   * back to); a new value becomes the resource's own secret (AU-40). */
  private async saveSecretEntries(project: import('../domain/types.js').Project, resources: ResourceAttachment[], entries: SecretEntry[],
    repositories: string[], options: { overwrite: boolean; discovered: boolean }): Promise<{ saved: ResourceAttachment[]; kept: string[] }> {
    const saved: ResourceAttachment[] = [];
    const kept: string[] = [];
    const store = this.deps.store, broker = this.deps.broker!;
    for (const entry of entries) {
      const existing = resources.find((resource) => sameSecretDestination(resource, entry, repositories));
      if (existing && !options.overwrite && existing.credentialHandles[0]) { kept.push(existing.name); continue; }
      if (existing) {
        const handle = entry.value ? resourceSecretHandle(existing.id)
          : existing.credentialHandles[0] ?? resourceSecretHandle(existing.id);
        if (entry.value) (await broker.registerHandle(handle, entry.value, organizationScope(project.organizationId!)));
        saved.push((await store.updateResourceAttachment(existing.id, {
          target: entry.target, credentialHandles: [handle], enabled: true,
          ...(entry.value ? { source: withoutVaultProjection(existing.source) } : {}),
        })));
      } else {
        if (!entry.value) continue;
        const id = newId('resource'), handle = `resource:${id}:credential`;
        (await broker.registerHandle(handle, entry.value, organizationScope(project.organizationId!)));
        saved.push((await store.createResourceAttachment({ id, organizationId: project.organizationId!,
          projectId: project.id, name: entry.name, driver: 'secret@1', target: entry.target,
          access: 'read', isolation: 'fork', source: { discovered: options.discovered },
          credentialHandles: [handle], publish: 'discard' })));
      }
    }
    return { saved, kept };
  }

  /** The project's data and secrets as the Files page changes them (FileKeeping). */
  private fileKeeping(principal: () => string): FileKeeping | undefined {
    const resources = this.deps.resources, store = this.deps.store;
    if (!resources || !this.deps.broker) return undefined;
    return {
      version: async (id) => (await store.getResourceAttachment(id))?.currentRevisionId ?? undefined,
      restore: (id, target, maxBytes) => resources.restoreCurrentOnHost(id, target, maxBytes),
      save: async (id, source, base) => {
        const attachment = await store.getResourceAttachment(id);
        if (!attachment) throw new FileNotFoundError('That data is gone.');
        if ((attachment.currentRevisionId ?? undefined) !== base) throw new FileConflictError(`${attachment.name} changed meanwhile: try again.`);
        const revision = await resources.importDirectory(id, source);
        await store.appendAudit({ principalId: principal(), action: 'resource:revision', scopeKey: `project:${attachment.projectId}`,
          detail: { resourceId: id, revisionId: revision.id, via: 'files' } });
      },
      create: async (projectId, place, shape, source) => {
        const project = await store.getProject(projectId);
        if (!project?.organizationId) throw new FileNotFoundError('project not found');
        const taken = new Set((await store.listResourceAttachments(projectId, true)).map((resource) => resource.name));
        const base = path.posix.basename(place.path) || 'data';
        let name = base;
        for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
        const id = newId('resource');
        await store.createResourceAttachment({ id, organizationId: project.organizationId, projectId, name, driver: 'volume@1',
          target: { kind: 'path', path: place.path, repository: place.repository }, access: 'write', isolation: 'fork',
          source: shape === 'file' ? { shape: 'file' } : {}, credentialHandles: [],
          storageLocationId: await resources.storageLocationFor(project.organizationId), publish: 'review' });
        try { await resources.importDirectory(id, source); }
        catch (error) { await store.deleteResourceAttachment(id); throw error; }
        await store.appendAudit({ principalId: principal(), action: 'resource:create', scopeKey: `project:${projectId}`,
          detail: { resourceId: id, driver: 'volume@1', via: 'files' } });
        return name;
      },
      secret: async (projectId, place, source) => {
        const project = await store.getProject(projectId);
        if (!project?.organizationId) throw new FileNotFoundError('project not found');
        const bytes = fs.readFileSync(source);
        const text = bytes.toString('utf8');
        if (bytes.includes(0) || Buffer.from(text, 'utf8').length !== bytes.length) throw new FileAccessError(`${place.path} isn’t text: only text is kept as a secret.`);
        const repositories = await projectRepositoryNames(project, store);
        const entries = secretEntries(dotenvFile(path.posix.basename(place.path))
          ? { env: text, file: place.path, repository: place.repository }
          : { name: `${place.repository}/${place.path}`, value: text, file: place.path, repository: place.repository }, repositories);
        if (!entries.length) throw new FileAccessError(`${place.path} holds no variables.`);
        const existing = (await store.listResourceAttachments(project.id, true)).filter((resource) => resource.driver === 'secret@1' && !stagedResourceCandidate(resource));
        // An upload is explicit: it replaces what is stored there.
        const { saved } = await this.saveSecretEntries(project, existing, entries, repositories, { overwrite: true, discovered: false });
        return saved.map((resource) => resource.name);
      },
    };
  }

  private fileChanges(principal = () => 'system'): ProjectFileChanges {
    return new ProjectFileChanges({ files: this.projectFiles(), keeping: this.fileKeeping(principal),
      gitCredential: projectRepositoryCredential(this.deps.store, { hosted: this.deps.hosted, githubApp: this.deps.githubApp }),
      // Writing wakes a parked world (a person is at work in it); the idle sweep parks it again.
      openWorld: async (taskId, handle) => {
        if (this.deps.worldAccess) { const access = await this.deps.worldAccess.open(taskId, handle); return { world: access.world, release: () => access.release(false) }; }
        return { world: await this.deps.worlds.open(handle), release: async () => {} };
      },
      noteWorldEdit: async (taskId, paths) => { await this.deps.resources?.noteEdited(taskId, paths); },
      afterPush: async (projectId, place) => {
        if (place.role === 'project-wiki') await this.deps.api.followProjectWikiRemote(projectId);
      } });
  }

  /** Bytes staged for a batch of changes, by upload id: one person's, for an hour. */
  private readonly fileUploads = new Map<string, { file: string; projectId: string; principal: string; size: number; timer: NodeJS.Timeout }>();

  /** `POST …/files/uploads`: the request body, streamed to a file on this host. */
  private async stageFileUpload(req: http.IncomingMessage, projectId: string, token: string): Promise<{ upload: string; size: number }> {
    const principal = (await this.deps.tokens.verify(token))?.principal ?? '';
    const own = [...this.fileUploads.values()].filter((upload) => upload.principal === principal);
    if (own.length >= CHANGE_LIMITS.files || own.reduce((sum, upload) => sum + upload.size, 0) > CHANGE_LIMITS.bytes)
      throw Object.assign(new Error('Too many uploads waiting: send the changes that use them first.'), { status: 429 });
    const id = crypto.randomBytes(18).toString('base64url');
    const dir = path.join(os.tmpdir(), 'karmax-file-uploads');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, id);
    let size = 0;
    const sink = fs.createWriteStream(file, { mode: 0o600 });
    // A write still in flight when a cancelled upload destroys the sink fails
    // after we stopped listening; without this listener that is an uncaught
    // error. Errors we wait on reach us through `once` and `sink.errored`.
    sink.on('error', () => {});
    try {
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > CHANGE_LIMITS.file) throw Object.assign(new Error('Files over 512 MB can’t be uploaded here.'), { status: 413 });
        if (sink.errored) throw sink.errored;
        if (!sink.write(chunk)) await once(sink, 'drain');
      }
      if (sink.errored) throw sink.errored;
      sink.end();
      await once(sink, 'finish');
    } catch (error) {
      sink.destroy();
      fs.rmSync(file, { force: true });
      throw error;
    }
    const timer = setTimeout(() => this.dropFileUpload(id), 60 * 60_000);
    timer.unref();
    this.fileUploads.set(id, { file, projectId, principal, size, timer });
    return { upload: id, size };
  }

  private dropFileUpload(id: string): void {
    const upload = this.fileUploads.get(id);
    if (!upload) return;
    clearTimeout(upload.timer);
    this.fileUploads.delete(id);
    fs.rmSync(upload.file, { force: true });
  }

  /** One change of a batch as the request gave it: `write` takes an `upload`
   * id (or `text`), a paste from another view names it (`fromTask`/`fromBranch`/`fromDefault`). */
  private async fileChange(raw: any, projectId: string, session: Session, scratch: string, index: number, used: string[], principal: string)
    : Promise<FileChange | { error: string; status: number }> {
    const op = raw?.op;
    const named = (value: unknown) => typeof value === 'string' && value.trim() ? value : undefined;
    if (op === 'write') {
      const where = named(raw.path);
      if (!where) return { error: 'write needs a path', status: 400 };
      const expect = raw.expect === null ? null : typeof raw.expect === 'string' ? raw.expect : undefined;
      if (raw.keep !== undefined && raw.keep !== 'data' && raw.keep !== 'secret') return { error: 'keep must be data or secret', status: 400 };
      const keeping = { ...(raw.keep ? { keep: raw.keep as 'data' | 'secret' } : {}), ...(raw.keep === 'data' && named(raw.dataFolder) ? { dataFolder: String(raw.dataFolder) } : {}),
        ...(expect !== undefined ? { expect } : {}) };
      if (typeof raw.text === 'string') {
        const source = path.join(scratch, String(index));
        fs.writeFileSync(source, raw.text);
        return { op, path: where, source, ...keeping };
      }
      const upload = typeof raw.upload === 'string' ? this.fileUploads.get(raw.upload) : undefined;
      if (!upload || upload.projectId !== projectId || upload.principal !== principal)
        return { error: 'That upload is gone: upload the file again.', status: 400 };
      used.push(raw.upload);
      return { op, path: where, source: upload.file, ...keeping };
    }
    if (op === 'mkdir' || op === 'delete') {
      const where = named(raw.path);
      return where ? { op, path: where } : { error: `${op} needs a path`, status: 400 };
    }
    if (op === 'copy' || op === 'move') {
      const from = named(raw.from), to = named(raw.to);
      if (!from || !to) return { error: `${op} needs from and to`, status: 400 };
      if (raw.fromTask === undefined && raw.fromBranch === undefined && !raw.fromDefault) return { op, from, to };
      const source = new URL('http://localhost/');
      if (raw.fromTask !== undefined) source.searchParams.set('task', String(raw.fromTask));
      else if (raw.fromBranch !== undefined) source.searchParams.set('branch', String(raw.fromBranch));
      const fromView = await this.filesView(session.apiToken, projectId, source);
      if ('error' in fromView) return fromView;
      if (op === 'move' && fromView.kind === 'task' && !(await this.sessionMay(session, 'task:edit', projectId, fromView.taskId)))
        return { error: 'Moving a task’s files needs task:edit on it.', status: 403 };
      return { op, from, to, fromView };
    }
    return { error: 'op must be write, mkdir, delete, copy or move', status: 400 };
  }

  /** Who a commit made on the Files page is by. */
  private async commitAuthor(session: Session): Promise<{ name: string; email: string }> {
    const user = session.userId ? await this.deps.identity?.userById(session.userId).catch(() => undefined) : undefined;
    const email = user?.email || session.email;
    return { name: user?.name || email || BRAND, email: email || `${BRAND}@localhost` };
  }

  /** Whether the caller may change what `node` is (a file) or holds (a folder), in `view`. */
  private async filesWritable(session: Session, projectId: string, view: FileView, node: FileNode): Promise<boolean> {
    if (view.kind === 'task') {
      if (!(await this.sessionMay(session, 'task:edit', projectId, view.taskId))) return false;
      return this.projectFiles().writePlaces(projectId, view).then(() => node.source.kind !== 'data' || node.source.access === 'write', () => false);
    }
    // Data shows its current version in every view: changing it is a settings write.
    if (node.source.kind === 'data') return (await this.authz.check(session.apiToken, 'project:settings:write', { projectId })).ok;
    if (node.source.kind !== 'repository') return false;
    // A branch view writes only to repositories that have that branch.
    if (view.kind === 'branch' && node.source.branch !== view.name) return false;
    return (await this.authz.check(session.apiToken, `merge-into:${node.source.branch}`, { projectId })).ok;
  }

  /** What `?task=` (a number or id) or `?branch=` asks the Files page to show,
   * or a refusal. `?from=<task>` — a link that task wrote without naming a view
   * — shows that attempt's view until it lands, else the default
   * (task-branch-views.ts): resolved on every request, so a reload or a copied
   * link follows the same live rule. */
  private async filesView(token: string, projectId: string, url: URL): Promise<FileView | { error: string; status: number }> {
    const taskKey = url.searchParams.get('task');
    const branch = url.searchParams.get('branch');
    const from = url.searchParams.get('from');
    if (taskKey) {
      const attempt = url.searchParams.get('attempt');
      const task = await projectTaskByKey(this.deps.store, projectId, taskKey, attempt ? attemptParam(attempt) : undefined);
      if (!task) return { error: attempt && await projectTaskByKey(this.deps.store, projectId, taskKey)
        ? `That task has no attempt ${attempt}.` : 'No such task in this project.', status: 404 };
      if (!(await this.authz.check(token, 'task:read', { projectId, taskId: task.id })).ok) return { error: 'missing capability task:read', status: 403 };
      return { kind: 'task', taskId: task.id };
    }
    if (branch) return validGitBranch(branch) ? { kind: 'branch', name: branch } : { error: 'invalid branch', status: 400 };
    if (from) {
      const linked = await linkedTaskView(this.deps.store, projectId, from, filesViewOpens);
      if (linked && (await this.authz.check(token, 'task:read', { projectId, taskId: linked.id })).ok) return { kind: 'task', taskId: linked.id };
    }
    return { kind: 'default' };
  }

  /** How the pickers name a task's view: its attempt and branch. */
  private async taskViewName(taskId: string) {
    const task = await this.deps.store.getTask(taskId);
    const view = task ? await taskBranchView(this.deps.store, task, () => true) : undefined;
    return view ? { key: view.key, label: view.label, branch: view.branch, ...(view.attempt ? { attempt: view.attempt } : {}) } : undefined;
  }

  /** Where a path an agent cited (absolute in its world, or relative to its
   * working folder or a checkout) sits in its task's view of Files. */
  private async citedFilePath(token: string, task: import('../domain/types.js').TaskRecord, cited: string): Promise<string> {
    const data = (await this.authz.check(token, 'project:settings:read', { projectId: task.projectId })).ok;
    return this.projectFiles().citedPath(task.projectId, task.id, cited, data);
  }

  /** `GET /api/shared-files/:share[/raw]?path=`: a public link's snapshot,
   * `path` relative to what was shared. Paths and sources are given relative
   * to it too, so nothing outside the shared path is named. */
  private async serveSharedFiles(req: http.IncomingMessage, res: http.ServerResponse, url: URL, id: string, raw: boolean): Promise<void> {
    const share = await publicFileShare(this.deps.store, id);
    if (!share) return this.json(res, 404, { error: 'This link was revoked, or sharing was turned off.' });
    let inside: string[];
    try { inside = splitPath(url.searchParams.get('path') ?? ''); }
    catch (error) { return this.json(res, 404, { error: error instanceof Error ? error.message : String(error) }); }
    if (share.kind !== 'directory' && inside.length) return this.json(res, 404, { error: 'Nothing there' });
    const root = splitPath(share.path);
    const full = [...root, ...inside].join('/');
    const relative = (node: FileNode): FileNode => {
      const { source } = node;
      // A shared file is named by its own name; inside a shared folder, by its path there.
      return { ...node, path: share.kind === 'directory' ? inside.join('/') : root.at(-1) ?? '',
        source: source.kind === 'data' ? { kind: 'data', id: '', name: source.name, access: source.access }
          : source.kind === 'repository' ? { ...source } : { kind: 'project' } };
    };
    try {
      if (!raw) {
        res.setHeader('cache-control', 'private, no-cache');
        res.setHeader('x-robots-tag', 'noindex, nofollow');
        const node = relative(await this.projectFiles().stat(share.projectId, full, { data: true, pins: share.pins }));
        return this.json(res, 200, { ...node, shared: { kind: share.kind, createdAt: share.createdAt } });
      }
      return await this.projectFiles().open(share.projectId, full, { data: true, pins: share.pins },
        (file) => this.sendProjectFile(req, res, { ...file, node: relative(file.node) }, url.searchParams.has('download')));
    } catch (error) {
      if (res.headersSent) return void res.destroy();
      const message = error instanceof Error ? error.message : String(error);
      // Nothing about the project's own layout or failures beyond this link.
      return this.json(res, error instanceof FileNotFoundError ? 404 : error instanceof FileAccessError ? 403 : 502,
        { error: error instanceof FileNotFoundError ? 'Nothing there' : error instanceof FileAccessError ? message : 'Couldn’t read this file right now.' });
    }
  }

  /** `GET /api/projects/:id/files/raw`: one file's bytes, in a single byte
   * range when asked (media seeking), with the content's version as ETag. */
  private async sendProjectFile(req: http.IncomingMessage, res: http.ServerResponse, file: OpenedFile, download: boolean): Promise<void> {
    const etag = file.node.version ? `"${file.node.version}"` : undefined;
    if (etag && req.headers['if-none-match'] === etag) { file.stop(); file.done.catch(() => {}); res.writeHead(304, { etag }).end(); return; }
    // Only the version asked for (an app keeping it offline: wiki features/offline-files), never newer bytes under its name.
    const wanted = req.headers['if-match'];
    if (typeof wanted === 'string' && wanted.trim() !== '*' && !wanted.split(',').some((tag) => tag.trim().replace(/^W\//, '') === etag)) {
      file.stop(); file.done.catch(() => {});
      res.writeHead(412, { ...(etag ? { etag } : {}), 'cache-control': 'private, no-cache' }).end();
      return;
    }
    const name = path.posix.basename(file.node.path) || 'file';
    const extension = path.extname(name).toLowerCase();
    // Media the browser shows as itself; everything else is shown as text
    // (the page decides how to render it) unless it is binary.
    const media = extension === '.svg' ? 'image/svg+xml' : /^(?:image|video|audio)\/|^application\/pdf/.test(ARTIFACT_MIME[extension] ?? '') ? ARTIFACT_MIME[extension]! : undefined;
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
    let start = 0, end = file.size - 1;
    if (range && file.size > 0 && (range[1] || range[2])) {
      start = range[1] ? Number(range[1]) : Math.max(0, file.size - Number(range[2]));
      end = range[1] && range[2] ? Math.min(Number(range[2]), file.size - 1) : file.size - 1;
      if (start > end || start >= file.size) {
        file.stop(); file.done.catch(() => {});
        res.writeHead(416, { 'content-range': `bytes */${file.size}` }).end();
        return;
      }
    }
    const partial = start !== 0 || end !== file.size - 1;
    let headWritten = false;
    const writeHead = (head: Buffer) => {
      headWritten = true;
      const type = media ?? (head.includes(0) ? 'application/octet-stream' : 'text/plain; charset=utf-8');
      res.writeHead(partial ? 206 : 200, { ...artifactHeaders(type, name, download), 'cache-control': 'private, no-cache',
        'accept-ranges': 'bytes', 'content-length': String(file.size ? end - start + 1 : 0),
        ...(partial ? { 'content-range': `bytes ${start}-${end}/${file.size}` } : {}), ...(etag ? { etag } : {}) });
      if (req.method === 'HEAD') { file.stop(); res.end(); }
    };
    let offset = 0;
    // The response closing early (a client gone) stops the read; the request's
    // own 'close' only means its body was read.
    res.on('close', () => { if (!res.writableFinished) file.stop(); });
    await new Promise<void>((resolve) => {
      file.stream.on('data', (chunk: Buffer) => {
        if (!headWritten) writeHead(chunk.subarray(0, 8192));
        if (req.method === 'HEAD' || res.destroyed) return;
        const from = Math.max(0, start - offset), to = Math.min(chunk.length, end + 1 - offset);
        offset += chunk.length;
        if (to > from && !res.write(chunk.subarray(from, to))) { file.stream.pause(); res.once('drain', () => file.stream.resume()); }
        if (offset > end) file.stop();
      });
      file.stream.on('end', resolve);
      file.stream.on('error', resolve);
      file.stream.on('close', resolve);
    });
    try { await file.done; }
    catch (error) {
      // Stopped on purpose (a range served, a client gone) is not a failure.
      if (offset <= end && !res.destroyed && !req.destroyed) {
        if (!headWritten) return void this.json(res, 502, { error: error instanceof Error ? error.message : String(error) });
        return void res.destroy();
      }
    }
    if (!headWritten) writeHead(Buffer.alloc(0));
    if (!res.writableEnded) res.end();
  }

  private publicUrl(req: http.IncomingMessage, browserUrl?: unknown): string {
    // Behind a reverse proxy, the browser is the one component that always
    // knows the URL the human actually opened. An authenticated setup request
    // may supply that origin instead of relying on frequently-misconfigured
    // forwarded headers.
    if (typeof browserUrl === 'string' && browserUrl.trim()) {
      const parsed = new URL(browserUrl.trim());
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password)
        throw new Error('The browser URL for GitHub setup must be an http(s) URL');
      return parsed.origin;
    }
    const configured = process.env.KARMAX_PUBLIC_URL?.trim();
    if (configured) return new URL(configured).origin;
    const proto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]?.trim() || 'http';
    const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? 'localhost').split(',')[0]?.trim();
    return new URL(`${proto}://${host}`).origin;
  }

  /** GitHub must see exactly the same origin throughout manifest, install, and
   * OAuth callbacks. Persist the admin's browser origin during setup so a stale
   * reverse-proxy/environment value cannot reappear midway through the flow. */
  private async githubPublicUrl(req?: http.IncomingMessage, browserUrl?: unknown): Promise<string> {
    if (req && browserUrl != null) {
      const value = this.publicUrl(req, browserUrl);
      (await this.deps.store.kvSet(GITHUB_APP_PUBLIC_URL_KEY, value));
      return value;
    }
    // A deployment-domain migration is authoritative. The persisted browser
    // origin belongs to the original manifest setup and otherwise keeps OAuth
    // callbacks pinned to the retired host forever after a move.
    const configured = process.env.KARMAX_PUBLIC_URL?.trim();
    if (configured) return new URL(configured).origin;
    const stored = (await this.deps.store.kvGet(GITHUB_APP_PUBLIC_URL_KEY));
    if (stored) return stored;
    if (!req) throw new Error('Configure the public Tavya URL before signing in to GitHub');
    return this.publicUrl(req);
  }

  /** Connecting GitHub must give the personal organization repository access,
   * not only a commit identity. Link the App installation on the user's own
   * GitHub account; when there is none, return the GitHub installation URL if `install`. */
  private async linkPersonalGithubInstallation(userId: string,
    account: import('../integrations/github-app.js').GitHubUserIdentity, install: boolean): Promise<string | undefined> {
    const personal = (await this.deps.store.listOrganizations(userId)).find((organization) => organization.kind === 'personal');
    if (!personal) return undefined;
    return this.linkOwnGithubInstallation(userId, personal, { account, install });
  }

  /** A workspace someone creates starts with their GitHub: the App installation
   * on their own GitHub account, or on a GitHub organization of the workspace's
   * name that they administer (the same check as connecting an existing
   * installation). A convenience only: failure leaves the workspace unconnected,
   * and with `install` and no installation returns the GitHub installation URL. */
  private async linkOwnGithubInstallation(userId: string, organization: Organization,
    options: { account?: import('../integrations/github-app.js').GitHubUserIdentity; install?: boolean } = {}): Promise<string | undefined> {
    const githubApp = this.deps.githubApp;
    if (!githubApp || (await this.deps.store.listGitConnections(organization.id)).length) return undefined;
    try {
      if (!options.account) {
        const status = await githubApp.status(userId);
        if (!status.configured || !status.userAuthorized) return undefined;
      }
      const installationId = (await githubApp.ownInstallation(userId, options.account?.id,
        organization.kind === 'personal' ? undefined : organization.slug));
      if (!installationId) {
        return options.install && options.account ? await githubApp.installationUrl((await this.deps.store.createGithubInstallState(organization.id, userId,
          { returnTo: 'profile', githubAccountId: options.account.id, githubLogin: options.account.login }))) : undefined;
      }
      await githubApp.connectInstallation(organization.id, installationId);
      for (const project of (await this.deps.store.listProjects()).filter((candidate) => candidate.organizationId === organization.id))
        await this.ensureProjectWiki(project, userId);
    } catch (error) {
      // Sign-in or creation succeeded, and organization settings can still connect.
      console.warn(`[github] installation link failed for ${organization.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return undefined;
  }

  /** GitHub's installer for an organization, when the GitHub account the
   * person just picked administers no installation it lacks; none when the
   * picker has one to offer (or GitHub could not say, so the picker explains). */
  private async installationStep(organizationId: string, userId: string, githubAccountId: string): Promise<string | undefined> {
    const githubApp = this.deps.githubApp!;
    const installations = await githubApp.connectableInstallations(userId, githubAccountId).catch(() => undefined);
    if (!installations) return undefined;
    const connected = new Set((await this.deps.store.listGitConnections(organizationId)).map((connection) => connection.installationId));
    if (installations.some((installation) => !connected.has(installation.id))) return undefined;
    return githubApp.installationUrl(await this.deps.store.createGithubInstallState(organizationId, userId));
  }

  private async saveGithubIdentity(userId: string,
    identity: import('../integrations/github-app.js').GitHubUserIdentity): Promise<void> {
    if (!this.deps.broker) throw new Error('GitHub identity storage is unavailable');
    const { GitProfiles, userGitScope } = await import('../autonomy/git-profiles.js');
    (await new GitProfiles(this.deps.store, this.deps.broker, undefined, userGitScope(userId))
      .saveGithubIdentity(identity));
    (await inheritPersonalGithubProfile(this.deps.store, this.deps.broker, userId));
  }

  /** An organization that enforces SSO admits only its provider's sessions. */
  private async ssoAdmits(userId: string, email: string | undefined, organizationId: string): Promise<boolean> {
    const policy = await this.deps.store.getOrganizationIdentityPolicyAsync(organizationId);
    if (!policy.enforceSso) return true;
    if (!policy.oidcProviderId || !(await this.deps.identity!.providersForUserAsync(userId)).includes(policy.oidcProviderId)) return false;
    if (policy.verifiedDomains.length && await this.deps.store.hasOrganizationMembershipAsync(organizationId, userId)) {
      const domain = email?.split('@')[1]?.toLowerCase();
      if (!domain || !policy.verifiedDomains.includes(domain)) return false;
    }
    return true;
  }

  /** One task list over every project the caller can read, in every
   *  organization: a browser session's from its grants and memberships,
   *  authorized directly (minting a token per project wrote tokens on every
   *  keystroke); a bearer's from its own scope (UI-18/RQ-14). Sorted together
   *  and paged like an organization's list. */
  private async searchEverywhere(res: http.ServerResponse, session: Session, url: URL) {
    const query = url.searchParams.get('q') ?? '';
    const page = { limit: Number(url.searchParams.get('limit') ?? 200), offset: Number(url.searchParams.get('offset') ?? 0) };
    const projects = await this.searchableProjects(res, session);
    const principal = this.searchMember(session) ? `user:${this.searchMember(session)}`
      : (await this.deps.tokens.verify(session.apiToken))?.principal;
    if (!principal) return this.json(res, 401, { error: 'unauthorized' });
    return this.json(res, 200, await this.deps.api.searchAuthorizedOrganization(projects, query, principal, page));
  }

  /** A project's task list: `q` evaluated over the project, a page of it when
   *  `limit` or `offset` is given (the console's lists), else every row. */
  private async searchProject(res: http.ServerResponse, token: string, projectId: string, url: URL) {
    const result = await this.deps.api.searchTasks(token, projectId, url.searchParams.get('q') ?? '');
    if (!url.searchParams.has('limit') && !url.searchParams.has('offset')) return this.json(res, 200, result);
    return this.json(res, 200, pageOfResult(result, { limit: Number(url.searchParams.get('limit') ?? 200), offset: Number(url.searchParams.get('offset') ?? 0) }));
  }

  /** The organization task list: one query over every project of the
   *  organization the caller can read, sorted together and paged. */
  private async searchOrganization(res: http.ServerResponse, session: Session, organizationId: string, url: URL) {
    const query = url.searchParams.get('q') ?? '';
    const page = { limit: Number(url.searchParams.get('limit') ?? 200), offset: Number(url.searchParams.get('offset') ?? 0) };
    // `countBy=project`: how many rows each project has, not the rows (the sidebar's For me numbers).
    const countOnly = url.searchParams.get('countBy') === 'project';
    if (!(await this.deps.store.getOrganization(organizationId))) return this.json(res, 404, { error: 'organization not found' });
    const member = this.searchMember(session);
    if (!member) return this.json(res, 200, countOnly ? await this.deps.api.countOrganizationTasks(session.apiToken, organizationId, query)
      : await this.deps.api.searchOrganizationTasks(session.apiToken, organizationId, query, page));
    const projects = await this.searchableProjects(res, session, organizationId);
    // An empty list is an answer only to a member or to someone who may read the
    // organization's tasks (an installation administrator); anyone else is
    // refused, like every other route that names a foreign organization.
    if (!projects.length && !(await this.deps.store.organizationMembership(organizationId, member))
      && !allows(await this.personCaps(session, undefined, organizationId), 'task:read'))
      return this.json(res, 403, { error: 'You are not a member of this organization' });
    return this.json(res, 200, countOnly ? await this.deps.api.countAuthorizedOrganization(projects, query, `user:${member}`)
      : await this.deps.api.searchAuthorizedOrganization(projects, query, `user:${member}`, page));
  }

  /** A browser session searches as its signed-in person; a bearer by its token. */
  private searchMember(session: Session): string | undefined {
    const { authorization, identity } = this.deps;
    return session.userId && identity && authorization ? session.userId : undefined;
  }

  /** The projects a search may visit, optionally within one organization. */
  private async searchableProjects(res: http.ServerResponse, session: Session, organizationId?: string): Promise<Project[]> {
    const { store, tokens } = this.deps;
    const member = this.searchMember(session);
    let projects: Project[];
    if (member) projects = await store.listProjectsReachableBy(member);
    else {
      const record = await tokens.verify(session.apiToken);
      if (!record || !allows(record.caps, 'project:read') || !allows(record.caps, 'task:read')) return [];
      const ids = record.projectId ? [record.projectId] : record.projectIds;
      projects = ids?.length ? (await Promise.all(ids.map(id => store.getProject(id)))).filter((p): p is Project => !!p)
        : record.organizationId ? await store.listOrganizationProjects(record.organizationId)
        : await store.listProjects(); // installation-wide authority
    }
    const out: Project[] = [];
    for (const project of projects) {
      if (res.destroyed) break;
      const projectOrganization = project.organizationId ?? 'org_personal';
      if (organizationId && projectOrganization !== organizationId) continue;
      if (member) {
        const caps = await this.personCaps(session, project.id, projectOrganization);
        if (!allows(caps, 'project:read') || !allows(caps, 'task:read')
          || !(await this.ssoAdmits(member, session.email, projectOrganization))) continue;
      } else {
        const scope = { projectId: project.id, organizationId: projectOrganization };
        if (!(await this.authz.check(session.apiToken, 'project:read', scope)).ok
          || !(await this.authz.check(session.apiToken, 'task:read', scope)).ok) continue;
      }
      out.push(project);
    }
    return out;
  }

  /** Whether a token a Git client sent (a person's CLI login or personal
   * token, or an agent's task token) may read or write a repository tavya
   * hosts. As GitHub repositories mirror tavya roles (wiki
   * features/github-repository-access): in a project using it, project:read
   * reads and task:create writes; across the organization, repository:read and
   * repository:write. The same token, presented as a bearer, as the API sees it. */
  private async hostedGitAllows(token: string, repository: Repository, access: 'read' | 'write'): Promise<boolean> {
    const request = { headers: { authorization: `Bearer ${token}` } } as http.IncomingMessage;
    const organizationId = repository.organizationId;
    for (const projectId of [...await this.deps.store.projectIdsForRepository(repository.id), undefined]) {
      const capability = projectId ? (access === 'write' ? 'task:create' : 'project:read') : `repository:${access}`;
      const session = await this.auth(request, projectId, organizationId).catch(() => undefined);
      if (session?.apiToken && (await this.authz.check(session.apiToken, capability, { organizationId, ...(projectId ? { projectId } : {}) })).ok)
        return true;
    }
    return false;
  }

  private async auth(req: http.IncomingMessage, projectId?: string, organizationId?: string): Promise<Session | undefined> {
    const h = req.headers['authorization'];
    const sid = h?.startsWith('Bearer ') ? h.slice(7)
      : req.headers.cookie?.split(';').map(value => value.trim()).find(value => value.startsWith('krmax_session='))?.slice('krmax_session='.length);
    // An app grant's bearer (CLI login, MCP client, personal token) acts as its person.
    if (h?.startsWith('Bearer ') && isAppBearer(sid)) return this.appGrantAuth(sid, projectId, organizationId);
    if (sid) {
      const legacy = this.sessions.get(sid);
      if (legacy) {
        if ((legacy.expiresAt ?? Infinity) > Date.now() && await this.deps.tokens.verify(legacy.apiToken)) return legacy;
        this.sessions.delete(sid);
        await this.deps.tokens.revoke(legacy.apiToken);
      }
      const agent = (await this.deps.tokens.verify(sid));
      if (agent) return { user: agent.principal, apiToken: sid };
    }
    if (!this.deps.identity) return undefined;
    const identity = await this.deps.identity.session(requestHeaders(req.headers));
    if (!identity) return undefined;
    if (await this.deps.store.kvGet(`account-closed:${identity.user.id}`)) return undefined;
    if (((await this.deps.paidLaunchSettings?.publicLaunchInfo()) ?? publicLaunchInfo()).paidLaunch && !await this.deps.store.hasSignupAcceptanceAsync(identity.user.id)) return undefined;
    const principal = `user:${identity.user.id}`;
    const resolvedOrganizationId = organizationId ?? (projectId ? await this.deps.store.projectOrganizationAsync(projectId) : undefined);
    if (resolvedOrganizationId && !(await this.ssoAdmits(identity.user.id, identity.user.email, resolvedOrganizationId)))
      return undefined;
    const caps = await this.deps.authorization?.capabilitiesAsync(principal, projectId, resolvedOrganizationId) ?? [];
    const apiToken = await this.principalToken(identity.session.id, identity.user.id, caps, projectId, resolvedOrganizationId);
    return { user: identity.user.name, userId: identity.user.id, email: identity.user.email, apiToken,
      identitySessionId: identity.session.id };
  }

  /** A `tva_`/`tvp_` bearer: its grant, its person, and that person's current
   * capabilities for the route attenuated by the grant's limit, as a cached
   * short-lived principal token bound to the grant (revoking it revokes that). */
  private async appGrantAuth(bearer: string, projectId?: string, organizationId?: string): Promise<Session | undefined> {
    if (!this.deps.identity) return undefined;
    const grant = await this.appGrants.authenticate(bearer);
    const user = grant && await this.deps.identity.userById(grant.userId);
    if (!grant || !user) return undefined;
    if (((await this.deps.paidLaunchSettings?.publicLaunchInfo()) ?? publicLaunchInfo()).paidLaunch && !await this.deps.store.hasSignupAcceptanceAsync(user.id)) return undefined;
    const resolvedOrganizationId = organizationId ?? (projectId ? await this.deps.store.projectOrganizationAsync(projectId) : undefined);
    if (resolvedOrganizationId && !(await this.ssoAdmits(user.id, user.email, resolvedOrganizationId))) return undefined;
    const session: Session = { user: user.name, userId: user.id, email: user.email, apiToken: '', identitySessionId: grant.id, appGrant: grant };
    const caps = await this.personCaps(session, projectId, resolvedOrganizationId);
    session.apiToken = await this.principalToken(grant.id, user.id, caps, projectId, resolvedOrganizationId);
    return session;
  }

  /**
   * A person's capabilities in a scope, as their session may use them: their
   * current grants, attenuated by the app grant the session stands for. Every
   * shortcut that authorizes a person directly (rather than through their
   * route-scoped token) goes through here, so a limited token stays limited.
   */
  private async personCaps(session: Pick<Session, 'userId' | 'appGrant'>, projectId?: string, organizationId?: string): Promise<Capability[]> {
    if (!session.userId || !this.deps.authorization) return [];
    const ceiling = session.appGrant?.ceiling;
    // The policy finds the project's organization in the same read.
    if (!ceiling) return this.deps.authorization.capabilitiesAsync(`user:${session.userId}`, projectId, organizationId);
    const resolvedOrganizationId = organizationId ?? (projectId ? await this.deps.store.projectOrganizationAsync(projectId) : undefined);
    return sessionCapabilities(this.deps.authorization, session.userId, ceiling,
      { projectId, organizationId: resolvedOrganizationId });
  }

  /** Mint (or reuse) the short-lived principal token for a browser session or
   * app grant in one scope; a change in capabilities mints a fresh one. */
  private async principalToken(sessionId: string, userId: string, caps: Capability[], projectId?: string, organizationId?: string): Promise<string> {
    const fingerprint = JSON.stringify(caps.slice().sort());
    const cacheKey = `${sessionId}:${organizationId ?? 'global'}:${projectId ?? '*'}`;
    let cached = this.identityTokens.get(cacheKey);
    if (!cached || cached.fingerprint !== fingerprint || !(await this.deps.tokens.verify(cached.apiToken))) {
      if (cached) (await this.deps.tokens.revoke(cached.apiToken));
      const now = Date.now();
      for (const [key, entry] of this.identityTokens) if (entry.expiresAt <= now) {
        this.identityTokens.delete(key);
        await this.deps.tokens.revoke(entry.apiToken);
      }
      if (this.identityTokens.size >= 2_000) {
        const [key, entry] = this.identityTokens.entries().next().value!;
        this.identityTokens.delete(key);
        await this.deps.tokens.revoke(entry.apiToken);
      }
      const ttl = 10 * 60_000;
      cached = { apiToken: (await this.deps.tokens.mintPrincipal(`user:${userId}`, caps, projectId, ttl,
        organizationId, sessionId)).token, fingerprint, expiresAt: now + ttl, userId };
      this.identityTokens.set(cacheKey, cached);
    }
    return cached.apiToken;
  }
  /** Browser sockets use HttpOnly cookies; API clients use Authorization. */
  private async socketAuth(req: http.IncomingMessage, _url: URL, projectId?: string): Promise<Session | undefined> {
    return this.auth(req, projectId);
  }
  /** Organization-scoped mailbox provider config (agent-mail §8). */
  /** Give a freshly self-registered user their own personal-workspace org (owner
   *  grant), so signup lands in a real workspace instead of the access-pending
   *  waiting room. Best-effort: a failure here never fails the signup itself. */
  private async provisionPersonalWorkspace(userId: string, name: string): Promise<boolean> {
    try {
      if ((await this.deps.store.listOrganizations(userId)).length) return false; // already has one
      const label = (name || '').trim();
      const organization = (await this.deps.store.createOrganization({
        name: label || 'Personal', kind: 'personal', ownerUserId: userId }));
      (await this.deps.store.setDefaultOrganization(userId, organization.id));
      (await this.deps.authorization?.bootstrapOrganizationOwner(`user:${userId}`, userId, organization.id));
      await this.giveCeo((await this.deps.store.ensureOrganizationCoordinatorProject(organization.id)).project.id, userId);
      (await this.deps.resources?.storageLocationService()?.ensureManaged(organization.id));
      (await inheritPersonalGithubProfile(this.deps.store, this.deps.broker, userId));
      (await this.linkOwnGithubInstallation(userId, organization));
      if (this.deps.hosted) {
        (await this.enableHostedOnboarding(userId, organization.id));
        (await startComputeTrial(this.deps.store, organization.id, userId));
      }
      return true;
    } catch (e) {
      console.error('[signup] personal workspace provisioning failed:', e instanceof Error ? e.message : e);
      return false;
    }
  }

  /** What the calling task holds back because it has no computer and has not
   * been granted since (wiki features/computerless-tasks), so its agent knows
   * to ask with request_permission rather than try. */
  private async heldBackOf(authRecord: { taskId?: string; caps: string[] }): Promise<{ heldBack?: string[] }> {
    const taskId = authRecord.taskId && authRecord.taskId !== '*' ? authRecord.taskId : undefined;
    const held = taskId ? ((await this.deps.store.getTask(taskId))?.params?._authorization as { heldBack?: string[] } | undefined)?.heldBack : undefined;
    const still = (held ?? []).filter((capability) => capability.endsWith(':*')
      ? !authRecord.caps.some((cap) => cap.startsWith(capability.slice(0, -1)))
      : !allows(authRecord.caps, capability));
    return still.length ? { heldBack: still } : {};
  }

  /** The role's default agent here, as task creation will pin it (`defaultAgentProfile`). */
  private async defaultAgent(role: string, projectId?: string, organizationId?: string) {
    organizationId ??= projectId ? (await this.deps.store.getProject(projectId))?.organizationId : undefined;
    if (!organizationId) return roleDefaultProfile(this.deps.store, role, projectId);
    return (await defaultAgentProfile(this.readinessDeps(), role, { organizationId, ...(projectId ? { projectId } : {}) },
      defaultProvider().provider)).profile;
  }

  private readinessDeps(): ReadinessDeps {
    return { store: this.deps.store, hosted: this.deps.hosted === true, configHomes: this.deps.configHomes,
      broker: this.deps.broker, providerConnections: this.deps.providerConnections };
  }

  private async enableHostedOnboarding(userId: string, organizationId: string): Promise<void> {
    const key = hostedOnboardingKey(userId, organizationId);
    if (!(await this.deps.store.kvGet(key)))
      (await this.deps.store.kvSet(key, JSON.stringify({ display: 'expanded' })));
  }

  /** Bind the pre-OAuth affirmative click to the identity returned by the social
   * provider. The opaque, short-lived HttpOnly cookie contains no policy data or
   * user identifier; the server consumes its hashed one-time record here. */
  private async consumeSignupPolicyAcceptance(req: http.IncomingMessage, userId: string, email: string): Promise<void> {
    const cookie = String(req.headers.cookie ?? '').split(';').map((part) => part.trim())
      .find((part) => part.startsWith('krmax_policy_acceptance='));
    const token = cookie?.slice(cookie.indexOf('=') + 1);
    if (!token) return;
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    const pending = this.pendingPolicyAcceptances.get(hash);
    if (!pending) return;
    this.pendingPolicyAcceptances.delete(hash);
    try {
      if (Number(pending.expiresAt) < Date.now()) return;
      const versions = assertPolicyAcceptance('signup', true, pending.versions);
      (await this.deps.store.recordPolicyAcceptance({ userId, email, context: 'signup', versions }));
    } catch { /* malformed/expired evidence is deliberately not recorded */ }
  }

  /** Installation-wide outbound email config (single row; operator-managed). */
  private async outboundEmailConfig(): Promise<import('../autonomy/email.js').OutboundEmailConfig> {
    try { return JSON.parse((await this.deps.store.kvGet('email:outbound')) ?? '{}'); } catch { return {}; }
  }
  private async setOutboundEmailConfig(config: import('../autonomy/email.js').OutboundEmailConfig): Promise<void> {
    (await this.deps.store.kvSet('email:outbound', JSON.stringify(config)));
  }
  private async mailboxConfig(organizationId: string): Promise<import('../autonomy/mailbox.js').MailboxConfig> {
    try {
      return JSON.parse((await this.deps.store.kvGet(`agent-mail:provider:${organizationId}`)) ?? '{}');
    } catch {
      return {};
    }
  }
  private async setMailboxConfig(organizationId: string, config: import('../autonomy/mailbox.js').MailboxConfig): Promise<void> {
    (await this.deps.store.kvSet(`agent-mail:provider:${organizationId}`, JSON.stringify(config)));
  }
  private async mailboxDomain(organizationId: string): Promise<string | undefined> {
    // The mint domain, resolved by the ACTIVE provider so a leftover field from a
    // previous provider can't win: imap/hosted-fixed use the address host,
    // agentmail its domain, hosted its domain, self-managed its domain.
    const c = (await this.mailboxConfig(organizationId));
    if (c.provider === 'imap') return c.fixedAddress?.split('@')[1] || undefined;
    if (c.provider === 'agentmail') return c.agentmailDomain || undefined;
    if (c.provider === 'hosted') return c.hostedDomain || undefined;
    if (c.provider === 'self-managed') return c.domain || process.env.KARMAX_AGENT_MAIL_DOMAIN || undefined;
    return c.domain || c.hostedDomain || c.agentmailDomain || c.fixedAddress?.split('@')[1] || process.env.KARMAX_AGENT_MAIL_DOMAIN || undefined;
  }
  /** The single-inbox base local part when addresses ride +tags on one mailbox
   *  (hosted fixed-address / IMAP); undefined for domain and AgentMail providers. */
  private async mailboxFixedLocal(organizationId: string): Promise<string | undefined> {
    return (await this.mailboxConfig(organizationId)).fixedAddress?.split('@')[0] || undefined;
  }
  /** The org-scoped vault handle a provider's secret is stored under. */
  private mailboxSecretHandle(organizationId: string, provider: string): string {
    return `mailbox:${provider}:${organizationId}:auth`;
  }

  private async requestScope(pathname: string, url: URL): Promise<{ projectId?: string; taskId?: string; organizationId?: string; conflict?: string }> {
    // Routes whose only identifier is a bare record id still belong to exactly
    // one project. Resolving that project here is what arms the tenant guard in
    // `TokenAuthority.check` — without it a `task:edit` token from any project
    // of any organization could rename or delete another tenant's tag or saved
    // view, because the check had no project to compare its scope against.
    const tagId = pathname.match(/^\/api\/tags\/([^/]+)/)?.[1];
    const viewId = pathname.match(/^\/api\/views\/([^/]+)/)?.[1];
    const templateId = pathname.match(/^\/api\/templates\/([^/]+)/)?.[1];
    const pathProject = pathname.match(/^\/api\/projects\/([^/]+)/)?.[1]
      ?? pathname.match(/^\/api\/defaults\/([^/]+)/)?.[1]
      ?? pathname.match(/^\/api\/settings\/project\/([^/]+)/)?.[1];
    const artifact = pathname.match(/^\/api\/artifacts\/([^/]+)/)?.[1];
    const artifactRecord = artifact ? (await this.deps.store.getPromotedArtifact(artifact)) : undefined;
    const previewId = pathname.match(/^\/api\/preview-leases\/([^/]+)/)?.[1];
    const previewRecord = previewId ? (await this.deps.store.previewLease(previewId)) : undefined;
    const taskId = pathname.match(/^\/api\/tasks\/([^/]+)/)?.[1] ?? artifactRecord?.taskId ?? previewRecord?.taskId
      ?? url.searchParams.get('taskId') ?? undefined;
    // A record the request addresses decides its own tenant. `?projectId=` and
    // `?organizationId=` only name a scope for routes that address none: letting
    // them outrank a task's own project handed any caller the right to read and
    // act on another tenant's task by naming a project of its own. Every
    // identifier that names a scope must agree, or the request is refused.
    const viewRecord = viewId ? (await this.deps.store.getView(viewId)) : undefined;
    const templateRecord = templateId ? (await this.deps.store.getTaskTemplate(decodeURIComponent(templateId))) : undefined;
    const recordProject = (tagId ? (await this.deps.store.getTag(tagId))?.projectId : undefined)
      ?? (viewRecord?.projectId || undefined)
      ?? (templateRecord?.projectId || undefined)
      ?? (taskId ? await this.deps.store.taskProjectIdAsync(taskId) : undefined);
    const queryProject = url.searchParams.get('projectId') ?? undefined;
    const projects = [recordProject, pathProject, queryProject].filter((value): value is string => Boolean(value));
    if (new Set(projects).size > 1) return { conflict: 'projectId does not match the addressed record' };
    const resolvedProjectId = projects[0];
    const projectOrganization = resolvedProjectId ? await this.deps.store.projectOrganizationAsync(resolvedProjectId) : undefined;
    const organizations = [pathname.match(/^\/api\/organizations\/([^/]+)/)?.[1], url.searchParams.get('organizationId') ?? undefined,
      projectOrganization, viewRecord?.organizationId, templateRecord?.organizationId].filter((value): value is string => Boolean(value));
    if (new Set(organizations).size > 1) return { conflict: 'organizationId does not match the addressed record' };
    return { projectId: resolvedProjectId, organizationId: organizations[0], ...(taskId ? { taskId } : {}) };
  }
  private async sendWebResponse(res: http.ServerResponse, response: Response) {
    const body = Buffer.from(await response.arrayBuffer());
    const headers: Record<string, string | string[]> = {};
    response.headers.forEach((value, key) => { headers[key] = value; });
    const getSetCookie = (response.headers as any).getSetCookie?.bind(response.headers);
    if (getSetCookie) headers['set-cookie'] = getSetCookie();
    res.writeHead(response.status, headers);
    res.end(body);
  }
  /** A preview a person opened in a tab says it stopped; API clients keep JSON. */
  private previewStopped(req: http.IncomingMessage, res: http.ServerResponse, status: number, error: string) {
    if (!String(req.headers.accept ?? '').includes('text/html')) return this.json(res, status, { error });
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
      'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex, nofollow',
      'content-security-policy': SERVER_PAGE_CSP });
    res.end(PREVIEW_STOPPED_HTML);
  }

  /** Who has a refused capability, and what the caller has there instead, so
   * a person knows whom to ask and an agent which authorization to request. */
  private async capabilityHint(capability: string, record: ScopedToken | undefined,
    scope: { projectId?: string; organizationId?: string; taskId?: string }): Promise<string> {
    // Best effort: a refusal must stay a refusal even if its hint cannot be worked out.
    try { return await this.capabilityHintUnsafe(capability, record, scope); } catch { return ''; }
  }

  private async capabilityHintUnsafe(capability: string, record: ScopedToken | undefined,
    scope: { projectId?: string; organizationId?: string; taskId?: string }): Promise<string> {
    const authorization = this.deps.authorization;
    if (typeof authorization?.profile !== 'function' || typeof authorization.selectionForPrincipal !== 'function') return '';
    const organizationId = scope.organizationId ?? (scope.projectId ? await this.deps.store.projectOrganizationAsync(scope.projectId) : undefined)
      ?? record?.organizationId;
    const levels = ['viewer', 'developer', 'maintainer', 'administrator', 'superadmin', 'god'];
    const name = async (level: string) => (await authorization.profile(level, undefined, organizationId))?.name ?? level;
    let lowest: string | undefined;
    for (const level of levels) {
      const profile = await authorization.profile(level, undefined, organizationId);
      if (profile && allows(profile.capabilities, capability)) { lowest = level; break; }
    }
    const holders = !lowest ? '' : lowest === 'god' ? 'only God has it' : `${await name(lowest)} and above have it`;
    let current = '';
    const level = record ? await this.callerLevel(record, organizationId) : undefined;
    if (record?.kind === 'human' && record.principal.startsWith('user:') && organizationId)
      current = level ? `your authorization there is ${await name(level)}` : 'you have no authorization there';
    else if (level) current = `this task is authorized as ${await name(level)}`;
    const parts = [current, holders].filter(Boolean);
    return parts.length ? `. ${parts.join('; ').replace(/^./, (first) => first.toUpperCase())}.` : '';
  }

  /**
   * `GET /api/authorization/explain`: why the caller may or may not do one
   * thing, as the decision path in words (wiki features/permission-engine).
   * One of: `capability` (in `projectId`/`taskId`/`organizationId`), for the
   * caller or — with `task=<id>` — for that task as its next turn holds it;
   * `avatar=<id>` (may the caller, or `task`, call it in); `request=<kind>:<id>`
   * with `verb` (approve | deny | dismiss). It explains only what the caller
   * may see: another task, an Avatār or a request it cannot read is "not found".
   */
  private async explainAuthorization(reader: Principal, token: string, url: URL): Promise<{ status: number; body: unknown }> {
    const store = this.deps.store;
    const q = (name: string) => url.searchParams.get(name) ?? undefined;
    const readable = async (taskId: string) => !!(await store.getTask(taskId)) && await this.authz.can(token, 'task:read', { taskId });
    const subject = q('task');
    if (subject && !(await readable(subject))) return { status: 404, body: { error: `no task ${subject} you can read` } };
    const explained = async (decision: Decision) => ({ status: 200, body: await this.authz.explain(reader, decision) });
    const capability = q('capability');
    const avatarId = q('avatar');
    const requested = q('request');
    if ([capability, avatarId, requested].filter(Boolean).length !== 1)
      return { status: 400, body: { error: 'name one of capability, avatar or request (kind:id)' } };
    if (capability) {
      if (subject) return explained(await this.authz.authorize(reader, { kind: 'task-can', taskId: subject, capability,
        ...(q('projectId') ? { projectId: q('projectId') } : {}) } as never));
      return explained(await this.authz.authorize(reader, capability, { ...(q('projectId') ? { projectId: q('projectId') } : {}),
        ...(q('taskId') ? { taskId: q('taskId') } : {}), ...(q('organizationId') ? { organizationId: q('organizationId') } : {}) }));
    }
    if (avatarId) {
      const avatar = await store.getAvatar(avatarId);
      if (!avatar || !(await readable(avatarId))) return { status: 404, body: { error: `no Avatār ${avatarId} you can see` } };
      const { avatarEnabled } = await import('../platform/avatars.js');
      const task = subject ? await store.getTask(subject) : undefined;
      const person = task ? (await store.taskPersonUserId(task.id)) ?? null : undefined;
      return explained(await this.authz.authorize(reader, { kind: 'call-avatar', avatar, forPerson: person,
        projectId: task?.projectId ?? avatar.projectId, enabled: await avatarEnabled(store, avatar) } as never));
    }
    const [kind, id] = [requested!.slice(0, requested!.indexOf(':')), requested!.slice(requested!.indexOf(':') + 1)];
    const verb = q('verb') ?? 'approve';
    if (!['approve', 'deny', 'dismiss'].includes(verb)) return { status: 400, body: { error: 'verb must be approve, deny or dismiss' } };
    const organizationId = q('organizationId') ?? reader.token.organizationId ?? 'org_personal';
    const notFound = { status: 404, body: { error: `no ${kind} request ${id} you can see` } };
    let action: Record<string, unknown> | undefined;
    if (kind === 'credential') {
      const request = (await new VaultItems(store, undefined, undefined, organizationId).requests()).find((candidate) => candidate.id === id);
      if (request) action = { type: 'credential', request };
      if (request && !(await readable(request.taskId))) return notFound;
    } else if (kind === 'spend') {
      const request = await store.getPaymentSpendRequest(id).catch(() => undefined);
      if (!request || !(await readable(request.taskId))) return notFound;
      const card = request.cardId ? await store.getCard(request.cardId).catch(() => undefined) : undefined;
      action = { type: 'spend', request, ...(card ? { card } : {}) };
    } else if (kind === 'permission') {
      const request = (await new PermissionRequests(store, organizationId).requests()).find((candidate) => candidate.id === id);
      if (request) action = { type: 'permission', request, task: await store.getTask(request.taskId) };
      if (request && !(await readable(request.taskId))) return notFound;
    } else if (kind === 'authorization') {
      const request = (await new AuthorizationRequests(store, organizationId).requests()).find((candidate) => candidate.id === id);
      if (request) action = { type: 'authorization', request };
      if (request && !(await readable(request.target.taskId))) return notFound;
    } else return { status: 400, body: { error: 'request kinds: credential, spend, permission, authorization' } };
    if (!action) return notFound;
    return explained(await this.authz.authorize(reader, { kind: 'decide-request', organizationId, verb, ...action } as never));
  }

  /**
   * The gateway's authorization decision for one request: the capability its
   * route needs, the scope it is checked in, and whether the caller holds it.
   * The gate enforces it; `GET /api/authorization/me` reports it without
   * making the request, so the two cannot disagree.
   */
  private async routeDecision(token: string, authRecord: ScopedToken, session: Session, method: string, p: string, url: URL,
    requestedScope: { projectId?: string; taskId?: string; organizationId?: string }): Promise<RouteDecision> {
    const required = capabilityForRequest(method, p, url);
    if (!required) return { allowed: true, scope: requestedScope };
    // These endpoints operate on the authenticated calling task. Collaboration
    // additionally authorizes its target in the service after parsing the body.
    const callingTaskRoute = p === '/api/agent/git/publish'
      || p === '/api/agent/resource-candidates' || p === '/api/agent/collaboration/request'
      || /^\/api\/agent\/collaboration\/[^/]+\/cancel$/.test(p);
    const scope = callingTaskRoute && authRecord.taskId && authRecord.taskId !== '*'
      ? { ...requestedScope, taskId: authRecord.taskId } : requestedScope;
    const checked = (await this.authz.check(token, required, scope));
    // The project collection has no single scope. A project-only human may
    // enter it when at least one project grant permits discovery; the response
    // below is filtered project-by-project. No other unscoped route gets this
    // exception.
    const collectionAllowed = !checked.ok && p === '/api/projects' && method === 'GET' && !!session.userId && (
      // A member of any organization may enter (even before any project exists)
      // — the response is filtered project-by-project, so an empty org just
      // yields an empty list and the app lands on that org's dashboard rather
      // than the "no access" waiting room.
      (await this.deps.store.listOrganizations(session.userId)).length > 0 ||
      (await __asyncCollections.some((await this.deps.store.listProjects()), async (project) => allows((await this.personCaps(session, project.id)), required))));
    const organizationCollectionAllowed = !checked.ok && p === '/api/organizations' && !!session.userId && (
      method === 'POST' || (await __asyncCollections.some((await this.deps.store.listOrganizations(session.userId)), async (organization) =>
        allows((await this.personCaps(session, undefined, organization.id)), required)))
    );
    return { required, scope, checked, allowed: checked.ok || collectionAllowed || organizationCollectionAllowed };
  }

  /** The 403 message for a refused `routeDecision`. */
  private async routeRefusal(decision: RouteDecision & { required: string }, authRecord: ScopedToken): Promise<string> {
    const { required, checked, scope } = decision;
    if (['settings:read', 'settings:write'].includes(required)
      && (authRecord.organizationId || authRecord.projectId || authRecord.projectIds?.length))
      return 'This endpoint configures the shared installation and requires global authority (God). Use /api/organizations/:id/settings/:workflow or /api/settings/project/:id/:workflow for your authorized scope.';
    if (required === 'organization:wiki:write' && checked.missing === required) return ORGANIZATION_WIKI_WRITE_DENIED;
    const record = checked.record ?? authRecord;
    const request = permissionRequestFor(checked, record);
    return `${checked.reason ?? `missing capability ${required}`}${checked.missing ? (await this.capabilityHint(checked.missing, record, scope)) : ''}`
      + (request?.capabilities.length ? ` Ask for it with request_permission (capabilities: ${JSON.stringify(request.capabilities)}).` : '');
  }

  /** The authorization level a caller holds: a person's selection in the
   * organization, or the level its task was authorized at. */
  private async callerLevel(record: ScopedToken, organizationId: string | undefined): Promise<string | undefined> {
    if (record.kind === 'human' && record.principal.startsWith('user:'))
      return organizationId ? (await this.deps.authorization?.selectionForPrincipal?.(record.principal, organizationId))?.level : undefined;
    if (record.taskId === '*') return undefined;
    const levels = ['viewer', 'developer', 'maintainer', 'administrator', 'superadmin', 'god'];
    // An agent other than the main one may act with its own authority.
    const params = (await this.deps.store.getTask(record.taskId))?.params;
    const stored = (participantAuthorization(params, record.participant) ?? params?._authorization) as { level?: string; profileId?: string } | undefined;
    return [stored?.level, stored?.profileId, record.profileId].find((candidate) => candidate && levels.includes(candidate));
  }

  /** Whether the caller could make `method target`, decided exactly as the
   * gate decides it, without making the request. */
  private async routeCheck(req: http.IncomingMessage, authRecord: ScopedToken, method: string, target: string) {
    const url = new URL(target, 'http://gateway.invalid');
    const p = url.pathname;
    const result = (allowed: boolean, extra: Record<string, unknown> = {}) =>
      ({ method, path: target, capability: capabilityForRequest(method, p, url) ?? null, allowed, ...extra });
    const excluded = platformRequestPathError(target);
    if (excluded) return result(false, { reason: excluded });
    const scope = await this.requestScope(p, url);
    if (scope.conflict) return result(false, { reason: scope.conflict });
    const session = await this.auth(req, scope.projectId, scope.organizationId);
    if (!session) return result(false, { reason: 'unauthorized' });
    const record = (await this.deps.tokens.verify(session.apiToken)) ?? authRecord;
    const decision = await this.routeDecision(session.apiToken, record, session, method, p, url, scope);
    if (decision.allowed || !decision.required) return result(true);
    const organizationId = scope.organizationId ?? (scope.projectId ? await this.deps.store.projectOrganizationAsync(scope.projectId) : undefined);
    const request = permissionRequestFor(decision.checked, decision.checked.record ?? record, { projectId: scope.projectId, organizationId });
    return result(false, { reason: await this.routeRefusal(decision, record), ...(request ? { request } : {}) });
  }

  /** The 403 message when the caller lacks `capability`, or undefined when it holds it. */
  private async refusal(token: string, capability: string,
    scope: { projectId?: string; organizationId?: string; taskId?: string }): Promise<string | undefined> {
    const checked = await this.authz.check(token, capability, scope);
    if (checked.ok) return undefined;
    return `${checked.reason ?? `missing capability ${capability}`}${checked.missing ? (await this.capabilityHint(checked.missing, checked.record, scope)) : ''}`;
  }

  /** Make `method path` as the caller of `req` (its session cookie or bearer),
   * through this gateway's front door — every check a request of theirs gets —
   * and answer `res` with what it answered. */
  private async asCaller(req: http.IncomingMessage, res: http.ServerResponse, method: string, target: string, body: unknown) {
    if (!this.loopbackUrl) return this.json(res, 503, { error: 'the gateway is not listening yet' });
    const headers: Record<string, string> = { 'content-type': 'application/json', 'x-karmax-loopback': this.loopbackSecret };
    for (const name of ['cookie', 'authorization', 'user-agent', 'x-forwarded-proto', 'x-forwarded-for'] as const) {
      const value = req.headers[name];
      if (typeof value === 'string') headers[name] = value;
    }
    const answer = await fetch(new URL(target, this.loopbackUrl), { method, headers, body: JSON.stringify(body ?? {}), redirect: 'manual' });
    const text = await answer.text();
    res.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') ?? 'application/json; charset=utf-8',
      'x-karmax-cell': this.deps.cellId ?? 'local' });
    res.end(text);
  }

  private json(res: http.ServerResponse, status: number, obj: unknown) {
    const body = JSON.stringify(toPublicPayload(status >= 400 ? this.publicError(obj) : obj ?? null));
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8',
      'x-karmax-cell': this.deps.cellId ?? 'local' });
    res.end(body);
  }
  /** An error answer in plain words: never the command that failed, nor a
   * folder of this server's (publicErrorMessage). Every route answers
   * through `json`, so none can leak one. */
  private publicError(obj: unknown): unknown {
    if (!obj || typeof obj !== 'object' || typeof (obj as { error?: unknown }).error !== 'string') return obj ?? null;
    return { ...obj, error: publicErrorMessage((obj as { error: string }).error, serverRoots()) };
  }
  private downloadJson(res: http.ServerResponse, filename: string, obj: unknown) {
    const body = `${JSON.stringify(toPublicPayload(obj ?? null), null, 2)}\n`;
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="${filename.replace(/["\\\r\n]/g, '_')}"`,
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'content-length': String(Buffer.byteLength(body)),
      'x-karmax-cell': this.deps.cellId ?? 'local',
    });
    res.end(body);
  }
  private async githubCallbackPage(res: http.ServerResponse, status: number, message: string) {
    const name = escapeHtml((await this.siteName));
    const body = `<!doctype html><meta charset="utf-8"><title>${name} · GitHub</title><main style="font:16px system-ui;max-width:42rem;margin:12vh auto;padding:2rem"><h1>GitHub connection</h1><p>${escapeHtml(message)}</p><p><a href="/organization">Return to ${name}</a></p></main>`;
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'content-length': String(Buffer.byteLength(body)),
      'content-security-policy': SERVER_PAGE_CSP, 'x-karmax-cell': this.deps.cellId ?? 'local' });
    res.end(body);
  }
  private async paymentCallbackPage(res: http.ServerResponse, status: number, message: string) {
    const name = escapeHtml((await this.siteName));
    const body = `<!doctype html><meta charset="utf-8"><title>${name} · Stripe</title><main style="font:16px system-ui;max-width:42rem;margin:12vh auto;padding:2rem"><h1>Stripe connection</h1><p>${escapeHtml(message)}</p><p><a href="/organization">Return to ${name}</a></p></main>`;
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'content-length': String(Buffer.byteLength(body)),
      'content-security-policy': SERVER_PAGE_CSP, 'x-karmax-cell': this.deps.cellId ?? 'local' });
    res.end(body);
  }
  private async body(req: http.IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<any> {
    const value = await this.rawBody(req, maxBytes);
    if (!value.length) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(value.toString('utf8'));
    } catch {
      throw Object.assign(new Error('invalid JSON body'), { status: 400 });
    }
    // Every route reads named fields; `null`, a list or a bare value would fail
    // as a server error deep inside one.
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw Object.assign(new Error('the request body must be a JSON object'), { status: 400 });
    return parsed;
  }
  /** Read a request body into a Buffer, aborting if it exceeds `maxBytes`. */
  private async rawBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let total = 0;
    let exceeded = false;
    for await (const c of req) {
      total += (c as Buffer).length;
      if (total > maxBytes) {
        exceeded = true;
        continue;
      }
      if (!exceeded) chunks.push(c as Buffer);
    }
    await this.requestGuards.get(req)?.();
    if (exceeded) throw new AttachmentError(`upload too large (> ${maxBytes} bytes)`);
    return Buffer.concat(chunks);
  }
  /** Errors that name their own HTTP status (CapabilityError → 403,
   *  NotFoundError → 404, ValidationError → 400) carry it here, so every route
   *  answers alike instead of a handful wrapping locally and the rest 500ing. */
  /** Answer a handler-local failure as a 400 UNLESS the error names its own
   *  status. Several routes wrapped their body in `catch → 400`, which flattened
   *  a denial (403) and a bad identifier (404) into "your input was malformed". */
  private badRequest(res: http.ServerResponse, e: unknown) {
    return this.json(res, errorStatus(e, 400), { error: e instanceof Error ? e.message : String(e) });
  }
  /** Phrases of dictation a person may send (src/agent/transcription.ts). */
  private transcriptionAdmission?: import('../agent/transcription.js').TranscriptionAdmission;
  /** Reports a person may file: 20 an hour each. Each is one write to a counted event. */
  private errorReportAdmission = (() => {
    const recent = new Map<string, number[]>();
    return { admit: (by: string): boolean => {
      const now = Date.now();
      const kept = (recent.get(by) ?? []).filter((at) => now - at < 3600_000);
      if (kept.length >= 20) { recent.set(by, kept); return false; }
      kept.push(now);
      recent.delete(by); recent.set(by, kept);
      if (recent.size > 5_000) recent.delete(recent.keys().next().value!);
      return true;
    } };
  })();
  private fail(res: http.ServerResponse, e: unknown, req?: http.IncomingMessage) {
    // The client went away mid-request (a closed tab, a reload, lost signal):
    // nobody is left to answer and nothing in tavya failed, so it is no bug to
    // report. The metrics count it as a 499, like any request closed unanswered.
    if (clientWentAway(e, req)) { res.destroy(); return; }
    const status = errorStatus(e, e instanceof AttachmentError && /too large/i.test(e.message) ? 413 : 500);
    // A 500 is a request nothing expected to fail: a bug to fix (wiki
    // features/error-reports). Other 5xx name a cause of their own (busy, a
    // provider down) and are answered as such.
    if (status === 500) reportError({ kind: 'request', error: e,
      where: `${req?.method ?? 'request'} ${routeTemplate((req?.url ?? '').split('?')[0] ?? '')}` });
    // Too late for an answer of its own: end the response, so the client is
    // not left waiting for the socket to time out.
    if (res.headersSent) { res.destroy(); return; }
    try {
      this.json(res, status,
        { error: e instanceof URIError ? 'malformed address: a %-escape in it is not valid' : String((e as Error)?.message ?? e),
          ...grantRefusal(e), ...(e instanceof AuthorizationGrantError ? e.gap : {}) });
    } catch {
      res.destroy();
    }
  }
}

/** What `/api/vault/fill` may type into a page, per item type. */
const BROWSER_FILL_FIELDS: Partial<Record<VaultItemType, string[]>> = {
  login: ['username', 'password', 'totp'],
  'api-key': ['secret'],
  'ssh-key': ['privateKey'],
};

/** A request's vault item `type`: absent on an update, which keeps the stored
 * one; anything else is checked by `VaultItems.save`. */
function vaultItemType(value: unknown): VaultItemType | undefined {
  return value === undefined || value === null || value === '' ? undefined : String(value) as VaultItemType;
}

/** A task's live view may be unavailable (no running workflow), and routes
 * then fall back to its stored view. A refusal must never take that path: the
 * stored view would be served without the caller's own access check. */
function liveViewUnavailable(error: unknown): undefined {
  if (error instanceof CapabilityError) throw error;
  return undefined;
}

/** Keep a service's loopback redirect inside the authenticated preview proxy.
 * External HTTP(S) redirects remain explicit; non-web schemes are discarded. */
export function previewLocation(taskId: string, port: number, value: string,
  proxyBase = `/api/tasks/${encodeURIComponent(taskId)}/preview/${port}`): string | undefined {
  try {
    const target = new URL(value, `http://localhost:${port}`);
    if (!['http:', 'https:'].includes(target.protocol)) return undefined;
    if (['localhost', '127.0.0.1', '0.0.0.0', '::1'].includes(target.hostname)) {
      return `${proxyBase}${target.pathname}${target.search}${target.hash}`;
    }
    return target.toString();
  } catch {
    return undefined;
  }
}

function previewAccessTtlMs(): number {
  const value = Number(process.env.KARMAX_REVIEW_PREVIEW_TTL_MS);
  return Number.isFinite(value) && value >= 60_000 ? Math.min(value, 24 * 60 * 60_000) : 8 * 60 * 60_000;
}

function reviewPorts(view: import('../domain/types.js').TaskView | undefined): Set<number> {
  const ports = new Set<number>();
  for (const action of view?.reviewInfo?.actions ?? []) {
    for (const value of action.openUrls ?? []) {
      try {
        const url = new URL(value);
        if (!['localhost', '127.0.0.1', '0.0.0.0', '::1'].includes(url.hostname)) continue;
        const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
        if (Number.isInteger(port) && port > 0 && port <= 65_535) ports.add(port);
      } catch { /* non-URL review text is not a preview declaration */ }
    }
  }
  return ports;
}

const SCIM_USER_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:User';
const SCIM_GROUP_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:Group';
function scimUser(user: { id: string; email: string; name: string }, active = true) {
  return { schemas: [SCIM_USER_SCHEMA], id: user.id, userName: user.email, displayName: user.name,
    name: { formatted: user.name }, emails: [{ value: user.email, primary: true }], active };
}
function scimGroup(team: { id: string; name: string }, members: Array<{ userId: string }>) {
  return { schemas: [SCIM_GROUP_SCHEMA], id: team.id, displayName: team.name,
    members: members.map((member) => ({ value: member.userId })) };
}
function scimList(Resources: unknown[]) {
  return { schemas: ['urn:ietf:params:scim:api:messages:2.0:ListResponse'], totalResults: Resources.length,
    startIndex: 1, itemsPerPage: Resources.length, Resources };
}

function prometheusMetrics(snapshot: Record<string, unknown>): string {
  const lines = [`# HELP karmax_info ${BRAND} control-plane information.`, '# TYPE karmax_info gauge', 'karmax_info 1'];
  const scalar = (name: string, help: string, value: unknown) => {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name} ${Number(value ?? 0)}`);
  };
  scalar('karmax_organizations', 'Organizations in this cell.', snapshot.organizations);
  scalar('karmax_projects', 'Projects in this cell.', snapshot.projects);
  scalar('karmax_event_cursor', 'Latest durable gateway event sequence.', snapshot.eventCursor);
  scalar('karmax_database_bytes', 'Control-plane database bytes.', snapshot.databaseBytes);
  const grouped = (metric: string, help: string, values: unknown) => {
    lines.push(`# HELP ${metric} ${help}`, `# TYPE ${metric} gauge`);
    for (const [state, count] of Object.entries((values ?? {}) as Record<string, unknown>))
      lines.push(`${metric}{state="${state.replace(/["\\]/g, '_')}"} ${Number(count)}`);
  };
  grouped('karmax_tasks', 'Tasks by durable status.', snapshot.tasks);
  grouped('karmax_worlds', 'World generations by lifecycle state.', snapshot.worlds);
  grouped('karmax_runner_leases', 'Runner leases by state.', snapshot.runnerLeases);
  grouped('karmax_executions', 'Interactive executions by state.', snapshot.executions);
  grouped('karmax_deliveries', 'Notification outbox rows by state.', snapshot.deliveries);
  return `${lines.join('\n')}\n`;
}

function isWorkflowGone(error: unknown): boolean {
  const value = error as { name?: string; message?: string };
  return value?.name === 'WorkflowNotFoundError' || /workflow.*(?:not found|already (?:closed|completed|terminated))/i.test(value?.message ?? '');
}

function isWorldGone(error: unknown): boolean {
  const value = error as { message?: string; status?: number };
  return value?.status === 404
    || /(?:not found|does not exist|no longer exists|already (?:destroyed|removed)|no such sandbox|no world)/i.test(value?.message ?? '');
}

/** Headers for agent- or repository-authored bytes served on the console origin.
 *  Inert types (images, PDF, video, text) render inline. Active documents —
 *  `text/html`, `image/svg+xml` — render inline too, but under a CSP `sandbox`
 *  that gives the document an opaque origin: scripts run (so an HTML report
 *  works), but the page cannot read the console's cookies or storage, nor make
 *  a credentialed request to it. Everything else is a download. */
const INERT_MEDIA = /^(?:image\/(?:png|jpeg|gif|webp|avif)|application\/pdf|video\/(?:mp4|webm|quicktime)|audio\/(?:mpeg|mp4|wav|ogg|flac)|text\/(?:plain|csv)|application\/json)(?:;|$)/i;
const ACTIVE_DOCUMENT_MEDIA = /^(?:text\/html|image\/svg\+xml|application\/xhtml\+xml)(?:;|$)/i;
export function untrustedContentHeaders(mediaType: string, filename: string): Record<string, string> {
  const name = filename.replace(/["\\\r\n]/g, '_');
  const inert = INERT_MEDIA.test(mediaType);
  const active = ACTIVE_DOCUMENT_MEDIA.test(mediaType);
  return {
    'content-type': inert || active ? mediaType : 'application/octet-stream',
    'content-disposition': `${inert || active ? 'inline' : 'attachment'}; filename="${name}"`,
    'content-security-policy': active
      ? "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads; form-action 'none'"
      : "sandbox; default-src 'none'",
    'x-content-type-options': 'nosniff',
  };
}

/** {@link untrustedContentHeaders}, saved to disk instead of shown when `download`
 *  (a cross-origin `<a download>` is ignored by browsers, so the server must say it). */
export function artifactHeaders(mediaType: string, filename: string, download = false): Record<string, string> {
  const headers = untrustedContentHeaders(mediaType, filename);
  return download ? { ...headers, 'content-disposition': headers['content-disposition']!.replace(/^inline/, 'attachment') } : headers;
}

/** For the gateway's own static pages (callbacks, a stopped preview): markup and
 *  inline styles only, never framed, nothing to submit. */
const SERVER_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

const PREVIEW_STOPPED_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark">
<title>Preview stopped</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;
font:15px/1.5 system-ui,sans-serif;color:CanvasText;background:Canvas}main{max-width:26rem;padding:2rem;text-align:center}
h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:0;opacity:.7}</style></head><body><main><h1>This preview has stopped</h1>
<p>Start it again from the task's Review.</p></main></body></html>`;

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

/** Expand ~ / $HOME in repo paths so a configured repo resolves to a real dir. */
function normalizeConfig(
  config: ProjectConfig = {},
  defaultHostedProvider = false,
  hosted = process.env.KARMAX_DEPLOYMENT === 'hosted',
): ProjectConfig {
  if (hosted) {
    if (config.remote === 'none')
      throw new ValidationError('Hosted GitHub projects cannot use remote policy "none"; use "pr" or the advanced direct-push policy.');
    // An absent policy is the hosted default, decided where it is read
    // (effectiveProjectConfig): `pr`, or `push` on repositories tavya hosts.
    const worldProvider = config.worldProvider ?? (defaultHostedProvider
      ? process.env.KARMAX_CLOUD_WORLD_PROVIDER?.trim() || 'any'
      : undefined);
    if (runsOnHost(worldProvider))
      throw new Error('hosted projects require a remote world provider');
    if (worldProvider) config = { ...config, worldProvider };
  }
  if (Array.isArray(config.repos)) {
    return { ...config, repos: config.repos.filter(Boolean).map(expandPath) };
  }
  return config;
}

function hostedSettingsValues(values: Record<string, unknown>, hosted: boolean): Record<string, unknown> {
  if (hosted && values.remote === 'none')
    throw new ValidationError('Hosted GitHub projects cannot use remote policy "none"; use "pr" or the advanced direct-push policy.');
  return values;
}

const EXECUTION_CONFIG_KEYS = ['worldProvider', 'runnerPoolId', 'resources', 'network', 'environment', 'monthlyBudgetMicros', 'hibernateAfterMs', 'region'] as const;

function pickExecutionConfig(config: ProjectConfig): Partial<ProjectConfig> {
  return Object.fromEntries(EXECUTION_CONFIG_KEYS.filter((key) => config[key] !== undefined).map((key) => [key, config[key]])) as Partial<ProjectConfig>;
}

function applyExecutionOverride(config: ProjectConfig, override: Record<string, unknown>): ProjectConfig {
  const next: Record<string, unknown> = { ...config };
  for (const key of EXECUTION_CONFIG_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(override, key)) continue;
    if (override[key] == null) delete next[key];
    else next[key] = override[key];
  }
  return next as ProjectConfig;
}

function projectRepositoryDirectories(project: Project): string[] {
  return (project.config.repos ?? []).map(localRepositoryDirectory).filter((value): value is string => Boolean(value));
}

function localRepositoryDirectory(source: string): string | undefined {
  const local = expandPath(source);
  if (fs.existsSync(local)) return local;
  const managed = managedRepoPath(source);
  return fs.existsSync(managed) ? managed : undefined;
}

/** Every project repository's tracked files: this host's checkout when it has
 * one, else the GitHub default branch (hosted projects keep no checkout). */
async function projectRepositoryFiles(project: Project, store: Store,
  githubApp?: import('../integrations/github-app.js').GitHubAppService): Promise<RepositoryFiles[]> {
  const { localRepositoryFiles } = await import('../store/project-environment.js');
  const { remoteName } = await import('../world/provision-git.js');
  const repos: RepositoryFiles[] = [];
  for (const source of project.config.repos ?? []) {
    const dir = localRepositoryDirectory(source);
    if (dir) repos.push(localRepositoryFiles(dir, remoteName(source)));
  }
  if (githubApp) for (const { repository } of await store.listProjectRepositories(project.id)) {
    if (repos.some((repo) => repo.name === repository.name)) continue;
    const files = await githubApp.rootEntries(repository);
    if (files) repos.push({ name: repository.name, files, read: (file) => githubApp.fileContents(repository, file) });
  }
  return repos;
}

/** Names each repository's `.env.example` (or `.sample`, `.template`) declares;
 * values are never read from them. */
async function discoverEnvironmentNames(project: Project, store: Store,
  githubApp?: import('../integrations/github-app.js').GitHubAppService): Promise<Array<{ name: string; repository: string }>> {
  const found: Array<{ name: string; repository: string }> = [];
  for (const repository of await projectRepositoryFiles(project, store, githubApp)) {
    const names = new Set<string>();
    for (const file of ['.env.example', '.env.sample', '.env.template']) {
      if (!repository.files.includes(file)) continue;
      const text = await repository.read(file).catch(() => undefined);
      for (const line of (text ?? '').split('\n')) {
        const match = line.trim().match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
        if (match) names.add(match[1]!);
      }
    }
    found.push(...[...names].sort().map((name) => ({ name, repository: repository.name })));
  }
  return found;
}

/** World checkout names of a project's repositories: what a resource's
 * `repository` names (as `ProjectEnvironmentSpec.install` keys do). */
async function projectRepositoryNames(project: Project, store: Store): Promise<string[]> {
  const { remoteName } = await import('../world/provision-git.js');
  return [...new Set([...(project.config.repos ?? []).map(remoteName),
    ...(await store.listProjectRepositories(project.id)).map(({ repository }) => repository.name)])];
}

/** Pin a location to its repository: the one its first path segment names
 * (`web/.env`, as the console shows places), else the only one. A pinned
 * location stays put when a project gains a second repository (an unpinned
 * one would move from that checkout to the workspace root). */
function anchorLocation(location: WorldLocation, repositories: string[]): WorldLocation {
  if (location.repository !== undefined) return location;
  const normalized = location.path.replace(/\\/g, '/').replace(/^\.\//, '');
  const [first, ...rest] = normalized.split('/');
  if (rest.length && repositories.includes(first!)) return { path: rest.join('/'), repository: first! };
  return repositories.length === 1 ? { path: normalized, repository: repositories[0]! } : { path: normalized };
}

interface SecretEntry { name: string; value: string; target: ResourceTarget }

/** What a secrets POST asks for. A destination (`file`, optionally
 * `repository`) that is a `.env` file makes each variable a line of it;
 * another file takes a single value whole; none exports the variables to
 * every command. */
function secretEntries(body: Record<string, unknown>, repositories: string[]): SecretEntry[] {
  const repository = typeof body.repository === 'string' && body.repository ? body.repository : undefined;
  if (repository !== undefined && !repositories.includes(repository))
    throw new Error(`this project has no repository named "${repository}"`);
  const file = typeof body.file === 'string' && body.file.trim() ? body.file.trim()
    : repository !== undefined ? '.env' : undefined;
  const location = file === undefined ? undefined : anchorLocation({ path: file, ...(repository ? { repository } : {}) }, repositories);
  const variable = (name: string, value: string): SecretEntry => location
    ? { name: dotenvSecretName(location, name), value, target: { kind: 'environment', name, dotenv: location } }
    : { name, value, target: { kind: 'environment', name } };
  if (typeof body.env === 'string') {
    if (location && !dotenvFile(location.path)) throw new Error('pasted variables go into a .env file');
    return parseDotenv(body.env).map(({ name, value }) => variable(name, value));
  }
  if (!body.name) return [];
  const name = String(body.name), value = body.value == null ? '' : String(body.value);
  return [location && !dotenvFile(location.path) ? { name, value, target: { kind: 'path', ...location } } : variable(name, value)];
}

/** The stored secret a POST entry updates: the same variable in the same
 * place, or the same file. A bare variable may still replace a file secret of
 * its name, as before destinations existed. */
function sameSecretDestination(resource: ResourceAttachment, entry: SecretEntry, repositories: string[]): boolean {
  const same = (a: WorldLocation, b: WorldLocation) => {
    const [x, y] = [anchorLocation(a, repositories), anchorLocation(b, repositories)];
    return x.repository === y.repository && x.path.replace(/^\.\//, '') === y.path.replace(/^\.\//, '');
  };
  const { target } = resource;
  if (entry.target.kind === 'path') return target.kind === 'path' && same(target, entry.target);
  if (entry.target.kind !== 'environment') return false;
  if (entry.target.dotenv) return target.kind === 'environment' && target.name === entry.target.name
    && Boolean(target.dotenv) && same(target.dotenv!, entry.target.dotenv);
  return (target.kind === 'environment' && !target.dotenv && target.name === entry.target.name)
    || (target.kind === 'path' && resource.name === entry.name);
}

/** How the secrets API describes where a secret goes. */
function secretDestination(target: ResourceTarget): { file?: string; variable?: string; repository?: string;
  dotenv?: WorldLocation } {
  if (target.kind === 'path') return { file: target.path, ...(target.repository !== undefined ? { repository: target.repository } : {}) };
  if (target.kind === 'environment') return { variable: target.name, ...(target.dotenv ? { dotenv: target.dotenv } : {}) };
  return {};
}

function redactResource(resource: ResourceAttachment): Omit<ResourceAttachment, 'credentialHandles'> & { credentialConfigured: boolean } {
  const { credentialHandles, ...safe } = resource;
  return { ...safe, credentialConfigured: credentialHandles.length > 0 };
}

/** Source keys that carry a resource's provenance and authority: which vault
 * item it projects, and whether it is a task's staged candidate. Only the
 * server sets them; a request keeps whatever is stored. */
const RESERVED_SOURCE_KEYS = ['vaultItemId', 'vaultField', 'vaultItemLabel', 'vaultItemType', 'candidate', 'createdByTaskId'];

function withReservedSource(requested: Record<string, unknown>, stored: Record<string, unknown>): Record<string, unknown> {
  const source = Object.fromEntries(Object.entries(requested).filter(([key]) => !RESERVED_SOURCE_KEYS.includes(key)));
  for (const key of RESERVED_SOURCE_KEYS) if (key in stored) source[key] = stored[key];
  return source;
}

/** A resource that now holds its own secret no longer projects a vault item. */
function withoutVaultProjection(source: Record<string, unknown>): Record<string, unknown> {
  const { vaultItemId: _item, vaultField: _field, vaultItemLabel: _label, vaultItemType: _type, ...rest } = source;
  return rest;
}

const cliGitCredentialsKey = (organizationId: string) => `cli-git-credentials:${organizationId}`;

function stagedResourceCandidate(resource: ResourceAttachment): boolean {
  return resource.enabled === false && resource.source.candidate === true;
}

function redactResourceRevision(revision: ResourceRevision | undefined): Omit<ResourceRevision, 'sealedRef'> | undefined {
  if (!revision) return undefined;
  const { sealedRef: _sealedRef, ...safe } = revision;
  return safe;
}

function normalizeResourceTarget(value: unknown, driver: string, name: string): ResourceTarget {
  if (value && typeof value === 'object') {
    const target = value as Record<string, unknown>;
    const location = (value: Record<string, unknown>): WorldLocation => ({ path: String(value.path ?? ''),
      ...(typeof value.repository === 'string' ? { repository: value.repository } : {}) });
    if (target.kind === 'path') return { kind: 'path', ...location(target) };
    if (target.kind === 'environment' && target.dotenv && typeof target.dotenv === 'object')
      return { kind: 'environment', name: String(target.name ?? ''), dotenv: location(target.dotenv as Record<string, unknown>) };
    if (target.kind === 'environment' || target.kind === 'service') return { kind: target.kind, name: String(target.name ?? '') };
  }
  const variable = name.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^([^A-Z_])/, '_$1') || 'RESOURCE';
  return ['secret@1', 'service@1', 'database@1'].includes(driver)
    ? { kind: driver === 'service@1' || driver === 'database@1' ? 'service' : 'environment', name: variable }
    : { kind: 'path', path: `resources/${name.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-') || 'data'}` };
}

function isSnapshotResourceDriver(driver: string): boolean { return snapshotResource(driver); }

function decodeResourceFiles(value: unknown): Array<{ path: string; data: Buffer }> {
  if (!Array.isArray(value)) throw new Error('files must be an array');
  let bytes = 0;
  return value.map((entry, index) => {
    if (!entry || typeof entry !== 'object') throw new Error(`file ${index + 1} is invalid`);
    const file = entry as Record<string, unknown>;
    const relative = String(file.path ?? '');
    if (!relative) throw new Error(`file ${index + 1} has no path`);
    const data = Buffer.from(String(file.data ?? ''), file.encoding === 'utf8' ? 'utf8' : 'base64');
    bytes += data.length;
    if (bytes > 512 * 1024 * 1024) throw new Error('resource import exceeds 512 MiB JSON upload limit; use a local directory import or runner uploader');
    return { path: relative, data };
  });
}

const RESOURCE_UPLOAD_PART_BYTES = 8 * 1024 * 1024;
interface ResourceUploadPart { objectKey: string; bytes: number; sha256: string }
interface ResourceUploadSession {
  id: string; organizationId: string; projectId: string; attachmentId: string;
  storageLocationId?: string;
  files: Record<string, { parts: ResourceUploadPart[]; bytes: number }>;
  bytes: number; createdAt: number; expiresAt: number;
}
function resourceUploadKey(id: string): string { return `resource-upload:${id}`; }
async function resourceUploadSession(store: Store, id: string): Promise<ResourceUploadSession | undefined> {
  try { return JSON.parse((await store.kvGet(resourceUploadKey(id))) ?? '') as ResourceUploadSession; } catch { return undefined; }
}
function safeUploadPath(value: string): boolean {
  return Boolean(value && value.length <= 1024 && !value.startsWith('/') && !value.includes('\\')
    && !value.split('/').includes('..') && !value.includes('\0'));
}
function resourceUploadObjectKey(upload: ResourceUploadSession, relative: string, part: number): string {
  const file = crypto.createHash('sha256').update(relative).digest('hex');
  return `resource-uploads/${upload.organizationId}/${upload.id}/${file}/${part}.bin`;
}
async function* uploadedFileChunks(objects: ObjectStore, parts: ResourceUploadPart[]): AsyncGenerator<Buffer> {
  for (const part of parts) {
    const data = await objects.get(part.objectKey);
    if (data.length !== part.bytes || crypto.createHash('sha256').update(data).digest('hex') !== part.sha256)
      throw new Error('resource upload part failed integrity verification');
    yield data;
  }
}

async function discardResourceUpload(store: Store, upload: ResourceUploadSession, objects: ObjectStore,
  storage?: import('../store/storage-locations.js').StorageLocationService): Promise<void> {
  await Promise.allSettled(Object.values(upload.files).flatMap((record) => record.parts)
    .map((part) => objects.delete(part.objectKey)));
  (await store.kvDelete(resourceUploadKey(upload.id)));
  (await storage?.releaseUpload(upload.id));
}

/** Abandoned browser uploads are durable only for their 24-hour resume window.
 * Sweep opportunistically whenever another upload begins; S3 lifecycle rules
 * remain a second safety net for a completely idle installation. */
async function cleanupExpiredResourceUploads(store: Store,
  resources: import('../world/resources.js').ProjectResourceService, fallback: ObjectStore): Promise<void> {
  for (const entry of (await store.kvEntries('resource-upload:'))) {
    let upload: ResourceUploadSession;
    try { upload = JSON.parse(entry.value) as ResourceUploadSession; } catch { (await store.kvDelete(entry.key)); continue; }
    if (upload.expiresAt >= Date.now()) continue;
    let objects = fallback;
    try {
      if (upload.storageLocationId) objects = (await resources.storageLocationService()?.objectStore(upload.storageLocationId)) ?? fallback;
      else {
        const attachment = (await store.getResourceAttachment(upload.attachmentId));
        if (attachment) objects = (await resources.objectStoreFor(attachment));
      }
    } catch { continue; } // preserve metadata so a temporarily unavailable customer bucket can be retried
    await discardResourceUpload(store, upload, objects, resources.storageLocationService());
  }
}

/** A request's path with its ids taken out, so one route's failures group as one. */
function routeTemplate(path: string): string {
  return path.split('/').map((segment) => /^[a-z]{2,12}_[a-z0-9]{8,}$/i.test(segment) || /^\d+$/.test(segment)
    || /^[0-9a-f-]{16,}$/i.test(segment) ? ':id' : segment).join('/').slice(0, 200);
}

/** `?attempt=`: which attempt of the task `?task=` names, counted from 1. */
function attemptParam(value: string): number {
  const attempt = Number(value);
  if (!Number.isInteger(attempt) || attempt < 1) throw new ValidationError('attempt is a whole number, counted from 1');
  return attempt;
}

/** A wiki page the version asked for does not have, said with which version that was. */
async function wikiPageMissing(page: string, view: { taskId?: string; branch?: string } | undefined, store: Store): Promise<string> {
  const task = view?.taskId ? await store.getTask(view.taskId) : undefined;
  const where = task ? ` in task ${taskViewLabel(task.num, (task.attemptNumber ?? 1) > 1 ? task.attemptNumber : undefined)}'s version of the wiki`
    : view?.branch && view.branch !== 'main' ? ` on wiki branch ${view.branch}` : ' in the wiki';
  return `There is no page ${page || '(none named)'}${where}`;
}

/** A Computer from a computer-route query: provider, cpu, memoryMb, diskGb,
 * region, flavor, network (full | basic | allowlist) and maxPriceMicrosPerHour;
 * undefined when it names none of them (the defaults as they stand). */
function computerQuery(query: URLSearchParams): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  for (const key of ['provider', 'cpu', 'memoryMb', 'diskGb', 'region', 'flavor', 'maxPriceMicrosPerHour', 'hibernateAfterDays']) {
    const value = query.get(key);
    if (value != null && value !== '') out[key] = value;
  }
  const network = query.get('network');
  if (network === 'basic') out.network = { unrestricted: true, basic: true };
  else if (network === 'allowlist') out.network = { unrestricted: false };
  else if (network === 'full') out.network = { unrestricted: true };
  return Object.keys(out).length ? out : undefined;
}
