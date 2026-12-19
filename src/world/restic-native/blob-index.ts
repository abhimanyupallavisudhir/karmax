import { RepositoryIntegrityError, type BlobType, type PackedBlob } from './format.js';

/**
 * Where every blob of a repository is: (id, type) → {pack, offset, length,
 * uncompressed length}, as restic's index files list them. Keyed by type as
 * well as id, as restic's index is (a BlobHandle): a file whose bytes equal
 * a tree's JSON (`{"nodes":[]}` and a newline, an empty folder) is a data
 * blob with the tree's id, and needs storing as data all the same.
 *
 * Kept compact, in typed arrays rather than one object per blob (a 200 GB
 * resource is ~200k data blobs and as many trees; tavya.io has one of 4M):
 * 32 bytes of id, four 32-bit columns, a type byte and an open-addressing
 * table of 32-bit slots, ~60 bytes a blob at most (`bytes()` says exactly).
 * Index files are immutable and named by their content's hash, so a
 * repository loads each once (`loaded`) and only reads the new ones later.
 *
 * An index file is added in two steps, so that a large index never holds the
 * event loop (tavya-error 51418bff3c9e7555: 11.5 s adding 92 index files at
 * once): {@link indexColumns} turns its JSON into the same columns (one pass,
 * no object per blob, every field checked first, so a damaged file adds
 * nothing), and {@link BlobIndex.addColumns} adds any range of them, which the
 * reader (repository.ts) does a slice at a time between turns of the loop.
 */

/** One blob's place, as `lookup` returns it. */
export interface IndexEntry { pack: string; type: BlobType; offset: number; length: number; uncompressedLength?: number }

/** An index file's JSON (design doc, "Index"). */
export interface IndexFile {
  supersedes?: string[];
  packs: Array<{ id: string; blobs: Array<{ id: string; type: BlobType; offset: number; length: number; uncompressed_length?: number }> }>;
}

/** An index file's blobs, compact: what the reader keeps of it between reading and adding it. */
export interface IndexColumns {
  readonly count: number;
  /** The packs it names, hex; `packOf` numbers blobs into this list. */
  readonly packs: readonly string[];
  readonly ids: Uint8Array;
  readonly packOf: Uint32Array;
  readonly offsets: Uint32Array;
  readonly lengths: Uint32Array;
  /** Uncompressed length, 0 for a blob stored uncompressed. */
  readonly raw: Uint32Array;
  readonly types: Uint8Array;
}

const TYPES: BlobType[] = ['data', 'tree'];
const ID_BYTES = 32;
const HEX_ID = /^[0-9a-f]{64}$/;

/** The columns of one index file's JSON. Throws on anything malformed, before a caller adds any of it. */
export function indexColumns(file: IndexFile): IndexColumns {
  if (!file || !Array.isArray(file.packs)) throw new RepositoryIntegrityError('an index file is malformed');
  let count = 0;
  for (const pack of file.packs) {
    if (!pack || !Array.isArray(pack.blobs)) throw new RepositoryIntegrityError('an index file is malformed');
    if (typeof pack.id !== 'string' || !HEX_ID.test(pack.id)) throw new RepositoryIntegrityError('an index names a malformed pack');
    count += pack.blobs.length;
  }
  const columns = emptyColumns(count, file.packs.map((pack) => pack.id));
  let at = 0;
  file.packs.forEach((pack, number) => {
    for (const blob of pack.blobs) setBlob(columns, at++, number, blob.id, blob.type, blob.offset, blob.length, blob.uncompressed_length);
  });
  return columns;
}

/** The columns of one pack's blobs (a pack header's, or the writer's). */
function packColumns(pack: string, blobs: readonly PackedBlob[]): IndexColumns {
  if (typeof pack !== 'string' || !HEX_ID.test(pack)) throw new RepositoryIntegrityError('an index names a malformed pack');
  const columns = emptyColumns(blobs.length, [pack]);
  blobs.forEach((blob, at) => setBlob(columns, at, 0, blob.id, blob.type, blob.offset, blob.length, blob.uncompressedLength));
  return columns;
}

