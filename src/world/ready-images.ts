import path from 'node:path';
import type { Store } from '../store/db.js';
import type { ProjectEnvironmentSpec, Repository } from '../domain/types.js';
import { isAnyProvider, machineShape, describeMachine, type MachineShape } from '../domain/computer.js';
import { computerLimits, diskHolding, providerDefaults, readyImageFit, type ComputerLimits } from '../domain/computer-limits.js';
import { MANAGED_COMPUTE, anyLimits } from './connections.js';
import {
  READY_IMAGE_ACTIVE_MS, READY_IMAGE_BUILD_LIMIT_MS, READY_IMAGE_BUILD_STALE_MS, READY_IMAGE_HISTORY, READY_IMAGE_MAX_AGE_MS,
  buildOfBuilder, builderTaskId, dependencyHashCommand, describeAge, imageInputsDigest, materialDataChange, readyImageBuildOf,
  readyImageName, shapeMismatch, type ReadyImageRepo, type ReadyImageResource,
} from '../domain/ready-image.js';
import {
  clearReadyImageDue, deletedReadyImage, failReadyImage, finishReadyImage, getReadyImage, heartbeatReadyImage, listReadyImages,
  markReadyImageDue, newestReadyImage, pruneReadyImages, readyImagePlan, readyImagePlans, readyImagesIn, recordReadyImagePlan,
  startReadyImage, type ReadyImage, type ReadyImageDb, type ReadyImageDetail, type ReadyImagePlan,
} from '../store/ready-images.js';
import { ProjectEnvironment } from '../store/project-environment.js';
import { featureEnabled } from '../platform/early-access.js';
import { fillAutoSize } from './auto-size.js';
import { setupDataNeed } from './data-disk.js';
import { selectProjectEnvironment } from './project-runtime.js';
import { setupCommands } from './environment-build.js';
import { serviceHomeLabel } from './services.js';
import { sameRepository } from './repository-identity.js';
import { hostedCloneCredential, isHostedRepository } from './hosted-git.js';
import type { WorldRegistry } from './registry.js';
import { worldLocationPath, worldRepos, type World, type WorldHandle, type WorldSpec } from './types.js';
import { selectWorkdir } from './workdir.js';

/**
 * Ready images (wiki features/ready-images): a snapshot of a set-up computer
 * per project and provider. World setup (`createWorld`) asks `choose` for one
 * and, when it may use it, starts the world from it and fetches only what
 * changed; it tells `used` what it found, and `recordPlan` what its world
 * looked like. The lifecycle sweep calls `housekeep`, which builds what is due
 * (one build at a time per project and provider), gives up lost builds and
 * deletes snapshots nothing uses. Never in the way of a task: whatever goes
 * wrong, world setup makes the world as it always did, and says why.
 */
export const READY_IMAGES_FLAG = 'ready-images';

export interface ReadyImageChoice {
  /** The image to start from; absent when the task starts as it always did. */
  image?: ReadyImage;
  /** Why not, for `world.ready-image`. */
  reason?: string;
}

/** What `choose` is told about the world being made. */
export interface ReadyImageRequest {
  projectId: string;
  organizationId: string;
  provider: string;
  /** The machine this task's world is made as (its Auto size, its disk raised for the data). */
  shape: MachineShape;
  flavor?: string;
  /** The project's environment as this world runs it. */
  environment?: ProjectEnvironmentSpec;
  /** What the world will look like (its repositories, in order). */
  plan: ReadyImagePlan;
  fork?: boolean;
}

export interface ReadyImagesDeps {
  store: Store;
  worlds: WorldRegistry;
  /** The project's data, restored into an image (resources.ts materializeImage). */
  resources?: { materializeImage(projectId: string, world: World, options?: { signal?: AbortSignal }): Promise<Record<string, ReadyImageResource>> };
  /** Short-lived read credentials for cloning the plan's repositories, as world setup gets them. */
  cloneCredentials?: (projectId: string, sources: string[]) => Promise<WorldSpec['gitCredentials']>;
  /** What Auto may give a computer on `kind` (an account's limits; the largest of all for "Any"). */
  limits?: (organizationId: string, kind: string) => Promise<ComputerLimits | undefined>;
  now?: () => number;
  /** This deployment's label: image names carry it, so cleanup never touches another's. */
  home?: string;
  /** Builds at once across the installation. */
  concurrency?: number;
  log?: (line: string) => void;
}

