import fs from 'node:fs';
import path from 'node:path';
import { phase } from '../../util/phases.js';
import type { Store } from '../../store/db.js';
import type { ObjectStore } from '../../store/objects.js';
import { objectMissing as missing, repositoryObjectKey } from '../resource-repository.js';

/** The kinds of files a restic repository holds. */
export type FileKind = 'config' | 'keys' | 'snapshots' | 'index' | 'data' | 'locks';

/** The kinds of files the writer adds: never the config or a key. */
export type WritableKind = 'data' | 'index' | 'snapshots' | 'locks';

/**
 * Where a repository's files are: listed, read whole, or read in part (a
 * blob's bytes out of a pack). The reader needs nothing else; the writer
 * (writer.ts) also adds files, and removes only its own locks and, after a
 * failed write, the packs it stored itself that no index lists yet.
 */
export interface RepositoryBackend {
  list(kind: Exclude<FileKind, 'config'>): Promise<string[]>;
  read(kind: FileKind, name: string): Promise<Buffer>;
  /** `length` bytes from `offset` of a file; `signal` aborting abandons the read. */
  readRange(kind: FileKind, name: string, offset: number, length: number, signal?: AbortSignal): Promise<Buffer>;
  /** Add a file named by its content's SHA-256. `quota`: refuse it over the
   * organization's storage quota (RepositoryQuotaExceeded). `signal`
   * aborting gives the write up (the writer's stall deadline). */
  write?(kind: WritableKind, name: string, data: Buffer, options?: { quota?: boolean; signal?: AbortSignal }): Promise<void>;
  /** {@link write} in two steps: the file stored now, seen by no one until
   * the returned `record` (resource-repository.ts stageRepositoryFile). */
  stage?(kind: Exclude<WritableKind, 'locks'>, name: string, data: Buffer, options?: { quota?: boolean; signal?: AbortSignal }): Promise<() => Promise<void>>;
  /** Remove a lock this process wrote. */
  unlock?(name: string): Promise<void>;
  /** Add a lock file unless `conflicts`, shown every lock file there (its
   * bytes when known, and when it was added), says one stops it — atomically:
   * no lock file can be added between the look and this one. Where a backend
   * can (every lock file of it is added through one database), lock.ts takes
   * locks this way, without restic's settle wait. */
  lockIfFree?(name: string, data: Buffer, conflicts: (locks: Array<{ name: string; data?: Buffer; createdAt: number }>) => boolean): Promise<boolean>;
  /** Remove a pack this process stored that no index lists (a failed write's: RepositoryWriter.abandon). */
  remove?(kind: 'data', name: string): Promise<void>;
}

/** The organization's storage quota has no room for a file. */
export class RepositoryQuotaExceeded extends Error {
  constructor(readonly retainedBytes: number, readonly quotaBytes: number) {
    super(`storage quota exceeded (${retainedBytes} of ${quotaBytes} bytes used)`);
    this.name = 'RepositoryQuotaExceeded';
  }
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
  constructor(private readonly deps: { store: Pick<Store, 'listRepositoryFiles' | 'repositoryFile'>; objects: () => Promise<ObjectStore>; repository: string;
    /** How a file is added as the repository server adds one (resource-repository.ts storeRepositoryFile). */
    write?: (kind: WritableKind, name: string, data: Buffer, options: { quota: boolean; signal?: AbortSignal }) => Promise<void>;
    stage?: (kind: Exclude<WritableKind, 'locks'>, name: string, data: Buffer, options: { quota: boolean; signal?: AbortSignal }) => Promise<() => Promise<void>>;
    unlock?: (name: string) => Promise<void>;
    lockIfFree?: RepositoryBackend['lockIfFree'];
    /** How a file is removed as the repository server removes one (its row, then its object). */
    remove?: (kind: 'data', name: string) => Promise<void> }) {
    if (deps.write) this.write = (kind, name, data, options) => phase(`repo.put.${kind}`, () => deps.write!(kind, name, data,
      { quota: options?.quota ?? false, ...(options?.signal ? { signal: options.signal } : {}) }));
    if (deps.stage) this.stage = async (kind, name, data, options) => {
      const record = await phase(`repo.put.${kind}`, () => deps.stage!(kind, name, data, { quota: options?.quota ?? false, ...(options?.signal ? { signal: options.signal } : {}) }));
      return () => phase(`repo.record.${kind}`, record);
    };
    if (deps.unlock) this.unlock = (name) => phase('repo.unlock', () => deps.unlock!(name));
    if (deps.lockIfFree) this.lockIfFree = (name, data, conflicts) => phase('repo.lock-if-free', () => deps.lockIfFree!(name, data, conflicts));
    if (deps.remove) this.remove = (kind, name) => deps.remove!(kind, name);
  }
  readonly write?: RepositoryBackend['write'];
  readonly stage?: RepositoryBackend['stage'];
  readonly unlock?: RepositoryBackend['unlock'];
  readonly lockIfFree?: RepositoryBackend['lockIfFree'];
  readonly remove?: RepositoryBackend['remove'];

  list(kind: Exclude<FileKind, 'config'>): Promise<string[]> {
    return phase(`repo.list.${kind}`, async () => (await this.deps.store.listRepositoryFiles(this.deps.repository, kind)).map((file) => file.name));
  }

  read(kind: FileKind, name: string): Promise<Buffer> { return phase(`repo.get.${kind}`, () => this.readFile(kind, name)); }

  private async readFile(kind: FileKind, name: string): Promise<Buffer> {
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
    return phase(`repo.range.${kind}`, () => abortable(read(), signal));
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

  async write(kind: WritableKind, name: string, data: Buffer): Promise<void> {
    const file = this.file(kind, name);
    if (fs.existsSync(file)) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Whole or not at all, as restic's local backend writes (a temporary file renamed).
    const temporary = `${file}-tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
    await fs.promises.writeFile(temporary, data, { mode: 0o400 });
    await fs.promises.rename(temporary, file);
  }

  async unlock(name: string): Promise<void> {
    await fs.promises.rm(this.file('locks', name), { force: true });
  }

  async remove(kind: 'data', name: string): Promise<void> {
    await fs.promises.rm(this.file(kind, name), { force: true });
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
