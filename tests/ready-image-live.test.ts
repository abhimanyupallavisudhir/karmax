import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { liveEnabled } from './helpers/live-gate.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { Gateway } from '../src/gateway/server.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { Store } from '../src/store/db.js';
import { LocalObjectStore } from '../src/store/objects.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { WorldRegistry } from '../src/world/registry.js';
import { E2BWorldProvider } from '../src/world/e2b.js';
import { Agent37Driver } from '../src/world/agent37.js';
import { VmWorldProvider } from '../src/world/vm/provider.js';
import { readyImageFit } from '../src/domain/computer-limits.js';
import { ObjectSnapshotEngine, ProjectResourceService } from '../src/world/resources.js';
import { makeCoreActivities } from '../src/activities/core.js';
import { ProfileResolver } from '../src/agent/profiles.js';
import { ReadyImages, READY_IMAGES_FLAG } from '../src/world/ready-images.js';
import { setRolloutStage } from '../src/platform/early-access.js';
import { ProjectEnvironment } from '../src/store/project-environment.js';
import { listReadyImages } from '../src/store/ready-images.js';
import { readyImageName } from '../src/domain/ready-image.js';
import { gitOrThrow } from '../src/world/git.js';
import { ensureProjectWikiRepositoryAsync } from '../src/wiki/repository.js';
import { worldLocationPath, type World, type WorldProvider, type WorldSpec } from '../src/world/types.js';

// Ready images against a real provider (wiki features/ready-images): this
// repository and its real install commands, project data restored with real
// restic, the image built and captured as the provider's snapshot (an E2B
// snapshot; an Agent37 template), and a new task's world made from it after its
// base moved on and its data changed — timed against a world made as always,
// with the first full read of the data in each. On Agent37, whose image starts
// any machine with at least its disk, one more world of another size. Spends
// provider credit (several machines for minutes) and deletes every machine and
// snapshot it made.
//
// The repository and the data are served from the machine running the test,
// which the provider's machines must reach: by default this E2B sandbox's own public
// address (https://<port>-$E2B_SANDBOX_ID.e2b.app); with KARMAX_LIVE_PUBLIC_URL, a
// template such as `https://{port}.example.test`; else a Cloudflare quick tunnel
// (`cloudflared` on PATH or at KARMAX_LIVE_CLOUDFLARED: the CI runner).
// The repository is served under a random path for the length of the test.
//
//   KARMAX_RUN_LIVE=1 E2B_API_KEY=… npx vitest run tests/ready-image-live.test.ts
//   KARMAX_RUN_LIVE=1 KARMAX_LIVE_READY_IMAGE_PROVIDER=agent37 AGENT37_API_KEY=… npx vitest run tests/ready-image-live.test.ts
//   KARMAX_LIVE_AGENT37_REGION (default eu)
//   KARMAX_LIVE_READY_IMAGE_DATA_MB (default 2048 on E2B, 8192 on Agent37: a large-data project; 0 for none).
//     The runner holds about twice this on disk (importFiles' scratch copy plus the restic
//     repository it serves), so 8 GB is the most a 29 GB task computer fits.
//   KARMAX_LIVE_READY_IMAGE_INSTALL (default: this project's install commands)
//   KARMAX_LIVE_READY_IMAGE_STARTS (default 3: worlds started each way, for a median)

vi.mock('../src/wiki/project-wiki-remote.js', async (original) => ({
  ...await original<typeof import('../src/wiki/project-wiki-remote.js')>(), projectWikiRemoteReady: async () => true }));

const cloudflared = process.env.KARMAX_LIVE_CLOUDFLARED
  ?? (spawnSync('bash', ['-c', 'command -v cloudflared'], { encoding: 'utf8' }).stdout.trim() || undefined);
const PROVIDER = process.env.KARMAX_LIVE_READY_IMAGE_PROVIDER ?? 'e2b';
const run = liveEnabled() && Boolean(PROVIDER === 'agent37' ? process.env.AGENT37_API_KEY : process.env.E2B_API_KEY)
  && Boolean(process.env.KARMAX_LIVE_PUBLIC_URL || process.env.E2B_SANDBOX_ID || cloudflared);

