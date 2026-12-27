import { buildVersionedBundle } from './packages/bundle.js';
import { personActed } from './platform/live-flow-facts.js';
import { reportError } from './platform/error-reports.js';
import { authHosts } from './auth/origins.js';
import { temporalConnectionFromEnv } from './temporal/connection-env.js';
import { createExecutionServices } from './runtime/execution-services.js';
import { watchProcessStalls } from './runtime/stall-watch.js';
import { quietProcessReport } from './runtime/process-report.js';
import { AsyncInterval } from './util/async-interval.js';
import * as __asyncCollections from './util/async-collections.js';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ensurePaths, paths } from './config/paths.js';
import { startDevServer, watchDevServer } from './temporal/dev-server.js';
import { makeClient } from './temporal/client.js';
import { WorkerManager, terminateOnWorkerFailure } from './temporal/worker-pool.js';
import { WorkerProcessManager } from './temporal/worker-process.js';
import { deriveProcessSnapshotFrom } from './platform/derive-metrics.js';
import { workflowCacheSize, workflowTaskConcurrency } from './temporal/worker.js';
import { noteFollowUpEvent, wireFollowUpWakes } from './activities/follow-up-wakes.js';
import { memoryBudget } from './runtime/memory-budget.js';
import { ForeignEventRelay } from './contrib/foreign-event-relay.js';
import { TASK_QUEUE } from './temporal/config.js';
import { WorkflowManager } from './packages/manager.js';
import { WorkflowRepoLoader } from './packages/repo.js';
import { openStore } from './store/db.js';
import { defaultProvider } from './agent/adapters.js';
import { KarmaxBus } from './contrib/bus.js';
import { CredentialBroker } from './autonomy/broker.js';
import { openSecretVault } from './autonomy/vault-backend.js';
import { resolveVaultScopes } from './autonomy/vault-scopes.js';
import { INSTALLATION_SCOPE } from './autonomy/vault-keys.js';
import { EmailService, type OutboundEmailConfig } from './autonomy/email.js';
import { GitProfiles, inheritPersonalGithubProfile, userGitScope } from './autonomy/git-profiles.js';
import { KarmaxApi } from './platform/api.js';
import { ContributionRegistry } from './contrib/registry.js';
import { Overlays } from './store/overlays.js';
import { askImageFor } from './store/form-media.js';
import { Gateway } from './gateway/server.js';
import { RemoteAccessController, remoteAccessPlan } from './remote/access.js';
import { withTimeout } from './util/timeout.js';
import { claimWorkerOwnership, duplicateInstanceMessage, registerAppInstance } from './util/instance.js';
import { AuthorizationService } from './platform/authorization.js';
import { IdentityService, type GitHubAuthorization } from './auth/identity.js';
import { siteNameOf, BRAND } from './domain/brand.js';
import { startGithubUsageFlush } from './integrations/github-http.js';
import { GitHubAppService, GITHUB_APP_PRIVATE_KEY_HANDLE, GITHUB_APP_WEBHOOK_SECRET_HANDLE,
  GITHUB_APP_CLIENT_SECRET_HANDLE } from './integrations/github-app.js';
import { GitHubDeploymentMonitor } from './integrations/github-deployment-monitor.js';
import { WorldLifecycleManager } from './world/runners.js';
import { LoginSandboxes } from './agent/login-sandbox.js';
import { BrowserDeliveryAdapter, DeliveryDispatcher, WebhookDeliveryAdapter } from './collaboration/delivery.js';
import { PushDeliveryAdapter, vaultVapidKeys } from './collaboration/push-delivery.js';
import { DesktopPushSockets } from './collaboration/desktop-push.js';
import { PresenceBoard } from './collaboration/presence.js';
import { NativePush } from './collaboration/native-push.js';
import { hydrateEnvFile, loadSecretFiles, validateDeployment } from './config/deployment.js';
import { WorldHandoffService } from './world/handoff.js';
import { sweepOrphanedServiceContainers } from './world/services.js';
import { spawnReplacementProcess, worldLandedInCheckout } from './util/live-restart.js';
import { EntitlementQueueReconciler } from './platform/entitlement-queue-reconciler.js';
import { beginRuntimeLifecycle, endRuntimeLifecycle } from './util/runtime-lifecycle.js';
import type { WorldHandle } from './world/types.js';
import { DeployDrain, SHUTDOWN_BACKSTOP_MS } from './runtime/deploy-drain.js';
import { foreignProcessesLive, probeForeignAnchors } from './util/process-liveness.js';
import type { DeliveryChannel, KarmaxEvent } from './domain/types.js';

/** Bytes of agent conversation records one hourly run moves to the object store. */
const HISTORY_ARCHIVE_RUN_BYTES = 8 * 1024 ** 3;
const VERSION = '1.0.0';
/** Database connections the gateway of an app draining beside its successor keeps,
 * once people are on the successor (wiki planned/deploy-drain). */
const DRAINING_GATEWAY_POOL_SIZE = 4;

/**
 * Keep a stray rejection from taking the whole app down.
 *
 * Node ≥22 exits the process on an unhandled rejection. karmax is a long-lived
 * server whose background loops are fire-and-forget by design (the delivery
 * dispatcher, the mail poller, the trigger scheduler, the lifecycle sweep), so a
 * single transient SQLITE_BUSY or a provider timeout in any one of them would
 * otherwise kill the gateway, the worker, and every in-flight agent turn with it.
 *
 * This deliberately logs rather than swallows: the stack still reaches the
 * operator, and each loop remains responsible for its own error handling. It is a
 * backstop against total loss, not a licence to skip `.catch`.
 *
 * INTENDED: `uncaughtException` is NOT handled here. A synchronous throw that
 * escaped every frame leaves state unknown, and Node's default (crash) is the
 * right answer — the supervisor restarts into a clean process. Only the
 * rejection case, where the failure is confined to one awaited chain, is caught.
 */
function installProcessGuards(): void {
  // No diagnostic report a dependency asks for may resolve socket names on this loop (tavya-error e009eba06ae68e7e).
  quietProcessReport();
  process.on('unhandledRejection', (reason) => {
    console.error('  ⚠ unhandled rejection (app kept running):', reason instanceof Error ? reason.stack ?? reason.message : reason);
    reportError({ kind: 'rejection', error: reason, where: 'gateway process' });
  });
}

/** How often to re-check the task index against live workflows. Each pass is one
 *  bounded `describe` per non-terminal task, so it stays cheap at list scale. */
const RECONCILE_INTERVAL_MS = 60_000;

