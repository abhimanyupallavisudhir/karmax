#!/usr/bin/env -S npx tsx
// WebDAV over Files, measured against Files' own API on the same server (wiki
// features/project-files § WebDAV; planned/files-drive P4-1). The gateway runs
// in its own process (scripts/bench-files-resumable-server.ts, so its memory is
// measured alone) over the installation scripts/bench-files-drive-writer.ts
// builds (--build-only: the pramana-shaped corpus as the data `raw_data`).
//   propfind100k  PROPFIND depth 1 of the 100,000-file folder: time to first byte, total, bytes, server memory
//                 — against GET …/files?path= (Files' listing, one JSON answer)
//   range5g       1 MiB at the end of the 5 GiB file — WebDAV GET with Range against GET …/files/raw with Range
//   put2g         a 2 GiB PUT (one request, Content-Length) — against Files' resumable upload of the same bytes
//                 (create, the same parts the console sends, the change); server memory and temporary disk for both
//   put10k        a 10 KB PUT — against Files' one-request upload + change
// Bytes are generated as they are sent (AES-CTR of a seed: no source file on disk).
//
//   npx tsx scripts/bench-webdav.ts --dir DIR [--only propfind100k,…] [--out FILE]
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { projectFolder } from '../src/domain/dav.js';

const { values } = parseArgs({ options: { dir: { type: 'string' }, only: { type: 'string' }, out: { type: 'string' },
  // The big PUT's size, and whether to time Files' resumable upload beside it.
  'put-gib': { type: 'string', default: '2' }, 'webdav-only': { type: 'boolean', default: false } } });
if (!values.dir) throw new Error('usage: bench-webdav.ts --dir DIR [--only …] [--out FILE]');
const dir = path.resolve(values.dir);
const tmp = path.join(dir, 'server-tmp');
fs.mkdirSync(tmp, { recursive: true });
const MiB = 1024 * 1024, GiB = 1024 * MiB;
const log = (line: string) => console.error(`[${new Date().toISOString().slice(11, 19)}] ${line}`);
const only = values.only ? new Set(values.only.split(',')) : undefined;
const wanted = (name: string) => !only || only.has(name);
const round = (value: number, digits = 1) => Number(value.toFixed(digits));
const stats = (list: number[]) => { const sorted = [...list].sort((a, b) => a - b); return { median: round(sorted[Math.floor(sorted.length / 2)]!), p90: round(sorted[Math.floor(sorted.length * 0.9)]!), min: round(sorted[0]!), max: round(sorted.at(-1)!) }; };

