import path from 'node:path';
import type { Store } from '../store/db.js';
import { ARTIFACT_MIME } from '../store/artifact-mime.js';
import { reviewTargetKey } from '../store/review-artifacts.js';
import { worldFilesPath, type ProjectFiles } from '../world/project-files.js';
import { bookmarkExcerpt } from '../domain/bookmarks.js';
import type { WorldHandle } from '../world/types.js';
import type { FileBookmarkView } from './files-activity.js';

/**
 * The artifact gallery (wiki features/project-files): every file a task's
 * Review ever attached that nothing has superseded, as a place in the
 * project's Files. A file is its path there, so a later attachment of the
 * same path, by this task or any other, replaces it. Unfinished tasks show
 * what they attach now; finished (done) ones what they left, and cancelled or
 * failed ones nothing. A finished task's file in a repository is shown as
 * the repository has it now (its latest version), and not at all once it
 * was deleted from there; a file that never reached a repository (an
 * ignored screenshot, a report outside every checkout) is shown as saved.
 */

export interface GalleryArtifact {
  projectId: string;
  /** Where it sits in the project's Files (its identity in the gallery). */
  path: string;
  name: string;
  /** The Review action's label. */
  label: string;
  taskId: string;
  num?: number;
  title: string;
  /** Whether the task that attached it is still underway, or done. */
  state: 'active' | 'done';
  /** Where its bytes come from: the task's Review action (`index`; its saved
   * copy, else its world), or the repository's current file at `path`. */
  source: 'review' | 'repository';
  index?: number;
  /** The Review action's target, which opens it whatever its index is by then. */
  target?: string;
  /** Its saved copy's id, when it has one. */
  artifact?: string;
  /** When it was attached. */
  at: number;
  bytes?: number;
  mediaType: string;
}

/**
 * A bookmarked message (wiki features/bookmarks): every message someone
 * pinned in a task's conversation, beside the files. Its identity is its task
 * and message; removing the bookmark removes it. Unlike a file, nothing
 * supersedes it and its task's outcome does not hide it: someone chose to keep it.
 */
export interface GalleryMessage {
  kind: 'message';
  projectId: string;
  taskId: string;
  num?: number;
  /** The attempt it was said in, when that is not its task's principal one. */
  attempt?: number;
  title: string;
  state: 'active' | 'done';
  role: string;
  messageId: string;
  messageRole: 'user' | 'agent' | 'system';
  author?: string;
  authorLabel: string;
  excerpt: string;
  /** When the message was written. */
  written: number;
  createdByLabel?: string;
  /** When it was bookmarked: the gallery's order, as a file's attachment. */
  at: number;
}

/**
 * A bookmarked file or folder (wiki planned/files-drive D8): shared with the
 * project like a bookmarked message, and live — it is what its path holds now,
 * or `gone` once nothing is there. Its viewer reads it as Files does.
 */
export interface GalleryFile {
  kind: 'file';
  projectId: string;
  path: string;
  name: string;
  label: string;
  folder: boolean;
  gone?: true;
  /** Read as Files reads it (files/raw), like a repository's file. */
  source: 'repository';
  mediaType: string;
  bytes?: number;
  createdBy: string;
  createdByLabel?: string;
  /** When it was bookmarked: the gallery's order. */
  at: number;
}

export type GalleryEntry = GalleryArtifact | GalleryMessage | GalleryFile;

/** How many tiles the gallery shows before "Show all" (web/app.js ARTIFACT_GALLERY_FIRST). */
export const GALLERY_FIRST_PAGE = 24;

/**
 * The bookmarked files and folders a gallery's first page shows, under All
 * and under Bookmarked: the only ones worth reading live (gone, size), so a
 * gallery's cost follows its page, not how many bookmarks there are.
 * `entries` are newest first and only what the reader may see.
 */
export function shownFileBookmarks(entries: readonly GalleryEntry[], first = GALLERY_FIRST_PAGE): GalleryFile[] {
  const kindOf = (entry: GalleryEntry) => ('kind' in entry ? entry.kind : 'artifact');
  const shown = new Set<GalleryFile>();
  for (const entry of entries.slice(0, first)) if (kindOf(entry) === 'file') shown.add(entry as GalleryFile);
  let bookmarked = 0;
  for (const entry of entries) {
    if (bookmarked >= first) break;
    if (kindOf(entry) === 'artifact') continue;
    bookmarked++;
    if (kindOf(entry) === 'file') shown.add(entry as GalleryFile);
  }
  return [...shown];
}

/** A project's bookmarked files and folders as gallery entries (FilesActivity.bookmarks says what the reader may see). */
export function projectFileBookmarkGallery(bookmarks: ReadonlyArray<FileBookmarkView>): GalleryFile[] {
  return bookmarks.map((bookmark) => ({ kind: 'file' as const, projectId: bookmark.projectId, path: bookmark.path, name: bookmark.name, label: bookmark.name,
    folder: bookmark.folder, ...(bookmark.gone ? { gone: true as const } : {}), source: 'repository' as const,
    mediaType: bookmark.folder ? 'inode/directory' : mediaTypeOf(bookmark.name), ...(bookmark.size !== undefined ? { bytes: bookmark.size } : {}),
    createdBy: bookmark.createdBy, ...(bookmark.createdByLabel ? { createdByLabel: bookmark.createdByLabel } : {}), at: bookmark.createdAt }));
}

