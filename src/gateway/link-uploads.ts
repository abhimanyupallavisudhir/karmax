import crypto from 'node:crypto';
import type http from 'node:http';
import type { Store } from '../store/db.js';
import { LINK_PRINCIPAL_PREFIX, type FileUploadRow } from '../store/file-uploads.js';
import {
  getLinkUpload, insertLinkUpload, linkUploadsFreeAt, linkUploadUsage, recordLinkUploadSaved, setLinkUploadSaving, setLinkUploadSize, type LinkUploadKey,
} from '../store/link-uploads.js';
import { contentIdentity } from '../world/restic-native/identity.js';
import { FileConflictError, StorageQuotaError } from '../world/project-file-changes.js';
import { UploadError, type ResumableUploads } from '../world/resumable-uploads.js';
import { clientAddress } from './client-address.js';
import { publicFileLink, type FileLink } from './file-sharing.js';
import type { ShareCreators } from '../platform/file-share-creators.js';
import { TUS_OPTIONS, UPLOAD_STALL_MS, parseUploadMetadata, tusAnswer, uploadLength } from './tus.js';

export { LINK_UPLOAD_RESERVE_MS } from '../store/link-uploads.js';

/**
 * Upload-only links' drop box (wiki features/project-files § Sharing;
 * planned/files-drive C3b): files of any size, in resumable parts (tus 1.0, as
 * signed-in uploads into data: src/world/resumable-uploads.ts) or in one
 * request, with **the link as the only authority**:
 *
 * - Every request asks for the link anew (`publicFileLink`): unknown, expired,
 *   revoked, sharing turned off or the project gone all answer the same 404.
 * - An upload is the link's (`principal` = the link's actor, `link:<hash>`):
 *   another link, a session or a made-up id reach nothing. Its id is 18 random
 *   bytes and never listed; nothing is read back.
 * - A file goes only into the link's folder, by its name's last part, under a
 *   name nobody has there ("name (1)"…): never replacing anything.
 * - Saved by the part that completes it, under the upload's lease, and the name
 *   it got recorded (`file_link_uploads.savedAs`), so an answer lost on the way
 *   is answered again, not saved twice. The guest is told only that it was
 *   received (`Upload-Received: 1`; one request: `{received, size}`), never
 *   that name: "a (1).txt" would say a.txt is there. Members see it in the
 *   file activity log, as the link's.
 * - Rate-limited per link and per address (`LINK_UPLOAD_LIMITS`): each file is
 *   let in while both are under their files and bytes for the window, so one
 *   file of any size can go, and after it the link waits. The bytes are what
 *   arrived: an upload holds what it declared only while it goes on
 *   (LINK_UPLOAD_RESERVE_MS), so declaring a huge file and leaving it, or
 *   giving it up, never holds the link.
 * - The organization's quota: a guest's declared size holds nothing members
 *   could use (src/store/file-uploads.ts `outstandingUploadBytes`); its bytes
 *   count as they arrive, and a part goes only into room members' open uploads
 *   have not spoken for (ResumableUploads.receive). Nothing a guest declares or
 *   leaves unfinished makes a member's write fail.
 */

/** A window's files and bytes, per link and per address (IPv6: its /64). Tests change them. */
export const LINK_UPLOAD_LIMITS = {
  link: { files: 10_000, bytes: 100 * 1024 ** 3, windowMs: 24 * 3_600_000 },
  client: { files: 1_000, bytes: 25 * 1024 ** 3, windowMs: 3_600_000 },
};

export const LINK_GONE = 'This link expired or was revoked, or sharing was turned off.';
const NO_ROOM = 'Not enough storage: the organization’s storage quota is used up.';
const NO_UPLOAD = 'No such upload.';

/** Who did it, as the activity and audit logs name a link (never its secret). */
export function linkActor(link: FileLink): string {
  return `${LINK_PRINCIPAL_PREFIX}${crypto.createHash('sha256').update(link.id).digest('hex').slice(0, 16)}`;
}

