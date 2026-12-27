import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Client } from '@temporalio/client';
import { startDevServer, DevServer } from '../../src/temporal/dev-server.js';
import { makeClient } from '../../src/temporal/client.js';
import { makeWorker, WorkerHandle } from '../../src/temporal/worker.js';
import { TASK_QUEUE } from '../../src/temporal/config.js';
import { Store } from '../../src/store/db.js';
import { WorldRegistry } from '../../src/world/registry.js';
import { buildAdapters } from '../../src/agent/adapters.js';
import { ProfileResolver, seedProfiles } from '../../src/agent/profiles.js';
import { KarmaxBus } from '../../src/contrib/bus.js';
import { git, gitOrThrow, ensureIdentity } from '../../src/world/git.js';
import { Provider } from '../../src/domain/types.js';
import { TokenAuthority } from '../../src/platform/tokens.js';
import { KarmaxApi } from '../../src/platform/api.js';
import { ContributionRegistry } from '../../src/contrib/registry.js';
import { Overlays } from '../../src/store/overlays.js';
import { Gateway } from '../../src/gateway/server.js';
import { CredentialBroker } from '../../src/autonomy/broker.js';
import { Vault } from '../../src/autonomy/vault.js';
import { MockPaymentProvider, VaultCardProvider, StripeIssuingProvider, PaymentRegistry } from '../../src/autonomy/payments.js';
import { retryCredentials } from '../../src/agent/credential-health.js';
import { ConfigHomeManager } from '../../src/autonomy/config-homes.js';
import { LoginManager, type LoginCommand } from '../../src/autonomy/login.js';
import { LocalObjectStore } from '../../src/store/objects.js';
import { ObjectSnapshotEngine, ProjectResourceService } from '../../src/world/resources.js';
import { WorldCheckpointService } from '../../src/world/checkpoint.js';
import { WorldHandoffService } from '../../src/world/handoff.js';
import { AuthorizationService } from '../../src/platform/authorization.js';
import { ArtificialAnalysis } from '../../src/agent/model-benchmarks.js';

/** How long a teardown step may run before it is worth saying so out loud. Well
 *  clear of the ~1s a healthy teardown takes, so a normal run stays silent. */
const SLOW_PHASE_MS = 20_000;
const WORKER_DRAIN_ESCALATION_MS = 30_000;

/** Run one teardown step, announcing it on stderr if it outlives
 *  {@link SLOW_PHASE_MS}. Purely diagnostic: the step is still awaited to
 *  completion, because abandoning a worker drain leaves the Temporal Runtime
 *  installed and breaks every later harness boot in the same process. */
async function stopPhase(name: string, run: () => Promise<unknown>): Promise<void> {
  const started = Date.now();
  const warn = setInterval(
    () => process.stderr.write(`[harness.stop] "${name}" still running after ${Math.round((Date.now() - started) / 1000)}s\n`),
    SLOW_PHASE_MS,
  );
  try { await run(); } finally { clearInterval(warn); }
}

export interface Harness {
  server: DevServer;
  client: Client;
  store: Store;
  bus: KarmaxBus;
  worlds: WorldRegistry;
  worldsHome: string;
  /** Where project wikis' canonical repositories live. */
  contentDir: string;
  tokens: TokenAuthority;
  api: KarmaxApi;
  resources: ProjectResourceService;
  broker: CredentialBroker;
  authorization: AuthorizationService;
  checkpoints?: WorldCheckpointService;
  restartWorker(): Promise<void>;
  /** A deploy as the drain does it (wiki planned/deploy-drain): the live worker
   * stops polling but keeps its running activities, and a new worker takes the
   * queue. Without a drain (a release before it), the old worker shuts down as a
   * restart does. Resolves with the old worker and its run. */
  deploy(): Promise<{ old: WorkerHandle; oldRun: Promise<void> }>;
  /** The live worker, for diagnostics (cache and workflow-thread heap). */
  worker(): WorkerHandle;
  stop(): Promise<void>;
  makeRepo(name: string): Promise<string>;
  startGateway(opts?: { password?: string; hosted?: boolean; port?: number; identity?: import('../../src/auth/identity.js').IdentityService;
    runtimeReady?: () => boolean;
    serviceConnections?: import('../../src/integrations/service-connections.js').ServiceConnections;
    loginCommand?: LoginCommand;
    githubApp?: import('../../src/integrations/github-app.js').GitHubAppService;
    artificialAnalysis?: import('../../src/agent/model-benchmarks.js').ArtificialAnalysis }): Promise<{
      url: string; internalUrl: string; close: () => Promise<void>; gateway: Gateway }>;
}

