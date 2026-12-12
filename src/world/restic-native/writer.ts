import { promisify } from 'node:util';
import zlib from 'node:zlib';
import type { IndexFile } from './blob-index.js';
import type { WritableKind } from './backend.js';
import { Chunker } from './chunker.js';
import { encrypt, sha256 } from './crypto.js';
import { RepositoryIntegrityError, type BlobType, type PackedBlob } from './format.js';
import { repositoryKey, type NativeRepository } from './repository.js';

/**
 * tavya's writer of restic repositories (wiki planned/files-drive D1): what a
 * restic `backup` adds, for the files one change writes. Content is cut by
 * restic's chunker with the repository's polynomial (chunker.ts), so it is the
 * same blobs a world's save makes of the same bytes; a blob the index already
 * lists is not stored again. New blobs go into packs as restic packs them
 * (one blob type per pack, each blob encrypted on its own and, in format 2,
 * zstd-compressed first; the header encrypted at the end; at most PACK_BYTES),
 * then one index file lists them. Append-only: it never replaces or deletes a
 * file, only adds them (and removes its own lock, lock.ts).
 *
 * Run it holding the repository's lock (lock.ts): a pack uploaded but not yet
 * in an index is exactly what a concurrent prune deletes.
 */

/** restic's default pack size: a pack is closed before it would pass it. */
export const PACK_BYTES = 16 * 1024 * 1024;
/** Packs uploaded at once (each holds up to PACK_BYTES until stored). */
const UPLOADS = 2;
const zstdCompress = promisify(zlib.zstdCompress);

/** What a write added, as restic's snapshot summary counts it. */
export interface WriterStats { dataBlobs: number; treeBlobs: number; dataAdded: number; dataAddedPacked: number; packs: number }

interface OpenPack { blobs: PackedBlob[]; parts: Buffer[]; bytes: number }

export class RepositoryWriter {
  readonly stats: WriterStats = { dataBlobs: 0, treeBlobs: 0, dataAdded: 0, dataAddedPacked: 0, packs: 0 };
  private readonly open: Record<BlobType, OpenPack | undefined> = { data: undefined, tree: undefined };
  /** Blobs saved by this writer, in a pack not yet listed by an index (or still open). */
  private readonly pending = new Set<string>();
  private readonly finished: IndexFile['packs'] = [];
  private readonly uploads = new Set<Promise<void>>();
  private failed: unknown;
  private readonly compressed: boolean;

  constructor(readonly repository: NativeRepository, private readonly options: { quota: boolean }) {
    if (!repository.backend.write) throw new Error('this repository cannot be written here');
    this.compressed = repository.config.version >= 2;
  }

  /** A file's content (any size, as a stream): its blob ids and size. */
  async saveFile(source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): Promise<{ content: string[]; size: number }> {
    const chunker = new Chunker(this.repository.config.chunker_polynomial);
    const content: string[] = [];
    let size = 0;
    for await (const piece of source) {
      size += piece.length;
      for (const chunk of chunker.push(piece)) content.push(await this.saveBlob('data', chunk));
    }
    for (const chunk of chunker.end()) content.push(await this.saveBlob('data', chunk));
    return { content, size };
  }

  /** A blob's id, storing it unless the repository (or this writer) has it. */
  async saveBlob(type: BlobType, plaintext: Buffer): Promise<string> {
    this.check();
    const id = sha256(plaintext);
    if (this.pending.has(id) || this.repository.has(id)) return id;
    this.pending.add(id);
    // In format 2 every blob is compressed, as restic does (whatever it saves).
    const body = this.compressed ? await zstdCompress(plaintext) : plaintext;
    const stored = encrypt(repositoryKey(this.repository), body);
    let pack = this.open[type];
    // The pack with this blob and its header entry (41 bytes, plus the header's own 36) must stay within PACK_BYTES.
    if (pack && pack.bytes + stored.length + (pack.blobs.length + 1) * 41 + 36 > PACK_BYTES) { await this.close(type); pack = undefined; }
    pack ??= this.open[type] = { blobs: [], parts: [], bytes: 0 };
    pack.blobs.push({ id, type, offset: pack.bytes, length: stored.length, ...(this.compressed ? { uncompressedLength: plaintext.length } : {}) });
    pack.parts.push(stored);
    pack.bytes += stored.length;
    if (type === 'data') { this.stats.dataBlobs++; this.stats.dataAdded += plaintext.length; this.stats.dataAddedPacked += stored.length; }
    else this.stats.treeBlobs++;
    return id;
  }

  /** A tree's id: its JSON, as restic saves trees (`{"nodes":[…]}` and a newline). */
  saveTree(json: string): Promise<string> { return this.saveBlob('tree', Buffer.from(json, 'utf8')); }

  /** Close every pack, wait for their uploads, and save the index listing
   * them (none when nothing was new). Every blob saved is then readable. */
  async flush(): Promise<string | undefined> {
    await this.close('data');
    await this.close('tree');
    while (this.uploads.size) await Promise.race(this.uploads).catch(() => undefined);
    this.check();
    if (!this.finished.length) return undefined;
    const index: IndexFile = { packs: this.finished.splice(0) };
    const name = await this.saveUnpacked('index', index);
    this.repository.learn(name, index);
    for (const pack of index.packs) for (const blob of pack.blobs) this.pending.delete(blob.id);
    return name;
  }

  /** An encrypted JSON file (index, snapshot, lock), named by its stored bytes' SHA-256. */
  async saveUnpacked(kind: Exclude<WritableKind, 'data'>, value: unknown): Promise<string> {
    const data = unpackedFile(this.repository, value);
    const name = sha256(data);
    await this.repository.backend.write!(kind, name, data, { quota: this.options.quota && kind !== 'locks' });
    return name;
  }

  /** Finish a pack: header (type, length, uncompressed length, id per blob)
   * encrypted after the blobs, then its length; uploaded in the background
   * (UPLOADS at once). */
  private async close(type: BlobType): Promise<void> {
    const pack = this.open[type];
    if (!pack) return;
    this.open[type] = undefined;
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
    while (this.uploads.size >= UPLOADS) await Promise.race(this.uploads).catch(() => undefined);
    this.check();
    const upload = this.repository.backend.write!('data', name, data, { quota: this.options.quota })
      .then(() => {
        this.stats.packs++;
        this.finished.push({ id: name, blobs: pack.blobs.map((blob) => ({ id: blob.id, type: blob.type, offset: blob.offset, length: blob.length,
          ...(blob.uncompressedLength !== undefined ? { uncompressed_length: blob.uncompressedLength } : {}) })) });
      }, (error) => { this.failed ??= error; })
      .finally(() => this.uploads.delete(upload));
    this.uploads.add(upload);
  }

  private check(): void { if (this.failed) throw this.failed; }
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
