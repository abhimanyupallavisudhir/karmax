/** The Files round trip against a real hosted tavya (scripts/files-roundtrip/README.md).
 *
 *    node --experimental-strip-types roundtrip.ts --url https://roundtrip.invalid \
 *      --out /opt/rt/results/branch --mode branch|master [--restic /path/to/restic-0.19.1] \
 *      [--s3 endpoint,bucket,keyIdFile,secretFile] [--rss /opt/rt/results/branch/rss.tsv]
 *
 *  Everything goes through the instance's HTTP API as its first administrator,
 *  as a person in the console would: an organization, a project with writable
 *  data, tasks run by the mock agent in local sandboxes, Files uploads and
 *  changes, Versions, Trash, the usage meter, Delete older versions. Each step
 *  is recorded as passed, FAILED or NOT RUN with its time and what it saw, in
 *  <out>/steps.json and <out>/log.txt; the numbers in <out>/numbers.json.
 *  `--mode master` runs what master's code can do (it has no tus uploads, no
 *  Versions/Trash, and data edits restore the whole resource), for the
 *  baseline. Nothing is retried.
 */
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';

// ---------------------------------------------------------------- options
function option(name: string, fallback?: string): string {
  const index = process.argv.indexOf(`--${name}`);
  const value = index >= 0 ? process.argv[index + 1] : fallback;
  if (value === undefined) throw new Error(`--${name} is required`);
  return value;
}
const base = new URL(option('url'));
const out = option('out');
const mode = option('mode', 'branch') as 'branch' | 'master';
const resticBinary = option('restic', '');
const s3Option = option('s3', '');
const rssFile = option('rss', '');
// Sizes (overridable for a quick dry run).
const SMALL_FILES = Number(option('small-files', '20000'));
const WORLD_BIG_MB = Number(option('world-big-mb', '1200'));
const UPLOAD_BIG_BYTES = Number(option('upload-big-bytes', String(2.5 * 1024 ** 3)));
const UPLOAD_MID_BYTES = Number(option('upload-mid-bytes', String(400 * 1024 ** 2)));
const CONCURRENT_BYTES = Number(option('concurrent-bytes', String(600 * 1024 ** 2)));
/** `--timing-rounds N`: only what branch and master can both do, N times, each round in a
 *  project of its own (so a restore restores only that round's data): the world save, a NEW
 *  task's restore of it, one small edit, one 400 MiB one-request upload. */
const TIMING_ROUNDS = Number(option('timing-rounds', '0'));
fs.mkdirSync(out, { recursive: true });

// ---------------------------------------------------------------- recording
type Status = 'passed' | 'FAILED' | 'NOT RUN';
interface StepRecord { name: string; status: Status; ms?: number; detail?: string; startedAt?: string; endedAt?: string }
const steps: StepRecord[] = [];
const numbers: Record<string, unknown> = { mode, url: base.origin, startedAt: new Date().toISOString() };
const logFile = path.join(out, 'log.txt');
function log(message: string) {
  const line = `${new Date().toISOString()} ${message}`;
  console.log(line);
  fs.appendFileSync(logFile, `${line}\n`);
}
function save() {
  fs.writeFileSync(path.join(out, 'steps.json'), `${JSON.stringify(steps, null, 2)}\n`);
  fs.writeFileSync(path.join(out, 'numbers.json'), `${JSON.stringify(numbers, null, 2)}\n`);
}
class StepFailed extends Error {}
/** Runs one step: its result, or FAILED with the reason. A step whose
 *  prerequisites failed is NOT RUN (never passed). */
async function step<T>(name: string, run: () => Promise<T>, opts: { needs?: unknown[] } = {}): Promise<T | undefined> {
  if (opts.needs?.some((value) => value === undefined || value === false)) {
    // Already listed as NOT RUN with its reason (master's steps it cannot run): once.
    const code = name.split(' ')[0];
    if (!steps.some((entry) => entry.status === 'NOT RUN' && entry.name.split(' ')[0] === code)) {
      steps.push({ name, status: 'NOT RUN', detail: 'a step it depends on failed' });
      log(`NOT RUN  ${name}`); save();
    }
    return undefined;
  }
  const started = Date.now();
  const startedAt = new Date(started).toISOString();
  log(`start    ${name}`);
  try {
    const value = await run();
    const ms = Date.now() - started;
    const detail = typeof value === 'string' ? value : value && typeof value === 'object' && 'detail' in (value as object) ? String((value as unknown as { detail: unknown }).detail) : undefined;
    steps.push({ name, status: 'passed', ms, startedAt, endedAt: new Date().toISOString(), ...(detail ? { detail } : {}) });
    log(`passed   ${name} (${(ms / 1000).toFixed(1)} s)${detail ? `: ${detail}` : ''}`); save();
    return value ?? (true as T);
  } catch (error) {
    const ms = Date.now() - started;
    const detail = error instanceof Error ? error.message : String(error);
    steps.push({ name, status: 'FAILED', ms, startedAt, endedAt: new Date().toISOString(), detail });
    log(`FAILED   ${name} (${(ms / 1000).toFixed(1)} s): ${detail}`); save();
    return undefined;
  }
}
function check(condition: unknown, message: string): asserts condition { if (!condition) throw new StepFailed(message); }

