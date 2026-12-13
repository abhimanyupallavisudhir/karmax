#!/usr/bin/env -S npx tsx
// Resumable uploads into data, end to end over HTTP (wiki features/project-files
// § Resumable uploads; planned/files-drive B1b): a gateway in its own process
// (scripts/bench-files-resumable-server.ts, so its memory is measured alone),
// this process the client, bytes generated as they are sent (AES-CTR of a seed:
// no source file on disk).
//   small10k   a 10 KB file: one request (+ the change) against tus (create, one part, the change), 20 each
//   upload2g   a 2 GiB file in parts sized to ~20 s each (as the console does), written, read back and checked
//   upload10g  the same, 10 GiB
//   resume50   a 2 GiB file sent as one part, the connection cut at 50 %: what the server kept, then resumed from there
//   staged2g   the alternative not taken: parts staged as objects, then chunked into the repository at completion
// Each reports the server's peak RSS (sampled every 100 ms) and the most its temporary folder held.
//
//   npx tsx scripts/bench-files-resumable-upload.ts --dir DIR [--only small10k,upload2g,…] [--out FILE]
//
// DIR/home is the installation (made fresh, or the pramana-shaped corpus that
// scripts/bench-files-drive-writer.ts builds there). Writes benchmarks/results/files-drive-b1b[-<label>].json.
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { dir: { type: 'string' }, only: { type: 'string' }, out: { type: 'string' }, label: { type: 'string' },
  verify: { type: 'string', default: '1' },
  // Another checkout to run the server from (to compare two versions of the server with the same client).
  src: { type: 'string' } } });
if (!values.dir) throw new Error('usage: bench-files-resumable-upload.ts --dir DIR [--only …] [--label name]');
const dir = path.resolve(values.dir);
const tmp = path.join(dir, 'server-tmp');
fs.mkdirSync(tmp, { recursive: true });
const MiB = 1024 * 1024, GiB = 1024 * MiB;
const log = (line: string) => console.error(`[${new Date().toISOString().slice(11, 19)}] ${line}`);
const only = values.only ? new Set(values.only.split(',')) : undefined;
const wanted = (name: string) => !only || only.has(name);

// ── the server, and what it holds ──────────────────────────────────────────
interface Server { child: ChildProcess; url: string; projectId: string; token: string; files: string; objects: string }
async function startServer(): Promise<Server> {
  const root = values.src ? path.resolve(values.src) : path.join(import.meta.dirname, '..');
  const child = spawn(process.execPath, ['--import', 'tsx', path.join(root, 'scripts', 'bench-files-resumable-server.ts'), '--dir', dir],
    { cwd: root, env: { ...process.env, TMPDIR: tmp, KARMAX_HOME: path.join(dir, 'karmax-home') }, stdio: ['ignore', 'pipe', 'inherit'] });
  const line = await new Promise<string>((resolve, reject) => {
    let out = '';
    child.stdout!.on('data', (data) => { out += data; const at = out.indexOf('\n'); if (at >= 0) resolve(out.slice(0, at)); });
    child.on('exit', (code) => reject(new Error(`server exited ${code}`)));
  });
  return { child, ...JSON.parse(line) };
}
function rssOf(pid: number): number {
  try { return Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] ?? 0) * 1024; } catch { return 0; }
}
function bytesUnder(root: string, skip?: RegExp): number {
  let total = 0;
  const walk = (at: string) => { for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
    if (skip?.test(entry.name)) continue;
    const full = path.join(at, entry.name);
    try { if (entry.isDirectory()) walk(full); else total += fs.statSync(full).size; } catch { /* went meanwhile */ }
  } };
  try { walk(root); } catch { /* none */ }
  return total;
}
/** tsx's own compile cache, there from the server's start: not the uploads'. */
const TSX_CACHE = /^tsx-/;
/** Peak server RSS and temporary bytes while `work` runs. */
async function watched<T>(server: Server, work: () => Promise<T>): Promise<{ value: T; peakRss: number; baseRss: number; peakTmp: number; ms: number }> {
  const baseRss = rssOf(server.child.pid!);
  let peakRss = baseRss, peakTmp = bytesUnder(tmp, TSX_CACHE);
  const rss = setInterval(() => { peakRss = Math.max(peakRss, rssOf(server.child.pid!)); }, 100);
  const temp = setInterval(() => { peakTmp = Math.max(peakTmp, bytesUnder(tmp, TSX_CACHE)); }, 500);
  const started = performance.now();
  try { const value = await work(); return { value, peakRss, baseRss, peakTmp, ms: performance.now() - started }; }
  finally { clearInterval(rss); clearInterval(temp); }
}

