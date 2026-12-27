import { TextDecoder } from 'node:util';
import { buildSizedTemplate, buildWarmTemplate, e2bTemplate, e2bTemplateExists, needsSizedTemplate, sizedTemplateName, warmTemplateName } from './e2b-template.js';
import { describeMachine, machineShape, type MachineShape } from '../domain/computer.js';
import { fitComputer, limitWarning, type ComputerLimits } from '../domain/computer-limits.js';
import type { WorldReferenceKeys } from './reference-keys.js';
import { isMissingSandbox } from './provider-errors.js';
import { timed } from '../timing/index.js';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  ExecOptions,
  ExecResult,
  ProviderSandboxRef,
  World,
  WorldHandle,
  WorldHttpResponse,
  WorldHttpRequest,
  WorldLifecycleState,
  ProviderUsageEvent,
  ProviderUsagePage,
  WorldProcess,
  WorldProcessSpec,
  WorldProvider,
  WorldDiagnosis,
  WorldPty,
  WorldPtySpec,
  WorldPtyTermination,
  WorldSpec,
} from './types.js';
import { diagnoseMetrics } from './health.js';
import { withTimeout } from '../util/timeout.js';
import { ReadyImageUnusable, worldRelativePath, worldWorkingDirectory, WorldCheckoutSpec } from './types.js';
import { addCheckoutViaExec } from './checkout.js';
import { worldHttpResponse } from './http.js';
import { sliceStream } from './file-prefix.js';
import { serviceHomeLabel } from './services.js';
import { connectionScope, fundingRef, type ResolvedWorldProviderConnection } from './connections.js';
import { provisionGitCredentials, provisionGitRepos, runOrThrow as provisionRun, type ProvisionTarget } from './provision-git.js';
import { taskBranch } from '../domain/brand.js';
import { isTransportError, ProviderCapacityFull } from '../agent/limits.js';
import { x11Desktop, type DesktopControl } from './desktop-control.js';

const HOME = '/home/user';
const ROOT = '/home/user/karmax';
const DEFAULT_IDLE_MS = 10 * 60_000;
export { DEFAULT_E2B_TEMPLATE } from './e2b-template.js';
// `createWorld` has a five-minute Temporal boundary that also includes Git
// provisioning. Give E2B twice its SDK default without consuming the entire
// activity budget; an indeterminate timeout is reconciled by metadata below.
const DEFAULT_REQUEST_TIMEOUT_MS = 2 * 60_000;
// Long enough to see the memory spike that froze a sandbox before a retry.
const DIAGNOSIS_WINDOW_MS = 30 * 60_000;
/** Lifecycle-event pages one usage sweep reads; a longer feed resumes next sweep. */
const LIFECYCLE_PAGES_PER_READ = 100;
// Resuming a paused sandbox takes seconds; a frozen one never answers.
const REATTACH_REQUEST_MS = 60_000;
// Environment boot commands replayed after a cold boot, as at create.
const BOOT_HOOK_TIMEOUT_MS = 30 * 60_000;
// A stream reattached right after E2B resumes may drop once more (live-tested);
// one that keeps dropping is not a pause.
const REATTACH_LIMIT = 3;
const REATTACH_WINDOW_MS = 10 * 60_000;

/** Minimal SDK surface kept structural so the provider can be unit-tested with
 * no E2B account and upgraded independently from Temporal workflow contracts. */
export interface E2BSandboxLike {
  sandboxId: string;
  trafficAccessToken?: string;
  getHost?(port: number): string;
  commands: {
    run(command: string, options?: Record<string, unknown>): Promise<any>;
  };
  /** Signed URLs for a file transfer over a connection of its own (E2BWorld.transfer). */
  uploadUrl?(path: string, options?: { useSignatureExpiration?: number }): Promise<string>;
  downloadUrl?(path: string, options?: { useSignatureExpiration?: number }): Promise<string>;
  files: {
    read(path: string, options?: Record<string, unknown>): Promise<string | Uint8Array | ArrayBuffer>;
    write(path: string, data: string | Uint8Array): Promise<unknown>;
    list?(path: string, options?: Record<string, unknown>): Promise<Array<{ path?: string; name?: string; type?: string }>>;
    getInfo?(path: string): Promise<{ type?: string; size?: number }>;
  };
  pty: {
    create(options: Record<string, unknown>): Promise<any>;
    sendInput(pid: number, data: Uint8Array): Promise<unknown>;
    resize(pid: number, size: { cols: number; rows: number }): Promise<unknown>;
    kill(pid: number): Promise<unknown>;
    /** Follow a running PTY again after its stream dropped. */
    connect?(pid: number, options: { onData: (data: unknown) => void; timeoutMs: number; requestTimeoutMs: number }): Promise<any>;
  };
  /** Resume this sandbox if paused (a no-op while it runs); `reboot`
   * cold-boots it from its disk instead of restoring its memory. */
  connect?(options: { timeoutMs: number; requestTimeoutMs: number; onResume?: 'reboot' }): Promise<unknown>;
  pause(): Promise<unknown>;
  kill(): Promise<unknown>;
  updateNetwork(network: { allowInternetAccess?: boolean; allowOut?: string[]; denyOut?: string[] }): Promise<unknown>;
  setTimeout?(timeoutMs: number): Promise<unknown>;
  getInfo?(): Promise<{ state?: string }>;
  /** A persistent snapshot of this sandbox, filesystem and processes (ready images). */
  createSnapshot?(options?: { name?: string }): Promise<{ snapshotId: string; names?: string[] }>;
  /** Control-plane resource samples; served even while the sandbox is frozen. */
  getMetrics?(options: { start?: Date; end?: Date }): Promise<Array<{ timestamp: Date | string; memUsed: number; memTotal: number }>>;
  stream?: {
    start(options?: { requireAuth?: boolean }): Promise<void>;
    getAuthKey(): string;
    getUrl(options?: { authKey?: string; autoConnect?: boolean; resize?: 'off' | 'scale' | 'remote' }): string;
  };
}

export interface E2BFactory {
  create(options: { template?: string; desktop?: boolean; apiKey?: string; timeoutMs: number; requestTimeoutMs: number; lifecycle: { onTimeout: 'pause'; autoResume: true };
    metadata: Record<string, string>; allowInternetAccess?: boolean;
    network?: { allowOut?: string[]; denyOut?: string[]; allowPublicTraffic: false }; signal?: AbortSignal }): Promise<E2BSandboxLike>;
  /** Connect to a sandbox, resuming it if paused: from its memory, or with
   * `onResume: 'reboot'` by a cold boot from its disk. */
  connect(id: string, options: { timeoutMs: number; requestTimeoutMs?: number; apiKey?: string; desktop?: boolean; signal?: AbortSignal;
    onResume?: 'reboot' }): Promise<E2BSandboxLike>;
  /** Control-plane state lookup that must not resume a paused sandbox; absent
   * (or undefined result) means the provider cannot answer cheaply. */
  info?(id: string, options: { apiKey?: string }): Promise<{ state?: string } | undefined>;
  /** Control-plane enumeration of sandboxes carrying this deployment's
   * metadata, for orphan reaping. Never connects (which would resume a paused
   * sandbox and bill it). */
  list?(options: { apiKey?: string; requestTimeoutMs?: number; metadata: Record<string, string>; signal?: AbortSignal }): Promise<Array<{
    sandboxId: string; metadata?: Record<string, string> }>>;
  /** Control-plane teardown by id, so an orphan can be killed without a
   * handle — and, again, without resuming it first. */
  kill?(id: string, options: { apiKey?: string }): Promise<unknown>;
  /** Completed lifecycle executions from E2B's seven-day event feed. */
  events?(options: { apiKey?: string; since?: number; offset?: number }): Promise<{ events: unknown[]; resumeAt?: number }>;
  /** Make template `name` exist: `base` built at `shape`'s CPU, memory and disk. */
  ensureTemplate?(base: string, name: string, shape: MachineShape, options: { apiKey?: string }): Promise<{ name?: string; diskGb?: number; shape?: MachineShape; limits?: ComputerLimits } | void>;
  /** Whether a template exists, and building one whose npx cache holds `packages` (warmTemplateName). */
  templateExists?(name: string, options: { apiKey?: string }): Promise<boolean>;
  ensureWarmTemplate?(base: string, name: string, packages: readonly string[], options: { apiKey?: string }): Promise<{ name?: string } | void>;
  /** Delete a snapshot (ready images); false when it was not there. */
  deleteSnapshot?(id: string, options: { apiKey?: string }): Promise<boolean>;
  /** The account's snapshots (ready images): id and full names. */
  listSnapshots?(options: { apiKey?: string }): Promise<Array<{ snapshotId: string; names?: string[] }>>;
}

/** E2B cloud worlds: one isolated sandbox per task attempt, automatically paused
 * after inactivity and transparently resumed on the next provider operation. */
