import path from 'node:path';
import type { FileRef, ImageRef } from '../domain/types.js';
import { isDataFileRef, readableBytes, validDataFileRef, type DataFileRef } from '../domain/message-attachments.js';
import { sniffMedia } from '../domain/media-sniff.js';
import { contentType } from '../domain/dav.js';
import { ALLOWED_IMAGE_TYPES, MAX_FILE_BYTES, MAX_FILES_BYTES_PER_MESSAGE, MAX_FILES_PER_MESSAGE, MAX_IMAGE_BYTES, MAX_IMAGES_PER_MESSAGE,
  sanitizeAttachmentName } from '../store/attachments.js';
import { worldRelativePath, worldWorkingRelativePath, type World } from '../world/types.js';
import { isComputerless } from '../domain/computer.js';
import type { PlatformDownload, PlatformUploadOptions } from './platform-request.js';
import { WORLD_ATTACHMENT_DIR } from './files.js';

/**
 * Files of an agent's world attached to what it sends — a task it creates
 * (create_task, create_sub_task) or a message (message_agent) — exactly as a
 * person's message box attaches them (web/app.js attachToPrompt; wiki
 * features/message-attachments), through the same gateway routes and so the
 * same limits:
 *
 * - a picture (PNG, JPEG, WebP, GIF up to 5 MiB, the first 8) goes where a
 *   pasted one does (`POST /api/attachments`): the new task's model sees it;
 * - another file travels with the message while it fits its limits (25 MiB a
 *   file, 8 files, 50 MiB in all: `POST /api/files`);
 * - the rest goes resumably into the target project's Files, its Attachments
 *   data (`…/attachments/uploads`, then `…/attachments`), and the message
 *   carries the reference: no size limit.
 *
 * Every upload names the target project, which is how a file reaches another
 * project's task: its bytes are uploaded there (a reference is readable only
 * in the project it was granted to). A message's attachment, at the path the
 * agent was told (`.karmax-injection/attachments/<id>-<name>`), is passed on
 * by that path with its own name; one kept in Files (only its reference is in
 * the world, until `tavya-data get`) is passed on as that reference in its own
 * project, and copied through Files into another, never through the world.
 *
 * A message to a task this agent may answer but not read (`answer-task`: a task
 * of another project wrote to it) uploads to the agent's own project, and what
 * travels with the message (pictures, files within the limits) crosses with it
 * (src/platform/prompt-files.ts). Files kept in Files cannot: that project's
 * Files are not this agent's to write, so `travelOnly` refuses them before
 * anything is sent.
 */

/** The `files` parameter of create_task, create_sub_task and message_agent. */
export const ATTACH_FILES_TOOL_TEXT = 'Files of your world to attach (paths relative to your directory, or absolute inside the world), sent as a person\'s message sends them: '
  + 'a picture (PNG, JPEG, WebP, GIF up to 5 MB, the first 8) is shown to its model as one; other files go with it while they fit (25 MB each, 8 files, 50 MB in all), '
  + 'larger ones into its project\'s Files (Attachments), any size. Uploaded to that task\'s project, so they work across projects. '
  + 'To pass on a file someone attached to a message to you, give the path you were told it is at (.karmax-injection/attachments/…), fetched or not.';

/** The same, short, where Antigravity's tool budget counts it (create_sub_task,
 * message_agent; ANTIGRAVITY_TOOL_BYTES): the full text is on create_task. */
export const ATTACH_FILES_SHORT_TEXT = 'World files to attach, as on create_task; a message attachment\'s path passes it on.';

/** The gateway as a turn's tools reach it, under the turn's token. */
export interface AttachTransport {
  request(method: string, path: string, body?: unknown): Promise<unknown>;
  upload?(path: string, body: AsyncIterable<Uint8Array>, size: number, contentType?: string, options?: PlatformUploadOptions): Promise<unknown>;
  download?(path: string): Promise<PlatformDownload>;
}

export interface Attached {
  images: ImageRef[];
  files: FileRef[];
  /** One line per file, for the tool's answer: where it went. */
  lines: string[];
}

