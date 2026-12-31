import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FileRef, Message } from '../domain/types.js';
import { isDataFileRef, readableBytes, type DataFileRef } from '../domain/message-attachments.js';
import { AttachmentStore, sanitizeAttachmentName } from '../store/attachments.js';
import { ANSWER_REF } from '../domain/message-forms.js';
import { DATA_TOOL, TOOL_SOURCE, installTool } from '../world/resource-on-demand.js';
import type { World } from '../world/types.js';
import { isComputerlessWorld } from './computerless.js';

/**
 * Provider-neutral file prompts.
 *
 * Ordinary uploads are not sent through a model vendor's attachment API. Before
 * every turn they are copied from Karmax's durable, content-addressed store into
 * a checkpoint-excluded directory in the task world. The delivered user message
 * names the absolute paths, so any agent can inspect them with its normal tools.
 * Re-materializing every turn repairs a recreated/remote world and makes provider
 * session forks independent of a vendor's file-retention semantics.
 *
 * A file too big to travel with a message is kept in the project's Files
 * (`FileRef.data`, wiki features/message-attachments) and is NOT copied here:
 * the message names its Files path and size, and the agent fetches it when it
 * needs it with `tavya-data get <path>` (to the same place a small file would
 * be), which reads it through Files as the task. Only its reference is written
 * here (`<id>.ref.json`), for `tavya-data` to find.
 */
export const WORLD_ATTACHMENT_DIR = '.karmax-injection/attachments';

/** Where a form's answers are put: `<answer>/<field>.<ext>` (FileRef.answer). */
export const WORLD_ANSWER_DIR = '.karmax-injection/answers';

export function worldAttachmentRelative(ref: FileRef): string {
  if (ref.answer && ANSWER_REF.test(ref.answer)) return path.posix.join(WORLD_ANSWER_DIR, ref.answer, sanitizeAttachmentName(ref.name));
  return path.posix.join(WORLD_ATTACHMENT_DIR, `${ref.id}-${sanitizeAttachmentName(ref.name)}`);
}

/** Where a file kept in Files has its reference, for `tavya-data` to find. */
export function worldAttachmentRefRelative(ref: FileRef): string {
  return path.posix.join(WORLD_ATTACHMENT_DIR, `${ref.id}.ref.json`);
}

export function fileAttachmentText(files: FileRef[], worldRoot: string, options: { computerless?: boolean } = {}): string {
  const copied = files.filter((ref) => !isDataFileRef(ref));
  const kept = files.filter(isDataFileRef);
  const parts: string[] = [];
  if (copied.length) {
    const lines = copied.map((ref) => {
      const absolute = path.posix.join(worldRoot, worldAttachmentRelative(ref));
      return `- ${ref.name}: ${absolute} (${ref.mediaType}, ${ref.bytes} bytes)`;
    });
    parts.push(`Attached files (durable copies in the task world; inspect with normal tools):\n${lines.join('\n')}`);
  }
  if (kept.length) parts.push(dataAttachmentText(kept, worldRoot, options));
  return parts.join('\n\n');
}

/** The note for files kept in Files: where each is, its size, and how to fetch it (never fetched by itself). */
export function dataAttachmentText(files: DataFileRef[], worldRoot: string, options: { computerless?: boolean } = {}): string {
  const tool = path.posix.join(worldRoot, DATA_TOOL);
  const lines = files.map((ref) => {
    const where = `\`${ref.data.path}\` in project ${ref.data.projectId}`;
    const size = `${readableBytes(ref.bytes)}, ${ref.bytes} bytes, ${ref.mediaType}`;
    return options.computerless
      ? `- ${ref.name}: ${where} (${size}): read_project_files(project_id: "${ref.data.projectId}", path: "${ref.data.path}")`
      : `- ${ref.name}: ${where} (${size}): \`${tool} get ${shellWord(ref.data.path)}\` puts it at ${path.posix.join(worldRoot, worldAttachmentRelative(ref))}`;
  });
  return `Attached files kept in the project's Files (too big to copy here with every message; fetch one only if you need it${
    options.computerless ? '' : ', with the command given; a cut-off fetch resumes when run again'}):\n${lines.join('\n')}`;
}

