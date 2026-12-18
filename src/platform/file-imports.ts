import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Store } from '../store/db.js';
import {
  ACTIVE_IMPORT_STATES, PROVIDER_NAMES, candidateName, safeName,
  type ImportError, type ImportPause, type ImportProvider, type ImportView,
} from '../domain/file-imports.js';
import {
  claimFileImport, countActiveImports, failedImportItems, getFileImport, importFolderTaken, importItemsLeft, importTargetTaken, insertFileImport,
  listFileImports, nextImportFolder, nextImportItems, planImportItems, pruneFileImport, recordImportPage, releaseFileImportClaim, renewFileImportClaim,
  seenImport, setFileImportState, setImportItemUpload, settleImportItems,
  type FileImportItem, type FileImportRow, type ImportFolder, type NewImportItem,
} from '../store/file-imports.js';
import {
  ProviderAuthError, ProviderError, ProviderLimited, ProviderNotFound, RateLimiter, sourceProvider,
  type ProviderEndpoints, type SourceEntry, type SourceFolder, type SourceProvider,
} from '../integrations/file-import-providers.js';
import { EditRefused, RepositoryLocked, RepositoryLockLost, RepositoryQuotaExceeded, RepositoryWriteStalled } from '../world/restic-native/index.js';
import { NativeWriteUnavailable } from '../world/native-write.js';
import type { FileEdit } from '../world/restic-native/version.js';
import { UploadError, type ResumableUploads } from '../world/resumable-uploads.js';
import { listFileUploads, type FileUploadRow } from '../store/file-uploads.js';

/**
 * Imports into Files from Google Drive and Dropbox (wiki features/project-files
 * § Imports; planned/files-drive Phase 3): a connected account's folder,
 * walked a page at a time and written file by file through the per-file write
 * path — small files in batches of one version each (ProjectResourceService
 * .changeFiles), big ones streamed into a resumable upload part by part, from
 * where it stopped (a Range request), then written as one more change. Google's
 * own documents are exported as .docx/.xlsx/.pptx (Drawings as .pdf).
 *
 * All of an import's progress is in the database (src/store/file-imports.ts):
 * any server takes up an import whose lease lapsed (a crash, a deploy) and
 * goes on from what was recorded — never writing a file twice, because where
 * each file goes, and what was there, is recorded before its bytes are. A
 * later import of the same folder skips each file already there (the same
 * provider file and revision, its content untouched since).
 *
 * It never fails half-silently: a full storage quota pauses it saying so (and
 * it goes on by itself once there is room), an account whose sign-in the
 * provider refuses pauses it until someone signs in again, and every file left
 * out is listed with why.
 */

/** Who starts or acts on an import: a person, or a task's agent (`task:<id>`). */
export interface ImportCaller {
  /** user:<id> | task:<id>: whose authority it runs with, judged anew as it runs. */
  principal: string;
  /** The file activity log's actor for what it writes. */
  actor?: string;
}

/** An account an import may read, as the caller may use it. */
export interface ImportAccount { connectionId: string; provider: ImportProvider; label: string; status: string; project?: boolean }

/** The app connections an import reads through, judged as `principal` (the gateway's, over ServiceConnections). */
export interface ImportAccounts {
  /** The Drive and Dropbox accounts `principal` may import from into `projectId`. */
  list(organizationId: string, projectId: string, principal: string): Promise<ImportAccount[]>;
  /** One of them, with its token (`fresh`: fetched anew); refused (ImportRefusal) when `principal` may not use it. */
  open(organizationId: string, projectId: string, principal: string, connectionId: string)
    : Promise<{ provider: ImportProvider; label: string; token: (fresh?: boolean) => Promise<string> }>;
}

/** A refusal the caller can act on: `status` as HTTP; `reconnect` when the account must be signed in again. */
export class ImportRefusal extends Error {
  constructor(message: string, readonly status: number, readonly reconnect?: string) { super(message); this.name = 'ImportRefusal'; }
}

export interface FileImportsDeps {
  store: Store;
  accounts: ImportAccounts;
  /** Where a Files folder of the project is in its data (made for it if it is a repository's folder or the open top level). */
  target(projectId: string, destination: string, caller: ImportCaller): Promise<{ attachmentId: string; inside: string }>;
  /** A data folder's entries (a Files path); none when it does not exist yet. `contentId`: a file's content identity. */
  entries(projectId: string, filesPath: string): Promise<Map<string, { kind: 'file' | 'directory' | 'other'; contentId?: string }>>;
  /** One batch of changes as the next version of the data (the per-file write path), recorded as `via: import`. */
  write(row: FileImportRow, edits: FileEdit[]): Promise<{ changes: Array<{ path: string; op: string; contentId?: string }> }>;
  uploads: () => ResumableUploads;
  /** A resumable upload's blobs are a version's now. */
  usedUpload(upload: FileUploadRow): Promise<void>;
  /** Whether the organization's storage has room again (a paused import looks before it goes on). */
  hasRoom(row: FileImportRow): Promise<boolean>;
  /**
   * Whether the import may still go on as its starter: they may still change
   * the project's data, and its destination is still the data it writes into.
   * Throws an ImportRefusal saying why not. Judged when a run begins and every
   * `recheckMs` while it runs.
   */
  recheck?(row: FileImportRow): Promise<void>;
  /** Files changed in a project (open pages re-read). */
  changed?(projectId: string): Promise<void>;
  endpoints?: Partial<ProviderEndpoints>;
  limiter?: RateLimiter;
  now?: () => number;
  /** Tuning (tests shrink them). */
  limits?: Partial<typeof IMPORT_LIMITS>;
  log?: (line: string) => void;
}

