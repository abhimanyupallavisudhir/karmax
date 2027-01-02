import { Readable } from 'node:stream';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { isFastKey, openKeyFile, type ResticKeyFile } from '../restic-keys.js';
import { BlobIndex, indexColumns, type IndexEntry, type IndexFile } from './blob-index.js';
import { RepositoryFileMissing, type RepositoryBackend } from './backend.js';
import { masterKeyOf, sha256, type CipherKey } from './crypto.js';
import { blobSize, openBlob, openUnpacked, RepositoryIntegrityError, type BlobType } from './format.js';
import { readBudget, type ReadLease } from './read-budget.js';
import { turnSpent, yieldTurn } from '../../util/loop-turn.js';

/**
 * A restic repository read in-process (wiki features/resource-storage §
 * Native reader): no restic process, no key derivation per command, only the
 * files a read needs. Opened once with its password (a fast key first), then
 * kept: its index in memory, loaded incrementally; trees cached by id (they
 * never change); file bytes fetched blob by blob, by range, so a read of the
 * end of a large file fetches only the blobs it covers.
 */

/** `config` (design doc, "Repository Layout"). */
export interface RepositoryConfig { version: number; id: string; chunker_polynomial: string }

/** A snapshot file's JSON (the fields tavya reads). */
export interface Snapshot { time: string; tree: string; paths?: string[]; hostname?: string; parent?: string; [field: string]: unknown }

/** One node of a tree blob, as restic stores it. */
export interface TreeNode {
  name: string; type: 'dir' | 'file' | 'symlink' | 'dev' | 'chardev' | 'fifo' | 'socket' | 'irregular' | string;
  mode?: number; mtime?: string; atime?: string; ctime?: string; uid?: number; gid?: number; user?: string; group?: string;
  inode?: number; device_id?: number; size?: number; links?: number; linktarget?: string; linktarget_raw?: string;
  content?: string[] | null; subtree?: string | null; [field: string]: unknown;
}

/** What a repository did since it was opened: what benchmarks and tests count. */
export interface ReaderStats { indexFiles: number; trees: number; blobs: number; requests: number; bytes: number }

/** Coalesced reads of adjacent blobs stop at this many bytes. */
const GROUP_BYTES = 16 * 1024 * 1024;
/** Trees read together ({@link NativeRepository.trees}) may skip this many
 * bytes between them in one read: about what one more request costs in time
 * (R2 answers in ~60 ms, at ~13 MiB/s a stream). */
const TREE_GAP_BYTES = 512 * 1024;
/** Reads of a {@link NativeRepository.trees} call in flight at once. */
const TREE_READS = 8;
/** Reads of a file kept in flight ahead of the one being sent, while the
 * process's read budget (read-budget.ts) has room. */
const READ_AHEAD = 3;
/** The largest piece a read yields (copied out of a larger blob). */
const SLICE_BYTES = 1024 * 1024;
/** A parsed tree's heap per byte of its JSON. Measured on Node 22 (heap
 * after a full GC): 0.8–1.0 for 100k-node trees, 1.1–1.3 for 20-node trees
 * with short names (each node's fixed cost weighs more); 1.5 covers both. */
export const TREE_HEAP_FACTOR = 1.5;
/** Index files read at once. */
const INDEX_READS = 8;
/** Blobs of an index file added between two turns of the event loop (~2 ms). */
const ADD_SLICE = 32_768;

/** Trees parsed, kept across repositories by id, up to a byte budget
 * (`KARMAX_RESTIC_NATIVE_TREE_MB`, default 128) of heap: a tree weighs its
 * JSON's length times TREE_HEAP_FACTOR, what its parsed nodes take. */
class TreeCache {
  private entries = new Map<string, { nodes: TreeNode[]; weight: number }>();
  private total = 0;
  constructor(private budget: () => number) {}
  get(key: string): TreeNode[] | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit.nodes;
  }
  set(key: string, nodes: TreeNode[], weight: number): void {
    if (this.entries.has(key)) return;
    this.entries.set(key, { nodes, weight });
    this.total += weight;
    const budget = this.budget();
    for (const [old, entry] of this.entries) {
      if (this.total <= budget || old === key) break;
      this.entries.delete(old);
      this.total -= entry.weight;
    }
  }
  get bytes(): number { return this.total; }
  clear(): void { this.entries.clear(); this.total = 0; }
}
export const treeCache = new TreeCache(() => Number(process.env.KARMAX_RESTIC_NATIVE_TREE_MB || 128) * 1024 * 1024);

