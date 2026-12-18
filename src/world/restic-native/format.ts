import zlib from 'node:zlib';
import { CRYPTO_OVERHEAD, decrypt, type CipherKey } from './crypto.js';

/**
 * restic's repository format (design doc "Repository Format", versions 1
 * and 2): what the files in a repository hold once decrypted.
 *
 * - config, index and snapshot files ("unpacked" files): encrypted JSON. In
 *   format 2 the plaintext may start with a version byte, 0x02 = the rest is
 *   zstd-compressed; plain JSON starts with `{` or `[` (as every format-1 file).
 * - pack files (`data/`): blobs, each encrypted on its own (and in format 2
 *   optionally compressed before), then the encrypted header listing them,
 *   then the header's length (uint32, little-endian).
 */

export type BlobType = 'data' | 'tree';

/** One blob of a pack, as the header (or an index) lists it. `uncompressedLength`
 * is set only for a compressed blob; `length` is what is stored (encrypted). */
export interface PackedBlob { id: string; type: BlobType; offset: number; length: number; uncompressedLength?: number }

/** An integrity failure: bytes that do not authenticate or do not hash to
 * their id. Never names a key or any content. */
export class RepositoryIntegrityError extends Error {
  constructor(what: string) { super(`the repository is damaged: ${what}`); this.name = 'RepositoryIntegrityError'; }
}

/** The JSON of an unpacked file's plaintext. */
export function unpackedJson<T>(plaintext: Buffer): T {
  return JSON.parse(unpacked(plaintext).toString('utf8')) as T;
}

/** An unpacked file's plaintext without its format-2 version header. */
export function unpacked(plaintext: Buffer): Buffer {
  if (!plaintext.length) throw new RepositoryIntegrityError('an empty file');
  const first = plaintext[0]!;
  if (first === 0x7b || first === 0x5b) return plaintext; // `{` `[`: uncompressed JSON
  if (first === 0x02) return zstd(plaintext.subarray(1));
  throw new RepositoryIntegrityError(`a file of unknown version ${first}`);
}

/** Decrypt an encrypted unpacked file (config, index, snapshot). */
export function openUnpacked<T>(key: CipherKey, data: Buffer, what: string): T {
  const plaintext = decrypt(key, data);
  if (!plaintext) throw new RepositoryIntegrityError(`${what} does not authenticate`);
  return unpackedJson<T>(plaintext);
}

/** A blob's plaintext from its stored bytes: authenticated, decrypted and,
 * when compressed, decompressed. The caller checks it hashes to its id. */
export function openBlob(key: CipherKey, stored: Uint8Array, uncompressedLength: number | undefined): Buffer {
  const plaintext = decrypt(key, stored);
  if (!plaintext) throw new RepositoryIntegrityError('a blob does not authenticate');
  if (!uncompressedLength) return plaintext;
  const raw = zstd(plaintext, uncompressedLength);
  if (raw.length !== uncompressedLength) throw new RepositoryIntegrityError('a blob decompresses to the wrong size');
  return raw;
}

/** How many plaintext bytes a blob holds. */
export function blobSize(blob: Pick<PackedBlob, 'length' | 'uncompressedLength'>): number {
  return blob.uncompressedLength || blob.length - CRYPTO_OVERHEAD;
}

const HEADER_ENTRY = 1 + 4 + 32;
const COMPRESSED_HEADER_ENTRY = 1 + 4 + 4 + 32;

/** The blobs a pack's (decrypted) header lists, with their offsets. */
export function parsePackHeader(header: Buffer): PackedBlob[] {
  const blobs: PackedBlob[] = [];
  let offset = 0;
  for (let at = 0; at < header.length;) {
    const type = header[at]!;
    const compressed = type === 2 || type === 3;
    if (type > 3 || at + (compressed ? COMPRESSED_HEADER_ENTRY : HEADER_ENTRY) > header.length) throw new RepositoryIntegrityError('a pack header is malformed');
    const length = header.readUInt32LE(at + 1);
    const uncompressedLength = compressed ? header.readUInt32LE(at + 5) : undefined;
    const id = header.subarray(at + (compressed ? 9 : 5), at + (compressed ? 41 : 37)).toString('hex');
    blobs.push({ id, type: type === 0 || type === 2 ? 'data' : 'tree', offset, length, ...(uncompressedLength ? { uncompressedLength } : {}) });
    offset += length;
    at += compressed ? COMPRESSED_HEADER_ENTRY : HEADER_ENTRY;
  }
  return blobs;
}

/** The blobs of a whole pack file (its header read from its end). */
export function readPack(key: CipherKey, pack: Buffer): PackedBlob[] {
  if (pack.length < 4) throw new RepositoryIntegrityError('a pack is truncated');
  const length = pack.readUInt32LE(pack.length - 4);
  if (length + 4 > pack.length) throw new RepositoryIntegrityError('a pack is truncated');
  const header = decrypt(key, pack.subarray(pack.length - 4 - length, pack.length - 4));
  if (!header) throw new RepositoryIntegrityError('a pack header does not authenticate');
  return parsePackHeader(header);
}

function zstd(data: Uint8Array, size?: number): Buffer {
  try {
    return zlib.zstdDecompressSync(data, size ? { maxOutputLength: size } : {});
  } catch {
    throw new RepositoryIntegrityError('compressed data is malformed');
  }
}