/** A dropped file's name: its last part, without control characters; nothing for `.`/`..`/empty. */
export function dropName(raw: string): string | undefined {
  const last = raw.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const clean = last.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200);
  return clean && clean !== '.' && clean !== '..' ? clean : undefined;
}

/** `name`, or "name (1).ext", "name (2).ext"… the first not in `taken`. */
export function numberedName(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf('.');
  const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let n = 1; ; n++) { const candidate = `${stem} (${n})${extension}`; if (!taken.has(candidate)) return candidate; }
}

/** What a file dropped through a link is written from: bytes staged on this host, or a complete upload's blobs. */
export type DropSource = { file: string; size: number } | { stored: { attachmentId: string; content: string[]; size: number } };

export interface LinkUploadDeps {
  store: Store;
  /** Judges each request by the link's creator now: an Upload-only link writes with their authority (CEO's re-review of #1368, item 1). Absent: not judged (bare fixtures). */
  creators?: ShareCreators;
  uploads: () => ResumableUploads;
  /** The data a file named `path` (in Files) goes into; throws when it can't (not data any more, resumable uploads off: 501). */
  target(link: FileLink, path: string): Promise<{ attachmentId: string }>;
  /** Names in the link's folder now (undefined: the folder is gone). */
  names(link: FileLink): Promise<ReadonlySet<string> | undefined>;
  /** Write one new file (FileConflictError when the name is taken meanwhile). */
  write(link: FileLink, path: string, source: DropSource, actor: string): Promise<void>;
  /** The content identity of the file at `path` now, if any. */
  identity(link: FileLink, path: string): Promise<string | undefined>;
  /** Stage a one-request upload's body on this host. */
  stage(body: AsyncIterable<Uint8Array>, link: FileLink, actor: string): Promise<{ file: string; size: number; drop(): void }>;
  /** After a file landed: the audit and Files' change notice. */
  landed(link: FileLink, actor: string, name: string, size: number): Promise<void>;
  /** A complete resumable upload written: its row and anchor go. */
  used(upload: FileUploadRow): Promise<void>;
}

class Refusal extends Error { constructor(message: string, readonly status: number, readonly headers: Record<string, string> = {}) { super(message); } }

export class LinkUploads {
  constructor(private readonly deps: LinkUploadDeps) {}

  private salt?: Promise<string>;
  /** An address as the limits count it: a salted hash (kept a day), never the address. */
  private async client(req: http.IncomingMessage): Promise<string> {
    this.salt ??= (async () => {
      const key = 'file-link-uploads:salt';
      const existing = await this.deps.store.kvGet(key);
      if (existing) return existing;
      await this.deps.store.kvSet(key, crypto.randomBytes(32).toString('hex'));
      return (await this.deps.store.kvGet(key))!;
    })();
    return crypto.createHash('sha256').update(`${await this.salt}\n${clientAddress(req)}`).digest('hex').slice(0, 32);
  }

  /** Let one more file in through `link` from this address, or refuse (429, with when to try again). */
  private async admit(link: FileLink, client: string, now: number): Promise<void> {
    const { db } = this.deps.store;
    for (const [key, limits, what] of [[{ link: linkActor(link) }, LINK_UPLOAD_LIMITS.link, 'This link has taken as many files as it can'],
      [{ client }, LINK_UPLOAD_LIMITS.client, 'You’ve sent as many files as you can']] as Array<[LinkUploadKey, { files: number; bytes: number; windowMs: number }, string]>) {
      const used = await linkUploadUsage(db, key, now - limits.windowMs, now);
      if (used.files < limits.files && used.bytes < limits.bytes) continue;
      const free = await linkUploadsFreeAt(db, key, now, limits.windowMs, limits);
      const seconds = Math.max(1, Math.ceil((free - now) / 1000));
      const when = seconds < 90 ? `${seconds} s` : seconds < 5400 ? `${Math.ceil(seconds / 60)} min` : `${Math.ceil(seconds / 3600)} h`;
      throw new Refusal(`${what} for now: try again in ${when}.`, 429, { 'retry-after': String(seconds) });
    }
  }