type ImageProvider = WorldProvider & Required<Pick<WorldProvider, 'captureImage' | 'deleteImage' | 'listImages' | 'listSandboxes'>>;
/** The provider under test, on the account in the environment. */
function liveProvider(): ImageProvider {
  if (PROVIDER === 'agent37') return new VmWorldProvider(new Agent37Driver(), async (organizationId) => ({ organizationId, provider: 'agent37',
    apiKey: process.env.AGENT37_API_KEY!, config: { region: process.env.KARMAX_LIVE_AGENT37_REGION ?? 'eu' } })) as ImageProvider;
  return new E2BWorldProvider() as ImageProvider;
}

/** The URL E2B sandboxes reach this machine's `port` at: the template, this sandbox's own address, or a quick tunnel (the CI runner). */
async function publicUrl(port: number): Promise<string> {
  if (process.env.KARMAX_LIVE_PUBLIC_URL) return process.env.KARMAX_LIVE_PUBLIC_URL.replace('{port}', String(port)).replace(/\/+$/, '');
  if (process.env.E2B_SANDBOX_ID) return `https://${port}-${process.env.E2B_SANDBOX_ID}.e2b.app`;
  const tunnel = spawn(cloudflared!, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  cleanups.push(() => { tunnel.kill(); });
  const url = await new Promise<string>((resolve, reject) => {
    let seen = '';
    const timer = setTimeout(() => reject(new Error(`cloudflared gave no URL: ${seen.slice(-500)}`)), 60_000);
    const read = (chunk: Buffer) => {
      seen += chunk;
      const found = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(seen)?.[0];
      if (found) { clearTimeout(timer); resolve(found); }
    };
    tunnel.stdout.on('data', read); tunnel.stderr.on('data', read);
  });
  // A new quick tunnel takes a few seconds to answer; any HTTP status means it does.
  for (let attempt = 0; attempt < 30; attempt++) {
    if ((await fetch(url).then((response) => response.status, () => 0)) > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  return url;
}

const INSTALL = process.env.KARMAX_LIVE_READY_IMAGE_INSTALL
  ?? 'NODE_OPTIONS=--max-old-space-size=450 npm ci --no-audit --no-fund --prefer-offline --maxsockets=3 && npm rebuild node-pty && npx playwright install --with-deps chromium';
const DATA_MB = Number(process.env.KARMAX_LIVE_READY_IMAGE_DATA_MB ?? (PROVIDER === 'agent37' ? 8192 : 2048));
const FILE_MB = 32;

const cleanups: Array<() => Promise<void> | void> = [];
afterAll(async () => { for (const cleanup of cleanups.splice(0).reverse()) await Promise.resolve(cleanup()).catch(() => undefined); });

/** Git's smart HTTP protocol for the bare repositories under `root`, at /<secret>/<name>.git. */
async function serveGit(root: string, secret: string): Promise<{ port: number; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (!url.pathname.startsWith(`/${secret}/`)) { res.writeHead(404); res.end(); return; }
    const backend = spawn('git', ['http-backend'], { env: { ...process.env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: url.pathname.slice(secret.length + 1), QUERY_STRING: url.search.slice(1), REQUEST_METHOD: req.method!,
      CONTENT_TYPE: String(req.headers['content-type'] ?? ''), HTTP_CONTENT_ENCODING: String(req.headers['content-encoding'] ?? ''),
      REMOTE_ADDR: '127.0.0.1', SERVER_PROTOCOL: 'HTTP/1.1', HTTP_GIT_PROTOCOL: String(req.headers['git-protocol'] ?? '') },
      stdio: ['pipe', 'pipe', 'ignore'] });
    let head = Buffer.alloc(0);
    let sent = false;
    backend.stdout.on('data', (chunk: Buffer) => {
      if (sent) { res.write(chunk); return; }
      head = Buffer.concat([head, chunk]);
      const split = head.indexOf('\r\n\r\n');
      if (split < 0) return;
      for (const line of head.subarray(0, split).toString().split('\r\n')) {
        const index = line.indexOf(':');
        const key = line.slice(0, index), value = line.slice(index + 1).trim();
        if (key.toLowerCase() === 'status') res.statusCode = Number(value.split(' ')[0]);
        else res.setHeader(key, value);
      }
      sent = true;
      res.write(head.subarray(split + 4));
    });
    backend.on('close', () => res.end());
    backend.on('error', () => { res.statusCode = 500; res.end(); });
    req.pipe(backend.stdin);
  });
  const port = await findFreePortFrom(51_700);
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  return { port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** The same bytes for the same (version, index): files a new version keeps are identical. */
async function* dataFiles(megabytes: number, changed: number[] = []) {
  for (let index = 0; index * FILE_MB < megabytes; index++) {
    const version = changed.includes(index) ? 2 : 1;
    const key = crypto.createHash('sha256').update(`ready-image-live:${index}:${version}`).digest();
    const cipher = crypto.createCipheriv('aes-256-ctr', key, Buffer.alloc(16));
    const chunk = Buffer.alloc(1024 * 1024);
    yield { path: `part-${String(index).padStart(4, '0')}.bin`, data: (async function* () {
      for (let mb = 0; mb < FILE_MB; mb++) yield cipher.update(chunk);
    })() };
  }
}

const seconds = (ms: number) => Math.round(ms / 100) / 10;
const STARTS = Number(process.env.KARMAX_LIVE_READY_IMAGE_STARTS ?? 3);

describe.skipIf(!run)(`ready images on the real ${PROVIDER}`, () => {
  it('builds an image of this repository with its installs and data, and a new task starts from it fetching only what changed', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-ready-image-live-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    // A throwaway home: production's sweep never mistakes these sandboxes for its own orphans.
    const home = path.join(dir, 'home');
    process.env.KARMAX_HOME = home;

    // This repository at its current commit, as the project's origin.
    const secret = crypto.randomBytes(16).toString('hex');
    const bare = path.join(dir, 'git', 'repo_live', 'karmax.git');
    await gitOrThrow(process.cwd(), ['clone', '-q', '--bare', '--no-local', process.cwd(), bare]);
    await gitOrThrow(bare, ['branch', '-f', 'main', 'HEAD']);
    await gitOrThrow(bare, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
    const git = await serveGit(path.join(dir, 'git'), secret);
    cleanups.push(() => git.close());
    // Cloud worlds clone over SSH, or a repository tavya hosts over HTTPS from its
    // server: these are named as tavya hosts them, and served from here.
    const gitBase = `${await publicUrl(git.port)}/${secret}/`;
    const origin = 'tavya:repo_live/karmax.git';
    const cloneCredentials = { httpsTokens: { [origin]: 'x', 'tavya:repo_live/wiki.git': 'x' }, hostedGitBase: gitBase };
    // A checkout of it here, as a self-hosted project names its repositories: setup
    // clones its origin (nothing is copied while their branches agree).
    const work = path.join(dir, 'karmax');
    await gitOrThrow(dir, ['clone', '-q', bare, work]);
    await gitOrThrow(work, ['remote', 'set-url', 'origin', origin]);

    const store = await Store.create(':memory:');
    cleanups.push(() => store.close());
    await setRolloutStage(store, READY_IMAGES_FLAG, 'on');
    const project = await store.createProject('Ready image live', { worldProvider: PROVIDER, repos: [work],
      // A size of its own: Auto would move this project's size as its first worlds are measured, and a
      // task of another size starts without the image (as it should; tests/ready-images.test.ts).
      resources: { cpu: 2, memoryMb: 4096 } } as any);
    await store.upsertWorldProviderConnection({ organizationId: project.organizationId!, provider: PROVIDER, credentialHandle: 'env', enabled: true });
    await new ProjectEnvironment(store).setSpec(project.id, { install: { karmax: [INSTALL] } });
    // Its wiki, which a cloud world clones beside the code. The store takes only
    // a GitHub address for it, so its origin here is this machine's copy, and the
    // check that the wiki's remote is that private repository is stubbed (vi.mock above).
    const wiki = await store.upsertRepository({ organizationId: project.organizationId!, provider: 'github', owner: 'acme', name: 'wiki',
      sshUrl: 'git@github.com:acme/wiki.git', defaultBranch: 'main', private: true } as any);
    await store.setProjectWikiRepository(project.id, wiki.id);
    const wikiRoot = await ensureProjectWikiRepositoryAsync(path.join(dir, 'content'), project.id);
    await gitOrThrow(dir, ['clone', '-q', '--bare', wikiRoot, path.join(dir, 'git', 'repo_live', 'wiki.git')]);
    await gitOrThrow(wikiRoot, ['remote', 'add', 'origin', 'tavya:repo_live/wiki.git']);

    // Project data, restored by real restic from the gateway's resource repositories.
    const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
    const objects = new LocalObjectStore(path.join(dir, 'objects'));
    const worlds = new WorldRegistry();
    const live = liveProvider();
    worlds.register(live);
    let gatewayUrl = '';
    const resources = new ProjectResourceService(store, worlds, new ObjectSnapshotEngine(objects, broker), broker,
      undefined, undefined, { world: () => gatewayUrl });
    const tokens = new TokenAuthority();
    const client = { workflow: { getHandle: () => ({}) } } as any;
    const api = new KarmaxApi({ store, tokens, client, worlds, taskQueue: 'test', resources });
    const gateway = await Gateway.create({ api, store, tokens, client, worlds, taskQueue: 'test', resources, broker,
      bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(), staticDir: 'web',
      agentInfo: { provider: 'mock', reason: 'ready image live test' } });
    const server = await gateway.listen(await findFreePortFrom(51_800));
    cleanups.push(() => server.close());
    gatewayUrl = await publicUrl(server.port);
    const attachment = DATA_MB > 0 ? await store.createResourceAttachment({ organizationId: project.organizationId!, projectId: project.id,
      name: 'Data', driver: 'volume@1', target: { kind: 'path', path: 'data' }, access: 'write', isolation: 'fork',
      source: {}, credentialHandles: [], publish: 'review' }) : undefined;
    if (attachment) await resources.importFiles(attachment.id, dataFiles(DATA_MB));

    // Timings: the machine with its checkouts (create), the data (materialize).
    const phases: Array<{ label: string; phase: string; ms: number }> = [];
    let label = '';
    const create = live.create.bind(live);
    live.create = async (spec: WorldSpec) => {
      const began = performance.now();
      try {
        const world = await create({ ...spec, gitCredentials: { ...spec.gitCredentials, ...cloneCredentials,
          httpsTokens: { ...spec.gitCredentials?.httpsTokens, ...cloneCredentials.httpsTokens } } });
        // Where the rest of world setup spends its time: every command over a second.
        const exec = world.exec.bind(world);
        const owner = label;
        world.exec = async (...args: Parameters<World['exec']>) => {
          const started = performance.now();
          try { return await exec(...args); } finally {
            const ms = performance.now() - started;
            if (ms > 1000) slow.push({ label: owner, command: [args[0], ...(args[1] ?? [])].join(' ').replace(/\s+/g, ' ').slice(0, 140), s: seconds(ms) });
          }
        };
        return world;
      } finally { phases.push({ label, phase: 'machine + repositories', ms: performance.now() - began }); }
    };
    const slow: Array<{ label: string; command: string; s: number }> = [];
    const materialize = resources.materialize.bind(resources);
    resources.materialize = async (...args: Parameters<typeof materialize>) => {
      const began = performance.now();
      try { return await materialize(...args); } finally { phases.push({ label, phase: 'data', ms: performance.now() - began }); }
    };
    const materializeImage = resources.materializeImage.bind(resources);
    resources.materializeImage = async (...args: Parameters<typeof materializeImage>) => {
      const began = performance.now();
      try { return await materializeImage(...args); } finally { phases.push({ label, phase: 'data', ms: performance.now() - began }); }
    };

    const imageHome = `live${crypto.randomBytes(3).toString('hex')}`;
    const readyImages = new ReadyImages({ store, worlds, resources, home: imageHome, log: (line) => console.log(`[ready images] ${line}`) });
    const core = makeCoreActivities({ store, worlds, adapters: new Map(), profiles: new ProfileResolver(store, 'mock'),
      readyImages, resources, contentDir: path.join(dir, 'content') });
    const made: World[] = [];
    const refs: string[] = [];
    cleanups.push(async () => {
      for (const world of made) await world.destroy().catch(() => undefined);
      for (const entry of await live.listSandboxes()) await entry.destroy().catch(() => undefined);
      for (const ref of refs) await live.deleteImage(ref).catch(() => undefined);
    });
    const retries: Array<{ title: string; error: string; events: unknown[] }> = [];
    const restoredEvents: Array<{ title: string; restored: unknown[] }> = [];
    const newWorld = async (title: string) => {
      label = title;
      const task = await store.createTask({ projectId: project.id, title, workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: title } });
      const began = performance.now();
      const make = () => core.createWorld({ taskId: task.id, projectId: project.id, kind: PROVIDER as any, base: 'main', repos: [work] });
      // Production retries a world-infra failure (Temporal's activity retry): once here, and the report says so.
      const handle = await make().catch(async (error) => {
        retries.push({ title, error: String(error?.message ?? error).slice(0, 300),
          events: (await store.eventsOfType(task.id, 'world.ready-image')).map((entry) => entry.payload) });
        return make();
      });
      const total = performance.now() - began;
      const world = await worlds.open(handle);
      made.push(world);
      const event = (await store.eventsOfType(task.id, 'world.ready-image')).map((entry) => entry.payload as Record<string, any>).at(-1);
      restoredEvents.push({ title, restored: (await store.eventsOfType(task.id, 'world.resource-restored')).map((entry) => entry.payload) });
      return { task, handle, world, total, event };
    };
    const of = (which: string) => Object.fromEntries(phases.filter((entry) => entry.label === which).map((entry) => [entry.phase, seconds(entry.ms)]));
    const shell = async (world: World, command: string, cwd = world.handle.repos?.[0]?.root ?? world.handle.root) => {
      const began = performance.now();
      const result = await world.exec('bash', ['-lc', command], { cwd, timeoutMs: 20 * 60_000 });
      return { ...result, ms: performance.now() - began };
    };

    /** The first full read of the data where the world has it (a disk made from an image may load lazily), and what its disks hold. */
    const reads: Array<{ label: string; s: number; homeUsedBytes?: number; rootUsedBytes?: number }> = [];
    const firstRead = async (title: string, world: World) => {
      if (!attachment) return;
      const place = worldLocationPath(world.handle, attachment.target as { path: string })!;
      const read = await shell(world, `cat ${place}/* > /dev/null`, world.handle.root);
      expect(read.code, read.stderr).toBe(0);
      const used = await shell(world, 'df -B1 --output=used ~ / | tail -n +2', world.handle.root);
      const [home, rootfs] = used.stdout.trim().split('\n').map((line) => Number(line.trim()));
      reads.push({ label: title, s: seconds(read.ms), ...(home ? { homeUsedBytes: home } : {}), ...(rootfs ? { rootUsedBytes: rootfs } : {}) });
    };

    // 1. As always: a fresh machine, a full clone and restore; the agent then runs the installs (timed in the first).
    const freshRuns: Array<{ total: number; phases: Record<string, number> }> = [];
    let freshInstallMs = 0;
    for (let run = 1; run <= STARTS; run++) {
      const fresh = await newWorld(`Fresh ${run}`);
      expect(fresh.event).toMatchObject({ used: false, reason: 'the project has no ready image yet' });
      if (run === 1) {
        await firstRead(fresh.task.title, fresh.world);
        const install = await shell(fresh.world, INSTALL);
        expect(install.code, `${install.stdout.slice(-1500)}\n${install.stderr.slice(-1500)}`).toBe(0);
        freshInstallMs = install.ms;
      }
      freshRuns.push({ total: fresh.total, phases: of(`Fresh ${run}`) });
      await fresh.world.destroy();
    }

    // 2. The image: built as the sweep builds it.
    label = 'Build';
    const builtAt = performance.now();
    const image = (await readyImages.build(project.id, PROVIDER, 'first image'))!;
    const buildMs = performance.now() - builtAt;
    expect(image, JSON.stringify(await listReadyImages(store.db as any, project.id))).toMatchObject({ state: 'ready' });
    refs.push(image.ref!);
    expect(image.ref).toContain(readyImageName(imageHome, image.id));
    expect(image.detail.repos, JSON.stringify(image.detail.warnings)).toEqual([expect.objectContaining({ name: 'karmax', installed: true }),
      expect.objectContaining({ name: 'wiki', installed: false })]);

    // 3. Meanwhile the base moves on three commits (no dependency file).
    for (let index = 1; index <= 3; index++) {
      fs.writeFileSync(path.join(work, `ready-image-live-${index}.txt`), `change ${index}\n`);
      await gitOrThrow(work, ['add', '-A']);
      await gitOrThrow(work, ['-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-qm', `change ${index}`]);
    }
    await gitOrThrow(work, ['push', '-q', bare, 'HEAD:main']);
    await gitOrThrow(work, ['fetch', '-q', bare, '+refs/heads/*:refs/remotes/origin/*']);

    // 4. New tasks: from the image, fetching three commits; installs already ran; the data at the image's version.
    // The first start from a new snapshot is cold at E2B; the later ones are what most tasks see. Then one
    // more after a new version of the data: every file re-saved with a new time (the worst case), one changed.
    const imageRuns: Array<{ total: number; phases: Record<string, number> }> = [];
    const fallbacks: Array<{ run: number; event: unknown }> = [];
    let event: Record<string, unknown> | undefined;
    let changedData: { total: number; phases: Record<string, number> } | undefined;
    const lastRun = STARTS + (attachment ? 1 : 0);
    for (let run = 1; run <= lastRun; run++) {
      const changed = Boolean(attachment) && run === lastRun;
      if (changed) await resources.importFiles(attachment!.id, dataFiles(DATA_MB, [0]));
      const ready = await newWorld(`From image ${run}`);
      // A start that fell back (E2B failed under it: the fallback is the point) is reported, not timed as one from the image.
      if (ready.event?.used === false && ready.event?.imageId === image.id) { fallbacks.push({ run, event: ready.event }); await ready.world.destroy(); continue; }
      expect(ready.event, JSON.stringify(ready.event)).toMatchObject({ used: true, imageId: image.id, fetchedCommits: { karmax: 3 }, dependencies: { karmax: 'same' } });
      expect(ready.handle.meta?.readyImage).toMatchObject({ installed: ['karmax'] });
      if (!event) {
        event = ready.event;
        const checks = await shell(ready.world, 'test -f ready-image-live-3.txt && git rev-parse --abbrev-ref HEAD && node_modules/.bin/tsc --version '
          + '&& ls ~/.cache/ms-playwright | grep -c chromium');
        expect(checks.code, checks.stderr).toBe(0);
        expect(checks.stdout).toContain('Version');
      }
      if (attachment && (changed || run === 1)) {
        // Where world setup puts it: relative to the world's working folder (the first checkout here).
        const place = worldLocationPath(ready.handle, attachment.target as { path: string })!;
        const data = await shell(ready.world, `ls ${place} | wc -l; head -c 1048576 ${place}/part-0000.bin | sha256sum | cut -c1-16`, ready.world.handle.root);
        const expected = crypto.createHash('sha256').update(
          crypto.createCipheriv('aes-256-ctr', crypto.createHash('sha256').update(`ready-image-live:0:${changed ? 2 : 1}`).digest(), Buffer.alloc(16))
            .update(Buffer.alloc(1024 * 1024))).digest('hex').slice(0, 16);
        expect(data.stdout.split('\n').map((line) => line.trim())).toEqual([String(Math.ceil(DATA_MB / FILE_MB)), expected, '']);
      }
      if (run === 1) await firstRead(ready.task.title, ready.world);
      if (changed) changedData = { total: ready.total, phases: of(`From image ${run}`) };
      else imageRuns.push({ total: ready.total, phases: of(`From image ${run}`) });
      await ready.world.destroy();
    }

    // 5. Where an image's size is only a floor of disk (Agent37): a task of another CPU and memory starts from it too.
    let otherShape: { worldS: number; shape: unknown; event: unknown } | undefined;
    if (readyImageFit(PROVIDER) === 'disk-floor') {
      const config = (await store.getProject(project.id))!.config;
      await store.updateProjectConfig(project.id, { ...config, resources: { ...config.resources, cpu: 4, memoryMb: 16_384 } } as any);
      const other = await newWorld('From image, 4 CPU · 16 GB');
      expect(other.event, JSON.stringify(other.event)).toMatchObject({ used: true, imageId: image.id });
      otherShape = { worldS: seconds(other.total), shape: other.handle.meta?.machine, event: other.event };
      await other.world.destroy();
      await store.updateProjectConfig(project.id, config);
    }

    expect(imageRuns.length, JSON.stringify(fallbacks)).toBeGreaterThan(0);
    const runs = (list: typeof freshRuns) => list.map((entry) => ({ worldS: seconds(entry.total), ...entry.phases }));
    const median = (values: number[]) => { const sorted = [...values].sort((a, b) => a - b); return seconds(sorted[Math.floor((sorted.length - 1) / 2)]!); };
    const report = {
      provider: PROVIDER, data: `${DATA_MB} MB in ${Math.ceil(DATA_MB / FILE_MB)} files`, starts: STARTS,
      image: { shape: image.shape, bytes: image.detail.bytes, timings: image.detail.timings, totalS: seconds(buildMs) },
      fresh: { runs: runs(freshRuns), worldMedianS: median(freshRuns.map((entry) => entry.total)), installS: seconds(freshInstallMs),
        readyToWorkMedianS: median(freshRuns.map((entry) => entry.total + freshInstallMs)) },
      retries, fallbacks,
      restoredEvents,
      slowCommands: slow.filter((entry) => !entry.label.startsWith('Build')),
      fromImage: { runs: runs(imageRuns), worldMedianS: median(imageRuns.map((entry) => entry.total)), installS: 0,
        readyToWorkMedianS: median(imageRuns.map((entry) => entry.total)), event },
      ...(changedData ? { fromImageAfterDataChanged: { worldS: seconds(changedData.total), ...changedData.phases } } : {}),
      ...(otherShape ? { fromImageOtherShape: otherShape } : {}),
      firstReads: reads,
    };
    console.log(`[ready image live] ${JSON.stringify(report, null, 2)}`);
    fs.mkdirSync(path.join(process.cwd(), 'benchmarks', 'results'), { recursive: true });
    fs.writeFileSync(path.join(process.cwd(), 'benchmarks', 'results',
      `ready-image-live-${PROVIDER === 'e2b' ? '' : `${PROVIDER}-`}${DATA_MB}mb-${new Date().toISOString().slice(0, 10)}.json`), `${JSON.stringify({ at: new Date().toISOString(), ...report }, null, 2)}\n`);

    // 6. Nothing left behind: the sandboxes and the snapshot go.
    for (const world of made.splice(0)) await world.destroy().catch(() => undefined);
    // KARMAX_LIVE_KEEP_IMAGE=1 keeps the snapshot to probe by hand (delete it after!).
    if (process.env.KARMAX_LIVE_KEEP_IMAGE === '1') { console.log(`[ready image live] kept ${refs.splice(0).join(' ')}`); return; }
    for (const ref of refs.splice(0)) await live.deleteImage(ref);
    const prefix = readyImageName(imageHome, '');
    expect(await live.listImages(prefix)).toEqual([]);
    expect((await live.listSandboxes()).length).toBe(0);
  }, Number(process.env.KARMAX_LIVE_READY_IMAGE_TIMEOUT_MIN ?? 120) * 60_000);
});