/** What one send carries already, for the next file's route. */
interface Sending { images: number; inline: Array<{ bytes: number }> }

/** Where a file goes, as a person's message box decides (web/app.js attachToPrompt and attachmentRoute: the same rule). */
export function attachmentRoute(file: { bytes: number; image: boolean }, sending: Sending): 'image' | 'inline' | 'data' {
  if (file.image && file.bytes <= MAX_IMAGE_BYTES && sending.images < MAX_IMAGES_PER_MESSAGE) return 'image';
  const total = sending.inline.reduce((sum, ref) => sum + ref.bytes, 0);
  return file.bytes <= MAX_FILE_BYTES && sending.inline.length < MAX_FILES_PER_MESSAGE && total + file.bytes <= MAX_FILES_BYTES_PER_MESSAGE
    ? 'inline' : 'data';
}

/** The size of one part of a resumable upload from the world: a dropped part costs no more than this. */
const PART_BYTES = 64 * 1024 * 1024;

/** The paths given, as the world's file API takes them (relative to its root); refused outside the world. */
export function attachmentPaths(world: World, given: unknown): string[] {
  if (given === undefined || given === null) return [];
  if (!Array.isArray(given) || given.some((entry) => typeof entry !== 'string' || !entry.trim()))
    throw new Error('files must be a list of paths of files in your world');
  return (given as string[]).map((file) => {
    const named = file.trim();
    const root = String(world.handle.root ?? world.handle.workdir ?? '').replace(/\/+$/, '');
    const outside = () => new Error(`${named} is outside your world (${root || 'its folder'}): attach files of your world, by a path relative to your directory or absolute inside the world`);
    if (named.startsWith('/')) {
      if (!root || !named.startsWith(`${root}/`)) throw outside();
      try { return worldRelativePath(named.slice(root.length + 1)); } catch { throw outside(); }
    }
    try { return worldWorkingRelativePath(world.handle, named); } catch { throw outside(); }
  });
}

/** Uploads the world's files at `given` to project `projectId` and answers the references a message or new task carries. */
export async function attachWorldFiles(world: World, gateway: AttachTransport, projectId: string, given: unknown,
  options: { travelOnly?: boolean } = {}): Promise<Attached> {
  const attached: Attached = { images: [], files: [], lines: [] };
  if (given === undefined || given === null || (Array.isArray(given) && !given.length)) return attached;
  if (isComputerless(world?.handle?.kind) || !world.readFileBuffer)
    throw new Error('This task has no computer, so it has no files to attach: pass the person’s message on in words, or give the task a computer');
  if (!gateway.upload) throw new Error('attaching files needs the gateway, which this agent cannot reach');
  const paths = attachmentPaths(world, given);
  if (!projectId) throw new Error('which project to attach the files in is unknown');
  // Every file is looked at before any is sent: a missing one refuses the call with nothing uploaded.
  type Planned = { named: string; relative: string } & ({ route: 'kept'; ref: DataFileRef }
    | { route: 'image' | 'inline' | 'data'; size: number; name: string; mediaType: string });
  const planned: Planned[] = [];
  const sending: Sending = { images: 0, inline: [] };
  for (const [index, relative] of paths.entries()) {
    // Said back as the agent named it.
    const named = String((given as string[])[index]).trim();
    const kept = await keptAttachment(world, relative);
    if (kept && options.travelOnly) throw new Error(notTravelling(named));
    if (kept) { planned.push({ named, relative, route: 'kept', ref: kept }); continue; }
    const size = await sizeOf(world, relative, named);
    if (!size) throw new Error(`${named} is empty: there is nothing to attach`);
    const sniffed = sniffMedia(await readRange(world, relative, 0, Math.min(size, 4096)));
    const name = attachmentName(relative);
    const image = sniffed.kind === 'image' && !!ALLOWED_IMAGE_TYPES[sniffed.mediaType];
    const route = attachmentRoute({ bytes: size, image }, sending);
    if (route === 'image') sending.images++;
    if (route === 'inline') sending.inline.push({ bytes: size });
    if (route === 'data' && options.travelOnly) throw new Error(notTravelling(named));
    if (route === 'data' && !world.readFileStream)
      throw new Error(`${named} is over ${MAX_FILE_BYTES / 1024 / 1024} MiB, and this computer cannot stream a file to send it in parts`);
    planned.push({ named, relative, route, size, name, mediaType: sniffed.kind === 'file' ? contentType(name) : sniffed.mediaType });
  }
  const query = `projectId=${encodeURIComponent(projectId)}`;
  for (const file of planned) {
    const { named, relative } = file;
    if (file.route === 'kept') {
      const ref = file.ref.data.projectId === projectId ? file.ref : await copyKept(gateway, projectId, file.ref);
      attached.files.push(ref);
      attached.lines.push(`${named}: kept in Files at ${ref.data.path} (${readableBytes(ref.bytes)})`);
    } else if (file.route === 'image') {
      const ref = await gateway.upload(`/api/attachments?${query}`, readWhole(world, relative, file.size), file.size, file.mediaType) as ImageRef;
      attached.images.push(ref);
      attached.lines.push(`${named}: a picture the new task's model sees`);
    } else if (file.route === 'inline') {
      const ref = await gateway.upload(`/api/files?${query}`, readWhole(world, relative, file.size), file.size, file.mediaType,
        { headers: { 'x-file-name': encodeURIComponent(file.name) } }) as FileRef;
      attached.files.push(ref);
      attached.lines.push(`${named}: attached (${readableBytes(ref.bytes)})`);
    } else {
      const ref = await uploadToAttachments(gateway, projectId, file, (start, end) => world.readFileStream!(relative, { start, end: end - 1 }));
      attached.files.push(ref);
      attached.lines.push(`${named}: kept in Files at ${ref.data.path} (${readableBytes(ref.bytes)})`);
    }
  }
  return attached;
}