interface Server { child: ChildProcess; url: string; projectId: string; token: string; files: string; objects: string; dav: string }
async function startServer(): Promise<Server> {
  const root = path.join(import.meta.dirname, '..');
  const child = spawn(process.execPath, ['--import', 'tsx', path.join(root, 'scripts', 'bench-files-resumable-server.ts'), '--dir', dir],
    { cwd: root, env: { ...process.env, TMPDIR: tmp, KARMAX_HOME: path.join(dir, 'karmax-home') }, stdio: ['ignore', 'pipe', 'inherit'] });
  const line = await new Promise<string>((resolve, reject) => {
    let out = '';
    child.stdout!.on('data', (data) => { out += data; const at = out.indexOf('\n'); if (at >= 0) resolve(out.slice(0, at)); });
    child.on('exit', (code) => reject(new Error(`server exited ${code}`)));
  });
  const info = JSON.parse(line) as Omit<Server, 'child' | 'dav'>;
  const auth = { authorization: `Bearer ${info.token}` };
  const organization = (await (await fetch(`${info.url}/api/organizations`, { headers: auth })).json() as any[])[0];
  const project = (await (await fetch(`${info.url}/api/projects`, { headers: auth })).json() as any[]).find((one) => one.id === info.projectId);
  return { child, ...info, dav: `/dav/${organization.slug}/${projectFolder(project.name)}` };
}
function rssOf(pid: number): number {
  try { return Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] ?? 0) * 1024; } catch { return 0; }
}
function bytesUnder(root: string): number {
  let total = 0;
  const walk = (at: string) => { for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
    if (entry.name.startsWith('tsx-')) continue;
    const full = path.join(at, entry.name);
    try { if (entry.isDirectory()) walk(full); else total += fs.statSync(full).size; } catch { /* went meanwhile */ }
  } };
  try { walk(root); } catch { /* none */ }
  return total;
}
async function watched<T>(server: Server, work: () => Promise<T>): Promise<{ value: T; peakRss: number; baseRss: number; peakTmp: number; ms: number }> {
  const baseRss = rssOf(server.child.pid!);
  let peakRss = baseRss, peakTmp = bytesUnder(tmp);
  const rss = setInterval(() => { peakRss = Math.max(peakRss, rssOf(server.child.pid!)); }, 50);
  const temp = setInterval(() => { peakTmp = Math.max(peakTmp, bytesUnder(tmp)); }, 500);
  const started = performance.now();
  try { const value = await work(); return { value, peakRss, baseRss, peakTmp, ms: performance.now() - started }; }
  finally { clearInterval(rss); clearInterval(temp); }
}
function bytesAt(seed: string, offset: number, length: number): AsyncGenerator<Buffer> {
  const key = crypto.createHash('sha256').update(seed).digest();
  return (async function* () {
    const iv = Buffer.alloc(16);
    iv.writeBigUInt64BE(BigInt(offset / 16), 8);
    const cipher = crypto.createCipheriv('aes-256-ctr', key, iv);
    let left = length;
    const zeros = Buffer.alloc(4 * MiB);
    while (left > 0) { const piece = cipher.update(zeros.subarray(0, Math.min(zeros.length, left))); left -= piece.length; yield piece; }
  })();
}

/** One request: status, headers, time to its first byte and to its end, bytes received. */
function call(server: Server, method: string, route: string, headers: Record<string, string>, body?: AsyncIterable<Buffer> | Buffer)
  : Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; firstByteMs: number; ms: number; bytes: number }> {
  return new Promise((resolve, reject) => {
    const url = new URL(route, server.url);
    const started = performance.now();
    let firstByteMs = 0, bytes = 0;
    const chunks: Buffer[] = [];
    const request = http.request({ hostname: url.hostname, port: url.port, path: url.pathname + url.search, method,
      headers: { authorization: `Bearer ${server.token}`, ...headers } }, (response) => {
      response.on('data', (data: Buffer) => { if (!bytes) firstByteMs = performance.now() - started; bytes += data.length; if (chunks.length < 64) chunks.push(data); });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, text: Buffer.concat(chunks).toString('utf8').slice(0, 4096),
        firstByteMs, ms: performance.now() - started, bytes }));
    });
    request.on('error', reject);
    void (async () => {
      if (Buffer.isBuffer(body)) { request.end(body); return; }
      if (body) for await (const piece of body) if (!request.write(piece)) await new Promise((done) => request.once('drain', done));
      request.end();
    })().catch(reject);
  });
}
const encoded = (where: string) => where.split('/').map(encodeURIComponent).join('/');