export class E2BWorldProvider implements WorldProvider {
  readonly kind = 'e2b' as const;
  readonly parkable = true;
  readonly capabilities = { remote: true, pty: true, snapshots: true, ports: true, networkPolicy: true } as const;
  private sandboxes = new Map<string, E2BSandboxLike>();
  private states = new Map<string, WorldLifecycleState>();
  private refKey: Buffer;
  private destroyed = new WeakSet<WorldHandle>();

  constructor(
    private factory: E2BFactory = defaultE2BFactory(),
    private idleMs = envPositiveInt('KARMAX_E2B_IDLE_MS', DEFAULT_IDLE_MS),
    private template = e2bTemplate(),
    private resolveConnection?: (organizationId: string | undefined, provider: string, options?: { new?: boolean }) => ResolvedWorldProviderConnection | Promise<ResolvedWorldProviderConnection>,
    private desktopTemplate = process.env.KARMAX_E2B_DESKTOP_TEMPLATE ?? 'desktop',
    private referenceKeys?: WorldReferenceKeys,
  ) {
    // Legacy KWR1 key. With WorldReferenceKeys (every real boot) new references
    // are sealed with the vault's world-reference:key:v2, so this only reopens
    // references sealed before it: under KARMAX_WORLD_REF_KEY, else E2B_API_KEY
    // on self-hosted installs, else the development constant.
    this.refKey = crypto.createHash('sha256').update(
      process.env.KARMAX_WORLD_REF_KEY ?? process.env.E2B_API_KEY ?? 'karmax-development-world-ref',
    ).digest();
  }

  async create(spec: WorldSpec): Promise<World> {
    const connection = (await this.connection(spec.organizationId, { new: true }));
    const flavor = spec.environment?.flavor ?? 'headless';
    const baseTemplate = flavor === 'desktop'
      ? spec.environment?.template ?? spec.environment?.snapshot ?? connection?.config.desktopTemplate ?? this.desktopTemplate
      : spec.environment?.template ?? spec.environment?.snapshot ?? spec.environment?.image ?? connection?.config.template ?? this.template;
    // CPU, memory and disk are template properties on E2B. A project
    // environment snapshot was already built at its project's size
    // (environment-build.ts); any other base gets a template of the task's size.
    // A size above what the account allows (a value stored before its limits
    // were known) is fitted to them, never refused: the task runs and says so.
    const requested = machineShape({ resources: spec.resources });
    let shape = connection?.limits ? fitComputer(requested, connection.limits).shape : requested;
    const sizeWarnings: string[] = [];
    let selectedTemplate = baseTemplate;
    if (baseTemplate && !spec.environment?.snapshot && needsSizedTemplate(shape)) {
      try {
        const sized = await this.sizedTemplate(baseTemplate, shape, connection?.apiKey);
        selectedTemplate = sized.name;
        if (sized.shape) shape = sized.shape;
        // What a refusal taught is the account's limit: the form offers no more from now on.
        if (sized.limits && Object.keys(sized.limits).length)
          await connection?.recordLimits?.(sized.limits).catch(() => undefined);
      } catch (error) {
        if (spec.signal?.aborted) throw error;
        // Never fail a task over its size: it runs, at the template's own size, and says so.
        sizeWarnings.push(`This computer could not be prepared as ${describeMachine(shape)}, so it runs at its template's default size: ${
          error instanceof Error ? error.message : String(error)}`.slice(0, 600));
      }
    }
    // A login sandbox's CLI, already in the npx cache: its warm template once
    // built, else the base now while that builds (never waited for).
    if (spec.warmPackages?.length && selectedTemplate && selectedTemplate === baseTemplate && !needsSizedTemplate(shape))
      selectedTemplate = (await this.warmTemplate(selectedTemplate, spec.warmPackages, connection?.apiKey).catch(() => undefined)) ?? selectedTemplate;
    const reduced = (['cpu', 'memoryMb', 'diskGb'] as const).filter((key) => shape[key] !== requested[key]);
    if (reduced.length) sizeWarnings.unshift(limitWarning('e2b', reduced, shape, requested));
    const taskNetwork = e2bNetwork(spec);
    const requestTimeoutMs = envPositiveInt('KARMAX_E2B_REQUEST_TIMEOUT_MS', DEFAULT_REQUEST_TIMEOUT_MS);
    const generation = String(spec.generation ?? 1);
    const metadata = { karmaxTaskId: spec.taskId, karmaxHome: serviceHomeLabel(), karmaxGeneration: generation };
    const connectionOptions = {
      timeoutMs: this.idleMs,
      requestTimeoutMs,
      ...(spec.signal ? { signal: spec.signal } : {}),
      ...(flavor === 'desktop' ? { desktop: true } : {}),
      ...(connection?.apiKey ? { apiKey: connection.apiKey } : {}),
    };
    let sandbox = await this.findProvisioningSandbox(metadata, connectionOptions);
    let adopted = Boolean(sandbox);
    if (!sandbox) sandbox = await this.factory.create({
      ...(selectedTemplate ? { template: selectedTemplate } : {}),
      ...(flavor === 'desktop' ? { desktop: true } : {}),
      ...(connection?.apiKey ? { apiKey: connection.apiKey } : {}),
      timeoutMs: this.idleMs,
      requestTimeoutMs,
      lifecycle: { onTimeout: 'pause', autoResume: true },
      // `karmaxHome` scopes orphan reaping to sandboxes THIS deployment
      // created: several karmax instances (dev, prod, a colleague's) can share
      // one E2B account, and reaping by task id alone would kill theirs.
      // The organization label books this sandbox's runtime to its owner when
      // several organizations share one E2B account. It is left out of the
      // lookup above so sandboxes created before it existed are still adopted.
      metadata: { ...metadata, ...(spec.organizationId ? { karmaxOrganizationId: spec.organizationId } : {}) },
      // Git provisioning is trusted host work and may require protocols (most
      // notably GitHub SSH) that E2B's domain allowlist proxy resets even when
      // the host is explicitly allowed. No task code runs in this phase. The
      // final task policy is installed atomically below before the World escapes.
      allowInternetAccess: true,
    }).catch(async (error) => {
      if (spec.signal?.aborted) throw error;
      // E2B may finish allocating after its HTTP response exceeds the client
      // deadline. Reconcile provider truth before allowing Temporal to retry;
      // otherwise every retry can allocate another paid sandbox for one task.
      const recovered = await this.findProvisioningSandbox(metadata, connectionOptions).catch(() => undefined);
      if (recovered) {
        adopted = true;
        return recovered;
      }
      throw e2bFull(error) ?? error;
    });
    this.sandboxes.set(sandbox.sandboxId, sandbox);
    this.states.set(sandbox.sandboxId, 'ready');
    try {
      spec.signal?.throwIfAborted();
      const provisioner = provisionTarget(sandbox, spec.signal);
      // A recovered sandbox never escaped this create activity, so anything in
      // its workspace is an incomplete provisioning attempt, not user work.
      if (adopted && spec.readyImage) throw new ReadyImageUnusable('an earlier attempt\'s machine was adopted, which may not hold the ready image');
      if (adopted) await provisionRun(provisioner, `rm -rf ${ROOT} && mkdir -p ${ROOT}`);
      await provisionGitCredentials(provisioner, spec, HOME);
      const { repos, root, warnings, workdir, ephemeralPaths } = await provisionGitRepos(provisioner, spec, {
        root: ROOT, home: HOME,
        sshUrlError: 'E2B worlds require repositories as SSH Git URLs (for example git@github.com:org/repo.git), not local paths or HTTPS URLs',
        copyGlobsWarning: 'copyGlobs are host-local and were not copied into the remote E2B world',
      });
      // Clone credentials exist only during trusted provisioning. The agent's
      // execution environment gets a read/write checkout but no reusable secret;
      // pushes and merges go through the host-side Git broker.
      await provisionRun(provisioner, 'rm -f /home/user/.ssh/karmax-auth*');
      if (taskNetwork.network) {
        // `allowInternetAccess` is deliberately NOT sent here, and that does not
        // weaken the policy: the SDK defines `allowInternetAccess: false` as
        // *exactly* `denyOut: ['0.0.0.0/0']` (see SandboxNetworkUpdate in
        // node_modules/e2b), which this call already sends. It is a shorthand
        // for the catch-all deny rule, not a master override of the CIDR lists,
        // so the create-time `allowInternetAccess: true` above cannot resurrect
        // egress once these rules are installed. The update endpoint replaces
        // the egress configuration atomically, so this is the whole task policy.
        await sandbox.updateNetwork({
          allowOut: taskNetwork.network.allowOut,
          denyOut: taskNetwork.network.denyOut,
        });
      }
      const handle: WorldHandle = {
        version: 2,
        kind: 'e2b',
        provider: 'e2b',
        id: spec.taskId,
        root,
        workspaceRoot: root,
        branch: spec.branch ?? taskBranch(spec.taskId),
        base: repos[0]?.base ?? spec.base,
        target: repos[0]?.target ?? spec.target,
        repo: repos[0]?.repo,
        repos,
        ...(workdir ? { workdir } : {}),
        sealedProviderRef: this.sealRef({ sandboxId: sandbox.sandboxId, ...(spec.organizationId ? { organizationId: spec.organizationId } : {}),
          ...fundingRef(connection) }),
        meta: { releaseOnCompletion: true, environmentFlavor: flavor, ...fundingRef(connection),
          ...(ephemeralPaths.length ? { ephemeralPaths } : {}),
          ...(selectedTemplate ? { environmentArtifact: selectedTemplate } : {}) },
        ...(warnings.length || sizeWarnings.length ? { warnings: [...warnings, ...sizeWarnings] } : {}),
      };
      return new E2BWorld(handle, sandbox, this.idleMs, () => {
        this.sandboxes.delete(sandbox.sandboxId);
        this.states.delete(sandbox.sandboxId);
        this.destroyed.add(handle);
      });
    } catch (error) {
      await sandbox.kill().catch(() => undefined);
      this.sandboxes.delete(sandbox.sandboxId);
      this.states.delete(sandbox.sandboxId);
      throw error;
    }
  }

