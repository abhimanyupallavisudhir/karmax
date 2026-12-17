import type { Store } from '../store/db.js';
import {
  FILE_BOOKMARKS_PER_PROJECT_MAX, addFileBookmark, fileBookmark, fileBookmarks, fileHistory, projectActivity, recentFiles, recentKey,
  recordOpen, removeFileBookmark, type FeedCursor, type FileBookmarkRow, type RecentCursor,
} from '../store/file-activity.js';
import { activityActor, type FileActivityRow, type FileActivityVia } from '../domain/file-activity.js';
import { FileAccessError, FileNotFoundError, placeOf, splitPath, type DataPlace, type ProjectFiles, type WritePlaces } from '../world/project-files.js';
import { recordGitLandings, type GitActivityDeps } from '../world/git-file-activity.js';
import { forEachConcurrent } from '../util/async-batch.js';
import { OUTSIDE_SHARE, shareReads, shareReadsData, type ShareRoot } from '../domain/file-shares.js';

/**
 * The Files page's activity, Recent and bookmarks behind the API (wiki
 * planned/files-drive D2, D7, D8; features/project-files § Recent, Bookmarks,
 * Activity). The gateway authorizes the route and says what the caller may
 * read and write (`FilesCaller`); this maps a Files path to the place it lives
 * in (a repository by name, data by attachment id) and back, and never
 * answers about a place the caller may not read: such rows are left out,
 * as if they did not exist.
 */

/** What the caller may do in one project's Files. */
export interface FilesAccess {
  /** repository:read: the project's Files at all (or, with `roots`, the files shared with them). */
  read: boolean;
  /** project:settings:read: its data's contents too. */
  data: boolean;
  /**
   * Someone without repository:read who holds shares (the permission engine's
   * `file-share` rule): only these files and folders, and nothing else of the
   * project — every answer here leaves the rest out, as if it did not exist.
   */
  roots?: ShareRoot[];
}

export interface FilesCaller {
  /** Who they are (an API principal: `user:<id>`, a task's agent…). */
  principal: string;
  access(projectId: string): Promise<FilesAccess>;
  /**
   * May they change files at this place (merge-into its branch; data: project:settings:write)?
   * Someone holding only shares: Can edit on `filesPath`; without one (the whole place), no.
   */
  mayWrite(projectId: string, place: PlaceInfo, filesPath?: string): Promise<boolean>;
}

/** A repository or data resource of a project, as Files lays it out. */
export type PlaceInfo =
  | { kind: 'repository'; place: string; segments: string[]; branch: string; role: 'development' | 'project-wiki' }
  | { kind: 'data'; place: string; segments: string[]; name: string; shape: 'directory' | 'file' };

export type Layout = Extract<WritePlaces, { kind: 'branch' }>;

/** A row of the log as the API answers it: where it is in Files, and who did it in words. */
export interface ActivityView extends Omit<FileActivityRow, 'id'> {
  /** Its Files path now (the place's folder and the path inside it). */
  filesPath: string;
  fromFilesPath?: string;
  actorLabel?: string;
}

export interface RecentView {
  projectId: string;
  /** Its Files path. */
  path: string;
  name: string;
  /** When the caller last opened or changed it. */
  at: number;
  did: 'opened' | 'changed';
  /** Its last change by anyone: when, by whom, its size then. */
  modified?: number;
  by?: string;
  byLabel?: string;
  size?: number;
}

export interface FileBookmarkView {
  kind: 'file';
  projectId: string;
  path: string;
  name: string;
  folder: boolean;
  /** Nothing is at the path any more (deleted, or moved away): the bookmark stays until someone removes it. */
  gone?: true;
  createdBy: string;
  createdByLabel?: string;
  createdAt: number;
  mine?: true;
  /** Its size, for a file still there (data and Git both say it cheaply). */
  size?: number;
}

/** A place of the project as a sync client sees it. */
export interface SyncPlace {
  place: string;
  /** Its Files path ('' = the project's top level). */
  path: string;
  kind: 'data' | 'repository' | 'wiki';
  /** Data: one folder of files, or one file. */
  shape?: 'directory' | 'file';
  /** A repository's branch Files shows. */
  branch?: string;
  /** Data: its current version; `logged` whether the log holds its rows. */
  version?: string;
  logged?: boolean;
  /** May the caller change files there? */
  writable: boolean;
}

