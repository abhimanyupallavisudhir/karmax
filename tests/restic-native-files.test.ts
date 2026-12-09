import { afterEach, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { projectFilesFixture } from './helpers/project-files-fixture.js';
import { LocalObjectStore, type ByteRange } from '../src/store/objects.js';
import { hostResticBinary } from '../src/world/restic.js';
import { forgetReads, storedRef } from '../src/world/restic-engine.js';
import { readBudget } from '../src/world/restic-native/index.js';

// Files and offline files read data natively (wiki features/resource-storage §
// Native reader): the same answers as through the restic binary
// (KARMAX_RESTIC_NATIVE=0, the escape hatch), byte for byte and header for
// header, with no restic process, and a range read that fetches only what it
// covers. Real gateway, real repository server, real restic-made versions:
// imported, on demand (in parts), and with every kind of node.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const sha = (data: Uint8Array) => crypto.createHash('sha256').update(data).digest('hex');
const seeded = (seed: string, size: number) => crypto.createCipheriv('aes-256-ctr', crypto.createHash('sha256').update(seed).digest(), Buffer.alloc(16))
  .update(Buffer.alloc(size));

/** Each setting of the escape hatch in turn. */
async function bothWays<T>(read: () => Promise<T>): Promise<{ native: T; binary: T }> {
  const previous = process.env.KARMAX_RESTIC_NATIVE;
  try {
    // Nothing one reader read is served to the other.
    forgetReads();
    process.env.KARMAX_RESTIC_NATIVE = '0';
    const binary = await read();
    forgetReads();
    process.env.KARMAX_RESTIC_NATIVE = '1';
    const native = await read();
    return { native, binary };
  } finally {
    if (previous === undefined) delete process.env.KARMAX_RESTIC_NATIVE; else process.env.KARMAX_RESTIC_NATIVE = previous;
  }
}

/** restic runs this process starts from now on, counted by a wrapper. */
function countResticRuns(dir: string): () => number {
  const log = path.join(dir, 'restic-runs');
  const wrapper = path.join(dir, 'restic-wrapper');
  fs.writeFileSync(wrapper, `#!/bin/sh\necho "$1" >> '${log}'\nexec '${hostResticBinary()}' "$@"\n`, { mode: 0o755 });
  const previous = process.env.KARMAX_RESTIC;
  process.env.KARMAX_RESTIC = wrapper;
  cleanups.push(() => { if (previous === undefined) delete process.env.KARMAX_RESTIC; else process.env.KARMAX_RESTIC = previous; });
  return () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0);
}

/** Bytes read out of the object store, by range or whole. */
function countStoreReads(): { bytes: () => number; reset: () => void } {
  let bytes = 0;
  const getStream = LocalObjectStore.prototype.getStream;
  const get = LocalObjectStore.prototype.get;
  LocalObjectStore.prototype.getStream = async function (this: LocalObjectStore, key: string, range?: ByteRange) {
    const result = await getStream.call(this, key, range);
    bytes += range ? range.end - range.start + 1 : result.bytes;
    return result;
  };
  LocalObjectStore.prototype.get = async function (this: LocalObjectStore, key: string) {
    const result = await get.call(this, key);
    bytes += result.length;
    return result;
  };
  cleanups.push(() => { LocalObjectStore.prototype.getStream = getStream; LocalObjectStore.prototype.get = get; });
  return { bytes: () => bytes, reset: () => { bytes = 0; } };
}

type Answer = { status: number; headers: Record<string, string | null>; body: string };

