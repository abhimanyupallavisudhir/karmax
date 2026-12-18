import crypto from 'node:crypto';
import type { Store } from '../store/db.js';
import {
  claimFileUpload, countOpenFileUploads, fileUploadContent, fileUploadPartTrees, getFileUpload, insertFileUpload, listFileUploads, outstandingUploadBytes,
  linkPrincipal, recordFileUploadPart, releaseFileUploadClaim, renewFileUploadClaim, type FileUploadRow,
} from '../store/file-uploads.js';
import { RepositoryLocked, RepositoryLockLost, RepositoryQuotaExceeded, RepositoryWriteStalled, nativeReads, stallMs } from './restic-native/index.js';
import { NativeWriteUnavailable } from './native-write.js';

/**
 * Resumable uploads into project data (wiki features/project-files §
 * Resumable uploads; planned/files-drive B1b), the protocol tus 1.0 speaks
 * (core, creation, termination, expiration): create an upload (its size and
 * where it goes), send parts at the offset the server has, ask that offset
 * (HEAD), give it up (DELETE). A complete upload is then written by one batch
 * of Files changes, as a one-request upload is.
 *
 * Each part is cut by restic's chunker as it arrives and its blobs stored in
 * the data's own repository (ResticResources.storeUploadPart): nothing is
 * staged whole on the host, and the bytes are stored once, where they stay.
 * The database keeps which blobs each part cut and the one blob of bytes
 * after the last cut, so a part may stop anywhere (a dropped connection, a
 * restart) and the next resumes exactly where restic's chunker would be.
 *
 * Each part ends with an anchor: a snapshot naming every blob stored so far,
 * so a prune that runs between parts keeps them (no version names them yet);
 * the anchor it replaces goes at upkeep's next forget. One given up (DELETE)
 * or left UPLOAD_TTL_MS without a part is removed, its anchor forgotten and
 * its bytes reclaimed by the next prune (ProjectResourceService.discardUpload).
 */

/** An upload with no part for this long is given up. */
export const UPLOAD_TTL_MS = 24 * 3_600_000;
/** A part being received holds its upload this long, renewed while bytes come. */
const LEASE_MS = 60_000;
const RENEW_MS = 20_000;

/** One person's open uploads, at most (tests change it). Bytes are bounded by the organization's quota instead. */
export const RESUMABLE_LIMITS = { open: 1_000 };

/** A refusal, as an HTTP status, and the offset the server has when that is the point. */
export class UploadError extends Error {
  constructor(message: string, readonly status: number, readonly offset?: number) { super(message); this.name = 'UploadError'; }
}

/** The bytes of a part, cut by restic's chunker into blobs of the data's repository. */
export interface UploadStorage {
  /** Where an upload into this data stores its parts (its repository) and whose quota counts them. */
  uploadPlace(attachmentId: string): Promise<{ repository: string; storageLocationId?: string }>;
  storeUploadPart(attachmentId: string, upload: { id: string; tail?: string; parts: string[] }, source: AsyncIterable<Uint8Array>,
    final: (size: number) => boolean): Promise<{ content: string[]; size: number; tail?: string; tailSize: number; tree?: string; anchor: string }>;
  /** Anchors no longer needed, for upkeep to forget. */
  discardAnchors(repository: string, anchors: string[]): Promise<void>;
  /** Remove an upload and reclaim what it stored (false: a part is being received). */
  discardUpload(upload: FileUploadRow): Promise<boolean>;
}

export interface UploadRequest {
  organizationId: string;
  projectId: string;
  principal: string;
  attachmentId: string;
  /** This upload made its data (a large file kept as data in a repository's folder). */
  madeAttachment: boolean;
  path: string;
  view: unknown;
  size: number;
  metadata: Record<string, string>;
}

/** What a caller sees of one upload. */
export interface UploadView { upload: string; path: string; size: number; offset: number; expiresAt: number; view: unknown; metadata: Record<string, string> }

export function uploadView(upload: FileUploadRow): UploadView {
  let view: unknown = { kind: 'default' };
  try { view = JSON.parse(upload.view); } catch { /* the default */ }
  return { upload: upload.id, path: upload.path, size: upload.size, offset: upload.received, expiresAt: upload.expiresAt, view, metadata: upload.metadata };
}

const NO_ROOM = 'Not enough storage: the organization’s storage quota is used up.';