/** One row of the log, by Files path. */
export interface SyncChange {
  place: string;
  path: string;
  op: FileActivityRow['op'];
  fromPath?: string;
  kind: FileActivityRow['kind'];
  version: string;
  contentId?: string;
  size?: number;
  at: number;
  actor: string;
  via: FileActivityVia;
  /** Its place in the log's order (a change's answer says its own: `seqs`). */
  seq: number;
}

export interface SyncFeed { cursor: string; more: boolean; places: SyncPlace[]; changes: SyncChange[] }

/** A cursor this server did not give (400), or one past its log (`expired`: 410, list again). */
export class SyncCursorError extends Error {
  constructor(message: string, readonly expired = false) { super(message); }
}

/** `<seq>` or `<seq>.<row id>`: opaque to clients. */
export function formatFeedCursor(cursor: FeedCursor): string { return cursor.id ? `${cursor.seq}.${cursor.id}` : String(cursor.seq); }
export function parseFeedCursor(text: string): FeedCursor | undefined {
  const match = /^(\d{1,15})(?:\.(fa_[0-9a-f]{8,64}))?$/.exec(text);
  return match ? { seq: Number(match[1]), ...(match[2] ? { id: match[2] } : {}) } : undefined;
}

const LAYOUT_MS = 5_000;
/** At most this many bookmarks have their path checked per listing (a gallery shows the first 24). */
const CHECKED_BOOKMARKS = 300;

export class FilesActivity {
  private readonly layouts = new Map<string, { at: number; layout: Promise<Layout> }>();

  constructor(private readonly deps: { store: Store; files: Pick<ProjectFiles, 'writePlaces' | 'stat'>; git?: GitActivityDeps['gitCredential'];
    now?: () => number }) {}

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  /** The project's places in its default view, read at most every few seconds. */
  layout(projectId: string): Promise<Layout> {
    const known = this.layouts.get(projectId);
    if (known && this.now() - known.at < LAYOUT_MS) return known.layout;
    const layout = this.deps.files.writePlaces(projectId, { kind: 'default' }) as Promise<Layout>;
    layout.catch(() => this.layouts.delete(projectId));
    if (this.layouts.size > 500) this.layouts.delete(this.layouts.keys().next().value!);
    this.layouts.set(projectId, { at: this.now(), layout });
    return layout;
  }

  /** Read the project's places anew next time: a change just made one (the top level's data, made by its first file). */
  forgetLayout(projectId: string): void { this.layouts.delete(projectId); }

  /** A Files path's place and the path inside it; undefined outside every place (the project's own root, say). */
  async locate(projectId: string, filesPath: string): Promise<{ info: PlaceInfo; inside: string } | undefined> {
    let segments: string[];
    try { segments = splitPath(filesPath); } catch { throw new FileNotFoundError(`Nothing at ${filesPath}`); }
    const layout = await this.layout(projectId);
    const { mount, checkout } = placeOf(segments, layout.mounts, layout.checkouts);
    if (mount) return { info: dataInfo(mount), inside: segments.slice(mount.segments.length).join('/') };
    if (checkout && segments.length >= checkout.segments.length && segments.length > 0)
      return { info: { kind: 'repository', place: checkout.name, segments: checkout.segments, branch: checkout.branch, role: checkout.role },
        inside: segments.slice(checkout.segments.length).join('/') };
    return undefined;
  }

  /** A place's path in Files now; undefined for a place the project no longer has. */
  async placeInfo(projectId: string, place: string): Promise<PlaceInfo | undefined> {
    const layout = await this.layout(projectId);
    const mount = layout.mounts.find((candidate) => candidate.id === place);
    if (mount) return dataInfo(mount);
    const checkout = layout.checkouts.find((candidate) => candidate.name === place);
    return checkout ? { kind: 'repository', place: checkout.name, segments: checkout.segments, branch: checkout.branch, role: checkout.role } : undefined;
  }

