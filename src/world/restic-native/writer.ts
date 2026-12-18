import { phase } from '../../util/phases.js';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import type { IndexFile } from './blob-index.js';
import type { WritableKind } from './backend.js';
import { blobWorkers, type ChunkSession } from './blob-workers.js';
import { MIN_CHUNK } from './chunker.js';
import { encrypt, sha256 } from './crypto.js';
import { RepositoryIntegrityError, type BlobType, type PackedBlob } from './format.js';
import { repositoryKey, type NativeRepository, type Snapshot } from './repository.js';
import { writeBudget } from './write-budget.js';

/**
 * tavya's writer of restic repositories (wiki planned/files-drive D1): what a
 * restic `backup` adds, for the files one change writes. Content is cut by
 * restic's chunker with the repository's polynomial (chunker.ts), so it is the
 * same blobs a world's save makes of the same bytes; a blob the index already
 * lists is not stored again. New blobs go into packs as restic packs them
 * (one blob type per pack, each blob encrypted on its own and, in format 2,
 * zstd-compressed first; the header encrypted at the end; at most PACK_BYTES),
 * then one index file lists them. Append-only: it never replaces or deletes a
 * file, only adds them (and removes its own lock, lock.ts) — except, after a
 * failure, the packs it stored itself that no index lists yet ({@link abandon}).
 *
 * Run it holding the repository's lock (lock.ts): a pack uploaded but not yet
 * in an index is exactly what a concurrent prune deletes.
 *
 * Nothing waits for ever (wiki planned/files-drive § Native writer failures):
 * a source that sends nothing for STALL_MS, or a file the storage has not
 * stored STALL_MS after it was sent, fails the write (RepositoryWriteStalled),
 * so a hung upload gives its share of the write budget back, and the
 * repository's lock with the write.
 */

/** restic's default pack size: a pack is closed before it would pass it. */
export const PACK_BYTES = 16 * 1024 * 1024;
/** Packs uploaded at once (each holds up to PACK_BYTES until stored): restic's
 * own default (`-o s3.connections=5`). One PUT to R2 runs at ~13 MiB/s, so two
 * held a large write to ~22 MiB/s, slower than restic (the round trip,
 * benchmarks/results/files-roundtrip-2026-12-17.md). */
const UPLOADS = 5;
/** Plaintext bytes of one file being sealed at once (each worker's share in its queue). */
const SEALING = 64 * 1024 * 1024;
const zstdCompress = promisify(zlib.zstdCompress);
/** How long a write waits for its source's next bytes, or for the storage to
 * store one file (a 16 MiB pack: at least ~140 KiB/s), before it fails:
 * `KARMAX_RESTIC_NATIVE_STALL_MS`, default 2 minutes. */
