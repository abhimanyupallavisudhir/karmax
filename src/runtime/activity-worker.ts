import path from 'node:path';
import { paths } from '../config/paths.js';
import { validateDeployment } from '../config/deployment.js';
import { admitWorkerProcess } from '../util/instance.js';
import { Store } from '../store/db.js';
import { noteFollowUpEvent, wireFollowUpWakes } from '../activities/follow-up-wakes.js';
import { makeClient } from '../temporal/client.js';
import { temporalConnectionFromEnv } from '../temporal/connection-env.js';
import { WorkerManager } from '../temporal/worker-pool.js';
import { announceEventsAppended, type WorkerProcessRuntime } from '../temporal/worker-process-server.js';
import { TASK_QUEUE } from '../temporal/config.js';
import { defaultProvider } from '../agent/adapters.js';
import { KarmaxBus } from '../contrib/bus.js';
import { openSecretVault } from '../autonomy/vault-backend.js';
import { sweepTurnKeys } from '../autonomy/vault-items.js';
import { CredentialBroker } from '../autonomy/broker.js';
import { AuthorizationService } from '../platform/authorization.js';
import { GitHubAppService } from '../integrations/github-app.js';
import { startGithubUsageFlush } from '../integrations/github-http.js';
import { createExecutionServices } from './execution-services.js';
import { watchProcessStalls } from './stall-watch.js';
import { assertDataEpoch } from '../config/data-epoch.js';
import type { ExternalWorkflowRef } from '../packages/bundle.js';

/** Database connections a draining worker keeps: it only finishes running
 * activities, so it leaves the rest of PostgreSQL's connections to the new release. */
export const DRAINING_POOL_SIZE = 4;

/** Attach to the primary's already-initialized installation. The parent passes
 * its hydrated environment, resolved Temporal address and bound gateway URL;
 * the child never starts Temporal, migrates SQLite, or imports operator secrets.
 * serveWorkerProcess must install its lifetime guardian before calling this.
 */