export class ReadyImages {
  private running = new Map<string, Promise<void>>();
  private aborts = new Map<string, AbortController>();
  private orphansCheckedAt = 0;
  private home: string;
  constructor(private deps: ReadyImagesDeps) { this.home = deps.home ?? serviceHomeLabel(); }

  private now(): number { return this.deps.now?.() ?? Date.now(); }
  private get db(): ReadyImageDb { return this.deps.store.db as unknown as ReadyImageDb; }

  /** Whether `provider` can keep images (it can snapshot a running world). */
  supports(provider: string): boolean {
    try { return typeof this.deps.worlds.get(provider).captureImage === 'function'; } catch { return false; }
  }

  /** Images are on for the organization (Early access) and kept on its own account: never on managed compute, whose operator would pay. */
  async enabled(organizationId: string, provider: string): Promise<boolean> {
    if (!this.supports(provider)) return false;
    if (!(await featureEnabled(this.deps.store, organizationId, READY_IMAGES_FLAG))) return false;
    return Boolean((await this.deps.store.getWorldProviderConnection(organizationId, provider).catch(() => undefined))?.enabled);
  }

  /** The image a new world may start from, or why it starts as it always did. Undefined when images are off for it. */
  async choose(request: ReadyImageRequest): Promise<ReadyImageChoice | undefined> {
    if (!(await this.enabled(request.organizationId, request.provider))) return undefined;
    if (request.fork) return { reason: 'a fork starts from its source task\'s files' };
    if (request.flavor === 'desktop') return { reason: 'this task\'s computer has a desktop; ready images are headless' };
    const image = await newestReadyImage(this.db, request.projectId, request.provider);
    if (!image?.ref) {
      const building = (await listReadyImages(this.db, request.projectId, request.provider)).some((build) => build.state === 'building');
      return { reason: building ? 'the project\'s first ready image is being built' : 'the project has no ready image yet' };
    }
    if (image.inputs !== imageInputsDigest(request.environment)) {
      await this.due(request.projectId, request.provider, 'the project\'s environment changed');
      return { reason: 'the project\'s environment (setup or install commands) changed since its ready image was built' };
    }
    if (!samePlan(image.detail, request.plan)) {
      await this.due(request.projectId, request.provider, 'the project\'s repositories changed');
      return { reason: 'the project\'s repositories changed since its ready image was built' };
    }
    // Exactly its size, or (Agent37) any machine with at least its disk: the provider's rule.
    const mismatch = shapeMismatch(image.shape, request.shape, request.provider);
    if (mismatch) {
      // A task sized as Auto sizes the project now, and the image does not fit
      // that size: the next image is built at it.
      const wanted = await this.desiredShape(request.projectId, request.provider).catch(() => undefined);
      if (wanted && !shapeMismatch(wanted, request.shape, request.provider) && shapeMismatch(image.shape, wanted, request.provider))
        await this.due(request.projectId, request.provider, `this project's computers are now ${describeMachine(wanted)}`);
      return { reason: mismatch };
    }
    return { image };
  }

  /** What a world of the project looks like, for the next build (a task's own branches and forks are not a project's). */
  async recordPlan(row: { projectId: string; organizationId: string; provider: string; plan: ReadyImagePlan }): Promise<void> {
    if (!(await this.enabled(row.organizationId, row.provider))) return;
    await recordReadyImagePlan(this.db, { ...row, now: this.now() });
  }

