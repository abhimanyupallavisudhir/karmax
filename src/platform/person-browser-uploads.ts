/**
 * Large uploads to a person's computer (wiki features/browser-capabilities § Large files): a file over
 * PERSON_BROWSER_INLINE_MAX_BYTES that an agent gives a page in tavya's browser on that computer (person_browser
 * upload_file) is staged here first, then streamed to the computer (src/relay/transfers.mjs) before the page gets it
 * by its path.
 *
 * - The agent's tool (prepareUpload) registers the file (`create`), then sends it in chunks of
 *   PERSON_BROWSER_UPLOAD_CHUNK_BYTES: for each, `chunk` answers with the store's own address for exactly that chunk,
 *   bound to its SHA-256 (a store that checks checksums refuses anything else), or tavya's own (`putChunk`) where the
 *   store has none; `complete` checks every chunk is there.
 * - The person's relay fetches each chunk (`relayChunk`: its own sign-in, the file's owner only), checks it against its
 *   hash, and the whole file against the file's. Each chunk's bytes count against the person's day once
 *   (PERSON_BROWSER_UPLOAD_DAY_MAX_BYTES, checked as a file is registered).
 * - The staged copy is deleted as soon as the relay has the whole file (`received`), or PERSON_BROWSER_UPLOAD_KEEP_MS
 *   after it was registered (`sweep`). Its objects are deleted at once, never kept for the delayed delete
 *   (src/store/deferred-delete.ts): nothing restores an upload in progress.
 *
 * An upload is one kv row (`person-upload:<id>`); its chunks are `person-uploads/<task>/<id>/<n>` (the reconciliation
 * knows them by that row: src/store/object-reconciliation.ts).
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Store } from '../store/db.js';
import { checksumHeader, type ObjectStore } from '../store/objects.js';
import { PERSON_BROWSER_UPLOAD_CHUNK_BYTES, PERSON_BROWSER_UPLOAD_DAY_MAX_BYTES, PERSON_BROWSER_UPLOAD_FILE_MAX_BYTES,
  PERSON_BROWSER_UPLOAD_MAX_FILES, uploadMediaType } from '../domain/person-browser-tool.js';

/** A staged upload no relay received is deleted this long after it was registered. */
export const PERSON_BROWSER_UPLOAD_KEEP_MS = 24 * 3600_000;
/** How long a store address for one chunk is good for (the transfer of one chunk starts well within it). */
const URL_SECONDS = 15 * 60;
const SHA256 = /^[0-9a-f]{64}$/;
const SWEEP_EVERY_MS = 10 * 60_000;

export interface StagedUpload {
  id: string;
  taskId: string;
  /** Whose computer it goes to (the person whose browser it is). */
  owner: string;
  name: string;
  type: string;
  size: number;
  chunkBytes: number;
  /** Each chunk's SHA-256, once the agent announced it (null: not yet). */
  chunks: Array<string | null>;
  /** The whole file's SHA-256, once complete. */
  sha256?: string;
  createdAt: number;
  completedAt?: number;
  /** Chunks the relay fetched (each counted against the day once). */
  fetched: number[];
  /** The relay has it whole (its staged copy is gone). */
  receivedAt?: number;
  /** The task told `transferring`: told again (woken) once the relay has it. */
  awaitedBy?: string;
}

/** What a relay is told of a file to receive (receive_files): enough to fetch, check and name it. */
export interface ReceivableFile { upload: string; name: string; type: string; size: number; sha256: string; chunkBytes: number; chunks: string[] }

export class UploadRefused extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

const uploadKey = (id: string) => `person-upload:${id}`;
const dayKey = (owner: string, day: string) => `person-upload-day:${owner}:${day}`;
const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);
const objectKey = (upload: Pick<StagedUpload, 'taskId' | 'id'>, index: number) => `person-uploads/${upload.taskId}/${upload.id}/${index}`;
const gb = (bytes: number) => `${Number((bytes / 1024 ** 3).toFixed(1))} GB`;

export class PersonBrowserUploads {
  private sweptAt = 0;

  constructor(private deps: { store: Store; objects(): ObjectStore; now?: () => number }) {}

  private now() { return this.deps.now?.() ?? Date.now(); }

  private async read(id: string): Promise<StagedUpload | undefined> {
    const raw = await this.deps.store.kvGet(uploadKey(id));
    if (!raw) return undefined;
    try { return JSON.parse(raw) as StagedUpload; } catch { return undefined; }
  }