it('answers Files, files/raw (ranges, ETags, 304/412/416, HEAD) and manifests the same natively as through restic, running no restic', async () => {
  const f = await projectFilesFixture(cleanups);
  // A version with every kind of node and a file over many chunks.
  const source = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-native-files-'));
  cleanups.push(() => fs.rmSync(source, { recursive: true, force: true }));
  const write = (file: string, data: string | Buffer) => {
    fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
    fs.writeFileSync(path.join(source, file), data);
  };
  write('pages/a.txt', 'alpha\n');
  write('pages/deep/er/b.csv', 'x,y\n1,2\n');
  write('video.bin', seeded('video', 40 * 1024 * 1024));
  write('empty.txt', '');
  write('notes.md', '# notes\n'.repeat(5000));
  fs.mkdirSync(path.join(source, 'empty-folder'));
  fs.symlinkSync('pages/a.txt', path.join(source, 'link'));
  await f.resources.importDirectory(f.data.id, source);
  const runs = countResticRuns(f.dir);
  const reads = countStoreReads();

  const request = async (query: string, raw: boolean, headers: Record<string, string> = {}, method = 'GET'): Promise<Answer> => {
    const reply = await fetch(`${f.server.url}/api/projects/${f.project.id}/files${raw ? '/raw' : ''}?path=${encodeURIComponent(query)}`,
      { method, headers: { authorization: `Bearer ${f.viewer}`, ...headers } });
    const body = Buffer.from(await reply.arrayBuffer());
    const pick = ['content-type', 'content-length', 'content-range', 'etag', 'accept-ranges', 'content-disposition', 'cache-control'];
    return { status: reply.status, headers: Object.fromEntries(pick.map((name) => [name, reply.headers.get(name)])),
      body: raw ? sha(body) : body.toString('utf8') };
  };
  const everything = async () => {
    const answers: Record<string, Answer> = {};
    for (const folder of ['site/data/raw', 'site/data/raw/pages', 'site/data/raw/pages/deep/er', 'site/data/raw/empty-folder', 'site/data/raw/nope'])
      answers[`stat ${folder}`] = await request(folder, false);
    for (const file of ['site/data/raw/link', 'site/data/raw/empty.txt', 'site/data/raw/video.bin']) answers[`stat ${file}`] = await request(file, false);
    const etag = (await request('site/data/raw/video.bin', true, { range: 'bytes=0-0' })).headers.etag!;
    const size = 40 * 1024 * 1024;
    const asks: Record<string, Record<string, string>> = {
      whole: {}, first: { range: 'bytes=0-0' }, middle: { range: 'bytes=1000000-3000000' }, tail: { range: `bytes=${size - 1024 * 1024}-` },
      suffix: { range: 'bytes=-100' }, past: { range: `bytes=${size}-` }, beyond: { range: `bytes=5-${size * 2}` },
      cached: { 'if-none-match': etag }, stale: { 'if-match': '"not-the-version"' }, current: { 'if-match': etag, range: 'bytes=10-20' },
      // If-Range: a range only of the version the client holds, else the whole file.
      'if-range same': { 'if-range': etag, range: 'bytes=10-20' }, 'if-range changed': { 'if-range': '"an-older-version"', range: 'bytes=10-20' },
      'if-range weak': { 'if-range': `W/${etag}`, range: 'bytes=10-20' }, 'if-range date': { 'if-range': 'Wed, 21 Oct 2015 07:28:00 GMT', range: 'bytes=10-20' },
    };
    for (const [name, headers] of Object.entries(asks)) answers[`raw video ${name}`] = await request('site/data/raw/video.bin', true, headers);
    answers['head video'] = await request('site/data/raw/video.bin', true, {}, 'HEAD');
    answers['head video range'] = await request('site/data/raw/video.bin', true, { range: 'bytes=5-9' }, 'HEAD');
    for (const file of ['notes.md', 'empty.txt', 'pages/a.txt']) {
      answers[`raw ${file}`] = await request(`site/data/raw/${file}`, true);
      answers[`raw ${file} range`] = await request(`site/data/raw/${file}`, true, { range: 'bytes=2-5' });
    }
    for (const folder of ['site/data/raw', 'site/data/raw/pages', 'site']) {
      const reply = await fetch(`${f.server.url}/api/projects/${f.project.id}/files/manifest?path=${encodeURIComponent(folder)}`,
        { headers: { authorization: `Bearer ${f.viewer}` } });
      answers[`manifest ${folder}`] = { status: reply.status, headers: {}, body: await reply.text() };
    }
    return answers;
  };
  const before = runs();
  // The restic path must not have read anything the native reader caches first: binary runs first.
  const { native, binary } = await bothWays(everything);
  expect(runs()).toBeGreaterThan(before);
  for (const key of Object.keys(binary)) expect(native[key], key).toEqual(binary[key]);
  expect(native['raw video tail']!.status).toBe(206);
  expect(native['raw video past']!.status).toBe(416);
  expect(native['raw video cached']!.status).toBe(304);
  expect(native['raw video stale']!.status).toBe(412);
  expect(native['raw video if-range same']).toMatchObject({ status: 206, headers: { 'content-range': `bytes 10-20/${40 * 1024 * 1024}` } });
  for (const changed of ['changed', 'weak', 'date'])
    expect(native[`raw video if-range ${changed}`], changed).toEqual(native['raw video whole']);
  expect(JSON.parse(native['stat site/data/raw/link']!.body)).toMatchObject({ kind: 'symlink', target: 'pages/a.txt' });

  // Natively: not one restic process, and the end of the 40 MiB file costs the blobs that hold it.
  process.env.KARMAX_RESTIC_NATIVE = '1';
  cleanups.push(() => { delete process.env.KARMAX_RESTIC_NATIVE; });
  forgetReads();
  const counted = runs();
  reads.reset();
  const tail = await request('site/data/raw/video.bin', true, { range: `bytes=${40 * 1024 * 1024 - 1024 * 1024}-` });
  expect(tail.body).toBe(sha(seeded('video', 40 * 1024 * 1024).subarray(39 * 1024 * 1024)));
  expect(reads.bytes()).toBeLessThan(10 * 1024 * 1024);
  await everything();
  expect(runs()).toBe(counted);
}, 300_000);