/** Why a file kept in Files cannot go to a task of a project this agent cannot read. */
function notTravelling(named: string): string {
  return `${named} is kept in Files (over ${MAX_FILE_BYTES / 1024 / 1024} MiB, or ${MAX_FILES_PER_MESSAGE} files or ${MAX_FILES_BYTES_PER_MESSAGE / 1024 / 1024} MiB in all with the rest), `
    + 'and the task you are answering is in a project whose Files you cannot write: send it smaller (split or compress it), or in fewer files';
}

/** The name a file is attached by: its own, without the id a message's attachment has in front of it in the world. */
export function attachmentName(relative: string): string {
  const base = path.posix.basename(relative);
  const name = path.posix.dirname(relative) === WORLD_ATTACHMENT_DIR ? base.replace(/^[a-f0-9]{64}-/, '') : base;
  return sanitizeAttachmentName(name || base);
}

/** A message's attachment kept in Files, named by the path the agent was told: its reference (`<id>.ref.json`), whether or not it was fetched. */
async function keptAttachment(world: World, relative: string): Promise<DataFileRef | undefined> {
  if (path.posix.dirname(relative) !== WORLD_ATTACHMENT_DIR) return undefined;
  const id = /^([a-f0-9]{64})-/.exec(path.posix.basename(relative))?.[1];
  if (!id) return undefined;
  let text: string;
  try { text = (await world.readFileBuffer(path.posix.join(WORLD_ATTACHMENT_DIR, `${id}.ref.json`))).toString('utf8'); }
  catch { return undefined; }
  try {
    const ref = JSON.parse(text) as FileRef;
    return isDataFileRef(ref) && validDataFileRef(ref) && ref.id === id ? ref : undefined;
  } catch { return undefined; }
}

/** A file kept in one project's Files, into another's Attachments: read through Files as this task, never through the world. */
async function copyKept(gateway: AttachTransport, projectId: string, kept: DataFileRef): Promise<DataFileRef> {
  if (!gateway.download) throw new Error(`${kept.name} is in another project's Files, which this agent cannot read`);
  const source = `/api/projects/${encodeURIComponent(kept.data.projectId)}/files/raw?path=${encodeURIComponent(kept.data.path)}`;
  return uploadToAttachments(gateway, projectId, { name: kept.name, mediaType: kept.mediaType, size: kept.bytes }, async function* (start, end) {
    // One part: the whole file, as Files serves it.
    if (start !== 0 || end !== kept.bytes) throw new Error('a copy between projects goes in one part');
    yield* (await gateway.download!(source)).body;
  }, kept.bytes);
}