  private async write(upload: StagedUpload): Promise<void> { await this.deps.store.kvSet(uploadKey(upload.id), JSON.stringify(upload)); }

  private async all(): Promise<StagedUpload[]> {
    const rows = await this.deps.store.kvEntries('person-upload:');
    return rows.map((row) => { try { return JSON.parse(row.value) as StagedUpload; } catch { return undefined; } }).filter((row): row is StagedUpload => !!row?.id);
  }

  /** A task's own upload, or refused (another task's, gone, or expired). */
  private async own(id: string, taskId: string): Promise<StagedUpload> {
    const upload = await this.read(String(id));
    if (!upload || upload.taskId !== taskId || this.now() - upload.createdAt > PERSON_BROWSER_UPLOAD_KEEP_MS)
      throw new UploadRefused('not_found', 'No such upload of this task (uploads are kept for 24 hours): call upload_file again.');
    return upload;
  }

  /** Bytes streamed to `owner`'s computer today, and what their registered uploads not fetched yet will add. */
  async today(owner: string): Promise<{ used: number; pending: number }> {
    const now = this.now();
    const used = Number(await this.deps.store.kvGet(dayKey(owner, utcDay(now)))) || 0;
    let pending = 0;
    for (const upload of await this.all()) {
      if (upload.owner !== owner || upload.receivedAt || now - upload.createdAt > PERSON_BROWSER_UPLOAD_KEEP_MS) continue;
      pending += Math.max(0, upload.size - upload.fetched.length * upload.chunkBytes);
    }
    return { used, pending };
  }

  /**
   * Register a file of a task's agent for `owner`'s computer: its id, chunk size, and the chunks tavya holds already
   * (the same task sending a file of the same name and size again: only chunks that differ are sent again).
   */
  async create(input: { taskId: string; owner: string; name: string; size: number }): Promise<{ id: string; chunkBytes: number; chunks: Array<string | null> }> {
    void this.sweepNow();
    const name = String(input.name ?? '').replace(/[\\/\x00-\x1f]/g, '_').slice(0, 200) || 'file';
    const size = Number(input.size);
    if (!Number.isSafeInteger(size) || size < 0) throw new UploadRefused('bad_request', 'upload needs the file’s size in bytes');
    if (size > PERSON_BROWSER_UPLOAD_FILE_MAX_BYTES)
      throw new UploadRefused('too_large', `${name} is ${gb(size)}: files up to ${gb(PERSON_BROWSER_UPLOAD_FILE_MAX_BYTES)} can be sent to a person’s computer (it protects their disk and connection).`);
    const now = this.now();
    // The same file again (a retry, or the same package for a second field): its chunks' hashes tell the agent what to
    // skip, and one their computer holds already (received) needs no byte at all.
    const again = (await this.all()).find((upload) => upload.taskId === input.taskId && upload.owner === input.owner && upload.name === name
      && upload.size === size && now - upload.createdAt < PERSON_BROWSER_UPLOAD_KEEP_MS / 2);
    if (again) return { id: again.id, chunkBytes: again.chunkBytes, chunks: again.chunks };
    const open = (await this.all()).filter((upload) => upload.taskId === input.taskId && !upload.receivedAt).length;
    if (open >= PERSON_BROWSER_UPLOAD_MAX_FILES * 2) throw new UploadRefused('too_many', 'This task has too many uploads under way: let them finish first.');
    const { used, pending } = await this.today(input.owner);
    if (used + pending + size > PERSON_BROWSER_UPLOAD_DAY_MAX_BYTES) {
      throw new UploadRefused('day_limit', `Agents may send ${gb(PERSON_BROWSER_UPLOAD_DAY_MAX_BYTES)} a day to a person’s computer (their connection is theirs to pay for); `
        + `${gb(used + pending)} are sent or on their way today, so ${name} (${gb(size)}) would pass it. It resets at midnight UTC.`);
    }
    const chunkBytes = PERSON_BROWSER_UPLOAD_CHUNK_BYTES;
    const upload: StagedUpload = { id: `pbu_${randomBytes(12).toString('hex')}`, taskId: input.taskId, owner: input.owner, name, type: uploadMediaType(name), size,
      chunkBytes, chunks: Array.from({ length: Math.ceil(size / chunkBytes) }, () => null), createdAt: now, fetched: [] };
    await this.write(upload);
    return { id: upload.id, chunkBytes, chunks: upload.chunks };
  }

