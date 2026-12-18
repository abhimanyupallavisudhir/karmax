import type { Store } from '../store/db.js';
import { createFileLink, fileLinkAt, fileLinkById, type FileLink, type FileLinkKind } from '../store/file-shares.js';
import type { FilePins, FileKind } from '../world/project-files.js';
import { sharingPolicy } from './conversation-sharing.js';
import { DEFAULT_SITE_NAME, wordmarkHtml } from '../domain/brand.js';
import { FeatureOffError } from '../platform/errors.js';
import type { ShareCreators } from '../platform/file-share-creators.js';

/**
 * Public links to a file or folder of a project's Files (wiki
 * features/project-files § Sharing; planned/files-drive D11), kept in
 * `file_links` (src/store/file-shares.ts), one per path and kind:
 *
 * - **Latest**: what is at the path now, every time it is opened.
 * - **Snapshot**: what was there when it was made — each repository's commit
 *   and each data resource's version pinned — so later changes never reach it.
 * - **Upload only**: a drop box for a data folder: files can be added, nothing
 *   of what is there is shown.
 *
 * Each may expire (decided when opened: nothing has to run). Every kind
 * answers only while the organization and project allow public links (the
 * same setting as shared conversations), and is gone with the project.
 */
export type { FileLink, FileLinkKind } from '../store/file-shares.js';

/** A link as the share dialog and the API show it. */
export function fileLinkView(link: FileLink, now = Date.now()) {
  return { kind: link.kind, path: link.path, url: `/share/files/${link.id}`, createdAt: link.createdAt,
    ...(link.expiresAt !== undefined ? { expiresAt: link.expiresAt } : {}), ...(link.expiresAt !== undefined && link.expiresAt <= now ? { expired: true as const } : {}) };
}

/** A file link refused because its organization or project switched public links off. */
export const FILE_LINKS_OFF = 'Public links are turned off in organization or project settings';

/** The path's link of `kind`, made now unless one exists (a snapshot pins what is there first). */
export async function createFileLinkFor(store: Store, input: { projectId: string; path: string; kind: FileLinkKind; createdBy?: string; expiresAt?: number;
  data: boolean; read: () => Promise<{ pins?: FilePins; kind: FileKind }> }): Promise<{ link: FileLink; created: boolean }> {
  if (!(await sharingPolicy(store, input.projectId)).effective) throw new FeatureOffError(FILE_LINKS_OFF);
  const existing = await fileLinkAt(store.db, input.projectId, input.path, input.kind);
  if (existing) return { link: existing, created: false };
  // Read the versions outside the transaction: it may fetch from GitHub.
  const { pins, kind } = await input.read();
  return createFileLink(store.db, { projectId: input.projectId, path: input.path, kind: input.kind, nodeKind: kind, ...(pins ? { pins } : {}),
    data: input.data, ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}), ...(input.createdBy ? { createdBy: input.createdBy } : {}),
    createdAt: Date.now() });
}

/** A Latest link that can't be followed to its file now: answer 503, try again (never the file at its old path). */
export class LinkUnavailable extends Error {
  constructor() { super('This link can’t be opened right now: try again in a moment.'); this.name = 'LinkUnavailable'; }
}

/**
 * A link anyone may use now, or nothing (unknown, revoked, expired, sharing
 * turned off, project gone, or — given `creators` — its creator no longer
 * holds what it passes on: review 4a, src/platform/file-share-creators.ts). A
 * Latest or Snapshot link needs its creator to read the project; one who reads
 * Git but no longer data gets the link with `data` off, so the data inside is
 * as nothing. An Upload-only link needs its creator to still write the
 * project's data (`project:settings:write`, what making it asked): the guest
 * writes with their authority, on every request of an upload (CEO's re-review
 * of #1368, item 1). A Latest link whose file can't be followed now throws
 * `LinkUnavailable` (a 503 to try again: never a possibly wrong file), unless
 * its creator no longer opens it (reads nothing, or a data path without data),
 * when it is nothing as before.
 */
