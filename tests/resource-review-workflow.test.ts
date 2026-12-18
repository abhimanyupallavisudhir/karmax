import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootHarness, type Harness } from './helpers/harness.js';
import { storeBackends } from './helpers/store-backends.js';
import { TASK_QUEUE } from '../src/temporal/config.js';
import { git, gitOrThrow } from '../src/world/git.js';

// #1153: Review offered Include/Exclude for every writable resource a task was
// given, changed or not (#1146, #1148: both launch videos, saved as exactly
// the published versions). End to end: real Temporal, worktree worlds, real
// restic, and the route the console reads.

describe.each(storeBackends)('Review lists only the resources a task changed ($name)', ({ open }) => {
  let h: Harness;
  let gateway: Awaited<ReturnType<Harness['startGateway']>>;
  beforeAll(async () => {
    h = await bootHarness('mock', undefined, { store: await open() });
    gateway = await h.startGateway();
  }, 120_000);
  afterAll(async () => { await h?.stop(); });

  const view = (handle: { query<T>(name: string): Promise<T> }) => handle.query<any>('view');
  const inReview = (handle: any) => expect.poll(async () => {
    const current = await view(handle);
    return `${current.stage}/${current.waitingFor?.kind}`;
  }, { timeout: 120_000 }).toBe('review/human');
  const listed = async (taskId: string, query = '?summary=metadata') => {
    const session: any = await fetch(`${gateway.url}/api/session`).then((r) => r.json());
    const response = await fetch(`${gateway.url}/api/tasks/${taskId}/resources${query}`, { headers: { authorization: `Bearer ${session.token}` } });
    expect(response.status).toBe(200);
    return await response.json() as any[];
  };

  /** A project with a whole resource and an on-demand one. */
  async function fixture(name: string) {
    const repo = await h.makeRepo(`review-resources-${name}`);
    fs.writeFileSync(path.join(repo, '.gitignore'), 'weights/\ncorpus/\n');
    await git(repo, ['add', '-A']);
    await gitOrThrow(repo, ['commit', '-qm', 'ignore the data']);
    const project = await h.store.createProject(`Review resources ${name}`, { repos: [repo] });
    const attach = async (resource: string, files: Record<string, string>, onDemand = false) => {
      const attachment = await h.store.createResourceAttachment({ organizationId: project.organizationId!, projectId: project.id,
        name: resource, driver: 'volume@1', target: { kind: 'path', path: resource }, access: 'write', isolation: 'fork',
        source: {}, credentialHandles: [], publish: 'review', onDemand });
      await h.resources.importFiles(attachment.id, Object.entries(files).map(([file, text]) => ({ path: file, data: Buffer.from(text) })));
      return attachment;
    };
    const weights = await attach('weights', { 'model.bin': 'weights v1', 'config.json': '{}' });
    const corpus = await attach('corpus', { 'ocr/page-1.txt': 'page 1', 'ocr/page-2.txt': 'page 2', 'mt/x.txt': 'x' }, true);
    const published = async () => Promise.all([weights, corpus].map(async (resource) => ({
      current: (await h.store.getResourceAttachment(resource.id))!.currentRevisionId,
      versions: (await h.store.listResourceRevisions(resource.id)).map((revision) => revision.id).sort() })));
    const run = async (title: string, steps: string[]) => {
      const prompt = [...steps, `@write ${title}.txt :: ${title}`, `@run git add ${title}.txt && git commit -qm ${title}`].join('\n');
      const task = await h.store.createTask({ projectId: project.id, title, workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt } });
      const handle = await h.client.workflow.start('softwareDev@1.30.0', {
        taskQueue: TASK_QUEUE, workflowId: task.id,
        args: [{ taskId: task.id, projectId: project.id, title, prompt, base: 'main', target: 'main',
          project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false } }],
      });
      await inReview(handle);
      const world = (await h.store.currentWorld(task.id))!;
      return { task, handle, at: (file: string) => path.join(world.workdir ?? world.root, file) };
    };
    return { weights, corpus, published, run };
  }

  it('a task that only read and fetched data has nothing to include, and publishes no version', async () => {
    const f = await fixture('unchanged');
    const before = await f.published();
    const t = await f.run('reader', [
      '@run cat weights/model.bin weights/config.json',
      '@run ../.karmax-injection/bin/tavya-data get corpus/ocr',
      '@run cat corpus/ocr/page-1.txt',
      // Metadata is not content: new times and modes, the same bytes.
      '@run touch weights/model.bin corpus/ocr/page-2.txt && chmod 600 weights/config.json',
    ]);
    expect(fs.readFileSync(t.at('corpus/ocr/page-1.txt'), 'utf8')).toBe('page 1');
    expect(await listed(t.task.id)).toEqual([]);
    expect(await listed(t.task.id, '')).toEqual([]);
    expect(await f.published()).toEqual(before);
    await t.handle.signal('confirm');
    expect(await t.handle.result()).toMatchObject({ stage: 'done' });
    expect(await f.published()).toEqual(before);
  }, 240_000);

  it('a resource whose files changed is listed with how much, its unchanged neighbour is not', async () => {
    const f = await fixture('changed');
    const [weightsBefore, corpusBefore] = await f.published();
    const t = await f.run('writer', [
      '@run ../.karmax-injection/bin/tavya-data get corpus/mt',
      '@write weights/model.bin ::weights v2',
      '@write weights/notes/new.txt ::new',
      '@run rm weights/config.json',
    ]);
    const summary = { added: 1, modified: 1, deleted: 1, changedPaths: expect.arrayContaining(['model.bin', 'notes/new.txt', 'config.json']) };
    for (const query of ['?summary=metadata', '']) {
      const rows = await listed(t.task.id, query);
      expect(rows).toEqual([expect.objectContaining({ excluded: false, automaticReview: true,
        resource: expect.objectContaining({ id: f.weights.id }), summary: expect.objectContaining(summary) })]);
      expect(rows[0].pendingInspection).toBeUndefined();
    }
    await t.handle.signal('confirm');
    expect(await t.handle.result()).toMatchObject({ stage: 'done' });
    const [weights, corpus] = await f.published();
    expect(corpus).toEqual(corpusBefore);
    expect(weights!.current).not.toBe(weightsBefore!.current);
    const files = (await h.resources.verifyRevision(t.task.projectId, f.weights.id, weights!.current!, 0, 10)).files;
    expect(files.map((file) => file.path).sort()).toEqual(['model.bin', 'notes/new.txt']);
  }, 240_000);

  it('a task that deletes every file of a resource is listed as removing them, and Confirm publishes it empty', async () => {
    const f = await fixture('emptied');
    const [weightsBefore, corpusBefore] = await f.published();
    const t = await f.run('emptier', ['@run rm weights/model.bin weights/config.json']);
    expect(fs.readdirSync(t.at('weights'))).toEqual([]);
    for (const query of ['?summary=metadata', '']) {
      const rows = await listed(t.task.id, query);
      expect(rows).toEqual([expect.objectContaining({ resource: expect.objectContaining({ id: f.weights.id }),
        summary: expect.objectContaining({ added: 0, modified: 0, deleted: 2,
          changedPaths: expect.arrayContaining(['model.bin', 'config.json']) }) })]);
      expect(rows[0].pendingInspection).toBeUndefined();
    }
    await t.handle.signal('confirm');
    expect(await t.handle.result()).toMatchObject({ stage: 'done' });
    const [weights, corpus] = await f.published();
    expect(corpus).toEqual(corpusBefore);
    expect(weights!.current).not.toBe(weightsBefore!.current);
    const published = (await h.store.getResourceRevision(weights!.current!))!;
    expect(published).toMatchObject({ files: 0, bytes: 0 });
    expect((await h.resources.verifyRevision(t.task.projectId, f.weights.id, published.id, 0, 10)).files).toEqual([]);
    // The empty version is restored as an empty folder, and is a baseline like any other.
    const next = await f.run('refiller', ['@run test -d weights && ls -A weights > weights-listing.txt', '@write weights/fresh.bin ::fresh']);
    expect(fs.readFileSync(next.at('weights-listing.txt'), 'utf8')).toBe('');
    expect(await listed(next.task.id)).toEqual([expect.objectContaining({ resource: expect.objectContaining({ id: f.weights.id }),
      summary: expect.objectContaining({ added: 1, modified: 0, deleted: 0, changedPaths: ['fresh.bin'] }) })]);
    await next.handle.signal('cancel');
    await next.handle.result().catch(() => undefined);
  }, 360_000);

  // A request that inspects or publishes a task's data works in its world, so it
  // holds the world as a turn does: nothing parks it meanwhile (every park asks
  // hasActiveAccess). Before, a park could pause the sandbox under a running save.
  it('a request that inspects or publishes a task\'s data holds its world while it works there', async () => {
    const f = await fixture('held');
    const t = await f.run('holder', ['@write weights/model.bin ::weights v3']);
    const world = (await h.store.currentWorld(t.task.id))!;
    const held: boolean[] = [];
    const open = h.worlds.open.bind(h.worlds);
    h.worlds.open = (async (handle: any, options?: any) => {
      const opened = await open(handle, options);
      if (handle.id !== world.id) return opened;
      const exec = opened.exec.bind(opened);
      opened.exec = (async (...args: Parameters<typeof exec>) => {
        held.push(await h.worlds.hasActiveAccess(world.id));
        return exec(...args);
      }) as typeof exec;
      return opened;
    }) as typeof h.worlds.open;
    try {
      const session: any = await fetch(`${gateway.url}/api/session`).then((r) => r.json());
      const call = (method: string, route: string) => fetch(`${gateway.url}${route}`, { method, headers: { authorization: `Bearer ${session.token}` } });
      expect((await call('GET', `/api/tasks/${t.task.id}/resources`)).status).toBe(200);
      const inspected = held.length;
      expect(inspected).toBeGreaterThan(0);
      const promoted = await call('POST', `/api/tasks/${t.task.id}/resources/${f.weights.id}/promote`);
      expect(promoted.status).toBe(200);
      expect(held.length).toBeGreaterThan(inspected);
      expect(held.every(Boolean)).toBe(true);
      expect(await h.worlds.hasActiveAccess(world.id)).toBe(false);
    } finally {
      h.worlds.open = open;
      await t.handle.signal('cancel');
      await t.handle.result().catch(() => undefined);
    }
  }, 240_000);
});