// ---------------------------------------------------------------- HTTP
const agent = new https.Agent({ keepAlive: true, maxSockets: 16 });
const jar = new Map<string, string>();
interface Reply { status: number; headers: Record<string, string | string[] | undefined>; body: any; raw: Buffer }
function request(method: string, url: string, opts: { json?: unknown; body?: Buffer | NodeJS.ReadableStream; headers?: Record<string, string>; timeoutMs?: number;
  /** Receives the body as it comes instead of keeping it (big files: hashed, never held). */
  sink?: (chunk: Buffer) => void } = {}): Promise<Reply> {
  const target = new URL(url, base);
  const payload = opts.json === undefined ? undefined : Buffer.from(JSON.stringify(opts.json));
  return new Promise((resolve, reject) => {
    const req = https.request(target, {
      method, agent,
      headers: {
        origin: base.origin, accept: 'application/json',
        ...(jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
        ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
        ...opts.headers,
      },
      timeout: opts.timeoutMs ?? 300_000,
    }, (response) => {
      const chunks: Buffer[] = [];
      const sink = opts.sink && response.statusCode !== undefined && response.statusCode < 300 ? opts.sink : undefined;
      response.on('data', (chunk: Buffer) => { if (sink) sink(chunk); else chunks.push(chunk); });
      response.on('end', () => { try {
        for (const set of response.headers['set-cookie'] ?? []) {
          const pair = set.split(';')[0] ?? '';
          const at = pair.indexOf('=');
          if (at > 0) jar.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
        }
        const raw = Buffer.concat(chunks);
        let body: any = null;
        const text = raw.subarray(0, 64 * 1024 * 1024).toString('utf8');
        try { body = text ? JSON.parse(text) : null; } catch { body = text.slice(0, 2000); }
        resolve({ status: response.statusCode ?? 0, headers: response.headers, body, raw });
      } catch (error) { reject(error); } });
      response.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error(`${method} ${target.pathname} timed out`)));
    req.on('error', reject);
    if (opts.body && typeof (opts.body as NodeJS.ReadableStream).pipe === 'function') (opts.body as NodeJS.ReadableStream).pipe(req);
    else req.end(payload ?? opts.body);
  });
}
async function call(method: string, url: string, json?: unknown, ok: number[] = [200, 201, 202, 204]): Promise<any> {
  const reply = await request(method, url, { json });
  if (!ok.includes(reply.status)) throw new StepFailed(`${method} ${url} → ${reply.status} ${typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body)}`.slice(0, 1500));
  return reply.body;
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until<T>(what: string, ms: number, probe: () => Promise<T | undefined>, every = 2000): Promise<T> {
  const deadline = Date.now() + ms;
  let last: unknown;
  for (;;) {
    try { const value = await probe(); if (value !== undefined) return value; } catch (error) { last = error; }
    if (Date.now() > deadline) throw new StepFailed(`${what}: not within ${Math.round(ms / 1000)} s${last ? ` (${last instanceof Error ? last.message : String(last)})` : ''}`);
    await sleep(every);
  }
}

// ---------------------------------------------------------------- deterministic bytes
/** A seekable stream of pseudo-random bytes: AES-256-CTR of zeros under a key
 *  named by `seed`, so any range can be produced again (range-read checks). */
function keystream(seed: string, offset: number, length: number): Buffer {
  const key = createHash('sha256').update(seed).digest();
  const block = Math.floor(offset / 16);
  const iv = Buffer.alloc(16);
  iv.writeBigUInt64BE(BigInt(block), 8);
  const cipher = createCipheriv('aes-256-ctr', key, iv);
  const skip = offset - block * 16;
  const bytes = cipher.update(Buffer.alloc(length + skip));
  return bytes.subarray(skip);
}
function sha256(buffer: Buffer): string { return createHash('sha256').update(buffer).digest('hex'); }
function keystreamSha256(seed: string, length: number): string {
  const hash = createHash('sha256');
  for (let at = 0; at < length; at += 64 * 1024 * 1024) hash.update(keystream(seed, at, Math.min(64 * 1024 * 1024, length - at)));
  return hash.digest('hex');
}

// ---------------------------------------------------------------- S3 (SigV4, list only)
interface S3 { endpoint: URL; bucket: string; keyId: string; secret: string }
const s3: S3 | undefined = s3Option ? (() => {
  const [endpoint, bucket, keyFile, secretFile] = s3Option.split(',');
  return { endpoint: new URL(endpoint!), bucket: bucket!, keyId: fs.readFileSync(keyFile!, 'utf8').trim(), secret: fs.readFileSync(secretFile!, 'utf8').trim() };
})() : undefined;
function hmac(key: Buffer | string, data: string) { return createHmac('sha256', key).update(data).digest(); }
async function s3List(prefix: string): Promise<{ objects: number; bytes: number }> {
  if (!s3) throw new StepFailed('no --s3');
  let objects = 0, bytes = 0, token: string | undefined;
  do {
    const query = new URLSearchParams({ 'list-type': '2', prefix, 'max-keys': '1000', ...(token ? { 'continuation-token': token } : {}) });
    const sorted = [...query.entries()].sort(([a], [b]) => a < b ? -1 : 1).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
    const now = new Date(); const amz = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, ''); const day = amz.slice(0, 8);
    const host = s3.endpoint.host; const canonicalPath = `/${s3.bucket}`;
    const payloadHash = sha256(Buffer.alloc(0));
    const canonical = ['GET', canonicalPath, sorted, `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amz}\n`, 'host;x-amz-content-sha256;x-amz-date', payloadHash].join('\n');
    const scope = `${day}/auto/s3/aws4_request`;
    const toSign = ['AWS4-HMAC-SHA256', amz, scope, sha256(Buffer.from(canonical))].join('\n');
    const signingKey = hmac(hmac(hmac(hmac(`AWS4${s3.secret}`, day), 'auto'), 's3'), 'aws4_request');
    const signature = createHmac('sha256', signingKey).update(toSign).digest('hex');
    const reply = await new Promise<string>((resolve, reject) => {
      https.get(`${s3.endpoint.origin}${canonicalPath}?${sorted}`, { headers: { 'x-amz-date': amz, 'x-amz-content-sha256': payloadHash,
        authorization: `AWS4-HMAC-SHA256 Credential=${s3.keyId}/${scope}, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=${signature}` } }, (response) => {
        let text = ''; response.on('data', (c) => { text += c; }); response.on('end', () => response.statusCode === 200 ? resolve(text) : reject(new Error(`S3 list ${response.statusCode}: ${text.slice(0, 300)}`)));
      }).on('error', reject);
    });
    for (const match of reply.matchAll(/<Contents>[\s\S]*?<Size>(\d+)<\/Size>[\s\S]*?<\/Contents>/g)) { objects++; bytes += Number(match[1]); }
    token = /<IsTruncated>true<\/IsTruncated>/.test(reply) ? /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(reply)?.[1] : undefined;
  } while (token);
  return { objects, bytes };
}

// ---------------------------------------------------------------- restic
function runRestic(env: Record<string, string>, args: string[], logName: string): Promise<{ code: number; ms: number; tail: string }> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(path.join(out, logName));
    const child = spawn(resticBinary, args, { env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/tmp', RESTIC_CACHE_DIR: path.join(out, 'restic-cache'), ...env } });
    let tail = '';
    const keep = (chunk: Buffer) => { file.write(chunk); tail = (tail + chunk.toString()).slice(-4000); };
    child.stdout.on('data', keep); child.stderr.on('data', keep);
    child.on('error', reject);
    child.on('close', (code) => { file.end(); resolve({ code: code ?? -1, ms: Date.now() - started, tail }); });
  });
}

// ---------------------------------------------------------------- state
const tag = randomBytes(3).toString('hex');
const s: Record<string, any> = {};
const PROJECT = `Round trip ${tag}`;
const RESOURCE = 'pram';

async function waitTask(id: string, what: string, ms: number, done: (task: any) => boolean): Promise<any> {
  return until(`task ${id} ${what}`, ms, async () => {
    const task = await call('GET', `/api/tasks/${id}`);
    if (task.stage === 'done' || task.status === 'failed' || (task.status === 'error')) {
      if (!done(task)) throw new StepFailed(`task ${id} ended: stage ${task.stage}, status ${task.status}, ${JSON.stringify(task.waitingFor ?? task.error ?? '')}`);
    }
    return done(task) ? task : undefined;
  }, 3000);
}
const atReview = (task: any) => task.stage === 'review';
async function conversationText(id: string): Promise<string> {
  const reply = await call('GET', `/api/tasks/${id}/conversation?role=do`);
  return (reply.messages ?? []).map((message: any) => message.text ?? '').join('\n');
}
async function events(id: string): Promise<any[]> {
  const all: any[] = [];
  let since = 0;
  for (let page = 0; page < 50; page++) {
    const reply = await call('GET', `/api/tasks/${id}/events?since=${since}`);
    const list = Array.isArray(reply) ? reply : reply.events ?? [];
    if (!list.length) break;
    all.push(...list);
    const last = list[list.length - 1];
    const next = Number(last.seq ?? last.id ?? 0);
    if (!next || next <= since) break;
    since = next;
  }
  return all;
}
/** The exit status of each `@run` in a mock turn, from its activity events. */
async function runResults(id: string): Promise<Array<{ title: string; phase: string; detail: string }>> {
  return (await events(id)).filter((event) => event.type === 'agent.activity' || event.type === 'activity')
    .map((event) => event.payload ?? event.data ?? event).filter((activity) => activity?.kind === 'command')
    .map((activity) => ({ title: String(activity.title ?? ''), phase: String(activity.phase ?? ''), detail: String(activity.detail ?? '') }));
}