  /**
   * A world made from `image`: whose install commands its image ran on the
   * same dependency files (the agent is told it need not run them), how many
   * commits each checkout fetched, and, when a checkout's dependencies moved on
   * the image's own base branch, a new image is due.
   */
  async used(world: World, image: ReadyImage): Promise<{ handle: WorldHandle; event: Record<string, unknown> }> {
    const installed: string[] = [];
    const dependencies: Record<string, 'same' | 'changed'> = {};
    const fetchedCommits: Record<string, number> = {};
    for (const repo of worldRepos(world.handle)) {
      const was = image.detail.repos.find((candidate) => candidate.name === repo.name);
      if (repo.fetchedCommits !== undefined) fetchedCommits[repo.name] = repo.fetchedCommits;
      if (!was) continue;
      const hashed = await world.exec('bash', ['-c', dependencyHashCommand(repo.root, repo.baseSha ?? 'HEAD')], { cwd: repo.root, timeoutMs: 60_000 })
        .catch(() => undefined);
      const hash = hashed?.code === 0 ? hashed.stdout.trim() : undefined;
      const same = Boolean(hash) && hash === was.dependencies;
      dependencies[repo.name] = same ? 'same' : 'changed';
      if (same && was.installed) installed.push(repo.name);
      if (!same && hash && repo.base === was.base)
        await this.due(image.projectId, image.provider, `dependencies changed on ${was.base} in ${repo.name}`);
    }
    // A VM made from an image built before tavya's machine provisioning changed ran it again.
    if (world.handle.meta?.reprovisioned) await this.due(image.projectId, image.provider, 'tavya\'s machine provisioning changed');
    world.handle.meta = { ...world.handle.meta, readyImage: { id: image.id, generation: world.handle.generation ?? 1,
      builtAt: image.readyAt ?? image.createdAt, installed } };
    return { handle: world.handle, event: { used: true, imageId: image.id, provider: image.provider,
      ageMs: Math.max(0, this.now() - (image.readyAt ?? image.createdAt)), fetchedCommits, dependencies,
      data: Object.keys(image.detail.resources).length } };
  }

  /**
   * Before the project's data is restored on top of an image: a copy it holds
   * of a resource no longer attached, or now restored elsewhere, is removed,
   * so the world has no data a fresh one would lack.
   */
  async tidy(world: World, image: ReadyImage): Promise<void> {
    const attached = new Map((await this.deps.store.listResourceAttachments(image.projectId)).map((attachment) => [attachment.id, attachment]));
    const stale = Object.entries(image.detail.resources).filter(([id, held]) => {
      const attachment = attached.get(id);
      return !attachment || attachment.target.kind !== 'path' || !samePlace(world.handle, attachment.target, held.target);
    }).map(([, held]) => path.posix.join(world.handle.root, held.target));
    if (!stale.length) return;
    const removed = await world.exec('bash', ['-c', 'for p in "$@"; do chmod -R u+w -- "$p" 2>/dev/null; rm -rf -- "$p" || exit 1; done', 'tidy', ...stale],
      { cwd: world.handle.root, timeoutMs: 10 * 60_000 });
    if (removed.code !== 0) throw new Error(`could not remove data the ready image holds and the project no longer has: ${removed.stderr.slice(-300)}`);
  }

  /** World setup could not use `image` (it failed on top of it): a new one is due, and a vanished snapshot is forgotten. */
  async failed(image: ReadyImage, error: unknown): Promise<string> {
    const message = error instanceof Error ? error.message : String(error);
    // E2B: "404 … not found"; Agent37: `Unknown template "…"` (or revision).
    if (/not.?found|does not exist|404|unknown (template|revision)/i.test(message) && /template|snapshot|sandbox/i.test(message))
      await deletedReadyImage(this.db, image.id, this.now());
    await this.due(image.projectId, image.provider, 'a task could not start from the ready image');
    return `the world could not be made from the ready image (${message.slice(0, 300)}); made afresh`;
  }

  /** A build at the next sweep. */
  async due(projectId: string, provider: string, reason: string): Promise<void> {
    await markReadyImageDue(this.db, projectId, provider, reason, this.now()).catch(() => undefined);
  }

  /** Rebuild (Project Settings → Environment): due now on every provider the project's tasks used. */
  async requestRebuild(projectId: string, provider?: string): Promise<string[]> {
    const plans = (await readyImagePlans(this.db)).filter((plan) => plan.projectId === projectId && (!provider || plan.provider === provider));
    const asked: string[] = [];
    for (const plan of plans) {
      if (!(await this.enabled(plan.organizationId, plan.provider))) continue;
      await clearReadyImageDue(this.db, projectId, plan.provider);
      await markReadyImageDue(this.db, projectId, plan.provider, 'rebuild requested', this.now());
      asked.push(plan.provider);
    }
    return asked;
  }

  /** A builder machine the orphan reaper must spare: its build is still running. */
  async protects(taskId: string): Promise<boolean> {
    const id = buildOfBuilder(taskId);
    if (!id) return false;
    return (await getReadyImage(this.db, id))?.state === 'building';
  }