export const IMPORT_LIMITS = {
  /** Files up to this size are fetched whole (to a scratch file) and written in batches; bigger ones stream into a resumable upload. */
  small: 16 * 1024 * 1024,
  /** A batch: at most this many files, or this many bytes, in one version. */
  batchFiles: 200,
  batchBytes: 64 * 1024 * 1024,
  /** Small files fetched at once. */
  parallel: 4,
  /** A big file's part: one Range request into one resumable-upload part. */
  part: 512 * 1024 * 1024,
  /** A Google document's export is fetched up to this size (Google states none for export links); past it, it is left out. */
  exportMax: 256 * 1024 * 1024,
  /** A server's imports running at once. */
  concurrency: 2,
  /** One person's (or task's) imports going at once. */
  perPrincipal: 5,
  /** The lease of the server running an import, renewed while it runs. */
  leaseMs: 120_000,
  /** How often an idle server looks for imports due. */
  pollMs: 5_000,
  /** A paused import looks again after this long: quota; sign-in; native writes off on this server (KARMAX_RESTIC_NATIVE=0). */
  quotaRecheckMs: 10 * 60_000,
  reconnectRecheckMs: 5 * 60_000,
  offRecheckMs: 5 * 60_000,
  /** The starter's right to write there, and the account, judged again this often while it runs. */
  recheckMs: 4 * 60_000,
  /** A run lets go of its import after this long (it goes to the back of the queue), so a big one never holds a server's slot for hours. */
  sliceMs: 5 * 60_000,
  /** One organization's imports running at once, on all servers. */
  perOrganization: 2,
  /** Something else went wrong (the storage, the network): tried again, backing off, this many times in a row before it fails. */
  retries: 8,
  /** The account opened or its token read: given up after this long (the connection service bounds its own calls at 30 s too). */
  accountMs: 60_000,
  /** Its connection service unavailable this long, with no step done since: it fails, saying why (its starter may resume it). */
  unavailableMaxMs: 24 * 60 * 60_000,
};

const NO_ROOM = 'Paused: the organization’s storage is full. Free some space or add storage: it goes on by itself once there is room.';
const reconnectMessage = (provider: ImportProvider, account: string) =>
  `Paused: ${PROVIDER_NAMES[provider]} refused the sign-in of ${account}. Sign in again (Reconnect): it goes on by itself.`;

function join(...parts: string[]): string { return parts.filter(Boolean).join('/'); }

/** An item as its provider names it. */
const sourceOf = (item: FileImportItem) => ({ id: item.sourceId, name: item.name, revision: item.revision, ...(item.export ? { export: item.export } : {}) });

/** An import as `viewer` sees it: the account's name and connection only to whoever started it (a person's own account is theirs alone). */
export function importView(row: FileImportRow, viewer?: string): ImportView {
  const own = viewer === undefined || viewer === row.principal;
  return {
    id: row.id, projectId: row.projectId, provider: row.provider, connectionId: own ? row.connectionId : '', account: own ? row.account : PROVIDER_NAMES[row.provider],
    source: { id: row.sourceId, name: row.sourceName }, destination: row.destination, state: row.state,
    ...(row.reason ? { reason: row.reason } : {}), ...(row.message ? { message: row.message } : {}),
    files: { found: row.filesFound, done: row.filesDone, skipped: row.filesSkipped, failed: row.filesFailed }, folders: { failed: row.foldersFailed },
    bytes: { found: row.bytesFound, done: row.bytesDone }, walking: row.walking,
    by: row.principal, createdAt: row.createdAt, updatedAt: row.updatedAt, ...(row.finishedAt !== undefined ? { finishedAt: row.finishedAt } : {}),
  };
}

/** A folder the provider refuses to list to this account, for good (not its sign-in, not a slow-down). */
function unreadable(error: unknown): boolean {
  return error instanceof ProviderError && !(error instanceof ProviderAuthError) && !(error instanceof ProviderLimited)
    && (error.status === 403 || /restricted_content|insufficientFilePermissions|access_denied/i.test(error.message));
}

/** Why a write could not go on that pauses the import rather than failing a file. */
function noRoom(error: unknown): boolean {
  return error instanceof RepositoryQuotaExceeded || (error instanceof UploadError && error.status === 507)
    || (error instanceof Error && error.name === 'StorageQuotaError');
}

/** It cannot go on, for a reason a retry does not change (its starter may no longer write there, the account is not theirs): failed at once, saying why. */
class Stopped extends Error {}

/** Something that passes (the connection service down a while, a database hiccup): tried again, backing off, then paused, never failed. */
class Transient extends Error {}

/** This file changed at the provider while it was fetched: it alone is left out (the next import brings it). */
class Changed extends Error {}
const CHANGED = 'It changed while being imported: import it again.';

/** Its turn is over (its time slice spent): back in the queue now, resuming where it is (a big file from its upload's offset). */
class Yield extends Error {}

class Paused extends Error {
  constructor(readonly reason: ImportPause, message: string, readonly retryAfterMs: number) { super(message); }
}

export class FileImports {
  private readonly limiter: RateLimiter;
  private readonly limits: typeof IMPORT_LIMITS;
  private running = false;
  private loops: Promise<void>[] = [];
  private readonly active = new Map<string, AbortController>();
  private readonly waiting = new Set<() => void>();

  constructor(private readonly deps: FileImportsDeps) {
    this.limiter = deps.limiter ?? new RateLimiter();
    this.limits = { ...IMPORT_LIMITS, ...deps.limits };
  }

  private now(): number { return this.deps.now?.() ?? Date.now(); }
  private log(line: string): void { (this.deps.log ?? ((text) => console.warn(`[files import] ${text}`)))(line); }

  private provider(row: Pick<FileImportRow, 'provider' | 'connectionId'>, token: (fresh?: boolean) => Promise<string>): SourceProvider {
    return sourceProvider({ provider: row.provider, key: `${row.provider}:${row.connectionId}`, token, limiter: this.limiter,
      ...(this.deps.endpoints ? { endpoints: this.deps.endpoints } : {}) });
  }