// ---------------------------------------------------------------- Files helpers
const DATA = `resources/${RESOURCE}`;
const META = 'resources/rtmeta';
const filesUrl = (suffix: string) => `/api/projects/${s.projectId}/files${suffix}`;
async function changes(list: unknown[]): Promise<any> { return call('POST', filesUrl('/changes'), { changes: list }); }
async function rawRead(rel: string, range?: string, version?: string): Promise<Reply> {
  const query = `?path=${encodeURIComponent(`${DATA}/${rel}`)}${version ? `&id=${encodeURIComponent(version)}` : ''}`;
  return request('GET', filesUrl(`${version ? '/versions/raw' : '/raw'}${query}`), { headers: range ? { range } : {} });
}
async function rawSha(rel: string, version?: string): Promise<string> {
  const hash = createHash('sha256');
  const query = `?path=${encodeURIComponent(`${DATA}/${rel}`)}${version ? `&id=${encodeURIComponent(version)}` : ''}`;
  const reply = await request('GET', filesUrl(`${version ? '/versions/raw' : '/raw'}${query}`), { sink: (chunk) => hash.update(chunk), timeoutMs: 1_800_000 });
  if (reply.status !== 200) throw new StepFailed(`read ${rel}${version ? ` (version ${version})` : ''} → ${reply.status} ${JSON.stringify(reply.body).slice(0, 300)}`);
  return hash.digest('hex');
}
/** A one-request upload of `size` keystream bytes (≤ 512 MB). */
async function oneRequestUpload(seed: string, size: number): Promise<string> {
  const { Readable } = await import('node:stream');
  const body = Readable.from((function* () { for (let at = 0; at < size; at += 16 * 1024 * 1024) yield keystream(seed, at, Math.min(16 * 1024 * 1024, size - at)); })());
  const reply = await request('POST', filesUrl('/uploads'), { body, headers: { 'content-type': 'application/octet-stream', 'content-length': String(size) }, timeoutMs: 1_800_000 });
  if (reply.status !== 200 && reply.status !== 201) throw new StepFailed(`one-request upload → ${reply.status} ${JSON.stringify(reply.body).slice(0, 300)}`);
  return reply.body.upload;
}
/** A tus upload of `size` keystream bytes in parts of `partBytes`. */
async function tusUpload(rel: string, seed: string, size: number, partBytes = 512 * 1024 * 1024): Promise<{ upload: string; createStatus: number; parts: number }> {
  const meta = `path ${Buffer.from(`${DATA}/${rel}`).toString('base64')}`;
  const created = await request('POST', filesUrl('/uploads'), { headers: { 'tus-resumable': '1.0.0', 'upload-length': String(size), 'upload-metadata': meta } });
  if (created.status !== 201) throw new StepFailed(`tus create → ${created.status} ${JSON.stringify(created.body).slice(0, 400)}`);
  const location = String(created.headers.location);
  const { Readable } = await import('node:stream');
  let offset = 0, parts = 0;
  while (offset < size) {
    const length = Math.min(partBytes, size - offset);
    const from = offset;
    const body = Readable.from((function* () { for (let at = 0; at < length; at += 16 * 1024 * 1024) yield keystream(seed, from + at, Math.min(16 * 1024 * 1024, length - at)); })());
    const reply = await request('PATCH', location, { body, timeoutMs: 290_000, headers: { 'tus-resumable': '1.0.0', 'upload-offset': String(offset),
      'content-type': 'application/offset+octet-stream', 'content-length': String(length) } });
    if (reply.status !== 204) throw new StepFailed(`tus PATCH at ${offset} → ${reply.status} ${JSON.stringify(reply.body).slice(0, 300)}`);
    offset = Number(reply.headers['upload-offset']);
    parts++;
  }
  return { upload: String(created.body?.upload ?? location.split('/').pop()), createStatus: created.status, parts };
}
async function usage(): Promise<{ usedBytes: number; dataBytes: number }> {
  const reply = await call('GET', `/api/organizations/${s.orgId}/storage-usage`);
  return { usedBytes: reply.organization?.usedBytes, dataBytes: reply.organization?.dataBytes };
}
async function repository(): Promise<{ objects: number; bytes: number }> { return s3List(`resource-repositories/${s.resourceId}/`); }
async function resticCheck(name: string): Promise<string> {
  check(resticBinary, 'no --restic binary');
  const grant = await call('POST', `/api/projects/${s.projectId}/resources/${s.resourceId}/read-grant`, {});
  const env = grant.env as Record<string, string>;
  const version = await runRestic({ ...env }, ['version'], `restic-version.log`);
  numbers.resticVersion = version.tail.trim();
  const checked = await runRestic({ ...env }, ['--no-lock', '--cacert', process.env.RT_CA ?? '/rt/ca/ca.crt', 'check', '--read-data'], `restic-check-${name}.log`);
  (numbers.resticChecks ??= {} as Record<string, unknown>);
  (numbers.resticChecks as Record<string, unknown>)[name] = { exit: checked.code, ms: checked.ms, log: `restic-check-${name}.log` };
  check(checked.code === 0, `restic check --read-data exited ${checked.code}: ${checked.tail.slice(-600)}`);
  return `exit 0 in ${(checked.ms / 1000).toFixed(0)} s (${/no errors were found/.test(checked.tail) ? 'no errors were found' : checked.tail.trim().split('\n').pop()})`;
}
function parseManifest(text: string): Map<string, { sha: string; size: number }> {
  const map = new Map<string, { sha: string; size: number }>();
  for (const line of text.split('\n')) {
    if (!line) continue;
    const [sha, size, rel] = line.split('\t');
    map.set(rel!, { sha: sha!, size: Number(size) });
  }
  return map;
}
function manifestText(map: Map<string, { sha: string; size: number }>): string {
  return [...map].sort(([a], [b]) => a < b ? -1 : 1).map(([rel, { sha, size }]) => `${sha}\t${size}\t${rel}`).join('\n') + '\n';
}
const totalBytes = (map: Map<string, { size: number }>) => [...map.values()].reduce((sum, { size }) => sum + size, 0);
async function currentRevision(): Promise<any> {
  const resource = await call('GET', `/api/projects/${s.projectId}/resources/${s.resourceId}`);
  return { current: resource.currentRevisionId, revisions: resource.revisions ?? [] };
}
const mockParams = { 'agent:do': { provider: 'mock', mcpConnections: [] } };
/** A mock-agent task; `lines` are its directives. Waits for Review. */
async function mockTask(title: string, lines: string[], ms = 1_800_000): Promise<{ id: string; task: any }> {
  const task = await call('POST', `/api/projects/${s.projectId}/tasks`, { title, prompt: lines.join('\n'), params: mockParams });
  log(`  task ${task.id} "${title}"`);
  const done = await waitTask(task.id, 'reaches Review', ms, atReview);
  return { id: task.id, task: done };
}
async function commandFailures(id: string): Promise<string[]> {
  return (await runResults(id)).filter((run) => run.phase === 'failed').map((run) => `${run.title.slice(0, 80)} → ${run.detail.slice(-400)}`);
}
function atEscape(text: string): string {
  if (text.includes('\\')) throw new Error('world scripts must not contain backslashes');
  return text.replace(/\n/g, '\\n');
}
const here = path.dirname(new URL(import.meta.url).pathname);
const GEN = atEscape(fs.readFileSync(path.join(here, 'world-gen.py'), 'utf8'));
const VERIFY = atEscape(fs.readFileSync(path.join(here, 'world-verify.py'), 'utf8'));