  /** Where the agent sends one chunk: the store's own address bound to its hash, or tavya's (`path`); or nothing (`present`). */
  async chunk(id: string, taskId: string, index: number, sha256: string): Promise<{ present: true } | { put: { url: string; headers: Record<string, string> } | { path: string } }> {
    const upload = await this.own(id, taskId);
    if (!Number.isSafeInteger(index) || index < 0 || index >= upload.chunks.length) throw new UploadRefused('bad_request', `no chunk ${index} in a file of ${upload.chunks.length}`);
    if (!SHA256.test(String(sha256))) throw new UploadRefused('bad_request', 'a chunk needs its SHA-256 (hex)');
    if (upload.chunks[index] === sha256) return { present: true };
    // Another file under the same name: what the person's computer holds is not it, and the staged copy is gone.
    if (upload.receivedAt) this.restage(upload);
    upload.chunks[index] = sha256;
    upload.completedAt = undefined;
    upload.sha256 = undefined;
    await this.write(upload);
    const objects = this.deps.objects();
    if (!objects.presign) return { put: { path: `/api/person-browser/uploads/${encodeURIComponent(upload.id)}/chunks/${index}/data` } };
    return { put: { url: await objects.presign('PUT', objectKey(upload, index), URL_SECONDS, { sha256 }), headers: checksumHeader(sha256) } };
  }

  /** A chunk sent to tavya itself (a store with no addresses of its own): stored only if it is what was announced. */
  async putChunk(id: string, taskId: string, index: number, bytes: Buffer): Promise<void> {
    const upload = await this.own(id, taskId);
    const expected = upload.chunks[index];
    if (!expected) throw new UploadRefused('bad_request', `announce chunk ${index} first`);
    const length = Math.min(upload.chunkBytes, upload.size - index * upload.chunkBytes);
    if (bytes.length !== length || createHash('sha256').update(bytes).digest('hex') !== expected)
      throw new UploadRefused('bad_request', `chunk ${index} is not what was announced (its size or SHA-256 differs)`);
    await this.deps.objects().put(objectKey(upload, index), bytes, 'application/octet-stream');
  }

  /** Is every chunk in the store? `missing` names those that are not (forgotten, so the agent sends them again). */
  async complete(id: string, taskId: string, sha256: string): Promise<{ complete: true } | { missing: number[] }> {
    const upload = await this.own(id, taskId);
    if (!SHA256.test(String(sha256))) throw new UploadRefused('bad_request', 'complete needs the file’s SHA-256 (hex)');
    // On their computer already, the same file: nothing to send (its staged copy is gone, as it should be).
    if (upload.receivedAt && upload.sha256 === sha256) return { complete: true };
    if (upload.receivedAt) this.restage(upload);
    const objects = this.deps.objects();
    const missing: number[] = [];
    for (const [index, hash] of upload.chunks.entries()) {
      if (!hash) { missing.push(index); continue; }
      const length = Math.min(upload.chunkBytes, upload.size - index * upload.chunkBytes);
      const held = objects.head ? await objects.head(objectKey(upload, index)).catch(() => undefined) : { bytes: length };
      if (held?.bytes !== length) missing.push(index);
    }
    if (missing.length) {
      for (const index of missing) upload.chunks[index] = null;
      await this.write(upload);
      return { missing };
    }
    upload.sha256 = sha256;
    upload.completedAt = this.now();
    await this.write(upload);
    return { complete: true };
  }

  /** The files an upload_file names, as its person's relay receives them: this task's, complete, for that person. */
  async receivable(ids: unknown[], taskId: string, owner: string): Promise<ReceivableFile[]> {
    const files: ReceivableFile[] = [];
    for (const id of ids.slice(0, PERSON_BROWSER_UPLOAD_MAX_FILES)) {
      const upload = await this.own(String(id), taskId);
      if (upload.owner !== owner) throw new UploadRefused('bad_request', `${upload.name} was staged for another person’s computer: call upload_file again.`);
      if (!upload.sha256 || upload.chunks.some((hash) => !hash)) throw new UploadRefused('bad_request', `${upload.name} has not reached tavya whole yet: call upload_file again.`);
      files.push({ upload: upload.id, name: upload.name, type: upload.type, size: upload.size, sha256: upload.sha256, chunkBytes: upload.chunkBytes, chunks: upload.chunks as string[] });
    }
    return files;
  }

