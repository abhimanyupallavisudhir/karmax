/** How long the Files page takes to list a big folder (wiki features/project-files
 * § Columns, sort and views): a Git folder of 5,000 entries with 20,000
 * commits of history (the worst case: most entries untouched since the first
 * commit, so the dating walk runs to its bound), and a data folder of 50,000
 * entries in a real restic repository. Cold = the first listing of that tree
 * in a fresh process state; warm = again.
 *
 * Usage: tsx benchmarks/files-listing.ts [--src <karmax checkout>] [--out <file.json>]
 * `--src` lists with another checkout's code (e.g. the base branch in a git
 * worktree), to compare before and after on the same data. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';

const arg = (name: string) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };
const src = path.resolve(arg('--src') ?? path.join(import.meta.dirname, '..'));
const out = arg('--out');
const ENTRIES = Number(arg('--entries') ?? 5_000);
const COMMITS = Number(arg('--commits') ?? 20_000);
const DATA_ENTRIES = Number(arg('--data') ?? 50_000);
const RUNS = 5;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'files-listing-'));
process.env.KARMAX_HOME = path.join(dir, 'home');
const remotes = path.join(dir, 'remotes');
fs.writeFileSync(path.join(dir, 'gitconfig'), `[url "file://${remotes}/"]\n\tinsteadOf = git@github.com:\n`);
process.env.GIT_CONFIG_GLOBAL = path.join(dir, 'gitconfig');

const load = async <T>(module: string): Promise<T> => import(path.join(src, module)) as Promise<T>;
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const ms = (value: number) => Math.round(value * 10) / 10;
async function time(run: () => Promise<unknown>): Promise<number> { const start = performance.now(); await run(); return performance.now() - start; }

/** A bare repository whose root holds ENTRIES files and other/, with COMMITS
 * commits of history: one in ten changes a root file, the rest other/. */