// ── bytes, generated: AES-256-CTR of zeros under a key from the seed, seekable ──
function bytesAt(seed: string, offset: number, length: number): AsyncGenerator<Buffer> {
  const key = crypto.createHash('sha256').update(seed).digest();
  return (async function* () {
    const aligned = offset - (offset % 16);
    const iv = Buffer.alloc(16);
    iv.writeBigUInt64BE(BigInt(aligned / 16), 8);
    const cipher = crypto.createCipheriv('aes-256-ctr', key, iv);
    let skip = offset - aligned, left = length;
    const zeros = Buffer.alloc(4 * MiB);
    while (left > 0) {
      let piece = cipher.update(zeros.subarray(0, Math.min(zeros.length, left + skip)));
      if (skip) { piece = piece.subarray(skip); skip = 0; }
      left -= piece.length;
      yield piece;
    }
  })();
}
async function digestOf(seed: string, size: number): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const piece of bytesAt(seed, 0, size)) hash.update(piece);
  return hash.digest('hex');
}

// ── the API ──────────────────────────────────────────────────────────────────
function call(server: Server, method: string, route: string, headers: Record<string, string>, body?: AsyncIterable<Buffer> | Buffer,
  options: { cutAfter?: number } = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(route, server.url);
    const request = http.request({ hostname: url.hostname, port: url.port, path: url.pathname + url.search, method,
      headers: { authorization: `Bearer ${server.token}`, ...headers } }, (response) => {
      let text = '';
      response.on('data', (data) => { text += data; });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, text }));
    });
    request.on('error', (error) => options.cutAfter !== undefined ? resolve({ status: 0, headers: {}, text: String(error) }) : reject(error));
    void (async () => {
      if (Buffer.isBuffer(body)) { request.end(body); return; }
      let sent = 0;
      if (body) for await (const piece of body) {
        if (options.cutAfter !== undefined && sent + piece.length >= options.cutAfter) {
          request.write(piece.subarray(0, options.cutAfter - sent));
          await new Promise((done) => setTimeout(done, 200));
          request.destroy();
          resolve({ status: 0, headers: {}, text: 'cut' });
          return;
        }
        sent += piece.length;
        if (!request.write(piece)) await new Promise((done) => request.once('drain', done));
      }
      request.end();
    })().catch(reject);
  });
}
const tus = { 'tus-resumable': '1.0.0' };
const meta = (fields: Record<string, string>) => Object.entries(fields).map(([key, value]) => `${key} ${Buffer.from(value).toString('base64')}`).join(',');
async function create(server: Server, size: number, where: string): Promise<string> {
  const made = await call(server, 'POST', `/api/projects/${server.projectId}/files/uploads`, { ...tus, 'upload-length': String(size), 'upload-metadata': meta({ path: where }) });
  if (made.status !== 201) throw new Error(`create: ${made.status} ${made.text}`);
  return made.headers.location!;
}
async function offsetOf(server: Server, location: string): Promise<number> {
  const head = await call(server, 'HEAD', location, tus);
  return Number(head.headers['upload-offset']);
}
async function patch(server: Server, location: string, seed: string, at: number, length: number, cutAfter?: number) {
  return call(server, 'PATCH', location, { ...tus, 'content-type': 'application/offset+octet-stream', 'upload-offset': String(at), 'content-length': String(length) },
    bytesAt(seed, at, length), cutAfter !== undefined ? { cutAfter } : {});
}
async function write(server: Server, changes: unknown[]) {
  const done = await call(server, 'POST', `/api/projects/${server.projectId}/files/changes`, { 'content-type': 'application/json' }, Buffer.from(JSON.stringify({ changes })));
  if (done.status !== 200) throw new Error(`changes: ${done.status} ${done.text}`);
}
async function readBack(server: Server, where: string): Promise<string> {
  const url = new URL(`/api/projects/${server.projectId}/files/raw?path=${encodeURIComponent(where)}`, server.url);
  const hash = crypto.createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    http.get(url, { headers: { authorization: `Bearer ${server.token}` } }, (response) => {
      if (response.statusCode !== 200) reject(new Error(`read ${response.statusCode}`));
      response.on('data', (data) => hash.update(data));
      response.on('end', () => resolve());
    }).on('error', reject);
  });
  return hash.digest('hex');
}
/** A file sent as the console sends it: parts lasting ~20 s at the last part's rate, 8 MiB to 1 GiB. */
async function sendInParts(server: Server, location: string, seed: string, size: number): Promise<{ parts: number; partMs: number[] }> {
  let at = await offsetOf(server, location), part = 8 * MiB, parts = 0;
  const partMs: number[] = [];
  while (at < size) {
    const length = Math.min(part, size - at);
    const started = performance.now();
    const sent = await patch(server, location, seed, at, length);
    if (sent.status !== 204) throw new Error(`part: ${sent.status} ${sent.text}`);
    const ms = performance.now() - started;
    partMs.push(ms);
    at = Number(sent.headers['upload-offset']);
    part = Math.max(8 * MiB, Math.min(GiB, Math.round(length / Math.max(ms, 50) * 1000 * 20 / MiB) * MiB));
    parts++;
  }
  return { parts, partMs };
}
const stats = (list: number[]) => { const sorted = [...list].sort((a, b) => a - b); return { median: sorted[Math.floor(sorted.length / 2)]!, p90: sorted[Math.floor(sorted.length * 0.9)]!, min: sorted[0]!, max: sorted.at(-1)! }; };
const round = (value: number, digits = 1) => Number(value.toFixed(digits));