  /** The warm template of `base` and `packages` if it exists; if it does not,
   * its build starts in the background (one per name and key in this
   * process) and this sandbox starts from `base`. */
  private warm = new Map<string, { ready: boolean; pending?: Promise<unknown> }>();
  private async warmTemplate(base: string, packages: readonly string[], apiKey?: string): Promise<string | undefined> {
    const name = warmTemplateName(base, packages);
    const key = `${crypto.createHash('sha256').update(apiKey ?? '').digest('hex')}:${name}`;
    const known = this.warm.get(key);
    if (known?.ready) return name;
    if (known?.pending || !this.factory.templateExists || !this.factory.ensureWarmTemplate) return undefined;
    const options = apiKey ? { apiKey } : {};
    if (await this.factory.templateExists(name, options)) { this.warm.set(key, { ready: true }); return name; }
    const pending = timed('e2b.warm-template', () => this.factory.ensureWarmTemplate!(base, name, packages, options))
      .then(() => { this.warm.set(key, { ready: true }); }, () => { this.warm.delete(key); });
    this.warm.set(key, { ready: false, pending });
    return undefined;
  }

  /** The template of `base` at `shape`'s size, built on first use and then
   * reused (deterministic name; one in-flight build per name and key). */
  private sizing = new Map<string, Promise<{ name?: string; diskGb?: number; shape?: MachineShape; limits?: ComputerLimits } | void>>();
  private async sizedTemplate(base: string, shape: MachineShape, apiKey?: string): Promise<{ name: string; shape?: MachineShape; limits?: ComputerLimits }> {
    const name = sizedTemplateName(base, shape);
    if (!this.factory.ensureTemplate) throw new Error('this E2B client cannot build templates');
    const key = `${crypto.createHash('sha256').update(apiKey ?? '').digest('hex')}:${name}`;
    let pending = this.sizing.get(key);
    if (!pending) {
      pending = timed('e2b.size-template', () => this.factory.ensureTemplate!(base, name, shape, apiKey ? { apiKey } : {}));
      this.sizing.set(key, pending);
      pending.catch(() => this.sizing.delete(key));
    }
    const built = await pending;
    // The factory may answer with another template, fitted to the account's limits.
    const fitted = built?.shape ?? (built?.diskGb != null ? { ...shape, diskGb: built.diskGb } : undefined);
    const limits = built?.limits ?? (built?.diskGb != null ? { diskGb: built.diskGb } : undefined);
    return { name: built?.name ?? name, ...(fitted ? { shape: fitted } : {}), ...(limits ? { limits } : {}) };
  }

  async open(handle: WorldHandle): Promise<World> {
    const reference = this.refOf(handle);
    const sandboxId = reference.sandboxId;
    let sandbox = this.sandboxes.get(sandboxId);
    let rebooted = false;
    if (!sandbox || this.states.get(sandboxId) === 'parked') {
      const connection = await this.connection(reference.organizationId);
      ({ sandbox, rebooted } = await timed('e2b.connect', () => this.connectSandbox(sandboxId, handle, connection)));
      this.sandboxes.set(sandboxId, sandbox);
    }
    this.states.set(sandboxId, 'ready');
    const world = new E2BWorld(handle, sandbox, this.idleMs, () => {
        this.sandboxes.delete(sandboxId);
        this.states.delete(sandboxId);
        this.destroyed.add(handle);
      });
    if (rebooted) await world.replayBootHooks();
    return world;
  }

  /** Connects to a sandbox by id, resuming it if paused. E2B refuses to
   * restore a memory snapshot taken while the sandbox's guest agent was not
   * responding (a sandbox that ran out of memory, then paused on its timeout:
   * task_mxgl882eca118ac33e), since that memory would freeze it again. A cold
   * boot from its disk is then the only way back: files stay, processes do not. */
  private async connectSandbox(sandboxId: string, handle: WorldHandle | undefined, connection: ResolvedWorldProviderConnection | undefined,
  ): Promise<{ sandbox: E2BSandboxLike; rebooted: boolean }> {
    const options = { timeoutMs: this.idleMs,
      requestTimeoutMs: envPositiveInt('KARMAX_E2B_REQUEST_TIMEOUT_MS', DEFAULT_REQUEST_TIMEOUT_MS),
      ...(handle?.meta?.environmentFlavor === 'desktop' ? { desktop: true } : {}),
      ...(connection?.apiKey ? { apiKey: connection.apiKey } : {}) };
    return resumeOrColdBoot(sandboxId, (onResume) =>
      this.factory.connect(sandboxId, { ...options, ...(onResume ? { onResume } : {}) }));
  }

  async destroy(handle: WorldHandle): Promise<void> {
    const reference = this.refOf(handle);
    const connection = await this.connection(reference.organizationId);
    if (!this.factory.kill) { await (await this.open(handle)).destroy(); return; }
    await this.factory.kill(reference.sandboxId, connection?.apiKey ? { apiKey: connection.apiKey } : {});
    this.sandboxes.delete(reference.sandboxId);
    this.states.delete(reference.sandboxId);
    this.destroyed.add(handle);
  }

  async park(handle: WorldHandle): Promise<WorldHandle> {
    const reference = this.refOf(handle);
    const sandboxId = reference.sandboxId;
    if (this.states.get(sandboxId) === 'parked') return handle;
    const connection = (await this.connection(reference.organizationId));
    const sandbox = this.sandboxes.get(sandboxId) ?? (await this.connectSandbox(sandboxId, handle, connection)).sandbox;
    await timed('e2b.pause', () => sandbox.pause());
    this.sandboxes.set(sandboxId, sandbox);
    this.states.set(sandboxId, 'parked');
    return handle;
  }

  async status(handle: WorldHandle): Promise<WorldLifecycleState> {
    if (this.destroyed.has(handle)) return 'missing';
    const id = this.sandboxIdOf(handle);
    if (this.states.has(id)) return this.states.get(id)!;
    return 'ready'; // after a process restart the durable provider is authoritative on connect
  }

  openReference(handle: WorldHandle): void {
    this.refOf(handle);
  }

  /** Reconciliation probe: asks the control plane, never connect() — connecting
   * to an auto-resume sandbox would silently resume (and bill) a paused world. */
  async probe(handle: WorldHandle): Promise<WorldLifecycleState | undefined> {
    if (!this.factory.info) return undefined;
    const reference = this.refOf(handle);
    const connection = (await this.connection(reference.organizationId));
    try {
      const info = await this.factory.info(reference.sandboxId, connection?.apiKey ? { apiKey: connection.apiKey } : {});
      const state = String(info?.state ?? '').toLowerCase();
      if (!state) return undefined;
      if (['paused', 'pausing', 'stopped', 'stopping'].includes(state)) return 'parked';
      if (['running', 'starting', 'resuming', 'ready'].includes(state)) return 'ready';
      return 'missing';
    } catch (error) {
      return isMissingSandbox(error) ? 'missing' : undefined;
    }
  }

  /** Every live sandbox this deployment created, for the lifecycle sweep's
   * orphan reaper. Filtered server-side on the `karmaxHome` metadata so a
   * shared E2B account's other tenants are never even enumerated. */
  /** Ready images: E2B snapshots a running sandbox, its disk and memory, as a
   * template-like id `Sandbox.create` starts from at the sandbox's own size
   * (wiki features/ready-images). The sandbox is paused while it is taken. */
  async captureImage(world: World, name: string): Promise<{ ref: string }> {
    const sandbox = world instanceof E2BWorld ? world.sandboxForImage() : undefined;
    if (!sandbox?.createSnapshot) throw new Error('this E2B client cannot take snapshots');
    const snapshot = await sandbox.createSnapshot({ name });
    return { ref: String(snapshot.snapshotId) };
  }

  async deleteImage(ref: string, organizationId?: string): Promise<void> {
    if (!this.factory.deleteSnapshot) throw new Error('this E2B client cannot delete snapshots');
    const connection = await this.connection(organizationId);
    await this.factory.deleteSnapshot(ref, connection?.apiKey ? { apiKey: connection.apiKey } : {});
  }