  // ── what people and agents do ──

  async accounts(organizationId: string, projectId: string, caller: ImportCaller): Promise<ImportAccount[]> {
    return this.deps.accounts.list(organizationId, projectId, caller.principal);
  }

  /** A source folder's subfolders, for the picker (`folder` omitted: the account's top). */
  async folders(organizationId: string, projectId: string, caller: ImportCaller, connectionId: string, folder?: string, page?: string)
    : Promise<{ folder: SourceFolder; folders: SourceFolder[]; next?: string }> {
    const account = await this.deps.accounts.open(organizationId, projectId, caller.principal, connectionId);
    const provider = this.provider({ provider: account.provider, connectionId }, account.token);
    try {
      const at = folder === undefined || folder === '' || folder === 'root' ? provider.root() : await provider.folder(folder);
      const listed = await provider.folders(at.id, page);
      return { folder: at, ...listed };
    } catch (error) { throw this.refusal(error, account.provider, account.label, connectionId); }
  }

  private refusal(error: unknown, provider: ImportProvider, label: string, connectionId: string): unknown {
    if (error instanceof ProviderAuthError) return new ImportRefusal(`${PROVIDER_NAMES[provider]} refused the sign-in of ${label}: sign in again.`, 409, connectionId);
    if (error instanceof ProviderNotFound) return new ImportRefusal('That folder is not there any more.', 404);
    if (error instanceof ProviderLimited) return new ImportRefusal(`${PROVIDER_NAMES[provider]} is limiting requests: try again in a minute.`, 429);
    if (error instanceof ProviderError) return new ImportRefusal(error.message, error.status >= 500 ? 502 : 400);
    return error;
  }

  /**
   * Start importing `source` (a folder of the account; its top when omitted)
   * into the Files folder `to` (the project's top level when omitted), as a
   * folder named after the source. The caller has already been found to may
   * change the project's data.
   */
  async start(organizationId: string, projectId: string, caller: ImportCaller, input: { connection: string; source?: string; to?: string }): Promise<ImportView> {
    if (await countActiveImports(this.deps.store.db, caller.principal) >= this.limits.perPrincipal)
      throw new ImportRefusal(`You have ${this.limits.perPrincipal} imports going: wait for one to finish, or cancel one.`, 429);
    const account = await this.deps.accounts.open(organizationId, projectId, caller.principal, input.connection);
    const provider = this.provider({ provider: account.provider, connectionId: input.connection }, account.token);
    let source: SourceFolder;
    try { source = input.source === undefined || input.source === '' || input.source === 'root' ? provider.root() : await provider.folder(input.source); }
    catch (error) { throw this.refusal(error, account.provider, account.label, input.connection); }
    // Checks the token works now: a sign-in refused is answered at once, not found later.
    if (input.source === undefined || input.source === '' || input.source === 'root') {
      try { await provider.folders(source.id); }
      catch (error) { throw this.refusal(error, account.provider, account.label, input.connection); }
    }
    const destination = join(...String(input.to ?? '').split('/').filter(Boolean), safeName(source.name));
    const place = await this.deps.target(projectId, destination, caller);
    const row = await insertFileImport(this.deps.store.db, {
      id: `imp_${crypto.randomBytes(12).toString('base64url')}`, organizationId, projectId, principal: caller.principal,
      ...(caller.actor ? { actor: caller.actor } : {}), connectionId: input.connection, provider: account.provider, account: account.label,
      sourceId: source.id, sourceName: source.name, destination, attachmentId: place.attachmentId, inside: place.inside,
    }, this.now());
    this.wake();
    return importView(row);
  }

  async list(projectId: string, options: { active?: boolean; limit?: number } = {}, viewer?: string): Promise<ImportView[]> {
    return (await listFileImports(this.deps.store.db, projectId, options)).map((row) => importView(row, viewer));
  }

  async get(projectId: string, id: string, viewer?: string): Promise<{ import: ImportView; errors: ImportError[] } | undefined> {
    const row = await getFileImport(this.deps.store.db, id);
    if (!row || row.projectId !== projectId) return undefined;
    // Named from the folder the import made (where it was started), as they would have landed.
    const top = row.destination.split('/').pop()!;
    const errors = (await failedImportItems(this.deps.store.db, id)).map((error) => ({ ...error, path: join(top, error.path) }));
    return { import: importView(row, viewer), errors };
  }

  /** The import's row, if it is the project's (the gateway decides who may act on it). */
  async row(projectId: string, id: string): Promise<FileImportRow | undefined> {
    const row = await getFileImport(this.deps.store.db, id);
    return row && row.projectId === projectId ? row : undefined;
  }

  /** Stop it: what it wrote stays in Files; a big file it was streaming is given up. */
  async cancel(projectId: string, id: string, viewer?: string): Promise<ImportView | undefined> {
    const row = await this.row(projectId, id);
    if (!row) return undefined;
    const now = this.now();
    if (ACTIVE_IMPORT_STATES.includes(row.state))
      await setFileImportState(this.deps.store.db, id, { state: 'cancelled', reason: null, message: null, finishedAt: now }, now);
    this.active.get(id)?.abort(new Error('cancelled'));
    await this.dropUploads(row);
    await pruneFileImport(this.deps.store.db, id).catch(() => undefined);
    return importView((await getFileImport(this.deps.store.db, id))!, viewer);
  }

  /** A cancelled import's big-file uploads go (their bytes at the next upkeep); one still receiving a part goes when its runner lets go of it. */
  private async dropUploads(row: Pick<FileImportRow, 'id' | 'projectId'>): Promise<void> {
    const principal = this.uploadPrincipal(row.id);
    for (const upload of await listFileUploads(this.deps.store.db, principal, row.projectId).catch(() => []))
      await this.deps.uploads().terminate(upload.id, principal, row.projectId).catch(() => undefined);
  }