  filesPath(info: PlaceInfo, inside: string): string {
    return [...info.segments, ...(inside ? inside.split('/') : [])].join('/');
  }

  /**
   * May the caller read this place's files (at `inside`, when given)?
   * Repositories: repository:read; data: project:settings:read too. Someone
   * holding only shares: what is shared with them (data only if its sharer
   * could read data); without `inside`, whether any of the place is.
   */
  async readable(caller: FilesCaller, projectId: string, info: PlaceInfo | undefined, inside?: string): Promise<boolean> {
    if (!info) return false;
    const access = await caller.access(projectId);
    if (!access.read) return false;
    if (!access.roots) return info.kind === 'repository' || access.data;
    if (inside === undefined) return access.roots.some((root) => startsWithSegments(root.segments, info.segments) || startsWithSegments(info.segments, root.segments));
    const segments = splitPath(this.filesPath(info, inside));
    return info.kind === 'repository' ? shareReads(access.roots, segments) : shareReadsData(access.roots, segments);
  }

  /** Where `filesPath` lives, for a caller who may read it; else "nothing at" (never "you may not"). */
  async readablePlace(caller: FilesCaller, projectId: string, filesPath: string): Promise<{ info: PlaceInfo; inside: string }> {
    const access = await caller.access(projectId);
    let located: Awaited<ReturnType<FilesActivity['locate']>>;
    try { located = await this.locate(projectId, filesPath); }
    catch (error) { throw access.roots ? new FileNotFoundError(OUTSIDE_SHARE) : error; }
    if (!located || !(await this.readable(caller, projectId, located.info, located.inside)))
      throw new FileNotFoundError(access.roots ? OUTSIDE_SHARE : `Nothing at ${splitPath(filesPath).join('/')}`);
    return located;
  }

  // ── the log ────────────────────────────────────────────────────────────────