  private async link(id: string): Promise<FileLink> {
    // Its creator must still write the project's data, on every request (create, each part, HEAD, DELETE, one-request drops).
    const link = await publicFileLink(this.deps.store, id, Date.now(), this.deps.creators ? { creators: this.deps.creators } : {});
    if (!link || link.kind !== 'upload') throw new Refusal(LINK_GONE, 404);
    return link;
  }

  /** `OPTIONS|POST /api/shared-files/:link/uploads` with `Tus-Resumable`: a new upload (tus creation); its name in `Upload-Metadata: filename`. */
  async create(req: http.IncomingMessage, res: http.ServerResponse, id: string): Promise<void> {
    const answer = tusAnswer(req, res, 'POST');
    req.resume();
    if (req.headers['tus-resumable'] !== '1.0.0') return answer(412, { 'tus-version': '1.0.0' });
    try {
      const link = await this.link(id);
      const size = uploadLength(req.headers['upload-length']);
      if (size === undefined) throw new Refusal('Upload-Length must say the file’s size in bytes.', 400);
      const metadata = parseUploadMetadata(req.headers['upload-metadata']);
      if (!metadata) throw new Refusal('Upload-Metadata must be key base64value pairs, separated by commas.', 400);
      const name = dropName(metadata.filename ?? '');
      if (!name) throw new Refusal('Upload-Metadata must name the file: filename.', 400);
      const project = await this.deps.store.getProject(link.projectId);
      if (!project?.organizationId) throw new Refusal(LINK_GONE, 404);
      const now = Date.now(), client = await this.client(req), actor = linkActor(link);
      await this.admit(link, client, now);
      const where = [link.path, name].filter(Boolean).join('/');
      const place = await this.deps.target(link, where).catch((error) => { throw error instanceof UploadError ? error : new Refusal('The folder this link adds to is gone.', 404); });
      const upload = await this.deps.uploads().create({ organizationId: project.organizationId, projectId: link.projectId, principal: actor,
        attachmentId: place.attachmentId, madeAttachment: false, path: where, view: { kind: 'default' }, size, metadata: { filename: name } });
      await insertLinkUpload(this.deps.store.db, { id: upload.id, projectId: link.projectId, link: actor, client, size, createdAt: now });
      const location = `/api/shared-files/${encodeURIComponent(link.id)}/uploads/${upload.id}`;
      res.writeHead(201, { 'tus-resumable': '1.0.0', 'cache-control': 'no-store', location, 'upload-offset': '0',
        'upload-expires': new Date(upload.expiresAt).toUTCString(), 'content-type': 'application/json' });
      res.end(JSON.stringify({ upload: upload.id, offset: 0, size: upload.size, expiresAt: upload.expiresAt }));
    } catch (error) { this.refuse(answer, error); }
  }