// ---------------------------------------------------------------- timing rounds (branch vs master)
async function timing(rounds: number) {
  const password = `rt-${randomBytes(12).toString('hex')}`;
  const setup = await step('setup: administrator, organization (Team gift), mock agent, local E2B', async () => {
    await call('POST', '/api/setup', { name: 'Round Trip Owner', email: `owner-${tag}@roundtrip.invalid`, password });
    s.orgId = (await call('POST', '/api/organizations', { name: `Round Trip ${tag}` })).id;
    const gift = await request('POST', `/api/organizations/${s.orgId}/subscription/gift`, { json: { plan: 'team', seats: 1 }, headers: { 'idempotency-key': `roundtrip-gift-${tag}` } });
    check(gift.status === 200 || gift.status === 201, `gift → ${gift.status}`);
    await call('PUT', `/api/profiles?organizationId=${s.orgId}`, { role: 'do', provider: 'mock', mcpConnections: [] });
    await call('PUT', `/api/organizations/${s.orgId}/world-providers/e2b`, { apiKey: `e2b_${randomBytes(20).toString('hex')}`, name: 'Local E2B stand-in' });
    return `organization ${s.orgId}`;
  });
  const results: Record<string, number | undefined>[] = [];
  for (let round = 1; round <= rounds; round++) {
    const row: Record<string, number | undefined> = { round };
    results.push(row);
    const project = await step(`T${round}.0 project with writable data`, async () => {
      s.projectId = (await call('POST', `/api/organizations/${s.orgId}/projects`, { name: `${PROJECT} t${round}` })).id;
      await call('PUT', `/api/settings/project/${s.projectId}/software-dev`, { values: mockParams });
      s.resourceId = (await call('POST', `/api/projects/${s.projectId}/resources`, { name: RESOURCE, driver: 'volume@1', access: 'write',
        isolation: 'fork', publish: 'review', target: { kind: 'path', path: DATA } })).id;
      return `project ${s.projectId}, data ${s.resourceId}`;
    }, { needs: [setup] });
    const written = await step(`T${round}.1 world writes ${SMALL_FILES} small files + 3 medium + one ${WORLD_BIG_MB} MiB file`, async () => {
      const { id } = await mockTask(`Timing ${round}: write`, [`@write rt-gen.py :: ${GEN}`, `@run python3 rt-gen.py ${DATA} ${SMALL_FILES} ${WORLD_BIG_MB} A.tsv`]);
      const failed = await commandFailures(id);
      check(!failed.length, `a command failed: ${failed.join(' | ')}`);
      s.taskA = id;
      return `task ${id}`;
    }, { needs: [project] });
    const saved = await step(`T${round}.2 world save`, async () => {
      const started = Date.now();
      const reply = await call('POST', `/api/tasks/${s.taskA}/resources/${s.resourceId}/promote`, {});
      row.worldSaveMs = Date.now() - started;
      check(reply.revision?.id, 'no revision');
      return `${row.worldSaveMs} ms, ${reply.summary?.added} files`;
    }, { needs: [written] });
    await step(`T${round}.3 a NEW task restores it`, async () => {
      const { id } = await mockTask(`Timing ${round}: restore`, [`@run du -sb ${DATA}`]);
      const restored = (await events(id)).find((event) => event.type === 'world.resource-restored' && (event.payload ?? event.data)?.attachmentId === s.resourceId);
      row.restoreMs = (restored?.payload ?? restored?.data)?.durationMs;
      check(typeof row.restoreMs === 'number', 'no world.resource-restored event');
      return `${row.restoreMs} ms`;
    }, { needs: [saved] });
    await step(`T${round}.4 one small edit through Files`, async () => {
      const started = Date.now();
      await changes([{ op: 'write', path: `${DATA}/corpus/s10/b10/doc010.json`, text: `{"round":${round}}\n` }]);
      row.smallEditMs = Date.now() - started;
      return `${row.smallEditMs} ms`;
    }, { needs: [saved] });
    await step(`T${round}.5 one-request upload of ${(UPLOAD_MID_BYTES / 1024 ** 2).toFixed(0)} MiB into data`, async () => {
      const started = Date.now();
      const upload = await oneRequestUpload(`mid-${round}`, UPLOAD_MID_BYTES);
      row.midSendMs = Date.now() - started;
      const sent = Date.now();
      await changes([{ op: 'write', path: `${DATA}/media/upload-mid.bin`, upload }]);
      row.midWriteMs = Date.now() - sent;
      row.midTotalMs = Date.now() - started;
      return `send ${row.midSendMs} ms, write ${row.midWriteMs} ms`;
    }, { needs: [saved] });
    numbers.timing = results;
    save();
  }
  const keys = ['worldSaveMs', 'restoreMs', 'smallEditMs', 'midSendMs', 'midWriteMs', 'midTotalMs'];
  const median = (values: number[]) => { const sorted = [...values].sort((a, b) => a - b); return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : undefined; };
  numbers.timingSummary = Object.fromEntries(keys.map((key) => {
    const values = results.map((row) => row[key]).filter((value): value is number => typeof value === 'number');
    return [key, { values, median: median(values), min: values.length ? Math.min(...values) : undefined, max: values.length ? Math.max(...values) : undefined }];
  }));
  numbers.endedAt = new Date().toISOString();
  numbers.verdict = steps.every((entry) => entry.status === 'passed') ? 'all passed' : `${steps.filter((entry) => entry.status === 'FAILED').length} failed, ${steps.filter((entry) => entry.status === 'NOT RUN').length} not run`;
  save();
  log(`DONE: ${numbers.verdict} ${JSON.stringify(numbers.timingSummary)}`);
  if (numbers.verdict !== 'all passed') process.exitCode = 1;
}