/** Values kept by key up to a byte budget, least recently used first out;
 * one heavier than a quarter of the budget is not kept. */
class ByteLru<T> {
  private readonly entries = new Map<string, { value: T; weight: number }>();
  private total = 0;
  constructor(private budget: () => number) {}
  get(key: string): T | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit.value;
  }
  set(key: string, value: T, weight: number): void {
    const budget = this.budget();
    if (this.entries.has(key) || weight > budget / 4) return;
    this.entries.set(key, { value, weight });
    this.total += weight;
    for (const [old, entry] of this.entries) {
      if (this.total <= budget) break;
      this.entries.delete(old);
      this.total -= entry.weight;
    }
  }
  clear(): void { this.entries.clear(); this.total = 0; }
}

/**
 * Trees as stored (their plaintext JSON) and snapshots, by id, across
 * repositories: both are immutable and named by their content, so a copy
 * kept is always right. What the writer writes goes in as it writes it
 * (writer.ts), so the next write of a resource reads its base version — the
 * snapshot and the trees on its path, all written by the last one — from
 * memory instead of one store round trip each (task #1579: 8 reads of R2 per
 * small save). Budget `KARMAX_RESTIC_NATIVE_WRITTEN_MB` (default 32).
 */
export const treeTexts = new ByteLru<Buffer>(() => Number(process.env.KARMAX_RESTIC_NATIVE_WRITTEN_MB || 32) * 1024 * 1024);
const snapshotCache = new ByteLru<Snapshot>(() => 4 * 1024 * 1024);

/** Each open repository's master key, for the writer (writer.ts) alone. */
const keys = new WeakMap<NativeRepository, CipherKey>();
/** @internal The master key of an open repository: what the writer encrypts with. */
export function repositoryKey(repository: NativeRepository): CipherKey { return keys.get(repository)!; }

export class NativeRepository {
  readonly stats: ReaderStats = { indexFiles: 0, trees: 0, blobs: 0, requests: 0, bytes: 0 };
  private refreshing?: Promise<void>;
  /** A refresh that starts once the running one ends (refreshIndex `fresh`). */
  private following?: Promise<void>;
  /** Index files the writer saved while a refresh ran (it may have listed the index before them). */
  private learnedDuring?: Array<[string, IndexFile]>;
  private loading = new Map<string, Promise<TreeNode[]>>();

  private constructor(readonly backend: RepositoryBackend, private readonly key: CipherKey, readonly config: RepositoryConfig,
    private index: BlobIndex, readonly keyName: string) { keys.set(this, key); }

  /** Open a repository with its password ({@link unlock}) and read its index. */
  static async open(backend: RepositoryBackend, password: string, options: { keyHint?: string } = {}): Promise<NativeRepository> {
    const { key, config, keyName } = await unlock(backend, password, options);
    const repository = new NativeRepository(backend, key, config, new BlobIndex(), keyName);
    await repository.refreshIndex();
    return repository;
  }

  /** Bytes the in-memory index holds. */
  indexBytes(): number { return this.index.bytes(); }
  get blobCount(): number { return this.index.size; }

  /** Read the index files not read yet. Index files are immutable and named
   * by their content, so only new ones are read; one that disappeared (a prune
   * rewrote the index) means the index is read again from scratch.
   *
   * A call joins a refresh already running, unless `fresh`: then the index
   * is listed after the call (a refresh that began before it waits to end,
   * then another starts). The writer needs that under its lock: a refresh
   * listed before the lock was written may predate a prune that ended since,
   * and would leave blobs it deleted looking stored. */
  refreshIndex(options: { fresh?: boolean } = {}): Promise<void> {
    if (!this.refreshing) return this.startRefresh();
    if (!options.fresh) return this.refreshing;
    // Anything started after the running refresh ends started after this call.
    return this.following ??= this.refreshing.catch(() => undefined).then(() => {
      this.following = undefined;
      return this.refreshing ?? this.startRefresh();
    });
  }

