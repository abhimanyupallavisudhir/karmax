#!/usr/bin/env -S npx tsx
// "Bringing in sub-tasks' data" and "Bringing in newer data" on a large
// folder resource (pramana's raw_data: 1.6M files, ~200 GB), before and after
// fast sync (wiki features/resource-storage § Fast sync), on this host.
//
//   npx tsx scripts/bench-resource-sync.ts [--files 300000] [--changed 200] [--published 50000] [--fixture DIR] [--label after]
//
// Run it in this checkout and in one of the code before (a `git worktree` of
// the commit before fast sync, its node_modules linked) to compare. Each run
// times two scenarios on a fresh copy:
//   delivery:  a parent and a sub-task fork the resource; the sub-task adds
//              --changed files, edits 10 and deletes a folder of 5, the parent
//              writes 20 of its own; the sub-task is confirmed; then the
//              parent takes the delivery in (timed).
//   integrate: two tasks fork it; one adds --published files and publishes;
//              the other, which never touched its copy, goes to Review (timed).
// Before fast sync, the parent's copy was saved (and checked) to learn what it
// changed, merged, and saved again; an untouched copy was saved and got
// everything published. KARMAX_RESOURCE_FAST_SYNC=0 brings back the first
// (the escape hatch), not the second. The worlds are local (restic runs on this host, the repository on its
// disk), so these are the costs of the work itself; a remote world adds its
// provider's latency to each command and the repository's to each request.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { Store } from '../src/store/db.js';
import { LocalObjectStore } from '../src/store/objects.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { WorldRegistry } from '../src/world/registry.js';
import { WorktreeProvider } from '../src/world/worktree.js';
import { ObjectSnapshotEngine, ProjectResourceService } from '../src/world/resources.js';
import { ensureIdentity, git, gitOrThrow } from '../src/world/git.js';
import type { World } from '../src/world/types.js';

const { values } = parseArgs({ options: {
  files: { type: 'string', default: '300000' }, changed: { type: 'string', default: '200' },
  published: { type: 'string', default: '50000' }, label: { type: 'string', default: 'run' }, fixture: { type: 'string', default: path.join(os.tmpdir(), 'karmax-bench-sync') },
} });
const fileCount = Number(values.files); const changed = Number(values.changed); const publishedCount = Number(values.published);
const dir = path.resolve(values.fixture!);
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });

/** raw_data's shape: sources / books / pages of 200 B–3 KB. */
function generate(root: string, count: number, prefix = 'src') {
  let seed = 1;
  const random = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
  for (let i = 0; i < count; i++) {
    const folder = path.join(root, `${prefix}${String(Math.floor(i / 40_000)).padStart(2, '0')}`, `book${String(Math.floor(i / 100) % 400).padStart(3, '0')}`);
    if (i % 100 === 0) fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, `p${String(i % 100).padStart(3, '0')}.jsonl`), Buffer.alloc(200 + Math.floor(random() * 2800), i % 251));
  }
}

const repo = path.join(dir, 'repo'); fs.mkdirSync(repo);
await gitOrThrow(repo, ['init', '-q', '-b', 'main']); await ensureIdentity(repo);
fs.writeFileSync(path.join(repo, '.gitignore'), 'raw_data/\n');
await git(repo, ['add', '-A']); await gitOrThrow(repo, ['commit', '-q', '-m', 'init']);
const store = await Store.create(path.join(dir, 'store.db'));
const project = await store.createProject('Corpus', { repos: [repo] });
const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
const worlds = new WorldRegistry();
worlds.register(new WorktreeProvider(path.join(dir, 'worlds')));
const resources = new ProjectResourceService(store, worlds, new ObjectSnapshotEngine(new LocalObjectStore(path.join(dir, 'objects')), broker), broker);
const source = path.join(dir, 'source');
let started = Date.now();
generate(source, fileCount);
console.log(`generated ${fileCount} files in ${Math.round((Date.now() - started) / 1000)} s`);
const data = await store.createResourceAttachment({ organizationId: project.organizationId!, projectId: project.id,
  name: 'raw_data', driver: 'volume@1', target: { kind: 'path', path: 'raw_data' }, access: 'write',
  isolation: 'fork', source: {}, credentialHandles: [], publish: 'review' });
started = Date.now();
await resources.importDirectory(data.id, source);
fs.rmSync(source, { recursive: true, force: true });
console.log(`imported in ${Math.round((Date.now() - started) / 1000)} s`);