  /** Commits Files pushed: each one's own diff, by the caller. */
  async recordCommits(projectId: string, commits: ReadonlyArray<{ repository: string; branch: string; commit: string }>, principal: string, via: FileActivityVia): Promise<void> {
    const actor = activityActor(principal);
    if (!actor || !commits.length || !this.deps.git) return;
    try {
      await recordGitLandings({ store: this.deps.store, gitCredential: this.deps.git },
        { projectId, actor, via, landings: commits.map((commit) => ({ repository: commit.repository, branch: commit.branch, commit: commit.commit })) });
    } catch (error) {
      // The commit stands; its rows are what is lost (stated trade-off).
      console.warn(`[file activity] ${projectId}: could not record ${commits.length} commit(s): ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * The log of a file, a folder (with everything inside it), or the whole
   * project (no path): newest first, only what the caller may read.
   */
  async history(caller: FilesCaller, projectId: string, options: { path?: string; before?: number; limit?: number })
    : Promise<{ activity: ActivityView[]; next?: number }> {
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
    const access = await caller.access(projectId);
    if (!access.read) throw new FileNotFoundError('Nothing here');
    const page = { limit, ...(options.before ? { before: options.before } : {}) };
    let rows: FileActivityRow[];
    let next: number | undefined;
    if (options.path && splitPath(options.path).length) {
      const { info, inside } = await this.readablePlace(caller, projectId, options.path);
      // A file's own history, and a folder's: what happened at it and inside it (moves out too).
      const own = inside ? await fileHistory(this.deps.store.db, projectId, info.place, inside, { ...page, limit: limit + 1 }) : [];
      const within = await projectActivity(this.deps.store.db, projectId, { ...page, limit: limit + 1, place: info.place, folder: inside });
      const merged = new Map<string, FileActivityRow>();
      for (const row of [...own, ...within.rows]) merged.set(row.id, row);
      rows = [...merged.values()].sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1));
      if (rows.length > limit) { rows = rows.slice(0, limit); next = rows.at(-1)!.at; }
      else if (within.next !== undefined) next = within.next;
    } else {
      const answer = await projectActivity(this.deps.store.db, projectId, page);
      rows = answer.rows; next = answer.next;
    }
    const labels = new Labels(this.deps.store);
    const out: ActivityView[] = [];
    for (const row of rows) {
      const info = await this.placeInfo(projectId, row.place);
      const view = await this.shownRow(caller, projectId, info, row);
      if (!view) continue;
      out.push({ ...view, ...await labels.of(row.actor) });
    }
    return { activity: out, ...(next !== undefined ? { next } : {}) };
  }

  /**
   * A row of the log as this caller may see it, or nothing. Someone holding
   * only shares sees what happened inside them: a move across a share's edge
   * shows as the file arriving (an add) or leaving (a delete), never where it
   * came from or went; a data place's id is not given.
   */
  private async shownRow(caller: FilesCaller, projectId: string, info: PlaceInfo | undefined, row: FileActivityRow): Promise<Omit<ActivityView, 'actorLabel'> | undefined> {
    if (!info) return undefined;
    const { id: _id, ...rest } = row;
    const access = await caller.access(projectId);
    if (!access.roots) {
      if (!(await this.readable(caller, projectId, info))) return undefined;
      return { ...rest, filesPath: this.filesPath(info, row.path), ...(row.fromPath !== undefined ? { fromFilesPath: this.filesPath(info, row.fromPath) } : {}) };
    }
    const to = await this.readable(caller, projectId, info, row.path);
    const from = row.fromPath !== undefined && await this.readable(caller, projectId, info, row.fromPath);
    const place = info.kind === 'data' ? '' : row.place;
    const { fromPath: _from, ...plain } = rest;
    if (to && from) return { ...rest, place, filesPath: this.filesPath(info, row.path), fromFilesPath: this.filesPath(info, row.fromPath!) };
    if (to) return { ...plain, place, ...(row.op === 'move' ? { op: 'add' as const } : {}), filesPath: this.filesPath(info, row.path) };
    if (from) return { ...plain, place, op: 'delete', path: row.fromPath!, filesPath: this.filesPath(info, row.fromPath!) };
    return undefined;
  }

  // ── the log read forward, for sync clients ────────────────────────────────

  /**
   * The project's places and the log after `cursor`, oldest first (wiki
   * planned/files-drive § Phase 4 design, P4-2: a sync client applies these
   * instead of re-listing). No cursor: where the log stands now, to start
   * from after a listing. Rows of places the caller may not read are left out
   * (the cursor still passes them); someone holding only shares gets nothing
   * here (sync follows a whole project). `logged`: the data's current version
   * has rows in the log; false means it was made without them (a save the log
   * could not name), and a client re-lists that place.
   */
  async syncFeed(caller: FilesCaller, projectId: string, options: { cursor?: string; limit?: number }): Promise<SyncFeed> {
    const access = await caller.access(projectId);
    if (!access.read || access.roots) throw new FileNotFoundError('Nothing here');
    let cursor: FeedCursor | undefined;
    if (options.cursor !== undefined && options.cursor !== '') {
      cursor = parseFeedCursor(options.cursor);
      if (!cursor) throw new SyncCursorError('cursor is not one this server gave');
    }
    const head = await this.deps.store.fileActivityHead();
    if (cursor && cursor.seq > head) throw new SyncCursorError('This server’s log does not reach that cursor (restored from a backup?): list again and start from a new cursor.', true);
    const layout = await this.layout(projectId);
    const places: SyncPlace[] = [];
    for (const mount of layout.mounts) {
      const info = dataInfo(mount);
      if (!(await this.readable(caller, projectId, info))) continue;
      const version = (await this.deps.store.getResourceAttachment(mount.id))?.currentRevisionId ?? undefined;
      places.push({ place: mount.id, path: mount.segments.join('/'), kind: 'data', shape: mount.shape, writable: await caller.mayWrite(projectId, info),
        ...(version ? { version, logged: (await this.deps.store.fileActivityLogged(projectId, mount.id, [version])).has(version) } : {}) });
    }
    for (const checkout of layout.checkouts) {
      const info: PlaceInfo = { kind: 'repository', place: checkout.name, segments: checkout.segments, branch: checkout.branch, role: checkout.role };
      if (!(await this.readable(caller, projectId, info))) continue;
      places.push({ place: checkout.name, path: checkout.segments.join('/'), kind: checkout.role === 'project-wiki' ? 'wiki' : 'repository',
        branch: checkout.branch, writable: await caller.mayWrite(projectId, info) });
    }
    if (!cursor) return { cursor: formatFeedCursor({ seq: head }), more: false, places, changes: [] };
    const page = await this.deps.store.fileActivityFeed(projectId, cursor, Math.max(1, Math.min(5_000, Math.floor(options.limit ?? 1_000))));
    const changes: SyncChange[] = [];
    for (const row of page.rows) {
      const view = await this.shownRow(caller, projectId, await this.placeInfo(projectId, row.place), row);
      if (!view) continue;
      changes.push({ place: row.place, path: view.filesPath, op: view.op, kind: view.kind, version: view.version, at: view.at, actor: view.actor, via: view.via,
        ...(view.fromFilesPath !== undefined ? { fromPath: view.fromFilesPath } : {}), ...(view.contentId !== undefined ? { contentId: view.contentId } : {}),
        ...(view.size !== undefined ? { size: view.size } : {}), seq: row.seq });
    }
    return { cursor: formatFeedCursor(page.next), more: page.more, places, changes };
  }

  // ── opened files and Recent ────────────────────────────────────────────────

  /** The caller opened a file in Files: Recent shows it. Only files of the default view's places. */
  async opened(caller: FilesCaller, projectId: string, filesPath: string): Promise<void> {
    const actor = activityActor(caller.principal);
    if (!actor) throw new FileAccessError('Only people and tasks have a Recent.');
    const { info, inside } = await this.readablePlace(caller, projectId, filesPath);
    await recordOpen(this.deps.store.db, { personId: actor, projectId, place: info.place, path: inside, at: this.now() });
  }

  /** The caller's Recent across `projectIds` (those they may read), newest first. */
  async recent(caller: FilesCaller, projectIds: readonly string[], options: { after?: string; limit?: number })
    : Promise<{ recent: RecentView[]; next?: string }> {
    const actor = activityActor(caller.principal);
    if (!actor) return { recent: [] };
    const readable = new Set<string>();
    await forEachConcurrent([...projectIds], async (projectId) => { if ((await caller.access(projectId)).read) readable.add(projectId); }, 8);
    const cursor = decodeCursor(options.after);
    const page = await recentFiles(this.deps.store.db, actor, { projects: projectIds.filter((projectId) => readable.has(projectId)), limit: options.limit ?? 20, ...(cursor ? { after: cursor } : {}),
      readable: async (projectId, place, path) => this.readable(caller, projectId, await this.placeInfo(projectId, place),
        (await caller.access(projectId)).roots ? path : undefined) });
    const labels = new Labels(this.deps.store);
    const recent: RecentView[] = [];
    for (const row of page.rows) {
      const info = (await this.placeInfo(row.projectId, row.place))!;
      const path = this.filesPath(info, row.path);
      const by = row.last?.actor;
      recent.push({ projectId: row.projectId, path, name: path.slice(path.lastIndexOf('/') + 1) || info.place, at: row.at, did: row.did,
        ...(row.last ? { modified: row.last.at } : {}), ...(by ? { by, ...await labels.of(by).then((label) => label.actorLabel ? { byLabel: label.actorLabel } : {}) } : {}),
        ...(row.last?.size !== undefined ? { size: row.last.size } : {}) });
    }
    return { recent, ...(page.next ? { next: encodeCursor(page.next) } : {}) };
  }

  // ── bookmarks ──────────────────────────────────────────────────────────────

  /** A project's bookmarked files and folders the caller may read, newest first; each says whether its path still holds something. */
  async bookmarks(caller: FilesCaller, projectId: string, options: { check?: boolean } = {}): Promise<FileBookmarkView[]> {
    const access = await caller.access(projectId);
    if (!access.read) return [];
    const rows = await fileBookmarks(this.deps.store.db, projectId, FILE_BOOKMARKS_PER_PROJECT_MAX);
    const labels = new Labels(this.deps.store);
    const actor = activityActor(caller.principal);
    const views: Array<FileBookmarkView & { checked?: boolean }> = [];
    for (const row of rows) {
      const info = await this.placeInfo(projectId, row.place);
      if (!(await this.readable(caller, projectId, info, access.roots ? row.path : undefined))) continue;
      const path = this.filesPath(info!, row.path);
      views.push({ kind: 'file', projectId, path, name: path.slice(path.lastIndexOf('/') + 1), folder: row.kind === 'folder', createdBy: row.createdBy,
        ...await labels.of(row.createdBy).then((label) => label.actorLabel ? { createdByLabel: label.actorLabel } : {}),
        createdAt: row.createdAt, ...(actor && row.createdBy === actor ? { mine: true as const } : {}) });
    }
    if (options.check !== false) {
      const found = await this.checkBookmarks(caller, views.slice(0, CHECKED_BOOKMARKS));
      found.forEach((state, i) => Object.assign(views[i]!, state));
    }
    return views;
  }

  /**
   * Live, read as Files reads it: whether each bookmark's path still holds
   * what was bookmarked (else gone), and a file's size. One read per
   * bookmark, so callers pass only what they will show. A read that fails
   * otherwise says nothing.
   */
  async checkBookmarks(caller: FilesCaller, marks: ReadonlyArray<{ projectId: string; path: string; folder: boolean }>)
    : Promise<Array<{ gone?: true; size?: number }>> {
    const found: Array<{ gone?: true; size?: number }> = marks.map(() => ({}));
    await forEachConcurrent(marks.map((mark, i) => ({ mark, i })), async ({ mark, i }) => {
      try {
        const access = await caller.access(mark.projectId);
        const data = access.roots ? shareReadsData(access.roots, splitPath(mark.path)) : access.data;
        const node = await this.deps.files.stat(mark.projectId, mark.path, { data, view: { kind: 'default' } });
        if ((node.kind === 'directory') !== mark.folder) found[i] = { gone: true };
        else if (node.size !== undefined && node.kind === 'file') found[i] = { size: node.size };
      } catch (error) { if (error instanceof FileNotFoundError) found[i] = { gone: true }; }
    }, 8);
    return found;
  }

  /** Whether `filesPath` is bookmarked, and whether the caller may change that: for a listing or a file's head. */
  async bookmarkState(caller: FilesCaller, projectId: string, filesPath: string, names?: readonly string[])
    : Promise<{ bookmarked: boolean; mayBookmark: boolean; inside?: string[] }> {
    const located = await this.locate(projectId, filesPath).catch(() => undefined);
    const roots = (await caller.access(projectId)).roots;
    const rows = names?.length ? await fileBookmarks(this.deps.store.db, projectId) : [];
    const inside: string[] = [];
    if (names?.length) {
      // Children of this folder that are bookmarked: their names.
      const wanted = new Set(names);
      const base = splitPath(filesPath).join('/');
      for (const row of rows) {
        const info = await this.placeInfo(projectId, row.place);
        if (!info) continue;
        const path = this.filesPath(info, row.path);
        const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
        const name = path.slice(path.lastIndexOf('/') + 1);
        if (parent === base && wanted.has(name) && (!roots || shareReads(roots, splitPath(path)))) inside.push(name);
      }
    }
    if (!located) return { bookmarked: false, mayBookmark: false, ...(names ? { inside } : {}) };
    const bookmarked = Boolean(await fileBookmark(this.deps.store.db, projectId, located.info.place, located.inside));
    return { bookmarked, mayBookmark: await caller.mayWrite(projectId, located.info, this.filesPath(located.info, located.inside)), ...(names ? { inside } : {}) };
  }

  /**
   * Bookmark a file or folder for everyone in the project (D8): whoever may
   * change files there may. The path must hold something now.
   */
  async bookmark(caller: FilesCaller, projectId: string, filesPath: string): Promise<{ bookmark: FileBookmarkView; created: boolean }> {
    const actor = activityActor(caller.principal);
    if (!actor) throw new FileAccessError('Only people and tasks bookmark.');
    const { info, inside } = await this.readablePlace(caller, projectId, filesPath);
    if (!(await caller.mayWrite(projectId, info, this.filesPath(info, inside)))) throw new FileAccessError(info.kind === 'data'
      ? 'Bookmarking data needs permission to change it (project:settings:write).' : `Bookmarking here needs permission to land work on ${info.branch} (merge-into:${info.branch}).`);
    const access = await caller.access(projectId);
    const node = await this.deps.files.stat(projectId, this.filesPath(info, inside), { data: access.roots ? true : access.data, view: { kind: 'default' } });
    const row: FileBookmarkRow = { projectId, place: info.place, path: inside, kind: node.kind === 'directory' ? 'folder' : 'file', createdBy: actor, createdAt: this.now() };
    const result = await addFileBookmark(this.deps.store.db, row);
    if (result.created) await this.audit(caller, projectId, 'bookmark.added', result.row, this.filesPath(info, inside));
    const path = this.filesPath(info, inside);
    const label = await new Labels(this.deps.store).of(result.row.createdBy);
    return { bookmark: { kind: 'file', projectId, path, name: path.slice(path.lastIndexOf('/') + 1), folder: result.row.kind === 'folder',
      createdBy: result.row.createdBy, ...(label.actorLabel ? { createdByLabel: label.actorLabel } : {}), createdAt: result.row.createdAt,
      ...(result.row.createdBy === actor ? { mine: true as const } : {}) }, created: result.created };
  }

  /** Remove one, whoever added it (it is shared). Gone paths can be removed too. */
  async unbookmark(caller: FilesCaller, projectId: string, filesPath: string): Promise<boolean> {
    const { info, inside } = await this.readablePlace(caller, projectId, filesPath);
    if (!(await caller.mayWrite(projectId, info, this.filesPath(info, inside)))) throw new FileAccessError(info.kind === 'data'
      ? 'Removing a bookmark of data needs permission to change it (project:settings:write).' : `Removing a bookmark here needs permission to land work on ${info.branch} (merge-into:${info.branch}).`);
    const removed = await removeFileBookmark(this.deps.store.db, projectId, info.place, inside);
    if (removed) await this.audit(caller, projectId, 'bookmark.removed', removed, filesPath);
    return Boolean(removed);
  }

  private async audit(caller: FilesCaller, projectId: string, action: string, row: FileBookmarkRow, filesPath: string): Promise<void> {
    await this.deps.store.appendAudit({ principalId: caller.principal, action, scopeKey: `project:${projectId}`,
      detail: { kind: 'file', place: row.place, path: row.path, filesPath, folder: row.kind === 'folder', by: row.createdBy } });
  }
}

const startsWithSegments = (path: readonly string[], prefix: readonly string[]) => prefix.length <= path.length && prefix.every((part, i) => path[i] === part);

function dataInfo(mount: DataPlace): PlaceInfo {
  return { kind: 'data', place: mount.id, segments: mount.segments, name: mount.name, shape: mount.shape };
}

/** Who did something, in words: a person's name, or a task's number (and title). */
export class Labels {
  private readonly known = new Map<string, Promise<{ actorLabel?: string }>>();
  constructor(private readonly store: Store) {}
  of(actor: string): Promise<{ actorLabel?: string }> {
    let label = this.known.get(actor);
    if (!label) {
      label = (async () => {
        if (actor.startsWith('user:')) { const name = await this.store.userDisplayName(actor.slice(5)).catch(() => undefined); return name ? { actorLabel: name } : {}; }
        if (actor.startsWith('link:')) return { actorLabel: 'Upload link' };
        if (actor.startsWith('task:')) {
          const task = await this.store.getTask(actor.slice(5)).catch(() => undefined);
          return task ? { actorLabel: task.num != null ? `#${task.num}` : 'A task' } : {};
        }
        return {};
      })();
      this.known.set(actor, label);
    }
    return label;
  }
}

/** Recent's cursor as the API passes it: opaque, URL-safe. */
export function encodeCursor(cursor: RecentCursor): string {
  return Buffer.from(JSON.stringify([cursor.at, cursor.key])).toString('base64url');
}
export function decodeCursor(value: string | undefined): RecentCursor | undefined {
  if (!value) return undefined;
  try {
    const [at, key] = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    return typeof at === 'number' && Number.isFinite(at) && typeof key === 'string' ? { at, key } : undefined;
  } catch { return undefined; }
}

export { recentKey };