export async function publicFileLink(store: Store, id: string, now = Date.now(), options: { creators?: ShareCreators;
  /** Where a Latest link's file is now, or nothing (gone, or not known now): src/platform/file-link-follow.ts. */
  follow?: (link: FileLink) => Promise<string | undefined> } = {}): Promise<FileLink | undefined> {
  const found = await fileLinkById(store.db, id);
  if (!found || (found.expiresAt !== undefined && found.expiresAt <= now)) return;
  if (!(await store.getProject(found.projectId))) return;
  try { if (!(await sharingPolicy(store, found.projectId)).effective) return; } catch { return; }
  let link = found;
  if (options.follow && link.kind === 'latest') {
    let path: string | undefined;
    try { path = await options.follow(link); }
    catch {
      // Not known now. Only a link its creator still opens says so (try again); any other is as one that doesn't exist:
      // judged at the link's path, so a data link whose creator reads Git but no longer data is nothing too.
      if (options.creators && !(await options.creators.opens(link.createdBy, link.projectId, link.path)).read) return;
      throw new LinkUnavailable();
    }
    if (path === undefined) return;
    link = { ...link, path };
  }
  if (!options.creators) return link;
  if (link.kind === 'upload') return (await options.creators.reach(link.createdBy, link.projectId)).write ? link : undefined;
  const reach = await options.creators.opens(link.createdBy, link.projectId, link.path);
  if (!reach.read) return;
  return reach.data ? link : { ...link, data: false };
}

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** The public page's shell; web/shared-files.js draws the snapshot into it. */
export function publicFilesHtml(share: Pick<FileLink, 'id' | 'path' | 'kind' | 'nodeKind' | 'createdAt'> | undefined,
  options: { siteName?: string; signedIn?: boolean; skin?: string; unavailable?: boolean } = {}): string {
  const name = escape(options.siteName ?? DEFAULT_SITE_NAME);
  const name0 = share ? share.path.split('/').filter(Boolean).pop() || 'Files' : '';
  const title = share ? escape(share.kind === 'upload' ? `Upload to ${name0}` : name0) : 'Link unavailable';
  return `<!doctype html>
<html lang="en"${options.skin === 'classic' ? ' data-skin="classic"' : ''}><head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex,nofollow"><title>${title} · ${name}</title>
  <link rel="icon" href="/brand/icon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/styles.css"><link rel="stylesheet" href="/shared-conversation.css">
  <script defer src="/markdown.js"></script><script defer src="/file-view.js"></script><script defer src="/resumable-upload.js"></script><script defer src="/shared-files.js"></script>
</head><body class="shared-page shared-files-page">
  <header class="topbar shared-topbar">
    <a class="brand" href="/" aria-label="${name} home"><img class="mark" src="/brand/icon-192.png" alt=""><span>${wordmarkHtml(options.siteName ?? DEFAULT_SITE_NAME)}</span></a>
    <span class="spacer"></span>
    <nav aria-label="Main navigation">${options.signedIn
      ? '<a class="btn sm" href="/">Open workspace</a>'
      : `<a class="shared-home" href="/">Home</a><a class="btn sm" href="/login">Sign in</a><a class="btn sm primary" href="/signup">Join ${name}</a>`}</nav>
  </header>
  <main class="shared-main shared-files-main">${share ? `
    <div id="shared-files" data-share="${escape(share.id)}" data-kind="${escape(share.nodeKind)}" data-link="${escape(share.kind)}" data-root="${escape(name0)}"
      data-created="${new Date(share.createdAt).toISOString()}"></div>` : `
    <section class="shared-unavailable"><div class="shared-eyebrow">Shared files</div>
      <h1>Link unavailable</h1><p>${options.unavailable ? 'This link can’t be opened right now. Try again in a moment.' : 'This link may have expired, been revoked, or sharing turned off.'}</p>
      <a class="btn" href="/">Go to homepage</a>
    </section>`}
  </main>
</body></html>`;
}