  async listImages(prefix: string, organizationId?: string): Promise<Array<{ ref: string; name: string }>> {
    if (!this.factory.listSnapshots) return [];
    const connection = await this.connection(organizationId);
    const listed = await this.factory.listSnapshots(connection?.apiKey ? { apiKey: connection.apiKey } : {});
    // Names come as `<team slug>/<name>:<tag>`; the id is what create and delete take.
    return listed.flatMap((snapshot) => {
      const name = (snapshot.names ?? [snapshot.snapshotId]).map((value) => value.replace(/^.*\//, '').replace(/:.*$/, ''))
        .find((value) => value.startsWith(prefix));
      return name ? [{ ref: snapshot.snapshotId, name }] : [];
    });
  }

  async listSandboxes(organizationId?: string): Promise<ProviderSandboxRef[]> {
    if (!this.factory.list) return [];
    const connection = (await this.connection(organizationId));
    const apiKey = connection?.apiKey ? { apiKey: connection.apiKey } : {};
    const listed = await this.factory.list({ ...apiKey, metadata: { karmaxHome: serviceHomeLabel() } });
    return listed.map((sandbox) => ({
      sandboxId: sandbox.sandboxId,
      ...(sandbox.metadata?.karmaxTaskId ? { taskId: sandbox.metadata.karmaxTaskId } : {}),
      matches: (handle) => {
        try { return handle.kind === this.kind && this.sandboxIdOf(handle as WorldHandle) === sandbox.sandboxId; }
        catch { return undefined; }
      },
      destroy: async () => {
        if (this.factory.kill) await this.factory.kill(sandbox.sandboxId, apiKey);
        else await (await this.connectSandbox(sandbox.sandboxId, undefined, connection)).sandbox.kill();
        this.sandboxes.delete(sandbox.sandboxId);
        this.states.delete(sandbox.sandboxId);
      },
    }));
  }

  /** E2B pause/kill events carry the exact execution time and actual template
   * resources. Those are the billable intervals; a karmax runner lease is only
   * admission capacity and can outlive an auto-paused sandbox by days. */
  async listUsageEvents(organizationId: string, since?: number, resumeAt?: number): Promise<ProviderUsagePage> {
    if (!this.factory.events) return { events: [] };
    const connection = (await this.connection(organizationId));
    const { events, resumeAt: next } = await this.factory.events({
      ...(connection?.apiKey ? { apiKey: connection.apiKey } : {}), since, offset: resumeAt });
    const home = serviceHomeLabel();
    const normalized: ProviderUsageEvent[] = [];
    for (const raw of events) {
      const event = raw as any;
      if (!['sandbox.lifecycle.paused', 'sandbox.lifecycle.killed'].includes(String(event.type ?? ''))) continue;
      const data = event.event_data ?? event.eventData;
      const execution = data?.execution;
      const metadata = data?.sandbox_metadata ?? data?.sandboxMetadata;
      if (!execution || metadata?.karmaxHome !== home) continue;
      const id = String(event.sandbox_execution_id ?? event.sandboxExecutionId ?? '');
      const sandboxId = String(event.sandbox_id ?? event.sandboxId ?? '');
      const activeMs = Number(execution.execution_time ?? execution.executionTime);
      const startedAt = Date.parse(String(execution.started_at ?? execution.startedAt ?? ''));
      const eventAt = Date.parse(String(event.timestamp ?? ''));
      const cpu = Number(execution.vcpu_count ?? execution.vcpuCount);
      const memoryMb = Number(execution.memory_mb ?? execution.memoryMb);
      if (!id || !sandboxId || !Number.isFinite(activeMs) || activeMs < 0
        || !Number.isFinite(startedAt) || !Number.isFinite(eventAt)
        || !Number.isFinite(cpu) || cpu <= 0 || !Number.isFinite(memoryMb) || memoryMb < 0) continue;
      normalized.push({ id, sandboxId,
        ...(typeof metadata?.karmaxTaskId === 'string' && metadata.karmaxTaskId
          ? { taskId: metadata.karmaxTaskId } : {}),
        ...(typeof metadata?.karmaxOrganizationId === 'string' && metadata.karmaxOrganizationId
          ? { organizationId: metadata.karmaxOrganizationId } : {}),
        startedAt, endedAt: startedAt + activeMs, activeMs, cpu, memoryMb });
    }
    return { events: normalized, ...(next !== undefined ? { resumeAt: next } : {}) };
  }

  private sealRef(value: Record<string, string>): string {
    if (this.referenceKeys) return this.referenceKeys.seal(value);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.refKey, iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return Buffer.concat([Buffer.from('KWR1'), iv, cipher.getAuthTag(), body]).toString('base64url');
  }

  private openRef(value: string): Record<string, string> {
    if (value.startsWith('KWR2.') && this.referenceKeys) return this.referenceKeys.open(value);
    const blob = Buffer.from(value, 'base64url');
    if (blob.subarray(0, 4).toString() !== 'KWR1') throw new Error('invalid sealed provider reference');
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.refKey, blob.subarray(4, 16));
    decipher.setAuthTag(blob.subarray(16, 32));
    return JSON.parse(Buffer.concat([decipher.update(blob.subarray(32)), decipher.final()]).toString('utf8'));
  }

  private refOf(handle: WorldHandle): { sandboxId: string; organizationId?: string } {
    if (handle.sealedProviderRef) {
      const value = this.openRef(handle.sealedProviderRef);
      if (value.sandboxId) return { sandboxId: value.sandboxId, organizationId: connectionScope(value) };
    }
    throw new Error('invalid E2B world handle');
  }

  private sandboxIdOf(handle: WorldHandle): string { return this.refOf(handle).sandboxId; }

  /** Adopt an unregistered sandbox created by an earlier indeterminate request.
   * The generation makes this safe across discard/recreate cycles. A one-time
   * legacy lookup recovers sandboxes created immediately before this metadata
   * key shipped (including in-flight activities during a worker roll). */
  private async findProvisioningSandbox(
    metadata: Record<string, string>,
    options: { timeoutMs: number; requestTimeoutMs: number; apiKey?: string; desktop?: boolean; signal?: AbortSignal },
  ): Promise<E2BSandboxLike | undefined> {
    if (!this.factory.list) return undefined;
    const api = {
      ...(options.apiKey ? { apiKey: options.apiKey } : {}),
      requestTimeoutMs: options.requestTimeoutMs,
      ...(options.signal ? { signal: options.signal } : {}),
    };
    const { karmaxGeneration: generation, ...scope } = metadata;
    const candidates = await this.factory.list({ ...api, metadata: scope });
    let matches = candidates.filter(candidate => candidate.metadata?.karmaxGeneration === generation);
    if (!matches.length) matches = candidates.filter(candidate => !candidate.metadata?.karmaxGeneration);
    if (!matches.length) return undefined;
    if (matches.length > 1) {
      // No candidate has been registered yet, so none contains user work. Clear
      // ambiguous duplicates instead of choosing one arbitrarily and leaking the
      // rest; the caller will make one clean replacement on its next retry.
      if (this.factory.kill) await Promise.all(matches.map((candidate) =>
        this.factory.kill!(candidate.sandboxId, options.apiKey ? { apiKey: options.apiKey } : {}).catch(() => undefined)));
      throw new Error(`multiple E2B sandboxes exist for task generation ${metadata.karmaxTaskId}/${metadata.karmaxGeneration}`);
    }
    const id = matches[0]!.sandboxId;
    try {
      return (await resumeOrColdBoot(id, (onResume) => this.factory.connect(id, { ...options, ...(onResume ? { onResume } : {}) }))).sandbox;
    } catch (error) {
      // E2B's inventory lags a kill: a sandbox destroyed moments ago can still be
      // listed, and connecting to it answers "not found" (Live e2b #51, 2026-12-23:
      // a task's next world, opened right after its last was destroyed). Gone is
      // nothing to adopt and nothing to leak, so the caller allocates a new one.
      if (isMissingSandbox(error)) return undefined;
      throw error;
    }
  }

  private async connection(organizationId: string | undefined, options?: { new?: boolean }): Promise<ResolvedWorldProviderConnection | undefined> {
    if (this.resolveConnection) return (await this.resolveConnection(organizationId, this.kind, options));
    return process.env.E2B_API_KEY ? { organizationId, provider: this.kind, apiKey: process.env.E2B_API_KEY,
      config: { template: this.template, desktopTemplate: this.desktopTemplate } } : undefined;
  }
}

class E2BWorld implements World {
  constructor(public handle: WorldHandle, private sandbox: E2BSandboxLike, private idleMs: number, private onDestroy: () => void) {}

  /** The sandbox, for its provider to snapshot as a ready image. */
  sandboxForImage(): E2BSandboxLike { return this.sandbox; }

  /** Every command holds the sandbox's lease while it runs: E2B pauses a
   * sandbox when its timeout lapses, whatever it is doing, and a long series of
   * short commands (a resource save) never refreshed it (pramana#1: paused
   * every 10 minutes for an hour, until the save gave up). */
  async exec(cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    const release = this.keepAlive();
    try { return await this.envd(() => this.execOnce(cmd, args, opts)); } finally { release(); }
  }