// ── the measures ─────────────────────────────────────────────────────────────
const results: Record<string, unknown> = {};
const server = await startServer();
log(`server ${server.child.pid} at ${server.url}; data at ${server.files}`);
try {
  if (wanted('small10k')) {
    const oneRequest: number[] = [], resumable: number[] = [];
    for (let run = 0; run < 22; run++) {
      const bytes = crypto.randomBytes(10 * 1024);
      let started = performance.now();
      const staged = await call(server, 'POST', `/api/projects/${server.projectId}/files/uploads`, { 'content-type': 'application/octet-stream' }, bytes);
      await write(server, [{ op: 'write', path: `${server.files}/small/one-${run}-${Date.now()}.bin`, upload: JSON.parse(staged.text).upload }]);
      if (run >= 2) oneRequest.push(performance.now() - started);
      started = performance.now();
      const where = `${server.files}/small/tus-${run}-${Date.now()}.bin`;
      const location = await create(server, bytes.length, where);
      const sent = await call(server, 'PATCH', location, { ...tus, 'content-type': 'application/offset+octet-stream', 'upload-offset': '0' }, bytes);
      if (sent.status !== 204) throw new Error(`small part: ${sent.status}`);
      await write(server, [{ op: 'write', path: where, upload: decodeURIComponent(location.split('/').pop()!) }]);
      if (run >= 2) resumable.push(performance.now() - started);
    }
    results.small10k = { oneRequestMs: stats(oneRequest), resumableMs: stats(resumable), runs: oneRequest.length,
      note: 'warm (2 runs dropped); one request = POST uploads + POST changes; resumable = POST (create) + PATCH + POST changes' };
    log(`small10k: one request ${round(stats(oneRequest).median)} ms, resumable ${round(stats(resumable).median)} ms (medians)`);
  }
  for (const [name, size] of [['upload2g', 2 * GiB], ['upload10g', 10 * GiB]] as const) {
    if (!wanted(name)) continue;
    const seed = `${name}-${Date.now()}`;
    const where = `${server.files}/big/${name}.bin`;
    const storedBefore = bytesUnder(server.objects);
    const run = await watched(server, async () => {
      const createStarted = performance.now();
      const location = await create(server, size, where);
      const createMs = performance.now() - createStarted;
      const sendStarted = performance.now();
      const sent = await sendInParts(server, location, seed, size);
      const sendMs = performance.now() - sendStarted;
      const writeStarted = performance.now();
      await write(server, [{ op: 'write', path: where, upload: decodeURIComponent(location.split('/').pop()!) }]);
      return { createMs, sendMs, writeMs: performance.now() - writeStarted, ...sent };
    });
    const stored = bytesUnder(server.objects) - storedBefore;
    let verified: boolean | undefined;
    if (values.verify === '1') verified = await readBack(server, where) === await digestOf(seed, size);
    results[name] = { bytes: size, createMs: round(run.value.createMs), sendS: round(run.value.sendMs / 1000, 2), writeMs: round(run.value.writeMs),
      totalS: round(run.ms / 1000, 2), throughputMiBs: round(size / MiB / (run.ms / 1000)), parts: run.value.parts,
      partS: run.value.partMs.map((ms) => round(ms / 1000, 2)), serverRssBaseMB: round(run.baseRss / 1e6), serverRssPeakMB: round(run.peakRss / 1e6),
      tempPeakBytes: run.peakTmp, storedBytes: stored, readBackSha256Matches: verified };
    log(`${name}: ${JSON.stringify(results[name])}`);
  }
  if (wanted('parts1m')) {
    // What one part costs beyond its bytes (the lock, the index, the anchor): 64 parts of 1 MiB, one after another.
    const size = 64 * MiB, seed = `parts-${Date.now()}`, where = `${server.files}/big/parts.bin`;
    const location = await create(server, size, where);
    const partMs: number[] = [];
    const snapshotsBefore = bytesUnder(path.join(server.objects));
    for (let at = 0; at < size; at += MiB) {
      const started = performance.now();
      const sent = await patch(server, location, seed, at, MiB);
      if (sent.status !== 204) throw new Error(`part: ${sent.status} ${sent.text}`);
      partMs.push(performance.now() - started);
    }
    const grown = bytesUnder(path.join(server.objects)) - snapshotsBefore;
    await write(server, [{ op: 'write', path: where, upload: decodeURIComponent(location.split('/').pop()!) }]);
    results.parts1m = { parts: partMs.length, partMs: stats(partMs.slice(2)), storedBytes: grown,
      note: '1 MiB parts of a 64 MiB upload, sequential; stored = what the repository grew by while they arrived (data, trees, anchors, index)' };
    log(`parts1m: ${JSON.stringify(results.parts1m)}`);
  }
  if (wanted('resume50')) {
    const size = 2 * GiB, seed = `resume-${Date.now()}`, where = `${server.files}/big/resume.bin`;
    const run = await watched(server, async () => {
      const location = await create(server, size, where);
      const started = performance.now();
      await patch(server, location, seed, 0, size, size / 2);
      const cutMs = performance.now() - started;
      // What the server kept, once it noticed.
      let kept = 0;
      const asked = performance.now();
      for (;;) {
        kept = await offsetOf(server, location);
        const probe = await call(server, 'PATCH', location, { ...tus, 'content-type': 'application/offset+octet-stream', 'upload-offset': String(kept), 'content-length': '0' }, Buffer.alloc(0));
        if (kept > 0 && probe.status === 204) break;
        await new Promise((done) => setTimeout(done, 20));
      }
      const settledMs = performance.now() - asked;
      const resumeStarted = performance.now();
      const sent = await sendInParts(server, location, seed, size);
      const resumeMs = performance.now() - resumeStarted;
      await write(server, [{ op: 'write', path: where, upload: decodeURIComponent(location.split('/').pop()!) }]);
      return { cutMs, kept, settledMs, resumeMs, parts: sent.parts };
    });
    const verified = await readBack(server, where) === await digestOf(seed, size);
    results.resume50 = { bytes: size, cutAtBytes: size / 2, keptBytes: run.value.kept, lostBytes: size / 2 - run.value.kept,
      offsetSettledMs: round(run.value.settledMs), firstHalfS: round(run.value.cutMs / 1000, 2), resumeS: round(run.value.resumeMs / 1000, 2),
      totalS: round(run.ms / 1000, 2), serverRssPeakMB: round(run.peakRss / 1e6), tempPeakBytes: run.peakTmp, readBackSha256Matches: verified };
    log(`resume50: ${JSON.stringify(results.resume50)}`);
  }
} finally {
  server.child.kill('SIGTERM');
}

