import fs from 'node:fs';
import path from 'node:path';
import type { Store } from '../../store/db.js';
import type { ObjectStore } from '../../store/objects.js';
import { objectMissing as missing, repositoryObjectKey } from '../resource-repository.js';

/** The kinds of files a restic repository holds. */
export type FileKind = 'config' | 'keys' | 'snapshots' | 'index' | 'data' | 'locks';

/**
 * Where a repository's files are: listed, read whole, or read in part (a
 * blob's bytes out of a pack). The reader needs nothing else; the writer (B1)
 * adds writes beside these.
 */
export interface RepositoryBackend {
  list(kind: Exclude<FileKind, 'config'>): Promise<string[]>;
  read(kind: FileKind, name: string): Promise<Buffer>;
  /** `length` bytes from `offset` of a file; `signal` aborting abandons the read. */
  readRange(kind: FileKind, name: string, offset: number, length: number, signal?: AbortSignal): Promise<Buffer>;
}

/** A file the repository does not have (any more: a prune removed it). */
export class RepositoryFileMissing extends Error {
  constructor(kind: FileKind) { super(`a ${kind} file of the repository is missing`); this.name = 'RepositoryFileMissing'; }
}

/**
 * A repository behind tavya's repository server (resource-repository.ts): its
 * listing is the `resource_repository_files` table, its bytes are objects of
 * the storage location's store, read by range (a file read on a local-disk
 * store, a ranged GET on S3/R2). The same files restic reads through the
 * server, without the server.
 */
export class StoreBackend implements RepositoryBackend {
  constructor(private readonly deps: { store: Pick<Store, 'listRepositoryFiles' | 'repositoryFile'>; objects: () => Promise<ObjectStore>; repository: string }) {}

  async list(kind: Exclude<FileKind, 'config'>): Promise<string[]> {
    return (await this.deps.store.listRepositoryFiles(this.deps.repository, kind)).map((file) => file.name);
  }

  async read(kind: FileKind, name: string): Promise<Buffer> {
    const file = await this.deps.store.repositoryFile(this.deps.repository, kind, kind === 'config' ? 'config' : name);
    if (!file) throw new RepositoryFileMissing(kind);
    if (file.content !== undefined) return Buffer.from(file.content, 'base64');
    const objects = await this.deps.objects();
    try { return await objects.get(repositoryObjectKey(this.deps.repository, kind, name)); }
    catch (error) { throw missing(error) ? new RepositoryFileMissing(kind) : error; }
  }

  async readRange(kind: FileKind, name: string, offset: number, length: number, signal?: AbortSignal): Promise<Buffer> {
    if (length <= 0) return Buffer.alloc(0);
    signal?.throwIfAborted();
    const objects = await this.deps.objects();
    const key = repositoryObjectKey(this.deps.repository, kind, name);
    const read = async () => {
      try {
        if (!objects.getStream) return (await objects.get(key)).subarray(offset, offset + length);
        const { body } = await objects.getStream(key, { start: offset, end: offset + length - 1 });
        const chunks: Buffer[] = [];
        // Leaving the loop ends the object read (the body's own cleanup).
        for await (const chunk of body) { if (signal?.aborted) break; chunks.push(Buffer.from(chunk)); }
        signal?.throwIfAborted();
        const bytes = Buffer.concat(chunks);
        if (bytes.length !== length) throw new RepositoryFileMissing(kind);
        return bytes;
      } catch (error) { throw missing(error) ? new RepositoryFileMissing(kind) : error; }
    };
    return abortable(read(), signal);
  }
}

/** A repository in a directory, as restic's local backend lays it out
 * (`data/<first two hex digits>/<id>`): tests, benchmarks, a laptop. */
export class DirectoryBackend implements RepositoryBackend {
  constructor(private readonly root: string) {}

  async list(kind: Exclude<FileKind, 'config'>): Promise<string[]> {
    const base = path.join(this.root, kind);
    if (kind !== 'data') return (await fs.promises.readdir(base).catch(() => [])).filter((name) => /^[0-9a-f]{64}$/.test(name)).sort();
    const names: string[] = [];
    for (const prefix of (await fs.promises.readdir(base).catch(() => [])).sort())
      names.push(...(await fs.promises.readdir(path.join(base, prefix)).catch(() => [])).filter((name) => /^[0-9a-f]{64}$/.test(name)).sort());
    return names;
  }

  async read(kind: FileKind, name: string): Promise<Buffer> {
    try { return await fs.promises.readFile(this.file(kind, name)); }
    catch (error) { throw missing(error) ? new RepositoryFileMissing(kind) : error; }
  }

  async readRange(kind: FileKind, name: string, offset: number, length: number, signal?: AbortSignal): Promise<Buffer> {
    signal?.throwIfAborted();
    let handle: fs.promises.FileHandle;
    try { handle = await fs.promises.open(this.file(kind, name), 'r'); }
    catch (error) { throw missing(error) ? new RepositoryFileMissing(kind) : error; }
    try {
      const bytes = Buffer.alloc(length);
      let read = 0;
      while (read < length) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(bytes, read, length - read, offset + read);
        if (!bytesRead) throw new RepositoryFileMissing(kind);
        read += bytesRead;
      }
      return bytes;
    } finally { await handle.close(); }
  }

  private file(kind: FileKind, name: string): string {
    if (kind === 'config') return path.join(this.root, 'config');
    if (!/^[0-9a-f]{64}$/.test(name)) throw new RepositoryFileMissing(kind);
    return kind === 'data' ? path.join(this.root, 'data', name.slice(0, 2), name) : path.join(this.root, kind, name);
  }
}

/** `work`, or `signal`'s reason as soon as it aborts (the work then stops on its own). */
function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  work.catch(() => {});
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