it('reads an on-demand version (in parts) the same natively, and goes back to restic with KARMAX_RESTIC_NATIVE=0', async () => {
  const f = await projectFilesFixture(cleanups);
  const parts = await f.store.createResourceAttachment({ organizationId: f.project.organizationId!, projectId: f.project.id,
    name: 'corpus', driver: 'volume@1', target: { kind: 'path', path: 'data/corpus' }, access: 'write', isolation: 'fork',
    source: {}, credentialHandles: [], publish: 'review', onDemand: true });
  const revision = await f.resources.importFiles(parts.id, [
    { path: 'mt/one.txt', data: Buffer.from('one\n') }, { path: 'mt/deep/two.txt', data: Buffer.from('two\n') },
    { path: 'ocr/page.json', data: Buffer.from('{"page":1}\n') }, { path: 'top.txt', data: Buffer.from('beside the folders\n') },
  ]);
  // Wherever the split happens, the version Files reads is in parts.
  const current = (await f.store.getResourceRevision((await f.store.getResourceAttachment(parts.id))!.currentRevisionId!))!;
  expect(Object.keys(storedRef(current).parts ?? {}).sort()).toEqual(['.', 'mt', 'ocr']);
  expect(revision.id).toBeTruthy();
  const runs = countResticRuns(f.dir);
  const read = async () => {
    const out: Record<string, unknown> = {};
    for (const at of ['site/data/corpus', 'site/data/corpus/mt', 'site/data/corpus/mt/deep', 'site/data/corpus/top.txt'])
      out[at] = await (await f.get(at, f.viewer)).json();
    for (const at of ['site/data/corpus/mt/deep/two.txt', 'site/data/corpus/top.txt']) out[`raw ${at}`] = await (await f.get(at, f.viewer, true)).text();
    out.manifest = await (await fetch(`${f.server.url}/api/projects/${f.project.id}/files/manifest?path=site/data/corpus`,
      { headers: { authorization: `Bearer ${f.viewer}` } })).json();
    return out;
  };
  const before = runs();
  const { native, binary } = await bothWays(read);
  const binaryRuns = runs() - before;
  expect(binaryRuns).toBeGreaterThan(0);
  expect(native).toEqual(binary);
  expect((native.manifest as { files: Array<{ path: string }> }).files.map((file) => file.path)).toEqual(['mt/deep/two.txt', 'mt/one.txt', 'ocr/page.json', 'top.txt']);
  // The escape hatch again, on a fresh read: restic runs.
  process.env.KARMAX_RESTIC_NATIVE = '0';
  cleanups.push(() => { delete process.env.KARMAX_RESTIC_NATIVE; });
  const counted = runs();
  expect(await (await f.get('site/data/corpus/ocr/page.json', f.viewer, true)).text()).toBe('{"page":1}\n');
  expect(runs()).toBeGreaterThan(counted);
}, 300_000);