const opened: World[] = [];
const task = async (title: string, revisions: Record<string, string> = {}, parentTaskId?: string) => {
  const record = await store.createTask({ projectId: project.id, title, workflow: 'software-dev', workflowVersion: '1.0.0',
    params: { prompt: title }, ...(parentTaskId ? { parentTaskId } : {}) });
  const world = await worlds.create('worktree', { taskId: record.id, repo, base: 'main' });
  world.handle = await resources.materialize(project.id, record.id, world, 1, revisions);
  world.handle = (await store.registerWorld(world.handle, project.id)) as typeof world.handle;
  opened.push(world);
  return { task: record, world };
};
const at = (world: World, file: string) => path.join(world.handle.root, 'raw_data', file);
const write = (world: World, file: string, text: string) => { fs.mkdirSync(path.dirname(at(world, file)), { recursive: true }); fs.writeFileSync(at(world, file), text); };
const publish = async (taskId: string, review: string) => { await resources.beginReview(taskId, review); await resources.settleReview(taskId); };
const closeAll = async () => {
  for (const world of opened.splice(0)) { await resources.release(world.handle).catch(() => undefined); await world.destroy().catch(() => undefined); }
};
/** Every restic run on this host while `work` runs, by command. */
async function counted<T>(work: () => Promise<T>): Promise<{ result: T; seconds: number; runs: Record<string, number> }> {
  const runs: Record<string, number> = {};
  const restic = resources.restic as unknown as { onHost: (...args: unknown[]) => Promise<unknown> };
  const original = restic.onHost.bind(restic);
  restic.onHost = (...args: unknown[]) => { const command = String((args[3] as string[])[0]); runs[command] = (runs[command] ?? 0) + 1; return original(...args); };
  const begin = Date.now();
  try { return { result: await work(), seconds: Math.round((Date.now() - begin) / 100) / 10, runs }; }
  finally { restic.onHost = original; }
}

const results: Record<string, unknown> = {};
for (const mode of [values.label!]) {
  // Delivery
  const parent = await task(`Integrator (${mode})`);
  const child = await task(`Worker (${mode})`, await resources.snapshotForks(parent.world.handle), parent.task.id);
  for (let i = 0; i < changed; i++) write(child.world, `ocr-${mode}/page${i}.txt`, `ocr ${i}`);
  for (let i = 0; i < 10; i++) write(child.world, `src00/book00${i}/p00${i}.jsonl`, `edited ${i}`);
  fs.rmSync(at(child.world, 'src00/book150'), { recursive: true });
  for (let i = 0; i < 20; i++) write(parent.world, `parent-${mode}/note${i}.txt`, `mine ${i}`);
  await publish(child.task.id, `worker-${mode}`);
  const delivery = await counted(() => resources.takeDeliveries(parent.task.id));
  const ok = fs.readFileSync(at(parent.world, `ocr-${mode}/page0.txt`), 'utf8') === 'ocr 0'
    && fs.readFileSync(at(parent.world, 'src00/book003/p003.jsonl'), 'utf8') === 'edited 3'
    && !fs.existsSync(at(parent.world, 'src00/book150')) && fs.existsSync(at(parent.world, `parent-${mode}/note19.txt`));
  await closeAll();
  // Integration of an untouched copy
  const one = await task(`One (${mode})`);
  const two = await task(`Two (${mode})`);
  generate(path.join(one.world.handle.root, 'raw_data'), publishedCount, `new-${mode}-`);
  await publish(one.task.id, `one-${mode}`);
  const integrate = await counted(() => resources.integratePublished(two.task.id));
  const untouched = !fs.existsSync(at(two.world, `new-${mode}-00`));
  await closeAll();
  results[mode] = { delivery: { seconds: delivery.seconds, hostResticRuns: delivery.runs, correct: ok, taken: delivery.result.map(({ added, modified, deleted }) => ({ added, modified, deleted })) },
    integrateUntouched: { seconds: integrate.seconds, hostResticRuns: integrate.runs, broughtIn: !untouched } };
  console.log(mode, JSON.stringify(results[mode]));
}
console.log(JSON.stringify({ files: fileCount, changed, published: publishedCount, cpus: os.cpus().length, ...results }));
store.close();
fs.rmSync(dir, { recursive: true, force: true });
process.exit(0);