  /** What Project Settings → Environment shows: per provider the project's tasks used, its image and build. */
  async status(projectId: string): Promise<ReadyImageStatus[]> {
    const plans = (await readyImagePlans(this.db)).filter((plan) => plan.projectId === projectId);
    const out: ReadyImageStatus[] = [];
    for (const plan of plans) {
      if (!this.supports(plan.provider)) continue;
      const builds = await listReadyImages(this.db, projectId, plan.provider);
      const ready = builds.find((build) => build.state === 'ready');
      const building = builds.find((build) => build.state === 'building');
      const last = builds.find((build) => build.state === 'failed' || build.state === 'ready');
      out.push({ provider: plan.provider, fit: readyImageFit(plan.provider), enabled: await this.enabled(plan.organizationId, plan.provider),
        ...(ready ? { ready: summary(ready) } : {}), ...(building ? { building: summary(building) } : {}),
        ...(last?.state === 'failed' ? { lastFailure: summary(last) } : {}),
        ...(plan.dueReason ? { due: plan.dueReason } : {}) });
    }
    return out;
  }

  /** The machine Auto would give the project's next task on `provider`, its disk raised for the project's data. */
  async desiredShape(projectId: string, provider: string): Promise<MachineShape> {
    const project = await this.deps.store.getProject(projectId);
    if (!project) throw new Error('project not found');
    const config = await this.deps.store.effectiveProjectConfig(project);
    const asked = isAnyProvider(config.worldProvider) ? config.worldProvider! : provider;
    const organizationId = project.organizationId ?? 'org_personal';
    const filled = await fillAutoSize(this.deps.store, { project, taskId: '', config: { ...config, worldProvider: provider },
      ...(this.deps.limits ? { limits: () => this.deps.limits!(organizationId, asked) } : {}) });
    const need = await setupDataNeed(this.deps.store, projectId);
    const shape = machineShape(filled.config);
    // An image whose disk is a floor (Agent37) records the disk it was built on, chosen or not.
    const diskGb = diskHolding(provider, shape.diskGb, need?.diskGb)
      ?? (readyImageFit(provider) === 'disk-floor' ? providerDefaults(provider)?.diskGb : undefined);
    return { ...shape, ...(diskGb != null ? { diskGb } : {}) };
  }

