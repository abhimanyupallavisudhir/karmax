import type { Store } from '../store/db.js';
import type { FileRef, ImageRef } from '../domain/types.js';
import { ValidationError } from './errors.js';
import { ANSWER_REF } from '../domain/message-forms.js';
import { isDataFileRef, messageAttachmentsData, validDataFileRef } from '../domain/message-attachments.js';
import { ALLOWED_IMAGE_TYPES, MAX_FILE_BYTES, MAX_FILES_BYTES_PER_MESSAGE, MAX_FILES_PER_MESSAGE, MAX_IMAGE_BYTES, MAX_IMAGES_PER_MESSAGE,
  sanitizeAttachmentName } from '../store/attachments.js';

/**
 * The files a message or a new task carries (wiki features/message-attachments),
 * checked wherever one is sent: the gateway's routes (KarmaxApi) and a sub-task
 * an agent asks for, which its parent's workflow creates (prepareChildTask).
 *
 * A stored file is readable in the projects it was granted to (`attachment_scopes`). One its sender may read in
 * another project travels with the message, as forwarding it would: the send grants it to the recipient's project.
 * A task's agent answering a task of another project that wrote to it (`answer-task`) may neither read nor upload
 * into that project, so what it attaches is uploaded to its own (src/agent/attach-files.ts) and crosses here
 * (tavya-error a2e49cc983e5471b). Every refusal is the sender's (400), never a 500.
 */

/** Who sends: whether they may read a project's attachments (`task:read` there). */
export interface AttachmentSender { reads(projectId: string): Promise<boolean> }

/** The stored files of one send to be granted to the recipient's project once every reference has passed. */
type Crossing = Set<string>;

/** Whether `id` may be sent into `projectId`: readable there already, or read by the sender in another project
 * (then noted in `crossing`, to be granted). */
async function sendable(store: Store, projectId: string, id: string, sender: AttachmentSender | undefined, crossing: Crossing): Promise<boolean> {
  if (await store.attachmentAllowed(id, projectId)) return true;
  if (!sender) return false;
  for (const project of await store.attachmentProjects(id)) {
    if (project !== projectId && await sender.reads(project)) { crossing.add(id); return true; }
  }
  return false;
}

async function grantCrossing(store: Store, projectId: string, crossing: Crossing): Promise<void> {
  for (const id of crossing) await store.grantAttachment(id, projectId);
}

/** What a sender attached in one send. The limits bind only the files that travel with the message: one kept in
 * the project's Files (`FileRef.data`) is any size, and as many as are sent. */
export async function checkPromptFiles(store: Store, projectId: string, files: FileRef[], sender?: AttachmentSender): Promise<void> {
  const inline = files.filter((file) => !isDataFileRef(file));
  if (inline.length > MAX_FILES_PER_MESSAGE) throw new ValidationError(`a prompt can attach at most ${MAX_FILES_PER_MESSAGE} files`);
  const total = inline.reduce((sum, file) => sum + Number(file.bytes || 0), 0);
  if (total > MAX_FILES_BYTES_PER_MESSAGE)
    throw new ValidationError(`attached files exceed the ${MAX_FILES_BYTES_PER_MESSAGE / 1024 / 1024} MiB prompt limit`);
  // A new reference names a file of this project's Attachments only: what its sender uploaded there (a reference
  // grants nothing — the agent reads it through Files as its task — but never points an agent anywhere else in the project).
  for (const file of files.filter(isDataFileRef)) {
    const place = validDataFileRef(file) && file.data.projectId === projectId ? await store.getResourceAttachment(file.data.place) : undefined;
    if (!place || place.projectId !== projectId || !messageAttachmentsData(place) || place.target.kind !== 'path'
      || !file.data.path.startsWith(`${place.target.path}/`))
      throw new ValidationError(`file attachment is not in this project's Attachments: ${file.name}`);
  }
  await checkFileRefs(store, projectId, files, sender);
}

/** Each reference well-formed, and its file readable in the project. */
export async function checkFileRefs(store: Store, projectId: string, files: FileRef[], sender?: AttachmentSender): Promise<void> {
  const crossing: Crossing = new Set();
  for (const file of files) {
    // Kept in Files: well-formed (its id the hash of where it is); read through Files as the task, so nothing to grant.
    if (isDataFileRef(file)) {
      if (!validDataFileRef(file)) throw new ValidationError('invalid file attachment reference');
      continue;
    }
    if (!file || !/^[a-f0-9]{64}$/.test(String(file.id)) || typeof file.name !== 'string'
      || sanitizeAttachmentName(file.name) !== file.name || typeof file.mediaType !== 'string'
      || !/^[a-z0-9][a-z0-9!#$&^_.+\-]*\/[a-z0-9][a-z0-9!#$&^_.+\-]*$/.test(file.mediaType)
      || !Number.isInteger(file.bytes) || file.bytes <= 0 || file.bytes > MAX_FILE_BYTES
      || (file.answer !== undefined && (typeof file.answer !== 'string' || !ANSWER_REF.test(file.answer))))
      throw new ValidationError('invalid file attachment reference');
    if (!(await sendable(store, projectId, file.id, sender, crossing)))
      throw new ValidationError(`file attachment is not available in this project: ${file.name}`);
  }
  await grantCrossing(store, projectId, crossing);
}

/** Pictures a sender attached in one send: at most the eight a model takes, each a stored picture this project may read. */
export async function checkPromptImages(store: Store, projectId: string, images: ImageRef[], sender?: AttachmentSender): Promise<void> {
  if (images.length > MAX_IMAGES_PER_MESSAGE) throw new ValidationError(`a prompt can attach at most ${MAX_IMAGES_PER_MESSAGE} images`);
  const crossing: Crossing = new Set();
  for (const image of images) {
    if (!image || !/^[a-f0-9]{64}$/.test(String(image.id)) || !ALLOWED_IMAGE_TYPES[image.mediaType]
      || !Number.isInteger(image.bytes) || image.bytes <= 0 || image.bytes > MAX_IMAGE_BYTES)
      throw new ValidationError('invalid image attachment reference');
    if (!(await sendable(store, projectId, image.id, sender, crossing))) throw new ValidationError('image attachment is not available in this project');
  }
  await grantCrossing(store, projectId, crossing);
}

/** A sub-task's attachments (create_sub_task's `files`, uploaded to its parent's project by the tool), checked as a
 * message's are: its `images` and `files` params, as a task form keeps a person's. */
export async function subTaskAttachments(store: Store, projectId: string, input: { images?: unknown; files?: unknown })
  : Promise<{ images?: ImageRef[]; files?: FileRef[] }> {
  const list = (value: unknown, name: string) => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new ValidationError(`a sub-task's ${name} must be a list`);
    return value;
  };
  const images = list(input.images, 'images') as ImageRef[], files = list(input.files, 'files') as FileRef[];
  if (images.length) await checkPromptImages(store, projectId, images);
  if (files.length) await checkPromptFiles(store, projectId, files);
  return { ...(images.length ? { images } : {}), ...(files.length ? { files } : {}) };
}
