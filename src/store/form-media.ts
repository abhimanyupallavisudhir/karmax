import crypto from 'node:crypto';
import path from 'node:path';
import { FORM_MEDIA_BYTES, FORM_MEDIA_TOTAL_BYTES, formFences, formMediaKind, formMediaRefs, parseForm, withRefusedForms } from '../domain/message-forms.js';
import { sniffMedia } from '../domain/media-sniff.js';
import type { World } from '../world/types.js';
import type { Store } from './db.js';
import type { ObjectStore } from './objects.js';
import { holdAskArtifacts, readWorldTarget, saveArtifactBytes } from './review-artifacts.js';

/**
 * The media a form shows (wiki features/message-forms § Media): each picture,
 * clip or page an agent's form names — a path in its world or an https URL —
 * saved when the message that asks it is said, as an ask's evidence is
 * (holdAskArtifacts: kept for the task's life). People then see what the
 * agent showed even after the file changes, and a URL is fetched once by
 * tavya, never by viewers' browsers. Kept per message text, so no workflow
 * carries it: `form-media:<task>:<sha256 of the text>` → each reference's copy.
 */
export interface FormMediaCopy { ref: string; artifact: string; kind: string; mediaType: string }

const key = (taskId: string, text: string) => `form-media:${taskId}:${crypto.createHash('sha256').update(normalize(text)).digest('hex')}`;
const normalize = (text: string) => String(text).replace(/\r\n?/g, '\n').trim();

/** The saved copies of a message's form media (none for a message without). */
export async function formMediaOf(store: Pick<Store, 'kvGetAsync'>, taskId: string, text: string | undefined): Promise<FormMediaCopy[]> {
  if (!text) return [];
  return JSON.parse((await store.kvGetAsync(key(taskId, text))) ?? '[]') as FormMediaCopy[];
}

/** What fetches a form's https media: tavya's guarded fetch (public hosts only, no redirects, bounded). */
export type MediaFetch = (url: string) => Promise<{ status: number; bytes: Buffer; contentType?: string }>;

/**
 * Save the media of every form in `text`. Returns, per form (by its index
 * among the message's forms), why it could not be shown — a missing file, a
 * URL that did not answer, too large — so that form is refused and the agent
 * told, as for any bad form. A form with nothing to save costs nothing.
 */