/** A path as one shell word: quoted only when it needs to be. */
function shellWord(value: string): string {
  return /^[A-Za-z0-9_./@%+=:,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The tool's own script's digest, to know whether a world has this version of it. */
let toolDigest: string | undefined;
function currentToolDigest(): string {
  return toolDigest ??= crypto.createHash('sha256').update(fs.readFileSync(TOOL_SOURCE)).digest('hex');
}

/** Materialize and annotate copies of messages without mutating workflow state. */
export async function materializeFileAttachments(world: World, messages: Message[]): Promise<Message[]> {
  const all = uniqueFiles(messages.flatMap((message) => message.files ?? []));
  if (!all.length) return messages;
  const computerless = isComputerlessWorld(world);
  const refs = all.filter((ref) => !isDataFileRef(ref));
  const kept = all.filter(isDataFileRef);
  const annotate = () => messages.map((message) => {
    if (!message.files?.length) return message;
    const note = fileAttachmentText(message.files, world.handle.root, { computerless });
    return { ...message, text: message.text ? `${message.text}\n\n${note}` : note };
  });
  // Without a computer the agent reads them with read_project_files: nothing to write.
  if (!refs.length && computerless) return annotate();
  if (!world.writeFileBuffer) throw new Error('this world cannot receive file attachments');

  // A single-repository world is itself a Git checkout. Keep the injection
  // surface out of broad `git add -A` commands without changing tracked files.
  await world.exec('bash', ['-lc', "exclude=$(git rev-parse --git-path info/exclude 2>/dev/null) && mkdir -p \"$(dirname \"$exclude\")\" && { grep -qxF '.karmax-injection/' \"$exclude\" 2>/dev/null || printf '%s\\n' '.karmax-injection/' >> \"$exclude\"; } || true"]);

  const store = new AttachmentStore();
  const checksums = new Map<string, string>();
  // What is there already, in one remote round trip per 100: copies, the references of files kept in Files, and the fetch tool.
  const toolScript = path.posix.join(world.handle.root, `${DATA_TOOL}.mjs`);
  const refText = (ref: DataFileRef) => JSON.stringify({ id: ref.id, name: ref.name, mediaType: ref.mediaType, bytes: ref.bytes, data: ref.data });
  const checked = [...refs.map((ref) => path.posix.join(world.handle.root, worldAttachmentRelative(ref))),
    ...kept.map((ref) => path.posix.join(world.handle.root, worldAttachmentRefRelative(ref))), ...(kept.length && !computerless ? [toolScript] : [])];
  // Bound argv size while sharing one remote round trip across ordinary uploads.
  for (let offset = 0; offset < checked.length; offset += 100) {
    const files = checked.slice(offset, offset + 100);
    const result = await world.exec('sha256sum', ['--zero', '--', ...files]);
    for (const record of result.stdout.split('\0')) {
      if (/^[a-f0-9]{64}  /.test(record)) checksums.set(record.slice(66), record.slice(0, 64));
    }
  }
  if (!computerless) {
    for (const ref of kept) {
      const text = refText(ref);
      const relative = worldAttachmentRefRelative(ref);
      if (checksums.get(path.posix.join(world.handle.root, relative)) === crypto.createHash('sha256').update(text).digest('hex')) continue;
      await world.writeFileBuffer(relative, Buffer.from(text));
    }
    // Every world can fetch them: the tool, this version of it (it is installed with on-demand data too).
    if (kept.length && checksums.get(toolScript) !== currentToolDigest()) await installTool(world);
  }
  for (const ref of refs) {
    const relative = worldAttachmentRelative(ref);
    const absolute = path.posix.join(world.handle.root, relative);
    if (checksums.get(absolute) === ref.id) continue;
    const stored = store.read(ref.id);
    if (!stored) throw new Error(`attached file is no longer available: ${ref.name}`);
    // A prior turn may have changed or chmod'd its materialized copy. The durable
    // content hash is authoritative; repair the copy before delivering the path.
    await world.exec('chmod', ['0644', absolute]);
    await world.writeFileBuffer(relative, stored.buf);
    await world.exec('chmod', ['0444', absolute]);
  }

  return annotate();
}

function uniqueFiles(files: FileRef[]): FileRef[] {
  const seen = new Set<string>();
  return files.filter((ref) => {
    const key = `${ref.id}\0${ref.name}\0${ref.answer ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Where a message too long to send inline is put, whole (spillLongMessages). */
export const WORLD_MESSAGE_DIR = '.karmax-injection/messages';

/** A message's file in the world (its id made a file name). */
export function worldMessageRelative(message: Pick<Message, 'id'>): string {
  return path.posix.join(WORLD_MESSAGE_DIR, `${sanitizeAttachmentName(message.id) || 'message'}.md`);
}

/**
 * The messages a turn hands its model, none of them more than `max` characters
 * inline (wiki features/long-running § One input larger than the model takes):
 * a longer one — a pasted document, a huge log, a long report — is written
 * whole into the world and sent as its start and end with that file's path,
 * which the agent reads in parts with its own tools. A task without a computer
 * has no world to write to: the rest is one read_history away. Only messages
 * from `from` on are sent this turn (what a resumed session has not read), so
 * only they are touched; the conversation itself keeps every word.
 */
export async function spillLongMessages(world: World, messages: Message[], max: number, from = 0): Promise<{ messages: Message[]; spilled: string[] }> {
  const start = Math.max(0, Math.min(from, messages.length));
  const long = messages.slice(start).filter((message) => message.text.length > max);
  if (!long.length || max <= 0) return { messages, spilled: [] };
  const writable = !isComputerlessWorld(world) && !!world.writeFileBuffer;
  if (writable) await world.exec('bash', ['-lc', "exclude=$(git rev-parse --git-path info/exclude 2>/dev/null) && mkdir -p \"$(dirname \"$exclude\")\" && { grep -qxF '.karmax-injection/' \"$exclude\" 2>/dev/null || printf '%s\\n' '.karmax-injection/' >> \"$exclude\"; } || true"])
    .catch(() => undefined);
  const replaced = new Map<string, string>();
  for (const message of long) {
    const relative = worldMessageRelative(message);
    let where: string | undefined;
    if (writable) {
      try {
        await world.writeFileBuffer!(relative, Buffer.from(message.text, 'utf8'));
        where = path.posix.join(world.handle.root, relative);
      } catch { /* Not written: it is still one read_history away. */ }
    }
    const note = where
      ? `the whole message (${message.text.length} characters) is in ${where}: read it in parts with your tools`
      : `the whole message (${message.text.length} characters) is one read_history(around: "m:${message.id}") away`;
    const room = Math.max(0, max - note.length - 20);
    const head = Math.floor(room * 0.75), tail = room - head;
    replaced.set(message.id, `${message.text.slice(0, head)}\n[… ${note} …]\n${tail ? message.text.slice(-tail) : ''}`);
  }
  return {
    messages: messages.map((message, index) => index >= start && replaced.has(message.id) ? { ...message, text: replaced.get(message.id)! } : message),
    spilled: [...replaced.keys()],
  };
}

/**
 * The messages with their pictures put in the world as files instead of sent
 * to the model (after a provider refused their bytes or their number): each
 * message names where its pictures are, and the agent views one only if it
 * needs it. Other attachments are left as they were.
 */
export async function imagesAsFiles(world: World, messages: Message[]): Promise<Message[]> {
  const extension = (mediaType: string) => mediaType.split('/')[1]?.replace('jpeg', 'jpg') || 'img';
  const pictures = messages.map((message) => message.images?.length
    ? { ...message, images: undefined, files: message.images.map((image) => ({ id: image.id, name: `picture-${image.id.slice(0, 12)}.${extension(image.mediaType)}`,
      mediaType: image.mediaType, bytes: image.bytes })) }
    : { ...message, files: undefined });
  const placed = await materializeFileAttachments(world, pictures);
  return placed.map((message, index) => {
    const { images: _images, files: _files, ...rest } = message;
    const original = messages[index]!;
    return { ...rest, ...(original.files ? { files: original.files } : {}) };
  });
}