  /**
   * A chunk for the person's relay (their own sign-in: `userId` must be the file's owner): the store's short-lived
   * address, or the bytes. Each chunk counts against their day once, however often it is fetched again.
   */
  async relayChunk(id: string, userId: string, index: number): Promise<{ url: string } | { bytes: number; body: AsyncIterable<Buffer> } | { data: Buffer }> {
    const upload = await this.read(String(id));
    if (!upload || upload.owner !== userId || upload.receivedAt || this.now() - upload.createdAt > PERSON_BROWSER_UPLOAD_KEEP_MS)
      throw new UploadRefused('not_found', 'No such upload (it may have expired: the agent sends it again)');
    if (!upload.completedAt || !Number.isSafeInteger(index) || index < 0 || index >= upload.chunks.length) throw new UploadRefused('bad_request', `no chunk ${index}`);
    if (!upload.fetched.includes(index)) {
      upload.fetched.push(index);
      await this.write(upload);
      const day = dayKey(userId, utcDay(this.now()));
      const length = Math.min(upload.chunkBytes, upload.size - index * upload.chunkBytes);
      await this.deps.store.kvSet(day, String((Number(await this.deps.store.kvGet(day)) || 0) + length));
    }
    const objects = this.deps.objects();
    const key = objectKey(upload, index);
    if (objects.presign) return { url: await objects.presign('GET', key, URL_SECONDS) };
    if (objects.getStream) return objects.getStream(key);
    return { data: await objects.get(key) };
  }

  /**
   * The relay has the whole file: its staged copy goes. The upload, and whether the task that waits on it (awaitedBy)
   * has every file it waits on now (`allThere`); undefined if not this person's, or said before.
   */
  async received(userId: string, id: string): Promise<{ upload: StagedUpload; allThere: boolean } | undefined> {
    const upload = await this.read(String(id));
    if (!upload || upload.owner !== userId || upload.receivedAt) return undefined;
    upload.receivedAt = this.now();
    await this.write(upload);
    await this.deleteObjects(upload);
    const waiting = upload.awaitedBy;
    const allThere = !!waiting && !(await this.all()).some((other) => other.awaitedBy === waiting && !other.receivedAt);
    return { upload, allThere };
  }

  /** Has the person's computer received it (their relay said so)? */
  async wasReceived(id: string): Promise<boolean> { return !!(await this.read(String(id)))?.receivedAt; }

  /** Staged again from scratch: the person's computer does not hold it (another file of that name, or it lost it). */
  private restage(upload: StagedUpload): void {
    upload.receivedAt = undefined;
    upload.sha256 = undefined;
    upload.completedAt = undefined;
    upload.awaitedBy = undefined;
    upload.fetched = [];
    upload.chunks = upload.chunks.map(() => null);
  }

  /** The person's computer no longer has a file it received (its relay restarted): the next upload_file sends it again. */
  async lost(id: string, taskId: string): Promise<void> {
    const upload = await this.read(String(id));
    if (!upload || upload.taskId !== taskId || !upload.receivedAt) return;
    this.restage(upload);
    await this.write(upload);
  }

  /** A task heard these were still on their way: it is told when each arrives (received). */
  async awaited(ids: string[], taskId: string): Promise<void> {
    for (const id of ids) {
      const upload = await this.read(id);
      if (!upload || upload.taskId !== taskId || upload.receivedAt) continue;
      upload.awaitedBy = taskId;
      await this.write(upload);
    }
  }

  private async deleteObjects(upload: StagedUpload): Promise<void> {
    const objects = this.deps.objects();
    for (const index of upload.chunks.keys()) await objects.delete(objectKey(upload, index)).catch(() => undefined);
  }

  /** Uploads past PERSON_BROWSER_UPLOAD_KEEP_MS go, with their chunks; the day counters of past days too. */
  async sweep(): Promise<number> {
    const now = this.now();
    let removed = 0;
    for (const upload of await this.all()) {
      if (now - upload.createdAt <= PERSON_BROWSER_UPLOAD_KEEP_MS) continue;
      if (!upload.receivedAt) await this.deleteObjects(upload);
      await this.deps.store.kvDelete(uploadKey(upload.id));
      removed++;
    }
    const today = utcDay(now);
    for (const row of await this.deps.store.kvEntries('person-upload-day:')) if (!row.key.endsWith(`:${today}`)) await this.deps.store.kvDelete(row.key);
    return removed;
  }

  /** At most once per SWEEP_EVERY_MS, in the background of the request that asks. */
  private async sweepNow(): Promise<void> {
    if (this.now() - this.sweptAt < SWEEP_EVERY_MS) return;
    this.sweptAt = this.now();
    await this.sweep().catch((error) => console.warn('[person-browser] upload sweep failed:', (error as Error)?.message ?? error));
  }
}