  /** `HEAD` (its offset; once saved, `Upload-Received`), `PATCH` (a part; the last one saves it) or `DELETE` of one upload, through its link. */
  async request(req: http.IncomingMessage, res: http.ServerResponse, method: string, id: string, uploadId: string): Promise<void> {
    const answer = tusAnswer(req, res, method);
    try {
      const link = await this.link(id);
      const actor = linkActor(link), uploads = this.deps.uploads();
      const saved = async () => {
        const record = await getLinkUpload(this.deps.store.db, uploadId);
        return record?.link === actor && record.projectId === link.projectId && record.savedAs !== undefined ? record : undefined;
      };
      // Received, and nothing more: the name it got would tell the guest which names the folder already has (members see it in the activity log).
      const done = (record: { size: number }, status: number) =>
        answer(status, { 'upload-offset': String(record.size), 'upload-length': String(record.size), 'upload-received': '1' });
      if (method === 'HEAD') {
        const upload = await uploads.get(uploadId, actor, link.projectId);
        if (!upload) { const record = await saved(); return record ? done(record, 200) : answer(404, {}); }
        return answer(200, { 'upload-offset': String(upload.received), 'upload-length': String(upload.size), 'upload-expires': new Date(upload.expiresAt).toUTCString() });
      }
      if (method === 'DELETE') {
        const open = await uploads.get(uploadId, actor, link.projectId);
        if (!(await uploads.terminate(uploadId, actor, link.projectId))) throw new Refusal(NO_UPLOAD, 404);
        // Given up: only what arrived counts against the link from now on (an expired one counts nowhere: LINK_UPLOAD_KEEP_MS).
        if (open) await setLinkUploadSize(this.deps.store.db, uploadId, open.received);
        return answer(204, {});
      }
      if (req.headers['tus-resumable'] !== '1.0.0') return answer(412, { 'tus-version': '1.0.0' });
      if (req.headers['content-type'] !== 'application/offset+octet-stream') throw new Refusal('A part is sent as application/offset+octet-stream.', 415);
      const offset = req.headers['upload-offset'];
      if (typeof offset !== 'string' || !/^\d{1,16}$/.test(offset)) throw new Refusal('Upload-Offset must say where this part starts.', 400);
      const declared = req.headers['content-length'] !== undefined ? Number(req.headers['content-length']) : undefined;
      if (declared !== undefined && !Number.isSafeInteger(declared)) throw new Refusal('Content-Length is not a size.', 400);
      if (!(await uploads.get(uploadId, actor, link.projectId))) {
        const record = await saved();
        if (record) return done(record, 204);
        throw new Refusal(NO_UPLOAD, 404);
      }
      req.setTimeout(UPLOAD_STALL_MS, () => req.destroy());
      const upload = await uploads.receive(uploadId, actor, link.projectId, Number(offset), req, declared);
      if (upload.received < upload.size) return answer(204, { 'upload-offset': String(upload.received), 'upload-expires': new Date(upload.expiresAt).toUTCString() });
      try { await this.save(link, actor, upload); }
      catch (error) {
        // Every byte is here; the save waits (for room, say): the last PATCH again, empty, saves it.
        const { status, message, headers } = this.reason(error);
        return answer(status, { ...headers, 'upload-offset': String(upload.size) }, message);
      }
      return done({ size: upload.size }, 204);
    } catch (error) {
      // A request read to its end is destroyed too (autoDestroy): only a gone response has no one to answer.
      if (res.headersSent || res.destroyed) return void res.end();
      this.refuse(answer, error);
    }
  }

  /** A complete upload saved into the link's folder, once: under its lease, its name recorded. */
  private async save(link: FileLink, actor: string, complete: FileUploadRow): Promise<string> {
    const { db } = this.deps.store;
    const uploads = this.deps.uploads();
    const name = await uploads.whileHeld(complete.id, actor, link.projectId, async (upload) => {
      const record = await getLinkUpload(db, upload.id);
      if (record?.savedAs !== undefined) return record.savedAs;
      const { content } = await uploads.complete(upload.id, actor, link.projectId);
      const base = dropName(upload.metadata.filename ?? '') ?? 'file';
      const at = (candidate: string) => [link.path, candidate].filter(Boolean).join('/');
      // A save cut off between its version and its record: the file it wrote is there, with these bytes.
      if (record?.saving !== undefined && await this.deps.identity(link, at(record.saving)) === contentIdentity(content)) {
        await this.markSaved(upload.id, record.saving);
        return record.saving;
      }
      return this.place(link, base, async (candidate) => {
        await setLinkUploadSaving(db, upload.id, candidate);
        await this.deps.write(link, at(candidate), { stored: { attachmentId: upload.attachmentId, content, size: upload.size } }, actor);
        await this.markSaved(upload.id, candidate);
        await this.deps.landed(link, actor, candidate, upload.size);
      });
    });
    await this.deps.used(complete).catch(() => undefined);
    return name;
  }

  /** The record that the upload was saved as `name` (its own method: tests cut it off). */
  async markSaved(id: string, name: string): Promise<void> { await recordLinkUploadSaved(this.deps.store.db, id, name); }