export class ResumableUploads {
  constructor(private readonly deps: { store: Store; storage: UploadStorage; now?: () => number }) {}

  private now(): number { return (this.deps.now ?? Date.now)(); }

  /** A new upload: within the person's open uploads, and its declared size
   * within the organization's quota beside what members' open uploads still
   * have to send (decided on exact totals: a stale one never refuses). A
   * guest's (an upload link's) is checked the same way, but once made speaks
   * for nothing: its bytes count as they arrive (`receive`), so declaring the
   * quota and sending nothing holds no member back. */
  async create(request: UploadRequest): Promise<FileUploadRow> {
    const { store } = this.deps;
    const now = this.now();
    if (!Number.isSafeInteger(request.size) || request.size < 0) throw new UploadError('Upload-Length must be a whole number of bytes.', 400);
    if (await countOpenFileUploads(store.db, request.principal, now) >= RESUMABLE_LIMITS.open)
      throw new UploadError(`You have ${RESUMABLE_LIMITS.open.toLocaleString('en-US')} uploads open: finish or cancel some first.`, 429);
    const place = await this.deps.storage.uploadPlace(request.attachmentId);
    if (place.storageLocationId) {
      const needed = request.size + await outstandingUploadBytes(store.db, request.organizationId, now);
      const usage = await store.storageLocationUsageForQuota(place.storageLocationId,
        (usage) => usage.quotaBytes != null && usage.retainedBytes + needed > usage.quotaBytes);
      if (usage.quotaBytes != null && usage.retainedBytes + needed > usage.quotaBytes) throw new UploadError(NO_ROOM, 507);
    }
    const id = crypto.randomBytes(18).toString('base64url');
    await insertFileUpload(store.db, { id, organizationId: request.organizationId, projectId: request.projectId, principal: request.principal,
      attachmentId: request.attachmentId, repository: place.repository, path: request.path, view: JSON.stringify(request.view ?? { kind: 'default' }),
      metadata: request.metadata, size: request.size, madeAttachment: request.madeAttachment, createdAt: now, updatedAt: now, expiresAt: now + UPLOAD_TTL_MS });
    return (await getFileUpload(store.db, id))!;
  }

  /** One of the person's uploads in a project, if it is still open. */
  async get(id: string, principal: string, projectId: string): Promise<FileUploadRow | undefined> {
    const upload = await getFileUpload(this.deps.store.db, id);
    return upload && upload.principal === principal && upload.projectId === projectId && upload.expiresAt > this.now() ? upload : undefined;
  }

  async list(principal: string, projectId: string): Promise<UploadView[]> {
    const now = this.now();
    return (await listFileUploads(this.deps.store.db, principal, projectId)).filter((upload) => upload.expiresAt > now).map(uploadView);
  }