  private startRefresh(): Promise<void> {
    const learned: Array<[string, IndexFile]> = this.learnedDuring = [];
    this.refreshing = (async () => {
      const names = await this.backend.list('index');
      const present = new Set(names);
      const rebuild = [...this.index.loaded].some((name) => !present.has(name));
      const index = rebuild ? new BlobIndex() : this.index;
      // Sorted, so which copy of a blob stored twice is used does not depend on timing.
      const fresh = names.filter((name) => !index.loaded.has(name)).sort();
      // An index may list millions of blobs (tavya-error 51418bff3c9e7555: 4M
      // in 92 files, 11.5 s of the gateway's event loop added at once). So no
      // more than one file's decoding, or ADD_SLICE blobs, between two turns
      // of the loop; a file is kept only as its columns, its JSON dropped as
      // soon as it is read. Blobs added before the refresh ends are really
      // there, so a lookup meanwhile may already see them.
      for (let at = 0; at < fresh.length; at += INDEX_READS) {
        const read = await Promise.all(fresh.slice(at, at + INDEX_READS).map(async (name): Promise<[string, Buffer]> => {
          const data = await this.backend.read('index', name);
          this.stats.indexFiles++; this.stats.requests++; this.stats.bytes += data.length;
          return [name, data];
        }));
        for (const [name, data] of read) {
          await nextTurn();
          const columns = indexColumns(openUnpacked<IndexFile>(this.key, data, 'an index file'));
          for (let from = 0; from < columns.count; from += ADD_SLICE) {
            await nextTurn();
            index.addColumns(columns, from, Math.min(columns.count, from + ADD_SLICE));
          }
          index.loaded.add(name);
        }
      }
      for (const [name, file] of learned) index.addIndexFile(name, file);
      this.index = index;
    })().finally(() => { this.refreshing = undefined; this.learnedDuring = undefined; });
    return this.refreshing;
  }

  /** Whether the index (as last read) lists a blob of this type. */
  has(id: string, type: BlobType): boolean { return this.index.has(id, type); }

  /** An index file the writer just saved: its blobs are readable at once, and
   * it is not read again. */
  learn(name: string, file: IndexFile): void {
    this.index.addIndexFile(name, file);
    this.learnedDuring?.push([name, file]);
  }

  /** Where a blob is; the index is read again once if it is not known (it
   * may have been saved since: a refresh listed after this call). */
  async entry(id: string, type: BlobType): Promise<IndexEntry> {
    let entry = this.index.lookup(id, type);
    if (!entry) {
      await this.refreshIndex({ fresh: true });
      entry = this.index.lookup(id, type);
    }
    if (!entry) throw new RepositoryIntegrityError('a blob is missing from the index');
    return entry;
  }

  /** A snapshot file. `cached`: one read or written before may be answered
   * from memory — only where the snapshot is known to still be there (a
   * resource's current version under the write lock, a read of a version
   * listed), never to check that it is (a restore from Versions: forget may
   * have removed it). */
  async snapshot(id: string, options: { cached?: boolean } = {}): Promise<Snapshot> {
    if (!/^[0-9a-f]{64}$/.test(id)) throw new RepositoryFileMissing('snapshots');
    const key = `${this.config.id}:${id}`;
    const known = options.cached ? snapshotCache.get(key) : undefined;
    if (known) return structuredClone(known);
    const data = await this.backend.read('snapshots', id);
    this.stats.requests++; this.stats.bytes += data.length;
    const snapshot = openUnpacked<Snapshot>(this.key, data, 'a snapshot');
    if (typeof snapshot.tree !== 'string') throw new RepositoryIntegrityError('a snapshot without a tree');
    snapshotCache.set(key, structuredClone(snapshot), data.length * 4);
    return snapshot;
  }

  /** A snapshot the writer just stored as `id` (its file's name): read from memory from now on. */
  wroteSnapshot(id: string, snapshot: Snapshot, bytes: number): void {
    snapshotCache.set(`${this.config.id}:${id}`, structuredClone(snapshot), bytes * 4);
  }

  /** A tree the writer just stored (its plaintext; `id` its SHA-256): read from memory from now on. */
  wroteTree(id: string, plaintext: Buffer): void { treeTexts.set(`${this.config.id}:${id}`, plaintext, plaintext.length); }

  /** Every snapshot id. */
  snapshots(): Promise<string[]> { return this.backend.list('snapshots'); }

  /** One blob's plaintext, checked against its id. */
  async blob(id: string, type: BlobType): Promise<Buffer> {
    const key = `${this.config.id}:${id}`;
    if (type === 'tree') { const known = treeTexts.get(key); if (known) return known; }
    const entry = await this.entry(id, type);
    const [plain] = await this.fetch([{ id, entry }]);
    if (type === 'tree') treeTexts.set(key, plain!, plain!.length);
    return plain!;
  }