const STALL_MS = 2 * 60_000;
export function stallMs(): number {
  const configured = Number(process.env.KARMAX_RESTIC_NATIVE_STALL_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : STALL_MS;
}

/** A write stopped waiting: its source sent nothing (`source`), or the storage did not store a file (`storage`), for STALL_MS. */
export class RepositoryWriteStalled extends Error {
  constructor(readonly side: 'source' | 'storage') {
    super(side === 'source' ? 'the upload stopped sending: nothing was saved, send it again'
      : 'the storage stopped answering: nothing was saved, try again');
    this.name = 'RepositoryWriteStalled';
  }
}

/** What a write added, as restic's snapshot summary counts it. */
export interface WriterStats { dataBlobs: number; treeBlobs: number; dataAdded: number; dataAddedPacked: number; packs: number }

interface OpenPack { blobs: PackedBlob[]; parts: Buffer[]; bytes: number }

export class RepositoryWriter {
  readonly stats: WriterStats = { dataBlobs: 0, treeBlobs: 0, dataAdded: 0, dataAddedPacked: 0, packs: 0 };
  private readonly open: Record<BlobType, OpenPack | undefined> = { data: undefined, tree: undefined };
  /** Blobs saved by this writer (`type:id`), in a pack not yet listed by an index (or still open). */
  private readonly pending = new Set<string>();
  private readonly finished: IndexFile['packs'] = [];
  /** Packs closed and uploading: what an index written beside them lists ({@link finish}). */
  private readonly closing = new Map<string, IndexFile['packs'][number]>();
  private readonly uploads = new Set<Promise<void>>();
  private failed: unknown;
  /** Blobs being sealed in a worker, and their plaintext bytes. */
  private readonly sealing = new Set<Promise<void>>();
  private sealingBytes = 0;
  /** The last blob added to a pack: the next waits for it. */
  private packing: Promise<void> = Promise.resolve();
  private readonly compressed: boolean;
  /** Whether it has sent anything to be stored (a pack, an index, a snapshot): a failed write then asks for a prune. */
  private sent = false;

  /** `held` throws once the lock the writer works under is lost (lock.ts `check`): nothing more is stored then. */
  constructor(readonly repository: NativeRepository, private readonly options: { quota: boolean; held?: () => void }) {
    if (!repository.backend.write) throw new Error('this repository cannot be written here');
    this.compressed = repository.config.version >= 2;
  }

  /** A file's content (any size, as a stream): its blob ids and size. Its
   * first MIN_CHUNK bytes wait here: a file that small is one chunk, saved
   * at once; a larger one is chunked in a worker (blob-workers.ts) and its new
   * blobs sealed there, at most SEALING bytes at a time.
   *
   * `final` (a part of a resumable upload): asked at the end how many bytes
   * came; when it says these are not the file's last, the bytes after the
   * last cut are not stored but returned (`tail`), for the next part to
   * start with (restic's chunker starts afresh at every cut, chunker.ts). */
  async saveFile(source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, options: { final?: (size: number) => boolean } = {})
    : Promise<{ content: string[]; size: number; tail?: Buffer }> {
    const content: string[] = [];
    let size = 0;
    const head: Buffer[] = [];
    let headBytes = 0;
    let session: ChunkSession | undefined;
    const chunking: Array<Promise<Array<{ id: string; data: Buffer }>>> = [];
    const take = async (chunks: Array<{ id: string; data: Buffer }>) => { for (const chunk of chunks) content.push(await this.saveData(chunk.id, chunk.data)); };
    try {
      for await (const piece of withinStall(source)) {
        this.check();
        size += piece.length;
        if (!session) {
          // A copy: the caller may reuse its buffer.
          head.push(Buffer.from(piece));
          headBytes += piece.length;
          if (headBytes < MIN_CHUNK) continue;
          session = blobWorkers.chunker(this.repository.config.chunker_polynomial);
          chunking.push(session.push(Buffer.concat(head.splice(0))));
        } else chunking.push(session.push(piece));
        // Two pieces ahead in the chunker, then the chunks it cut are saved in order.
        while (chunking.length > 2) await take(await chunking.shift()!);
        while (this.sealingBytes > SEALING && this.sealing.size) await Promise.race(this.sealing);
      }
      const last = options.final ? options.final(size) : true;
      if (!session) {
        if (!last) { this.check(); return { content, size, tail: Buffer.concat(head) }; }
        if (headBytes) content.push(await this.saveBlob('data', Buffer.concat(head)));
      } else if (!last) {
        while (chunking.length) await take(await chunking.shift()!);
        const tail = await session.rest();
        session = undefined;
        this.check();
        return { content, size, tail };
      } else {
        chunking.push(session.end());
        while (chunking.length) await take(await chunking.shift()!);
      }
    } catch (error) {
      for (const pending of chunking) pending.catch(() => undefined);
      session?.drop();
      throw error;
    }
    this.check();
    return { content, size };
  }

  /** A blob's id, storing it unless the repository (or this writer) has it. */
  async saveBlob(type: BlobType, plaintext: Buffer): Promise<string> {
    this.check();
    const id = sha256(plaintext);
    if (!this.claim(type, id)) return id;
    // In format 2 every blob is compressed, as restic does (whatever it saves).
    const body = this.compressed ? await zstdCompress(plaintext) : plaintext;
    await this.pack(type, id, plaintext.length, encrypt(repositoryKey(this.repository), body));
    this.check();
    return id;
  }

  /** A data blob a worker chunked: its id, sealed in a worker unless known
   * (its bytes counted in the process's write budget until they are in a pack). */
  private async saveData(id: string, plaintext: Buffer): Promise<string> {
    if (!this.claim('data', id)) return id;
    const bytes = plaintext.length;
    const release = await writeBudget.sealing(bytes);
    this.sealingBytes += bytes;
    const sealing: Promise<void> = blobWorkers.seal(repositoryKey(this.repository), this.compressed, plaintext)
      .then((stored) => this.pack('data', id, bytes, stored), (error) => { this.failed ??= error; })
      .finally(() => { release(); this.sealingBytes -= bytes; this.sealing.delete(sealing); });
    this.sealing.add(sealing);
    return id;
  }

  /** Whether a blob is new (neither in the index nor saved by this writer as
   * this type); if so it is this writer's to store. */
  private claim(type: BlobType, id: string): boolean {
    const key = `${type}:${id}`;
    if (this.pending.has(key) || this.repository.has(id, type)) return false;
    this.pending.add(key);
    return true;
  }

  /** Add a sealed blob to its type's open pack, one at a time (closing a full one waits for an upload). */
  private pack(type: BlobType, id: string, length: number, stored: Buffer): Promise<void> {
    const packed = this.packing.then(async () => {
      let pack = this.open[type];
      // The pack with this blob and its header entry (41 bytes, plus the header's own 36) must stay within PACK_BYTES.
      if (pack && pack.bytes + stored.length + (pack.blobs.length + 1) * 41 + 36 > PACK_BYTES) { await this.close(type); pack = undefined; }
      pack ??= this.open[type] = { blobs: [], parts: [], bytes: 0 };
      pack.blobs.push({ id, type, offset: pack.bytes, length: stored.length, ...(this.compressed ? { uncompressedLength: length } : {}) });
      pack.parts.push(stored);
      pack.bytes += stored.length;
      if (type === 'data') { this.stats.dataBlobs++; this.stats.dataAdded += length; this.stats.dataAddedPacked += stored.length; }
      else this.stats.treeBlobs++;
    });
    this.packing = packed.catch((error) => { this.failed ??= error; });
    return this.packing;
  }

  /** A tree's id: its JSON, as restic saves trees (`{"nodes":[…]}` and a newline). */
  async saveTree(json: string): Promise<string> {
    const plaintext = Buffer.from(json, 'utf8');
    const id = await this.saveBlob('tree', plaintext);
    // Kept, so the next write on this version reads it from memory (repository.ts treeTexts).
    this.repository.wroteTree(id, plaintext);
    return id;
  }

  /** Close every pack, wait for their uploads, and save the index listing
   * them (none when nothing was new). Every blob saved is then readable. */
  async flush(): Promise<string | undefined> {
    while (this.sealing.size) await Promise.all(this.sealing);
    await this.packing;
    this.check();
    await phase('flush.packs', async () => {
      await this.close('data');
      await this.close('tree');
      while (this.uploads.size) await Promise.race(this.uploads).catch(() => undefined);
    });
    this.check();
    if (!this.finished.length) return undefined;
    const index: IndexFile = { packs: this.finished.splice(0) };
    const name = await phase('flush.index', () => this.saveUnpacked('index', index));
    this.repository.learn(name, index);
    for (const pack of index.packs) for (const blob of pack.blobs) this.pending.delete(`${blob.type}:${blob.id}`);
    return name;
  }

  /**
   * Store what is left and the version's snapshots: as {@link flush} then a
   * {@link saveUnpacked} of each snapshot, seen by others in that order —
   * every pack, then the index listing them, then the snapshots — but, where
   * the backend can stage a file (store it unseen, then record it), sent to
   * the storage at once: the index and snapshots are stored while the last
   * packs upload, and recorded only after them (task #1579: on R2 each of
   * restic's three steps is a ~0.75 s round trip). If a pack fails, nothing
   * staged is recorded (its objects go with the unrecorded writes).
   */
  async finish(snapshots: Snapshot[]): Promise<{ index?: string; snapshots: string[] }> {
    const backend = this.repository.backend;
    if (!backend.stage) {
      const index = await phase('native.flush', () => this.flush());
      const names: string[] = [];
      for (const snapshot of snapshots) names.push(await phase('native.snapshot', () => this.saveUnpacked('snapshots', snapshot)));
      return { ...(index ? { index } : {}), snapshots: names };
    }
    while (this.sealing.size) await Promise.all(this.sealing);
    await this.packing;
    this.check();
    await this.close('data');
    await this.close('tree');
    this.check();
    const listed = [...this.finished, ...this.closing.values()];
    const index: IndexFile | undefined = listed.length ? { packs: listed } : undefined;
    const files = [...(index ? [{ kind: 'index' as const, value: index as unknown }] : []),
      ...snapshots.map((value) => ({ kind: 'snapshots' as const, value: value as unknown }))]
      .map(({ kind, value }) => { const data = unpackedFile(this.repository, value); return { kind, value, data, name: sha256(data) }; });
    const staged = Promise.all(files.map((file) => this.send(file.kind,
      (signal) => backend.stage!(file.kind, file.name, file.data, { quota: this.options.quota, signal }))));
    staged.catch(() => undefined);
    await phase('flush.packs', async () => { while (this.uploads.size) await Promise.race(this.uploads).catch(() => undefined); });
    const records = await phase('flush.staged', () => staged);
    this.check();
    // Seen in restic's order: each pack was recorded as it was stored; now the index, then the snapshots.
    let next = 0;
    if (index) {
      const name = files[next]!.name;
      await records[next++]!();
      this.finished.splice(0);
      this.repository.learn(name, index);
      for (const pack of index.packs) for (const blob of pack.blobs) this.pending.delete(`${blob.type}:${blob.id}`);
    }
    await Promise.all(records.slice(next).map((record) => record()));
    for (const file of files.slice(next)) this.repository.wroteSnapshot(file.name, file.value as Snapshot, file.data.length);
    return { ...(index ? { index: files[0]!.name } : {}), snapshots: files.slice(next).map((file) => file.name) };
  }

  /** An encrypted JSON file (index, snapshot, lock), named by its stored bytes' SHA-256. */
  async saveUnpacked(kind: Exclude<WritableKind, 'data'>, value: unknown): Promise<string> {
    if (kind !== 'locks') this.check();
    const data = unpackedFile(this.repository, value);
    const name = sha256(data);
    await this.store(kind, name, data, this.options.quota && kind !== 'locks');
    if (kind === 'snapshots') this.repository.wroteSnapshot(name, value as Snapshot, data.length);
    return name;
  }

  /** Whether this writer sent anything to be stored: after a failure, what
   * it sent is in no snapshot, and only a prune removes what {@link abandon}
   * cannot (an index, a snapshot, a pack whose store answered too late). */
  get stored(): boolean { return this.sent; }

  /**
   * After a failure, still under the lock: stop, let what is under way end
   * (each step bounded by STALL_MS), and remove the packs this writer stored
   * that no index lists. Nothing else can name their blobs — another writer,
   * and restic, find blobs only through indexes — so they go at once, and
   * the quota stops counting them (usage drops by their size as their rows
   * go). One it cannot remove is left for the prune {@link stored} asks for.
   */
  async abandon(reason: unknown): Promise<void> {
    this.failed ??= reason;
    while (this.sealing.size) await Promise.allSettled(this.sealing);
    await this.packing;
    while (this.uploads.size) await Promise.allSettled(this.uploads);
    const remove = this.repository.backend.remove;
    for (const pack of this.finished.splice(0)) {
      await remove?.call(this.repository.backend, 'data', pack.id).catch((error: unknown) =>
        console.warn(`native restic writer: a pack of a failed write is left for the prune: ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  /** Store one file, given up once the storage has not stored it STALL_MS
   * after it was sent (its request aborted, so its bytes are let go). */
  private store(kind: WritableKind, name: string, data: Buffer, quota: boolean): Promise<void> {
    return this.send(kind, (signal) => this.repository.backend.write!(kind, name, data, { quota, signal }));
  }

  /** Send a file to be stored (`work`), given up as {@link store} says. */
  private send<T>(kind: WritableKind, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (kind !== 'locks') this.sent = true;
    const abort = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const stalled = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { const error = new RepositoryWriteStalled('storage'); abort.abort(error); reject(error); }, stallMs());
    });
    const sent = work(abort.signal);
    sent.catch(() => undefined);
    return Promise.race([sent, stalled]).finally(() => clearTimeout(timer));
  }

  /** Finish a pack: header (type, length, uncompressed length, id per blob)
   * encrypted after the blobs, then its length; uploaded in the background
   * (UPLOADS at once), its bytes counted in the process's write budget until stored. */
  private async close(type: BlobType): Promise<void> {
    const pack = this.open[type];
    if (!pack) return;
    this.open[type] = undefined;
    while (this.uploads.size >= UPLOADS) await Promise.race(this.uploads).catch(() => undefined);
    this.check();
    // The joined pack (blobs, encrypted header, length) until it is stored.
    const release = await writeBudget.pack(pack.bytes + pack.blobs.length * 41 + 36 + 4);
    try { this.check(); } catch (error) { release(); throw error; }
    const header = Buffer.concat(pack.blobs.map((blob) => {
      const compressed = blob.uncompressedLength !== undefined;
      const entry = Buffer.alloc(compressed ? 41 : 37);
      entry[0] = (type === 'data' ? 0 : 1) + (compressed ? 2 : 0);
      entry.writeUInt32LE(blob.length, 1);
      if (compressed) entry.writeUInt32LE(blob.uncompressedLength!, 5);
      Buffer.from(blob.id, 'hex').copy(entry, compressed ? 9 : 5);
      return entry;
    }));
    const sealed = encrypt(repositoryKey(this.repository), header);
    const length = Buffer.alloc(4);
    length.writeUInt32LE(sealed.length);
    const data = Buffer.concat([...pack.parts, sealed, length]);
    pack.parts = [];
    const name = sha256(data);
    const entry = { id: name, blobs: pack.blobs.map((blob) => ({ id: blob.id, type: blob.type, offset: blob.offset, length: blob.length,
      ...(blob.uncompressedLength !== undefined ? { uncompressed_length: blob.uncompressedLength } : {}) })) };
    this.closing.set(name, entry);
    const upload = this.store('data', name, data, this.options.quota)
      .then(() => {
        this.stats.packs++;
        this.finished.push(entry);
      }, (error) => { this.failed ??= error; })
      .finally(() => { this.closing.delete(name); release(); this.uploads.delete(upload); });
    this.uploads.add(upload);
  }

  private check(): void {
    if (this.failed) throw this.failed;
    this.options.held?.();
  }
}

/** `source`'s pieces, failing (RepositoryWriteStalled) once its next takes
 * STALL_MS. The source is then let go: destroyed if it can be (a request
 * body: its connection closes), else asked to return. */
async function* withinStall(source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  const iterator: AsyncIterator<Uint8Array> | Iterator<Uint8Array> = Symbol.asyncIterator in source
    ? (source as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]() : (source as Iterable<Uint8Array>)[Symbol.iterator]();
  let finished = false;
  try {
    for (;;) {
      let timer: NodeJS.Timeout | undefined;
      const next = await Promise.race([Promise.resolve(iterator.next()), new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const error = new RepositoryWriteStalled('source');
          (source as { destroy?: (error: Error) => void }).destroy?.(error);
          reject(error);
        }, stallMs());
      })]).finally(() => clearTimeout(timer));
      if (next.done) { finished = true; return; }
      yield next.value;
    }
  } finally {
    // Not awaited: a source stuck in its next answers its return only after it.
    if (!finished) void Promise.resolve(iterator.return?.()).catch(() => undefined);
  }
}

/** An unpacked file's stored bytes: JSON, in format 2 behind a version byte
 * and zstd (restic compresses every unpacked file but the config), encrypted. */
export function unpackedFile(repository: NativeRepository, value: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(value), 'utf8');
  const plain = repository.config.version >= 2 ? Buffer.concat([Buffer.from([2]), zlib.zstdCompressSync(json)]) : json;
  return encrypt(repositoryKey(repository), plain);
}

/** Fail loudly on a tree id the writer would otherwise mistake for content. */
export function treeId(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) throw new RepositoryIntegrityError('a folder without a tree');
  return value;
}
