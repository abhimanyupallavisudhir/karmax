// Large uploads to a person's computer (#1815, wiki features/browser-capabilities § Large files), on tavya's side:
// the agent's tool stages a file in chunks (prepareUpload), tavya keeps them for that person's relay only
// (PersonBrowserUploads), counts what reaches their computer against their day, and deletes the staged copy once it
// arrived. The relay's side is tests/relay-transfers.test.ts; the whole path in a real browser is
// tests/computer-browser.browser.test.ts.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { LocalObjectStore, type ObjectStore } from '../src/store/objects.js';
import { PERSON_BROWSER_UPLOAD_CHUNK_BYTES as CHUNK, PERSON_BROWSER_UPLOAD_DAY_MAX_BYTES, PERSON_BROWSER_UPLOAD_FILE_MAX_BYTES, prepareUpload,
  type UploadIO } from '../src/domain/person-browser-tool.js';
import { PERSON_BROWSER_UPLOAD_KEEP_MS, PersonBrowserUploads, UploadRefused } from '../src/platform/person-browser-uploads.js';
import { objectFamily } from '../src/store/object-reconciliation.js';

let dir: string;
let store: Store;
let objects: LocalObjectStore;
let now: number;
let uploads: PersonBrowserUploads;
const sha = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'person-uploads-'));
  store = await Store.create(':memory:');
  objects = new LocalObjectStore(path.join(dir, 'objects'));
  now = Date.UTC(2026, 11, 27, 12);
  uploads = new PersonBrowserUploads({ store, objects: () => objects, now: () => now });
});
afterEach(async () => {
  await store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The agent's tool against tavya's uploads, as the routes connect them; `log` records what crossed. */
function agentIO(files: Record<string, Buffer>, owner = 'user_abhi', taskId = 'task_1', log: string[] = [], store_: ObjectStore = objects): UploadIO {
  return {
    size: async (file) => files[file]!.length,
    read: async (file, start, end) => { log.push(`read ${file} ${start}-${end}`); return files[file]!.subarray(start, end); },
    request: async (_method, route, body: any) => {
      try {
        if (route === '/api/person-browser/uploads') return await uploads.create({ taskId, owner, name: body.name, size: body.size });
        const chunk = /^\/api\/person-browser\/uploads\/([^/]+)\/chunks\/(\d+)$/.exec(route);
        if (chunk) return await uploads.chunk(chunk[1]!, taskId, Number(chunk[2]), body.sha256);
        const complete = /^\/api\/person-browser\/uploads\/([^/]+)\/complete$/.exec(route);
        if (complete) return await uploads.complete(complete[1]!, taskId, body.sha256);
      } catch (error) {
        if (error instanceof UploadRefused) return { status: 'refused', code: error.code, reason: error.message };
        throw error;
      }
      throw new Error(`no route ${route}`);
    },
    put: async (target, bytes) => {
      log.push(`put ${'url' in target ? target.url : target.path} ${bytes.length}`);
      if ('url' in target) {
        // A presigning store: the address names the key and the checksum it was signed with, which the store enforces.
        const { pathname, searchParams } = new URL(target.url);
        if (Buffer.from(target.headers!['x-amz-checksum-sha256']!, 'base64').toString('hex') !== searchParams.get('sha256') || sha(bytes) !== searchParams.get('sha256'))
          throw new Error('BadDigest');
        return store_.put(pathname.slice(1), bytes);
      }
      const [, id, index] = /uploads\/([^/]+)\/chunks\/(\d+)\/data$/.exec(target.path)!;
      return uploads.putChunk(id!, taskId, Number(index), bytes);
    },
  };
}

describe('prepareUpload (the agent’s side)', () => {
  it('up to 10 MB in all goes with the command, as before; more is staged, a chunk at a time, and named by its upload', async () => {
    const small = { 'a.txt': Buffer.from('hello') };
    expect(await prepareUpload(['a.txt'], agentIO(small), {})).toEqual({ files: [{ name: 'a.txt', type: 'text/plain', data: Buffer.from('hello').toString('base64') }] });

    const big = crypto.randomBytes(2 * CHUNK + 12345);
    const log: string[] = [];
    const staged = await prepareUpload(['dist/tavya-1.3.2-x64.appx'], agentIO({ 'dist/tavya-1.3.2-x64.appx': big }, undefined, undefined, log), { browser: 'computer' });
    expect(staged).toEqual({ uploads: [expect.stringMatching(/^pbu_[0-9a-f]{24}$/)] });
    const id = (staged as { uploads: string[] }).uploads[0]!;
    // One pass over the file, in chunks; each chunk sent once, to tavya itself (this store has no addresses of its own).
    expect(log.filter((line) => line.startsWith('read'))).toEqual([`read dist/tavya-1.3.2-x64.appx 0-${CHUNK}`,
      `read dist/tavya-1.3.2-x64.appx ${CHUNK}-${2 * CHUNK}`, `read dist/tavya-1.3.2-x64.appx ${2 * CHUNK}-${big.length}`]);
    expect(log.filter((line) => line.startsWith('put'))).toEqual([0, 1, 2].map((n) => `put /api/person-browser/uploads/${id}/chunks/${n}/data ${n < 2 ? CHUNK : 12345}`));
    const [file] = await uploads.receivable([id], 'task_1', 'user_abhi');
    expect(file).toMatchObject({ upload: id, name: 'tavya-1.3.2-x64.appx', type: 'application/vnd.ms-appx', size: big.length, sha256: sha(big), chunkBytes: CHUNK });
    expect(file!.chunks).toEqual([0, 1, 2].map((n) => sha(big.subarray(n * CHUNK, (n + 1) * CHUNK))));
    expect(sha(Buffer.concat(await Promise.all([0, 1, 2].map((n) => objects.get(`person-uploads/task_1/${id}/${n}`)))))).toBe(sha(big));

    // The same file again (the agent repeats the call): nothing is sent again; a changed chunk only is.
    const again: string[] = [];
    expect(await prepareUpload(['dist/tavya-1.3.2-x64.appx'], agentIO({ 'dist/tavya-1.3.2-x64.appx': big }, undefined, undefined, again), {})).toEqual({ uploads: [id] });
    expect(again.filter((line) => line.startsWith('put'))).toEqual([]);
    const changed = Buffer.from(big);
    changed[CHUNK + 5]! ^= 0xff;
    const third: string[] = [];
    await prepareUpload(['dist/tavya-1.3.2-x64.appx'], agentIO({ 'dist/tavya-1.3.2-x64.appx': changed }, undefined, undefined, third), {});
    expect(third.filter((line) => line.startsWith('put'))).toEqual([`put /api/person-browser/uploads/${id}/chunks/1/data ${CHUNK}`]);
    expect((await uploads.receivable([id], 'task_1', 'user_abhi'))[0]!.sha256).toBe(sha(changed));
  });

  it('with a store that has addresses, each chunk goes straight to it, bound to its SHA-256; one lost on the way is sent again', async () => {
    const signed: string[] = [];
    let lose = 1;
    const presigning = Object.assign(Object.create(objects) as LocalObjectStore, {
      presign: async (method: string, key: string, _seconds: number, options: { sha256?: string } = {}) => {
        signed.push(`${method} ${key}`);
        return `https://store.example/${key}${options.sha256 ? `?sha256=${options.sha256}` : ''}`;
      },
      head: async (key: string) => fs.promises.stat(path.join(dir, 'objects', key)).then((stat) => ({ bytes: stat.size, etag: '' }), () => undefined),
    });
    uploads = new PersonBrowserUploads({ store, objects: () => presigning, now: () => now });
    const big = crypto.randomBytes(CHUNK + 10);
    const io = agentIO({ 'v.mp4': big });
    const put = io.put;
    // The store "loses" the second chunk's first PUT (it answered, but holds nothing): complete names it, and it goes again.
    io.put = async (target, bytes) => { if ('url' in target && target.url.includes('/1?') && lose-- > 0) return; return put(target, bytes); };
    const staged = await prepareUpload(['v.mp4'], io, {}) as { uploads: string[] };
    const id = staged.uploads[0]!;
    expect(signed).toEqual([`PUT person-uploads/task_1/${id}/0`, `PUT person-uploads/task_1/${id}/1`, `PUT person-uploads/task_1/${id}/1`]);
    expect(await uploads.receivable([id], 'task_1', 'user_abhi')).toHaveLength(1);
    // The relay gets the store's own short-lived address for a chunk, never the bytes through tavya.
    expect(await uploads.relayChunk(id, 'user_abhi', 1)).toEqual({ url: `https://store.example/person-uploads/task_1/${id}/1` });
  });

  it('tavya’s refusals reach the agent as they are, before a byte moves', async () => {
    const io = agentIO({ 'huge.iso': Buffer.alloc(0) });
    io.size = async () => PERSON_BROWSER_UPLOAD_FILE_MAX_BYTES + 1;
    expect(await prepareUpload(['huge.iso'], io, {})).toEqual({ answer: { status: 'refused', code: 'too_large', reason: expect.stringMatching(/huge\.iso is 5 GB: files up to 5 GB/) } });
    expect(await prepareUpload([], io, {})).toEqual({ answer: expect.objectContaining({ status: 'refused', reason: expect.stringMatching(/needs file_path/) }) });
  });
});

describe('PersonBrowserUploads (tavya’s side)', () => {
  const stage = async (bytes: Buffer, options: { owner?: string; taskId?: string; name?: string } = {}) => {
    const staged = await prepareUpload([options.name ?? 'f.bin'], agentIO({ [options.name ?? 'f.bin']: bytes }, options.owner, options.taskId), {}) as { uploads: string[] };
    return staged.uploads[0]!;
  };

  it('only the task that staged a file may name it, and only for the person it was staged for', async () => {
    const id = await stage(crypto.randomBytes(CHUNK + 1));
    await expect(uploads.receivable([id], 'task_other', 'user_abhi')).rejects.toThrow(/No such upload of this task/);
    await expect(uploads.receivable([id], 'task_1', 'user_jane')).rejects.toThrow(/staged for another person’s computer/);
    await expect(uploads.chunk(id, 'task_other', 0, 'a'.repeat(64))).rejects.toThrow(/No such upload of this task/);
    // Their relay only: another person's sign-in gets nothing.
    await expect(uploads.relayChunk(id, 'user_jane', 0)).rejects.toThrow(/No such upload/);
    // A chunk sent to tavya itself must be what was announced.
    const fresh = await uploads.create({ taskId: 'task_1', owner: 'user_abhi', name: 'g.bin', size: 20 });
    await uploads.chunk(fresh.id, 'task_1', 0, sha(Buffer.from('x'.repeat(20))));
    await expect(uploads.putChunk(fresh.id, 'task_1', 0, Buffer.from('y'.repeat(20)))).rejects.toThrow(/not what was announced/);
    // Not complete yet: not receivable.
    await expect(uploads.receivable([fresh.id], 'task_1', 'user_abhi')).rejects.toThrow(/not reached tavya whole/);
  });

  it('what reaches a person’s computer counts against their day once per chunk; a file that would pass the day is refused up front', async () => {
    const id = await stage(crypto.randomBytes(CHUNK + 100));
    // Registered, not fetched yet: on its way, and counted as such.
    expect(await uploads.today('user_abhi')).toEqual({ used: 0, pending: CHUNK + 100 });
    // Each fetch is read to its end, as the relay reads it.
    const fetch = async (index: number) => { const got = await uploads.relayChunk(id, 'user_abhi', index); if ('body' in got) for await (const _ of got.body) { /* read */ } };
    await fetch(0);
    await fetch(0);
    await fetch(1);
    expect(await uploads.today('user_abhi')).toEqual({ used: CHUNK + 100, pending: 0 });
    // Files registered but not fetched yet count as on their way: today's rest is what new files may take, and one
    // byte more is refused, naming the cap (two files of the largest size fit; a third does not).
    const max = PERSON_BROWSER_UPLOAD_FILE_MAX_BYTES;
    await uploads.create({ taskId: 'task_2', owner: 'user_abhi', name: 'one.mkv', size: max });
    await uploads.create({ taskId: 'task_2', owner: 'user_abhi', name: 'two.mkv', size: max });
    const left = PERSON_BROWSER_UPLOAD_DAY_MAX_BYTES - (CHUNK + 100) - 2 * max;
    await expect(uploads.create({ taskId: 'task_2', owner: 'user_abhi', name: 'three.mkv', size: left + 1 })).rejects.toThrow(/15 GB a day to a person’s computer/);
    await expect(uploads.create({ taskId: 'task_2', owner: 'user_abhi', name: 'three.mkv', size: left })).resolves.toMatchObject({ id: expect.any(String) });
    // Another person's day is their own; tomorrow is a new day.
    await expect(uploads.create({ taskId: 'task_2', owner: 'user_jane', name: 'three.mkv', size: max })).resolves.toBeTruthy();
    now += 24 * 3600_000;
    expect((await uploads.today('user_abhi')).used).toBe(0);
  });

  it('once their relay has the whole file its staged copy goes at once, and the task waiting on it hears when all its files are there', async () => {
    const a = await stage(crypto.randomBytes(CHUNK + 1), { name: 'a.bin' });
    const b = await stage(crypto.randomBytes(CHUNK + 2), { name: 'b.bin' });
    await uploads.awaited([a, b], 'task_1');
    expect(await uploads.received('user_jane', a)).toBeUndefined();
    expect(await uploads.received('user_abhi', a)).toMatchObject({ upload: { id: a, awaitedBy: 'task_1' }, allThere: false });
    expect(fs.existsSync(path.join(dir, 'objects', 'person-uploads', 'task_1', a))
      && fs.readdirSync(path.join(dir, 'objects', 'person-uploads', 'task_1', a)).length).toBeFalsy();
    // Said twice (a relay that reconnected): told once.
    expect(await uploads.received('user_abhi', a)).toBeUndefined();
    expect(await uploads.received('user_abhi', b)).toMatchObject({ allThere: true });
    await expect(uploads.relayChunk(a, 'user_abhi', 0)).rejects.toThrow(/No such upload/);
  });

  it('repeated once it arrived (the agent was told to): the same file needs no byte; another under its name is staged afresh', async () => {
    const bytes = crypto.randomBytes(CHUNK + 7);
    const id = await stage(bytes);
    await uploads.received('user_abhi', id);
    const log: string[] = [];
    expect(await prepareUpload(['f.bin'], agentIO({ 'f.bin': bytes }, undefined, undefined, log), {})).toEqual({ uploads: [id] });
    expect(log.filter((line) => line.startsWith('put'))).toEqual([]);
    // Still the file on their computer: receivable as it was, and it costs their day nothing more.
    expect((await uploads.receivable([id], 'task_1', 'user_abhi'))[0]!.sha256).toBe(sha(bytes));
    expect(await uploads.wasReceived(id)).toBe(true);
    // A changed file of that name: every chunk goes again (the staged copy was deleted once it arrived), and their
    // computer receives it anew.
    const changed = Buffer.from(bytes);
    changed[3]! ^= 0xff;
    const again: string[] = [];
    expect(await prepareUpload(['f.bin'], agentIO({ 'f.bin': changed }, undefined, undefined, again), {})).toEqual({ uploads: [id] });
    expect(again.filter((line) => line.startsWith('put'))).toHaveLength(2);
    expect(await uploads.wasReceived(id)).toBe(false);
    expect((await uploads.receivable([id], 'task_1', 'user_abhi'))[0]!.sha256).toBe(sha(changed));
    // Lost on their computer (its relay restarted): the next call sends it all again.
    await uploads.received('user_abhi', id);
    await uploads.lost(id, 'task_1');
    const third: string[] = [];
    await prepareUpload(['f.bin'], agentIO({ 'f.bin': changed }, undefined, undefined, third), {});
    expect(third.filter((line) => line.startsWith('put'))).toHaveLength(2);
  });

  it('a staged file nobody received is deleted after a day, with its chunks; the reconciliation knows its objects', async () => {
    const id = await stage(crypto.randomBytes(CHUNK + 1));
    expect(objectFamily(`person-uploads/task_1/${id}/0`)).toEqual({ family: 'large upload for a person’s computer', owned: true });
    expect(await store.objectKeyReferenced(`person-uploads/task_1/${id}/0`)).toBe(true);
    now += PERSON_BROWSER_UPLOAD_KEEP_MS - 1;
    expect(await uploads.sweep()).toBe(0);
    now += 2;
    expect(await uploads.sweep()).toBe(1);
    expect(fs.readdirSync(path.join(dir, 'objects', 'person-uploads', 'task_1', id))).toEqual([]);
    expect(await store.objectKeyReferenced(`person-uploads/task_1/${id}/0`)).toBe(false);
    await expect(uploads.receivable([id], 'task_1', 'user_abhi')).rejects.toThrow(/No such upload/);
  });
});