  /**
   * Receive the part starting at `offset` (the offset the server has: 409
   * otherwise; 423 while another part is being received). Bytes past the
   * declared size are refused (413, nothing kept). A body that stops early (a
   * dropped connection) keeps what arrived. Returns the new offset.
   */
  async receive(id: string, principal: string, projectId: string, offset: number, body: AsyncIterable<Uint8Array>, length?: number)
    : Promise<FileUploadRow> {
    const { store, storage } = this.deps;
    const now = this.now();
    const by = crypto.randomBytes(9).toString('base64url');
    const owned = await getFileUpload(store.db, id);
    if (!owned || owned.principal !== principal || owned.projectId !== projectId) throw new UploadError('No such upload.', 404);
    // The escape hatch (KARMAX_RESTIC_NATIVE=0) set since it began: a part is stored natively only, so it waits, its body unread.
    if (!nativeReads()) throw new UploadError(RESUMABLE_OFF, 503, owned.received);
    const claim = await claimFileUpload(store.db, id, principal, offset, by, now + LEASE_MS, now, now + UPLOAD_TTL_MS);
    if (!claim.ok) {
      if (claim.why === 'missing') throw new UploadError('No such upload.', 404);
      if (claim.why === 'expired') throw new UploadError('This upload expired: upload the file again.', 410);
      if (claim.why === 'busy') throw new UploadError('A part of this upload is still arriving: ask its offset again shortly.', 423);
      const at = (claim as { offset: number }).offset;
      throw new UploadError(`This upload has ${at} bytes: send the part that starts there.`, 409, at);
    }
    const upload = claim.upload;
    const remaining = upload.size - upload.received;
    const release = () => releaseFileUploadClaim(store.db, id, by).catch(() => undefined);
    if (length !== undefined && length > remaining) { await release(); throw new UploadError(`This upload has ${remaining} bytes left to send.`, 413, upload.received); }
    // A guest's part: only into room that members' open uploads have not spoken for, nor other guests' parts arriving now.
    const incoming = Math.min(length ?? remaining, remaining);
    if (linkPrincipal(principal) && incoming > 0) {
      try { await this.guestRoom(upload, incoming, now); }
      catch (error) { await release(); throw error; }
    }
    // The first bytes first: a part with none changes nothing (and stores nothing).
    const iterator = bounded(body, remaining)[Symbol.asyncIterator]();
    let first: IteratorResult<Uint8Array>;
    try { first = await iterator.next(); }
    catch (error) { await release(); throw error; }
    if (first.done) { await release(); return { ...upload, busyBy: undefined, busyUntil: undefined }; }
    const source = (async function* () { yield first.value; for (let next = await iterator.next(); !next.done; next = await iterator.next()) yield next.value; })();
    let renewing = Promise.resolve();
    const renew = setInterval(() => { renewing = renewing.then(() => renewFileUploadClaim(store.db, id, by, this.now() + LEASE_MS)).then(() => undefined, () => undefined); }, RENEW_MS);
    try {
      const part = await storage.storeUploadPart(upload.attachmentId,
        { id, ...(upload.tailBlob ? { tail: upload.tailBlob } : {}), parts: await fileUploadPartTrees(store.db, id) },
        source, (size) => upload.cut + size === upload.size);
      const received = upload.cut + part.size;
      const at = this.now();
      clearInterval(renew);
      await renewing;
      const recorded = await recordFileUploadPart(store.db, { id, by, received, cut: received - part.tailSize, ...(part.tail ? { tailBlob: part.tail } : {}),
        content: part.content, ...(part.tree ? { tree: part.tree } : {}), anchor: part.anchor, now: at, expiresAt: at + UPLOAD_TTL_MS });
      // The anchor this one replaces (or this one, when nothing was recorded) is upkeep's to forget.
      const stale = recorded ? recorded.replaced : part.anchor;
      if (stale) await storage.discardAnchors(upload.repository, [stale]).catch(() => undefined);
      if (!recorded) throw new UploadError('This upload was cancelled meanwhile.', 404);
      return (await getFileUpload(store.db, id))!;
    } catch (error) {
      await release();
      if (error instanceof Overflow) throw new UploadError(`This upload has ${remaining} bytes left to send.`, 413, upload.received);
      if (error instanceof RepositoryQuotaExceeded) throw new UploadError(NO_ROOM, 507, upload.received);
      if (error instanceof RepositoryLocked) throw new UploadError('The data is busy (being cleaned up): try again in a few minutes.', 423, upload.received);
      if (error instanceof RepositoryLockLost || error instanceof RepositoryWriteStalled)
        throw new UploadError('The storage stopped answering: send this part again.', 503, upload.received);
      // The escape hatch (KARMAX_RESTIC_NATIVE=0) was set after it began: its parts wait until it is unset.
      if (error instanceof NativeWriteUnavailable) throw Object.assign(new UploadError(RESUMABLE_OFF, 503, upload.received), { cause: error });
      throw error;
    } finally { clearInterval(renew); }
  }

  /** Room for `incoming` more bytes of a guest's upload beside members' open uploads and other guests' parts arriving now
   * (their declared rest: a guest's part never runs into room a member's upload holds); else 507. */
  private async guestRoom(upload: FileUploadRow, incoming: number, now: number): Promise<void> {
    const place = await this.deps.storage.uploadPlace(upload.attachmentId);
    if (!place.storageLocationId) return;
    const spoken = await outstandingUploadBytes(this.deps.store.db, upload.organizationId, now, { except: upload.id });
    const over = (usage: { retainedBytes: number; quotaBytes?: number | null }) => usage.quotaBytes != null && usage.retainedBytes + spoken + incoming > usage.quotaBytes;
    if (over(await this.deps.store.storageLocationUsageForQuota(place.storageLocationId, over))) throw new UploadError(NO_ROOM, 507, upload.received);
  }