export interface GalleryDeps {
  store: Store;
  /** Repositories tasks start from; without it every finished file shows as saved. */
  files?: Pick<ProjectFiles, 'repositoryPresence'>;
}

const EXTERNAL = /^https?:\/\//i;

/** One project's gallery, newest first. `repository`: the caller may read the
 * project's repositories (else a finished file shows as its saved copy). */
export async function projectArtifactGallery(deps: GalleryDeps, projectId: string, options: { repository: boolean }): Promise<GalleryArtifact[]> {
  const { store } = deps;
  const tasks = await store.reviewAttachmentTasks(projectId);
  if (!tasks.length) return [];
  const { artifacts, indexes } = await store.reviewArtifactsOf(projectId, tasks.map((task) => task.id));
  const now = Date.now();
  const latest = new Map<string, GalleryArtifact & { saved: boolean }>();
  for (const task of tasks) {
    const status = task.status ?? 'active';
    if (status === 'cancelled' || status === 'failed' || task.stage === 'cancelled' || task.stage === 'failed') continue;
    const state = status === 'done' ? 'done' : 'active';
    const index = indexes.get(task.id) ?? {};
    let handle = task.world as WorldHandle | undefined;
    if (!handle?.root) handle = (await store.currentWorld(task.id)) as WorldHandle | undefined;
    task.actions.forEach((action, i) => {
      const target = typeof action?.target === 'string' ? action.target : '';
      if (action?.kind !== 'open' || !target || EXTERNAL.test(target)) return;
      let where: string;
      try { where = worldFilesPath(handle, target); } catch { return; }
      if (!where) return;
      const saved = artifacts.get(index[reviewTargetKey(target)] ?? '');
      const usable = saved && saved.taskId === task.id && (saved.expiresAt == null || saved.expiresAt > now) ? saved : undefined;
      const name = usable?.name ?? path.posix.basename(where);
      const at = usable?.createdAt ?? task.statusChangedAt ?? task.createdAt;
      const previous = latest.get(where);
      if (previous && previous.at >= at) return;
      latest.set(where, { projectId, path: where, name, label: String(action.label || name), taskId: task.id,
        ...(task.num != null ? { num: task.num } : {}), title: task.title, state, source: 'review', index: i, target, at,
        ...(usable ? { bytes: usable.bytes, artifact: usable.id } : {}), mediaType: usable?.mediaType ?? mediaTypeOf(name), saved: !!usable });
    });
  }
  // A finished task's file: the repository's latest, unless deleted there; else its saved copy.
  const finished = [...latest.values()].filter((item) => item.state === 'done');
  const presence = finished.length && deps.files
    ? await deps.files.repositoryPresence(projectId, finished.map((item) => item.path)).catch(() => new Map())
    : new Map();
  const out: GalleryArtifact[] = [];
  for (const { saved, ...item } of latest.values()) {
    if (item.state === 'done') {
      const there = presence.get(item.path);
      if (there?.state === 'deleted') continue;
      if (there?.state === 'present' && options.repository) {
        const { index: _index, target: _target, artifact: _artifact, ...rest } = item;
        out.push({ ...rest, source: 'repository', ...(there.size !== undefined ? { bytes: there.size } : {}) });
        continue;
      }
      // Its world is gone: only a saved copy can still be opened.
      if (!saved) continue;
    }
    out.push(item);
  }
  return out.sort((a, b) => b.at - a.at || a.path.localeCompare(b.path));
}

function mediaTypeOf(name: string): string {
  return ARTIFACT_MIME[path.extname(name).toLowerCase()] ?? 'application/octet-stream';
}

/** One project's bookmarked messages, newest bookmark first (KarmaxApi checks the reader may read its tasks). */
export async function projectBookmarkGallery(store: Pick<Store, 'projectBookmarks' | 'userDisplayName'>, projectId: string): Promise<GalleryMessage[]> {
  const rows = await store.projectBookmarks(projectId);
  const names = new Map<string, string | undefined>();
  const label = async (actor: string) => {
    if (!actor.startsWith('user:')) return actor === 'agent' ? 'Agent' : undefined;
    if (!names.has(actor)) names.set(actor, await store.userDisplayName(actor.slice(5)).catch(() => undefined));
    return names.get(actor);
  };
  return Promise.all(rows.map(async (row) => {
    const createdByLabel = await label(row.createdBy);
    return { kind: 'message' as const, projectId, taskId: row.taskId, ...(row.num != null ? { num: row.num } : {}), ...(row.attempt ? { attempt: row.attempt } : {}),
      title: row.title, state: ['done', 'failed', 'cancelled'].includes(row.status ?? '') ? 'done' as const : 'active' as const,
      role: row.role, messageId: row.messageId, messageRole: row.messageRole, ...(row.author ? { author: row.author } : {}), authorLabel: row.authorLabel,
      excerpt: bookmarkExcerpt(row.text), written: row.messageTs, ...(createdByLabel ? { createdByLabel } : {}), at: row.createdAt };
  }));
}