function emptyColumns(count: number, packs: string[]): IndexColumns {
  return { count, packs, ids: new Uint8Array(count * ID_BYTES), packOf: new Uint32Array(count), offsets: new Uint32Array(count),
    lengths: new Uint32Array(count), raw: new Uint32Array(count), types: new Uint8Array(count) };
}

function setBlob(columns: IndexColumns, at: number, pack: number, id: unknown, type: unknown, offset: number, length: number, raw: number | undefined): void {
  if (!writeHexId(id, columns.ids, at * ID_BYTES)) throw new RepositoryIntegrityError('an index names a malformed blob');
  const kind = type === 'data' ? 0 : type === 'tree' ? 1 : -1;
  if (kind < 0) throw new RepositoryIntegrityError('an index names an unknown blob type');
  columns.packOf[at] = pack;
  columns.offsets[at] = offset;
  columns.lengths[at] = length;
  columns.raw[at] = raw ?? 0;
  columns.types[at] = kind;
}

/** Nibble of each lowercase hex digit's char code, -1 for any other. */
const NIBBLE = new Int8Array(128).fill(-1);
for (let digit = 0; digit < 16; digit++) NIBBLE['0123456789abcdef'.charCodeAt(digit)] = digit;

/** Decode a 64-digit lowercase hex id into `into` at `at`; false if it is not one. */
function writeHexId(id: unknown, into: Uint8Array, at: number): boolean {
  if (typeof id !== 'string' || id.length !== ID_BYTES * 2) return false;
  for (let i = 0; i < ID_BYTES; i++) {
    const high = NIBBLE[id.charCodeAt(2 * i)] ?? -1;
    const low = NIBBLE[id.charCodeAt(2 * i + 1)] ?? -1;
    if ((high | low) < 0) return false;
    into[at + i] = (high << 4) | low;
  }
  return true;
}

export class BlobIndex {
  /** Index files whose blobs are in here. */
  readonly loaded = new Set<string>();
  private count = 0;
  private ids = new Uint8Array(0);
  private packOf = new Uint32Array(0);
  private offsets = new Uint32Array(0);
  private lengths = new Uint32Array(0);
  private raw = new Uint32Array(0);
  private types = new Uint8Array(0);
  /** Open addressing on the id's first four bytes: slot = blob number + 1, 0 = free. */
  private table = new Int32Array(0);
  private packs: string[] = [];
  private packNumbers = new Map<string, number>();

  get size(): number { return this.count; }

  /** Bytes this index holds in memory (its arrays and pack names). */
  bytes(): number {
    return this.ids.byteLength + this.packOf.byteLength + this.offsets.byteLength + this.lengths.byteLength + this.raw.byteLength
      + this.types.byteLength + this.table.byteLength + this.packs.length * (64 + 48);
  }

  /** Add every blob an index file lists, at once (a small one: the writer's). A blob already known keeps its place. */
  addIndexFile(name: string, file: IndexFile): void {
    if (this.loaded.has(name)) return;
    this.addColumns(indexColumns(file));
    this.loaded.add(name);
  }

  /** Add a pack's blobs (a pack header's). */
  addPack(pack: string, blobs: readonly PackedBlob[]): void { this.addColumns(packColumns(pack, blobs)); }