  /**
   * The sweep's part (runners.ts): give up lost builds, start the builds that
   * are due (in the background: a build takes minutes), delete images a newer
   * one replaced and, hourly, snapshots this deployment named that nothing
   * records. Each step fails alone.
   */
  async housekeep(): Promise<void> {
    const now = this.now();
    for (const build of await readyImagesIn(this.db, 'building')) {
      const key = runKey(build.projectId, build.provider);
      if (this.running.has(key)) {
        if (now - build.createdAt > READY_IMAGE_BUILD_LIMIT_MS) this.aborts.get(key)?.abort(new Error('the build took too long'));
        continue;
      }
      if (now - build.heartbeatAt > READY_IMAGE_BUILD_STALE_MS || now - build.createdAt > READY_IMAGE_BUILD_LIMIT_MS)
        await failReadyImage(this.db, build.id, 'the build stopped (its process ended)', now);
    }
    for (const plan of await readyImagePlans(this.db)) {
      try {
        if (now - plan.recordedAt > READY_IMAGE_ACTIVE_MS) continue;
        if (!(await this.enabled(plan.organizationId, plan.provider))) continue;
        await this.retire(plan.projectId, plan.provider, now);
        const reason = await this.dueReason(plan, now);
        if (!reason || this.running.size >= (this.deps.concurrency ?? 2)) continue;
        this.start(plan.projectId, plan.provider, reason);
      } catch (error) {
        this.deps.log?.(`ready image ${plan.projectId}/${plan.provider}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (now - this.orphansCheckedAt > 60 * 60_000) {
      this.orphansCheckedAt = now;
      await this.reapSnapshots().catch((error) => this.deps.log?.(`ready image snapshots: ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  /** Builds this process runs, to wait for (tests, shutdown). */
  async settled(): Promise<void> { await Promise.allSettled(this.running.values()); }

  async stop(): Promise<void> {
    for (const abort of this.aborts.values()) abort.abort(new Error('the server is stopping'));
    await this.settled();
  }

  private async dueReason(plan: Awaited<ReturnType<typeof readyImagePlans>>[number], now: number): Promise<string | undefined> {
    const builds = await listReadyImages(this.db, plan.projectId, plan.provider);
    if (builds.some((build) => build.state === 'building')) return undefined;
    // After a failure, an hour's rest unless a person asked.
    const failure = builds.find((build) => build.state === 'failed');
    const ready = builds.find((build) => build.state === 'ready');
    const resting = failure && (!ready || failure.createdAt > (ready.readyAt ?? 0)) && now - (failure.endedAt ?? failure.createdAt) < 60 * 60_000;
    if (plan.dueReason) return resting && plan.dueReason !== 'rebuild requested' ? undefined : plan.dueReason;
    if (resting) return undefined;
    if (!ready) return 'first image';
    if (now - (ready.readyAt ?? ready.createdAt) > READY_IMAGE_MAX_AGE_MS) return 'nightly';
    const project = await this.deps.store.getProject(plan.projectId);
    if (!project) return undefined;
    const spec = await new ProjectEnvironment(this.deps.store).spec(plan.projectId);
    if (ready.inputs !== imageInputsDigest(spec)) return 'the project\'s environment changed';
    if (!samePlan(ready.detail, plan.plan)) return 'the project\'s repositories changed';
    const current = [];
    for (const attachment of await this.deps.store.listResourceAttachments(plan.projectId)) {
      if (!attachment.currentRevisionId) continue;
      const held = ready.detail.resources[attachment.id];
      const revision = held?.revisionId === attachment.currentRevisionId ? undefined
        : await this.deps.store.getResourceRevision(attachment.currentRevisionId);
      current.push({ attachmentId: attachment.id, revisionId: attachment.currentRevisionId, target: held?.target,
        bytes: revision ? Math.max(0, Number(revision.bytes) || 0) : 0 });
    }
    return materialDataChange(ready.detail.resources, current.filter((entry) => ready.detail.resources[entry.attachmentId]));
  }

  private start(projectId: string, provider: string, reason: string): void {
    if (this.running.has(runKey(projectId, provider))) return;
    const abort = new AbortController();
    const run = this.build(projectId, provider, reason, abort.signal).then(() => undefined, (error) => {
      this.deps.log?.(`ready image ${projectId}/${provider}: ${error instanceof Error ? error.message : String(error)}`);
    });
    const key = runKey(projectId, provider);
    this.running.set(key, run);
    this.aborts.set(key, abort);
    void run.finally(() => { this.running.delete(key); this.aborts.delete(key); });
  }

  /**
   * Build the project's image on `provider`: a world made as a task's would be
   * (its repositories at the plan's paths and base branches, at the size Auto
   * gives the project's next task, from its environment build if there is one),
   * then setup if not built, the install commands in each checkout, the
   * project's data, and a snapshot of it all. The previous image is deleted
   * later by the sweep (retire), once tasks have stopped choosing it.
   */
  async build(projectId: string, provider: string, reason: string, signal?: AbortSignal): Promise<ReadyImage | undefined> {
    const store = this.deps.store;
    const project = await store.getProject(projectId);
    const plan = await readyImagePlan(this.db, projectId, provider);
    if (!project || !plan) return undefined;
    const organizationId = project.organizationId ?? 'org_personal';
    const providerImpl = this.deps.worlds.get(provider);
    if (!providerImpl.captureImage) throw new Error(`${provider} cannot keep ready images`);
    const spec = await new ProjectEnvironment(store).spec(projectId);
    const shape = await this.desiredShape(projectId, provider);
    const started = await startReadyImage(this.db, { projectId, organizationId, provider, reason, shape, inputs: imageInputsDigest(spec), now: this.now() });
    if (!started) return undefined;
    await clearReadyImageDue(this.db, projectId, provider);
    const timings: Record<string, number> = {};
    const timed = async <T>(phase: string, work: () => Promise<T>): Promise<T> => {
      const began = performance.now();
      try { return await work(); } finally { timings[phase] = Math.round((performance.now() - began) / 100) / 10; }
    };
    const beat = setInterval(() => { void heartbeatReadyImage(this.db, started.id, undefined, this.now()).catch(() => undefined); }, 30_000);
    beat.unref();
    let world: World | undefined;
    let ref: string | undefined;
    try {
      const config = await store.effectiveProjectConfig(project);
      const selection = await selectProjectEnvironment(store, projectId, provider, { ...config.environment, flavor: 'headless' }, undefined, { ...config.resources, ...shape });
      const sources = plan.plan.sources;
      const gitCredentials = sources.length ? await this.deps.cloneCredentials?.(projectId, sources) : undefined;
      const worldSpec: WorldSpec = {
        taskId: builderTaskId(started.id), organizationId, generation: 1, signal,
        base: plan.plan.bases[sources[0] ?? ''] ?? 'main', repos: sources, scratch: !sources.length,
        repositoryBranches: Object.fromEntries(sources.map((source) => [source, { base: plan.plan.bases[source] ?? 'main' }])),
        ...(plan.plan.nested ? { layout: 'nested' as const } : {}),
        ...(gitCredentials ? { gitCredentials } : {}),
        // The project's network policy, as its tasks get it (createWorld): the default allowlist lacks what installs reach.
        network: config.network, environment: selection.environment, resources: shape,
      };
      world = await timed('create', () => this.deps.worlds.create(provider, worldSpec));
      // Its working folder as a task world's (createWorld): resource paths resolve against it.
      selectWorkdir(world.handle, plan.plan.wiki);
      await heartbeatReadyImage(this.db, started.id, { builderId: world.handle.id }, this.now());
      const run = async (command: string, cwd: string) => {
        signal?.throwIfAborted();
        const result = await world!.exec('bash', ['-lc', command], { cwd, timeoutMs: 30 * 60_000 });
        return result;
      };
      if (spec && !selection.built) await timed('setup', async () => {
        for (const command of setupCommands(spec)) {
          const result = await run(command, world!.handle.root);
          if (result.code !== 0) throw new Error(`setup "${command}" failed: ${(result.stderr || result.stdout).slice(-500)}`);
        }
      });
      const repos = worldRepos(world.handle);
      const installed = new Set<string>();
      const warnings: string[] = [];
      await timed('install', async () => {
        for (const [name, commands] of Object.entries(spec?.install ?? {})) {
          const repo = repos.find((candidate) => candidate.name === name);
          if (!repo || !commands.length) continue;
          const result = await run(commands.join(' && '), repo.root);
          if (result.code === 0) installed.add(name);
          else warnings.push(`install in ${name} failed: ${(result.stderr || result.stdout).slice(-3000)}`);
        }
      });
      const resources = this.deps.resources ? await timed('data', () => this.deps.resources!.materializeImage(projectId, world!, { signal })) : {};
      const imageRepos: ReadyImageRepo[] = [];
      for (const repo of repos) {
        const hashed = await world.exec('bash', ['-c', dependencyHashCommand(repo.root, 'HEAD')], { cwd: repo.root, timeoutMs: 60_000 });
        if (hashed.code !== 0) throw new Error(`could not hash ${repo.name}'s dependency files: ${hashed.stderr.slice(-300)}`);
        imageRepos.push({ name: repo.name, source: repo.repo ?? '', root: repo.root, base: repo.base ?? plan.plan.bases[repo.repo ?? ''] ?? '',
          sha: repo.baseSha ?? '', dependencies: hashed.stdout.trim(), installed: installed.has(repo.name) });
      }
      // What a task world must not inherit: the builder's branch and identity, its jobs and agent files.
      const cleanup = [
        ...repos.map((repo) => `git -C ${quote(repo.root)} checkout -q --detach && git -C ${quote(repo.root)} branch -D ${quote(repo.branch)} -q`
          + ` ; git -C ${quote(repo.root)} config --unset user.name ; git -C ${quote(repo.root)} config --unset user.email ; true`),
        `rm -rf ${quote(path.posix.join(world.handle.root, '.karmax-injection'))}/{jobs,agent,ballast} ${quote(path.posix.join(world.handle.root, '.karmax-injection'))}/restore-* ~/.ssh/karmax-auth* 2>/dev/null; true`,
      ].join('\n');
      await world.exec('bash', ['-c', cleanup], { cwd: world.handle.root, timeoutMs: 120_000 });
      const measured = await world.exec('bash', ['-c', 'du -sxb "$1" 2>/dev/null | cut -f1', 'du', world.handle.root], { cwd: world.handle.root, timeoutMs: 300_000 })
        .catch(() => undefined);
      const bytes = Number(measured?.stdout.trim()) || undefined;
      signal?.throwIfAborted();
      const captured = await timed('capture', () => providerImpl.captureImage!(world!, readyImageName(this.home, started.id)));
      ref = captured.ref;
      const detail: ReadyImageDetail = { repos: imageRepos, resources, root: world.handle.root, timings,
        ...(bytes ? { bytes } : {}), builderId: world.handle.id, sources: plan.plan.sources, nested: Boolean(plan.plan.nested),
        ...(warnings.length ? { warnings } : {}) };
      if (!(await finishReadyImage(this.db, started.id, ref, detail, this.now()))) {
        await providerImpl.deleteImage?.(ref, organizationId).catch(() => undefined);
        return undefined;
      }
      this.deps.log?.(`ready image ${projectId}/${provider} ${started.id} ready (${reason}) in ${Object.values(timings).reduce((a, b) => a + b, 0).toFixed(0)} s`);
      return await getReadyImage(this.db, started.id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await failReadyImage(this.db, started.id, message, this.now());
      if (ref) await providerImpl.deleteImage?.(ref, organizationId).catch(() => undefined);
      throw error;
    } finally {
      clearInterval(beat);
      await world?.destroy().catch(() => undefined);
      await pruneReadyImages(this.db, projectId, provider, READY_IMAGE_HISTORY).catch(() => undefined);
    }
  }

  /** Delete the images a newer one replaced, ten minutes after it was ready: a task may have chosen one just before. */
  private async retire(projectId: string, provider: string, now: number): Promise<void> {
    const ready = (await listReadyImages(this.db, projectId, provider)).filter((build) => build.state === 'ready');
    const newest = ready.reduce<ReadyImage | undefined>((best, build) => !best || (build.readyAt ?? 0) > (best.readyAt ?? 0) ? build : best, undefined);
    if (!newest || now - (newest.readyAt ?? 0) < 10 * 60_000) return;
    const providerImpl = this.deps.worlds.get(provider);
    for (const old of ready) {
      if (old.id === newest.id) continue;
      if (old.ref) await providerImpl.deleteImage?.(old.ref, old.organizationId);
      await deletedReadyImage(this.db, old.id, now);
    }
  }

  /** Snapshots this deployment named whose build no record keeps (a project deleted, a capture whose record failed). */
  private async reapSnapshots(): Promise<void> {
    const prefix = readyImageName(this.home, '');
    const organizations = await this.deps.store.listOrganizations();
    for (const provider of new Set((await readyImagePlans(this.db)).map((plan) => plan.provider).concat(['e2b']))) {
      if (!this.supports(provider)) continue;
      const providerImpl = this.deps.worlds.get(provider);
      const seen = new Set<string>();
      for (const organization of organizations) {
        if (!(await this.deps.store.getWorldProviderConnection(organization.id, provider).catch(() => undefined))?.enabled) continue;
        for (const snapshot of await providerImpl.listImages?.(prefix, organization.id) ?? []) {
          if (seen.has(snapshot.ref)) continue;
          seen.add(snapshot.ref);
          // Names drop the id's underscore: rimg_<hex> is named …-rimg<hex>.
          const id = readyImageBuildOf(snapshot.name, this.home);
          const build = id ? await getReadyImage(this.db, id.replace(/^rimg/, 'rimg_')) : undefined;
          if (build && (build.state === 'building' || build.state === 'ready')) continue;
          await providerImpl.deleteImage?.(snapshot.ref, organization.id).catch(() => undefined);
          this.deps.log?.(`ready image snapshot ${snapshot.name} deleted: no record keeps it`);
        }
      }
    }
  }
}

export interface ReadyImageSummary {
  id: string; state: string; reason?: string; error?: string; shape: MachineShape; createdAt: number; readyAt?: number;
  ageMs?: number; bytes?: number; seconds?: number; repos?: number; data?: number;
}
export interface ReadyImageStatus {
  provider: string;
  /** Which machines its image can start: exactly its size, or any with at least its disk (computer-limits.ts readyImageFit). */
  fit: import('../domain/computer-limits.js').ReadyImageFit;
  /** Early access is on for the organization and it has its own account for the provider. */
  enabled: boolean;
  ready?: ReadyImageSummary;
  building?: ReadyImageSummary;
  lastFailure?: ReadyImageSummary;
  due?: string;
}

function summary(build: ReadyImage): ReadyImageSummary {
  const seconds = Object.values(build.detail.timings ?? {}).reduce((sum, value) => sum + value, 0);
  return { id: build.id, state: build.state, ...(build.reason ? { reason: build.reason } : {}), ...(build.error ? { error: build.error } : {}),
    shape: build.shape, createdAt: build.createdAt, ...(build.readyAt ? { readyAt: build.readyAt, ageMs: Date.now() - build.readyAt } : {}),
    ...(build.detail.bytes ? { bytes: build.detail.bytes } : {}), ...(seconds ? { seconds: Math.round(seconds) } : {}),
    repos: build.detail.repos.length, data: Object.keys(build.detail.resources).length };
}

/** Whether a world of `plan` has the image's checkouts at the same paths: the same sources, in order, and layout. */
function samePlan(detail: ReadyImageDetail, plan: ReadyImagePlan): boolean {
  const sources = detail.sources ?? detail.repos.map((repo) => repo.source);
  return sources.length === plan.sources.length && sources.every((source, index) => source === plan.sources[index])
    && Boolean(detail.nested) === Boolean(plan.nested);
}

/** Read credentials for cloning `sources` into a builder, as world setup mints them (createWorld). */
export function readyImageCloneCredentials(deps: { store: Store; githubApp?: { repositoryCloneToken(repository: Repository): Promise<string> } }) {
  return async (projectId: string, sources: string[]): Promise<WorldSpec['gitCredentials']> => {
    const linked = (await deps.store.listProjectRepositories(projectId)).map((entry) => entry.repository);
    const wiki = (await deps.store.projectWiki(projectId))?.repository;
    const catalog = [...linked, ...(wiki ? [wiki] : [])];
    const httpsTokens: Record<string, string> = {};
    let hostedGitBase: string | undefined;
    for (const source of sources) {
      const repository = catalog.find((candidate) => sameRepository(candidate.sshUrl, source));
      if (!repository) continue;
      if (isHostedRepository(repository)) {
        const clone = await hostedCloneCredential(repository);
        httpsTokens[source] = clone.token;
        hostedGitBase = clone.base;
      } else if (deps.githubApp) httpsTokens[source] = await deps.githubApp.repositoryCloneToken(repository);
    }
    return Object.keys(httpsTokens).length ? { httpsTokens, ...(hostedGitBase ? { hostedGitBase } : {}) } : undefined;
  };
}

/** The event world setup records: `world.ready-image`. */
export function readyImageNotUsed(reason: string): Record<string, unknown> { return { used: false, reason }; }

export { describeAge };
function samePlace(handle: WorldHandle, location: import('../domain/types.js').WorldLocation, target: string): boolean {
  try { return worldLocationPath(handle, location) === target; } catch { return false; }
}
const runKey = (projectId: string, provider: string) => `${projectId}:${provider}`;
function quote(value: string): string { return `'${value.replace(/'/g, `'\\''`)}'`; }

/** The service as a process builds it (main.ts, the activity worker): limits as world setup reads them (autoSizeLimits in core.ts). */
export function readyImagesFor(deps: { store: Store; worlds: WorldRegistry; resources?: ReadyImagesDeps['resources'];
  githubApp?: { repositoryCloneToken(repository: Repository): Promise<string> };
  providerConnections?: { list?(organizationId: string): Promise<Array<{ enabled: boolean; credentialConfigured: boolean;
    limits: ComputerLimits & { source?: import('../domain/computer-limits.js').EffectiveComputerLimits['source'] } }>> };
  log?: (line: string) => void }): ReadyImages {
  return new ReadyImages({ store: deps.store, worlds: deps.worlds, resources: deps.resources, log: deps.log,
    cloneCredentials: readyImageCloneCredentials({ store: deps.store, githubApp: deps.githubApp }),
    limits: async (organizationId, kind) => {
      if (isAnyProvider(kind)) {
        const list = deps.providerConnections?.list;
        return list ? anyLimits((await list(organizationId)).filter((view) => view.enabled && view.credentialConfigured)) : undefined;
      }
      const connection = await deps.store.getWorldProviderConnection(organizationId, kind).catch(() => undefined)
        ?? await deps.store.getWorldProviderConnection(MANAGED_COMPUTE, kind).catch(() => undefined);
      return computerLimits(kind, connection?.measuredLimits, connection?.config.limits);
    } });
}