  /** The nodes of a tree, kept by id (`treeCache`). */
  async tree(id: string): Promise<TreeNode[]> {
    const key = `${this.config.id}:${id}`;
    const known = treeCache.get(key);
    if (known) return known;
    const pending = this.loading.get(key);
    if (pending) return pending;
    const load = (async () => this.parsedTree(key, await this.blob(id, 'tree')))().finally(() => this.loading.delete(key));
    this.loading.set(key, load);
    return load;
  }

  /** Load many trees (a diff's next level) into `treeCache`, those it lacks
   * in as few store reads as their places allow: restic writes a backup's
   * trees together in tree packs, so a level of hundreds of folders is a
   * read or two, not one each. `tree` then finds them. */
  async trees(ids: Iterable<string>): Promise<void> {
    const wanted: Array<{ id: string; key: string; entry: IndexEntry }> = [];
    for (const id of new Set(ids)) {
      const key = `${this.config.id}:${id}`;
      if (treeCache.get(key) || this.loading.has(key)) continue;
      wanted.push({ id, key, entry: await this.entry(id, 'tree') });
    }
    wanted.sort((a, b) => (a.entry.pack < b.entry.pack ? -1 : a.entry.pack > b.entry.pack ? 1 : a.entry.offset - b.entry.offset));
    const groups: Array<typeof wanted> = [];
    for (const blob of wanted) {
      const group = groups.at(-1), tail = group?.at(-1)?.entry;
      if (group && tail && tail.pack === blob.entry.pack && blob.entry.offset >= tail.offset + tail.length
        && blob.entry.offset - (tail.offset + tail.length) <= TREE_GAP_BYTES
        && blob.entry.offset + blob.entry.length - group[0]!.entry.offset <= GROUP_BYTES) group.push(blob);
      else groups.push([blob]);
    }
    const read = async (group: typeof wanted) => {
      const plains = this.fetch(group);
      // Each tree is loading from the moment its read starts: a `tree` call meanwhile waits for it.
      const loads = group.map(({ key }, at) => {
        // Parsed one at a time between turns of the loop: a group's trees resolve together, and 2,000 of
        // them parsed in one go held the worker for 1.5 s (#1897).
        const load = plains.then(async (parts) => {
          if (turnSpent()) await yieldTurn();
          return this.parsedTree(key, parts[at]!);
        }).finally(() => this.loading.delete(key));
        this.loading.set(key, load);
        load.catch(() => {});
        return load;
      });
      await Promise.all(loads);
    };
    const running = new Set<Promise<void>>();
    for (const group of groups) {
      if (running.size >= TREE_READS) await Promise.race(running);
      const reading: Promise<void> = read(group).finally(() => running.delete(reading));
      reading.catch(() => {}); // thrown below (or by the race), never unhandled
      running.add(reading);
    }
    await Promise.all(running);
  }

  private parsedTree(key: string, plain: Buffer): TreeNode[] {
    this.stats.trees++;
    const parsed = JSON.parse(plain.toString('utf8')) as { nodes?: TreeNode[] | null };
    const nodes = Array.isArray(parsed.nodes) ? parsed.nodes : [];
    treeCache.set(key, nodes, plain.length * TREE_HEAP_FACTOR);
    return nodes;
  }

  /** The node at `segments` under the tree `root` (none for the root itself,
   * or when nothing is there). */
  async node(root: string, segments: readonly string[]): Promise<TreeNode | undefined> {
    let tree = root;
    for (let at = 0; at < segments.length; at++) {
      const node = (await this.tree(tree)).find((candidate) => candidate.name === segments[at]);
      if (!node) return undefined;
      if (at === segments.length - 1) return node;
      if (node.type !== 'dir' || typeof node.subtree !== 'string') return undefined;
      tree = node.subtree;
    }
    return undefined;
  }

  /** The id of the folder's tree at `segments` under `root` ('' segments: root). */
  async subtree(root: string, segments: readonly string[]): Promise<string | undefined> {
    if (!segments.length) return root;
    const node = await this.node(root, segments);
    return node?.type === 'dir' && typeof node.subtree === 'string' ? node.subtree : undefined;
  }

