/**
 * tavya's own reader of restic repositories (wiki features/resource-storage §
 * Native reader; planned/files-drive D1). The pieces a writer shares:
 * crypto (restic's AES-256-CTR + Poly1305-AES), format (unpacked files, packs,
 * blobs), the blob index, the backends a repository's files are read from.
 */
export { CRYPTO_OVERHEAD, decrypt, encrypt, mac, masterKeyOf, sha256, type CipherKey } from './crypto.js';
export { blobSize, openBlob, openUnpacked, parsePackHeader, readPack, RepositoryIntegrityError, unpacked, unpackedJson,
  type BlobType, type PackedBlob } from './format.js';
export { BlobIndex, type IndexEntry, type IndexFile } from './blob-index.js';
export { DirectoryBackend, RepositoryFileMissing, StoreBackend, type FileKind, type RepositoryBackend } from './backend.js';
export { NativeRepository, RepositoryKeyError, unlock, treeCache, type ReaderStats, type RepositoryConfig, type Snapshot, type TreeNode } from './repository.js';
export { RepositoryPool } from './pool.js';
export { ReadBudget, readBudget } from './read-budget.js';
export { diffTrees, factsOf, type DiffRoot, type NodeFacts, type TreeChange } from './tree-diff.js';
export { contentIdentity, contentIdentityOf } from './identity.js';

/** Whether reads go through the native reader (default) or the restic
 * binary (`KARMAX_RESTIC_NATIVE=0`, the installation's escape hatch). */
export function nativeReads(): boolean { return process.env.KARMAX_RESTIC_NATIVE !== '0'; }