export async function createActivityWorkerRuntime(): Promise<WorkerProcessRuntime> {
  const database = process.env.KARMAX_DATABASE_URL?.trim();
  if (!database || !/^postgres(?:ql)?:\/\//.test(database))
    throw new Error('supervised activity workers require PostgreSQL');
  const conn = temporalConnectionFromEnv();
  if (!conn) throw new Error('supervised activity workers require a resolved Temporal address');
  const gateway = process.env.KARMAX_GATEWAY_URL;
  if (!gateway || !['http:', 'https:'].includes(new URL(gateway).protocol))
    throw new Error('supervised activity workers require the bound gateway URL');
  const deployment = validateDeployment();
  const p = paths();
  const release = await admitWorkerProcess(p.home);
  let store: Store | undefined;
  let closeClient: (() => Promise<void>) | undefined;
  let githubCalls: { stop(): Promise<void> } | undefined;
  let stallWatch: { stop(): Promise<void> } | undefined;
  let derive: import('./derive-worker.js').ProcessDerivations | undefined;
  let closed = false;
  let ownership = true;
  const releaseOwnership = () => { if (ownership) { ownership = false; release(); } };
  const close = async () => {
    if (closed) return;
    closed = true;
    // Close both independent resources even if either fails. Retain ownership
    // until cleanup completes; the outer supervisor bounds a stuck shutdown.
    try {
      await derive?.stop().catch(() => undefined);
      await githubCalls?.stop().catch(() => undefined);
      await stallWatch?.stop().catch(() => undefined);
      const results = await Promise.allSettled([closeClient?.(), store?.close()]);
      const failed = results.find(result => result.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
    } finally { releaseOwnership(); }
  };
  try {
    // Hosted like the primary's: without it every hosted limit an activity
    // checks (plan entitlements, compute holds and credit) reads as a private
    // installation's, so managed compute ran unmetered.
    store = await Store.create(database, { hosted: deployment.hosted });
    await assertDataEpoch(store.db);
    // The primary relays this process's events to browsers; wake it on every
    // commit rather than leaving delivery to its poll (LT-15).
    const append = store.appendEvent.bind(store);
    store.appendEvent = async (event) => { const seq = await append(event); announceEventsAppended(); return seq; };
    // Running turns read their follow-up journal when it changes: on this
    // process's commits, and on the primary's (`worker.journaled`).
    store.onEventRecorded((event) => { noteFollowUpEvent(event); });
    wireFollowUpWakes();
    const connection = await makeClient(conn);
    closeClient = connection.close;
    const client = connection.client;
    // Attaches only: the primary process ran the vault's migrations on its boot.
    const broker = new CredentialBroker(await openSecretVault(p.vault, store.db));
    sweepTurnKeys(); // key files a crashed turn of an earlier worker left behind
    const authorization = await AuthorizationService.create(store);
    const githubApp = await GitHubAppService.create(store, broker, {
      appId: process.env.KARMAX_GITHUB_APP_ID, appSlug: process.env.KARMAX_GITHUB_APP_SLUG,
      clientId: process.env.KARMAX_GITHUB_CLIENT_ID, publicApp: deployment.hosted,
    });
    // What this process's GitHub calls were, for Installation → Service limits.
    const counted = store;
    githubCalls = startGithubUsageFlush((meter, n) => counted.countServiceUsage(meter, Date.now(), n));
    const services = await createExecutionServices({ store, client, broker, githubApp, p, deployment,
      provider: defaultProvider().provider, coordinationDirectory: path.join(p.state, 'world-coordination') });
    // What freezes this process's event loop, named while it does (src/runtime/stall-watch.ts).
    stallWatch = watchProcessStalls('worker');
    const { worlds, adapters, profiles, tokens, checkpoints, runners, payments,
      paymentRegistry, configHomes, resources, objectStore, providerConnections, histories, worldAccess } = services;
    // Files' derive queue runs here, beside the activities and under this home's worker lock, never in the gateway that serves
    // requests (src/runtime/derive-worker.ts, #1666): its own Files reader, the restic pool this process already has.
    const { ProjectFiles, projectRepositoryCredential } = await import('../world/project-files.js');
    const { WorkspaceService } = await import('../world/workspace.js');
    const gitCredential = projectRepositoryCredential(store, { hosted: deployment.hosted, githubApp });
    const files = new ProjectFiles({ store, workspaces: new WorkspaceService(store, resources), resources, checkpoints, gitCredential,
      openWorld: async (taskId, handle) => { const access = await worldAccess.open(taskId, handle, { wake: false }); return { world: access.world, release: () => access.release(false) }; } });
    const { processDerivations } = await import('./derive-worker.js');
    derive = await processDerivations({ store, objects: objectStore, files, gitCredential, hosted: deployment.hosted });
    resources.derivedFiles = derive.derivations;
    const deriving = derive;
    const { deriveProcessSnapshot } = await import('../platform/derive-metrics.js');
    // World setup's side of ready images (choose, use); the primary's sweep builds them.
    const { readyImagesFor } = await import('../world/ready-images.js');
    const readyImages = readyImagesFor({ store, worlds, resources, githubApp, providerConnections });
    const worker = new WorkerManager(conn, { store, client, broker, authorization, githubApp, readyImages,
      worlds, adapters, profiles, tokens, checkpoints, runners, payments, paymentRegistry,
      configHomes, resources, providerConnections, objects: objectStore, histories, bus: new KarmaxBus(),
      contentDir: p.content, hostLocal: deployment.hostLocal, taskQueue: TASK_QUEUE,
    }, error => {
      console.error('[activity-worker] stopped unexpectedly:', error);
      process.exit(1); // The primary must observe loss of polling, not stale readiness.
    });
    const validatePackages = (packages: ExternalWorkflowRef[] = []) => {
      if (deployment.hosted && packages.length)
        throw new Error('hosted workers cannot load external workflow packages');
    };
    return { worker: {
      // The derive queue once this process polls: it holds the worker lock since admission, so it is the installation's only one.
      async start(packages) { validatePackages(packages); await worker.start(packages); deriving.derivations.start(); },
      async refresh(packages) { validatePackages(packages); await worker.refresh(packages); },
      async stop() { await Promise.all([deriving.stop(), worker.stop()]); },
      // A deploy drain: the queue claims nothing more from this call on, and has stopped before this home's worker lock is given
      // up (drained(), after this resolves), so the new release's worker, which starts its own once it holds the lock, never
      // claims beside it; jobs in hand hand back, nothing counted.
      drain: async () => { await Promise.all([deriving.stop(), worker.drain()]); },
      endDrain: () => worker.endDrain(),
      idle: () => worker.idle(),
      inFlight: () => worker.inFlight(),
    }, close, derive: () => deriveProcessSnapshot(), drained() {
      // Polling has stopped: the new release's worker may take this home's
      // worker lock (src/util/instance.ts). Two releases' pools share the
      // database while this one finishes (wiki planned/deploy-drain).
      releaseOwnership();
      store?.limitConnections(DRAINING_POOL_SIZE);
    } };
  } catch (error) {
    await close();
    throw error;
  }
}