  /** Go on now: a paused one looks again at once (room, sign-in); a failed one starts again from what it recorded. */
  async resume(projectId: string, id: string, viewer?: string): Promise<ImportView | undefined> {
    const row = await this.row(projectId, id);
    if (!row) return undefined;
    const now = this.now();
    if (row.state === 'paused' || row.state === 'running' || row.state === 'queued')
      await this.deps.store.db.prepare('UPDATE file_imports SET runAfter = ?, updatedAt = ? WHERE id = ?').run(now, now, id);
    else if (row.state === 'failed')
      await this.deps.store.db.prepare(`UPDATE file_imports SET state = 'queued', reason = NULL, message = NULL, runAfter = ?, updatedAt = ?, finishedAt = NULL,
        unavailableSince = NULL WHERE id = ? AND state = 'failed'`).run(now, now, id);
    this.wake();
    return importView((await getFileImport(this.deps.store.db, id))!, viewer);
  }

  // ── the runner ──

  /** Run imports in this process: `concurrency` at once, each claimed with a lease any server takes over when it lapses. */
  run(): void {
    if (this.running) return;
    this.running = true;
    this.halted = false;
    for (let worker = 0; worker < this.limits.concurrency; worker++) this.loops.push(this.loop());
  }

  /** Stop: the imports running let go of their leases (another server, or this one restarted, takes them up). */
  async stop(): Promise<void> {
    this.running = false;
    for (const controller of this.active.values()) controller.abort(new Error('stopping'));
    this.wake();
    await Promise.allSettled(this.loops);
    this.loops = [];
  }

  /** Stop as a crash would: nothing let go, so the leases lapse before another server takes the imports up (tests). */
  async halt(): Promise<void> {
    this.halted = true;
    await this.stop();
  }
  private halted = false;

  private wake(): void { for (const done of this.waiting) done(); }