  /** A file's size from its content blobs (what its bytes add up to). */
  async contentSize(content: readonly string[]): Promise<number> {
    let size = 0;
    for (const id of content) size += blobSize(await this.entry(id, 'data'));
    return size;
  }

  /** A file's bytes `start`..`end` (inclusive; default: all of it), fetching
   * only the blobs that cover them, a few reads ahead, within the process's
   * read budget (read-budget.ts): while it waits for its consumer, what it
   * holds is lent back; taken back, it becomes unreachable at once and is
   * fetched again from the next byte to send. Yields pieces of at most
   * SLICE_BYTES, copied out of larger blobs: beyond the budget's bytes, a
   * paused consumer keeps alive only its own buffer and the one piece last
   * yielded (V8 keeps it in the generator's frame even once passed on, while
   * the reader waits). `signal` aborting (or the reader returning) abandons
   * the store reads still in flight; `yielded` hears each piece's length. */
  async *read(content: readonly string[], range: { start?: number; end?: number } = {}, signal?: AbortSignal,
    yielded?: (bytes: number) => void): AsyncGenerator<Buffer> {
    const blobs: Array<{ id: string; entry: IndexEntry; size: number }> = [];
    for (const id of content) { const entry = await this.entry(id, 'data'); blobs.push({ id, entry, size: blobSize(entry) }); }
    const total = blobs.reduce((sum, blob) => sum + blob.size, 0);
    const start = Math.max(0, range.start ?? 0);
    const end = Math.min(total - 1, range.end ?? total - 1);
    if (start > end) return;
    // Where each blob begins in the file; the blobs covering start..end.
    const begins: number[] = [];
    for (let at = 0, offset = 0; at < blobs.length; offset += blobs[at++]!.size) begins.push(offset);
    let first = 0;
    while (first < blobs.length - 1 && begins[first]! + blobs[first]!.size <= start) first++;
    let last = first;
    while (last < blobs.length - 1 && begins[last]! + blobs[last]!.size <= end) last++;
    const groups = coalesce(blobs.slice(first, last + 1).map((blob, at) => ({ ...blob, at: first + at })))
      .map((group) => [group[0]!.at, group.at(-1)!.at + 1] as const);
    const abort = new AbortController();
    const forward = () => abort.abort(signal!.reason);
    if (signal?.aborted) forward(); else signal?.addEventListener('abort', forward, { once: true });

    /** Blobs from..to-1 fetched under a lease. Its plaintexts live only in
     * `buffers` (never in a promise or a local kept across a yield), so a
     * lease taken back (`drop`) leaves them unreachable. */
    type Flight = { from: number; lease: ReadLease; stop: AbortController; settled: Promise<void>; buffers?: Buffer[]; dropped: boolean };
    const flights = new Set<Flight>();
    const ahead = new Map<number, Flight>();
    const launch = (from: number, to: number, lease: ReadLease): Flight => {
      const stop = new AbortController();
      const cancel = () => stop.abort(abort.signal.reason);
      abort.signal.addEventListener('abort', cancel, { once: true });
      const flight: Flight = { from, lease, stop, settled: Promise.resolve(), dropped: false };
      flight.settled = this.fetch(blobs.slice(from, to), false, stop.signal).then((parts) => {
        if (flight.dropped) return;
        flight.buffers = parts;
        // The pack bytes are gone once decrypted: only the plaintext stays held.
        lease.shrink(parts.reduce((sum, part) => sum + part.length, 0));
      }).finally(() => abort.signal.removeEventListener('abort', cancel));
      // A read ahead that fails is thrown when the stream reaches it, not before.
      flight.settled.catch(() => {});
      flights.add(flight);
      return flight;
    };
    /** Stop holding a flight's bytes: let go of its plaintexts, abort its
     * store read, and release its lease once that read has stopped. */
    const drop = (flight: Flight) => {
      if (flight.dropped) return;
      flight.dropped = true;
      flight.buffers = undefined;
      flight.stop.abort();
      flights.delete(flight);
      for (const [group, held] of ahead) if (held === flight) ahead.delete(group);
      void flight.settled.then(() => flight.lease.release(), () => flight.lease.release());
    };
    let nextAhead = 0;
    const readAhead = () => {
      while (ahead.size < READ_AHEAD && nextAhead < groups.length) {
        const [from, to] = groups[nextAhead]!;
        const lease = readBudget.tryAhead(weightOf(blobs.slice(from, to)));
        if (!lease) return;
        const flight = launch(from, to, lease);
        ahead.set(nextAhead++, flight);
        lease.lend(() => drop(flight));
      }
    };
    /** The next piece of `flight` from byte `sent` (none once it was dropped
     * or is used up): a function, so the generator's frame never holds the
     * group's buffers across a yield. */
    const pieceOf = (flight: Flight, to: number, sent: number): Buffer | undefined => {
      const buffers = flight.buffers;
      if (!buffers || sent > end) return undefined;
      let at = flight.from;
      while (at < to && begins[at]! + buffers[at - flight.from]!.length <= sent) at++;
      if (at >= to) return undefined;
      const plain = buffers[at - flight.from]!, low = sent - begins[at]!;
      const high = Math.min(plain.length, end + 1 - begins[at]!, low + SLICE_BYTES);
      return low === 0 && high === plain.length ? plain : Buffer.from(plain.subarray(low, high));
    };

    let sent = start;
    try {
      for (let group = 0; group < groups.length; group++) {
        nextAhead = Math.max(nextAhead, group + 1);
        const to = groups[group]![1];
        const groupEnd = begins[to - 1]! + blobs[to - 1]!.size;
        let current = ahead.get(group);
        ahead.delete(group);
        if (current) { current.lease.keep(); current.lease.promote(); }
        while (sent <= end && sent < groupEnd) {
          if (!current || current.dropped) {
            // From the blob holding the next byte to send, to the group's end;
            // the part needed next waits for room (holding nothing meanwhile).
            let from = groups[group]![0];
            while (begins[from]! + blobs[from]!.size <= sent) from++;
            const lease = await readBudget.acquire(weightOf(blobs.slice(from, to)), abort.signal);
            current = launch(from, to, lease);
          }
          const flight: Flight = current;
          await flight.settled;
          readAhead();
          for (let piece = pieceOf(flight, to, sent); piece; piece = pieceOf(flight, to, sent)) {
            // Waiting for the consumer: lend the group back. Taken back
            // meanwhile, its buffers are gone and the loop fetches from `sent`.
            flight.lease.lend(() => drop(flight));
            sent += piece.length;
            yielded?.(piece.length);
            yield piece;
            piece = undefined;
            flight.lease.keep();
          }
          if (flight.dropped) continue;
          flights.delete(flight); flight.buffers = undefined; flight.lease.release(); current = undefined;
          if (sent <= end && sent < groupEnd) throw new RepositoryIntegrityError('a blob is shorter than the index says');
        }
      }
    } finally {
      signal?.removeEventListener('abort', forward);
      abort.abort();
      for (const flight of flights) drop(flight);
    }
  }