  /** Write under the first free name: the guest can't see what is there, so a name taken meanwhile tries the next. */
  private async place(link: FileLink, name: string, write: (candidate: string) => Promise<void>): Promise<string> {
    const names = await this.deps.names(link);
    if (!names) throw new Refusal('The folder this link adds to is gone.', 404);
    const taken = new Set(names);
    for (let attempt = 0; attempt < 50; attempt++) {
      const candidate = numberedName(name, taken);
      try { await write(candidate); return candidate; }
      catch (error) { if (error instanceof FileConflictError) { taken.add(candidate); continue; } throw error; }
    }
    throw new Refusal('Too many files of that name: rename it and try again.', 409);
  }

  /** `POST /api/shared-files/:link/uploads?name=`: one file in one request (smaller files: faster than in parts), within the same limits. */
  async drop(req: http.IncomingMessage, res: http.ServerResponse, url: URL, id: string): Promise<void> {
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      if (!req.readableEnded) req.resume();
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
      res.end(JSON.stringify(body));
    };
    let staged: { file: string; size: number; drop(): void } | undefined, record: string | undefined, arrived = 0;
    try {
      const link = await this.link(id);
      const name = dropName(url.searchParams.get('name') ?? '');
      if (!name) throw new Refusal('name must be a file name', 400);
      const now = Date.now(), client = await this.client(req), actor = linkActor(link);
      await this.admit(link, client, now);
      const row = record = crypto.randomBytes(18).toString('base64url');
      const declared = Number(req.headers['content-length']);
      await insertLinkUpload(this.deps.store.db, { id: row, projectId: link.projectId, link: actor, client, size: Number.isSafeInteger(declared) && declared > 0 ? declared : 0, createdAt: now });
      // Every byte read counts, however staging stops (cut off, too big, the disk).
      staged = await this.deps.stage((async function* () { for await (const chunk of req) { arrived += (chunk as Buffer).length; yield chunk as Buffer; } })(), link, actor);
      await setLinkUploadSize(this.deps.store.db, row, staged.size);
      const source = staged;
      await this.place(link, name, async (candidate) => {
        await this.deps.write(link, [link.path, candidate].filter(Boolean).join('/'), { file: source.file, size: source.size }, actor);
        await recordLinkUploadSaved(this.deps.store.db, row, candidate);
        await this.deps.landed(link, actor, candidate, source.size);
      });
      return json(200, { received: true, size: staged.size });
    } catch (error) {
      // Cut off or refused before it was all here: what arrived counts, not what it announced.
      if (record && !staged) await setLinkUploadSize(this.deps.store.db, record, arrived).catch(() => undefined);
      const { status, message, headers } = this.reason(error);
      return json(status, { error: message }, headers);
    } finally { staged?.drop(); }
  }

  /** An error as the guest is told it: never naming anything of the project. */
  private reason(error: unknown): { status: number; message: string; headers: Record<string, string> } {
    if (error instanceof Refusal) return { status: error.status, message: error.message, headers: error.headers };
    if (error instanceof UploadError) return { status: error.status, message: error.message, headers: error.offset !== undefined ? { 'upload-offset': String(error.offset) } : {} };
    if (error instanceof StorageQuotaError) return { status: 507, message: NO_ROOM, headers: {} };
    const status = (error as { status?: unknown })?.status;
    if (typeof status === 'number' && status >= 400 && status < 500) return { status, message: error instanceof Error ? error.message : String(error), headers: {} };
    console.warn(`[upload link] ${error instanceof Error ? error.message : String(error)}`);
    return { status: 502, message: 'Couldn’t save this file right now.', headers: {} };
  }

  private refuse(answer: ReturnType<typeof tusAnswer>, error: unknown): void {
    const { status, message, headers } = this.reason(error);
    answer(status, headers, message);
  }

  /** `OPTIONS …/uploads`: what is spoken here (the same for any link: it says nothing of one). */
  static options(res: http.ServerResponse): void { res.writeHead(204, TUS_OPTIONS); res.end(); }
}