  private async loop(): Promise<void> {
    while (this.running) {
      let claimed: FileImportRow | undefined;
      try { claimed = await claimFileImport(this.deps.store.db, this.now(), this.limits.leaseMs, [...this.active.keys()], this.limits.perOrganization); }
      catch (error) { this.log(`claiming failed: ${error instanceof Error ? error.message : String(error)}`); }
      if (claimed && this.running) { await this.runOne(claimed); continue; }
      if (!this.running) return;
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); this.waiting.delete(done); resolve(); };
        const timer = setTimeout(done, this.limits.pollMs);
        this.waiting.add(done);
      });
    }
  }

  /** Run one claimed import until it is done, paused or its lease is lost; then let go of it. */
  async runOne(row: FileImportRow): Promise<void> {
    const token = row.claimToken!;
    const controller = new AbortController();
    this.active.set(row.id, controller);
    const db = this.deps.store.db;
    const renew = setInterval(() => {
      void renewFileImportClaim(db, row.id, token, this.now() + this.limits.leaseMs)
        .then((held) => { if (!held) controller.abort(new Error('lease lost')); }, () => undefined);
    }, Math.max(1_000, Math.floor(this.limits.leaseMs / 3)));
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-import-'));
    try {
      await this.work(row, token, controller.signal, scratch);
    } catch (error) {
      if (controller.signal.aborted) return;
      await this.settleFailure(row, token, error);
    } finally {
      clearInterval(renew);
      this.active.delete(row.id);
      this.turns.delete(row.id);
      fs.rmSync(scratch, { recursive: true, force: true });
      // Cancelled while it streamed a big file: that upload goes now its part is done.
      if (!this.halted && (await getFileImport(db, row.id).catch(() => undefined))?.state === 'cancelled') await this.dropUploads(row);
      if (!this.halted) await releaseFileImportClaim(db, row.id, token).catch(() => undefined);
    }
  }

  private retries = new Map<string, number>();

  private async settleFailure(row: FileImportRow, token: string, error: unknown): Promise<void> {
    const db = this.deps.store.db, now = this.now();
    if (error instanceof Stopped) {
      this.retries.delete(row.id);
      await setFileImportState(db, row.id, { state: 'failed', reason: null, message: `Stopped: ${error.message}`, finishedAt: now }, now, token);
      return;
    }
    if (error instanceof Paused) {
      await setFileImportState(db, row.id, { state: error.reason === 'limited' ? 'running' : 'paused', reason: error.reason, message: error.message,
        runAfter: now + error.retryAfterMs }, now, token);
      return;
    }
    const tries = (this.retries.get(row.id) ?? 0) + 1;
    this.retries.set(row.id, tries);
    const message = error instanceof Error ? error.message : String(error);
    this.log(`${row.id}: ${message}`);
    if (error instanceof Transient) {
      // What passes is never failed at once: paused, saying so, looking again by itself; but not for ever: after a day
      // of it with no step done (an account deleted at Composio answers 5xx for good), failed with the reason.
      const since = (await getFileImport(db, row.id).catch(() => undefined))?.unavailableSince ?? now;
      if (now - since >= this.limits.unavailableMaxMs) {
        this.retries.delete(row.id);
        await setFileImportState(db, row.id, { state: 'failed', reason: null, unavailableSince: null, finishedAt: now,
          message: `Stopped: ${message.slice(0, 300)}, for ${Math.round((now - since) / 3_600_000)} h. Resume to try again.` }, now, token);
        return;
      }
      if (tries >= this.limits.retries) {
        this.retries.delete(row.id);
        await setFileImportState(db, row.id, { state: 'paused', reason: 'unavailable', message: `Paused: ${message.slice(0, 300)}. It goes on by itself.`,
          runAfter: now + this.limits.quotaRecheckMs, unavailableSince: since }, now, token);
        return;
      }
      await setFileImportState(db, row.id, { state: 'running', reason: null, message: null, runAfter: now + Math.min(10 * 60_000, 2_000 * 2 ** tries),
        unavailableSince: since }, now, token);
      return;
    }
    if (tries >= this.limits.retries) {
      this.retries.delete(row.id);
      await setFileImportState(db, row.id, { state: 'failed', reason: null, message: `Stopped: ${message.slice(0, 400)}. Resume to try again.`, finishedAt: now }, now, token);
      return;
    }
    await setFileImportState(db, row.id, { state: 'running', reason: null, message: null, runAfter: now + Math.min(10 * 60_000, 2_000 * 2 ** tries) }, now, token);
  }

  private async work(start: FileImportRow, token: string, signal: AbortSignal, scratch: string): Promise<void> {
    const db = this.deps.store.db;
    let row = start;
    // A paused import first looks whether what paused it is over.
    if (row.state === 'paused' && row.reason === 'quota' && !(await this.deps.hasRoom(row)))
      throw new Paused('quota', NO_ROOM, this.limits.quotaRecheckMs);
    let account: Awaited<ReturnType<ImportAccounts['open']>>;
    try { account = await this.bounded(this.deps.accounts.open(row.organizationId, row.projectId, row.principal, row.connectionId)); }
    catch (error) { throw this.judged(error); }
    await this.recheck(row);
    this.turns.set(row.id, { checked: this.now(), until: this.now() + this.limits.sliceMs, steps: 0 });
    // The account's token is judged again as it is read (every few minutes, and after a 401): one no longer the starter's stops it.
    const provider = this.provider(row, async (fresh) => {
      try { return await this.bounded(account.token(fresh)); } catch (error) { throw this.judged(error); }
    });
    if (row.state !== 'running' || row.reason) {
      await setFileImportState(db, row.id, { state: 'running', reason: null, message: null }, this.now(), token);
      row = (await getFileImport(db, row.id))!;
    }
    try {
      for (;;) {
        if (signal.aborted) return;
        await this.between(row);
        const items = await nextImportItems(db, row.id, this.limits.batchFiles);
        const folder = items.length < this.limits.batchFiles ? await nextImportFolder(db, row.id) : undefined;
        if (folder) { await this.listPage(row, token, provider, folder); this.stepped(row); row = await this.progressed(row, token); continue; }
        if (row.walking) {
          await setFileImportState(db, row.id, { state: 'running', walking: false }, this.now(), token);
          row = { ...row, walking: false };
        }
        if (!items.length) break;
        await this.bringOver(row, provider, items, signal, scratch);
        this.retries.delete(row.id);
        this.stepped(row);
        row = await this.progressed(row, token);
      }
      if (signal.aborted || await importItemsLeft(db, row.id)) return;
      // Judged once more before it is said to be done.
      await this.recheck(row);
      const now = this.now();
      if (await setFileImportState(db, row.id, { state: 'done', reason: null, message: null, finishedAt: now }, now, token))
        await pruneFileImport(db, row.id);
      await this.deps.changed?.(row.projectId).catch(() => undefined);
    } catch (error) {
      if (signal.aborted) return;
      // Its time is up: back in the queue now, behind imports waiting (of other organizations first).
      if (error instanceof Yield) { await setFileImportState(db, row.id, { state: 'running', runAfter: this.now() }, this.now(), token); return; }
      if (error instanceof Stopped || error instanceof Paused || error instanceof Transient) throw error;
      if (error instanceof ProviderAuthError) throw new Paused('reconnect', reconnectMessage(row.provider, row.account), this.limits.reconnectRecheckMs);
      if (error instanceof ProviderLimited)
        throw new Paused('limited', `Waiting: ${PROVIDER_NAMES[row.provider]} is limiting requests.`, Math.max(error.retryAfterMs, 5_000));
      if (noRoom(error)) throw new Paused('quota', NO_ROOM, this.limits.quotaRecheckMs);
      throw error;
    }
  }

  /** A step done: an import that had been unavailable is so no longer (its day starts again next time). */
  private async progressed(row: FileImportRow, token: string): Promise<FileImportRow> {
    if (row.unavailableSince === undefined) return row;
    await setFileImportState(this.deps.store.db, row.id, { state: 'running', unavailableSince: null }, this.now(), token);
    const { unavailableSince: _gone, ...rest } = row;
    return rest;
  }

  /** This run's clock: when it was last judged, when its turn ends, and the steps done in it. */
  private readonly turns = new Map<string, { checked: number; until: number; steps: number }>();
  private stepped(row: FileImportRow): void { const turn = this.turns.get(row.id); if (turn) turn.steps++; }

  /** Between steps (a page, a batch, a big file's part): judged again every `recheckMs`; its turn given up once its slice is spent. */
  private async between(row: FileImportRow): Promise<void> {
    const turn = this.turns.get(row.id);
    if (!turn) return;
    if (this.now() - turn.checked >= this.limits.recheckMs) { await this.recheck(row); turn.checked = this.now(); }
    // A turn does at least one step (a slice shorter than opening the account must not leave it going round doing none).
    if (turn.steps > 0 && this.now() >= turn.until) throw new Yield();
  }

  /** A call to the account that does not answer in `accountMs` is given up (tried again later), never left holding the run. */
  private async bounded<T>(call: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Transient(`The account did not answer in ${this.limits.accountMs / 1000} s`)), this.limits.accountMs);
    });
    try { return await Promise.race([call, late]); } finally { clearTimeout(timer); }
  }

  /** An account refusal as the import takes it: one to sign in again pauses it (it goes on by itself once it works); any other stops it. */
  private judged(error: unknown): unknown {
    if (error instanceof Paused || error instanceof Stopped || error instanceof Transient) return error;
    if (!(error instanceof ImportRefusal)) return new Transient(`The account could not be read: ${error instanceof Error ? error.message : String(error)}`);
    if (error.status === 409) return new Paused('reconnect', `Paused: ${error.message}`, this.limits.reconnectRecheckMs);
    if (error.status >= 500) return new Transient(error.message);
    return new Stopped(error.message);
  }

  /** The starter's right and the destination, judged again: a refusal stops it; an error in judging is tried again later. */
  private async recheck(row: FileImportRow): Promise<void> {
    try { await this.deps.recheck?.(row); }
    catch (error) {
      if (error instanceof ImportRefusal && error.status < 500) throw new Stopped(error.message);
      throw new Transient(`Its access could not be checked: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** One page of a source folder: its files recorded (to bring over), its subfolders (to list), the page reached. */
  private async listPage(row: FileImportRow, token: string, provider: SourceProvider, folder: ImportFolder): Promise<void> {
    const db = this.deps.store.db;
    let page: { entries: SourceEntry[]; next?: string };
    try { page = await provider.list(folder.sourceId, folder.page); }
    catch (error) {
      // A folder gone meanwhile: nothing of it.
      if (error instanceof ProviderNotFound) page = { entries: [] };
      // A subfolder the account may not read (Drive's 403, Dropbox's restricted content): left out, named in the list, and the rest goes on.
      else if (folder.path && unreadable(error)) {
        const at = folder.path.split('/');
        await recordImportPage(db, row.id, token, folder, { items: [{ folder: at.slice(0, -1).join('/'), name: at.at(-1)!, kind: 'folder', sourceId: folder.sourceId,
          revision: '', state: 'failed', error: 'This folder can’t be read with this account.' }], folders: [], emptyFolder: false }, this.now());
        return;
      } else throw error;
    }
    const items: NewImportItem[] = [];
    const folders: Array<{ sourceId: string; path: string }> = [];
    const takenHere = new Set<string>();
    for (const entry of page.entries) {
      const name = safeName(entry.name);
      if (entry.kind === 'folder') {
        // Two folders of one name (Drive allows it) stay apart: "Photos", "Photos (2)".
        let sub = '';
        for (let n = 1; n < 1_000; n++) {
          const candidate = join(folder.path, candidateName(name, n, true));
          if (!takenHere.has(candidate) && !(await importFolderTaken(db, row.id, candidate))) { sub = candidate; break; }
        }
        if (!sub) continue;
        takenHere.add(sub);
        folders.push({ sourceId: entry.id, path: sub });
        continue;
      }
      items.push({ folder: folder.path, name, kind: 'file', sourceId: entry.id, revision: entry.revision,
        ...(entry.size !== undefined ? { size: entry.size } : {}), ...(entry.modified !== undefined ? { mtime: entry.modified } : {}),
        ...(entry.export ? { export: entry.export } : {}), ...(entry.unimportable ? { state: 'failed' as const, error: entry.unimportable } : {}) });
    }
    await recordImportPage(db, row.id, token, folder, { items, folders, ...(page.next ? { next: page.next } : {}), emptyFolder: !page.next }, this.now());
  }

  /** Where each item goes, unless it is there already (`skip`), chosen against what the folder holds now. */
  private async plan(row: FileImportRow, items: FileImportItem[]): Promise<{ write: FileImportItem[]; skip: FileImportItem[]; fail: Array<{ item: FileImportItem; error: string }>; done: Array<{ item: FileImportItem; contentId: string }> }> {
    const db = this.deps.store.db;
    const listings = new Map<string, Promise<Map<string, { kind: 'file' | 'directory' | 'other'; contentId?: string }>>>();
    const listing = (folder: string) => {
      let known = listings.get(folder);
      if (!known) listings.set(folder, known = this.deps.entries(row.projectId, join(row.destination, folder)).catch(() => new Map()));
      return known;
    };
    const out = { write: [] as FileImportItem[], skip: [] as FileImportItem[], fail: [] as Array<{ item: FileImportItem; error: string }>,
      done: [] as Array<{ item: FileImportItem; contentId: string }> };
    const plans: Array<{ seq: number; target: string; prior: string }> = [];
    const chosen = new Set<string>();
    for (const item of items) {
      const entries = await listing(item.kind === 'folder' ? item.folder.split('/').slice(0, -1).join('/') : item.folder);
      if (item.state === 'planned' && item.target !== undefined) {
        // Resumed: what was there when it was planned is still there, or the write landed (then done, as it is now).
        const name = item.target.split('/').pop()!;
        const now = entries.get(name);
        if (item.kind === 'folder') { if (now?.kind === 'directory') out.done.push({ item, contentId: '' }); else out.write.push(item); continue; }
        if ((now?.contentId ?? '') !== (item.prior ?? '') && now?.kind === 'file' && now.contentId) { out.done.push({ item, contentId: now.contentId }); continue; }
        out.write.push(now?.kind === 'file' || !item.prior ? item : { ...item, prior: '' });
        continue;
      }
      if (item.kind === 'folder') {
        const name = item.folder.split('/').pop()!;
        const existing = entries.get(name);
        if (existing?.kind === 'directory') { out.skip.push(item); continue; }
        const target = join(row.inside, item.folder);
        if (existing) { out.fail.push({ item, error: `A file named ${name} is there already.` }); continue; }
        plans.push({ seq: item.seq, target, prior: '' });
        out.write.push({ ...item, target, prior: '' });
        continue;
      }
      let decided = false;
      for (let n = 1; n <= 50 && !decided; n++) {
        const name = candidateName(item.name, n);
        const rel = join(item.folder, name);
        const target = join(row.inside, rel);
        if (chosen.has(target) || await importTargetTaken(db, row.id, target, item.seq) || await importFolderTaken(db, row.id, rel)) continue;
        const existing = entries.get(name);
        if (!existing) {
          plans.push({ seq: item.seq, target, prior: '' }); chosen.add(target);
          out.write.push({ ...item, target, prior: '' }); decided = true; break;
        }
        if (existing.kind !== 'file' || !existing.contentId) continue;
        // Put there by an import of this very file, untouched since: there already (same revision), or replaced by its newer one.
        const seen = await seenImport(db, row.attachmentId, target);
        if (!seen || seen.provider !== row.provider || seen.sourceId !== item.sourceId || seen.contentId !== existing.contentId) continue;
        chosen.add(target);
        if (seen.revision === item.revision) { out.skip.push({ ...item, target }); decided = true; break; }
        plans.push({ seq: item.seq, target, prior: existing.contentId });
        out.write.push({ ...item, target, prior: existing.contentId }); decided = true;
      }
      if (!decided) out.fail.push({ item, error: 'Too many files of this name there already.' });
    }
    await planImportItems(db, row.id, plans);
    return out;
  }

  /** A batch of items: planned, fetched, written; each settled. */
  private async bringOver(row: FileImportRow, provider: SourceProvider, items: FileImportItem[], signal: AbortSignal, scratch: string): Promise<void> {
    const db = this.deps.store.db;
    const { write, skip, fail, done } = await this.plan(row, items);
    await settleImportItems(db, row, [
      ...skip.map((item) => ({ item, state: 'skipped' as const })),
      ...fail.map(({ item, error }) => ({ item, state: 'failed' as const, error })),
      ...done.map(({ item, contentId }) => ({ item, state: 'done' as const, contentId })),
    ], this.now());
    // Small files (and exports) a batch at a time; big ones each streamed on their own.
    const small: FileImportItem[] = [], big: FileImportItem[] = [];
    for (const item of write) (item.kind === 'file' && !item.export && (item.size ?? 0) > this.limits.small ? big : small).push(item);
    let batch: FileImportItem[] = [], bytes = 0;
    // An export's size is known only once fetched: counted as a small file's most.
    const weight = (item: FileImportItem) => item.kind === 'folder' ? 0 : item.size ?? this.limits.small;
    for (const item of small) {
      if (batch.length >= this.limits.batchFiles || (batch.length && bytes + weight(item) > this.limits.batchBytes)) {
        await this.writeSmall(row, provider, batch, signal, scratch); batch = []; bytes = 0;
      }
      batch.push(item); bytes += weight(item);
    }
    if (batch.length) await this.writeSmall(row, provider, batch, signal, scratch);
    for (const item of big) { if (signal.aborted) return; await this.writeBig(row, provider, item, signal); }
  }

  /** Fetch each to a scratch file (a few at once), then write them as one version; a batch refused is written one by one so one file never stops the rest. */
  private async writeSmall(row: FileImportRow, provider: SourceProvider, items: FileImportItem[], signal: AbortSignal, scratch: string): Promise<void> {
    const db = this.deps.store.db;
    const fetched: Array<{ item: FileImportItem; file?: string }> = [];
    const failed: Array<{ item: FileImportItem; error: string }> = [];
    let next = 0;
    // One download failing for good stops the others at once (the batch is tried again from what was recorded).
    const batch = new AbortController();
    const stop = () => batch.abort(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    const worker = async () => {
      while (next < items.length && !batch.signal.aborted) {
        const item = items[next++]!;
        if (item.kind === 'folder') { fetched.push({ item }); continue; }
        const file = path.join(scratch, `${item.seq}`);
        // Never more than it said it holds (an export: the ceiling), so a file growing meanwhile can't fill the disk.
        const most = item.size ?? this.limits.exportMax;
        try {
          const { body } = await provider.download(sourceOf(item), { signal: batch.signal });
          const out = fs.createWriteStream(file);
          let got = 0;
          try {
            for await (const chunk of body) {
              got += chunk.byteLength;
              if (got > most) throw new Changed(item.size === undefined ? `Bigger than ${Math.round(most / 1024 ** 2)} MiB as a file.` : CHANGED);
              if (!out.write(chunk)) await new Promise<void>((resolve) => out.once('drain', () => resolve()));
            }
          } finally { await new Promise<void>((resolve, reject) => out.end((error?: Error | null) => (error ? reject(error) : resolve()))); }
          if (batch.signal.aborted) return;
          if (item.size !== undefined && got !== item.size) throw new Changed(CHANGED);
          fetched.push({ item, file });
        } catch (error) {
          fs.rmSync(file, { force: true });
          if (signal.aborted) return;
          if (error instanceof Changed) { failed.push({ item, error: error.message }); continue; }
          if (batch.signal.aborted) return;
          if (error instanceof ProviderNotFound) { failed.push({ item, error: 'Not there any more (moved or deleted meanwhile).' }); continue; }
          if (error instanceof ProviderError && !(error instanceof ProviderAuthError) && !(error instanceof ProviderLimited) && error.status < 500) {
            failed.push({ item, error: error.message }); continue;
          }
          batch.abort(error);
          throw error;
        }
      }
    };
    try { await Promise.all(Array.from({ length: Math.min(this.limits.parallel, items.length) }, worker)); }
    catch (error) { for (const { file } of fetched) if (file) fs.rmSync(file, { force: true }); throw error; }
    finally { signal.removeEventListener('abort', stop); }
    if (signal.aborted) return;
    await settleImportItems(db, row, failed.map(({ item, error }) => ({ item, state: 'failed' as const, error })), this.now());
    // Folders first: a file's own folder is made on its way anyway.
    fetched.sort((a, b) => a.item.seq - b.item.seq);
    const edit = ({ item, file }: { item: FileImportItem; file?: string }): FileEdit => item.kind === 'folder' || !file
      ? { op: 'mkdir', path: item.target! }
      : { op: 'write', path: item.target!, source: () => fs.createReadStream(file), expect: item.prior || null, ...(item.mtime !== undefined ? { mtime: item.mtime } : {}) };
    const settle = async (written: typeof fetched, changes: Array<{ path: string; contentId?: string }>) => {
      const content = new Map(changes.map((change) => [change.path, change.contentId]));
      await settleImportItems(db, row, written.map(({ item }) => ({ item, state: 'done' as const, contentId: content.get(item.target!) ?? '' })), this.now());
      await this.deps.changed?.(row.projectId).catch(() => undefined);
    };
    if (!fetched.length) return;
    try {
      const { changes } = await this.deps.write(row, fetched.map(edit));
      await settle(fetched, changes);
    } catch (error) {
      if (!(error instanceof EditRefused)) throw this.storageError(error);
      for (const one of fetched) {
        try { const { changes } = await this.deps.write(row, [edit(one)]); await settle([one], changes); }
        catch (single) {
          if (!(single instanceof EditRefused)) throw this.storageError(single);
          await settleImportItems(db, row, [{ item: one.item, state: 'failed', error: single.message }], this.now());
        }
      }
    } finally { for (const { file } of fetched) if (file) fs.rmSync(file, { force: true }); }
  }

  private storageError(error: unknown): unknown {
    if (error instanceof RepositoryLocked) return new Paused('limited', 'Waiting: the data is being cleaned up.', 60_000);
    if (error instanceof RepositoryLockLost || error instanceof RepositoryWriteStalled) return new Error('the storage stopped answering');
    // The escape hatch (KARMAX_RESTIC_NATIVE=0): an import writes only natively, so it waits, and goes on by itself once it is unset.
    const native = error instanceof UploadError ? error.cause : error;
    if (native instanceof NativeWriteUnavailable && native.why === 'off')
      return new Paused('unavailable', 'Waiting: imports are off on this server for now; it goes on by itself.', this.limits.offRecheckMs);
    return error;
  }

  private uploadPrincipal(importId: string): string { return `import:${importId}`; }

  /** A big file streamed into a resumable upload, a Range request per part, from what the upload has; then written as one change. */
  private async writeBig(row: FileImportRow, provider: SourceProvider, item: FileImportItem, signal: AbortSignal): Promise<void> {
    const db = this.deps.store.db;
    const uploads = this.deps.uploads();
    const principal = this.uploadPrincipal(row.id);
    const size = item.size!;
    let upload = item.uploadId ? await uploads.get(item.uploadId, principal, row.projectId) : undefined;
    if (!upload) {
      try {
        upload = await uploads.create({ organizationId: row.organizationId, projectId: row.projectId, principal, attachmentId: row.attachmentId,
          madeAttachment: false, path: join(row.destination, item.folder, item.target!.split('/').pop()!), view: { kind: 'default' }, size,
          metadata: { import: row.id, source: item.sourceId } });
      } catch (error) { throw this.storageError(error); }
      await setImportItemUpload(db, row.id, item.seq, upload.id);
    }
    let stalls = 0;
    while (upload.received < size) {
      if (signal.aborted) return;
      // Between parts too: a file of many gigabytes is judged again as it streams, and gives up its turn (resumed from its offset).
      await this.between(row);
      const offset = upload.received;
      const length = Math.min(this.limits.part, size - offset);
      let body: AsyncIterable<Uint8Array>;
      try { ({ body } = await provider.download(sourceOf(item), { offset, length, signal })); }
      catch (error) {
        const gone = error instanceof ProviderNotFound;
        // Its revision gone, or a range past its end (it shrank, or another revision is there now): this file alone is left out.
        if (gone || (error instanceof ProviderError && (error.status === 416 || error.status === 409 || error.status === 412))) {
          await uploads.terminate(upload.id, principal, row.projectId).catch(() => undefined);
          await settleImportItems(db, row, [{ item, state: 'failed', error: gone ? 'Not there any more (moved or deleted meanwhile).' : CHANGED }], this.now());
          return;
        }
        throw error;
      }
      try { upload = await uploads.receive(upload.id, principal, row.projectId, offset, body, length); }
      catch (error) {
        if (error instanceof UploadError && error.status === 413) {
          // It grew while being imported: the next run imports it anew.
          await uploads.terminate(upload.id, principal, row.projectId).catch(() => undefined);
          await settleImportItems(db, row, [{ item, state: 'failed', error: 'It changed while being imported: import it again.' }], this.now());
          return;
        }
        if (error instanceof UploadError && (error.status === 404 || error.status === 410)) {
          await setImportItemUpload(db, row.id, item.seq, null);
          throw new Error('its upload expired');
        }
        throw this.storageError(error);
      }
      if (signal.aborted) return;
      if (upload.received === offset) { if (++stalls >= 3) throw new ProviderError(`${PROVIDER_NAMES[row.provider]} stopped sending this file.`, 502); }
      else { stalls = 0; this.stepped(row); }
    }
    let done: Awaited<ReturnType<ResumableUploads['complete']>>;
    try { done = await uploads.complete(upload.id, principal, row.projectId); }
    catch (error) { throw this.storageError(error); }
    try {
      const { changes } = await this.deps.write(row, [{ op: 'write', path: item.target!, stored: { content: done.content, size: done.upload.size },
        expect: item.prior || null, ...(item.mtime !== undefined ? { mtime: item.mtime } : {}) }]);
      await this.deps.usedUpload(done.upload).catch(() => undefined);
      await settleImportItems(db, row, [{ item, state: 'done', contentId: changes.find((change) => change.path === item.target)?.contentId ?? '' }], this.now());
      await this.deps.changed?.(row.projectId).catch(() => undefined);
    } catch (error) {
      if (!(error instanceof EditRefused)) throw this.storageError(error);
      await uploads.terminate(upload.id, principal, row.projectId).catch(() => undefined);
      await settleImportItems(db, row, [{ item, state: 'failed', error: error.message }], this.now());
    }
  }
}