  /** `read` as a byte stream; `stop` ends it early (no error) and abandons
   * the store reads in flight at once, as does `signal` aborting. `piece()`
   * is the length of the piece last yielded: beyond the stream's buffer and
   * the read budget, all a paused stream keeps alive (tests measure by it). */
  stream(content: readonly string[], range: { start?: number; end?: number } = {}, signal?: AbortSignal)
    : { stream: Readable; done: Promise<void>; stop: () => void; piece: () => number } {
    const abort = new AbortController();
    const forward = () => stop();
    let last = 0;
    const source = this.read(content, range, abort.signal, (bytes) => { last = bytes; });
    const stream = Readable.from(source, { objectMode: false, highWaterMark: 1024 * 1024 });
    let stopped = false;
    const done = new Promise<void>((resolve, reject) => {
      stream.once('end', resolve);
      stream.once('close', resolve);
      stream.once('error', (error) => (stopped ? resolve() : reject(error)));
    });
    done.catch(() => {});
    void done.finally(() => signal?.removeEventListener('abort', forward)).catch(() => {});
    const stop = () => { if (!stream.destroyed) { stopped = true; abort.abort(); stream.destroy(); } };
    if (signal?.aborted) stop(); else signal?.addEventListener('abort', forward, { once: true });
    return { stream, done, stop, piece: () => last };
  }