async function main() {
  installProcessGuards();
  // Both before anything reads process.env, and in this order: the env file may
  // itself name a NAME_FILE secret.
  const envFile = hydrateEnvFile(process.env, (filename) => fs.readFileSync(filename, 'utf8'));
  await loadSecretFiles(process.env, (filename) => fs.readFileSync(filename, 'utf8'));
  const deployment = validateDeployment();
  const workerMode = process.env.KARMAX_WORKER_MODE ?? 'combined';
  if (!['combined', 'process'].includes(workerMode)) throw new Error('invalid KARMAX_WORKER_MODE');
  const separateWorker = workerMode === 'process';
  if (separateWorker && (process.platform !== 'linux' || !/^postgres(?:ql)?:\/\//i.test(process.env.KARMAX_DATABASE_URL ?? '')))
    throw new Error('process worker mode requires Linux and PostgreSQL');
  let startupReady = false;
  const startupJobs: Array<() => Promise<unknown>> = [];
  let startupMaintenance: Promise<unknown> | undefined;
  let eventRelay: ForeignEventRelay | undefined;
  const p = ensurePaths();
  const { provider, reason } = defaultProvider();

  console.log(`\n  ${BRAND} ` + VERSION + '  — an AI-era todo list on a durable substrate\n');
  if (envFile) console.log(`  • Operator settings from ${envFile}`);

  // Duplicate app-instance guard (karmax#4): more than one worker against the
  // same Temporal queue is a correctness bug, not just excess RAM. A duplicate
  // can claim an activity and disappear or run it under divergent code while the
  // UI is served by another process. Graceful restart releases before spawning
  // its successor, so refusing a genuinely live duplicate is safe.
  const instance = registerAppInstance();
  if (instance.others.length) {
    instance.release();
    throw new Error(duplicateInstanceMessage(p.home, instance.others));
  }
  // The combined runtime participates in worker ownership too. A future split
  // primary may have exited while its child is still being terminated; acquiring
  // only app.lock would allow overlapping pollers during that transition.
  const releaseWorker = !separateWorker && process.platform === 'linux' ? await claimWorkerOwnership(p.home) : () => {};
  const workflows = new WorkflowManager(
    { refresh: (packages) => workerManager.refresh(packages) },
    new WorkflowRepoLoader(p.workflows),
    undefined,
    p.workflows,
    async (organizationId) => {
      const profiles = new GitProfiles(store, broker, p.state, organizationId);
      const profile = (await profiles.resolve(undefined));
      return profile ? (await profiles.env(profile, {})) : {};
    },
    deployment.hosted,
  );
  // Restore the exact external set before compiling, while Temporal/database
  // boot proceeds independently. The child process uses the same disk cache.
  const bootBundle = workflows.restore((m) => console.warn('  •', m), false)
    .then(() => buildVersionedBundle(workflows.workflowRefs));
  void bootBundle.catch(() => {}); // observed below even if another boot step fails
  // ── Temporal dev server (SQLite-backed, dynamic ports) ──
  // One long-lived server, reused across restarts/reloads (see dev-server.ts):
  // spawning a fresh one per reload against the same SQLite file is what wedges
  // Temporal. A wedged/dead server is auto-replaced here.
  console.log('  • Connecting to Temporal…');
  const externalTemporal = temporalConnectionFromEnv();
  const temporalDb = path.join(p.temporal, 'temporal.db');
  const server = externalTemporal ? undefined : await startDevServer({ dbFilename: temporalDb, logLevel: 'error' });
  const conn = externalTemporal ?? { address: server!.address, namespace: server!.namespace };
  if (externalTemporal) console.log(`  • Temporal production service at ${conn.address} (${conn.namespace})`);
  else {
    console.log(`  • Temporal ${server!.reused ? 'reused (already running)' : 'started'} at ${server!.address}`);
    if (server!.uiUrl) console.log(`    Temporal UI: ${server!.uiUrl}`);
  }
  // External Temporal is supervised by its operator. The embedded local server
  // retains karmax's same-address health watcher and restart behavior.
  const serverWatch = server ? watchDevServer(server, { dbFilename: temporalDb, logLevel: 'error' }) : { stop() {} };

  const { client, close: closeClient } = await makeClient(conn).catch((error: unknown) => {
    // gRPC says only "Failed to connect before the deadline": name the server.
    throw new Error(`can't reach Temporal at ${conn.address}${externalTemporal
      ? ' — is it running there? It is the service KARMAX_TEMPORAL_ADDRESS names.'
      : ''} (${error instanceof Error ? error.message : String(error)})`, { cause: error });
  });

  // ── Core services ──
  const openedStore = (await openStore(path.join(p.state, 'karmax.db'), process.env.KARMAX_DATABASE_URL,
    { hosted: deployment.hosted }));
  const store = openedStore.store;
  // A release older than the data this database holds refuses to start (data epoch 6 on).
  await (await import('./config/data-epoch.js')).assertDataEpoch(store.db);
  await (await import('./ops/backup.js')).recordRestores(store, p.home); // DB-10
  if (process.env.KARMAX_DATABASE_URL) {
    const migrated = openedStore.migration?.imported
      ? `; imported ${openedStore.migration.rows} rows from SQLite`
      : '';
    console.log(`  • PostgreSQL application database${migrated}`);
  }
  const authorization = (await AuthorizationService.create(store));
  const runtime = (await beginRuntimeLifecycle(store, {
    runtimeId: `runtime-${Date.now()}-${process.pid}`,
    startedAt: Date.now(),
    pid: process.pid,
    version: VERSION,
    node: process.version,
    ...([process.env.KARMAX_BUILD_REVISION, process.env.GITHUB_SHA, process.env.SOURCE_VERSION]
      .map((value) => value?.trim()).find(Boolean)
      ? { buildRevision: [process.env.KARMAX_BUILD_REVISION, process.env.GITHUB_SHA, process.env.SOURCE_VERSION]
        .map((value) => value?.trim()).find(Boolean)! }
      : {}),
  }));
  // The vault's one-way migrations run here, each audited before it is acknowledged: binding
  // (AU-27), per-owner data keys (data epoch 4; the database knows the owners) and, on
  // PostgreSQL, the move into the database (data epoch 5; wiki planned/host-local-state).
  const vault = await openSecretVault(p.vault, store.db, {
    resolveScopes: (handles) => resolveVaultScopes(store, handles),
    audit: (action, detail) => store.appendAudit({ principalId: 'system:vault', action, detail }),
    log: (line) => console.log(`  • ${line}`),
  });
  const broker = new CredentialBroker(vault);
  await (await import('./autonomy/payments.js')).separateStoredCardCvcs(broker); // AU-31
  (await import('./autonomy/vault-items.js')).removeLegacyKeyCopies(p.state); // AU-33
  (await import('./autonomy/vault-items.js')).sweepTurnKeys(); // key files a crashed turn left behind
  const { PaidLaunchSettingsService } = await import('./launch/settings.js');
  const paidLaunchSettings = new PaidLaunchSettingsService(store, broker, process.env);
  if (process.env.KARMAX_GITHUB_APP_PRIVATE_KEY && !await broker.hasHandle(GITHUB_APP_PRIVATE_KEY_HANDLE))
    (await broker.ensureHandle(GITHUB_APP_PRIVATE_KEY_HANDLE, process.env.KARMAX_GITHUB_APP_PRIVATE_KEY.replace(/\\n/g, '\n'), INSTALLATION_SCOPE));
  if (process.env.KARMAX_GITHUB_WEBHOOK_SECRET && !await broker.hasHandle(GITHUB_APP_WEBHOOK_SECRET_HANDLE))
    (await broker.ensureHandle(GITHUB_APP_WEBHOOK_SECRET_HANDLE, process.env.KARMAX_GITHUB_WEBHOOK_SECRET, INSTALLATION_SCOPE));
  if (process.env.KARMAX_GITHUB_CLIENT_SECRET && !await broker.hasHandle(GITHUB_APP_CLIENT_SECRET_HANDLE))
    (await broker.ensureHandle(GITHUB_APP_CLIENT_SECRET_HANDLE, process.env.KARMAX_GITHUB_CLIENT_SECRET, INSTALLATION_SCOPE));
  // One deployment App owns repository installations and user OAuth. Environment
  // values remain an upgrade/enterprise bootstrap path; the normal path is the
  // browser manifest, whose converted client credentials persist in Store/Vault.
  const githubApp = (await GitHubAppService.create(store, broker, { appId: process.env.KARMAX_GITHUB_APP_ID,
    appSlug: process.env.KARMAX_GITHUB_APP_SLUG, clientId: process.env.KARMAX_GITHUB_CLIENT_ID,
    publicApp: deployment.hosted }));
  // What this process's GitHub calls were, for Installation → Service limits.
  const githubCalls = startGithubUsageFlush((meter, n) => store.countServiceUsage(meter, Date.now(), n));
  const sharedGithubOauth = await githubApp.oauthCredentials();
  // A separately managed OAuth App remains a compatibility fallback only. Once
  // the deployment GitHub App exists, it is the single OAuth client.
  const legacyGithubOauth = process.env.KARMAX_GITHUB_OAUTH_CLIENT_ID?.trim()
    && process.env.KARMAX_GITHUB_OAUTH_CLIENT_SECRET?.trim()
    ? { clientId: process.env.KARMAX_GITHUB_OAUTH_CLIENT_ID.trim(),
        clientSecret: process.env.KARMAX_GITHUB_OAUTH_CLIENT_SECRET.trim() }
    : undefined;
  const publicUrl = process.env.KARMAX_PUBLIC_URL?.trim().replace(/\/$/, '');
  const identity = await IdentityService.open(path.join(p.state, 'auth.db'), {
    ...(process.env.KARMAX_DATABASE_URL ? { databaseUrl: process.env.KARMAX_DATABASE_URL } : {}),
    secret: process.env.KARMAX_AUTH_SECRET,
    baseURL: {
      allowedHosts: authHosts(),
      fallback: publicUrl ?? `http://127.0.0.1:${process.env.KARMAX_PORT ?? 4505}`,
    },
    siteName: async () => siteNameOf((await store.getSettings('global', 'appearance'))),
    ...(process.env.KARMAX_OIDC_DISCOVERY_URL && process.env.KARMAX_OIDC_CLIENT_ID && process.env.KARMAX_OIDC_CLIENT_SECRET
      ? { oidc: { providerId: process.env.KARMAX_OIDC_PROVIDER_ID ?? 'enterprise',
          discoveryUrl: process.env.KARMAX_OIDC_DISCOVERY_URL, issuer: process.env.KARMAX_OIDC_ISSUER,
          clientId: process.env.KARMAX_OIDC_CLIENT_ID, clientSecret: process.env.KARMAX_OIDC_CLIENT_SECRET,
          scopes: process.env.KARMAX_OIDC_SCOPES?.split(',').map((value) => value.trim()).filter(Boolean) } }
      : {}),
    ...(process.env.KARMAX_GOOGLE_CLIENT_ID?.trim() && process.env.KARMAX_GOOGLE_CLIENT_SECRET?.trim()
      ? { google: { clientId: process.env.KARMAX_GOOGLE_CLIENT_ID.trim(),
          clientSecret: process.env.KARMAX_GOOGLE_CLIENT_SECRET.trim() } }
      : {}),
    ...(sharedGithubOauth ? { github: { ...sharedGithubOauth, app: true,
      onAuthorization: async (authorization: GitHubAuthorization) => {
        const githubIdentity = await githubApp.adoptUserAuthorization(authorization.userId, authorization.accountId, authorization);
        (await new GitProfiles(store, broker, p.state, userGitScope(authorization.userId)).saveGithubIdentity(githubIdentity));
        (await inheritPersonalGithubProfile(store, broker, authorization.userId));
      } } } : legacyGithubOauth ? { github: legacyGithubOauth } : {}),
  });
  if (identity.migration?.imported)
    console.log(`  • Imported ${identity.migration.rows} identity rows from SQLite`);
  identity.connectOrganizationNames(async () => (await store.organizationNameReservations()));
  store.connectUserNames(async () => (await identity.listUsers()));
  (await store.migrateLegacyAccountNameCollisions((await identity.listUsers())));
  const installationOwner = (await identity.listUsers())[0];
  if (installationOwner) (await store.claimPersonalOrganization(installationOwner.id, installationOwner.name));
  (await store.migratePersonalOrganizationNames((await identity.listUsers())));
  const { worlds, adapters, profiles, tokens, providerConnections, objectStore, storageLocations,
    resources, checkpoints, runners, worldAccess, payments, paymentRegistry, configHomes, hostedGit, histories } =
    await createExecutionServices({ store, client, broker, githubApp, p, deployment, provider, bootstrap: true,
      ...(separateWorker ? { coordinationDirectory: path.join(p.state, 'world-coordination') } : {}) });
  // What freezes this process's event loop, named while it does (tavya-error 67fdc0137fcaceba: 11 s after a boot, unnamed).
  const stallWatch = watchProcessStalls('gateway');
  // Kimi Code keys ran with no switch before kimi-code-login: keep them running where they exist (once).
  // A failure leaves it unmarked, so the next boot tries again; it never stops this one.
  try {
    const kimiCode = await (await import('./platform/plan-switch-migration.js')).keepKimiCodeRunning({ store, broker, configHomes });
    if (kimiCode.turnedOn) console.log(`  • Kimi Code kept on: ${kimiCode.credentials.length} existing Kimi Code credential(s) (audit: feature-flag.stage)`);
  } catch (error) { console.error(`  • Kimi Code switch migration failed (retried at the next boot): ${(error as Error).message}`); }
  // Credential policies from before explanation models were retired: `explainerOnly` (read as off since
  // db1a9a99) is written as `off`, so nothing reads it any more and no agent's credentials change (once).
  try {
    const policies = await (await import('./platform/credential-policy-migration.js')).retireExplainerOnlyPolicies(store);
    if (policies) {
      for (const row of policies.rows) console.log(`  • Credential policy ${row.key}: ${row.before} → ${row.after}`);
      console.log(`  • Credential policies: ${policies.rows.length} explainerOnly row(s) written as off${policies.failures.length ? `; ${policies.failures.length} failed (retried at the next boot): ${policies.failures.join('; ')}` : ''}`);
    }
  } catch (error) { console.error(`  • Credential policy migration failed (retried at the next boot): ${(error as Error).message}`); }
  // The "Agent got it wrong" rule reads "still …" as a correction only beside a word about the agent's own work
  // (#1633): touches it judged that the new rule does not are given back to the model, or dropped on chats (once).
  try {
    const still = await (await import('./platform/attention-still-migration.js')).rejudgeStillCorrections(store);
    if (still) console.log(`  • Attention "still …" rule: of ${still.judged} touch(es) judged "Agent got it wrong", ${still.unjudged.length} given back to the model, ${still.removed.length} chat follow-up(s) dropped${still.unjudged.length + still.removed.length ? ` (${[...still.unjudged, ...still.removed].join(', ')})` : ''}${still.failures.length ? `; ${still.failures.length} failed (retried at the next boot)` : ''}`);
  } catch (error) { console.error(`  • Attention "still …" rule migration failed (retried at the next boot): ${(error as Error).message}`); }
  // A cancel is final (karmax#1737): tasks whose run had accepted a cancel but ended failed (a stopped Setup's
  // plain error, a clean-up that timed out after it) are settled cancelled, as the fixed run ends them (once).
  try {
    const cancels = await (await import('./platform/cancel-final-migration.js')).settleCancelledFailures(store);
    if (cancels) console.log(`  • Cancel is final: ${cancels.settled.length} task(s) that failed after their cancel settled as cancelled${cancels.settled.length ? ` (${cancels.settled.join(', ')})` : ''}${cancels.failures.length ? `; ${cancels.failures.length} failed (retried at the next boot): ${cancels.failures.join('; ')}` : ''}`);
  } catch (error) { console.error(`  • Cancel-is-final migration failed (retried at the next boot): ${(error as Error).message}`); }
  // The store Authorizer approves requests only (wiki features/avatars § The judge): routes that forked it for
  // its Responder/Reviewer duties become plain agents, before any task is made against them (once).
  try {
    const judges = await (await import('./platform/judge-migration.js')).retireJudgeRoutes(store);
    if (judges) console.log(`  • Authorizer approves only: ${judges.settings.length} Task default(s), ${judges.tasks.length} task route(s), ${judges.judges.length} Authorizer(s) updated${judges.failures.length ? `; ${judges.failures.length} failed (retried at the next boot)` : ''}`);
  } catch (error) { console.error(`  • Authorizer route migration failed (retried at the next boot): ${(error as Error).message}`); }
  // A task's Authorizer field (wiki features/task-authorizer): where an approving judge is installed, new tasks
  // keep going to it, not to their creator: its scope's Task defaults name it (once).
  try {
    const moved = await (await import('./platform/task-authorizer-migration.js')).migrateJudgesToAuthorizerField(store);
    if (moved) console.log(`  • Task Authorizer: ${moved.settings.length} Task default(s) name their Authorizer, ${moved.kept.length} kept${moved.failures.length ? `; ${moved.failures.length} failed (retried at the next boot)` : ''}`);
  } catch (error) { console.error(`  • Task Authorizer migration failed (retried at the next boot): ${(error as Error).message}`); }
  // Approval budgets (wiki features/approval-budgets): Authorizers with no budget start at $10; people stay unlimited (once).
  try {
    const budgets = await (await import('./platform/approval-budget-migration.js')).migrateApprovalBudgets(store);
    if (budgets) console.log(`  • Approval budgets: ${budgets.raised.length} Authorizer(s) start at $10, ${budgets.kept.length} kept their budget${budgets.failures.length ? `; ${budgets.failures.length} failed (retried at the next boot)` : ''}`);
  } catch (error) { console.error(`  • Approval budget migration failed (retried at the next boot): ${(error as Error).message}`); }
  // The github tool added GitHub capabilities to the built-in levels: grants stored before (Authorizers, running
  // tasks) get what their level gained, or they can no longer grant that level (once; wiki features/github-tool).
  try {
    const github = await (await import('./platform/github-capability-migration.js')).upgradeStoredGithubGrants(store);
    if (github) console.log(`  • GitHub capabilities: ${github.upgraded.length} stored grant(s) upgraded${github.failures.length ? `; ${github.failures.length} failed (retried at the next boot)` : ''}`);
  } catch (error) { console.error(`  • GitHub capabilities migration failed (retried at the next boot): ${(error as Error).message}`); }
  // repository:create joined the Developer defaults: customized Developer/Maintainer levels and stored grants of those
  // levels (Authorizers, running tasks) get it, once; an admin who removes it afterwards keeps it removed (wiki features/github-tool).
  try {
    const created = await (await import('./platform/repository-create-migration.js')).addRepositoryCreate(store);
    if (created) console.log(`  • repository:create: ${created.profiles.length} customized level(s), ${created.grants.length} stored grant(s)${created.failures.length ? `; ${created.failures.length} failed (retried at the next boot)` : ''}`);
  } catch (error) { console.error(`  • repository:create migration failed (retried at the next boot): ${(error as Error).message}`); }
  // “Other sites” is Allow by default now: people who already used their browser with tavya stay on “Ask me first”
  // (stored explicitly, once), and an account that asked for Allow gets it (wiki features/browser-extension § Sites).
  try {
    const browsers = await (await import('./platform/person-browser-migration.js')).pinOtherSitesForExistingPeople(store);
    if (browsers) console.log(`  • Browser “Other sites”: ${browsers.pinned} person(s) kept on Ask me first; stored choices kept (${browsers.kept.ask} ask, ${browsers.kept.allow} allow); ${browsers.allowed} set to Allow on request`);
  } catch (error) { console.error(`  • Browser “Other sites” migration failed (retried at the next boot): ${(error as Error).message}`); }
  // “Actions on ordinary sites” is Don't ask by default now: people who already used their browser stay on Ask first
  // (stored explicitly, once), and the account that asked gets Don't ask (wiki features/browser-extension § Consequential actions).
  try {
    const actions = await (await import('./platform/person-browser-migration.js')).pinOrdinaryActionsForExistingPeople(store);
    if (actions) console.log(`  • Browser “Actions on ordinary sites”: ${actions.pinned} person(s) kept on Ask first, ${actions.kept} stored choice(s) kept, ${actions.allowed} set to Don't ask on request; per organization ${JSON.stringify(actions.byOrganization)}`);
  } catch (error) { console.error(`  • Browser “Actions on ordinary sites” migration failed (retried at the next boot): ${(error as Error).message}`); }
  // Autonomy (wiki features/autonomy): everyone's browser settings become their table — the nearest preset rounded
  // stricter, cells and site rules kept where stricter, never wider; the owner gets Balanced. Once; its marker holds
  // the counts per organization and per preset.
  try {
    const { createAutonomy } = await import('./platform/autonomy/index.js');
    const autonomy = await (await import('./platform/autonomy/migration.js')).migrateAutonomyPhase1(store, createAutonomy(store).deps.tables);
    if (autonomy) console.log(`  • Autonomy: ${autonomy.people} person(s) given a table ${JSON.stringify(autonomy.byPreset)}, ${autonomy.customized} customized, ${autonomy.exceptions} exception(s), ${autonomy.answeredByAuthorizer} answered by an Authorizer → Ask me, ${autonomy.kept} kept; per organization ${JSON.stringify(autonomy.byOrganization)}`);
  } catch (error) { console.error(`  • Autonomy migration failed (retried at the next boot): ${(error as Error).message}`); }
  // Autonomy phase 2 (wiki features/autonomy § Migration): Sharing's ownTasks / decides, vault reveal policies, app answer
  // policies and "Approve all I hold" become each person's table — exactly what they did, never wider. Once; its marker
  // holds the counts per organization and per preset.
  try {
    const { createAutonomy } = await import('./platform/autonomy/index.js');
    const phase2 = await (await import('./platform/autonomy/migration-phase2.js')).migrateAutonomyPhase2(store, createAutonomy(store).deps.tables);
    if (phase2) console.log(`  • Autonomy phase 2: ${phase2.people} person(s) ${JSON.stringify(phase2.byPreset)}, exceptions ${JSON.stringify(phase2.exceptions)}, Lending Do ${phase2.lendingDo} (+${phase2.lendingFull} Full), ${phase2.lendingPinned} kept asking, ${phase2.autoApprovePartial} with Approve all in some organizations only, ${phase2.rowLevel} by their rows (too many exceptions), ${phase2.failed.length} retried at the next boot; per organization ${JSON.stringify(phase2.byOrganization)}`);
  } catch (error) { console.error(`  • Autonomy phase 2 migration failed (retried at the next boot): ${(error as Error).message}`); }
  // Autonomy phase 4 (wiki features/autonomy § Migration): every organization gets its table (Full; Lending Ask where
  // its old switch was off) and every autonomous project its table's Full — exactly what they did, never wider. Once
  // per organization; the marker holds the counts per organization and per preset.
  try {
    const { createAutonomy } = await import('./platform/autonomy/index.js');
    const { approvingJudges } = await import('./platform/judge.js');
    const phase4 = await (await import('./platform/autonomy/migration-phase4.js')).migrateAutonomyPhase4(store, createAutonomy(store).deps.tables, {
      judge: async (organizationId) => { for (const project of await store.listOrganizationProjects(organizationId)) if ((await approvingJudges(store, project.id)).length) return true; return false; } });
    if (phase4) console.log(`  • Autonomy phase 4: ${phase4.organizations} organization(s) ${JSON.stringify(phase4.byPreset)}, ${phase4.lendingAsk} with Lending Ask (switch off; ${phase4.switchOffWithJudge} of them with a live judge, stricter now), ${phase4.projectsFull} autonomous project(s) Full, ${phase4.failed.length} retried at the next boot`);
  } catch (error) { console.error(`  • Autonomy phase 4 migration failed (retried at the next boot): ${(error as Error).message}`); }
  // Stop all lives in the table only: a Stop the browser's record still holds (before Autonomy, or written by a release
  // draining beside this one) moves there, never widening (wiki features/autonomy § Stop all). Every boot.
  try {
    const { createAutonomy } = await import('./platform/autonomy/index.js');
    const stops = await (await import('./platform/person-browser.js')).migrateLegacyStops(store, createAutonomy(store).deps.tables);
    if (stops) console.log(`  • Stop all: ${stops} Stop(s) stored in a browser's settings moved into the person's Autonomy table`);
  } catch (error) { console.error(`  • Stop all migration failed (retried at the next boot): ${(error as Error).message}`); }
  // An automation tavya installs is for a person, its sponsor (wiki features/events-and-automations § Who an automation
  // is for): series made for nobody get one (the back-fill, once), and one whose sponsor left gets another (every boot).
  try {
    const sponsors = await (await import('./platform/automation-sponsor.js')).sponsorAutomations(store);
    if (sponsors.backfilled.length || sponsors.responsored.length || sponsors.unsponsored.length || sponsors.failures.length)
      console.log(`  • Automation sponsors: ${sponsors.backfilled.length} series given one, ${sponsors.responsored.length} whose sponsor left given another${sponsors.unsponsored.length ? `, ${sponsors.unsponsored.length} with nobody to sponsor them` : ''}${sponsors.failures.length ? `; ${sponsors.failures.length} failed (retried at the next boot)` : ''}`);
  } catch (error) { console.error(`  • Automation sponsors failed (retried at the next boot): ${(error as Error).message}`); }
  // "Avatār", then "authorized agent", became "Authorizer" (#1316, #1364): the titles tavya gave autonomy's judges
  // and open decide tasks, untouched, take the new word (once).
  try {
    await (await import('./platform/authorizer-migration.js')).renameAuthorizerTitles(store);
  } catch (error) { console.error(`  • Authorizer titles migration failed (retried at the next boot): ${(error as Error).message}`); }
  const bus = new KarmaxBus();
  // Every event this process records reaches its subscribers once committed —
  // including a manual Done's lifecycle change, which no writer emitted (#367).
  // Other processes' rows arrive through the event relay below.
  store.onEventRecorded((event) => bus.emit(event));
  const relayCursor = separateWorker ? await store.latestEventSeq() : undefined;
  // Installation-wide outbound email (account confirmation, password reset, org
  // invites). Reads its live config + vaulted secret on each send, so connecting
  // a provider in Settings takes effect without a restart. Handed to identity so
  // Better Auth's reset/verify hooks can send.
  const emailConfig = async (): Promise<OutboundEmailConfig> => {
    try { return JSON.parse((await store.kvGet('email:outbound')) ?? '{}'); } catch { return {}; }
  };
  const emailService = new EmailService(emailConfig,
    async (handle) => (await broker.hasHandle(handle) ? broker.resolve(handle, { caps: ['use-credential:*'] }) : undefined),
    async (sent) => {
      (await store.countServiceUsage(`email.sent:${sent.provider}`));
      if (sent.provider === 'resend') (await serviceLimits.recordResendQuota({ daily: sent.dailyQuota, monthly: sent.monthlyQuota }));
    });
  identity.mailer = emailService;
  // Installation → Service limits: the operator's shared accounts and this
  // host against their plans, with alerts to the operators (sampled below).
  const { ServiceLimitsService } = await import('./ops/service-limits.js');
  const { serviceLimitNotifier } = await import('./ops/service-limit-notices.js');
  const { OAuthApps } = await import('./mcp/connections/oauth-apps.js');
  const signInOrigin = (publicUrl ?? '').replace(/\/$/, '');
  const serviceLimits = new ServiceLimitsService({ store, broker, providerConnections, githubApp, dataDir: p.home,
    workerHeap: () => workerManager.heap,
    // The clients Sign in with Google and GitHub use (as handed to the identity
    // service above) and the Google app agents sign in through, each checked
    // for whether its provider still accepts it.
    signInClients: async () => {
      const google = process.env.KARMAX_GOOGLE_CLIENT_ID?.trim();
      const agents = await new OAuthApps(store, broker).client('accounts.google.com');
      const github = (await githubApp.oauthCredentials()) ?? legacyGithubOauth;
      return {
        ...(google ? { google: { clientId: google, clientSecret: process.env.KARMAX_GOOGLE_CLIENT_SECRET?.trim() || undefined,
          ...(signInOrigin ? { redirectUri: `${signInOrigin}/api/auth/callback/google` } : {}) } } : {}),
        ...(github ? { github } : {}),
        ...(agents ? { googleAgents: { clientId: agents.client_id, ...(agents.client_secret ? { clientSecret: agents.client_secret } : {}),
          ...(signInOrigin ? { redirectUri: `${signInOrigin}/mcp-callback` } : {}) } } : {}),
      };
    },
    notify: serviceLimitNotifier({ store, email: emailService, publicUrl: process.env.KARMAX_PUBLIC_URL,
      capabilities: (principalId) => authorization.capabilities(principalId),
      userEmail: async (userId) => (await identity.userById(userId))?.email ?? undefined,
      siteName: async () => siteNameOf((await store.getSettings('global', 'appearance'))) }) });
  // Managed storage lifecycle: retention, the over-quota policy and the
  // storage page (scheduled hourly below).
  const { ManagedStorageService } = await import('./world/managed-storage.js');
  const { storageNotifier } = await import('./world/storage-notices.js');
  const { ObjectReconciler, reconcileMode } = await import('./store/object-reconciliation.js');
  const reconciler = new ObjectReconciler({ store, objects: objectStore, mode: reconcileMode(), log: (line) => console.log(`  • ${line}`) });
  const managedStorage = new ManagedStorageService({ store, resources, checkpoints, objects: objectStore, reconciler,
    notify: storageNotifier({ store, email: emailService, publicUrl: process.env.KARMAX_PUBLIC_URL,
      userEmail: async (userId) => (await identity.userById(userId))?.email ?? undefined,
      siteName: async () => siteNameOf((await store.getSettings('global', 'appearance'))) }) });
  const handoffs = new WorldHandoffService(store, worlds, githubApp, runners, worldAccess, p.localCheckouts, resources);
  const worldLifecycle = new WorldLifecycleManager(store, worlds, checkpoints, 60_000, objectStore, runners, worldAccess);
  // Subscription-login turns of tasks without a computer (wiki features/computerless-tasks):
  // one registry of their sandboxes for the turns, the sweep and the orphan reaper.
  const loginSandboxes = new LoginSandboxes({ store, worlds, connections: providerConnections });
  worldLifecycle.loginSandboxes = loginSandboxes;
  worldLifecycle.providerConnections = providerConnections;
  // Each project's ready image (wiki features/ready-images): built and cleaned up by the sweep, chosen by world setup.
  const { readyImagesFor } = await import('./world/ready-images.js');
  const readyImages = readyImagesFor({ store, worlds, resources, githubApp, providerConnections,
    log: (line) => console.log(`[ready images] ${line}`) });
  worldLifecycle.readyImages = readyImages;
  // A waiting world its task's own park left running is parked by that same park, in a workflow of its own (tavya#1599).
  const { sweptParkStarter } = await import('./temporal/swept-park.js');
  worldLifecycle.parkWaiting = sweptParkStarter(client, TASK_QUEUE);
  // The project Files page and the wiki's view of a parked task read through
  // one service, so a saved task world is read the same way everywhere.
  const { ProjectFiles, projectRepositoryCredential } = await import('./world/project-files.js');
  const { WorkspaceService } = await import('./world/workspace.js');
  const projectFiles = new ProjectFiles({ store, workspaces: new WorkspaceService(store, resources, handoffs), resources, checkpoints,
    gitCredential: projectRepositoryCredential(store, { hosted: deployment.hosted, githubApp }),
    openWorld: async (taskId, handle) => { const access = await worldAccess.open(taskId, handle, { wake: false }); return { world: access.world, release: () => access.release(false) }; } });
  // The owner's public links become Latest, once (after migrateFileShares, which Store.create ran; wiki features/project-files
  // § Sharing). It reads Files (GitHub, data), so it runs beside the boot rather than holding it; undo: revertLinksToLatest.
  {
    const { convertOwnerLinksToLatest, filesPathCheck } = await import('./platform/file-links-latest.js');
    void convertOwnerLinksToLatest({ store, check: filesPathCheck(store, projectFiles), log: (line) => console.log(`  • ${line}`) })
      .catch((error: unknown) => console.warn(`[file links] the owner's links to Latest: ${error instanceof Error ? error.message : String(error)}; again at the next boot`));
  }
  // The trigger scheduler's index of pending events, built CONCURRENTLY on PostgreSQL beside the boot (#1666; SQLite: Store.create).
  {
    const { ensureUndispatchedEventsIndex } = await import('./store/project-events-index.js');
    const started = Date.now();
    void ensureUndispatchedEventsIndex(store.db)
      .then((outcome) => { if (outcome === 'built') console.log(`  • project events: pending-events index built (${((Date.now() - started) / 1000).toFixed(1)} s, writes not held)`); })
      .catch((error: unknown) => console.warn(`[project events] building the pending-events index: ${error instanceof Error ? error.message : String(error)}; again at the next boot`));
  }
  // Latest links follow their file through moves the activity log saw (src/platform/file-link-follow.ts): the log's old moves get
  // their old path hashed and indexed, in batches beside the boot (Latest links answer as unknown until it is done); once.
  {
    const { backfillFromPathHash } = await import('./store/file-activity.js');
    void backfillFromPathHash(store.db, store, { pauseMs: 5 })
      .then((done) => { if (done) console.log(`  • file activity: moves' old paths indexed (${done.moves} of ${done.rows} rows, ${(done.ms / 1000).toFixed(1)} s)`); })
      .catch((error: unknown) => console.warn(`[file activity] indexing moves' old paths: ${error instanceof Error ? error.message : String(error)}; again at the next boot`));
  }
  // Thumbnails and previews, made at write time (wiki features/project-files § Thumbnails and previews; ops/deriver):
  // the converters in the deriver container (KARMAX_DERIVE_SOCKET) or, off hosted, KARMAX_DERIVE=local. This process serves
  // listings and derived objects and queues jobs; the queue's worker runs where the activity worker runs (src/runtime/derive-worker.ts):
  // the worker child in process mode, which serves no HTTP, so a job's index loads and parsing never hold a request (#1666).
  const { processDerivations } = await import('./runtime/derive-worker.js');
  const derive = await processDerivations({ store, objects: objectStore, files: projectFiles, hosted: deployment.hosted,
    gitCredential: projectRepositoryCredential(store, { hosted: deployment.hosted, githubApp }) });
  const { derivations, converters, activity: filesActivity } = derive;
  resources.derivedFiles = derivations;
  if (!separateWorker) derivations.start();
  if (!converters) console.log('  • Thumbnails: no converters here (set KARMAX_DERIVE_SOCKET for a deriver); files show their icons');
  // Web Push needs nothing configured: the VAPID key is made on first use and kept in the vault.
  const pushKeys = vaultVapidKeys(broker);
  // The phone apps' native push needs the installation's Firebase key (Installation → Phone apps; wiki features/phone-apps).
  const nativePush = new NativePush({ broker, log: (line) => console.warn(`[push] ${line}`) });
  // The desktop apps' pushes ride their console's /ws connection (wiki features/desktop-apps).
  const desktopPush = new DesktopPushSockets();
  // Who is at a tavya page now: their devices do not ring for what the page shows them (wiki features/push-and-voice § What rings).
  const presence = new PresenceBoard();
  const pushDelivery = new PushDeliveryAdapter({ store, keys: pushKeys, native: nativePush, desktop: desktopPush, publicUrl: process.env.KARMAX_PUBLIC_URL,
    presence: (userId) => presence.activeUntil(userId),
    signInLive: (signIn, userId) => tokens.identitySessionLive(signIn, userId),
    siteName: async () => siteNameOf((await store.getSettings('global', 'appearance'))),
    log: (line) => console.warn(`[push] ${line}`) });
  const deliveryAdapters = {
    browser: new BrowserDeliveryAdapter((userIds) => gateway.inboxChanged(userIds)),
    push: pushDelivery,
    ...(process.env.KARMAX_EMAIL_DELIVERY_URL ? { email: new WebhookDeliveryAdapter(process.env.KARMAX_EMAIL_DELIVERY_URL, 'email') } : {}),
    ...(process.env.KARMAX_SLACK_DELIVERY_URL ? { slack: new WebhookDeliveryAdapter(process.env.KARMAX_SLACK_DELIVERY_URL, 'slack') } : {}),
  };
  // What can reach a person is what these deliver (Store.alertReach; nothing queued for a channel without one).
  store.deliveryChannels = new Set(Object.keys(deliveryAdapters) as DeliveryChannel[]);
  store.desktopOnline = (deviceId) => desktopPush.connected(deviceId) > 0;
  desktopPush.onArrive = (userId, deviceId) => pushDelivery.catchUpDesktop(userId, deviceId);
  const delivery = new DeliveryDispatcher(store, deliveryAdapters, async (id) => {
    const user = await identity.userById(id);
    return user ? { id: user.id, name: user.name, email: user.email } : undefined;
  }, undefined, async () => {
    // Profile tests end by themselves (#1596); their notifications close with the sweep below.
    const ended = await store.expireTestAsks();
    if (ended.length) gateway.inboxChanged(ended);
    return pushDelivery.sweepClears();
  });
  // Hosted-plan billing is deliberately a different provider and ledger from
  // the agent card registry above. Self-hosted installs construct the service so
  // status calls can report "unmetered", but it never contacts Stripe there.
  const { StripeSubscriptionProvider, SubscriptionBillingService } = await import('./billing/subscriptions.js');
  const { PaddleSubscriptionProvider } = await import('./billing/paddle.js');
  const subscriptionBilling = new SubscriptionBillingService(store, async (name) => {
    const selected = name ?? `${await paidLaunchSettings.billingProvider()}-billing`;
    if (selected === 'paddle-billing') return new PaddleSubscriptionProvider(() => paidLaunchSettings.paddleConfig());
    if (selected === 'stripe-billing') return new StripeSubscriptionProvider(() => paidLaunchSettings.subscriptionConfig());
    throw new Error(`unsupported subscription provider ${selected}`);
  }, deployment.hosted);
  // Auto top-up of managed compute, offered while paid checkout is open.
  const { ComputeTopUps } = await import('./billing/compute-topups.js');
  const computeTopUps = new ComputeTopUps(store, subscriptionBilling, {
    offered: async () => (await paidLaunchSettings.launchConfig()).paidLaunch,
    tell: async (organizationId, message) => {
      if (!(await emailService.configured())) return;
      for (const membership of (await store.listOrganizationMemberships(organizationId)).filter((value) => value.role === 'owner')) {
        const to = (await identity.userById(membership.userId))?.email;
        if (to) await emailService.send({ to, ...message }).catch(() => undefined);
      }
    },
  });
  const { LoginManager } = await import('./autonomy/login.js');
  const login = new LoginManager(configHomes);
  // Which claude.ai account each login is signed in to, and who signed it in (task #1624):
  // a renewal is kept only for the same account, and runs in its signer's browser.
  const { ModelLoginAccounts } = await import('./platform/model-login-accounts.js');
  const modelLoginAccounts = new ModelLoginAccounts({ store, configHomes });
  login.setSignInCheck(modelLoginAccounts.check);
  login.onStateChange(modelLoginAccounts.signedIn);
  // A managed worker so newly-installed workflow packages can be picked up by
  // rolling the worker without a restart (§21d/§21e).
  const workerEnvironment: NodeJS.ProcessEnv = { ...process.env, KARMAX_TEMPORAL_ADDRESS: conn.address,
    KARMAX_TEMPORAL_NAMESPACE: conn.namespace };
  // One budget for the container (RT-35): the worker child's heap flag also
  // sizes its workflow thread, a second isolate with the same limit.
  const budget = memoryBudget({ separateWorker });
  console.log(`  • Memory budget: ${budget.limitMb} MiB; gateway heap ${budget.gatewayHeapMb} MiB`
    + (separateWorker ? `, worker heaps ${budget.workerHeapMb} MiB each` : '')
    + `; workflow cache ${workflowCacheSize()}, ${workflowTaskConcurrency()} workflow-task slots`);
  const workerManager = separateWorker ? new WorkerProcessManager({
    entrypoint: fileURLToPath(new URL('./temporal/activity-worker-main.ts', import.meta.url)),
    env: workerEnvironment,
    execArgv: ['--import', 'tsx', `--max-old-space-size=${budget.workerHeapMb}`],
    onFailure: terminateOnWorkerFailure,
    // Deliver the child's events to browsers now, not on the relay's next poll (LT-15).
    onEvents: () => { void eventRelay?.wake(); },
  }) : new WorkerManager(conn, {
    store,
    worlds,
    adapters,
    profiles,
    bus,
    client,
    tokens,
    authorization,
    broker,
    githubApp,
    checkpoints,
    runners,
    payments,
    paymentRegistry,
    configHomes,
    resources,
    providerConnections,
    loginSandboxes,
    readyImages,
    objects: objectStore,
    histories,
    contentDir: p.content,
    hostLocal: deployment.hostLocal,
    taskQueue: TASK_QUEUE,
  }, terminateOnWorkerFailure);
  const api = new KarmaxApi({ store, client, taskQueue: TASK_QUEUE, tokens, contentDir: p.content, workflows,
    authorization, defaultAgentProvider: provider, hosted: deployment.hosted, hostLocal: deployment.hostLocal,
    providerConnections, worlds,
    worldAccess, runners, worldLifecycle, readyImages, resources, objects: objectStore, broker, configHomes, githubApp, bus, projectFiles,
    refreshCredentialHealth: async (task, credentialProvider, options) => {
      if (!credentialProvider) return;
      const { retryCredentials } = await import('./agent/credential-health.js');
      await retryCredentials({ store, client, taskQueue: TASK_QUEUE, configHomes, broker }, task, credentialProvider, options);
    },
  });
  // Running turns read their follow-up journal when it changes, not on every
  // poll (load test 2026-10). A separate worker hears of this process's entries.
  store.onEventRecorded((event) => { if (noteFollowUpEvent(event) && workerManager instanceof WorkerProcessManager) workerManager.journaled(event.taskId); });
  if (!separateWorker) wireFollowUpWakes();

  // Workflow code activation is an explicit install operation with current
  // authorization. A completed edit must never activate a moving branch tip.
  const contributions = new ContributionRegistry();
  const overlays = new Overlays();

  const staticDir = fileURLToPath(new URL('../web', import.meta.url));
  let gatewayPort = process.env.KARMAX_PORT ? Number(process.env.KARMAX_PORT) : 4505;
  const remoteAccess = new RemoteAccessController({ port: () => gatewayPort });
  const gateway = (await Gateway.create({
    runtimeReady: () => startupReady && !workerManager.failure,
    besideAnotherApp: () => api.isDraining() || foreignProcessesLive(),
    workerStoreMetrics: () => workerManager instanceof WorkerProcessManager ? workerManager.storeMetrics : undefined,
    workerDeriveMetrics: () => workerManager instanceof WorkerProcessManager ? deriveProcessSnapshotFrom(workerManager.deriveMetrics) : undefined,
    memory: () => ({ heap: workerManager.heap, separate: workerManager instanceof WorkerProcessManager }),
    api,
    store,
    bus,
    tokens,
    contributions,
    overlays,
    client,
    taskQueue: TASK_QUEUE,
    staticDir,
    agentInfo: { provider, reason },
    broker,
    email: emailService,
    managedStorage,
    payments,
    paymentRegistry,
    login,
    configHomes,
    password: process.env.KARMAX_PASSWORD,
    version: VERSION,
    identity,
    authorization,
    worlds,
    githubApp,
    providerConnections,
    workflows,
    handoffs,
    runners,
    worldAccess,
    objects: objectStore,
    resources,
    checkpoints,
    hostedGit,
    histories,
    projectFiles,
    derivations,
    subscriptions: subscriptionBilling,
    computeTopUps,
    paidLaunchSettings,
    serviceLimits,
    storageReconciler: reconciler,
    cellId: deployment.cellId,
    hosted: deployment.hosted,
    hostLocal: deployment.hostLocal,
    // Exactly the channels wired into the DeliveryDispatcher above, so the console
    // can disable a switch it cannot honour instead of reporting a false "saved".
    pushKeys,
    pushTest: (userId: string, urgency: import('./domain/types.js').Urgency) => pushDelivery.test(userId, urgency),
    nativePush,
    desktopPush,
    presence,
    deliveryChannels: [
      'browser',
      'push',
      ...(process.env.KARMAX_EMAIL_DELIVERY_URL ? ['email'] : []),
      ...(process.env.KARMAX_SLACK_DELIVERY_URL ? ['slack'] : []),
    ],
    remoteAccess,
  }));
  // A question's first picture in its push or email (wiki features/form-media § Notifications).
  delivery.askImage = async (inbox) => {
    const image = await askImageFor(store, inbox.taskId, inbox.createdAt);
    return image ? gateway.askImageUrl(inbox.taskId, image.artifact) : undefined;
  };
  // A linked account's urgent ask reaches this person's open pages at once (#1596).
  store.linkedAsksChanged = (userIds) => gateway.inboxChanged(userIds);
  const preferred = process.env.KARMAX_PORT ? Number(process.env.KARMAX_PORT) : undefined;
  // Before the edge's first health check: an anchor nobody probed counts as a
  // live app beside this one, so a lone app replaced in place would answer
  // /api/health/serving 503 from its predecessor's stale anchor while it boots.
  await probeForeignAnchors();
  const { url, internalUrl, port, close: closeGateway } = await gateway.listen(preferred);
  gatewayPort = port;

  // Activities read this lazily when an agent invokes the complete platform API.
  // Keep service-to-service agent/MCP traffic on the control plane's loopback,
  // even when browsers use a public TLS URL through a reverse proxy.
  process.env.KARMAX_GATEWAY_URL = internalUrl;
  workerEnvironment.KARMAX_GATEWAY_URL = internalUrl;
  // Config homes are durable and may contain MCP commands written by an older
  // karmax version. Refresh managed entries on every boot so existing accounts
  // receive transport/auth/browser-fill fixes without reconnecting or losing
  // user-defined MCP servers.
  configHomes.refreshManagedMcp(internalUrl);

  const workflowBundle = await bootBundle;
  if (workerManager instanceof WorkerManager) await workerManager.start(workflows.workflowRefs, workflowBundle);
  else await workerManager.start(workflows.workflowRefs);
  console.log('  • Worker started');

  // Process-tree custody (src/agent/custody.ts): reap any agent process scopes
  // a prior incarnation left running after a SIGKILL/crash (systemd-oomd
  // was the July-5 OOM killer — no graceful teardown ran, so its orphaned
  // agents outlived the host). Only records whose owner process is dead are
  // orphans — agents owned by a live concurrent instance (see the duplicate-
  // instance warning above) are left untouched (2026-07-12: a world-rooted
  // dogfooding boot's sweep SIGKILLed prod's in-flight agents, including the
  // very agent that booted it).
  const { reapOrphans } = await import('./agent/custody.js');
  // Another container's records are judged by its anchors: probe them again
  // (the worker's start may have outlasted the probes above).
  await probeForeignAnchors();
  const orphans = reapOrphans();
  if (orphans.reaped) console.log(`  • Reaped ${orphans.reaped} orphaned agent process tree(s) from a prior run`);
  if (orphans.skipped) console.log(`  • Left ${orphans.skipped} agent(s) owned by another live ${BRAND} instance untouched`);
  startupJobs.push(async () => {
    const serviceOrphans = await sweepOrphanedServiceContainers(async (taskId) => (await store.worldState(taskId))).catch(() => 0);
    if (serviceOrphans) console.log(`  • Reaped ${serviceOrphans} orphaned per-world service container(s)`);
  });
  // Codex work profiles hold a turn's secrets; a turn that died with its
  // process left one behind in a home that may never run another turn.
  startupJobs.push(async () => {
    const { sweepWorkProfiles } = await import('./agent/work-environment.js');
    const profiles = sweepWorkProfiles(configHomes);
    if (profiles) console.log(`  • Removed ${profiles} Codex work profile(s) left by ended turns`);
  });
  // A concurrently running dogfooding instance can die after this app has
  // already booted. Sweep periodically so its detached agent/tool descendants
  // do not wait until the next host restart to be reaped.
  const orphanSweep = setInterval(() => void probeForeignAnchors().then(() => {
    const swept = reapOrphans();
    if (swept.reaped) console.log(`  • Reaped ${swept.reaped} newly orphaned agent process tree(s)`);
  }), 10_000);
  orphanSweep.unref();

  // Retention: expired scoped tokens and aged-out GitHub webhook delivery ids grow
  // without bound otherwise. `Store.retentionSweep` existed and was tested but had
  // no caller, so neither table was ever purged on a running install. Hourly, and
  // once at boot so a long-stopped install catches up immediately.
  const sweepRetention = async () => {
    const swept = (await store.retentionSweep());
    if (swept.scopedTokens || swept.githubDeliveries)
      console.log(`  • Purged ${swept.scopedTokens} expired token(s) and ${swept.githubDeliveries} aged webhook delivery id(s)`);
  };
  const retentionTimer = new AsyncInterval(sweepRetention, 3600_000);
  retentionTimer.unref();
  startupJobs.push(() => retentionTimer.run());
  // Tasks whose step summaries may not match their events are counted again
  // (src/store/agent-steps.ts): every one from before the summaries existed,
  // once, and any whose events something else deleted. A task being read is
  // counted first whatever this is doing. It can take a while, so it holds
  // none of the startup jobs' places, and stops between two tasks.
  const stepCountStop = new AbortController();
  const stepCountTimer = new AsyncInterval(async () => {
    const { counted, failed } = await store.countPendingSteps({ signal: stepCountStop.signal });
    if (counted) console.log(`  • Counted the agent steps of ${counted} task(s)`);
    if (failed.length) console.warn(`  • Could not count the agent steps of ${failed.length} task(s): ${failed.slice(0, 3).join('; ')}`);
  }, 3600_000);
  stepCountTimer.unref();
  startupJobs.push(async () => { void stepCountTimer.run(); });
  // People's attention (wiki features/attention): events become touches as they
  // are written, a few seconds behind, and the first run backfills 30 days.
  // The cheap model then judges what no rule could, paid as the organization's other model calls are.
  const { AttentionLedger, ATTENTION_EVENT_TYPES, attentionJudge } = await import('./platform/attention.js');
  const attention = new AttentionLedger(store);
  const judgeModel = attentionJudge({ store, broker, configHomes });
  const attentionStop = new AbortController();
  const attentionTimer = new AsyncInterval(async () => {
    try {
      const projected = await attention.project({ signal: attentionStop.signal });
      if (projected.touches && !projected.caughtUp) console.log(`  • Attention: recorded ${projected.touches} touch(es), catching up (event ${projected.seq})`);
    } finally {
      // Touches already recorded are judged whether or not the record is caught up (#1627).
      if (!attentionStop.signal.aborted) await attention.judge(judgeModel);
    }
  }, 30_000, (error) => console.warn('  • Attention record failed (the next pass retries):', error instanceof Error ? error.message : String(error)));
  attentionTimer.unref();
  const attentionTypes = new Set<string>(ATTENTION_EVENT_TYPES);
  let attentionNudge: NodeJS.Timeout | undefined;
  bus.onAny((event) => {
    if (!attentionTypes.has(event.type) || attentionNudge) return;
    attentionNudge = setTimeout(() => { attentionNudge = undefined; void attentionTimer.run(); }, 3_000);
    attentionNudge.unref();
  });
  startupJobs.push(async () => { void attentionTimer.run(); });
  // Operational metrics (wiki features/metrics): rollups written as events,
  // deliveries and usage arrive (the first run backfills 30 days), and the
  // thresholds that tell the organization's CEO when something goes wrong.
  const { MetricsLedger, MetricsWatch, METRIC_EVENT_TYPES } = await import('./platform/metrics.js');
  const { projectCeo } = await import('./platform/ceo.js');
  const metrics = new MetricsLedger(store);
  const metricsWatch = new MetricsWatch(store, {
    tellCeo: async (organizationId, text) => {
      const project = await store.organizationCoordinatorProject(organizationId);
      const ceo = project ? await projectCeo(store, project.id) : undefined;
      if (!ceo) return false;
      await api.sayToTask(ceo.id, text, 'Metrics');
      return true;
    },
    emit: async (organizationId, projectId, event) => {
      const target = projectId ?? (await store.organizationCoordinatorProject(organizationId))?.id;
      if (!target) return;
      await api.ingestProjectEvent({ organizationId, projectId: target, source: 'tavya:metrics', origin: 'external', hops: 0 }, event);
    },
  });
  const metricsStop = new AbortController();
  let metricsWatchedAt = 0;
  const metricsTimer = new AsyncInterval(async () => {
    const projected = await metrics.project({ signal: metricsStop.signal });
    if (projected.facts && !projected.caughtUp) console.log(`  • Metrics: recorded ${projected.facts} fact(s), catching up (event ${projected.seq})`);
    // Thresholds only on caught-up numbers, every ten minutes.
    if (projected.caughtUp && Date.now() - metricsWatchedAt >= 10 * 60_000) {
      metricsWatchedAt = Date.now();
      const watched = await metricsWatch.run();
      if (watched.opened || watched.closed) console.log(`  • Metrics thresholds: ${watched.opened} fired, ${watched.closed} recovered`);
    }
  }, 30_000, (error) => console.warn('  • Metrics record failed (the next pass retries):', error instanceof Error ? error.message : String(error)));
  metricsTimer.unref();
  const metricTypes = new Set<string>(METRIC_EVENT_TYPES);
  let metricsNudge: NodeJS.Timeout | undefined;
  bus.onAny((event) => {
    if (!metricTypes.has(event.type) || metricsNudge) return;
    metricsNudge = setTimeout(() => { metricsNudge = undefined; void metricsTimer.run(); }, 5_000);
    metricsNudge.unref();
  });
  startupJobs.push(async () => { void metricsTimer.run(); });
  // A person answered or decided something of a task whose turn waits for a model login: that turn may
  // continue a live flow now (wiki features/quota-scheduling § Live flows), so the quota scheduler plans again
  // at once instead of at its next recheck (up to 10 min).
  bus.onAny((event) => { if (personActed(event)) void api.replanForLiveFlow(event.taskId).catch(() => undefined); });
  // What each task waits on from people, read again from its requests' records (wiki features/task-status § One label):
  // a request an older build closed without an event (#1566's) leaves For me, and every list says what its page says.
  startupJobs.push(async () => {
    const repaired = await api.taskNeeds.repair();
    for (const [organizationId, counts] of Object.entries(repaired))
      console.log(`  • Task needs: ${counts.tasks} task(s) read again, ${counts.rowsDropped} closed request row(s) dropped from For me in ${organizationId}`);
  });
  // Delegations that lapsed only by the old 30-day clock are re-made from their
  // tasks' recorded grants; the tasks that stopped on them in the last week
  // are retried (#1078/#1080, wiki incidents/lessons), older ones wait for
  // their person's Retry.
  startupJobs.push(async () => {
    const repaired = await api.repairLapsedDelegations();
    if (repaired.restored.length) console.log(`  • Restored ${repaired.restored.length} task(s)' permission to act for their person`
      + `${repaired.retried.length ? `; retried ${repaired.retried.length} that had stopped on it` : ''}`
      + `${repaired.held.length ? `; ${repaired.held.length} that stopped over a week ago wait for Retry (${repaired.held.join(', ')})` : ''}`);
  });
  // Managed storage: expire finished tasks' saved workspaces, delete leaked
  // park-time data captures, and apply the over-quota policy (hosted).
  const managedStorageTimer = new AsyncInterval(async () => {
    const result = (await managedStorage.run());
    if (result.expiredCheckpoints || result.releasedHolds || result.deletedRevisions || result.expiredVersions)
      console.log(`  • Storage retention: ${result.expiredCheckpoints} finished-task checkpoint(s), ${result.releasedHolds} finished task data hold(s), ${result.deletedRevisions} unreferenced data capture(s), ${result.expiredVersions} older data version(s)`);
  }, 3600_000);
  managedStorageTimer.unref();
  startupJobs.push(() => managedStorageTimer.run());
  // Older agent conversation records move to the object store (wiki
  // features/agent-history-archive): only to a store off this host, a few GB per run.
  let historyTimer: AsyncInterval | undefined;
  if (process.env.KARMAX_OBJECT_STORE === 's3') {
    const { historyArchiveDays } = await import('./agent/history-archive.js');
    historyTimer = new AsyncInterval(async () => {
      const result = await histories.run({ days: historyArchiveDays(), maxBytes: HISTORY_ARCHIVE_RUN_BYTES });
      if (result.archived.sessions || result.failed.length)
        console.log(`  • Agent conversation records: moved ${result.archived.sessions} session(s), ${result.archived.bytes} bytes `
          + `(${result.archived.storedBytes} stored) to the object store${result.failed.length ? `; ${result.failed.length} failed, first: ${result.failed[0]!.error}` : ''}`);
    }, 3600_000);
    historyTimer.unref();
    const archive = historyTimer;
    startupJobs.push(() => archive.run());
  }
  // Everything but tavya's computers is charged at cost from this release's
  // first boot on (task #1484): recorded once, said at every boot.
  {
    const { COMPUTE_PRICE_MULTIPLIER, passThroughMultiplier } = await import('./domain/entitlements.js');
    const rates = { openrouter: passThroughMultiplier('openrouter'), other: passThroughMultiplier(''), computers: COMPUTE_PRICE_MULTIPLIER };
    const { since, recorded } = await store.startPassThroughPricing(Date.now(), rates);
    const x = (n: number) => `×${Math.round(n * 10_000) / 10_000}`;
    console.log(`  • Pricing: models, generation, dictation and app tools at cost + fees since ${new Date(since).toISOString()}`
      + `${recorded ? ' (from this boot)' : ''} (OpenRouter ${x(rates.openrouter)}, other ${x(rates.other)}); computers ${x(rates.computers)}`);
  }
  // Managed compute (and the included model, which shares its credit): tell owners when the compute credit is spent, hibernate
  // parked disks after their grace (wiki features/managed-compute § Spent credit),
  // close settled months of top-up credit and prune old holds.
  const { notifyComputeCredit } = await import('./world/compute-notices.js');
  const { closeComputeMonths } = await import('./world/managed-compute.js');
  // Every ten minutes: the grace of a huge parked disk can be a few hours.
  const { syncAllIncludedModelUsage } = await import('./agent/included-model.js');
  const { settleGenerationJobs } = await import('./agent/generation.js');
  const { pruneGatewayTokens } = await import('./agent/model-gateways.js');
  const computeNoticeTimer = new AsyncInterval(async () => {
    // What the included model's keys spent first, so the credit below is current.
    await syncAllIncludedModelUsage(store, broker);
    // fal.ai / Unifically jobs that ended unbooked (never polled again, or not priced yet).
    await settleGenerationJobs({ store, broker }).catch((error) => console.warn(`[karmax] settling generations: ${error instanceof Error ? error.message : String(error)}`));
    await notifyComputeCredit({ store, email: emailService,
    publicUrl: process.env.KARMAX_PUBLIC_URL, userEmail: async (userId) => (await identity.userById(userId))?.email ?? undefined,
    siteName: async () => siteNameOf((await store.getSettings('global', 'appearance'))),
    hibernate: (worlds) => worldLifecycle.hibernateForCompute(worlds) });
    await closeComputeMonths(store); await store.pruneComputeHolds();
    // Model-gateway proxy tokens of turns that never ended cleanly (wiki features/model-gateways).
    await pruneGatewayTokens(store); }, 10 * 60_000);
  computeNoticeTimer.unref();
  startupJobs.push(() => computeNoticeTimer.run());
  // Payment failed (DB-5): tell the owners of a past-due subscription once,
  // with Pay now and the date it stops; withdraw it once paid.
  const { notifyPastDue } = await import('./billing/past-due.js');
  const { retireMonthlyComputePacks } = await import('./billing/retired-packs.js');
  const { creditsUrl } = await import('./world/managed-compute.js');
  const planUrl = async (organizationId: string) => process.env.KARMAX_PUBLIC_URL ? creditsUrl(store, organizationId, process.env.KARMAX_PUBLIC_URL) : undefined;
  const billingNoticeTimer = new AsyncInterval(async () => {
    await notifyPastDue({ store, billing: subscriptionBilling, email: emailService, planUrl,
      userEmail: async (userId) => (await identity.userById(userId))?.email ?? undefined,
      siteName: async () => siteNameOf((await store.getSettings('global', 'appearance'))) });
    // Monthly compute packs became one-time credit (wiki features/managed-compute
    // § Retired monthly packs): notice, then removal before each holder's renewal.
    await retireMonthlyComputePacks({ store, billing: subscriptionBilling, tell: computeTopUps.tellOwners,
      buyUrl: async (organizationId) => (await planUrl(organizationId))?.replace('#settings-plan', '?buy=credit#settings-plan'),
      siteName: async () => siteNameOf((await store.getSettings('global', 'appearance'))),
      alert: (message) => { console.error(message); reportError({ kind: 'sweep', error: new Error(message), where: 'retired compute packs' }); } });
  }, 10 * 60_000);
  billingNoticeTimer.unref();
  startupJobs.push(() => billingNoticeTimer.run());
  // Auto top-up: settle top-ups under way and buy one where credit runs low.
  const computeTopUpTimer = new AsyncInterval(async () => { await computeTopUps.run(); }, 60_000);
  computeTopUpTimer.unref();
  startupJobs.push(() => computeTopUpTimer.run());
  /** Ask a task waiting for a machine to try again now (its workflow's Retry). */
  const retryWaitingForMachine = async (taskId: string): Promise<boolean> => {
    const view = (await store.getTask(taskId))?.lastView;
    if (view?.status !== 'waiting' || view.waitingFor?.kind !== 'retry' || view.waitingFor.summary !== 'Waiting for a machine') return false;
    await client.workflow.getHandle(taskId).signal('retry');
    return true;
  };
  // A parked world moved because it could not wake: its task tries again at once.
  worldLifecycle.retry = retryWaitingForMachine;
  // A task stopped Out of disk whose disk the sweep grew, or which it is moving
  // to a bigger computer, hears so, and goes on (src/world/disk-settle.ts).
  worldLifecycle.resumeOutOfDisk = (taskId, text) => api.resumeOutOfDisk(taskId, text);
  // The compute queue: tell the first task waiting for a machine that now
  // fits to try again at once (src/world/compute-waker.ts).
  const { wakeComputeQueue, WAKE_EVERY_MS } = await import('./world/compute-waker.js');
  const { MANAGED_COMPUTE: INSTALLATION } = await import('./world/connections.js');
  const computeQueueTimer = new AsyncInterval(async () => { await wakeComputeQueue({ store,
    account: async (key) => {
      const split = key.lastIndexOf(':');
      const [scope, provider] = [key.slice(0, split), key.slice(split + 1)];
      if (scope === INSTALLATION) {
        const view = (await providerConnections.managedConnections()).find((value) => value.provider === provider);
        return view ? { provider, managed: true, pool: view.limits.pool, share: view.config.share } : undefined;
      }
      if (await providerConnections.funding(scope, provider) !== 'own') return undefined;
      return { provider, managed: false, pool: (await providerConnections.limits(scope, provider)).pool };
    },
    retry: retryWaitingForMachine }); }, WAKE_EVERY_MS);
  computeQueueTimer.unref();
  startupJobs.push(() => computeQueueTimer.run());
  // Service limits: sample the operator's accounts every 15 minutes, so a
  // daily allowance is caught well before it runs out.
  const serviceLimitsTimer = new AsyncInterval(() => serviceLimits.run(), 15 * 60_000);
  serviceLimitsTimer.unref();
  startupJobs.push(() => serviceLimitsTimer.run());
  // A permanent co-ordinator whose run failed outright is restarted once its
  // interval has passed (wiki features/coordinator): it never stays down.
  const coordinatorRevival = new AsyncInterval(() => api.reviveFailedCoordinators().then(() => undefined), 5 * 60_000);
  coordinatorRevival.unref();
  startupJobs.push(() => coordinatorRevival.run());
  // Every organization has a CEO project and its CEO there (src/platform/ceo.ts);
  // those made before that get theirs here. Projects' CEOs come from the Task store.
  startupJobs.push(async () => {
    const { ensureEveryCeo, refreshCoordinatorPrompts, removeUntouchedProjectCeoDrafts, CEO_DRAFTS_REMOVED_KEY } = await import('./platform/ceo.js');
    await ensureEveryCeo({ api, store, tokens });
    // The CEO drafts projects used to get, nobody touched: counted, and removed once allowed (wiki features/coordinator § CEOs).
    if (!(await store.kvGet(CEO_DRAFTS_REMOVED_KEY))) {
      const report = await removeUntouchedProjectCeoDrafts(store);
      if (report.removed.length || report.kept.length)
        console.log(`[karmax] project CEO drafts: ${report.removed.length} untouched ${report.applied ? 'removed' : 'to remove (not allowed yet)'}, ${report.kept.length} kept`);
    }
    // Role prompts nobody edited take the current role text (wiki features/coordinator § Role prompt).
    await refreshCoordinatorPrompts(store, {
      keepMessage: (taskId, message, userId) => api.keepMessageFromPerson(taskId, message, userId) });
  });
  // …and the `autonomy` wiki pages tavya wrote, untouched (#1364; once, after the gateway listens: a wiki may publish to GitHub).
  startupJobs.push(async () => {
    const { renameAuthorizerWikiPages } = await import('./platform/authorizer-migration.js');
    await renameAuthorizerWikiPages({ store, api, tokens });
  });
  // Every organization's wiki is a Git repository, published where tavya hosts repositories.
  startupJobs.push(async () => {
    const { ensureEveryOrganizationWiki } = await import('./wiki/organization-wiki.js');
    await ensureEveryOrganizationWiki(store, paths().content);
  });
  // Reconcile missed notification close events without delaying the first API response.
  const inboxCleanup = new AsyncInterval(() => store.pruneStaleInbox().then(() => undefined), 3600_000);
  inboxCleanup.unref();
  startupJobs.push(() => inboxCleanup.run());

  // Claude sign-ins lapse about four weeks after sign-in and only a person can
  // renew them: warn owners critically three days ahead, and when one lapses.
  // The same moment starts the `model_login.*` event in the CEO project (the store
  // automation "Sign back in to Claude before it expires"): a timer wakes the sweep
  // at the next sign-in's warning or deadline, so it starts then, not up to an hour late.
  const { notifyCredentialAttention, coordinatorAccounts } = await import('./agent/credential-health.js');
  let credentialWake: NodeJS.Timeout | undefined;
  const credentialAttention = async () => {
    // Accounts not known yet (a login signed in before tavya recorded them): from Anthropic while its token is valid.
    await modelLoginAccounts.fill(undefined, { signers: false }).catch((error) => console.warn('  • model logins: could not fill in accounts:', error instanceof Error ? error.message : String(error)));
    const { next } = await notifyCredentialAttention({ store, configHomes,
      // Logins a provider refused (#1803), as the account coordinator holds them.
      accounts: () => coordinatorAccounts(client),
      events: { emit: (organizationId, events) => api.recordModelLoginEvents(organizationId, events) } });
    if (credentialWake) clearTimeout(credentialWake);
    credentialWake = undefined;
    // Within the hour the interval covers anyway; setTimeout's ceiling is ~24.8 days.
    if (next !== undefined && next - Date.now() < 3600_000 && !shuttingDown)
      (credentialWake = setTimeout(() => { void credentialAttentionTimer.wake(); }, Math.max(1_000, next - Date.now() + 1_000))).unref();
    await gateway.modelLoginRenewals?.sweep().catch(() => undefined);
  };
  const credentialAttentionTimer = new AsyncInterval(credentialAttention, 3600_000);
  credentialAttentionTimer.unref();
  startupJobs.push(async () => {
    if (shuttingDown) return;
    // Once: what tavya already knows of existing logins (their account, the one person who signed them in).
    const filled = await modelLoginAccounts.fillOnce().catch((error) => { console.warn('  • model logins: fill-in failed:', error instanceof Error ? error.message : String(error)); return undefined; });
    if (filled) console.log(`  • model logins: ${filled.logins} logins, ${filled.accounts} accounts and ${filled.signers} signers filled in`);
    await credentialAttentionTimer.run();
  });

  // Re-derive effective plans from the last signed provider state at boot and
  // throughout the process lifetime. In particular, this closes past-due grace
  // even when Stripe sends no later event.
  const reconcileSubscriptionEntitlements = async () => {
    try { (await subscriptionBilling.reconcileEntitlements()); }
    catch (error) {
      console.warn('  • Subscription entitlement reconciliation failed:',
        error instanceof Error ? error.message : String(error));
    }
  };
  const subscriptionEntitlementTimer = new AsyncInterval(reconcileSubscriptionEntitlements, 60_000);
  subscriptionEntitlementTimer.unref();
  startupJobs.push(() => subscriptionEntitlementTimer.run());

  // Membership hooks submit seat changes immediately; this bounded sweep makes
  // provider quantity reconciliation eventual after an outage or process crash.
  const syncSubscriptionSeats = async () => {
    const organizations = await store.listOrganizations();
    for (let offset = 0; offset < organizations.length; offset += 4) {
      await Promise.all(organizations.slice(offset, offset + 4).map(organization =>
        subscriptionBilling.syncSeats(organization.id).catch(error =>
          console.warn(`  • Subscription seat sync failed for ${organization.id}:`,
            error instanceof Error ? error.message : error))));
    }
  };
  const subscriptionSeatTimer = new AsyncInterval(syncSubscriptionSeats, 5 * 60_000);
  void subscriptionSeatTimer.run();
  subscriptionSeatTimer.unref();

  // Repair coordinator singletons whose history this build can no longer replay.
  // Runs before task reconciliation so a merge queue that self-heals here is
  // already answering by the time tasks waiting on it are examined.
  const { healCoordinators } = await import('./platform/coordinator-health.js');

  // Hosted plan/member writes are synchronous database boundaries, while the
  // organization agent queue is durable Temporal state. Reconcile immediately
  // after each write, at boot, and periodically so queued work recovers without
  // waiting for another admission/release/cancel side effect.
  const entitlementQueues = new EntitlementQueueReconciler({
    store,
    client,
    intervalMs: RECONCILE_INTERVAL_MS,
    log: (message) => console.warn(`  • ${message}`),
  });
  (await entitlementQueues.start());

  // Everyone with access to a project reaches every GitHub repository it uses
  // (code repositories and its wiki, which tavya creates in the App owner's
  // account): keep their collaborators in step with access in tavya.
  const { ProjectGithubAccess } = await import('./integrations/project-github-access.js');
  const projectGithubAccess = new ProjectGithubAccess({ store, githubApp, authorization,
    log: (message) => console.warn(`  • ${message}`) });
  projectGithubAccess.watch(githubApp);
  startupJobs.push(async () => { if (await githubApp.configured()) await projectGithubAccess.sweep(); });

  // Reconcile the task index against live workflows (settle anything lost on restart).
  const { reconcileTasks } = await import('./platform/reconcile.js');
  startupJobs.push(async () => {
    const health = await healCoordinators(client, TASK_QUEUE)
      .catch(() => ({ checked: 0, wedged: [], rebuilt: [], reported: [] }));
    if (health.rebuilt.length)
      console.log(`  • Rebuilt ${health.rebuilt.length} unreplayable coordinator(s)`);
    for (const { workflowId, reason } of health.reported)
      console.warn(`  ! Coordinator ${workflowId} is wedged; left alone: ${reason}`);

    const recon = await reconcileTasks(store, client).catch(() => ({ checked: 0, settled: 0 }));
    if (recon.settled) console.log(`  • Reconciled ${recon.settled} task(s) lost/finished while offline`);
    // An Authorizer's decide calls that ended while offline (KarmaxApi.settleAvatarCalls).
    await api.settleAvatarCalls().catch((error) => console.warn('  • Could not follow up Authorizer calls:', error));
    // Environment changes a restart caught mid-check or mid-build (src/platform/environment-change-checks.ts).
    await api.followEnvironmentChanges().catch((error) => console.warn('  • Could not follow environment changes:', error));
  });

  // …and keep reconciling while we run. A workflow can die *without* karmax
  // hearing about it — Temporal terminates one that exceeds its history limit,
  // and termination runs no catch block, so the last view the task published
  // stands forever. Reconciling only at boot left such a task rendering as
  // active-and-progressing (and hid the recovery affordance, which requires a
  // failed status) until the next restart, which for a long-lived host is never.
  const reconcileSweep = new AsyncInterval(() => {
    return reconcileTasks(store, client)
      .then((r) => {
        if (r.settled) console.log(`  • Reconciled ${r.settled} task(s) whose workflow ended without publishing`);
      })
      .catch(() => undefined)
      // Then the Authorizer calls whose tasks ended undecided: a request must not
      // stay pending with nobody asked (#1208). After reconciling, which
      // settles a decide task that failed without publishing.
      .then(() => api.settleAvatarCalls())
      .then(() => undefined, (error) => console.warn('  • Could not follow up Authorizer calls:', error))
      // A confirmed environment change whose checks passed, a build that ended (in the worker, or by Build now).
      .then(() => api.followEnvironmentChanges())
      .then(() => undefined, (error) => console.warn('  • Could not follow environment changes:', error));
  }, RECONCILE_INTERVAL_MS);
  reconcileSweep.unref();

  // Register connected logins into the account/token coordinator (SPEC §6.2).
  // Empty pool ⇒ per-turn leasing stays off (zero behavior change).
  const { makeCoordinatorActivities } = await import('./activities/coordinator.js');
  const coordClient = makeCoordinatorActivities({ client, taskQueue: TASK_QUEUE });
  // Register EVERY credential (logins, ambient, API keys) under its stable policy key
  // so the coordinator can lease/track any of them (SPEC §6.2/§7).
  const { gatherCredentialSources, concurrencyFor } = await import('./platform/credential-sources.js');
  const { enumerateCredentials } = await import('./platform/credentials.js');
  const creds = (await Promise.all((await store.listOrganizations()).map(async (organization) =>
    enumerateCredentials(await gatherCredentialSources({ configHomes, broker, organizationId: organization.id }))))).flat();
  const pool = (await __asyncCollections.map(creds, async (c) => {
    const maxConcurrent = (await concurrencyFor(async (k) => (await store.kvGet(k)), c.key));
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
  if (pool.length) {
    await coordClient.registerAccounts(pool).catch((e) => console.warn('  • credential pool register failed', String(e)));
    console.log(`  • Registered ${pool.length} credential(s) into the account pool`);
  }

  // Reload workflows installed in previous sessions (SPEC §4.2) and roll the
  // worker once so their tasks — new and in-flight — can run after a restart.
  // Trigger dispatcher (SPEC §3.3): starts armed triggered tasks when a
  // dependency prerequisites are met and a schedule/event activates it. Runs
  // in-process off the same bus as the self-heal loop; the store is the durable
  // source of truth, so it re-arms every armed task on boot.
  const { TriggerScheduler, createTriggerFire, createTriggerTell } = await import('./platform/trigger-scheduler.js');
  // A chat bot answers in the thread that asked (src/integrations/chat-replies.ts).
  const { ChatReplies } = await import('./integrations/chat-replies.js');
  const chatReplies = new ChatReplies({ store, broker, publicUrl: () => process.env.KARMAX_PUBLIC_URL ?? process.env.KARMAX_GATEWAY_URL,
    log: (m) => console.warn('  • ' + m) });
  api.setChatReplies(chatReplies);
  bus.onAny((event) => { if (event.type === 'view.updated') void chatReplies.observe(event).catch((e) => console.warn('  • chat reply failed:', String(e))); });
  // A trigger's gate (wiki features/events-and-automations § Gate): one model
  // reply on the organization's credit decides whether an event starts a run.
  const { createTriggerGate } = await import('./platform/trigger-gate.js');
  const triggerScheduler = new TriggerScheduler({
    store,
    bus,
    fire: createTriggerFire(api, tokens),
    tell: createTriggerTell(api, tokens),
    gate: createTriggerGate({
      organizationOf: async (projectId) => (await store.getProject(projectId))?.organizationId ?? 'org_personal',
      text: async (organizationId, request, task) => {
        const generation = await import('./agent/generation.js');
        return (await generation.generate({ store, broker, configHomes }, organizationId, { kind: 'text', effort: 'low', ...request }, task)).text;
      },
    }),
    announce: (event, runId, how) => chatReplies.announce(event, runId, how),
    // file.added reaches a run only if whoever set it up may read the file (wiki features/project-files § Automations).
    mayReadFile: (task, event) => api.fileEventReadable(task, event),
    log: (m) => console.log('  • ' + m),
  });
  api.setTriggerArmer(triggerScheduler);
  // Versions that added files become file.added events, off the write's hot path (src/platform/file-events.ts).
  const { FileEvents } = await import('./platform/file-events.js');
  const fileEvents = new FileEvents({ store, places: filesActivity, watchers: triggerScheduler, pollMs: 1_000,
    log: (m) => console.warn('  • ' + m) });
  startupJobs.push(async () => {
    if (shuttingDown) return;
    // Error reports (wiki features/error-reports): the fixer saved before bugs
    // had a task each gets today's trigger, and a new revision says what it shipped.
    const { upgradeErrorFixer } = await import('./platform/error-fixer.js');
    const { recordDeploy } = await import('./platform/error-reports.js');
    await upgradeErrorFixer(store, async () => undefined).then((upgraded) => { if (upgraded) console.log('  • error reports: the fixer now keeps one task per bug'); })
      .catch((error) => console.warn('  • error reports: could not upgrade the fixer:', error instanceof Error ? error.message : String(error)));
    await triggerScheduler.start();
    fileEvents.start();
    await recordDeploy(store).then((event) => { if (event) triggerScheduler.projectEventRecorded(event); })
      .catch((error) => console.warn('  • could not record this deploy:', error instanceof Error ? error.message : String(error)));
  });
  worldLifecycle.start();
  delivery.start();

  // Agent-mail poll loop (wiki plans/PLAN-passwords §8): when a PULL provider (IMAP /
  // AgentMail) is connected, karmax reaches OUT to fetch mail — so it works on a
  // locally-hosted install with no public URL. Inert until a pull provider is set.
  const { MailPoller } = await import('./autonomy/mail-pull.js');
  const { AgentMail } = await import('./autonomy/agent-mail.js');
  const readMailboxConfig = async (organizationId: string) => {
    try { return JSON.parse((await store.kvGet(`agent-mail:provider:${organizationId}`)) ?? '{}'); }
    catch { return {}; }
  };
  const mailPoller = new MailPoller({
    store,
    readConfigs: async () => (await __asyncCollections.map((await store.listOrganizations()), async ({ id: organizationId }) => ({
      organizationId,
      config: (await readMailboxConfig(organizationId)),
    }))),
    resolveSecret: async (handle) => (await broker.hasHandle(handle) ? broker.resolve(handle, { caps: ['use-credential:*'] }) : undefined),
    makeIngest: (organizationId, config) => {
      const domain = config.domain || config.hostedDomain || config.agentmailDomain || config.fixedAddress?.split('@')[1];
      const fixedLocal = config.fixedAddress?.split('@')[0];
      const mail = new AgentMail(store, domain, fixedLocal, config.agentmailAddress);
      return async (msg) => (await mail.ingest(msg, organizationId));
    },
  });
  mailPoller.start();

  // Ensure a default project exists for first-run UX. Seed it with an EMPTY
  // config so branches inherit from global settings (or the repo's real default
  // branch) instead of baking a project-scope "main" override that would shadow
  // a global default like "master".
  if ((await store.listProjects()).length === 0) {
    (await store.createProject('My project'));
  }
  // Projects from before every project came with the repair task get it now (once each).
  void (async () => { for (const project of await store.listProjects()) await gateway.installDefaultTasks(project); })();
  if (installationOwner) {
    for (const project of (await store.listProjects()).filter((candidate) => candidate.organizationId === 'org_personal')) {
      if (!(await store.userIsProjectMember(project.id, installationOwner.id)))
        (await store.setProjectMembership(project.id, { kind: 'user', userId: installationOwner.id }, 'owner'));
    }
  }

  // A successful CI webhook creates a durable CI→Deploy expectation. Polling is
  // intentionally independent of webhook delivery: if GitHub rejects deploy.yml
  // before creating a run, no deployment webhook exists to wake us. One sweep at
  // boot makes crash/restart recovery immediate; the KV expectation and gateway
  // incident claim make every repeat safe.
  // Pull requests that wait on a failure of master's: one repair task for it
  // (src/integrations/shared-ci-failures.ts). The asks come from the worker.
  const { SharedCiRepairs } = await import('./integrations/shared-ci-failures.js');
  const sharedCiRepairs = new SharedCiRepairs({ store, github: gateway.githubEvents, scheduler: triggerScheduler });
  const sharedCiRepairTimer = new AsyncInterval(() => sharedCiRepairs.run(), 15_000);
  sharedCiRepairTimer.unref();
  const deploymentMonitor = new GitHubDeploymentMonitor(store, githubApp);
  let deploymentSweepRunning = false;
  const reconcileDeployments = async () => {
    if (deploymentSweepRunning) return;
    deploymentSweepRunning = true;
    try {
      for (const finding of await deploymentMonitor.reconcile()) {
        await gateway.githubEvents.recordFailures(finding.events);
        (await deploymentMonitor.markReported(finding));
      }
    } catch (error) {
      console.warn('  • GitHub deployment monitor failed:', error instanceof Error ? error.message : error);
    } finally {
      deploymentSweepRunning = false;
    }
  };
  const deploymentSweep = new AsyncInterval(reconcileDeployments, RECONCILE_INTERVAL_MS);
  void deploymentSweep.run();
  deploymentSweep.unref();

  console.log(`\n  ✓ ${BRAND} is running:  ${url}\n`);
  if (!(await identity.hasUsers())) console.log('  (first run — create the initial administrator in the browser)');
  startupJobs.push(async () => {
    try {
      if (deployment.hostLocal) {
        const remote = await remoteAccessPlan(port, { hasPassword: !!process.env.KARMAX_PASSWORD || (await identity.hasUsers()) });
        console.log(`\n  ${remote.guidance.replace(/\n/g, '\n  ')}\n`);
      }
    } catch {
      /* ignore */
    }
  });

  // Every loop, scheduler, sweep, relay and singleton role of this process:
  // stopped by a shutdown, and by a deploy drain, which keeps only requests and
  // the worker's running activities (wiki planned/deploy-drain).
  let backgroundStopped: Promise<unknown> | undefined;
  const stopBackground = () => backgroundStopped ??= (async () => {
    clearInterval(orphanSweep);
    // A prune running now ends cleanly (restic deletes its exclusive lock), not killed with the process.
    managedStorage.stop();
    stepCountStop.abort();
    attentionStop.abort();
    metricsStop.abort();
    const loops = Promise.allSettled([
      startupMaintenance, stepCountTimer.stop(), attentionTimer.stop(), metricsTimer.stop(),
      retentionTimer.stop(), serviceLimitsTimer.stop(), computeQueueTimer.stop(), inboxCleanup.stop(), credentialAttentionTimer.stop().finally(() => { if (credentialWake) clearTimeout(credentialWake); }), subscriptionEntitlementTimer.stop(),
      subscriptionSeatTimer.stop(),
      reconcileSweep.stop(), deploymentSweep.stop(), sharedCiRepairTimer.stop(),
      managedStorageTimer.stop(), historyTimer?.stop(), computeNoticeTimer.stop(), billingNoticeTimer.stop(),
      computeTopUpTimer.stop(), coordinatorRevival.stop(),
      triggerScheduler.stop(), fileEvents.stop(), mailPoller.stop(), worldLifecycle.stop(), delivery.stop(), githubCalls.stop(),
      derive.stop(),
    ]);
    await withTimeout(Promise.resolve(entitlementQueues.stop()), 3500).catch(() => {});
    projectGithubAccess.stop();
    await loops;
  })();

  let shuttingDown = false;
  let replacementStarted = false;
  const shutdown = async (restart = false, reason = 'shutdown') => {
    if (shuttingDown) return;
    shuttingDown = true;
    startupReady = false;
    console.log(restart ? '\n  merged source changed; restarting…' : '\n  shutting down…');
    const exit = () => {
      releaseWorker();
      instance.release(); // hold exclusive admission through worker shutdown
      if (restart && !replacementStarted) {
        replacementStarted = true;
        try { spawnReplacementProcess(); }
        catch (error) {
          console.error('  ! Could not start the replacement process:', error instanceof Error ? error.message : error);
        }
      }
      process.exit(workerManager.failure ? 1 : 0);
    };
    // Backstop: never let a hung dependency (e.g. a slow worker drain) block exit.
    // Must beat tsx-watch's 5s force-kill: a SIGKILLed worker dies mid-activity,
    // orphaning agent subprocesses (and karmax's own merges trigger tsx reloads).
    setTimeout(exit, SHUTDOWN_BACKSTOP_MS).unref();
    // Bound every step so one wedged call can't strand the whole shutdown. The
    // worker itself resolves within ~3s (shutdownGraceTime/shutdownForceTime).
    const step = (p: Promise<unknown>) => withTimeout(Promise.resolve(p), 3500).catch(() => {});
    serverWatch.stop(); // don't respawn Temporal out from under a shutdown
    // Stop admission immediately. Drain alongside the worker so a slow external
    // service cannot consume the worker's shutdown grace period. The existing
    // process-exit backstop bounds shutdown; do not close Store under these jobs.
    const maintenanceDrain = stopBackground();
    await step(closeGateway());
    await step(workerManager.stop());
    await maintenanceDrain;
    // After the worker, as ever: what its last activities record still reaches this process's listeners.
    await eventRelay?.stop();
    await stallWatch?.stop();
    await step(closeClient());
    await step(identity.close());
    (await endRuntimeLifecycle(store, runtime, { stoppedAt: Date.now(), reason, restart }));
    (await store.close());
    if (server) {
      await step(server.stop()); // no-op for the shared server — it persists for a fast restart
      console.log('  (Temporal left running for a fast restart — `npm run reset` stops it)');
    }
    exit();
  };
  // A deploy drain (wiki planned/deploy-drain): deploy/karmax asks through
  // files in this container; a stop while draining ends the drain at once.
  const drainControl = process.env.KARMAX_DRAIN_CONTROL?.trim();
  const deployDrain = drainControl ? new DeployDrain(drainControl, p.home, {
    // The worker's events too: the new app relays them from now on, and acts on them once.
    stopBackground: async () => { api.setDraining(); await stopBackground(); await eventRelay?.stop(); },
    drainWorker: async () => {
      if (workerManager instanceof WorkerProcessManager) return workerManager.drain();
      await workerManager.drain();
      return { inFlight: workerManager.inFlight() };
    },
    endWorkerDrain: () => workerManager.endDrain(),
    workerDone: () => workerManager instanceof WorkerProcessManager ? workerManager.exitedPromise : workerManager.idle(),
    releaseLocks: () => { releaseWorker(); instance.release(); },
    handOff: () => {
      gateway.handOff();
      // People are on the new release now: this app's requests are its own turns' tool calls.
      store.limitConnections(DRAINING_GATEWAY_POOL_SIZE);
    },
    exit: (reason) => shutdown(false, reason),
    log: (line) => console.log(`  • Deploy drain: ${line}`),
  }) : undefined;
  deployDrain?.start();
  const stopSignal = (signal: string) => {
    if (deployDrain?.draining()) { void deployDrain.end(signal); return; }
    void shutdown(false, signal);
  };
  process.on('SIGINT', () => stopSignal('SIGINT'));
  process.on('SIGTERM', () => stopSignal('SIGTERM'));

  // `npm start` intentionally has no source watcher. When Karmax merges a task
  // into the very checkout this process loaded, hand off to an identical fresh
  // Node invocation after the task has had time to settle in Temporal. Dev mode
  // already has tsx's watcher and must not spawn a second successor.
  let sourceRestartScheduled = false;
  // The bus calls listeners synchronously and drops what they return, so this
  // async one handles its own failure: a store read refused here must not
  // become a rejection nothing handles (tavya-error 898a8a05d25ae93e's class).
  bus.onAny((event) => { void restartAfterLiveSourceMerge(event).catch((error) =>
    console.warn(`  • Could not check whether task ${event.taskId} changed the live checkout:`, error)); });
  async function restartAfterLiveSourceMerge(event: KarmaxEvent): Promise<void> {
    if (sourceRestartScheduled || deployDrain?.draining() || process.env.npm_lifecycle_event === 'dev'
      || event.type !== 'view.updated'
      || (event.payload as { status?: string } | undefined)?.status !== 'done') return;
    const landed = await store.hasMergedTaskEvent(event.taskId);
    if (!landed) return; // manual Done and no-merge workflows changed no live source
    const task = (await store.getTask(event.taskId));
    const handle = ((await store.currentWorld(event.taskId)) ?? task?.lastView?.world) as WorldHandle | undefined;
    if (!worldLandedInCheckout(handle, process.cwd())) return;
    sourceRestartScheduled = true;
    console.log(`  • Task ${event.taskId} updated the live checkout; scheduling a graceful restart`);
    setTimeout(() => { void shutdown(true, `live-source-merge:${event.taskId}`); }, 1500).unref();
  }
  // Capture precedes worker startup, but polling follows every subscriber.
  // Durable rows retain events emitted during coordinator/bootstrap recovery.
  if (separateWorker) eventRelay = await ForeignEventRelay.create(store, bus, {
    cursor: relayCursor, onError: error => console.warn('  • Worker event relay failed:', error),
  });
  startupReady = true;
  // Independent maintenance must not gate the console. Limit boot fan-out and
  // drain already-started work before closing its store/client dependencies.
  let nextStartupJob = 0;
  startupMaintenance = Promise.allSettled(Array.from({ length: 2 }, async () => {
    // A drain stops taking boot jobs too (stopBackground waits for the one running).
    while (!shuttingDown && !backgroundStopped && nextStartupJob < startupJobs.length) {
      const job = startupJobs[nextStartupJob++]!;
      try { await job(); }
      catch (error) { console.warn('  • Startup maintenance failed:', error); }
    }
  }));
}

main().catch((e) => {
  console.error(`${BRAND} failed to start:`, e);
  process.exit(1);
});
