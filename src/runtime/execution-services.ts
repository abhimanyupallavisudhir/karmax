import path from 'node:path';
import { HostedGit, registerHostedGit } from '../world/hosted-git.js';
import { WorldReferenceKeys, unreadableReferenceWarning } from '../world/reference-keys.js';
import type { Client } from '@temporalio/client';
import type { Store } from '../store/db.js';
import type { CredentialBroker } from '../autonomy/broker.js';
import type { GitHubAppService } from '../integrations/github-app.js';
import type { KarmaxPaths } from '../config/paths.js';
import type { DeploymentConfig } from '../config/deployment.js';
import type { Provider } from '../domain/types.js';
import { WorldRegistry } from '../world/registry.js';
import { WorktreeProvider } from '../world/worktree.js';
import { buildAdapters } from '../agent/adapters.js';
import { ProfileResolver, seedProfiles } from '../agent/profiles.js';
import { TokenAuthority, connectLiveAuthority } from '../platform/tokens.js';
import { AuthorizationService } from '../platform/authorization.js';
import { credentialApproverCheck } from '../platform/owner-authority.js';
import { connectVaultApprovers, connectReferenceCopies } from '../autonomy/vault-items.js';
import { CLOUD_WORLD_PROVIDERS, WorldProviderConnectionService } from '../world/connections.js';
import { E2BWorldProvider } from '../world/e2b.js';
import { DaytonaWorldProvider } from '../world/daytona.js';
import { agent37WorldProvider, awsWorldProvider, flyWorldProvider, gcpWorldProvider, hetznerWorldProvider } from '../world/vm/providers.js';
import { LocalObjectStore, S3ObjectStore, managedS3Options } from '../store/objects.js';
import { DeferredDeleteObjectStore, objectDeleteDelayMs } from '../store/deferred-delete.js';
import { StorageLocationService } from '../store/storage-locations.js';
import { backfillConversationExports } from '../store/conversation-exports.js';
import { HistoryArchive } from '../agent/history-archive.js';
import { WorldCheckpointService } from '../world/checkpoint.js';
import { ComputeRouter } from '../world/compute-router.js';
import { RunnerPoolService } from '../world/runners.js';
import { WorldAccessService } from '../world/access.js';
import { ObjectSnapshotEngine, ProjectResourceService } from '../world/resources.js';
import { ConfigHomeManager } from '../autonomy/config-homes.js';
import { ModelLogins, useModelLogins } from '../autonomy/model-logins.js';
import { Vault } from '../autonomy/vault.js';
import { recordDataEpoch } from '../config/data-epoch.js';
import { TASK_QUEUE } from '../temporal/config.js';
import { taskEnded } from '../world/task-ended.js';
import { configureErrorReports } from '../platform/error-reports.js';

/** Shared service construction for the gateway and a supervised activity process.
 * Only the installation bootstrap seeds profiles, imports environment credentials,
 * and creates default storage. A secondary process attaches to existing state.
 * The caller owns Store/client lifecycle; this factory starts no periodic jobs.
 */