  /** Give an upload up: it and what it stored go (the next prune reclaims the bytes). */
  async terminate(id: string, principal: string, projectId: string): Promise<boolean> {
    const upload = await getFileUpload(this.deps.store.db, id);
    if (!upload || upload.principal !== principal || upload.projectId !== projectId) return false;
    if (!(await this.deps.storage.discardUpload(upload))) throw new UploadError('A part of this upload is still arriving: try again shortly.', 423);
    return true;
  }

  /**
   * Run `work` on a complete upload while holding its lease, so no part,
   * cancel or other completion runs meanwhile (an upload-only link saves it
   * this way: two last PATCHes at once save one file). 404 when it isn't
   * `principal`'s in the project, 409 while bytes are missing, 423 while
   * another holds it.
   */
  async whileHeld<T>(id: string, principal: string, projectId: string, work: (upload: FileUploadRow) => Promise<T>): Promise<T> {
    const { store } = this.deps;
    const upload = await this.get(id, principal, projectId);
    if (!upload) throw new UploadError('No such upload.', 404);
    const by = crypto.randomBytes(9).toString('base64url');
    const now = this.now();
    const claim = await claimFileUpload(store.db, id, principal, upload.size, by, now + LEASE_MS, now, now + UPLOAD_TTL_MS);
    if (!claim.ok) {
      if (claim.why === 'busy') throw new UploadError('This upload is being saved: ask its offset again shortly.', 423);
      if (claim.why === 'offset') throw new UploadError(`This upload has ${claim.offset} bytes: send the part that starts there.`, 409, claim.offset);
      throw new UploadError('No such upload.', 404);
    }
    let renewing = Promise.resolve();
    const renew = setInterval(() => { renewing = renewing.then(() => renewFileUploadClaim(store.db, id, by, this.now() + LEASE_MS)).then(() => undefined, () => undefined); }, RENEW_MS);
    try { return await work(claim.upload); }
    finally {
      clearInterval(renew);
      await renewing;
      await releaseFileUploadClaim(store.db, id, by).catch(() => undefined);
    }
  }

  /** A complete upload's blobs, for the change that writes it; refused when
   * bytes are missing, or when the organization is over its quota now. */
  async complete(id: string, principal: string, projectId: string): Promise<{ upload: FileUploadRow; content: string[] }> {
    const upload = await this.get(id, principal, projectId);
    if (!upload) throw new UploadError('That upload is gone: upload the file again.', 400);
    if (upload.received < upload.size)
      throw new UploadError(`That upload has ${upload.received.toLocaleString('en-US')} of ${upload.size.toLocaleString('en-US')} bytes: send the rest first.`, 409);
    const place = await this.deps.storage.uploadPlace(upload.attachmentId);
    if (place.storageLocationId) {
      // Its bytes are stored already (and counted): over the quota now, it waits for room.
      const usage = await this.deps.store.storageLocationUsageForQuota(place.storageLocationId,
        (usage) => usage.quotaBytes != null && usage.retainedBytes > usage.quotaBytes);
      if (usage.quotaBytes != null && usage.retainedBytes > usage.quotaBytes) throw new UploadError(NO_ROOM, 507);
    }
    return { upload, content: await fileUploadContent(this.deps.store.db, id) };
  }
}

class Overflow extends Error {}

/** A part refused while native writes are off (`KARMAX_RESTIC_NATIVE=0`): a resumable upload's parts are stored natively only. */
export const RESUMABLE_OFF = 'Resumable uploads are off on this server for now: upload the file in one request, or send this part later.';

/** `body` up to `limit` bytes; more is an Overflow. It stops early, without
 * an error, when the body fails (a dropped connection), or sends nothing for
 * half the writer's stall time (a client that stalled: it is let go, its
 * connection closed): what came is kept, and the client resumes from it. */
async function* bounded(body: AsyncIterable<Uint8Array>, limit: number): AsyncGenerator<Uint8Array> {
  let total = 0;
  const iterator = body[Symbol.asyncIterator]();
  for (;;) {
    let next: IteratorResult<Uint8Array>;
    let timer: NodeJS.Timeout | undefined;
    const idle = new Promise<'idle'>((resolve) => { timer = setTimeout(() => resolve('idle'), stallMs() / 2); });
    try {
      const first = await Promise.race([iterator.next(), idle]);
      if (first === 'idle') { (body as { destroy?: () => void }).destroy?.(); return; }
      next = first;
    } catch { return; } finally { clearTimeout(timer); }
    if (next.done) return;
    total += next.value.length;
    if (total > limit) throw new Overflow();
    yield next.value;
  }
}
