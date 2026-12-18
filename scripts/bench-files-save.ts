#!/usr/bin/env -S npx tsx
// Where a Files save's time goes (task #1579): `POST …/files/changes` as the
// console sends it, through the real gateway, on PostgreSQL and an
// S3-compatible store reached through a proxy that adds a round trip's delay
// (R2 as tavya.io's host sees it). Each answer's Server-Timing header gives
// its steps (src/util/phases.ts); this prints and writes p50/p95 per step.
//
//   npx tsx scripts/bench-files-save.ts --pg postgres://…/bench --s3 versitygw [--profile r2|rtt] [--rtt 50] [--jitter 10] [--runs 60]
//     [--sizes 120,800,2400,9000] [--first 5] [--checkpoints 4088] [--out benchmarks/results/files-save-<label>.json] [--label before]
//
// --pg: a database this may wipe (its public schema is dropped first).
// --s3 versitygw: starts `versitygw` (VERSITYGW=<binary>, default /tmp/s3bin/versitygw) on a scratch folder;
//      or an endpoint http://host:port of a store with bucket `bench` and keys S3_ACCESS/S3_SECRET.
// --sizes: the edited file's size in bytes, round robin (default: tavya.io's Files sizes, task #1579's report).
// --first: how many new projects measure the first write (which makes the project's data).
// --profile r2 (default): every store request also takes as long as R2 took from tavya.io's host (latency-proxy.mjs);
//      `rtt`: only the round trip.
// --checkpoints: world_checkpoints rows to add first (tavya.io had 4,088 on 2026-12-18, manifests ~2 KB): the storage
//      quota check reads them.
//
// Scenarios: `first` (the first file in a new project: its data resource is made), `edit` (an editor's save of a
// small text file, with `expect`, in a project whose data holds a few hundred files), `new` (a new file, `expect: null`).
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { Pool } from 'pg';
import { findFreePortFrom } from '../src/util/ports.js';
import { parseServerTiming, type PhaseTotal } from '../src/util/phases.js';

const { values } = parseArgs({ options: {
  pg: { type: 'string' }, s3: { type: 'string', default: 'versitygw' }, rtt: { type: 'string', default: '50' }, jitter: { type: 'string', default: '10' },
  runs: { type: 'string', default: '60' }, sizes: { type: 'string' }, first: { type: 'string', default: '5' }, out: { type: 'string' },
  label: { type: 'string', default: 'run' }, profile: { type: 'string', default: 'r2' }, checkpoints: { type: 'string', default: '4088' }, seed: { type: 'string', default: '300' }, gap: { type: 'string', default: '150' },
} });
if (!values.pg) throw new Error('--pg <PostgreSQL URL of a database this may wipe> is required');
const rtt = Number(values.rtt ?? 50), jitter = Number(values.jitter), runs = Number(values.runs);
const sizes = (values.sizes ?? '120,400,1500,4000,12000').split(',').map(Number);
const children: ChildProcess[] = [];
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-files-save-'));
process.on('exit', () => { for (const child of children) child.kill('SIGKILL'); fs.rmSync(scratch, { recursive: true, force: true }); });

async function ready(child: ChildProcess, pattern: RegExp, what: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let seen = '';
    const look = (chunk: Buffer) => { seen += chunk.toString(); if (pattern.test(seen)) resolve(); };
    child.stdout?.on('data', look); child.stderr?.on('data', look);
    child.on('exit', (code) => reject(new Error(`${what} exited (${code}): ${seen.slice(-500)}`)));
    setTimeout(() => reject(new Error(`${what} did not start: ${seen.slice(-500)}`)), 20_000);
  });
}