if (wanted('staged2g')) {
  // The alternative: parts staged as objects (here the same local store), then the whole file
  // read back and chunked into the repository when it completes (what B1's writer does with a stream).
  const { LocalObjectStore } = await import('../src/store/objects.js');
  const { Store } = await import('../src/store/db.js');
  const { Vault } = await import('../src/autonomy/vault.js');
  const { CredentialBroker } = await import('../src/autonomy/broker.js');
  const { WorldRegistry } = await import('../src/world/registry.js');
  const { ObjectSnapshotEngine, ProjectResourceService } = await import('../src/world/resources.js');
  process.env.KARMAX_RESTIC_NATIVE = '1';
  const scratch = fs.mkdtempSync(path.join(dir, 'staged-'));
  try {
    const store = await Store.create(path.join(scratch, 'karmax.db'));
    const broker = new CredentialBroker(new Vault(path.join(scratch, 'vault')));
    const objects = new LocalObjectStore(path.join(scratch, 'objects'));
    const resources = new ProjectResourceService(store, new WorldRegistry(), new ObjectSnapshotEngine(objects, broker), broker, undefined, undefined, { objects });
    const project = await store.createProject('staged');
    const attachment = await store.createResourceAttachment({ organizationId: project.organizationId!, projectId: project.id, name: 'd', driver: 'volume@1',
      target: { kind: 'path', path: 'd' }, access: 'write', isolation: 'fork', source: {}, credentialHandles: [], publish: 'review' });
    await resources.importFiles(attachment.id, [{ path: 'README', data: Buffer.from('x') }]);
    const size = 2 * GiB, seed = `staged-${Date.now()}`, part = 64 * MiB;
    const rssBefore = process.memoryUsage().rss;
    let peak = rssBefore;
    const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 100);
    const stageStarted = performance.now();
    for (let at = 0; at < size; at += part) {
      const pieces: Buffer[] = [];
      for await (const piece of bytesAt(seed, at, part)) pieces.push(piece);
      await objects.put(`uploads/bench/${String(at / part).padStart(6, '0')}`, Buffer.concat(pieces));
    }
    const stageMs = performance.now() - stageStarted;
    const stagedBytes = bytesUnder(path.join(scratch, 'objects', 'uploads'));
    const completeStarted = performance.now();
    await resources.changeFiles(attachment.id, [{ op: 'write', path: 'big.bin', source: async function* () {
      for (let at = 0; at < size; at += part) yield await objects.get(`uploads/bench/${String(at / part).padStart(6, '0')}`);
    } }], { actor: 'user:bench', via: 'files' });
    const completeMs = performance.now() - completeStarted;
    const peakStored = bytesUnder(path.join(scratch, 'objects'));
    clearInterval(sampler);
    results.staged2g = { bytes: size, stageS: round(stageMs / 1000, 2), completeS: round(completeMs / 1000, 2), totalS: round((stageMs + completeMs) / 1000, 2),
      stagedBytes, storedAtCompletionBytes: peakStored, rssPeakMB: round(peak / 1e6),
      note: 'in-process; the completion is B1\'s writer reading the staged objects back; the staged objects would then be deleted' };
    log(`staged2g: ${JSON.stringify(results.staged2g)}`);
    await store.close();
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}

const out = values.out ?? path.join(import.meta.dirname, '..', 'benchmarks', 'results', `files-drive-b1b${values.label ? `-${values.label}` : ''}.json`);
const previous = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : {};
fs.writeFileSync(out, `${JSON.stringify({ ...previous, machine: { cpus: os.cpus().length, cpu: os.cpus()[0]?.model, memoryGB: round(os.totalmem() / 1e9), node: process.version },
  at: new Date().toISOString(), dir, results: { ...previous.results, ...results } }, null, 2)}\n`);
log(`wrote ${out}`);