  /**
   * A request into a paused sandbox resumes it from its memory (auto-resume).
   * When E2B cannot do that — its memory snapshot was taken while envd was not
   * responding — its edge answers the request itself, HTTP 409, before envd
   * sees it, so the request never ran. Such a sandbox comes back only through
   * an explicit resume, which can cold-boot it (resumeOrColdBoot), and the
   * request is then sent once more. Without this, a sandbox E2B paused while
   * this process held it as running failed every command for good
   * (task_mxgl882eca118ac33e: no park could push its branch, so it never
   * hibernated either).
   */
  private async envd<T>(request: () => Promise<T>): Promise<T> {
    try {
      return await request();
    } catch (error) {
      if (!autoResumeRefused(error) || !this.sandbox.connect) throw error;
      await this.resume(error);
      return request();
    }
  }

  private resuming?: Promise<void>;
  /** One explicit resume for every request that met the refusal at once. */
  private resume(refusal: unknown): Promise<void> {
    const sandbox = this.sandbox;
    this.resuming ??= (async () => {
      const { rebooted } = await resumeOrColdBoot(sandbox.sandboxId, (onResume) => sandbox.connect!({ timeoutMs: this.idleMs,
        requestTimeoutMs: REATTACH_REQUEST_MS, ...(onResume ? { onResume } : {}) }))
        .catch((error: unknown) => { throw new Error(`E2B could not resume sandbox ${sandbox.sandboxId} (${errorText(refusal)}): ${errorText(error)}`, { cause: error }); });
      if (rebooted) await this.replayBootHooks();
    })().finally(() => { this.resuming = undefined; });
    return this.resuming;
  }

  /** A cold boot keeps the disk, not the processes: run the project's boot
   * commands again, as a VM world does after a restart (`machineHooks`,
   * project-runtime.ts). Setup is not replayed: what it installed is on the
   * disk. Failures are warnings, as at create. Never through envd(): it runs
   * inside a resume, which must not wait on itself. */
  async replayBootHooks(): Promise<void> {
    const hooks = this.handle.meta?.machineHooks as { boot?: string[] } | undefined;
    if (!hooks?.boot?.length) return;
    const release = this.keepAlive();
    try {
      for (const command of hooks.boot) {
        const result = await this.execOnce('bash', ['-lc', command], { timeoutMs: BOOT_HOOK_TIMEOUT_MS })
          .catch((error: unknown) => ({ code: -1, stdout: '', stderr: errorText(error) }));
        if (result.code !== 0)
          console.warn(`[e2b] ${this.handle.id}: environment command "${command}" failed after a cold boot: ${(result.stderr || result.stdout).slice(-300)}`);
      }
    } finally { release(); }
  }

  private async execOnce(cmd: string, args: string[], opts: ExecOptions): Promise<ExecResult> {
    const line = [cmd, ...args].map(shellQuote).join(' ');
    const runOpts = { cwd: this.cwd(opts.cwd), envs: this.remoteEnv(opts.env), timeoutMs: opts.timeoutMs ?? 120_000 };
    // STDIN path (a secret fed to an in-world helper, kept out of argv/env/files
    // where the co-resident agent could read it): start in the background with
    // stdin open, push the input, signal EOF, then await completion.
    if (opts.input !== undefined) {
      try {
        const handle: any = await (this.sandbox.commands.run as any)(line, { ...runOpts, background: true, stdin: true });
        try {
          await handle.sendStdin(opts.input);
          await handle.closeStdin();
        } catch (stdinError) {
          // A command that exits before reading its input (missing file or
          // binary) leaves only a stale pid behind; its own exit explains why.
          if (await handle.kill().catch(() => false)) throw stdinError;
        }
        const result: any = await handle.wait();
        return { stdout: String(result?.stdout ?? ''), stderr: String(result?.stderr ?? ''),
          code: Number(result?.exitCode ?? 0) };
      } catch (error: any) {
        return commandErrorResult(error);
      }
    }
    try {
      const result = await this.sandbox.commands.run(line, runOpts);
      return {
        stdout: String(result?.stdout ?? ''),
        stderr: String(result?.stderr ?? ''),
        code: Number(result?.exitCode ?? result?.code ?? 0),
      };
    } catch (error: any) {
      return commandErrorResult(error);
    }
  }

  async readFile(relPath: string): Promise<string> {
    return (await this.readFileBuffer(relPath)).toString('utf8');
  }

  async readFileBuffer(relPath: string): Promise<Buffer> {
    const file = this.filePath(relPath);
    return this.transfer(async () => {
      const value = await this.sandbox.files.read(file, { format: 'bytes' });
      return typeof value === 'string' ? Buffer.from(value) : Buffer.from(toBytes(value));
    }, async () => Buffer.from(await (await this.directTransfer('read', file)).arrayBuffer()));
  }

  async readFilePrefix(relPath: string, maxBytes: number): Promise<Buffer> {
    const file = this.filePath(relPath);
    const abort = new AbortController();
    return this.transfer(async () => readPrefix(await this.sandbox.files.read(file,
      { format: 'stream', signal: abort.signal }) as unknown as ReadableStream<Uint8Array>, maxBytes, abort),
    async () => {
      const direct = new AbortController();
      const response = await this.directTransfer('read', file, undefined, direct.signal);
      return readPrefix(response.body ?? new Blob([]).stream(), maxBytes, direct);
    });
  }

  /** envd's file reads have no offset, so a range is cut from the stream
   * (which stops once past its end): bounded memory, and only a seek far into
   * a large file reads more than it sends. */
  readFileStream(relPath: string, range?: { start: number; end: number }): AsyncIterable<Buffer> {
    return range ? sliceStream(this.readWholeStream(relPath), range) : this.readWholeStream(relPath);
  }

  async fileSize(relPath: string): Promise<number> {
    const file = this.filePath(relPath);
    if (this.sandbox.files.getInfo) {
      const info = await this.envd(() => this.sandbox.files.getInfo!(file));
      if (info.type !== 'file' || typeof info.size !== 'number') throw new Error('not a regular file');
      return info.size;
    }
    const stat = await this.exec('stat', ['-L', '-c', '%F|%s', '--', file]);
    const [type, size] = stat.stdout.trim().split('|');
    if (stat.code !== 0 || type !== 'regular file' && type !== 'regular empty file') throw new Error(stat.stderr.trim() || 'not a regular file');
    return Number(size);
  }