function bigRepository(): string {
  const bare = path.join(remotes, 'bench', 'big.git');
  fs.mkdirSync(bare, { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  const stream = path.join(dir, 'history.fi');
  const fd = fs.openSync(stream, 'w');
  const write = (text: string) => fs.writeSync(fd, text);
  const blob = (content: string) => `data ${Buffer.byteLength(content)}\n${content}\n`;
  let when = 1_700_000_000;
  const commit = (message: string, changes: string) => {
    write(`commit refs/heads/main\ncommitter t <t@x> ${when} +0000\n${blob(message)}${changes}\n`);
    when += 60;
  };
  let first = '';
  for (let i = 0; i < ENTRIES; i++) first += `M 100644 inline f${String(i).padStart(5, '0')}.txt\n${blob(`file ${i}\n`)}`;
  for (let i = 0; i < 50; i++) first += `M 100644 inline other/o${i}.txt\n${blob(`other ${i}\n`)}`;
  commit('initial', first);
  const random = crypto.createHash('sha256');
  for (let i = 1; i < COMMITS; i++) {
    const pick = random.update(String(i)).copy().digest().readUInt32BE(0);
    const file = pick % 10 === 0 ? `f${String(pick % ENTRIES).padStart(5, '0')}.txt` : `other/o${pick % 50}.txt`;
    commit(`change ${i}`, `M 100644 inline ${file}\n${blob(`change ${i}\n`)}`);
  }
  fs.closeSync(fd);
  execFileSync('git', ['fast-import', '--quiet'], { cwd: bare, input: fs.readFileSync(stream) });
  fs.rmSync(stream);
  return 'git@github.com:bench/big.git';
}

async function gitListing() {
  const { ProjectFiles } = await load<typeof import('../src/world/project-files.js')>('src/world/project-files.ts');
  const times = fs.existsSync(path.join(src, 'src/world/git-times.ts'))
    ? await load<typeof import('../src/world/git-times.js')>('src/world/git-times.ts') : undefined;
  const { Store } = await load<typeof import('../src/store/db.js')>('src/store/db.ts');
  const sshUrl = bigRepository();
  const store = await Store.create(':memory:');
  const project = await store.createProject('Bench');
  const workspaces = { project: async () => ({ repositories: [{ name: 'big', role: 'development', sshUrl, branch: 'main' }], resources: [] }) as any };
  const reader = (gitTimes?: unknown) => new ProjectFiles({ store, workspaces, gitCredential: async () => ({}), ...(gitTimes ? { gitTimes } : {}) } as any);
  // The host mirror is fetched once (as it is on a first look at any repository): not measured.
  await reader(times ? { of: async () => ({ times: new Map(), complete: true }) } : undefined).stat(project.id, 'big/other', { data: true });
  const result: Record<string, unknown> = {};
  for (const [label, folder] of [['root', 'big'], ['other', 'big/other']] as const) {
    // Cold: the first listing of the tree (it answers with what the walk found
    // within its wait); complete: until a listing has every date it will get.
    let dated = 0, entries = 0, datedFirst = 0;
    const cold: number[] = [], complete: number[] = [];
    for (let run = 0; run < 3; run++) {
      const one = reader(times ? new times.GitTimes() : undefined);
      const start = performance.now();
      cold.push(await time(async () => {
        const node = await one.stat(project.id, folder, { data: true });
        entries = node.entries!.length;
        datedFirst = node.entries!.filter((entry: any) => entry.modified !== undefined).length;
      }));
      for (;;) {
        const node = await one.stat(project.id, folder, { data: true });
        dated = node.entries!.filter((entry: any) => entry.modified !== undefined).length;
        if (!(node as any).modifiedPending) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      complete.push(performance.now() - start);
    }
    // Warm: once that tree's walk is done and kept.
    const shared = reader(times ? new times.GitTimes() : undefined);
    while ((await shared.stat(project.id, folder, { data: true }) as any).modifiedPending) await new Promise((resolve) => setTimeout(resolve, 100));
    const warm: number[] = [];
    for (let run = 0; run < RUNS; run++) warm.push(await time(() => shared.stat(project.id, folder, { data: true })));
    result[label] = { folder, entries, datedFirst, dated, coldMs: ms(median(cold)), completeMs: ms(median(complete)), warmMs: ms(median(warm)) };
  }
  store.close();
  return { commits: COMMITS, ...result };
}

async function dataListing() {
  const { ProjectFiles } = await load<typeof import('../src/world/project-files.js')>('src/world/project-files.ts');
  const { Store } = await load<typeof import('../src/store/db.js')>('src/store/db.ts');
  const { LocalObjectStore } = await load<typeof import('../src/store/objects.js')>('src/store/objects.ts');
  const { Vault } = await load<typeof import('../src/autonomy/vault.js')>('src/autonomy/vault.ts');
  const { CredentialBroker } = await load<typeof import('../src/autonomy/broker.js')>('src/autonomy/broker.ts');
  const { WorldRegistry } = await load<typeof import('../src/world/registry.js')>('src/world/registry.ts');
  const { ObjectSnapshotEngine, ProjectResourceService } = await load<typeof import('../src/world/resources.js')>('src/world/resources.ts');
  const { WorkspaceService } = await load<typeof import('../src/world/workspace.js')>('src/world/workspace.ts');
  const store = await Store.create(':memory:');
  const project = await store.createProject('Bench data');
  const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
  const objects = new LocalObjectStore(path.join(dir, 'objects'));
  const service = () => new ProjectResourceService(store, new WorldRegistry(), new ObjectSnapshotEngine(objects, broker), broker);
  const data = await store.createResourceAttachment({ organizationId: project.organizationId!, projectId: project.id,
    name: 'photos', driver: 'volume@1', target: { kind: 'path', path: 'photos' }, access: 'write', isolation: 'fork',
    source: {}, credentialHandles: [], publish: 'review' });
  const folder = path.join(dir, 'data-source');
  fs.mkdirSync(folder);
  for (let i = 0; i < DATA_ENTRIES; i++) fs.writeFileSync(path.join(folder, `IMG_${String(i).padStart(5, '0')}.jpg`), `photo ${i}\n`);
  const imported = performance.now();
  await service().importDirectory(data.id, folder);
  const importMs = performance.now() - imported;
  fs.rmSync(folder, { recursive: true, force: true });
  const reader = () => {
    const resources = service();
    return new ProjectFiles({ store, workspaces: new WorkspaceService(store, resources), resources, gitCredential: async () => ({}) } as any);
  };
  // restic's trees are kept in-process by id, so only the first listing is cold.
  let entries = 0, dated = 0;
  const shared = reader();
  const cold = await time(async () => {
    const node = await shared.stat(project.id, 'photos', { data: true });
    entries = node.entries!.length;
    dated = node.entries!.filter((entry: any) => entry.modified !== undefined).length;
  });
  const warm: number[] = [];
  for (let run = 0; run < RUNS; run++) warm.push(await time(() => shared.stat(project.id, 'photos', { data: true })));
  store.close();
  return { folder: 'photos', entries, dated, importMs: ms(importMs), coldMs: ms(cold), warmMs: ms(median(warm)) };
}

try {
  const git = await gitListing();
  const data = await dataListing();
  const report = { at: new Date().toISOString(), src, host: { cpus: os.cpus().length, memoryGb: Math.round(os.totalmem() / 2 ** 30) }, git, data };
  console.log(JSON.stringify(report, null, 2));
  if (out) fs.writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
} finally {
  if (process.argv.includes('--keep')) console.error(`kept ${dir}`); else fs.rmSync(dir, { recursive: true, force: true });
}