const results: Record<string, unknown> = { date: new Date().toISOString().slice(0, 10), machine: `${process.arch}, ${(await import('node:os')).cpus().length} vCPU, Node ${process.version}` };
const server = await startServer();
log(`server ${server.child.pid} at ${server.url}; WebDAV ${server.dav}`);
try {
  if (wanted('propfind100k')) {
    const folder = `${server.files}/flat`;
    const runs: Record<string, unknown[]> = { webdav: [], files: [] };
    for (let run = 0; run < 4; run++) {
      const dav = await watched(server, () => call(server, 'PROPFIND', `${server.dav}/${encoded(folder)}/`, { depth: '1', 'content-type': 'application/xml' },
        Buffer.from('<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:allprop/></D:propfind>')));
      if (dav.value.status !== 207) throw new Error(`PROPFIND ${dav.value.status} ${dav.value.text}`);
      const responses = (dav.value.text.match(/<D:response>/g) ?? []).length;
      runs.webdav!.push({ firstByteMs: round(dav.value.firstByteMs), totalMs: round(dav.value.ms), bytes: dav.value.bytes, serverRssPeakMB: round(dav.peakRss / 1e6), serverRssBaseMB: round(dav.baseRss / 1e6), firstChunkResponses: responses });
      const files = await watched(server, () => call(server, 'GET', `/api/projects/${server.projectId}/files?path=${encodeURIComponent(folder)}`, {}));
      if (files.value.status !== 200) throw new Error(`files ${files.value.status}`);
      runs.files!.push({ firstByteMs: round(files.value.firstByteMs), totalMs: round(files.value.ms), bytes: files.value.bytes, serverRssPeakMB: round(files.peakRss / 1e6), serverRssBaseMB: round(files.baseRss / 1e6) });
      log(`propfind100k run ${run}: ${JSON.stringify(runs.webdav!.at(-1))} / files ${JSON.stringify(runs.files!.at(-1))}`);
    }
    results.propfind100k = { folder, entries: 100_000, note: 'run 0 cold (a new server: index and trees not loaded), then warm; WebDAV writes each page of 5,000 entries as it reads it', ...runs };
  }
  if (wanted('range5g')) {
    const file = `${server.files}/media/video-5g.bin`;
    const size = Number((await call(server, 'HEAD', `${server.dav}/${encoded(file)}`, {})).headers['content-length']);
    const range = { range: `bytes=${size - MiB}-${size - 1}` };
    const out: Record<string, unknown[]> = { webdav: [], files: [] };
    for (let run = 0; run < 5; run++) {
      const dav = await call(server, 'GET', `${server.dav}/${encoded(file)}`, range);
      const api = await call(server, 'GET', `/api/projects/${server.projectId}/files/raw?path=${encodeURIComponent(file)}`, range);
      if (dav.status !== 206 || api.status !== 206 || dav.bytes !== MiB || api.bytes !== MiB) throw new Error(`range ${dav.status}/${api.status} ${dav.bytes}/${api.bytes}`);
      out.webdav!.push(round(dav.ms)); out.files!.push(round(api.ms));
    }
    results.range5g = { file, bytes: size, rangeBytes: MiB, webdavMs: out.webdav, filesMs: out.files, note: 'the first pair after a new server loads the index; then warm' };
    log(`range5g: ${JSON.stringify(results.range5g)}`);
  }
  // WebDAV makes no folders on a PUT's way (RFC 4918: 409): the folders the PUTs go into first.
  for (const folder of ['big', 'small']) await call(server, 'MKCOL', `${server.dav}/${encoded(`${server.files}/${folder}`)}`, {});
  if (wanted('put2g')) {
    const size = Number(values['put-gib']) * GiB;
    const dav = await watched(server, async () => {
      const where = `${server.files}/big/webdav-2g-${Date.now()}.bin`;
      const answer = await call(server, 'PUT', `${server.dav}/${encoded(where)}`, { 'content-length': String(size), 'content-type': 'application/octet-stream' },
        bytesAt(`dav-${Date.now()}`, 0, size));
      if (answer.status !== 201) throw new Error(`PUT ${answer.status} ${answer.text}`);
      return answer;
    });
    const tus = { 'tus-resumable': '1.0.0' };
    const files = values['webdav-only'] ? undefined : await watched(server, async () => {
      const where = `${server.files}/big/files-2g-${Date.now()}.bin`;
      const made = await call(server, 'POST', `/api/projects/${server.projectId}/files/uploads`, { ...tus, 'upload-length': String(size),
        'upload-metadata': `path ${Buffer.from(where).toString('base64')}` });
      if (made.status !== 201) throw new Error(`create ${made.status}`);
      const location = made.headers.location!;
      const seed = `files-${Date.now()}`;
      // The console's parts: 8 MiB, then sized to last ~20 s.
      let at = 0, part = 8 * MiB;
      while (at < size) {
        const length = Math.min(part, size - at);
        const started = performance.now();
        const sent = await call(server, 'PATCH', location, { ...tus, 'content-type': 'application/offset+octet-stream', 'upload-offset': String(at), 'content-length': String(length) }, bytesAt(seed, at, length));
        if (sent.status !== 204) throw new Error(`part ${sent.status}`);
        at = Number(sent.headers['upload-offset']);
        part = Math.max(8 * MiB, Math.min(GiB, Math.round(length / Math.max(performance.now() - started, 50) * 1000 * 20 / MiB) * MiB));
      }
      const done = await call(server, 'POST', `/api/projects/${server.projectId}/files/changes`, { 'content-type': 'application/json' },
        Buffer.from(JSON.stringify({ changes: [{ op: 'write', path: where, upload: decodeURIComponent(location.split('/').pop()!) }] })));
      if (done.status !== 200) throw new Error(`changes ${done.status}`);
    });
    const shape = (run: { ms: number; baseRss: number; peakRss: number; peakTmp: number }) => ({ totalS: round(run.ms / 1000, 2), throughputMiBs: round(size / MiB / (run.ms / 1000)),
      serverRssBaseMB: round(run.baseRss / 1e6), serverRssPeakMB: round(run.peakRss / 1e6), serverRssGrowthMB: round((run.peakRss - run.baseRss) / 1e6), tempPeakBytes: run.peakTmp });
    results[size === 2 * GiB ? 'put2g' : `put${values['put-gib']}g`] = { bytes: size, webdav: shape(dav), ...(files ? { filesResumable: shape(files) } : {}) };
    log(`put: ${JSON.stringify(results[size === 2 * GiB ? 'put2g' : `put${values['put-gib']}g`])}`);
  }
  if (wanted('put10k')) {
    const dav: number[] = [], files: number[] = [];
    for (let run = 0; run < 22; run++) {
      const bytes = crypto.randomBytes(10 * 1024);
      const put = await call(server, 'PUT', `${server.dav}/${encoded(`${server.files}/small/dav-${run}-${Date.now()}.bin`)}`, { 'content-length': String(bytes.length) }, bytes);
      if (put.status !== 201) throw new Error(`PUT ${put.status} ${put.text}`);
      if (run >= 2) dav.push(put.ms);
      const started = performance.now();
      const staged = await call(server, 'POST', `/api/projects/${server.projectId}/files/uploads`, { 'content-type': 'application/octet-stream' }, bytes);
      const written = await call(server, 'POST', `/api/projects/${server.projectId}/files/changes`, { 'content-type': 'application/json' },
        Buffer.from(JSON.stringify({ changes: [{ op: 'write', path: `${server.files}/small/files-${run}-${Date.now()}.bin`, upload: JSON.parse(staged.text).upload }] })));
      if (written.status !== 200) throw new Error(`changes ${written.status}`);
      if (run >= 2) files.push(performance.now() - started);
    }
    results.put10k = { webdavMs: stats(dav), filesMs: stats(files), runs: dav.length,
      note: 'warm (2 runs dropped); WebDAV PUT = its stats (the file, its folder) + Files\' upload + change; Files = POST uploads + POST changes' };
    log(`put10k: ${JSON.stringify(results.put10k)}`);
  }
} finally {
  server.child.kill('SIGTERM');
}
const out = values.out ?? path.join(import.meta.dirname, '..', 'benchmarks', 'results', `webdav-${results.date}.json`);
fs.writeFileSync(out, `${JSON.stringify(results, null, 2)}\n`);
log(`wrote ${out}`);