  private async *readWholeStream(relPath: string): AsyncGenerator<Buffer> {
    const file = this.filePath(relPath);
    const abort = new AbortController();
    const stream = await this.transfer(async () => await this.sandbox.files.read(file,
      { format: 'stream', signal: abort.signal }) as unknown as ReadableStream<Uint8Array>,
    async () => (await this.directTransfer('read', file, undefined, abort.signal)).body ?? new Blob([]).stream());
    const reader = stream.getReader();
    const release = this.keepAlive();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        yield Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      }
    } finally {
      release();
      // A consumer that stops early must not leave the download running.
      abort.abort();
      await reader.cancel().catch(() => undefined);
    }
  }

  async writeFile(relPath: string, content: string): Promise<void> {
    await this.writeFileBuffer(relPath, Buffer.from(content));
  }

  async writeFileBuffer(relPath: string, content: Buffer): Promise<void> {
    const file = this.filePath(relPath);
    await this.transfer(() => this.sandbox.files.write(file, content), () => this.directTransfer('write', file, content));
  }

  /**
   * The SDK sends every file transfer to a sandbox over one process-wide HTTP/2
   * session. After a large upload E2B's edge can reset that session's streams
   * (NGHTTP2_ENHANCE_YOUR_CALM), and every later transfer on it fails until the
   * worker restarts — 18 identical failed turns in legibench3#18, while a fresh
   * process reached the same sandbox at once. A transfer that fails on transport
   * is therefore sent once more through the sandbox's signed file URL, on a
   * connection of its own, and so is every later transfer to that sandbox from
   * this process. A failure the sandbox reported (a missing file, a permission)
   * is not transport, so it is never rerouted.
   */
  private async transfer<T>(viaSession: () => Promise<T>, direct: () => Promise<T>): Promise<T> {
    const release = this.keepAlive();
    try { return await this.envd(() => this.transferOnce(viaSession, direct)); } finally { release(); }
  }

  private async transferOnce<T>(viaSession: () => Promise<T>, direct: () => Promise<T>): Promise<T> {
    const id = this.sandbox.sandboxId;
    const available = !!this.sandbox.uploadUrl && !!this.sandbox.downloadUrl;
    if (available && droppedTransferSessions.has(id)) return direct();
    try {
      return await viaSession();
    } catch (error) {
      if (!available || !isTransportError(error)) throw error;
      droppedTransferSessions.add(id);
      return direct();
    }
  }

  private async directTransfer(operation: 'read', file: string, content?: undefined, signal?: AbortSignal): Promise<Response>;
  private async directTransfer(operation: 'write', file: string, content: Buffer): Promise<Response>;
  private async directTransfer(operation: 'read' | 'write', file: string, content?: Buffer, signal?: AbortSignal): Promise<Response> {
    const sign = (operation === 'write' ? this.sandbox.uploadUrl! : this.sandbox.downloadUrl!).bind(this.sandbox);
    // Only a secured sandbox signs its URLs, and only a signed URL can expire.
    const url = await sign(file, { useSignatureExpiration: SIGNED_FILE_URL_SECONDS })
      .catch((error: unknown) => { if ((error as Error)?.name === 'InvalidArgumentError') return sign(file); throw error; });
    let body: FormData | undefined;
    if (content) {
      body = new FormData();
      body.append('file', new Blob([content]), path.posix.basename(file));
    }
    // The URL carries a signature: it must never reach an error message or a log.
    const response = await fetch(url, { method: content ? 'POST' : 'GET', ...(body ? { body } : {}),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(DIRECT_TRANSFER_TIMEOUT_MS)]) : AbortSignal.timeout(DIRECT_TRANSFER_TIMEOUT_MS) })
      .catch((error: unknown) => { throw new Error(`E2B file ${operation} failed: ${describeTransport(error)}`, { cause: error }); });
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).trim().slice(0, 500);
      // No `status` property: a missing FILE must never read as a missing sandbox
      // (isMissingSandbox), which would authorize reaping the world.
      const failure = new Error(`E2B file ${operation} failed: HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
      if (response.status === 404) failure.name = 'FileNotFoundError';
      throw failure;
    }
    return response;
  }

  async listFiles(): Promise<string[]> {
    const listed = await this.exec('bash', ['-lc', "find . -name .karmax-injection -prune -o -type f -not -path '*/.git/*' -print -o -type l -not -path '*/.git/*' -print | sed 's#^./##'"],
      { cwd: this.handle.root, timeoutMs: 120_000 });
    if (listed.code !== 0) throw new Error(listed.stderr || 'failed to list remote world files');
    return listed.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  }

  async startProcess(spec: WorldProcessSpec): Promise<WorldProcess> {
    const outputs = new Set<(chunk: string) => void>();
    const exits = new Set<(code: number | null) => void>();
    const pending: string[] = [];
    let attached = false;
    const stdoutDecoder = new TextDecoder(), stderrDecoder = new TextDecoder();
    const emit = (data: unknown, decoder: TextDecoder) => {
      const chunk = sdkText(data, decoder);
      if (!chunk) return;
      if (!attached) pending.push(chunk);
      for (const listener of outputs) listener(chunk);
    };
    const command = await this.envd(() => this.sandbox.commands.run(spec.command, {
      background: true,
      cwd: this.cwd(spec.cwd),
      envs: this.remoteEnv(spec.env),
      // A background process is long-lived by definition — a review dev server
      // stays up for as long as the human is clicking around. The SDK's
      // CommandStartOpts.timeoutMs defaults to 60s and would kill it mid-review
      // with a spurious exit; 0 disables that bound, as openPty already does.
      // (keepAlive() below refreshes the *sandbox* lease, not this timeout.)
      timeoutMs: 0,
      onStdout: (data: unknown) => emit(data, stdoutDecoder),
      onStderr: (data: unknown) => emit(data, stderrDecoder),
    }));
    let exited = false;
    let exitCode: number | null = null;
    const stopKeepAlive = this.keepAlive();
    void Promise.resolve(command?.wait?.()).then((result) => {
      stopKeepAlive();
      emit(stdoutDecoder.decode(), stdoutDecoder);
      emit(stderrDecoder.decode(), stderrDecoder);
      exited = true;
      exitCode = Number(result?.exitCode ?? result?.code ?? 0);
      for (const listener of exits) listener(exitCode);
    }).catch((error) => {
      stopKeepAlive();
      // wait() rejects with CommandExitError for every nonzero exit; its stderr
      // has already streamed. Only a lost stream has no status of its own.
      const code = processExitCode(error);
      if (code === undefined) emit(error?.message ?? error, stderrDecoder);
      exited = true;
      exitCode = code ?? -1;
      for (const listener of exits) listener(exitCode);
    });
    return {
      onOutput(listener) {
        outputs.add(listener);
        if (!attached) {
          attached = true;
          for (const chunk of pending.splice(0)) listener(chunk);
        }
        return () => outputs.delete(listener);
      },
      onExit(listener) {
        if (exited) queueMicrotask(() => listener(exitCode));
        else exits.add(listener);
        return () => exits.delete(listener);
      },
      async kill() { stopKeepAlive(); await command?.kill?.(); },
    };
  }

  async openPty(spec: WorldPtySpec = {}): Promise<WorldPty> {
    const sandbox = this.sandbox;
    const outputs = new Set<(chunk: string) => void>();
    const exits = new Set<(code: number | null, termination?: WorldPtyTermination) => void>();
    const pending: string[] = [];
    let attached = false;
    let exited = false;
    let exitCode: number | null = null;
    let termination: WorldPtyTermination | undefined;
    let closed = false;
    const decoder = new TextDecoder();
    const onData = (data: unknown) => {
      const chunk = sdkText(data, decoder);
      if (!chunk) return;
      if (!attached) pending.push(chunk);
      for (const listener of outputs) listener(chunk);
    };
    let terminal = await this.envd(() => this.sandbox.pty.create({
      cols: spec.cols ?? 80,
      rows: spec.rows ?? 24,
      cwd: this.cwd(spec.cwd),
      envs: this.remoteEnv(spec.env),
      timeoutMs: 0,
      onData,
    }));
    const remotePid = Number(terminal.pid);
    const stopKeepAlive = this.keepAlive();
    if (spec.command) await sandbox.pty.sendInput(remotePid, new TextEncoder().encode(`${spec.command}\n`));
    let reattached: number[] = [];
    const follow = () => void Promise.resolve(terminal.wait?.()).then((result) => {
      stopKeepAlive();
      const code = Number(result?.exitCode ?? result?.code ?? 0);
      onData(decoder.decode());
      exited = true;
      exitCode = code;
      for (const listener of exits) listener(code);
    }).catch(async (error) => {
      const ending = ptyEnding(error);
      reattached = reattached.filter((at) => Date.now() - at < REATTACH_WINDOW_MS);
      if (ending.termination && 'lost' in ending.termination && !closed && reattached.length < REATTACH_LIMIT) {
        reattached.push(Date.now());
        const again = await this.reattachPty(remotePid, onData).catch(() => undefined);
        if (again && !closed) { terminal = again; return follow(); }
        if (again) void again.disconnect?.();
      }
      stopKeepAlive();
      exited = true;
      ({ code: exitCode, termination } = ending);
      for (const listener of exits) listener(exitCode, termination);
    });
    follow();
    return {
      onData(listener) {
        outputs.add(listener);
        if (!attached) { attached = true; for (const chunk of pending.splice(0)) listener(chunk); }
        return () => outputs.delete(listener);
      },
      onExit(listener) {
        if (exited) queueMicrotask(() => listener(exitCode, termination));
        else exits.add(listener);
        return () => exits.delete(listener);
      },
      async write(data) { await sandbox.pty.sendInput(remotePid, new TextEncoder().encode(data)); },
      async resize(cols, rows) { await sandbox.pty.resize(remotePid, { cols, rows }); },
      async close() {
        closed = true;
        stopKeepAlive();
        if (typeof terminal.kill === 'function') await terminal.kill();
        else await sandbox.pty.kill(remotePid);
      },
    };
  }

  /** Another branch of a repo in this sandbox (SPEC §11.1, multi-PR). The repos
   *  here are real clones, so this is one `git worktree add` run in place. */
  async addCheckout(spec: WorldCheckoutSpec): Promise<WorldHandle> {
    return addCheckoutViaExec(this, spec);
  }

  async destroy(): Promise<void> {
    await this.sandbox.kill();
    this.onDestroy();
  }

  /** E2B pauses a sandbox when its plan's continuous-runtime cap expires (one
   * hour on Hobby, whatever timeout karmax requests; task 350). The pause drops
   * every stream into the sandbox but its processes survive it, so resume the
   * sandbox, which starts a new runtime window, and follow the same PTY. A
   * sandbox frozen by memory exhaustion fails these bounded requests instead. */
  private async reattachPty(pid: number, onData: (data: unknown) => void): Promise<any> {
    if (!this.sandbox.pty.connect) return undefined;
    await this.sandbox.connect?.({ timeoutMs: this.idleMs, requestTimeoutMs: REATTACH_REQUEST_MS });
    return this.sandbox.pty.connect(pid, { onData, timeoutMs: 0, requestTimeoutMs: REATTACH_REQUEST_MS });
  }

  /** Reads the sandbox's own metrics from E2B's control plane, which keeps
   * answering while memory exhaustion has frozen envd (tasks 348 and 349). */
  async diagnose({ since, now = Date.now() }: { since: number; now?: number }): Promise<WorldDiagnosis | undefined> {
    if (!this.sandbox.getMetrics) return undefined;
    try {
      const samples = await withTimeout(this.sandbox.getMetrics({ start: new Date(now - DIAGNOSIS_WINDOW_MS), end: new Date(now) }), 10_000);
      return diagnoseMetrics(samples.map((s) => ({ at: new Date(s.timestamp).getTime(), memUsed: s.memUsed, memTotal: s.memTotal })), { since, now });
    } catch {
      return undefined; // diagnosis must never replace the failure it explains
    }
  }

  async fetchPort(port: number, requestPath: string, request: WorldHttpRequest = { method: 'GET' }): Promise<WorldHttpResponse> {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('invalid preview port');
    const host = this.sandbox.getHost?.(port) ?? `${port}-${this.sandbox.sandboxId}.e2b.app`;
    const safePath = requestPath.startsWith('/') ? requestPath : `/${requestPath}`;
    const method = request.method.toUpperCase();
    const response = await fetch(`https://${host}${safePath}`, {
      method,
      headers: {
        ...(request.headers ?? {}),
        ...(this.sandbox.trafficAccessToken ? { 'x-access-token': this.sandbox.trafficAccessToken } : {}),
      },
      ...(!['GET', 'HEAD'].includes(method) && request.body?.length ? { body: request.body } : {}),
      redirect: 'manual',
    });
    return worldHttpResponse(response);
  }

  async previewSocketTarget(port: number, requestPath: string) {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('invalid preview port');
    const host = this.sandbox.getHost?.(port) ?? `${port}-${this.sandbox.sandboxId}.e2b.app`;
    const safePath = requestPath.startsWith('/') ? requestPath : `/${requestPath}`;
    return { url: `wss://${host}${safePath}`,
      ...(this.sandbox.trafficAccessToken ? { headers: { 'x-access-token': this.sandbox.trafficAccessToken } } : {}) };
  }

  private screen?: DesktopControl;
  desktop(): DesktopControl {
    if (this.handle.meta?.environmentFlavor !== 'desktop') throw new Error('this is a headless world');
    return (this.screen ??= x11Desktop((cmd, args, opts) => this.exec(cmd, args, opts)));
  }

  async desktopSession() {
    if (this.handle.meta?.environmentFlavor !== 'desktop') throw new Error('this is a headless world');
    if (!this.sandbox.stream) throw new Error('the selected E2B template does not expose E2B Desktop streaming');
    await this.sandbox.stream.start({ requireAuth: true });
    const authKey = this.sandbox.stream.getAuthKey();
    return { provider: 'e2b', url: this.sandbox.stream.getUrl({ authKey, autoConnect: true, resize: 'scale' }) };
  }

  private filePath(relPath: string): string {
    const safe = worldRelativePath(relPath);
    if (safe === '.') throw new Error('path is a directory');
    return path.posix.join(this.handle.root, safe);
  }

  private cwd(value?: string): string {
    if (!value) return worldWorkingDirectory(this.handle);
    // Existing activity callers sometimes pass the handle's absolute repo roots.
    if (value === this.handle.root || value.startsWith(`${this.handle.root}/`)) return value;
    const safe = worldRelativePath(value);
    return safe === '.' ? this.handle.root : path.posix.join(this.handle.root, safe);
  }

  private remoteEnv(env?: Record<string, string>): Record<string, string> {
    const next = { ...(env ?? {}) };
    // Host credential paths are not meaningful in a remote filesystem, and
    // credentials must not cross into the untrusted task world. Trusted remote
    // writes are performed by the host-side Git broker.
    delete next.GIT_SSH_COMMAND;
    delete next.GIT_ASKPASS;
    delete next.GH_TOKEN;
    return next;
  }

  /** E2B's timeout is a renewable sandbox lease, not process-idle detection.
   * Refresh it while a PTY/background process is active so a long model turn or
   * review server cannot be paused underneath its runner lease. */
  private keepAlive(): () => void {
    if (!this.sandbox.setTimeout) return () => {};
    let stopped = false;
    const interval = Math.max(30_000, Math.min(60_000, Math.floor(this.idleMs / 3)));
    // Shared across everything holding the lease, so thousands of short
    // commands cost one control-plane call per interval, not one each.
    const refresh = () => {
      if (stopped || Date.now() - this.leaseRefreshedAt < interval) return;
      this.leaseRefreshedAt = Date.now();
      void this.sandbox.setTimeout!(this.idleMs).catch(() => { this.leaseRefreshedAt = 0; });
    };
    refresh();
    const timer = setInterval(refresh, interval);
    timer.unref();
    return () => { if (!stopped) { stopped = true; clearInterval(timer); } };
  }
  private leaseRefreshedAt = 0;
}