/** Boots a full karmax backend (Temporal + worker + deps) for integration tests. */
export async function bootHarness(
  provider: Provider = 'mock',
  adapterOverride?: import('../../src/agent/types.js').AgentAdapter,
  /** Activity-dep overrides a test needs the worker to run with (e.g. a stub
   *  GitHub endpoint for the pull-request integration). */
  overrides: {
    store?: Store;
    checkpoints?: boolean;
    configHomes?: ConfigHomeManager;
    githubPr?: import('../../src/integrations/github-pr.js').GithubPrApiOptions;
    githubApp?: import('../../src/integrations/github-app.js').GitHubAppService;
    probeUsage?: import('../../src/activities/core.js').CoreActivityDeps['probeUsage'];
    probeAccess?: import('../../src/activities/core.js').CoreActivityDeps['probeAccess'];
    /** Providers the adapter override also answers for: a task made in the
     *  console's form names its default agent's provider (claude) explicitly. */
    alsoServe?: Provider[];
    /** Whether the worker turns a patch on live (src/temporal/worker.ts
     *  patchActivationCallback): false leaves it off, as for a run begun before it. */
    patchActivation?: (patchId: string, workflowId: string) => boolean;
    /** The login sandboxes of tasks without a computer (src/agent/login-sandbox.ts), made on the harness's store and worlds. */
    loginSandboxes?: (store: Store, worlds: WorldRegistry) => import('../../src/agent/login-sandbox.js').LoginSandboxes;
    /** Give the API the authorization service, as src/main.ts does: people's
     * own levels (`ownAuthority`, the Ask box) and task grants resolve as in
     * production instead of from the caller's token alone. */
    apiAuthorization?: boolean;
    /** The API saves attached files in the object store, as a hosted install does (else they open from the world). */
    apiObjects?: boolean;
    /** The worker's shutdown grace (src/temporal/worker.ts): production's managed worker has 45 minutes. */
    shutdownGraceTime?: string;
    /** Stand-ins for agent-checkout activities (concurrent agents' tests). */
    agentCheckoutActivities?: import('../../src/activities/index.js').ActivityDeps['agentCheckoutActivities'];
  } = {},
): Promise<Harness> {
  const server = await startDevServer({ headless: true, logLevel: 'never' });
  const conn = { address: server.address, namespace: server.namespace };
  const c = await makeClient(conn);
  const client = c.client;

  // A suite that also runs on PostgreSQL passes its own (store-backends.ts).
  const store = overrides.store ?? (await Store.create(':memory:'));
  // Direct API tests use this stable human principal. Production establishes
  // the same membership during first-account setup or invitation acceptance.
  (await store.claimPersonalOrganization('a'));
  // Production seeds role profiles before constructing the API. Do the same in
  // the harness so API-created tasks honor the requested hermetic provider and
  // never auto-detect a developer's real Claude/Codex login.
  (await seedProfiles(store, provider));
  // Everything below lives in temp dirs that stop() removes; one integration
  // file boots this harness, so a leak repeats per file on every run.
  const tempDirs: string[] = [];
  const tempDir = (prefix: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };
  const worldsHome = tempDir('karmax-worlds-');
  const worlds = new WorldRegistry();
  // Point the worktree provider at a temp worlds home.
  const { WorktreeProvider } = await import('../../src/world/worktree.js');
  worlds.register(new WorktreeProvider(worldsHome));
  const adapters = buildAdapters();
  if (adapterOverride) for (const served of [provider, ...(overrides.alsoServe ?? [])]) adapters.set(served, adapterOverride);
  const profiles = new ProfileResolver(store, provider);
  const bus = new KarmaxBus();
  store.onEventRecorded((event) => bus.emit(event)); // as src/main.ts wires it
  const contentDir = tempDir('karmax-content-');
  const vaultHome = tempDir('karmax-vault-');
  const objectHome = tempDir('karmax-objects-');
  const broker = new CredentialBroker(new Vault(vaultHome));
  const objects = new LocalObjectStore(objectHome);
  // A test's "remote" world runs on this host, so the loopback port reaches it.
  let repositoryUrl: string | undefined;
  const resources = new ProjectResourceService(store, worlds, new ObjectSnapshotEngine(objects, broker), broker,
    { client, taskQueue: TASK_QUEUE }, undefined, { world: () => repositoryUrl });
  repositoryUrl = await resources.loopbackUrl();

  const tokens = new TokenAuthority(store);
  const authorization = (await AuthorizationService.create(store));
  const payments = new MockPaymentProvider(store);
  const paymentRegistry = new PaymentRegistry(store);
  paymentRegistry.register(payments);
  paymentRegistry.register(new VaultCardProvider(store, broker));
  paymentRegistry.register(new StripeIssuingProvider(store, fetch, process.env, broker));
  const checkpoints = overrides.checkpoints
    ? new WorldCheckpointService(store, worlds, objects, broker, undefined, resources) : undefined;
  const activityDeps = {
    store,
    worlds,
    adapters,
    profiles,
    bus,
    client,
    tokens,
    payments,
    paymentRegistry,
    contentDir,
    taskQueue: TASK_QUEUE,
    broker,
    resources,
    objects,
    ...overrides,
    ...(overrides.apiAuthorization ? { authorization } : {}),
    loginSandboxes: overrides.loginSandboxes?.(store, worlds),
    checkpoints,
  };
  const workerOpts = {
    ...(overrides.patchActivation
      ? { patchActivationCallback: ({ patchId, workflowInfo }: { patchId: string; workflowInfo: { workflowId: string } }) =>
        overrides.patchActivation!(patchId, workflowInfo.workflowId) } : {}),
    ...(overrides.shutdownGraceTime ? { shutdownGraceTime: overrides.shutdownGraceTime } : {}),
  };
  /** Old workers a deploy left draining. */
  const draining: Promise<void>[] = [];
  let worker: WorkerHandle = await makeWorker(conn, activityDeps, workerOpts);
  let runPromise = worker.run();
  let serverStopped = false;

  // The vault broker as src/main.ts passes it (incoming webhooks keep their secrets there).
  const api = new KarmaxApi({ store, client, taskQueue: TASK_QUEUE, tokens, contentDir, defaultAgentProvider: provider, bus, worlds, broker,
    ...(overrides.apiAuthorization ? { authorization } : {}),
    ...(overrides.apiObjects ? { objects } : {}),
    refreshCredentialHealth: async (task, credentialProvider, options) => {
      if (credentialProvider) await retryCredentials({ store, client, taskQueue: TASK_QUEUE, broker, configHomes: overrides.configHomes }, task, credentialProvider, options);
    },
  });
  const gateways: Array<() => Promise<void>> = [];

  return {
    server,
    client,
    store,
    bus,
    worlds,
    worldsHome,
    contentDir,
    tokens,
    api,
    resources,
    broker,
    authorization,
    checkpoints,
    worker: () => worker,
    async deploy() {
      const old = worker;
      const oldRun = runPromise;
      if (typeof old.drain === 'function') await old.drain(); else old.shutdown();
      worker = await makeWorker(conn, activityDeps, workerOpts);
      runPromise = worker.run();
      draining.push(oldRun.catch(() => {}));
      return { old, oldRun };
    },
    async restartWorker() {
      worker.shutdown();
      await runPromise.catch(() => {});
      worker = await makeWorker(conn, activityDeps, workerOpts);
      runPromise = worker.run();
    },
    async startGateway(opts) {
      const configHomes = overrides.configHomes ?? new ConfigHomeManager(tempDir('karmax-homes-'));
      // fake login command (no real CLI / OAuth): print a device URL then exit
      const login = new LoginManager(configHomes, opts?.loginCommand ?? (() => ({
        cmd: 'bash',
        args: ['-c', 'echo "open https://example.com/dev?code=TEST"; exit 0'],
        env: {} as Record<string, string>,
      })));
      // Production always wires the host↔world handoff service. Keep the HTTP
      // harness at parity so checkout/materialization routes exercise their
      // actual behavior instead of returning the optional-dependency 503.
      const handoffs = new WorldHandoffService(store, worlds, {} as any, undefined, undefined,
        path.join(worldsHome, 'local-checkouts'), resources);
      const gw = (await Gateway.create({
        runtimeReady: opts?.runtimeReady,
        api,
        store,
        bus,
        tokens,
        contributions: new ContributionRegistry(),
        overlays: new Overlays(),
        client,
        taskQueue: TASK_QUEUE,
        // The real web/ directory, exactly as src/main.ts wires it, so tests see
        // the shipped static assets (the brand icons are served from here).
        staticDir: fileURLToPath(new URL('../../web', import.meta.url)),
        agentInfo: { provider: 'mock', reason: 'test' },
        broker,
        authorization,
        payments,
        paymentRegistry,
        configHomes,
        login,
        githubApp: opts?.githubApp ?? overrides.githubApp,
        serviceConnections: opts?.serviceConnections,
        password: opts?.password,
        hosted: opts?.hosted,
        identity: opts?.identity,
        worlds,
        objects,
        resources,
        handoffs,
        // The bundled snapshot, never the operator's key: a test must not spend its daily allowance.
        artificialAnalysis: opts?.artificialAnalysis ?? new ArtificialAnalysis({}),
      }));
      const started = await gw.listen(opts?.port);
      gateways.push(started.close);
      return { ...started, gateway: gw };
    },
    async stop() {
      // Teardown is five blocking steps against real infrastructure. When one of
      // them wedges, Vitest reports only "Hook timed out in Nms" against the
      // describe block — which step, and therefore what to look at, is exactly
      // the information missing (it cost a bisect across three CI runs). Name
      // each step while it is still running, so a hang identifies itself.
      await stopPhase('gateways', async () => { for (const close of gateways) await close().catch(() => {}); });
      // Every harness owns an isolated Temporal server, so no execution in its
      // namespace should outlive the test. In particular, gateway tests can
      // leave durable singleton coordinators or waiting tasks running. Asking
      // the worker to drain first then waits forever for activities owned by
      // executions that nobody will signal again (and CI eventually reports an
      // afterAll timeout even though every assertion passed). Close the logical
      // work before draining the process that serves it.
      await stopPhase('workflowTerminate', async () => {
        const terminations: Promise<unknown>[] = [];
        for await (const execution of client.workflow.list({ query: "ExecutionStatus='Running'" })) {
          terminations.push(client.workflow.getHandle(execution.workflowId, execution.runId)
            .terminate('test harness shutdown').catch(() => undefined));
        }
        await Promise.all(terminations);
      });
      await stopPhase('workerDrain', async () => {
        worker.shutdown();
        const drained = await Promise.race([
          Promise.all([runPromise.catch(() => {}), ...draining]).then(() => true, () => true),
          new Promise<false>((resolve) => setTimeout(() => resolve(false), WORKER_DRAIN_ESCALATION_MS)),
        ]);
        if (!drained) {
          // This harness owns an isolated Temporal process. A rare SDK drain can
          // remain in STOPPING forever even after every execution was terminated
          // (CI then reports an afterAll timeout although every assertion passed).
          // Removing the worker's private server is the recoverable escalation:
          // pollers unblock, native finalization still runs, and the process-wide
          // Temporal Runtime remains usable by later harnesses. shutdownForceTime
          // is not suitable here because it skips that finalization.
          await server.stop().catch(() => undefined);
          serverStopped = true;
          await runPromise.catch(() => {});
        }
      });
      await stopPhase('clientClose', () => c.close());
      await stopPhase('serverStop', async () => {
        if (!serverStopped) await server.stop();
        serverStopped = true;
      });
      await stopPhase('rmTempDirs', async () => {
        for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
      });
    },
    async makeRepo(name: string) {
      const repo = tempDir(`karmax-repo-${name}-`);
      await gitOrThrow(repo, ['init', '-q', '-b', 'main']);
      await ensureIdentity(repo);
      fs.writeFileSync(path.join(repo, 'README.md'), `# ${name}\n`);
      await git(repo, ['add', '-A']);
      await git(repo, ['commit', '-q', '-m', 'init']);
      return repo;
    },
  };
}