// ---------------------------------------------------------------- the run
async function main() {
  const password = `rt-${randomBytes(12).toString('hex')}`;
  const setup = await step('setup: administrator, organization (Team gift), mock agent, local E2B, project, writable data', async () => {
    await call('POST', '/api/setup', { name: 'Round Trip Owner', email: `owner-${tag}@roundtrip.invalid`, password });
    const org = await call('POST', '/api/organizations', { name: `Round Trip ${tag}` });
    s.orgId = org.id;
    const gift = await request('POST', `/api/organizations/${s.orgId}/subscription/gift`, { json: { plan: 'team', seats: 1 }, headers: { 'idempotency-key': `roundtrip-gift-${tag}` } });
    check(gift.status === 200 || gift.status === 201, `gift → ${gift.status} ${JSON.stringify(gift.body).slice(0, 200)}`);
    await call('PUT', `/api/profiles?organizationId=${s.orgId}`, { role: 'do', provider: 'mock', mcpConnections: [] });
    await call('PUT', `/api/organizations/${s.orgId}/world-providers/e2b`, { apiKey: `e2b_${randomBytes(20).toString('hex')}`, name: 'Local E2B stand-in' });
    const project = await call('POST', `/api/organizations/${s.orgId}/projects`, { name: PROJECT });
    s.projectId = project.id;
    await call('PUT', `/api/settings/project/${s.projectId}/software-dev`, { values: mockParams });
    const resource = await call('POST', `/api/projects/${s.projectId}/resources`, { name: RESOURCE, driver: 'volume@1', access: 'write',
      isolation: 'fork', publish: 'review', target: { kind: 'path', path: DATA } });
    s.resourceId = resource.id;
    // The verifier's expectations travel in a small data of their own, so writing them never
    // touches the data under test (on master a write to data over 2 GiB is refused).
    const meta = await call('POST', `/api/projects/${s.projectId}/resources`, { name: 'rtmeta', driver: 'volume@1', access: 'write',
      isolation: 'fork', publish: 'review', target: { kind: 'path', path: META } });
    s.metaId = meta.id;
    // Master has no usage meter (GET …/storage-usage is new on this branch).
    if (mode === 'branch') numbers.quotaUsedAtStart = await usage();
    return `organization ${s.orgId}, project ${s.projectId}, data ${s.resourceId}`;
  });

  // ---------------------------------------------------------------- A: a world saves many small files
  const before = setup && s3 ? await repository() : undefined;
  const generated = await step(`A1 world writes ${SMALL_FILES} small files + 3 medium + one ${WORLD_BIG_MB} MiB file`, async () => {
    const { id } = await mockTask('Round trip A: write the data', [
      `@write rt-gen.py :: ${GEN}`,
      `@run python3 rt-gen.py ${DATA} ${SMALL_FILES} ${WORLD_BIG_MB} A.tsv`,
      `@run ls ${DATA}/.roundtrip && du -sb ${DATA}`,
    ]);
    s.taskA = id;
    const failed = await commandFailures(id);
    check(!failed.length, `a command failed: ${failed.join(' | ')}`);
    return `task ${id} at Review`;
  }, { needs: [setup] });
  const saved = await step('A2 world save (Confirm-style publish of the data: restic in the world, then the version)', async () => {
    const started = Date.now();
    const reply = await call('POST', `/api/tasks/${s.taskA}/resources/${s.resourceId}/promote`, {});
    numbers.worldSaveMs = Date.now() - started;
    numbers.worldSaveSummary = reply.summary;
    s.revisionA = reply.revision?.id;
    check(s.revisionA, `promote returned no revision: ${JSON.stringify(reply).slice(0, 300)}`);
    return `revision ${s.revisionA}, ${JSON.stringify(reply.summary ?? {}).slice(0, 200)}`;
  }, { needs: [generated] });
  const manifestA = await step('A3 read the world\'s manifest through Files', async () => {
    const reply = await rawRead('.roundtrip/A.tsv');
    check(reply.status === 200, `manifest → ${reply.status}`);
    const map = parseManifest(reply.raw.toString('utf8'));
    check(map.size >= SMALL_FILES + 4, `manifest lists ${map.size} files`);
    s.expected = map;
    s.manifestA = new Map(map);
    numbers.worldData = { files: map.size, rawBytes: totalBytes(map) };
    if (before) {
      const after = await repository();
      numbers.afterWorldSave = { repositoryObjects: after.objects, repositoryBytes: after.bytes, objectsWritten: after.objects - before.objects,
        rawBytes: totalBytes(map), ratio: +(after.bytes / totalBytes(map)).toFixed(3) };
    }
    return `${map.size} files, ${(totalBytes(map) / 1e6).toFixed(0)} MB raw`;
  }, { needs: [saved] });
  numbers.usageAfterWorldSave = manifestA && mode === 'branch' ? await usage().catch(() => undefined) : undefined;

  // ---------------------------------------------------------------- M: what master can do too (baseline)
  const exp = s.expected as Map<string, { sha: string; size: number }> | undefined;
  const editPath = 'corpus/s10/b10/doc010.json';
  const smallEdit = await step('M1 one small edit through Files (one file of a ~1.5 GB resource)', async () => {
    const text = `{"edited":"M1","tag":"${tag}"}\n`;
    const started = Date.now();
    await changes([{ op: 'write', path: `${DATA}/${editPath}`, text }]);
    numbers.smallEditMs = Date.now() - started;
    exp!.set(editPath, { sha: sha256(Buffer.from(text)), size: Buffer.byteLength(text) });
    check(await rawSha(editPath) === sha256(Buffer.from(text)), 'the edit does not read back');
    return `${numbers.smallEditMs} ms`;
  }, { needs: [manifestA] });
  const midUpload = await step(`M2 one-request upload of ${(UPLOAD_MID_BYTES / 1024 ** 2).toFixed(0)} MiB into data`, async () => {
    const before = s3 ? await repository() : undefined;
    const started = Date.now();
    const upload = await oneRequestUpload('mid-upload', UPLOAD_MID_BYTES);
    const sent = Date.now();
    await changes([{ op: 'write', path: `${DATA}/media/upload-mid.bin`, upload }]);
    numbers.midUpload = { bytes: UPLOAD_MID_BYTES, sendMs: sent - started, writeMs: Date.now() - sent, totalMs: Date.now() - started };
    const digest = keystreamSha256('mid-upload', UPLOAD_MID_BYTES);
    exp!.set('media/upload-mid.bin', { sha: digest, size: UPLOAD_MID_BYTES });
    check(await rawSha('media/upload-mid.bin') === digest, 'the upload does not read back');
    if (before) { const after = await repository(); (numbers.midUpload as any).objectsWritten = after.objects - before.objects; (numbers.midUpload as any).bytesWritten = after.bytes - before.bytes; }
    return JSON.stringify(numbers.midUpload);
  }, { needs: [manifestA] });

  const usageBefore = mode === 'branch' ? await usage().catch(() => undefined) : undefined;
  const bigSeed = 'big-upload';
  if (mode === 'master') {
    // Master has no resumable uploads: the console sends one request, refused past 512 MB.
    // The step passes when master refuses it, as its code says it must.
    await step(`M3 master refuses a ${(UPLOAD_BIG_BYTES / 1024 ** 3).toFixed(2)} GiB upload into data (one request, its only way)`, async () => {
      const started = Date.now();
      try { await oneRequestUpload(bigSeed, UPLOAD_BIG_BYTES); }
      catch (error) {
        const answer = error instanceof Error ? error.message : String(error);
        numbers.bigUploadOnMaster = { refusedAfterMs: Date.now() - started, answer };
        check(/\b413\b/.test(answer), `not a size refusal: ${answer.slice(0, 300)}`);
        return `refused as expected in ${Date.now() - started} ms: ${answer.slice(0, 200)}`;
      }
      throw new StepFailed('master accepted it (unexpected)');
    }, { needs: [setup] });
  }
  const big = mode === 'master' ? undefined : await step(`M3 resumable (tus) upload of ${(UPLOAD_BIG_BYTES / 1024 ** 3).toFixed(2)} GiB into data, then write it`, async () => {
    const before = s3 ? await repository() : undefined;
    const started = Date.now();
    const { upload, parts } = await tusUpload('media/big-upload.bin', bigSeed, UPLOAD_BIG_BYTES);
    const sent = Date.now();
    const result = await changes([{ op: 'write', path: `${DATA}/media/big-upload.bin`, upload }]);
    numbers.bigUpload = { bytes: UPLOAD_BIG_BYTES, parts, sendMs: sent - started, writeMs: Date.now() - sent, totalMs: Date.now() - started,
      mibPerSecond: +((UPLOAD_BIG_BYTES / 1024 ** 2) / ((Date.now() - started) / 1000)).toFixed(1), startedAt: new Date(started).toISOString(), endedAt: new Date().toISOString() };
    if (before) { const after = await repository(); Object.assign(numbers.bigUpload as object, { objectsWritten: after.objects - before.objects, bytesWritten: after.bytes - before.bytes }); }
    s.bigDigest = keystreamSha256(bigSeed, UPLOAD_BIG_BYTES);
    exp!.set('media/big-upload.bin', { sha: s.bigDigest, size: UPLOAD_BIG_BYTES });
    return `${JSON.stringify(numbers.bigUpload)}; revisions ${JSON.stringify(result.revisions ?? {})}`;
  }, { needs: [manifestA] });
  const bigRead = await step('M4 the big file reads back whole through Files (sha256)', async () => {
    check(await rawSha('media/big-upload.bin') === s.bigDigest, 'sha256 differs');
    return 'identical';
  }, { needs: [big] });
  const range = await step('M5 range read of the big file at an offset past 2 GiB', async () => {
    const offset = UPLOAD_BIG_BYTES > 2_300_000_000 ? 2_200_000_123 : Math.floor(UPLOAD_BIG_BYTES * 0.8) + 123, length = 1_048_576;
    const started = Date.now();
    const reply = await rawRead('media/big-upload.bin', `bytes=${offset}-${offset + length - 1}`);
    const ms = Date.now() - started;
    check(reply.status === 206, `status ${reply.status}`);
    check(reply.raw.length === length, `got ${reply.raw.length} bytes`);
    check(reply.raw.equals(keystream(bigSeed, offset, length)), 'bytes differ');
    numbers.rangeReadMs = ms;
    return `206, 1 MiB at offset ${offset} identical in ${ms} ms (content-range ${reply.headers['content-range']})`;
  }, { needs: [big] });
  const usageAfter = mode === 'branch' ? await usage().catch(() => undefined) : undefined;
  await step('M6 the usage meter moved by the upload', async () => {
    check(usageBefore && usageAfter, 'no reading');
    const moved = usageAfter!.usedBytes - usageBefore!.usedBytes;
    numbers.usageMeter = { before: usageBefore, after: usageAfter, movedBytes: moved };
    check(moved > 0.9 * UPLOAD_BIG_BYTES, `moved ${moved} bytes for a ${UPLOAD_BIG_BYTES}-byte upload`);
    return `+${(moved / 1e9).toFixed(2)} GB (${usageBefore!.usedBytes} → ${usageAfter!.usedBytes})`;
  }, { needs: [big] });

  // ---------------------------------------------------------------- B: edits, deletes, Versions, Trash (branch only)
  const deletedFiles: string[] = [];
  let native: unknown = mode === 'branch' && big;
  if (mode === 'master') {
    for (const name of ['B1 edits and deletes through Files (native writer)', 'B2 Versions: list, read and restore an earlier version', 'B3 Trash: restore a deleted file and a deleted folder',
      'B4 restic check --read-data after the Trash restore', 'B5 Delete forever, then restic check --read-data', 'C1 concurrency: Files upload + edit while a world save writes, and two Files writers at once']) {
      steps.push({ name, status: 'NOT RUN', detail: 'master has no native writer, Versions or Trash' }); log(`NOT RUN  ${name}`);
    }
    native = false;
  }
  const edits = await step('B1 edits and deletes through Files (native writer)', async () => {
    const edited: string[] = [];
    const list: unknown[] = [];
    for (let i = 0; i < 50; i++) {
      const rel = `corpus/s02/b${String(i % 20).padStart(2, '0')}/doc${String(Math.floor(i / 20)).padStart(3, '0')}.json`;
      if (!exp!.has(rel)) continue;
      const text = `{"edited":"B1","i":${i},"tag":"${tag}"}\n`;
      list.push({ op: 'write', path: `${DATA}/${rel}`, text });
      s.originals ??= {};
      s.originals[rel] = exp!.get(rel)!.sha;
      (s.editTexts ??= {})[rel] = text;
      exp!.set(rel, { sha: sha256(Buffer.from(text)), size: Buffer.byteLength(text) });
      edited.push(rel);
    }
    // Deletes: 30 single files and one whole folder.
    for (let i = 0; i < 30; i++) {
      const rel = [...exp!.keys()].find((key) => key.startsWith(`corpus/s03/b${String(i % 20).padStart(2, '0')}/`) && !deletedFiles.includes(key));
      if (rel) { list.push({ op: 'delete', path: `${DATA}/${rel}` }); deletedFiles.push(rel); }
    }
    const folder = 'corpus/s04/b07';
    list.push({ op: 'delete', path: `${DATA}/${folder}` });
    for (const key of [...exp!.keys()]) if (key.startsWith(`${folder}/`)) deletedFiles.push(key);
    const started = Date.now();
    const result = await changes(list);
    numbers.editBatch = { edits: edited.length, deletes: deletedFiles.length, ms: Date.now() - started };
    for (const rel of deletedFiles) exp!.delete(rel);
    s.edited = edited;
    s.deletedFolder = folder;
    check(await rawSha(edited[0]!) === exp!.get(edited[0]!)!.sha, 'an edit does not read back');
    const gone = await rawRead(deletedFiles[0]!);
    check(gone.status === 404, `a deleted file still reads (${gone.status})`);
    return `${edited.length} edits + ${deletedFiles.length} files deleted in one batch, ${numbers.editBatch && (numbers.editBatch as any).ms} ms; revisions ${JSON.stringify(result.revisions ?? {})}`;
  }, { needs: [native] });
  const versions = await step('B2 Versions: a file edited twice lists both; the earlier read back and restored', async () => {
    const rel = s.edited[1] as string;
    const first = s.editTexts[rel] as string;
    const second = `{"edited":"B2","tag":"${tag}"}\n`;
    await changes([{ op: 'write', path: `${DATA}/${rel}`, text: second }]);
    const list = await call('GET', filesUrl(`/versions?path=${encodeURIComponent(`${DATA}/${rel}`)}`));
    const all = list.versions ?? [];
    // A world's publication of more than FILE_ACTIVITY_ROWS_MAX (20,000) changes is logged folded into
    // folders, so a file it added has its own history from its next change (a stated trade-off of the
    // activity log): its world-saved original is listed only when the publication was not folded.
    const original = await Promise.all(all.map(async (version: any) => (await rawSha(rel, version.id).catch(() => '')) === s.originals[rel]));
    numbers.versionsOfAFileFromTheWorldSave = { listed: all.length, worldOriginalListed: original.some(Boolean),
      publicationChanges: (numbers.worldSaveSummary as any)?.added, foldedAbove: 20_000 };
    check(all.length >= 2, `${all.length} versions listed after two edits`);
    const older = all.find((version: any) => !version.current);
    check(older, 'no earlier version');
    check(await rawSha(rel, older.id) === sha256(Buffer.from(first)), 'the earlier version\'s bytes differ from the first edit');
    const restored = await call('POST', filesUrl('/versions/restore'), { path: `${DATA}/${rel}`, id: older.id });
    check(await rawSha(rel) === sha256(Buffer.from(first)), 'after restore the file is not the earlier version');
    exp!.set(rel, { sha: sha256(Buffer.from(first)), size: Buffer.byteLength(first) });
    return `${all.length} versions (the world's original ${original.some(Boolean) ? 'listed' : 'not listed: its publication was folded'}); the earlier edit read back and restored as revision ${restored.version}`;
  }, { needs: [edits] });
  const trash = await step('B3 Trash: restore a deleted file and a deleted folder', async () => {
    const list = await call('GET', filesUrl('/trash?limit=100'));
    const items = list.items ?? [];
    const file = items.find((item: any) => item.path === `${DATA}/${deletedFiles[0]}`);
    const folder = items.find((item: any) => item.path === `${DATA}/${s.deletedFolder}`);
    check(file && folder, `Trash lists ${items.length} items; the file ${file ? 'is' : 'is not'} there, the folder ${folder ? 'is' : 'is not'}`);
    const reply = await call('POST', filesUrl('/trash/restore'), { ids: [file.id, folder.id] });
    check((reply.restored ?? []).length === 2, `restored ${JSON.stringify(reply).slice(0, 300)}`);
    const back = [deletedFiles[0]!, ...deletedFiles.filter((rel) => rel.startsWith(`${s.deletedFolder}/`))];
    const manifest = s.manifestA as Map<string, { sha: string; size: number }>;
    for (const rel of back) {
      const original = manifest.get(rel)!;
      exp!.set(rel, original);
    }
    for (const rel of back.slice(0, 5)) check(await rawSha(rel) === manifest.get(rel)!.sha, `${rel} came back different`);
    s.trashLeft = items.filter((item: any) => item !== file && item !== folder).map((item: any) => item.id);
    for (const rel of back) deletedFiles.splice(deletedFiles.indexOf(rel), 1);
    return `Trash listed ${items.length}; restored 1 file and the folder (${back.length - 1} files), bytes identical`;
  }, { needs: [edits] });
  await step('B4 restic check --read-data after the Trash restore', () => resticCheck('after-trash-restore'), { needs: [trash] });
  const forever = await step('B5 Delete forever (some Trash items), then restic check --read-data', async () => {
    const ids = (s.trashLeft as string[]).slice(0, 10);
    check(ids.length, 'nothing left in Trash');
    const reply = await call('POST', filesUrl('/trash/delete'), { ids });
    check((reply.deleted ?? []).length === ids.length, `deleted ${JSON.stringify(reply).slice(0, 200)}`);
    return `${ids.length} items deleted forever; ${await resticCheck('after-delete-forever')}`;
  }, { needs: [trash] });

  // ---------------------------------------------------------------- C: concurrency (branch only)
  const concurrent = await step('C1 concurrency: Files upload + edit while a world save writes, and two Files writers at once', async () => {
    const B = atEscape(fs.readFileSync(path.join(here, 'world-b.py'), 'utf8'));
    const { id } = await mockTask('Round trip B: change the data in a world', [`@write rt-b.py :: ${B}`, `@run python3 rt-b.py ${DATA}`]);
    s.taskB = id;
    const failed = await commandFailures(id);
    check(!failed.length, `task B's command failed: ${failed.join(' | ')}`);
    const spans: Record<string, [number, number]> = {};
    const timed = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
      const started = Date.now();
      try { return await run(); } finally { spans[name] = [started, Date.now()]; }
    };
    const concurrentText = (n: number, who: string) => `{"writer":"${who}","n":${n},"tag":"${tag}"}\n`;
    const writer = (who: string, folder: string) => timed(`writer ${who}`, async () => {
      const list = [];
      for (let n = 0; n < 20; n++) list.push({ op: 'write', path: `${DATA}/${folder}/w${who}-${n}.txt`, text: concurrentText(n, who) });
      return changes(list);
    });
    const promote = timed('world save (promote B)', () => call('POST', `/api/tasks/${id}/resources/${s.resourceId}/promote`, {}));
    await sleep(1500);
    const upload = timed('tus upload + write', async () => {
      const { upload } = await tusUpload('media/concurrent.bin', 'concurrent', CONCURRENT_BYTES, 64 * 1024 * 1024);
      return changes([{ op: 'write', path: `${DATA}/media/concurrent.bin`, upload }]);
    });
    const edit = timed('edit', () => changes([{ op: 'write', path: `${DATA}/corpus/s05/b05/doc000.json`, text: concurrentText(0, 'edit') }]));
    const two = Promise.all([writer('1', 'corpus/s06/b06'), writer('2', 'corpus/s07/b07')]);
    const results = await Promise.allSettled([promote, upload, edit, two]);
    const errors = results.flatMap((result, index) => result.status === 'rejected' ? [`${['promote', 'upload', 'edit', 'writers'][index]}: ${result.reason?.message ?? result.reason}`] : []);
    // What landed is expected from here on, whatever else failed.
    if (results[1]!.status === 'fulfilled') exp!.set('media/concurrent.bin', { sha: keystreamSha256('concurrent', CONCURRENT_BYTES), size: CONCURRENT_BYTES });
    if (results[2]!.status === 'fulfilled') exp!.set('corpus/s05/b05/doc000.json', { sha: sha256(Buffer.from(concurrentText(0, 'edit'))), size: Buffer.byteLength(concurrentText(0, 'edit')) });
    if (results[3]!.status === 'fulfilled')
      for (const [who, folder] of [['1', 'corpus/s06/b06'], ['2', 'corpus/s07/b07']] as const)
        for (let n = 0; n < 20; n++) exp!.set(`${folder}/w${who}-${n}.txt`, { sha: sha256(Buffer.from(concurrentText(n, who))), size: Buffer.byteLength(concurrentText(n, who)) });
    const [p0, p1] = spans['world save (promote B)']!;
    const overlap = (name: string) => { const [a, b] = spans[name] ?? [0, 0]; return Math.max(0, Math.min(b, p1) - Math.max(a, p0)); };
    numbers.concurrency = { spans: Object.fromEntries(Object.entries(spans).map(([k, [a, b]]) => [k, { ms: b - a, overlapWithWorldSaveMs: k.startsWith('world') ? b - a : overlap(k) }])), errors };
    check(!errors.length, errors.join(' | '));
    check(overlap('tus upload + write') > 0 && overlap('edit') > 0, `the Files writes did not overlap the world save: ${JSON.stringify(numbers.concurrency)}`);
    // What everyone wrote must all be in the current version.
    const bManifest = await rawRead('.roundtrip/B.tsv');
    check(bManifest.status === 200, `task B's manifest is not in the current version (${bManifest.status}): the world save's changes were lost`);
    for (const [rel, entry] of parseManifest(bManifest.raw.toString('utf8'))) exp!.set(rel, entry);
    const bDeleted = (await rawRead('.roundtrip/B-deleted.txt')).raw.toString('utf8').split('\n').filter(Boolean);
    for (const rel of bDeleted) { exp!.delete(rel); deletedFiles.push(rel); }
    for (const rel of ['media/concurrent.bin', 'corpus/s05/b05/doc000.json', 'corpus/s06/b06/w1-0.txt', 'corpus/s07/b07/w2-19.txt', [...parseManifest(bManifest.raw.toString('utf8')).keys()][0]!])
      check(await rawSha(rel) === exp!.get(rel)!.sha, `${rel} is not as written after the concurrent writes`);
    return JSON.stringify(numbers.concurrency);
  }, { needs: [native, forever] });

  // ---------------------------------------------------------------- D: prune (Delete older versions), then check
  const pruned = await step('D1 Delete older versions (forget + prune now), then restic check --read-data', async () => {
    const before = s3 ? await repository() : undefined;
    const started = Date.now();
    const reply = await call('DELETE', `/api/organizations/${s.orgId}/storage-contents/resources/${s.resourceId}/older-versions`);
    const ms = Date.now() - started;
    const after = s3 ? await repository() : undefined;
    numbers.prune = { reply, ms, before, after, note: 'objects a prune deletes stay in the bucket for KARMAX_OBJECT_DELETE_DELAY_DAYS (30) as tombstones: the listing shows them until purged' };
    return `${JSON.stringify(reply)} in ${ms} ms; ${await resticCheck('after-prune')}`;
  }, { needs: [manifestA] });

  // ---------------------------------------------------------------- E: a NEW task restores the data and checks every byte
  const verified = await step('E1 a NEW task restores the data; sha256 of every file, the count, deleted files gone', async () => {
    if (mode === 'branch') numbers.usageBeforeVerify = await usage();
    const deletedText = deletedFiles.join('\n') + '\n';
    await changes([{ op: 'write', path: `${META}/expected.tsv`, text: manifestText(exp!) }, { op: 'write', path: `${META}/deleted.txt`, text: deletedText }]);
    const { id } = await mockTask('Round trip E: restore and verify', [`@write rt-verify.py :: ${VERIFY}`,
      `@run python3 rt-verify.py ${DATA} ${META}/expected.tsv ${META}/deleted.txt`]);
    s.taskE = id;
    const all = await events(id);
    const ofData = (event: any) => (event.payload ?? event.data)?.attachmentId === s.resourceId;
    const restored = all.find((event) => event.type === 'world.resource-restored' && ofData(event));
    const setupEnded = all.find((event) => event.type === 'setup.ended');
    const restoring = all.find((event) => event.type === 'world.resource-restoring' && ofData(event));
    numbers.restore = { durationMs: (restored?.payload ?? restored?.data)?.durationMs, setup: (setupEnded?.payload ?? setupEnded?.data)?.phases,
      files: (restoring?.payload ?? restoring?.data)?.files, bytes: (restoring?.payload ?? restoring?.data)?.bytes };
    const runs = await runResults(id);
    const verify = runs.find((run) => run.title.startsWith('python3 rt-verify.py') && run.phase !== 'started');
    const line = (verify?.detail ?? '').split('\n').find((text) => text.startsWith('VERIFY ')) ?? '';
    numbers.verify = line ? JSON.parse(line.slice(7)) : { detail: verify?.detail };
    check(verify?.phase === 'completed', `verification ${verify?.phase ?? 'did not run'}: ${verify?.detail?.slice(-800)}`);
    return `${line.slice(7)}; restore ${JSON.stringify(numbers.restore)}`;
  }, { needs: [manifestA] });

  // ---------------------------------------------------------------- memory
  if (rssFile && fs.existsSync(rssFile)) {
    const samples = fs.readFileSync(rssFile, 'utf8').split('\n').filter(Boolean).map((line) => line.split(/\s+/).map(Number)) as number[][];
    const peak = (from: number, to: number) => samples.filter(([t]) => t! >= from && t! <= to).reduce((max, [, anon, rss]) => ({ anon: Math.max(max.anon, anon!), rss: Math.max(max.rss, rss!) }), { anon: 0, rss: 0 });
    const window = (name: string) => { const found = steps.find((entry) => entry.name.startsWith(name)); return found?.startedAt ? peak(Date.parse(found.startedAt), Date.parse(found.endedAt!)) : undefined; };
    numbers.appMemory = { note: 'app container: rss = sum of VmRSS of its processes; anon = cgroup memory.stat anon (bytes)', whole: peak(0, Infinity),
      bigUpload: window('M3'), worldSave: window('A2'), concurrency: window('C1'), prune: window('D1'), samples: samples.length };
  }
  numbers.endedAt = new Date().toISOString();
  numbers.verdict = steps.every((entry) => entry.status === 'passed') ? 'all passed' : `${steps.filter((entry) => entry.status === 'FAILED').length} failed, ${steps.filter((entry) => entry.status === 'NOT RUN').length} not run`;
  save();
  log(`DONE: ${numbers.verdict}`);
  if (numbers.verdict !== 'all passed') process.exitCode = 1;
  void verified; void pruned; void concurrent; void bigRead; void range; void versions; void smallEdit; void midUpload;
}
(TIMING_ROUNDS > 0 ? timing(TIMING_ROUNDS) : main()).catch((error) => { log(`ABORTED: ${error instanceof Error ? error.stack : String(error)}`); save(); process.exit(1); });