  /** The plaintexts of blobs adjacent in one pack, read with one ranged request.
   * A pack gone since the index was read (a prune repacked it) reads the
   * index again and the blobs from where they are now, once. */
  private async fetch(group: Array<{ id: string; entry: IndexEntry }>, retried = false, signal?: AbortSignal): Promise<Buffer[]> {
    const first = group[0]!.entry, last = group.at(-1)!.entry;
    let bytes: Buffer;
    try {
      signal?.throwIfAborted();
      bytes = await this.backend.readRange('data', first.pack, first.offset, last.offset + last.length - first.offset, signal);
    } catch (error) {
      if (!(error instanceof RepositoryFileMissing) || retried || signal?.aborted) throw error;
      await this.refreshIndex({ fresh: true });
      const moved = await Promise.all(group.map(async ({ id, entry }) => ({ id, entry: await this.entry(id, entry.type) })));
      return (await Promise.all(coalesce(moved.map((blob) => ({ ...blob, size: blobSize(blob.entry) }))).map((part) => this.fetch(part, true, signal)))).flat();
    }
    this.stats.requests++; this.stats.bytes += bytes.length;
    // A group is up to GROUP_BYTES: decrypting, decompressing and hashing it
    // whole holds the loop, so the loop turns between blobs once a stretch is spent.
    const plains: Buffer[] = [];
    for (const { id, entry } of group) {
      if (turnSpent()) await yieldTurn();
      const plain = openBlob(this.key, bytes.subarray(entry.offset - first.offset, entry.offset - first.offset + entry.length), entry.uncompressedLength);
      if (sha256(plain) !== id) throw new RepositoryIntegrityError('a blob does not match its id');
      this.stats.blobs++;
      plains.push(plain);
    }
    return plains;
  }
}

/** A repository's master key and config, from its password. Keys are tried
 * in this order: the hint (the repository's fast key), other fast keys, then
 * the rest (each of those costs restic's scrypt, ~0.5 s). Refused, without
 * saying more, when none opens. */
export async function unlock(backend: RepositoryBackend, password: string, options: { keyHint?: string } = {})
  : Promise<{ key: CipherKey; config: RepositoryConfig; keyName: string }> {
  const names = await backend.list('keys');
  const hinted = options.keyHint && names.includes(options.keyHint) ? options.keyHint : undefined;
  const open = async (name: string, file: ResticKeyFile | undefined) => {
    const opened = file && await openKeyFile(file, password).catch(() => undefined);
    return opened ? { key: masterKeyOf(opened), keyName: name } : undefined;
  };
  let found = hinted ? await open(hinted, await readKey(backend, hinted)) : undefined;
  if (!found) {
    const keys: Array<{ name: string; file: ResticKeyFile }> = [];
    for (const name of names) {
      if (name === hinted) continue;
      const file = await readKey(backend, name);
      if (file) keys.push({ name, file });
    }
    keys.sort((a, b) => Number(isFastKey(b.file)) - Number(isFastKey(a.file)));
    for (const { name, file } of keys) if ((found = await open(name, file))) break;
  }
  if (!found) throw new RepositoryKeyError();
  const config = openUnpacked<RepositoryConfig>(found.key, await backend.read('config', 'config'), 'the configuration');
  if (config.version !== 1 && config.version !== 2) throw new RepositoryIntegrityError(`unsupported repository version ${config.version}`);
  return { ...found, config };
}

/** No key opens with the password given. Says nothing else. */
export class RepositoryKeyError extends Error {
  constructor() { super('no key of the repository opens with its password'); this.name = 'RepositoryKeyError'; }
}

async function readKey(backend: RepositoryBackend, name: string): Promise<ResticKeyFile | undefined> {
  try { return JSON.parse((await backend.read('keys', name)).toString('utf8')) as ResticKeyFile; }
  catch { return undefined; }
}

/** What reading a group holds at once: its pack bytes and their plaintext. */
function weightOf(group: Array<{ entry: IndexEntry }>): number {
  const first = group[0]!.entry, last = group.at(-1)!.entry;
  return last.offset + last.length - first.offset + group.reduce((sum, { entry }) => sum + blobSize(entry), 0);
}

/** Consecutive blobs stored back to back in one pack, in groups of at most GROUP_BYTES. */
function coalesce<T extends { entry: IndexEntry }>(blobs: T[]): T[][] {
  const groups: T[][] = [];
  for (const blob of blobs) {
    const group = groups.at(-1);
    const tail = group?.at(-1)?.entry;
    if (group && tail && tail.pack === blob.entry.pack && tail.offset + tail.length === blob.entry.offset
      && blob.entry.offset + blob.entry.length - group[0]!.entry.offset <= GROUP_BYTES) group.push(blob);
    else groups.push([blob]);
  }
  return groups;
}