export async function createExecutionServices(input: {
  store: Store; client: Client; broker: CredentialBroker; githubApp: GitHubAppService;
  p: KarmaxPaths; deployment: Pick<DeploymentConfig, 'hosted' | 'hostLocal'>;
  provider: Provider; bootstrap?: boolean; coordinationDirectory?: string;
}) {
  const { store, client, broker, githubApp, p, deployment, provider, bootstrap = false, coordinationDirectory } = input;
  // Unexpected errors in this process go to the installation's error-report
  // project, if it has one (wiki features/error-reports).
  configureErrorReports(store, { role: bootstrap ? 'gateway' : 'worker' });
  const worlds = new WorldRegistry({ coordinationDirectory });
  worlds.register(new WorktreeProvider(p.worlds));
  const adapters = buildAdapters();
  const profiles = new ProfileResolver(store, provider);
  if (bootstrap) await seedProfiles(store, provider);
  const tokens = new TokenAuthority(store);
  // Every delegation is as strong as its person's live authority: each mint and
  // use checks they still hold access where its task acts (SPEC §8.2).
  const authorization = await AuthorizationService.create(store);
  connectLiveAuthority(tokens, authorization);
  // A credential allowed "for this task" holds while its person could allow it again.
  connectVaultApprovers(credentialApproverCheck(authorization));
  // A finished task's copies of password-manager values it used are deleted (vault-items.ts).
  connectReferenceCopies(broker);
  const providerConnections = new WorldProviderConnectionService(store, broker);
  if (bootstrap) await providerConnections.importEnvironment();
  const referenceKeys = await WorldReferenceKeys.create(broker, bootstrap);
  worlds.register(new E2BWorldProvider(undefined, undefined, undefined,
    async (organizationId, kind, options) => (await providerConnections.resolve(organizationId, kind, options)), undefined, referenceKeys));
  worlds.register(new DaytonaWorldProvider(undefined, undefined, undefined, undefined,
    async (organizationId, kind, options) => (await providerConnections.resolve(organizationId, kind, options)), undefined, undefined, referenceKeys));
  for (const vmProvider of [flyWorldProvider, hetznerWorldProvider, awsWorldProvider, gcpWorldProvider, agent37WorldProvider]) {
    const provider = vmProvider(async (organizationId, kind, options) => (await providerConnections.resolve(organizationId, kind, options)), referenceKeys, store);
    // A VM found stopped under a caller is started again only inside the
    // world's transition lock, and only for a world someone is meant to use:
    // the same holds the lifecycle sweep's stray-wake check reads (runners.ts).
    provider.coordinate({
      operation: (worldId, work) => worlds.withOperation(worldId, work),
      wanted: async (worldId) => (await store.worldState(worldId)) === 'ready'
        || (await store.activeWorldLeaseCount(worldId)) > 0 || (await worlds.hasActiveAccess(worldId)),
    });
    worlds.register(provider);
  }
  if (bootstrap) {
    const unreadable: (string | undefined)[] = [];
    for (const state of ['ready', 'parked', 'hibernated', 'degraded'] as const) {
      for (const { handle } of await store.listWorldInstances(state)) {
        if (!(CLOUD_WORLD_PROVIDERS as readonly string[]).includes(handle.kind)) continue;
        // Only whether its reference opens, locally. VM worlds' `status` asks
        // the cloud in a fresh process (b8c7251a), and asking for each of
        // ~330 worlds in turn kept boot past the healthcheck: tavya.io was
        // unreachable for an hour on 2026-11-08.
        try { worlds.get(handle.kind).openReference?.(handle as import('../world/types.js').WorldHandle); }
        catch { unreadable.push(handle.sealedProviderRef); }
      }
    }
    const warning = unreadableReferenceWarning(unreadable);
    if (warning) console.warn(warning);
  }
  // Every consumer of the managed store shares this wrapper, so every delete
  // is delayed alike; the lifecycle sweep purges (src/world/runners.ts).
  const objectStore = new DeferredDeleteObjectStore(process.env.KARMAX_OBJECT_STORE === 's3'
    ? new S3ObjectStore(managedS3Options()) : new LocalObjectStore(p.objects),
  store, { delayMs: objectDeleteDelayMs() });
  // Hosted managed storage follows each organization's plan; this cap is for
  // private installations only.
  const configuredStorageQuota = deployment.hosted ? undefined : process.env.KARMAX_MANAGED_STORAGE_QUOTA_BYTES;
  const managedStorageQuotaBytes = configuredStorageQuota != null && Number(configuredStorageQuota) > 0
    ? Math.floor(Number(configuredStorageQuota)) : undefined;
  const storageLocations = new StorageLocationService(store, objectStore, broker, managedStorageQuotaBytes,
    !deployment.hosted);
  if (bootstrap) for (const organization of (await store.listOrganizations())) (await storageLocations.ensureManaged(organization.id));
  // Conversation exports written before they were recorded are registered once
  // so the lifecycle sweep can expire them (src/store/conversation-exports.ts).
  if (bootstrap) await backfillConversationExports(store, objectStore, p.objects)
    .catch((error) => console.warn(`[conversation-exports] backfill failed: ${error instanceof Error ? error.message : String(error)}`));
  // Repositories tavya hosts: served by the gateway, credentials minted here too.
  const hostedGit = new HostedGit({ store, objects: objectStore, broker, cacheDir: path.join(p.home, 'cache', 'hosted-git'),
    storageAvailable: async (organizationId, bytes) => {
      const location = (await store.listStorageLocations(organizationId)).find((candidate) => candidate.kind === 'managed');
      const available = location ? (await store.storageLocationUsage(location.id)).availableBytes : undefined;
      return available === undefined || available >= bytes;
    } });
  registerHostedGit(hostedGit);
  const snapshotEngine = new ObjectSnapshotEngine(objectStore, broker, storageLocations);
  // Remote sandboxes reach the resource repositories at the public URL.
  const resources = new ProjectResourceService(store, worlds, snapshotEngine, broker,
    { client, taskQueue: TASK_QUEUE }, storageLocations, { objects: objectStore, cacheDir: path.join(p.home, 'cache', 'restic'),
      world: () => process.env.KARMAX_PUBLIC_URL?.trim() || undefined,
      edge: () => process.env.KARMAX_RESOURCE_EDGE_URL?.trim() || undefined });
  // One runner service for every allocation, so a restore on managed compute
  // is admitted and pooled like a new world (credit, concurrency).
  const runners = new RunnerPoolService(store, providerConnections);
  const checkpoints = new WorldCheckpointService(store, worlds, objectStore, broker, githubApp, resources, runners,
    new ComputeRouter(store, providerConnections));
  const worldAccess = new WorldAccessService(store, worlds, runners, resources);
  worlds.setHandleResolver(async (handle) => (await store.currentWorld(handle.id)) as import('../world/types.js').WorldHandle | undefined);
  // Rebuild a world from its last checkpoint ONLY when the provider has genuinely
  // lost the sandbox. Restoring replays just the dirty delta captured at the last
  // park, so doing it after a *transient* control-plane error (a 5xx, a rate limit,
  // a socket timeout) would silently discard everything the agent has done since
  // then. The probe gate is the whole safety property — see the matching gate in
  // activities/core.ts (recoverVanishedWorld). Providers with no probe (the local
  // worktree) return undefined and are therefore never rolled back.
  worlds.setRecoveryHandler(async (handle) => {
    if ((await store.worldState(handle.id)) === 'released') return undefined;
    // A finished task's world is never rebuilt, whatever state it was left in.
    if (await taskEnded(store, handle.id)) return undefined;
    const checkpoint = (await store.latestWorldCheckpoint(handle.id));
    if (!checkpoint) return undefined;
    const state = await worlds.probe(handle).catch(() => undefined);
    if (state !== 'missing') return undefined; // transient/parked → keep the original error
    (await store.setWorldState(((await store.currentWorld(handle.id)) ?? handle) as import('../world/types.js').WorldHandle, 'degraded'));
    return checkpoints.restoreWhereTaskRuns(checkpoint.id, handle);
  });
  const { MockPaymentProvider, VaultCardProvider, StripeIssuingProvider, PaymentRegistry } = await import('../autonomy/payments.js');
  const payments = new MockPaymentProvider(store);
  const paymentRegistry = new PaymentRegistry(store);
  paymentRegistry.register(payments);
  // The universal rail: a card the human already holds, limit enforced by their
  // own issuer. Registered before Stripe Issuing, which needs a business account.
  paymentRegistry.register(new VaultCardProvider(store, broker));
  paymentRegistry.register(new StripeIssuingProvider(store, fetch, process.env, broker));
  // Model logins live in the vault and config homes cache them (data epoch 6):
  // the primary moves them there on its first boot; another process only attaches.
  const logins = new ModelLogins(p.configHomes, broker, store.db);
  if (bootstrap) {
    await logins.moveIntoVault(store.db, {
      audit: (action, detail) => store.appendAudit({ principalId: 'system:vault', action, detail }),
      log: (line) => console.log(`  • ${line}`),
    });
    Vault.sealForEpoch6(p.vault, store.db.dialect === 'postgres');
    await recordDataEpoch(store.db);
  } else if (!await ModelLogins.moved(store.db)) {
    throw new Error('model logins have not moved into the vault yet: the primary process moves them on its first boot of data epoch 6');
  }
  useModelLogins(logins);
  const configHomes = new ConfigHomeManager(p.configHomes, logins);
  // Older agent conversation records live in the object store (wiki features/agent-history-archive).
  const histories = new HistoryArchive({ store, objects: objectStore, broker, root: p.configHomes,
    log: (line) => console.log(`  • ${line}`) });
  return { worlds, adapters, profiles, tokens, providerConnections, objectStore, storageLocations,
    resources, checkpoints, runners, worldAccess, payments, paymentRegistry, configHomes, hostedGit, histories };
}