export async function saveFormMedia(deps: { store: Store; objects: ObjectStore; world?: World; fetchMedia?: MediaFetch },
  taskId: string, text: string | undefined): Promise<Map<number, string>> {
  const problems = new Map<number, string>();
  if (!text) return problems;
  const fences = formFences(normalize(text));
  const refs = new Map<string, number[]>();
  fences.forEach((fence, n) => {
    const parsed = parseForm(fence.source);
    if (parsed.error !== undefined) return;
    for (const ref of formMediaRefs(parsed.form)) refs.set(ref, [...(refs.get(ref) ?? []), n]);
  });
  if (!refs.size) return problems;
  const saved: FormMediaCopy[] = [];
  let total = 0;
  for (const [ref, forms] of refs) {
    try {
      const { bytes, contentType } = await mediaBytes(deps, ref);
      total += bytes.length;
      if (total > FORM_MEDIA_TOTAL_BYTES) throw new Error(`together the media are over ${FORM_MEDIA_TOTAL_BYTES / 1024 / 1024} MiB`);
      const named = formMediaKind(ref);
      const sniffed = sniffMedia(bytes.subarray(0, 4096));
      // Pictures, clips and PDFs are typed by their bytes; pages and text by their name, and shown sandboxed.
      const typed = sniffed.kind !== 'file' ? sniffed : undefined;
      if (['image', 'video', 'audio', 'pdf'].includes(named) && !typed) throw new Error(`is not ${named === 'image' ? 'an image' : named === 'audio' ? 'audio' : named === 'pdf' ? 'a PDF' : 'a video'} tavya can show`);
      const mediaType = typed?.mediaType ?? (named === 'html' ? 'text/html; charset=utf-8' : named === 'markdown' ? 'text/markdown; charset=utf-8'
        : named === 'text' ? 'text/plain; charset=utf-8' : contentType && /^text\/(plain|markdown|html)\b/.test(contentType) ? contentType : 'application/octet-stream');
      const name = /^https:/i.test(ref)
        ? `${path.posix.basename(new URL(ref).pathname) || 'media'}${typed && !/\.[a-z0-9]+$/i.test(new URL(ref).pathname) ? `.${typed.ext}` : ''}`
        : path.posix.basename(ref);
      const artifact = await saveArtifactBytes(deps.store, deps.objects, taskId, ref, bytes,
        { name, mediaType, ...(deps.world ? { worldId: deps.world.handle.id } : {}) });
      saved.push({ ref, artifact, kind: typed?.kind ?? named, mediaType });
    } catch (error) {
      for (const n of forms) if (!problems.has(n)) problems.set(n, `its media ${ref} could not be saved: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (saved.length) {
    await holdAskArtifacts(deps.store, taskId, saved.map((copy) => copy.artifact));
    await deps.store.kvSet(key(taskId, text), JSON.stringify(saved));
  }
  return problems;
}

async function mediaBytes(deps: { world?: World; fetchMedia?: MediaFetch }, ref: string): Promise<{ bytes: Buffer; contentType?: string }> {
  if (/^https:/i.test(ref)) {
    if (!deps.fetchMedia) throw new Error('web media cannot be fetched here');
    const answer = await deps.fetchMedia(ref);
    if (answer.status < 200 || answer.status > 299) throw new Error(`the URL answered ${answer.status}`);
    if (answer.bytes.length > FORM_MEDIA_BYTES) throw new Error(`it is over ${FORM_MEDIA_BYTES / 1024 / 1024} MiB`);
    return { bytes: answer.bytes, ...(answer.contentType ? { contentType: answer.contentType } : {}) };
  }
  if (!deps.world) throw new Error('this task has no computer to read it from');
  try { return { bytes: await readWorldTarget(deps.world, ref, FORM_MEDIA_BYTES) }; }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(/^over |escapes|must be a file/.test(message) ? message : 'no such file in your world');
  }
}

/**
 * A message as it is kept, its forms' media saved: a form whose media could
 * not be saved is refused (a ```form-refused fence saying why, as for any bad
 * form), and `problems` are for the agent's next turn.
 */
export async function withSavedFormMedia(deps: { store: Store; objects: ObjectStore; world?: World; fetchMedia?: MediaFetch },
  taskId: string, text: string): Promise<{ text: string; problems: string[] }> {
  const failed = await saveFormMedia(deps, taskId, text);
  if (!failed.size) return { text, problems: [] };
  const checked = withRefusedForms(text, failed);
  // The forms still shown keep their copies, under the text as it is now kept.
  await saveFormMedia(deps, taskId, checked.text);
  return checked;
}

/**
 * The first picture of a task's latest question, for the notifications about
 * it (wiki features/message-forms § Notifications): a push shows it beside the
 * words where the device can, an email's webhook gets it. Recorded at the end
 * of the turn that asked; a question without one clears it, so a notification
 * never shows an older question's picture. `at`: when it was asked.
 */
export interface AskImage { artifact: string; mediaType: string; name: string; at: number }
const askImageKey = (taskId: string) => `form-ask-image:${taskId}`;
export async function recordAskImage(store: Pick<Store, 'kvGetAsync' | 'kvSet' | 'kvDelete'>, taskId: string, asked: string | undefined, now = Date.now()): Promise<void> {
  const image = (await formMediaOf(store, taskId, asked)).find((copy) => copy.kind === 'image');
  if (image) {
    await store.kvSet(askImageKey(taskId), JSON.stringify({ artifact: image.artifact, mediaType: image.mediaType,
      name: path.posix.basename(image.ref.split(/[?#]/)[0]!) || 'picture', at: now } satisfies AskImage));
  } else if (await store.kvGetAsync(askImageKey(taskId))) await store.kvDelete(askImageKey(taskId));
}
/** How long a notification's picture URL works: an email is often read days later. */
export const ASK_IMAGE_URL_TTL_MS = 7 * 24 * 3600_000;
/** The picture of the question an ask notification is about: only one asked shortly before it (ASK_IMAGE_WINDOW_MS). */
export const ASK_IMAGE_WINDOW_MS = 10 * 60_000;
export async function askImageFor(store: Pick<Store, 'kvGetAsync'>, taskId: string, askedBy: number): Promise<AskImage | undefined> {
  const raw = await store.kvGetAsync(askImageKey(taskId));
  if (!raw) return undefined;
  const image = JSON.parse(raw) as AskImage;
  return image.at <= askedBy + 60_000 && askedBy - image.at <= ASK_IMAGE_WINDOW_MS ? image : undefined;
}