/** Go's signal names, as envd reports a signalled process ("signal: killed"). */
const ENVD_SIGNALS: Record<string, NodeJS.Signals> = {
  killed: 'SIGKILL', terminated: 'SIGTERM', interrupt: 'SIGINT', hangup: 'SIGHUP', quit: 'SIGQUIT',
  aborted: 'SIGABRT', 'segmentation fault': 'SIGSEGV', 'bus error': 'SIGBUS', 'broken pipe': 'SIGPIPE',
  'illegal instruction': 'SIGILL', 'floating point exception': 'SIGFPE', 'alarm clock': 'SIGALRM',
};

/** envd ends a signalled PTY with exit -1 and names the signal in `error`; a
 * rejection without an exit status means the stream, not the process, ended. */
function ptyEnding(error: any): { code: number | null; termination?: WorldPtyTermination } {
  if (typeof error?.exitCode !== 'number') return { code: null, termination: { lost: error instanceof Error ? error : new Error(String(error)) } };
  const signal = error.exitCode === -1
    ? ENVD_SIGNALS[/^signal: (.+?)(?: \(core dumped\))?$/.exec(String(error.error ?? error.message ?? ''))?.[1] ?? '']
    : undefined;
  return signal ? { code: null, termination: { signal } } : { code: error.exitCode };
}

/** The status of a background process that exited nonzero; undefined when the
 * stream ended without one or envd reports a signal (-1). */
function processExitCode(error: any): number | undefined {
  const code = error?.exitCode;
  return typeof code === 'number' && Number.isInteger(code) && code >= 0 ? code : undefined;
}

/** E2B's 409 to a resume that would restore a memory snapshot taken while the
 * sandbox's guest agent was not responding; it names the way out, a resume
 * without memory. Any other conflict (say, a resume already under way) is
 * not this, and must not cost the sandbox its processes. */
export function memoryRestoreRefused(error: unknown): boolean {
  const value = error as { statusCode?: number; status?: number; message?: unknown } | undefined;
  const text = String(value?.message ?? '');
  return (value?.statusCode === 409 || value?.status === 409 || /^409\b/.test(text)) && /\bmemory\b/i.test(text);
}

/** The edge's answer, before envd, to a request into a paused sandbox it
 * cannot auto-resume: HTTP 409, as the SDK's RPC (`2: [unknown] HTTP 409`),
 * envd API (`409: …`) or a signed-URL transfer (`… failed: HTTP 409`) reports it. */
export function autoResumeRefused(error: unknown): boolean {
  const value = error as { statusCode?: number; message?: unknown } | undefined;
  const text = String(value?.message ?? '');
  return value?.statusCode === 409 || /\bHTTP 409\b/.test(text) || text.startsWith('409: ');
}

/** Resume a sandbox from its memory, else, when E2B refuses that memory, by a
 * cold boot from its disk. */