it('serves other files at once while a client that stopped reading a range stays connected', async () => {
  const MiB = 1024 * 1024;
  const f = await projectFilesFixture(cleanups);
  const source = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-native-paused-'));
  cleanups.push(() => fs.rmSync(source, { recursive: true, force: true }));
  fs.writeFileSync(path.join(source, 'video.bin'), seeded('video', 40 * MiB));
  fs.writeFileSync(path.join(source, 'small.txt'), seeded('small', 10_000));
  fs.writeFileSync(path.join(source, 'six.bin'), seeded('six', 6 * MiB));
  await f.resources.importDirectory(f.data.id, source);
  const previous = { native: process.env.KARMAX_RESTIC_NATIVE, cap: process.env.KARMAX_RESTIC_NATIVE_READ_MB };
  process.env.KARMAX_RESTIC_NATIVE = '1';
  process.env.KARMAX_RESTIC_NATIVE_READ_MB = '20';
  cleanups.push(() => {
    for (const [name, value] of [['KARMAX_RESTIC_NATIVE', previous.native], ['KARMAX_RESTIC_NATIVE_READ_MB', previous.cap]] as const)
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
  });
  forgetReads();
  const url = (file: string) => `${f.server.url}/api/projects/${f.project.id}/files/raw?path=${encodeURIComponent(`site/data/raw/${file}`)}`;
  // Players that read the start of the file or of a range and then stop
  // reading, still connected.
  const paused = await Promise.all([0, 8, 16, 24].map((at) => new Promise<http.ClientRequest>((resolve, reject) => {
    const request = http.get(url('video.bin'), { headers: { authorization: `Bearer ${f.viewer}`, ...(at ? { range: `bytes=${at * MiB}-` } : {}) } }, (response) => {
      if (response.statusCode !== (at ? 206 : 200)) reject(new Error(`status ${response.statusCode}`));
      response.once('data', () => { response.pause(); resolve(request); });
    });
    request.on('error', reject);
  })));
  cleanups.push(() => { for (const request of paused) request.destroy(); });
  // Let the server fill its socket buffers and stop at the read budget.
  await new Promise((resolve) => setTimeout(resolve, 500));
  const timed = async (file: string, headers: Record<string, string> = {}) => {
    const began = Date.now();
    const reply = await fetch(url(file), { headers: { authorization: `Bearer ${f.viewer}`, ...headers } });
    const body = sha(Buffer.from(await reply.arrayBuffer()));
    return { status: reply.status, body, ms: Date.now() - began };
  };
  const small = await timed('small.txt');
  const tail = await timed('six.bin', { range: `bytes=${5 * MiB}-` });
  expect(small).toMatchObject({ status: 200, body: sha(seeded('small', 10_000)) });
  expect(tail).toMatchObject({ status: 206, body: sha(seeded('six', 6 * MiB).subarray(5 * MiB)) });
  expect(small.ms).toBeLessThan(1_000);
  expect(tail.ms).toBeLessThan(1_000);
  expect(readBudget.held).toBeLessThanOrEqual(20 * MiB);
  // The clients gone, everything they held is given back.
  for (const request of paused) request.destroy();
  for (let tries = 0; readBudget.held && tries < 50; tries++) await new Promise((resolve) => setTimeout(resolve, 100));
  expect(readBudget.held).toBe(0);
}, 300_000);