/** A resumable upload into the project's Attachments, in parts, made a reference (as web/app.js postAttachmentToData). */
async function uploadToAttachments(gateway: AttachTransport, projectId: string, file: { name: string; mediaType: string; size: number },
  read: (start: number, end: number) => AsyncIterable<Uint8Array>, partBytes = PART_BYTES): Promise<DataFileRef> {
  const project = `/api/projects/${encodeURIComponent(projectId)}`;
  const tus = { 'tus-resumable': '1.0.0' };
  const metadata = Object.entries({ filename: file.name, type: file.mediaType })
    .map(([key, value]) => `${key} ${Buffer.from(value).toString('base64')}`).join(',');
  const made = await gateway.upload!(`${project}/attachments/uploads`, (async function* () { /* no bytes */ })(), 0, undefined,
    { headers: { ...tus, 'upload-length': String(file.size), 'upload-metadata': metadata } }) as { upload?: string };
  if (!made?.upload) throw new Error(`the gateway did not start an upload for ${file.name}`);
  const location = `${project}/files/uploads/${encodeURIComponent(made.upload)}`;
  try {
    for (let start = 0; start < file.size; start += partBytes) {
      const end = Math.min(file.size, start + partBytes);
      await gateway.upload!(location, read(start, end), end - start, 'application/offset+octet-stream',
        { method: 'PATCH', headers: { ...tus, 'upload-offset': String(start) } });
    }
    const ref = await gateway.request('POST', `${project}/attachments`, { upload: made.upload }) as DataFileRef;
    if (!isDataFileRef(ref)) throw new Error(`the gateway did not keep ${file.name} in Files`);
    return ref;
  } catch (error) {
    // Given up: its parts are not kept for anyone (it would hold the organization's storage until it expired).
    await gateway.request('DELETE', location).catch(() => undefined);
    throw error;
  }
}

async function sizeOf(world: World, relative: string, named: string): Promise<number> {
  if (world.fileSize) {
    try { return await world.fileSize(relative); }
    catch (error) { throw new Error(`${named}: ${notReadable(error)}`); }
  }
  try { return (await world.readFileBuffer(relative)).length; }
  catch (error) { throw new Error(`${named}: ${notReadable(error)}`); }
}

function notReadable(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return /ENOENT|no such file|not found/i.test(message) ? 'no such file in your world'
    : /not a regular file|EISDIR|directory/i.test(message) ? 'not a file (attach the files in a folder one by one, or an archive of it)' : message;
}

async function readRange(world: World, relative: string, start: number, end: number): Promise<Buffer> {
  if (end <= start) return Buffer.alloc(0);
  if (!world.readFileStream) return (await world.readFileBuffer(relative)).subarray(start, end);
  const parts: Buffer[] = [];
  for await (const part of world.readFileStream(relative, { start, end: end - 1 })) parts.push(Buffer.from(part));
  return Buffer.concat(parts);
}

/** A file of at most 25 MiB, whole. */
async function* readWhole(world: World, relative: string, size: number): AsyncGenerator<Uint8Array> {
  if (world.readFileStream) { yield* world.readFileStream(relative, { start: 0, end: size - 1 }); return; }
  yield await world.readFileBuffer(relative);
}

/** The references to send: `images` and `files`, only those there are. */
export function attachedRefs(attached: Attached | undefined): { images?: ImageRef[]; files?: FileRef[] } {
  if (!attached) return {};
  return { ...(attached.images.length ? { images: attached.images } : {}), ...(attached.files.length ? { files: attached.files } : {}) };
}

/** The tool's answer about them: where each went. */
export function attachedText(attached: Attached | undefined): string {
  return attached?.lines.length ? `\nAttached:\n${attached.lines.map((line) => `- ${line}`).join('\n')}` : '';
}