export async function resumeOrColdBoot<T>(sandboxId: string, connect: (onResume?: 'reboot') => Promise<T>): Promise<{ sandbox: T; rebooted: boolean }> {
  try {
    return { sandbox: await connect(), rebooted: false };
  } catch (error) {
    if (!memoryRestoreRefused(error)) throw error;
    console.warn(`[e2b] ${sandboxId}: its memory cannot be restored (${errorText(error)}), so it is cold-booted from its disk; its processes are gone`);
    return { sandbox: await connect('reboot'), rebooted: true };
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** E2B uses CommandExitError with a numeric exitCode for ordinary process
 * failures. Timeout/socket/control-plane failures have no numeric process exit;
 * rethrow those intact so the activity boundary can inspect their structured
 * code/cause instead of receiving an invalid `ExecResult.code = NaN`. */
function commandErrorResult(error: any): ExecResult {
  const code = Number(error?.exitCode ?? error?.code);
  if (!Number.isFinite(code)) throw error;
  return {
    stdout: String(error?.stdout ?? ''),
    stderr: String(error?.stderr ?? error?.message ?? error),
    code,
  };
}

/** Trusted-provisioning adapter over the sandbox SDK. Never catches: real SDK
 * errors (including nonzero-exit throws) must reach the caller unchanged. */
function provisionTarget(sandbox: E2BSandboxLike, signal?: AbortSignal): ProvisionTarget {
  return {
    async run(command, timeoutMs) {
      try {
        const result = await sandbox.commands.run(command, { timeoutMs, ...(signal ? { signal } : {}) });
        return { stdout: String(result?.stdout ?? ''), stderr: String(result?.stderr ?? ''),
          code: Number(result?.exitCode ?? result?.code ?? 0) };
      } catch (error) {
        // E2B throws CommandExitError for ordinary non-zero exits. Its generic
        // Error.message is only "exit status N", while the useful Git/compiler
        // diagnosis remains on stdout/stderr. Normalize that expected shape so
        // runOrThrow can surface the captured output just like every other world.
        const failed = error as { exitCode?: unknown; code?: unknown; stdout?: unknown; stderr?: unknown };
        const code = Number(failed.exitCode ?? failed.code);
        if (Number.isFinite(code)) return {
          stdout: String(failed.stdout ?? ''),
          stderr: String(failed.stderr ?? ''),
          code,
        };
        throw error;
      }
    },
    async writeFile(remotePath, content) { await sandbox.files.write(remotePath, content); },
  };
}


function defaultE2BFactory(): E2BFactory {
  const sdk = async (): Promise<any> => {
    try {
      // Loaded on first use so local-only boots never pay for the cloud SDK.
      return await import('e2b');
    } catch (error) {
      throw new Error(`E2B world requested but the e2b SDK is unavailable: ${String(error)}`);
    }
  };
  return {
    ensureTemplate: buildSizedTemplate,
    templateExists: e2bTemplateExists,
    ensureWarmTemplate: buildWarmTemplate,
    async create(options) {
      const { template, desktop, ...opts } = options;
      if (desktop) {
        const { Sandbox } = await import('@e2b/desktop');
        return Sandbox.create(template ?? 'desktop', opts);
      }
      const { Sandbox } = await sdk();
      return template ? Sandbox.create(template, opts) : Sandbox.create(opts);
    },
    async connect(id, options) {
      const { desktop, ...opts } = options;
      if (desktop) {
        const { Sandbox } = await import('@e2b/desktop');
        return Sandbox.connect(id, opts);
      }
      const { Sandbox } = await sdk();
      return Sandbox.connect(id, opts);
    },
    async info(id, options) {
      const { Sandbox } = await sdk();
      // Older SDKs have no control-plane lookup; report "cannot say" rather
      // than connect(), which would resume (and bill) a paused sandbox.
      if (typeof Sandbox.getInfo !== 'function') return undefined;
      return Sandbox.getInfo(id, options);
    },
    async list(options) {
      const { Sandbox } = await sdk();
      if (typeof Sandbox.list !== 'function') return [];
      const { metadata, ...opts } = options;
      // Both the paginator (current SDK) and the flat-array (older) shapes:
      // reaping is best-effort infrastructure and must not depend on which.
      const paginator = Sandbox.list({ ...opts, query: { metadata, state: ['running', 'paused'] } });
      if (Array.isArray(paginator)) return paginator;
      const items: any[] = [];
      for (let page = 0; page < 50 && paginator?.hasNext; page++) items.push(...await paginator.nextItems(opts));
      return items;
    },
    async kill(id, options) {
      const { Sandbox } = await sdk();
      return Sandbox.kill(id, options);
    },
    async deleteSnapshot(id, options) {
      const { Sandbox } = await sdk();
      return Sandbox.deleteSnapshot(id, options);
    },
    async listSnapshots(options) {
      const { Sandbox } = await sdk();
      const paginator = Sandbox.listSnapshots({ ...options, limit: 100 });
      const items: Array<{ snapshotId: string; names?: string[] }> = [];
      for (let page = 0; page < 50 && paginator?.hasNext; page++) items.push(...await paginator.nextItems(options));
      return items;
    },
    async events(options) {
      const since = options.since;
      const start = options.offset ?? 0;
      const end = start + LIFECYCLE_PAGES_PER_READ * 100;
      const result: unknown[] = [];
      // Cursor overlap and periodic full reconciliation are owned by the lifecycle
      // service. Keep the whole boundary page for equal timestamps/late arrivals.
      for (let offset = start; offset < end; offset += 100) {
        const query = new URLSearchParams({ limit: '100', offset: String(offset), orderAsc: 'false' });
        query.append('types', 'sandbox.lifecycle.paused');
        query.append('types', 'sandbox.lifecycle.killed');
        const response = await fetch(`https://api.e2b.app/events/sandboxes?${query}`, {
          headers: options.apiKey ? { 'X-API-Key': options.apiKey } : {},
          signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok) throw new Error(`E2B lifecycle events failed (${response.status})`);
        const body: any = await response.json();
        const page = Array.isArray(body) ? body : Array.isArray(body?.events) ? body.events : [];
        result.push(...page);
        if (page.length < 100 || (since !== undefined && page.some((event: any) =>
          Number.isFinite(Date.parse(event.timestamp)) && Date.parse(event.timestamp) <= since))) return { events: result };
      }
      // Newest first: events arriving meanwhile only shift older ones to higher
      // offsets, so resuming here may re-read (deduplicated), never skip.
      return { events: result, resumeAt: end };
    },
  };
}


function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Sandboxes whose SDK transfer session this process saw drop; see E2BWorld.transfer. */
const droppedTransferSessions = new Set<string>();
const SIGNED_FILE_URL_SECONDS = 15 * 60;
const DIRECT_TRANSFER_TIMEOUT_MS = 15 * 60_000;

/** The first `maxBytes` of a download, cancelling the rest instead of draining it. */
async function readPrefix(stream: ReadableStream<Uint8Array>, maxBytes: number, abort: AbortController): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let length = 0, finished = false;
  try {
    while (length < maxBytes) {
      const { done, value } = await reader.read();
      if (done) { finished = true; break; }
      const chunk = Buffer.from(value.buffer, value.byteOffset, Math.min(value.byteLength, maxBytes - length));
      chunks.push(chunk);
      length += chunk.length;
    }
  } finally {
    if (!finished) {
      await reader.cancel().catch(() => undefined);
      abort.abort();
    }
  }
  return Buffer.concat(chunks, length);
}

/** A transport failure's message chain, which (unlike the request) names no URL. */
function describeTransport(error: unknown): string {
  const parts: string[] = [];
  for (let current = error, depth = 0; current && depth < 4; current = (current as { cause?: unknown }).cause, depth++)
    parts.push(current instanceof Error ? current.message : String(current));
  return parts.join(' → ');
}

function toBytes(value: Uint8Array | ArrayBuffer): Uint8Array {
  return value instanceof Uint8Array ? value : new Uint8Array(value);
}

function sdkText(value: unknown, decoder: TextDecoder): string {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return decoder.decode(value, { stream: true });
  if (value && typeof value === 'object' && 'data' in value) return sdkText((value as { data: unknown }).data, decoder);
  return String(value ?? '');
}

function envPositiveInt(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function e2bNetwork(spec: WorldSpec): Pick<Parameters<E2BFactory['create']>[0], 'allowInternetAccess' | 'network'> {
  if (spec.network?.unrestricted) return { allowInternetAccess: true };
  const allowOut = [...new Set(['github.com', 'api.github.com', 'ssh.github.com', 'registry.npmjs.org',
    'cdn.playwright.dev', 'playwright.download.prss.microsoft.com',
    'storage.googleapis.com', 'chrome-for-testing-public.storage.googleapis.com',
    'googlechromelabs.github.io', 'edgedl.me.gvt1.com', 'redirector.gvt1.com',
    'deb.debian.org', 'security.debian.org', 'archive.ubuntu.com', 'security.ubuntu.com', 'dl.google.com',
    'api.anthropic.com', 'claude.ai', 'api.openai.com', 'chatgpt.com', 'auth.openai.com',
    // PyPI: tavya installs Freehand there, as the other harnesses from npm (freehand-install.ts).
    'pypi.org', 'files.pythonhosted.org',
    ...publicGatewayDomains(),
    ...(spec.network?.allowDomains ?? []), ...(spec.network?.allowCidrs ?? [])])];
  // E2B requires the explicit all-traffic CIDR deny sentinel when an allowlist
  // is supplied; without it the control plane rejects sandbox creation. The SDK
  // exports this value as ALL_TRAFFIC (`0.0.0.0/0`). Explicit allowOut entries
  // take precedence over the catch-all deny.
  return { network: { allowOut, denyOut: ['0.0.0.0/0'], allowPublicTraffic: false } };
}

function publicGatewayDomains(): string[] {
  try {
    const value = process.env.KARMAX_REMOTE_GATEWAY_URL ?? process.env.KARMAX_PUBLIC_URL;
    return value ? [new URL(value).hostname] : [];
  }
  catch { return []; }
}

/** E2B refusing a new sandbox for want of room: the account's concurrent
 * sandboxes are all in use (429, the SDK's RateLimitError) or E2B has none to
 * place just now (503, ServiceBusyError). The task then waits for a machine,
 * or Any tries the next provider, as for any full one. */
export function e2bFull(error: unknown): ProviderCapacityFull | undefined {
  const name = (error as { name?: string } | undefined)?.name;
  const status = (error as { status?: number } | undefined)?.status;
  const message = error instanceof Error ? error.message : String(error);
  if (name !== 'RateLimitError' && name !== 'ServiceBusyError' && status !== 429 && status !== 503
    && !/rate limit exceeded|concurrent sandbox/i.test(message)) return undefined;
  return new ProviderCapacityFull(`E2B has no room for another sandbox just now: ${message}`, { cause: error });
}