  /** Add the blobs numbered `from` to `to` (exclusive) of an index file's
   * columns: no allocation but the index's own growth. A blob already known
   * keeps its place. The caller marks the file `loaded` once all are in. */
  addColumns(columns: IndexColumns, from = 0, to = columns.count): void {
    this.reserve(this.count + Math.max(0, to - from));
    const numbers = new Int32Array(columns.packs.length).fill(-1);
    for (let blob = from; blob < to; blob++) {
      const start = blob * ID_BYTES;
      const type = columns.types[blob]!;
      if (this.findAt(columns.ids, start, type) >= 0) continue;
      const local = columns.packOf[blob]!;
      let number = numbers[local]!;
      if (number < 0) numbers[local] = number = this.packNumber(columns.packs[local]!);
      const at = this.count++;
      for (let i = 0, into = at * ID_BYTES; i < ID_BYTES; i++) this.ids[into + i] = columns.ids[start + i]!;
      this.packOf[at] = number;
      this.offsets[at] = columns.offsets[blob]!;
      this.lengths[at] = columns.lengths[blob]!;
      this.raw[at] = columns.raw[blob]!;
      this.types[at] = type;
      this.place(at);
    }
  }

  has(id: string, type: BlobType): boolean { return this.lookup(id, type) !== undefined; }

  lookup(id: string, type: BlobType): IndexEntry | undefined {
    if (!HEX_ID.test(id)) return undefined;
    const at = this.findAt(Buffer.from(id, 'hex'), 0, TYPES.indexOf(type));
    if (at < 0) return undefined;
    const raw = this.raw[at]!;
    return { pack: this.packs[this.packOf[at]!]!, type, offset: this.offsets[at]!, length: this.lengths[at]!,
      ...(raw ? { uncompressedLength: raw } : {}) };
  }

  private packNumber(pack: string): number {
    let number = this.packNumbers.get(pack);
    if (number === undefined) { number = this.packs.length; this.packs.push(pack); this.packNumbers.set(pack, number); }
    return number;
  }

  /** The blob numbered `at` whose id (32 bytes of `ids` from `start`) and type these are, or -1. */
  private findAt(ids: Uint8Array, start: number, type: number): number {
    const mask = this.table.length - 1;
    if (mask < 0 || type < 0) return -1;
    for (let slot = hash(ids, start) & mask; ; slot = (slot + 1) & mask) {
      const value = this.table[slot]!;
      if (!value) return -1;
      if (this.types[value - 1] === type && equalAt(this.ids, (value - 1) * ID_BYTES, ids, start)) return value - 1;
    }
  }

  /** Put blob `at` (already in the columns) in the table. */
  private place(at: number): void {
    const mask = this.table.length - 1;
    let slot = hash(this.ids, at * ID_BYTES) & mask;
    while (this.table[slot]) slot = (slot + 1) & mask;
    this.table[slot] = at + 1;
  }

  /** Room for `wanted` blobs in all. */
  private reserve(wanted: number): void {
    if (wanted > this.packOf.length) {
      const capacity = Math.max(1024, wanted, Math.ceil(this.packOf.length * 1.5));
      const grow = <A extends Uint8Array | Uint32Array>(array: A, make: (n: number) => A, per = 1): A => { const next = make(capacity * per); next.set(array); return next; };
      this.ids = grow(this.ids, (n) => new Uint8Array(n), ID_BYTES);
      this.packOf = grow(this.packOf, (n) => new Uint32Array(n));
      this.offsets = grow(this.offsets, (n) => new Uint32Array(n));
      this.lengths = grow(this.lengths, (n) => new Uint32Array(n));
      this.raw = grow(this.raw, (n) => new Uint32Array(n));
      this.types = grow(this.types, (n) => new Uint8Array(n));
    }
    // At most half full, so probes stay short.
    if (wanted * 2 > this.table.length) {
      let slots = Math.max(2048, this.table.length);
      while (wanted * 2 > slots) slots *= 2;
      this.table = new Int32Array(slots);
      for (let at = 0; at < this.count; at++) this.place(at);
    }
  }
}

function hash(ids: Uint8Array, at: number): number { return (ids[at]! | (ids[at + 1]! << 8) | (ids[at + 2]! << 16) | (ids[at + 3]! << 24)) >>> 0; }

function equalAt(ids: Uint8Array, at: number, other: Uint8Array, start: number): boolean {
  for (let i = 0; i < ID_BYTES; i++) if (ids[at + i] !== other[start + i]) return false;
  return true;
}