/** An S3 endpoint with bucket `bench`, behind the latency proxy. */
async function objectStoreEndpoint(): Promise<{ endpoint: string; accessKeyId: string; secretAccessKey: string }> {
  let target: string, accessKeyId = process.env.S3_ACCESS ?? 'benchkey', secretAccessKey = process.env.S3_SECRET ?? 'benchsecret0123456789';
  if (values.s3 === 'versitygw') {
    const port = await findFreePortFrom(47_000);
    const data = path.join(scratch, 's3');
    fs.mkdirSync(path.join(data, 'bench'), { recursive: true });
    const gateway = spawn(process.env.VERSITYGW ?? '/tmp/s3bin/versitygw', ['--port', `127.0.0.1:${port}`, 'posix', data],
      { env: { ...process.env, ROOT_ACCESS_KEY: accessKeyId, ROOT_SECRET_KEY: secretAccessKey }, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(gateway);
    await ready(gateway, /listening on/i, 'versitygw');
    target = `127.0.0.1:${port}`;
  } else target = new URL(values.s3!).host;
  const port = await findFreePortFrom(47_500);
  const proxy = spawn(process.execPath, [path.join(import.meta.dirname, 'latency-proxy.mjs'), String(port), target, String(rtt), String(jitter), values.profile!],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(proxy);
  await ready(proxy, /ready/, 'latency proxy');
  return { endpoint: `http://127.0.0.1:${port}`, accessKeyId, secretAccessKey };
}

const percentile = (sorted: number[], p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]! : NaN;
interface Sample { ms: number; size: number; steps: Record<string, PhaseTotal> }
function summarize(samples: Sample[]) {
  const names = [...new Set(samples.flatMap((sample) => Object.keys(sample.steps)))];
  const row = (values: number[]) => { const sorted = [...values].sort((a, b) => a - b); return { p50: round(percentile(sorted, 0.5)), p95: round(percentile(sorted, 0.95)), max: round(sorted.at(-1) ?? NaN) }; };
  const steps: Record<string, { p50: number; p95: number; max: number; count: number; share: number }> = {};
  const total = samples.reduce((sum, sample) => sum + (sample.steps.total?.ms ?? sample.ms), 0);
  for (const name of names) {
    const ms = samples.map((sample) => sample.steps[name]?.ms ?? 0);
    steps[name] = { ...row(ms), count: round(samples.reduce((sum, sample) => sum + (sample.steps[name]?.count ?? 0), 0) / samples.length),
      share: round(ms.reduce((a, b) => a + b, 0) / total * 100) };
  }
  const bySize = Object.fromEntries([...new Set(samples.map((sample) => sample.size))].sort((a, b) => a - b)
    .map((size) => [size, row(samples.filter((sample) => sample.size === size).map((sample) => sample.ms))]));
  return { n: samples.length, client: row(samples.map((sample) => sample.ms)), bySize, steps };
}
async function serverVersion(): Promise<string | undefined> {
  const pool = new Pool({ connectionString: values.pg });
  try { return (await pool.query<{ server_version: string }>('SHOW server_version')).rows[0]?.server_version; } finally { await pool.end(); }
}
const round = (value: number) => Math.round(value * 10) / 10;

async function main() {
  const admin = new Pool({ connectionString: values.pg });
  try { await admin.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public'); } finally { await admin.end(); }
  const s3 = await objectStoreEndpoint();
  process.env.KARMAX_RESTIC_NATIVE = '1';
  // Imported after the environment is set.
  const { Store } = await import('../src/store/db.js');
  const { S3ObjectStore } = await import('../src/store/objects.js');
  const { DeferredDeleteObjectStore } = await import('../src/store/deferred-delete.js');
  const { StorageLocationService } = await import('../src/store/storage-locations.js');
  const { Vault } = await import('../src/autonomy/vault.js');
  const { CredentialBroker } = await import('../src/autonomy/broker.js');
  const { WorldRegistry } = await import('../src/world/registry.js');
  const { WorktreeProvider } = await import('../src/world/worktree.js');
  const { ObjectSnapshotEngine, ProjectResourceService } = await import('../src/world/resources.js');
  const { Gateway } = await import('../src/gateway/server.js');
  const { KarmaxApi } = await import('../src/platform/api.js');
  const { TokenAuthority } = await import('../src/platform/tokens.js');
  const { KarmaxBus } = await import('../src/contrib/bus.js');
  const { ContributionRegistry } = await import('../src/contrib/registry.js');
  const { Overlays } = await import('../src/store/overlays.js');
  const { DEFAULT_AUTHORIZATION_PROFILES } = await import('../src/platform/authorization.js');

  const store = await Store.create(values.pg!);
  // versitygw closes idle connections soon, and the proxy tells the client a round trip late: a request sent on such a
  // socket in between (no byte of an answer read) is sent again, as it would never have been on a live connection.
  const resend: typeof fetch = async (input, init) => {
    try { return await fetch(input, init); }
    catch (error) {
      const cause = (error as { cause?: { code?: string; socket?: { bytesRead?: number } } }).cause;
      if (cause?.code !== 'UND_ERR_SOCKET' || cause.socket?.bytesRead) throw error;
      return fetch(input, init);
    }
  };
  const objects = new DeferredDeleteObjectStore(new S3ObjectStore({ ...s3, bucket: 'bench', region: 'us-east-1', fetch: resend }), store,
    { delayMs: 30 * 86_400_000 });
  const broker = new CredentialBroker(new Vault(path.join(scratch, 'vault')));
  const storageLocations = new StorageLocationService(store, objects, broker, undefined, true);
  const worlds = new WorldRegistry();
  worlds.register(new WorktreeProvider(path.join(scratch, 'worlds')));
  const engine = new ObjectSnapshotEngine(objects, broker, storageLocations);
  const resources = new ProjectResourceService(store, worlds, engine, broker, undefined, storageLocations,
    { objects, cacheDir: path.join(scratch, 'restic-cache') });
  const tokens = new TokenAuthority(store);
  const client = { workflow: { getHandle: () => ({}) } } as never;
  const api = new KarmaxApi({ store, tokens, client, worlds, taskQueue: 'bench', resources });
  const gateway = await Gateway.create({ api, store, tokens, client, worlds, taskQueue: 'bench', resources, broker, objects,
    bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(), staticDir: 'web',
    agentInfo: { provider: 'mock', reason: 'files save benchmark' } } as never);
  const server = await gateway.listen(await findFreePortFrom(48_800));
  // Other tasks' checkpoints, as many as tavya.io holds (the quota check scans them).
  const seedProject = await store.createProject('checkpoints');
  const manifest = (i: number) => JSON.stringify({ version: 1, filesystemDelta: { bytes: 1000 + i, storageLocationId: `storage-managed-${seedProject.organizationId}`,
    chunks: Array.from({ length: 12 }, (_, at) => ({ id: crypto.createHash('sha256').update(`${i}:${at}`).digest('hex'), bytes: 4096 })) } });
  for (let at = 0; at < Number(values.checkpoints); at += 500) {
    const rows = Array.from({ length: Math.min(500, Number(values.checkpoints) - at) }, (_, i) => at + i);
    const pool = new Pool({ connectionString: values.pg });
    try {
      await pool.query(`INSERT INTO world_checkpoints (id, "worldId", generation, "projectId", manifest, "createdAt") SELECT * FROM unnest($1::text[], $2::text[], $3::int[], $4::text[], $5::text[], $6::bigint[])`,
        [rows.map((i) => `cp_${i}`), rows.map((i) => `world_${i % 300}`), rows.map(() => 1), rows.map(() => seedProject.id), rows.map(manifest), rows.map(() => Date.now())]);
    } finally { await pool.end(); }
  }
  // As a boot does (a release with write-time checkpoint columns fills them for rows saved before it).
  const migrate = (store as unknown as { migrateCheckpointDelta?: () => Promise<void> }).migrateCheckpointDelta;
  if (migrate) await migrate.call(store);
  const caps = DEFAULT_AUTHORIZATION_PROFILES.find((profile) => profile.id === 'maintainer')!.capabilities as string[];

  const project = async (name: string) => {
    const made = await store.createProject(name);
    await storageLocations.ensureManaged(made.organizationId!);
    return { id: made.id, token: (await tokens.mintPrincipal('user:alice', caps, made.id)).token };
  };
  const change = async (p: { id: string; token: string }, changes: unknown[]) => {
    const started = performance.now();
    const response = await fetch(`${server.url}/api/projects/${p.id}/files/changes`, { method: 'POST',
      headers: { authorization: `Bearer ${p.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ changes }) });
    const body = await response.json() as { versions?: Record<string, string>; error?: string };
    const ms = performance.now() - started;
    if (response.status !== 200) throw new Error(`files/changes ${response.status}: ${body.error}`);
    return { ms, body, steps: parseServerTiming(response.headers.get('server-timing')) };
  };
  const text = (size: number, seed: number) => {
    const line = `line ${seed} ${crypto.randomBytes(8).toString('hex')} lorem ipsum dolor sit amet\n`;
    return line.repeat(Math.ceil(size / line.length)).slice(0, size);
  };
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  // 1. The first write in a new project: makes its data resource (top level).
  const first: Sample[] = [];
  for (let i = 0; i < Number(values.first); i++) {
    const p = await project(`first ${i}`);
    const done = await change(p, [{ op: 'write', path: 'notes.md', text: text(800, i), expect: null }]);
    first.push({ ms: done.ms, size: 800, steps: done.steps });
    console.log(`first #${i}: ${done.ms.toFixed(0)} ms`);
  }
  // 2. Edits in a project whose data holds a few hundred files in a few folders.
  const p = await project('edits');
  const seedFiles = Number(values.seed);
  for (let at = 0; at < seedFiles; at += 100)
    await change(p, Array.from({ length: Math.min(100, seedFiles - at) }, (_, i) => ({ op: 'write', path: `docs/${(at + i) % 7}/file-${at + i}.md`, text: text(2000, at + i) })));
  const created = await change(p, [{ op: 'write', path: 'docs/3/todo.md', text: text(sizes[0]!, -1), expect: null }]);
  let version = created.body.versions?.['docs/3/todo.md'];
  const edits: Sample[] = [];
  for (let i = 0; i < runs; i++) {
    const size = sizes[i % sizes.length]!;
    const done = await change(p, [{ op: 'write', path: 'docs/3/todo.md', text: text(size, i), expect: version ?? null }]);
    version = done.body.versions?.['docs/3/todo.md'];
    edits.push({ ms: done.ms, size, steps: done.steps });
    if (i % 10 === 9) console.log(`edit ${i + 1}/${runs}: ${done.ms.toFixed(0)} ms`);
    await wait(Number(values.gap));
  }
  // 3. New small files (a console "New file", expect null), one at a time.
  const news: Sample[] = [];
  for (let i = 0; i < Math.max(10, Math.floor(runs / 3)); i++) {
    const done = await change(p, [{ op: 'write', path: `docs/${i % 7}/new-${i}.txt`, text: text(sizes[i % sizes.length]!, i), expect: null }]);
    news.push({ ms: done.ms, size: sizes[i % sizes.length]!, steps: done.steps });
    await wait(Number(values.gap));
  }
  const result = { label: values.label, at: new Date().toISOString(), rttMs: rtt, jitterMs: jitter, sizes, database: await serverVersion(),
    host: { cpus: os.cpus().length, memoryGb: Math.round(os.totalmem() / 2 ** 30) },
    first: summarize(first), edit: summarize(edits), new: summarize(news) };
  const out = values.out ?? `benchmarks/results/files-save-${values.label}.json`;
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
  for (const scenario of ['first', 'edit', 'new'] as const) {
    const s = result[scenario];
    console.log(`\n${scenario}: n=${s.n} client p50 ${s.client.p50} ms p95 ${s.client.p95} ms`);
    for (const [name, step] of Object.entries(s.steps).sort((a, b) => b[1].p50 - a[1].p50))
      console.log(`  ${name.padEnd(28)} p50 ${String(step.p50).padStart(7)}  p95 ${String(step.p95).padStart(7)}  ×${step.count}  ${step.share}%`);
  }
  console.log(`\nwrote ${out}`);
  await server.close();
  await store.close();
  process.exit(0);
}

await main();
