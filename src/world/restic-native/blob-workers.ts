import os from 'node:os';
import { Worker } from 'node:worker_threads';
import type { CipherKey } from './crypto.js';
import type { BlobWorkerReply, BlobWorkerRequest } from './blob-worker.js';

/**
 * The writer's worker threads (wiki planned/files-drive D1): chunking a file
 * (restic's chunker and SHA-256, ~200 MiB/s in JavaScript) and sealing its new
 * blobs (zstd, AES-256-CTR, Poly1305-AES, ~200 MiB/s) would otherwise hold the
 * gateway's main thread for ~10 s of every GiB uploaded. One file's chunking
 * stays on one worker (its chunker is a stream's state); seals go to whichever
 * worker has least to do. Started on first use, stopped after a minute
 * without work; they never keep the process alive. Two threads (one on a
 * machine of one or two cores): one chunks while both seal, ~125 MiB/s per
 * upload. More barely add to that (the chunker is serial), and each holds
 * ~100 MB more while busy: V8 frees a worker's large buffers lazily.
 */

const IDLE_MS = 60_000;
/** The worker's code is TypeScript: it registers tsx's loader (as the gateway
 * runs, `--import tsx`), then loads it, whatever started this process (a
 * `--import` in a worker's execArgv does not reach its entry module). */
const BOOT = `import(${JSON.stringify(import.meta.resolve('tsx/esm/api'))}).then(({ register }) => { register(); `
  + `return import(${JSON.stringify(new URL('./blob-worker.ts', import.meta.url).href)}); })`;

interface Pending { resolve(reply: BlobWorkerReply): void; reject(error: Error): void }
interface Slot { worker: Worker; pending: Map<number, Pending>; load: number; sessions: number }

export class BlobWorkers {
  private slots: Slot[] = [];
  private nextId = 1;
  private nextSession = 1;
  private idle: NodeJS.Timeout | undefined;

  constructor(private readonly size = () => Math.max(1, Math.min(2, os.availableParallelism() - 1))) {}

  /** A chunking session for one file, on the worker with fewest sessions. */
  chunker(polynomial: string): ChunkSession {
    const slot = this.pick((candidate) => candidate.sessions);
    slot.sessions++;
    const session = this.nextSession++;
    let ended = false;
    const ask = async (data: Uint8Array | undefined, end: boolean, rest = false) => {
      // A copy of just these bytes, moved to the worker (a view's whole buffer would be cloned).
      const buffer = data ? new Uint8Array(data).buffer : undefined;
      const reply = await this.call(slot, { op: 'chunk', id: 0, session, polynomial, ...(buffer ? { data: buffer } : {}), ...(end ? { end } : {}),
        ...(rest ? { rest } : {}) }, buffer ? [buffer] : [], data?.length ?? 0);
      if (!('chunks' in reply)) throw new Error('the chunker answered something else');
      return reply;
    };
    const send = async (data: Uint8Array | undefined, end: boolean) =>
      (await ask(data, end)).chunks.map((chunk) => ({ id: chunk.id, data: Buffer.from(chunk.data) }));
    const finish = () => { if (!ended) { ended = true; slot.sessions--; } };
    return {
      push: (data) => send(data, false).catch((error) => { finish(); throw error; }),
      end: () => send(undefined, true).finally(finish),
      rest: () => ask(undefined, true, true).then((reply) => Buffer.from(reply.rest ?? new ArrayBuffer(0))).finally(finish),
      drop: () => { if (ended) return; finish(); if (this.slots.includes(slot)) slot.worker.postMessage({ op: 'drop', session } satisfies BlobWorkerRequest); },
    };
  }

  /** A blob as a pack stores it: compressed (format 2), then encrypted. */
  async seal(key: CipherKey, compress: boolean, plaintext: Uint8Array): Promise<Buffer> {
    const slot = this.pick((candidate) => candidate.load);
    const buffer = new Uint8Array(plaintext).buffer;
    const reply = await this.call(slot, { op: 'seal', id: 0, key, compress, data: buffer }, [buffer], plaintext.length);
    if (!('stored' in reply)) throw new Error('the sealer answered something else');
    return Buffer.from(reply.stored);
  }

  /** Stop every worker (tests; work in flight fails). */
  async close(): Promise<void> {
    const slots = this.slots;
    this.slots = [];
    if (this.idle) clearTimeout(this.idle);
    await Promise.all(slots.map((slot) => slot.worker.terminate()));
  }

  private pick(by: (slot: Slot) => number): Slot {
    if (this.idle) { clearTimeout(this.idle); this.idle = undefined; }
    const least = this.slots.reduce<Slot | undefined>((best, slot) => (!best || by(slot) < by(best) ? slot : best), undefined);
    if (least && (by(least) === 0 || this.slots.length >= this.size())) return least;
    return this.start();
  }

  private start(): Slot {
    const worker = new Worker(BOOT, { eval: true, resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 8 } });
    worker.unref();
    const slot: Slot = { worker, pending: new Map(), load: 0, sessions: 0 };
    const fail = (error: Error) => {
      this.slots = this.slots.filter((candidate) => candidate !== slot);
      for (const pending of slot.pending.values()) pending.reject(error);
      slot.pending.clear();
    };
    worker.on('message', (reply: BlobWorkerReply) => {
      const pending = slot.pending.get(reply.id);
      if (!pending) return;
      slot.pending.delete(reply.id);
      if ('error' in reply) pending.reject(new Error(`the writer's worker failed: ${reply.error}`));
      else pending.resolve(reply);
    });
    worker.on('error', fail);
    worker.on('exit', (code) => fail(new Error(`the writer's worker stopped (exit ${code})`)));
    this.slots.push(slot);
    return slot;
  }

  private call(slot: Slot, request: BlobWorkerRequest & { id: number }, transfer: ArrayBuffer[], bytes: number): Promise<BlobWorkerReply> {
    if (!this.slots.includes(slot)) return Promise.reject(new Error("the writer's worker stopped"));
    const id = this.nextId++;
    slot.load += bytes;
    if (!slot.pending.size) slot.worker.ref();
    return new Promise<BlobWorkerReply>((resolve, reject) => {
      slot.pending.set(id, { resolve, reject });
      try { slot.worker.postMessage({ ...request, id }, transfer); }
      catch (error) { slot.pending.delete(id); reject(error); }
    }).finally(() => {
      slot.load -= bytes;
      if (!slot.pending.size) slot.worker.unref();
      if (this.slots.every((candidate) => !candidate.pending.size && !candidate.sessions)) this.idleSoon();
    });
  }

  private idleSoon(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => { void this.close(); }, IDLE_MS);
    this.idle.unref();
  }
}

/** One file's chunker in a worker: chunks (with their ids) as they complete. */
export interface ChunkSession {
  push(data: Uint8Array): Promise<Array<{ id: string; data: Buffer }>>;
  end(): Promise<Array<{ id: string; data: Buffer }>>;
  /** End the session without its last chunk: the bytes after the last cut, uncut (Chunker.rest). */
  rest(): Promise<Buffer>;
  /** Give up the file (its chunker's bytes are dropped). */
  drop(): void;
}

/** The process's pool. */
export const blobWorkers = new BlobWorkers();
