import crypto from 'node:crypto';
import type { FileRef, ResourceAttachment } from './types.js';

/**
 * Large files attached to a message (wiki features/message-attachments): a
 * file too big to travel with a message — over the inline limits of
 * src/store/attachments.ts — is uploaded into the project's Files instead, and
 * the message carries only a reference to it (`FileRef.data`). Nobody meets a
 * size or count cap: small files stay ordinary attachments, the rest go here.
 *
 * They land in ONE data resource per project, "Attachments", at the top level
 * of Files (`Attachments/<YYYY-MM-DD>/<name>`), made quietly by the first such
 * file in the organization's default storage. It is a project data resource
 * like any other (Files, Settings, versions, Trash, the storage meter), with
 * two differences:
 *
 * - **Tasks are not given it** (`enabled: false`, on demand if someone turns
 *   it on): no world restores or lists it, so its bytes never land in a world
 *   by themselves. An agent fetches the one file a message names with
 *   `tavya-data get <path>`, which reads it through Files as the task
 *   (src/world/tavya-data.mjs), whenever the world was made.
 * - **Whoever may message tasks may add to it** (append-only: a new name,
 *   never a replacement), not only who may change the project's data: a
 *   Developer attaches a video as easily as a screenshot.
 */

/** Its folder in Files, and the resource's name. */
export const ATTACHMENTS_FOLDER = 'Attachments';

/** The resource holding a project's large message attachments. */
export function messageAttachmentsData(attachment: Pick<ResourceAttachment, 'source'> | undefined): boolean {
  return attachment?.source?.messageAttachments === true;
}

/** Where a file attached on `at` goes: a folder per day (UTC), in the resource's own folder. */
export function attachmentFolder(root: string, at: number): string {
  return `${root}/${new Date(at).toISOString().slice(0, 10)}`;
}

/** The reference a message carries for a file kept in Files. */
export interface DataFileLocation {
  projectId: string;
  /** Its Files path (what `GET /api/projects/:id/files/raw?path=` takes, and `tavya-data get`). */
  path: string;
  /** The data resource holding it. */
  place: string;
  /** The data version that wrote it. */
  version?: string;
}

/** A file reference whose bytes are in Files, not in the attachment store. */
export type DataFileRef = FileRef & { data: DataFileLocation };

export function isDataFileRef(ref: FileRef | undefined): ref is DataFileRef {
  return !!ref && typeof ref.data === 'object' && ref.data !== null;
}

/** Its id: a hash of where it is (the same 64 hex characters as a stored file's, never one of theirs). */
export function dataFileRefId(data: Pick<DataFileLocation, 'projectId' | 'path' | 'version'>): string {
  return crypto.createHash('sha256').update(`tavya-data-file\0${data.projectId}\0${data.path}\0${data.version ?? ''}`).digest('hex');
}

const PROJECT_ID = /^[^\s/\\]{1,200}$/;
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

/** Whether `ref` is a well-formed data reference (its id the hash of its place; any size). */
export function validDataFileRef(ref: unknown): ref is DataFileRef {
  if (!ref || typeof ref !== 'object') return false;
  const value = ref as DataFileRef;
  const data = value.data as unknown as Record<string, unknown> | undefined;
  if (!data || typeof data !== 'object') return false;
  const text = (field: unknown, max = 300) => typeof field === 'string' && field.length > 0 && field.length <= max;
  return typeof data.projectId === 'string' && PROJECT_ID.test(data.projectId) && text(data.path, 4096)
    && String(data.path).split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..' && !segment.includes('\0'))
    && text(data.place) && (data.version === undefined || text(data.version))
    && value.id === dataFileRefId(value.data) && text(value.name, 255) && !/[\\/\0]/.test(value.name)
    && typeof value.mediaType === 'string' && MEDIA_TYPE.test(value.mediaType)
    && Number.isSafeInteger(value.bytes) && value.bytes >= 0;
}

/** Bytes as people read them, in the units the console shows. */
export function readableBytes(bytes: number): string {
  // The console's units (formatAttachmentBytes in web/app.js), so the agent and the chip name the same size.
  const KB = 1024, MB = KB * 1024, GB = MB * 1024;
  return bytes >= GB ? `${(bytes / GB).toFixed(1)} GB` : bytes >= MB ? `${Math.round(bytes / MB)} MB`
    : bytes >= KB ? `${Math.round(bytes / KB)} KB` : `${bytes} B`;
}
