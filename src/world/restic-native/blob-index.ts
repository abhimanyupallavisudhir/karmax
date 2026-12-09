import { blobSize, RepositoryIntegrityError, type BlobType, type PackedBlob } from './format.js';

/**
 * Where every blob of a repository is: id → {pack, offset, length,
 * uncompressed length, type}, as restic's index files list them.
 *
 * Kept compact, in typed arrays rather than one object per blob (a 200 GB
 * resource is ~200k data blobs and as many trees): 32 bytes of id, four
 * 32-bit columns, a type byte and an open-addressing table of 32-bit slots,
 * ~60 bytes a blob at most (`bytes()` says exactly). Index files are immutable
 * and named by their content's hash, so a repository loads each once
 * (`loaded`) and only reads the new ones later.
 */

/** One blob's place, as `lookup` returns it. */
export interface IndexEntry { pack: string; type: BlobType; offset: number; length: number; uncompressedLength?: number }

/** An index file's JSON (design doc, "Index"). */
export interface IndexFile {
  supersedes?: string[];
  packs: Array<{ id: string; blobs: Array<{ id: string; type: BlobType; offset: number; length: number; uncompressed_length?: number }> }>;
}

const TYPES: BlobType[] = ['data', 'tree'];
const ID_BYTES = 32;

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

  /** Add every blob an index file lists. A blob already known keeps its place. */
  addIndexFile(name: string, file: IndexFile): void {
    if (this.loaded.has(name)) return;
    if (!file || !Array.isArray(file.packs)) throw new RepositoryIntegrityError('an index file is malformed');
    for (const pack of file.packs) {
      if (!Array.isArray(pack.blobs)) throw new RepositoryIntegrityError('an index file is malformed');
      this.addPack(pack.id, pack.blobs.map((blob) => ({ id: blob.id, type: blob.type, offset: blob.offset, length: blob.length,
        ...(blob.uncompressed_length ? { uncompressedLength: blob.uncompressed_length } : {}) })));
    }
    this.loaded.add(name);
  }

  /** Add a pack's blobs (the writer, after uploading one). */
  addPack(pack: string, blobs: readonly PackedBlob[]): void {
    if (!/^[0-9a-f]{64}$/.test(pack)) throw new RepositoryIntegrityError('an index names a malformed pack');
    let number = this.packNumbers.get(pack);
    if (number === undefined) { number = this.packs.length; this.packs.push(pack); this.packNumbers.set(pack, number); }
    this.reserve(this.count + blobs.length);
    for (const blob of blobs) {
      if (!/^[0-9a-f]{64}$/.test(blob.id)) throw new RepositoryIntegrityError('an index names a malformed blob');
      const id = Buffer.from(blob.id, 'hex');
      if (this.find(id) >= 0) continue;
      const type = TYPES.indexOf(blob.type);
      if (type < 0) throw new RepositoryIntegrityError('an index names an unknown blob type');
      const at = this.count++;
      this.ids.set(id, at * ID_BYTES);
      this.packOf[at] = number;
      this.offsets[at] = blob.offset;
      this.lengths[at] = blob.length;
      this.raw[at] = blob.uncompressedLength ?? 0;
      this.types[at] = type;
      this.place(id, at);
    }
  }

  has(id: string): boolean { return /^[0-9a-f]{64}$/.test(id) && this.find(Buffer.from(id, 'hex')) >= 0; }

  lookup(id: string): IndexEntry | undefined {
    if (!/^[0-9a-f]{64}$/.test(id)) return undefined;
    const at = this.find(Buffer.from(id, 'hex'));
    if (at < 0) return undefined;
    const raw = this.raw[at]!;
    return { pack: this.packs[this.packOf[at]!]!, type: TYPES[this.types[at]!]!, offset: this.offsets[at]!, length: this.lengths[at]!,
      ...(raw ? { uncompressedLength: raw } : {}) };
  }

  /** A blob's plaintext size, without building an entry. */
  plainSize(id: string): number | undefined {
    const entry = this.lookup(id);
    return entry && blobSize(entry);
  }

  private find(id: Uint8Array): number {
    const mask = this.table.length - 1;
    if (mask < 0) return -1;
    for (let slot = hash(id) & mask; ; slot = (slot + 1) & mask) {
      const value = this.table[slot]!;
      if (!value) return -1;
      if (equalAt(this.ids, (value - 1) * ID_BYTES, id)) return value - 1;
    }
  }

  private place(id: Uint8Array, at: number): void {
    const mask = this.table.length - 1;
    let slot = hash(id) & mask;
    while (this.table[slot]) slot = (slot + 1) & mask;
    this.table[slot] = at + 1;
  }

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
      for (let at = 0; at < this.count; at++) this.place(this.ids.subarray(at * ID_BYTES, at * ID_BYTES + ID_BYTES), at);
    }
  }
}

function hash(id: Uint8Array): number { return (id[0]! | (id[1]! << 8) | (id[2]! << 16) | (id[3]! << 24)) >>> 0; }

function equalAt(ids: Uint8Array, at: number, id: Uint8Array): boolean {
  for (let i = 0; i < ID_BYTES; i++) if (ids[at + i] !== id[i]) return false;
  return true;
}
