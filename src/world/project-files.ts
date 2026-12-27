import { isHostedRepository, repositoryBrokerCredentials } from './hosted-git.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import type { Store } from '../store/db.js';
import type { WorldCheckpoint } from '../domain/types.js';
import type { WorkspaceManifest, WorkspaceService } from './workspace.js';
import type { ProjectResourceService } from './resources.js';
import type { GitBrokerCredential } from './git-broker.js';
import type { ManifestEntry } from './checkpoint-chunks.js';
import type { World, WorldHandle } from './types.js';
import { isRemoteWorldKind, worldRepos, worldRepoSource, worldWorkingDirectory } from './types.js';
import { EMPTY_TREE, holdMirror, isPersistentMirror, MirroredCommitMissing, readMirrored, UnbornBranch } from './git-mirror.js';
import { catBlob, git, gitWithInput } from './git.js';
import { materializeGitCredential } from './git-credential.js';
import { sameRepository } from './repository-identity.js';
import { RESTIC_ENGINE, ROOT_PART, storedRef, type Repository as ResticRepository, type SnapshotEntry } from './restic-engine.js';
import { HIDDEN_TASK_FILE_RULES, hiddenTaskFile } from '../domain/task-files.js';
import { GIT_TIMES, type GitTimes } from './git-times.js';

/**
 * The project as a file tree (wiki features/project-files): the layout a
 * task's world has and `tavya clone` assembles (WorkspaceService): a folder per
 * repository, the project wiki, and each data resource where it is mounted,
 * over whatever the repository has there. Paths are relative to that root,
 * `/`-separated, as in the address bar.
 *
 * What it shows (`FileView`): the branches tasks start from (default), another
 * branch of each repository, or a task's world. A task's world is read live
 * while it runs, and otherwise from its last save (each checkout's commit plus
 * the uncommitted files its checkpoint holds, and the data it had), so looking
 * never wakes a sandbox. Everything else is read on the host: Git from the
 * broker's mirror cache, data with restic. Nothing here writes: changes go
 * through ProjectFileChanges (project-file-changes.ts), to `writePlaces`.
 */

export type FileKind = 'directory' | 'file' | 'symlink' | 'submodule';

export interface FileEntry {
  name: string;
  kind: FileKind;
  size?: number;
  /** When it last changed (epoch ms), where that is known: Git, the last
   * commit that touched it; data, its tree node's mtime (a data mount, when
   * its version was made); a live world, its mtime. */
  modified?: number;
  /** What mounts here: a repository's checkout, the project wiki, or a data resource. */
  mount?: 'repository' | 'wiki' | 'data';
  /** A file's version, only when asked (`versions=1`, pageListing): as Files gives the file itself. */
  version?: string;
}

/** Each listed file's content — a data file's content identity, a Git file's blob id — kept beside its entry and out of
 * every answer (JSON never sees it): what derived files (thumbnails, previews) are keyed by. */
export const entryContent = new WeakMap<FileEntry, { kind: 'data' | 'git'; id: string }>();

/** The most entries one listing page holds (`limit`). */
export const LISTING_PAGE_MAX = 10_000;

/** How a sync client reads a folder (wiki planned/files-drive § Phase 4 design, P4-2): `versions` adds each file's
 * version (its content identity: a data file's content id, a Git file's blob id); `limit` pages the entries by
 * name in code-point order (UTF-8 byte order, as Rust, Swift and restic sort; stable whatever the locale), `after` the
 * last name of the page before. A read `after` a name is a page too: at most {@link LISTING_PAGE_MAX} entries. */
export interface ListingPage { versions?: boolean; limit?: number; after?: string }

/** `?versions=1&limit=&after=` as a ListingPage, or why not. */
export function listingPageOf(params: URLSearchParams): ListingPage | { error: string } {
  const page: ListingPage = {};
  if (params.get('versions') === '1') page.versions = true;
  if (params.has('limit')) {
    const limit = Number(params.get('limit'));
    if (!Number.isInteger(limit) || limit < 1 || limit > LISTING_PAGE_MAX) return { error: `limit must be a whole number from 1 to ${LISTING_PAGE_MAX}` };
    page.limit = limit;
  }
  if (params.has('after')) {
    page.after = params.get('after')!;
    page.limit ??= LISTING_PAGE_MAX;
  }
  return page;
}

/** Names in code-point order (UTF-8 byte order: what Rust, Swift and restic sort by), not JavaScript's UTF-16 order,
 * which puts U+10000 and above before U+E000–U+FFFF. */
export function codePointOrder(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length) {
    const x = a.codePointAt(i)!, y = b.codePointAt(i)!;
    if (x !== y) return x - y;
    i += x > 0xffff ? 2 : 1;
  }
  return (a.length - i) - (b.length - i);
}

/** What one page of a folder needs from its entries (already in code-point order): those after `after`, at most one
 * more than `limit` (so the page knows more remain); a binary search, so a page of a 100k folder reads its page only. */
export function treePage<E extends { name: string }>(sorted: readonly E[], page: Pick<ListingPage, 'after' | 'limit'>): E[] {
  let low = 0;
  if (page.after !== undefined) {
    let high = sorted.length;
    while (low < high) { const mid = (low + high) >>> 1; if (codePointOrder(sorted[mid]!.name, page.after) <= 0) low = mid + 1; else high = mid; }
  }
  return sorted.slice(low, page.limit === undefined ? undefined : low + page.limit + 1);
}

/** A tree's entries in code-point order, sorted once per tree (trees are cached and never change). */
const sortedTrees = new WeakMap<readonly SnapshotEntry[], SnapshotEntry[]>();
function inCodePointOrder(tree: readonly SnapshotEntry[]): SnapshotEntry[] {
  let sorted = sortedTrees.get(tree);
  if (!sorted) { sorted = [...tree].sort((a, b) => codePointOrder(a.name, b.name)); sortedTrees.set(tree, sorted); }
  return sorted;
}

/** A directory's entries as `page` asks: unchanged without it; with `limit`, one page and `next` while more remain. */
export function pageListing<T extends FileNode>(node: T, page: ListingPage): T & { next?: string } {
  if (node.kind !== 'directory' || !node.entries || (!page.versions && page.limit === undefined && page.after === undefined)) return node;
  let entries = node.entries;
  let next: string | undefined;
  if (page.limit !== undefined || page.after !== undefined) {
    const after = page.after;
    entries = [...entries].sort((a, b) => codePointOrder(a.name, b.name)).filter((entry) => after === undefined || codePointOrder(entry.name, after) > 0);
    if (page.limit !== undefined && entries.length > page.limit) { entries = entries.slice(0, page.limit); next = entries.at(-1)!.name; }
  }
  if (page.versions) entries = entries.map((entry) => {
    const content = entryContent.get(entry);
    if (!content || entry.kind !== 'file') return entry;
    const versioned = { ...entry, version: content.id };
    entryContent.set(versioned, content);
    return versioned;
  });
  return { ...node, entries, ...(next !== undefined ? { next } : {}) };
}

/** Where a path's content comes from. */
export type FileSource =
  | { kind: 'project' }
  | { kind: 'repository'; name: string; role: 'development' | 'project-wiki'; branch: string; commit: string; changed?: true }
  | { kind: 'data'; id: string; name: string; revisionId?: string; access: 'read' | 'write' }
  | { kind: 'world' };

/** What a node was read from: a branch, or a task's world live or as last saved. */
export type FileViewInfo =
  | { kind: 'branch'; name: string }
  | { kind: 'task'; id: string; num?: number; title: string; mode: 'live' | 'saved' | 'published'; savedAt?: number };

export interface FileNode {
  path: string;
  kind: FileKind;
  source: FileSource;
  /** A directory's entries, folders first, then by name. */
  entries?: FileEntry[];
  size?: number;
  /** A symlink's target, as written; a submodule's commit. */
  target?: string;
  /** A file's last change (epoch ms), where known cheaply: data, its tree node's mtime; Git, the last commit touching it (the folder's dates, cached by tree). */
  modified?: number;
  /** Changes whenever the content does (an ETag). */
  version?: string;
  view?: FileViewInfo;
  /** Entries a live directory leaves out: tavya's and Git's folders, secrets, and (`hideIgnored`) what Git ignores. */
  hidden?: number;
  /** A Git folder whose dates are still being found (its history is long): ask again for the rest. */
  modifiedPending?: true;
}

/** A snapshot of the tree (a public link): the commit of each repository it
 * spans, by its SSH URL, and the version of each data resource (null: none
 * yet). Repositories and data it does not name are not part of it. */
export interface FilePins { repositories: Record<string, string>; data: Record<string, string | null> }

export type FileView = { kind: 'default' } | { kind: 'branch'; name: string } | { kind: 'task'; taskId: string };

export interface FileReadOptions {
  data: boolean; pins?: FilePins; view?: FileView;
  /** A task's live world: leave out what its repositories' Git ignores (saved states never hold it). */
  hideIgnored?: boolean;
  /** A task's world: its last save even while it runs (a live read failed: it parked meanwhile). */
  saved?: boolean;
  /** Only this page of a data folder is needed (pageListing still pages the result): a big folder's other entries
   * are never built. */
  page?: ListingPage;
}

/** Where a view's changes go: a task's world, or each repository's branch
 * (data mounted there is read-only). */
export type WritePlaces =
  | { kind: 'world'; taskId: string; handle: WorldHandle; hidden: (rel: string) => boolean }
  | { kind: 'branch'; checkouts: Array<{ name: string; segments: string[]; role: 'development' | 'project-wiki'; sshUrl: string; branch: string }>;
    mounts: DataPlace[] };

/** A data resource where it is mounted: a folder of files, or one file. */
export interface DataPlace { segments: string[]; id: string; name: string; shape: 'directory' | 'file' }

/** What a search looks for, and its bounds (TASK_FILE_LIMITS). */
export interface FileSearchOptions extends FileReadOptions {
  pattern: { source: string; flags: string };
  limits: { matches: number; files: number; fileBytes: number; bytes: number; lineChars: number };
}

export interface FileSearchResult {
  path: string;
  matches: Array<{ path: string; line: number; text: string }>;
  /** Files searched. */
  files: number;
  /** Files left out as secrets. */
  hidden: number;
  skipped: { large?: number; binary?: number; data?: string[] };
  truncated?: true;
  view?: FileViewInfo;
}

export interface OpenedFile { node: FileNode; size: number; stream: Readable; done: Promise<void>; stop: () => void;
  /** Bytes `start`..`end` (inclusive) alone, without reading what is before
   * them: data files read natively (a seek in a video, a PDF's range loading). */
  range?: (start: number, end: number) => Promise<{ stream: Readable; done: Promise<void>; stop: () => void }>;
  /** A data file read natively: the repository holding it and its content blobs (what derived files' cleanup checks after a prune). */
  holder?: { repository: string; content: readonly string[] } }

/** Where a path stands in its repository's branch tasks start from (`repositoryPresence`). */
export type RepositoryPresence = { state: 'present'; size?: number } | { state: 'deleted' | 'untracked' };

/** One commit of a Git file's history (ProjectFiles.gitHistory). */
export interface GitFileVersion { commit: string; at: number; author: string; email: string; subject: string;
  /** The file's path inside the repository at that commit. */
  path: string; blob?: string; size?: number }

/** `git log --follow --raw -z` with gitHistory's format: one entry per commit, the file's path and blob after it (none: deleted there). */
export function parseFileLog(stdout: string): GitFileVersion[] {
  const out: GitFileVersion[] = [];
  for (const record of stdout.split('\x1e')) {
    if (!record) continue;
    const end = record.indexOf('\0');
    const [commit, at, author, email, ...subject] = (end < 0 ? record : record.slice(0, end)).split('\x1f');
    if (!commit || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(commit)) continue;
    const fields = end < 0 ? [] : record.slice(end + 1).replace(/^\n/, '').split('\0');
    let path = '', blob: string | undefined;
    for (let i = 0; i < fields.length;) {
      const meta = fields[i++]!;
      if (!meta.startsWith(':')) continue;
      const [, newMode, , newId, status] = meta.slice(1).split(' ');
      const first = fields[i++] ?? '';
      const second = status?.startsWith('R') || status?.startsWith('C') ? fields[i++] ?? '' : undefined;
      path = second ?? first;
      blob = status?.startsWith('D') || !newId || /^0+$/.test(newId) || newMode === '160000' ? undefined : newId;
    }
    out.push({ commit, at: Number(at) * 1000, author: author ?? '', email: email ?? '', subject: subject.join('\x1f'), path, ...(blob ? { blob } : {}) });
  }
  return out;
}

export class FileNotFoundError extends Error {}
export class FileAccessError extends Error {}
/** A folder holds more files than one pin keeps offline. */
export class ManifestTooLargeError extends Error {
  constructor(readonly limit: number) { super(`Too many files to keep offline: more than ${limit.toLocaleString('en')} in this folder.`); }
}

/** One file a pin keeps on a device, relative to the pinned place ('' = the place is this file).
 * `data`: from a data resource (its version is a content identity, not a Git blob id). */
export interface ManifestFile { path: string; size: number; version: string; data?: true }
/** Every file under a place, and its revision (`ProjectFiles.manifest`). */
export interface FileManifest { path: string; kind: 'file' | 'directory'; revision: string; files: ManifestFile[]; bytes: number }
/** What a pinned place is now (`ProjectFiles.revision`): a file's version, or a folder's revision. */
export interface PlaceRevision { kind: 'file' | 'directory'; revision: string; size?: number }
/** Where a place's offline copy comes from: the default branches or another branch (never a task's world). */
export interface OfflineReadOptions { data: boolean; view?: FileView; maxFiles?: number }

/** A task's saved uncommitted files: the reader WorldCheckpointService gives. */
export interface SavedCheckpointFiles {
  savedFiles(checkpoint: WorldCheckpoint): Promise<{ files: ManifestEntry[]; read(entry: ManifestEntry): AsyncIterable<Buffer> }>;
}

export interface ProjectFilesDeps {
  store: Store;
  workspaces: Pick<WorkspaceService, 'project'>;
  resources?: ProjectResourceService;
  /** The credential the host reads a project repository with. */
  gitCredential: (projectId: string, sshUrl: string) => Promise<GitBrokerCredential>;
  /** Saved task worlds; without it a task shows its branch on GitHub. */
  checkpoints?: SavedCheckpointFiles;
  /** A running task world, borrowed (never resumed from a park); released after. */
  openWorld?: (taskId: string, handle: WorldHandle) => Promise<{ world: World; release(): Promise<void> }>;
  /** When Git entries last changed (default: the process's shared cache). */
  gitTimes?: GitTimes;
}

/** The credential the host reads a project's repository (or its wiki) with:
 * tavya's own for a repository it hosts, else the organization's GitHub App;
 * hosted refuses without it; a self-host reads
 * with the host's own Git setup, as its worlds are provisioned. */
export function projectRepositoryCredential(store: Store, options: { hosted?: boolean;
  githubApp?: { brokerCredentials(repository: import('../domain/types.js').Repository): Promise<GitBrokerCredential> } }) {
  return async (projectId: string, sshUrl: string): Promise<GitBrokerCredential> => {
    const repositories = [...(await store.listProjectRepositories(projectId)).map((linked) => linked.repository),
      ...[(await store.projectWiki(projectId))?.repository].filter((wiki): wiki is NonNullable<typeof wiki> => Boolean(wiki))];
    const repository = repositories.find((candidate) => safeSame(candidate.sshUrl, sshUrl));
    if (repository && (isHostedRepository(repository) || (options.githubApp && repository.gitConnectionId)))
      return repositoryBrokerCredentials(repository, options.githubApp);
    if (options.hosted) throw new Error('Connect GitHub in organization settings, then try again.');
    return {};
  };
}

/** How long a branch tip origin advertised is trusted before asking again. */
const TIP_MAX_AGE_MS = 30_000;
/** At most this many files are kept offline under one pin (a folder's manifest). */
export const MANIFEST_MAX_FILES = 20_000;
/** How many of a data resource's versions are searched for an offline edit's base. */
const VERSION_SEARCH = 100;
/** restic runs at once while a manifest walks a data folder's trees. */
const TREE_READS = 4;
/** A live file larger than this is not read through a provider that cannot stream. */
const LIVE_UNSTREAMED_MAX = 100 * 1024 * 1024;
/** What a live world never shows: tavya's own state (tokens, jobs) and Git internals. */
const HIDDEN_NAMES = new Set(['.karmax-injection', '.git']);

type Mount = WorkspaceManifest['resources'][number] & { segments: string[] };

/** A task's saved changes on top of one checkout's commit (or the world root). */
interface Overlay { files: Map<string, ManifestEntry>; read(entry: ManifestEntry): AsyncIterable<Buffer> }

interface Checkout {
  name: string;
  /** Where it sits; [] = the root itself. */
  segments: string[];
  role: 'development' | 'project-wiki';
  sshUrl: string;
  branch: string;
  /** Read instead when `branch` is not on origin (a branch view, an unpublished task). */
  fallbackBranch?: string;
  commit?: string;
  overlay?: Overlay;
}

interface Layout { checkouts: Checkout[]; mounts: Mount[]; rootOverlay?: Overlay; view?: FileViewInfo }

interface Located { stat: () => Promise<FileNode>; open: <T>(consume: (file: OpenedFile) => Promise<T>) => Promise<T> }

export class ProjectFiles {
  private readonly saved = new Map<string, Promise<{ files: ManifestEntry[]; read(entry: ManifestEntry): AsyncIterable<Buffer> }>>();

  constructor(private readonly deps: ProjectFilesDeps) {}

  /** What is at `relative`: a directory with its entries, or a file's facts.
   * `data: false` (no right to read the project's data) still shows where
   * data is mounted, but refuses its contents. */
  async stat(projectId: string, relative: string, options: FileReadOptions): Promise<FileNode> {
    return this.orSaved(options, (current) => this.locate(projectId, relative, current).then((located) => located.stat()));
  }

  /** A read of a task's live world that could not open it (it parked or
   * stopped since: opening never wakes it) reads its last save instead. */
  private async orSaved<T>(options: FileReadOptions, read: (options: FileReadOptions) => Promise<T>): Promise<T> {
    try { return await read(options); }
    catch (error) {
      if (!(error instanceof WorldAsleepError) || options.view?.kind !== 'task' || options.saved) throw error;
      return read({ ...options, saved: true });
    }
  }

  /** Where a path a task's agent cited sits in the task's view of Files: the
   * first of its readings (`worldFilesPaths`) that is there, else the most
   * literal one, so Files names what is missing. */
  async citedPath(projectId: string, taskId: string, cited: string, data: boolean, options: { landed?: boolean } = {}): Promise<string> {
    const task = await this.deps.store.getTask(taskId);
    if (!task || task.projectId !== projectId) throw new FileNotFoundError('No such task in this project.');
    const readings = worldFilesPaths(((await this.deps.store.currentWorld(taskId)) ?? task.lastView?.world) as WorldHandle | undefined, cited);
    if (readings.length === 1) return readings[0]!;
    for (const reading of readings) {
      // `landed`: placed in the default branches and current data (a public reader's Files), never the task's world.
      try { await this.stat(projectId, reading, { data, ...(options.landed ? {} : { view: { kind: 'task', taskId } as const }) }); return reading; }
      catch (error) { if (!(error instanceof FileNotFoundError)) return reading; }
    }
    return readings[0]!;
  }

  /** A file's bytes. `consume` runs while the source is held open (a Git
   * mirror stays borrowed, a live world open, until it settles). */
  async open<T>(projectId: string, relative: string, options: FileReadOptions, consume: (file: OpenedFile) => Promise<T>): Promise<T> {
    return this.orSaved(options, (current) => this.locate(projectId, relative, current).then((located) => located.open(consume)));
  }

  /** Pin what `relative` spans now (each repository's commit, each data
   * resource's version) and check it is there: what a public link shows. */
  async snapshot(projectId: string, relative: string, options: { data: boolean }): Promise<{ pins: FilePins; node: FileNode }> {
    const segments = splitPath(relative);
    const layout = await this.projectLayout(projectId, {});
    const pins: FilePins = { repositories: {}, data: {} };
    for (const checkout of layout.checkouts) {
      if (segments.length && segments[0] !== checkout.name) continue;
      pins.repositories[checkout.sshUrl] = await this.withRepository(projectId, checkout, async (_mirror, commit) => commit);
    }
    for (const mount of layout.mounts) {
      if (!startsWith(segments, mount.segments) && !startsWith(mount.segments, segments)) continue;
      if (!options.data) { if (startsWith(segments, mount.segments)) throw new FileAccessError('Sharing data needs access to the project’s settings.'); continue; }
      pins.data[mount.id] = mount.revisionId ?? null;
    }
    return { pins, node: await this.stat(projectId, relative, { data: options.data, pins }) };
  }

  /** Every file under `relative` (itself, for a file), each with the version
   * Files and files/raw give it, and the place's revision: what an app keeps
   * offline (wiki features/offline-files). Folders are walked recursively, data
   * mounted inside included, links and submodules left out; more than
   * `maxFiles` (MANIFEST_MAX_FILES) refuses. The default or a branch view only. */
  async manifest(projectId: string, relative: string, options: OfflineReadOptions): Promise<FileManifest> {
    const files: ManifestFile[] = [];
    const place = await this.offlinePlace(projectId, relative, options, files);
    if (place.kind === 'file') return { path: place.path, kind: 'file', revision: place.revision,
      files: [{ path: '', size: place.size ?? 0, version: place.revision, ...(place.data ? { data: true as const } : {}) }], bytes: place.size ?? 0 };
    files.sort((a, b) => collator.compare(a.path, b.path) || (a.path < b.path ? -1 : 1));
    return { path: place.path, kind: 'directory', revision: place.revision, files, bytes: files.reduce((sum, file) => sum + file.size, 0) };
  }

  /** The bytes the file at `relative` had at `version` (as Files and the
   * manifest name versions), if tavya still has them: a Git blob by its id,
   * read from the mirror of the repository holding the path; a data file by
   * its content identity, from the newest of the resource's last
   * VERSION_SEARCH versions that has it there. What an offline edit is merged
   * from (wiki features/offline-files § Offline edits). The default or a
   * branch view; none over `maxBytes`. */
  /**
   * Blobs of one of the project's repositories (`place`: its name), by id,
   * through one `git cat-file --batch` of its host mirror: what a batch of
   * derivations reads (plain text for search). A blob not there is left out;
   * a repository the project no longer has gives nothing.
   */
  async readBlobs(projectId: string, place: string, ids: readonly string[]): Promise<Map<string, Buffer>> {
    const found = new Map<string, Buffer>();
    const wanted = ids.filter((id) => /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(id));
    const checkout = (await this.projectLayout(projectId, {})).checkouts.find((candidate) => candidate.name === place);
    if (!checkout || !wanted.length) return found;
    await this.withRepository(projectId, checkout, (mirror) => catBlobs(mirror, wanted, (index, data) => { found.set(wanted[index]!, Buffer.from(data)); }));
    return found;
  }

  async versionBytes(projectId: string, relative: string, version: string, options: FileReadOptions, maxBytes: number): Promise<Buffer | undefined> {
    if (options.view?.kind === 'task') return undefined;
    const segments = splitPath(relative);
    const layout = await this.projectLayout(projectId, options);
    const { mount, checkout } = placeOf(segments, layout.mounts, layout.checkouts);
    if (mount) {
      if (!options.data) throw new FileAccessError('Viewing data needs access to the project’s settings.');
      const inside = segments.slice(mount.segments.length);
      if (mount.shape === 'file' ? inside.length : !inside.length) return undefined;
      const revisions = (await this.deps.store.listResourceRevisions(mount.id)).filter((revision) => revision.engine === RESTIC_ENGINE).slice(0, VERSION_SEARCH);
      for (const revision of revisions) {
        const at = await this.dataVersion({ ...mount, revisionId: revision.id }).catch(() => undefined);
        const snapshot = at?.snapshotOf(mount.shape === 'file' ? [] : inside);
        if (!at || !snapshot) continue;
        const entry = mount.shape === 'file' ? await this.onlyFile(at.repository, snapshot)
          : (await this.listing(at.repository, snapshot, inside.slice(0, -1).join('/')).catch(() => [])).find((candidate) => candidate.name === inside.at(-1));
        if (entry?.type !== 'file' || entry.identity !== version) continue;
        if ((entry.size ?? 0) > maxBytes) return undefined;
        const opened = await this.deps.resources!.restic.open(at.repository, snapshot, mount.shape === 'file' ? entry.name : inside.join('/'));
        return await readAll(opened.stream, opened.done);
      }
      return undefined;
    }
    if (!checkout || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(version)) return undefined;
    return this.withRepository(projectId, checkout, async (mirror) => {
      const kind = await git(mirror, ['cat-file', '-t', version]);
      if (kind.code !== 0 || kind.stdout.trim() !== 'blob') return undefined;
      const size = Number((await git(mirror, ['cat-file', '-s', version])).stdout.trim());
      if (!(size <= maxBytes)) return undefined;
      const blob = catBlob(mirror, version);
      return readAll(blob.stream, blob.done);
    });
  }

  /**
   * A Git file's versions (wiki planned/files-drive D3): the commits of the
   * branch the default view shows that touched it, newest first, following
   * renames (`git log --follow`), read from the host's mirror. `skip` commits
   * are passed (a page's cursor); a commit that deleted the path is not a
   * version. Each names the file's path then, its blob and size.
   */
  async gitHistory(projectId: string, relative: string, options: { skip?: number; limit: number }): Promise<{ commits: GitFileVersion[]; next?: number }> {
    const segments = splitPath(relative);
    const layout = await this.projectLayout(projectId, {});
    const { mount, checkout } = placeOf(segments, layout.mounts, layout.checkouts);
    if (mount || !checkout || segments.length <= checkout.segments.length) throw new FileNotFoundError(`Nothing at ${segments.join('/')}`);
    const rel = segments.slice(checkout.segments.length).join('/');
    const skip = Math.max(0, Math.floor(options.skip ?? 0)), limit = Math.max(1, Math.min(200, Math.floor(options.limit)));
    return this.withRepository(projectId, checkout, async (mirror, commit) => {
      const log = await git(mirror, ['log', '--follow', '--format=%x1e%H%x1f%at%x1f%an%x1f%ae%x1f%s', '--raw', '--no-abbrev', '-z',
        `--skip=${skip}`, `-n${limit + 1}`, commit, '--', rel], { timeoutMs: 60_000 });
      if (log.code !== 0) throw new Error(firstLine(log.stderr || 'git log failed'));
      const parsed = parseFileLog(log.stdout);
      const more = parsed.length > limit;
      const commits = parsed.slice(0, limit).filter((entry) => entry.blob);
      const blobs = [...new Set(commits.map((entry) => entry.blob!))];
      if (blobs.length) {
        const checked = await gitWithInput(mirror, ['cat-file', '--batch-check=%(objectname) %(objectsize)'], `${blobs.join('\n')}\n`, {});
        const sizes = new Map(checked.stdout.split('\n').map((line) => line.split(' ')).filter((parts) => /^\d+$/.test(parts[1] ?? '')).map((parts) => [parts[0]!, Number(parts[1])]));
        for (const entry of commits) if (sizes.has(entry.blob!)) entry.size = sizes.get(entry.blob!);
      }
      return { commits, ...(more ? { next: skip + limit } : {}) };
    });
  }

  /** What a pinned place is now, without listing it: a file's version, or a
   * folder's revision (the tree ids of what it spans: Git trees, restic
   * trees). It changes exactly when some file under it may have. */
  async revision(projectId: string, relative: string, options: OfflineReadOptions): Promise<PlaceRevision> {
    const place = await this.offlinePlace(projectId, relative, options);
    return place.kind === 'file' ? { kind: 'file', revision: place.revision, size: place.size ?? 0 } : { kind: 'directory', revision: place.revision };
  }

  /** `manifest` and `revision` in one walk, so both name the same revision.
   * `files` (when given) receives every file under the place. */
  private async offlinePlace(projectId: string, relative: string, options: OfflineReadOptions, files?: ManifestFile[])
    : Promise<{ path: string; kind: 'file' | 'directory'; revision: string; size?: number; data?: boolean }> {
    if (options.view?.kind === 'task') throw new FileNotFoundError('A task’s files can’t be kept offline.');
    const segments = splitPath(relative);
    const display = segments.join('/');
    const max = options.maxFiles ?? MANIFEST_MAX_FILES;
    const layout = await this.projectLayout(projectId, { view: options.view });
    // A mount replaces what its folder has: a file under a deeper mount than its source's root is that mount's.
    const add = (full: string[], size: number, version: string, depth: number, data = false) => {
      if (!files || layout.mounts.some((mount) => mount.segments.length > depth && startsWith(full, mount.segments))) return;
      files.push({ path: full.slice(segments.length).join('/'), size, version, ...(data ? { data: true as const } : {}) });
      if (files.length > max) throw new ManifestTooLargeError(max);
    };
    const components: unknown[] = [];
    const { mount, checkout } = placeOf(segments, layout.mounts, layout.checkouts);
    if (mount) {
      if (!options.data) throw new FileAccessError('Viewing data needs access to the project’s settings.');
      const place = await this.dataPlace(mount, segments.slice(mount.segments.length), files ? add : undefined);
      if (place.kind === 'file') return { path: display, kind: 'file', revision: place.version, size: place.size, data: true };
      components.push(['data', mount.id, segments.slice(mount.segments.length).join('/'), place.tree]);
    } else if (checkout) {
      const inside = segments.slice(checkout.segments.length);
      const file = await this.withRepository(projectId, checkout, async (mirror, commit) => {
        let tree: string | undefined;
        if (!inside.length) tree = await revParse(mirror, `${commit}^{tree}`);
        else {
          const entry = await treeEntry(mirror, commit, inside.join('/'));
          if (entry?.kind === 'file') return { revision: entry.object, size: entry.size ?? 0 };
          if (entry?.kind === 'directory') tree = entry.object;
          // A link or submodule is not kept; nothing there may still be a folder data is mounted below.
          else if (entry) throw new FileNotFoundError(`Nothing to keep at ${display}`);
        }
        components.push(['git', checkout.name, inside.join('/'), tree ?? null]);
        if (tree && files) await this.gitFiles(mirror, tree, [...checkout.segments, ...inside], checkout.segments.length, add);
        return undefined;
      });
      if (file) return { path: display, kind: 'file', ...file };
    }
    // What lies below: each repository at the root, each data mount further down.
    for (const below of layout.checkouts) {
      if (below === checkout || below.segments.length <= segments.length || !startsWith(below.segments, segments)) continue;
      await this.withRepository(projectId, below, async (mirror, commit) => {
        const tree = await revParse(mirror, `${commit}^{tree}`);
        components.push(['git', below.name, '', tree]);
        if (files) await this.gitFiles(mirror, tree, below.segments, below.segments.length, add);
      });
    }
    for (const below of layout.mounts) {
      if (below === mount || below.segments.length <= segments.length || !startsWith(below.segments, segments)) continue;
      // Without the right to read data, a folder keeps what else it has.
      if (!options.data) { components.push(['data', below.id, '', 'no-access']); continue; }
      const place = await this.dataPlace(below, [], files ? add : undefined);
      if (place.kind === 'file') { components.push(['data', below.id, '', place.version]); add(below.segments, place.size, place.version, below.segments.length - 1, true); }
      else components.push(['data', below.id, '', place.tree]);
    }
    if (!components.some((component) => (component as unknown[])[3] !== null) && segments.length) throw new FileNotFoundError(`Nothing at ${display}`);
    return { path: display, kind: 'directory', revision: crypto.createHash('sha256').update(JSON.stringify(components)).digest('hex').slice(0, 40) };
  }

  /** Every file of a Git tree (one `ls-tree -r`), at `at` in the layout. */
  private async gitFiles(mirror: string, tree: string, at: string[], depth: number,
    add: (full: string[], size: number, version: string, depth: number) => void): Promise<void> {
    const listed = await git(mirror, ['ls-tree', '-r', '-z', '-l', tree]);
    if (listed.code !== 0) throw new Error(listed.stderr || listed.stdout || 'git ls-tree failed');
    for (const entry of parseTree(listed.stdout)) if (entry.kind === 'file') add([...at, ...entry.name.split('/')], entry.size ?? 0, entry.object, depth);
  }

  /** A data resource's place `inside` it: a file (its content identity), or a
   * folder (its restic tree id; for an on-demand version's root, every
   * part's), walking every tree below it when `add` is given. */
  private async dataPlace(mount: Mount, inside: string[], add?: (full: string[], size: number, version: string, depth: number, data?: boolean) => void)
    : Promise<{ kind: 'file'; version: string; size: number } | { kind: 'directory'; tree: string }> {
    const version = await this.dataVersion(mount);
    const missing = () => new FileNotFoundError(`Nothing at ${[...mount.segments, ...inside].join('/')}`);
    if (!version) { if (inside.length || mount.shape === 'file') throw missing(); return { kind: 'directory', tree: 'empty' }; }
    const restic = this.deps.resources!.restic;
    if (mount.shape === 'file') {
      const file = inside.length ? undefined : await this.onlyFile(version.repository, version.snapshotOf([])!);
      if (!file) throw missing();
      return { kind: 'file', version: file.identity ?? tag(version.snapshotOf([])!, ''), size: file.size ?? 0 };
    }
    const walk = (roots: Array<{ id: string; at: string[] }>) => add ? walkTrees(roots, (id) => restic.tree(version.repository, id),
      (at, entry) => add([...mount.segments, ...at, entry.name], entry.size ?? 0, entry.identity!, mount.segments.length, true)) : Promise.resolve();
    if (!inside.length && version.parts) {
      const roots: Array<{ id: string; at: string[] }> = [];
      for (const name of Object.keys(version.parts).sort()) roots.push({ id: await restic.snapshotTree(version.repository, version.parts[name]!.snapshot), at: [] });
      await walk(roots);
      return { kind: 'directory', tree: roots.map((root) => root.id).join(',') };
    }
    const snapshot = version.snapshotOf(inside);
    if (!snapshot) throw missing();
    let tree: string;
    if (!inside.length) tree = await restic.snapshotTree(version.repository, snapshot);
    else {
      const entry = (await this.listing(version.repository, snapshot, inside.slice(0, -1).join('/'))).find((candidate) => candidate.name === inside.at(-1));
      if (entry?.type === 'file') return { kind: 'file', version: entry.identity ?? tag(snapshot, inside.join('/')), size: entry.size ?? 0 };
      if (entry?.type !== 'dir' || !entry.tree) throw missing();
      tree = entry.tree;
    }
    await walk([{ id: tree, at: inside }]);
    return { kind: 'directory', tree };
  }

  /** Where each of `paths` stands in the repositories tasks start from:
   * there now (`present`, a file, with its size), once there and since
   * removed (`deleted`), or never committed (`untracked`). A path in no
   * repository (the world root, a data mount) is left out, and so is a
   * repository that cannot be read now. For the artifact gallery. */
  async repositoryPresence(projectId: string, paths: string[]): Promise<Map<string, RepositoryPresence>> {
    const layout = await this.projectLayout(projectId, {});
    const result = new Map<string, RepositoryPresence>();
    await Promise.all(layout.checkouts.map(async (checkout) => {
      const inside = new Map<string, string>();
      for (const wanted of paths) {
        let segments: string[];
        try { segments = splitPath(wanted); } catch { continue; }
        if (segments.length <= checkout.segments.length || !startsWith(segments, checkout.segments)) continue;
        if (placeOf(segments, layout.mounts, layout.checkouts).mount) continue;
        inside.set(segments.slice(checkout.segments.length).join('/'), wanted);
      }
      if (!inside.size) return;
      try {
        await this.withRepository(projectId, checkout, async (mirror, commit) => {
          const files = [...inside.keys()];
          const missing = new Set(files);
          for (let at = 0; at < files.length; at += 200) {
            const listed = await git(mirror, ['--literal-pathspecs', 'ls-tree', '-z', '-l', commit, '--', ...files.slice(at, at + 200)]);
            if (listed.code !== 0) throw new Error(listed.stderr || listed.stdout || 'git ls-tree failed');
            for (const entry of parseTree(listed.stdout)) {
              if (!inside.has(entry.name)) continue;
              missing.delete(entry.name);
              result.set(inside.get(entry.name)!, entry.kind === 'file' ? { state: 'present', ...(entry.size !== undefined ? { size: entry.size } : {}) } : { state: 'deleted' });
            }
          }
          // What history once had and the tip has not was deleted; the rest never reached it.
          const absent = [...missing];
          const deleted = new Set<string>();
          for (let at = 0; at < absent.length; at += 200) {
            const logged = await git(mirror, ['--literal-pathspecs', 'log', '--no-renames', '--diff-filter=D', '--format=', '--name-only', '-z',
              commit, '--', ...absent.slice(at, at + 200)]);
            if (logged.code !== 0) throw new Error(logged.stderr || logged.stdout || 'git log failed');
            for (const name of logged.stdout.split(/[\0\n]/)) if (name) deleted.add(name);
          }
          for (const file of absent) result.set(inside.get(file)!, { state: deleted.has(file) ? 'deleted' : 'untracked' });
        });
      } catch { /* unreadable now: its paths stay unknown */ }
    }));
    return result;
  }

  /** Branches each repository has, for the view picker. */
  async branches(projectId: string): Promise<Array<{ name: string; role: 'development' | 'project-wiki'; default: string; branches: string[] }>> {
    const layout = await this.projectLayout(projectId, {});
    return Promise.all(layout.checkouts.map(async (checkout) => {
      try {
        return { name: checkout.name, role: checkout.role, default: checkout.branch,
          branches: await this.remoteBranches(projectId, checkout.sshUrl) };
      } catch (error) {
        throw new Error(`Couldn’t list the branches of ${checkout.name}: ${firstLine(error)}`);
      }
    }));
  }

  /** The branches a project repository has on its remote, sorted, read with
   * the project's own credential for it. */
  async remoteBranches(projectId: string, sshUrl: string): Promise<string[]> {
    const credential = await this.deps.gitCredential(projectId, sshUrl);
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-files-'));
    try {
      const { env } = materializeGitCredential(scratch, credential);
      const listed = await git(scratch, ['ls-remote', '--heads', sshUrl], { env, timeoutMs: 60_000 });
      if (listed.code !== 0) throw new Error(firstLine(listed.stderr || listed.stdout));
      return listed.stdout.split('\n').map((line) => line.split('\trefs/heads/')[1]).filter((name): name is string => Boolean(name)).sort();
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  }

  /** Write one checkout of a task's saved world (the wiki's, by role) into
   * `target`: its commit, then the saved uncommitted files. False when the
   * task has no saved world to read this way. Never wakes a sandbox. */
  async copySavedCheckout(taskId: string, role: 'project-wiki', target: string): Promise<boolean> {
    const task = await this.deps.store.getTask(taskId);
    if (!task) return false;
    const layout = await this.taskLayout(task.projectId, taskId, { live: false });
    const checkout = layout && 'checkouts' in layout ? layout.checkouts.find((candidate) => candidate.role === role) : undefined;
    if (!checkout) return false;
    await this.withRepository(task.projectId, checkout, async (mirror, commit) => {
      await archive(mirror, commit, target);
    });
    for (const [file, entry] of checkout.overlay?.files ?? []) {
      const destination = path.join(target, file);
      if (!destination.startsWith(path.resolve(target) + path.sep)) continue;
      if ('deleted' in entry) { fs.rmSync(destination, { force: true }); continue; }
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.rmSync(destination, { force: true });
      if ('link' in entry) { fs.symlinkSync(entry.link, destination); continue; }
      const chunks: Buffer[] = [];
      for await (const chunk of checkout.overlay!.read(entry)) chunks.push(chunk);
      fs.writeFileSync(destination, Buffer.concat(chunks));
    }
    return true;
  }

  /** Where changes made in `view` go. A task whose world is gone is read-only. */
  async writePlaces(projectId: string, view: FileView): Promise<WritePlaces> {
    if (view.kind === 'task') {
      const task = await this.deps.store.getTask(view.taskId);
      if (!task || task.projectId !== projectId) throw new FileNotFoundError('No such task in this project.');
      const handle = ((await this.deps.store.currentWorld(task.id)) ?? task.lastView?.world) as WorldHandle | undefined;
      if (!handle) throw new FileAccessError('This task has no files yet.');
      const state = await this.deps.store.worldState(handle.id);
      if (state === 'released' || (!isRemoteWorldKind(handle.kind) && !(handle.root && fs.existsSync(handle.root))))
        throw new FileAccessError('This task’s workspace is gone: its files are read-only.');
      return { kind: 'world', taskId: task.id, handle, hidden: await this.hiddenInWorld(projectId) };
    }
    const layout = await this.projectLayout(projectId, { view });
    return { kind: 'branch', checkouts: layout.checkouts.map(({ name, segments, role, sshUrl, branch }) => ({ name, segments, role, sshUrl, branch })),
      mounts: layout.mounts.map((mount) => ({ segments: mount.segments, id: mount.id, name: mount.name, shape: mount.shape === 'file' ? 'file' as const : 'directory' as const })) };
  }

  /** Which of `paths` (in repositories of the default or a branch view) the
   * repository's own .gitignore files at that branch say Git ignores. Read
   * from the host mirror: only the .gitignore files on the way to each path. */
  async gitIgnored(projectId: string, view: FileView, paths: string[]): Promise<Set<string>> {
    const ignored = new Set<string>();
    if (view.kind === 'task') return ignored;
    const layout = await this.projectLayout(projectId, { view });
    await Promise.all(layout.checkouts.map(async (checkout) => {
      const inside = new Map<string, string>();
      for (const wanted of paths) {
        let segments: string[];
        try { segments = splitPath(wanted); } catch { continue; }
        if (segments.length > checkout.segments.length && startsWith(segments, checkout.segments))
          inside.set(segments.slice(checkout.segments.length).join('/'), wanted);
      }
      if (!inside.size) return;
      await this.withRepository(projectId, checkout, async (mirror, commit) => {
        const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-ignore-'));
        try {
          const folders = new Set(['']);
          for (const rel of inside.keys()) { const parts = rel.split('/'); for (let at = 1; at < parts.length; at++) folders.add(parts.slice(0, at).join('/')); }
          for (const folder of folders) {
            const file = folder ? `${folder}/.gitignore` : '.gitignore';
            const shown = await git(mirror, ['cat-file', '-p', `${commit}:${file}`]);
            if (shown.code !== 0) continue;
            fs.mkdirSync(path.join(scratch, folder), { recursive: true });
            fs.writeFileSync(path.join(scratch, file), shown.stdout);
          }
          const init = await git(scratch, ['init', '-q']);
          if (init.code !== 0) return;
          const checked = await gitWithInput(scratch, ['-c', 'core.excludesFile=/dev/null', 'check-ignore', '--no-index', '-z', '--stdin'],
            [...inside.keys()].map((rel) => `${rel}\0`).join(''));
          for (const rel of checked.stdout.split('\0').filter(Boolean)) if (inside.has(rel)) ignored.add(inside.get(rel)!);
        } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
      });
    }));
    return ignored;
  }

  /** What a live world never shows (and Files never writes): `.env` files and the project's secret files. */
  async hiddenInWorld(projectId: string): Promise<(rel: string) => boolean> {
    const secrets = await this.secretPlaces(projectId);
    return (rel: string) => secrets.has(rel) || path.posix.basename(rel) === '.env' || rel.split('/').some((segment) => HIDDEN_NAMES.has(segment));
  }

  /** What anyone reading a public project never sees (wiki features/public-projects):
   * what a live world hides, and every file `read_task_file` hides (`hiddenTaskFile`:
   * tavya's folders, secret folders, environment, key and credential files). */
  async hiddenFromPublic(projectId: string): Promise<(rel: string) => boolean> {
    const inWorld = await this.hiddenInWorld(projectId);
    return (rel: string) => inWorld(rel) || hiddenTaskFile(rel);
  }

  // ── search ────────────────────────────────────────────────────────────────

  /** Lines matching `pattern` in the text files under `relative`: a task's
   * world live (one script in it), else as last saved (each checkout's commit
   * read from the host mirror, the saved changes on top), or a branch. Never
   * searched: data (listed in `skipped.data`), binary files, files over
   * `limits.fileBytes`, secrets (`hiddenTaskFile`, the project's secret files:
   * counted in `hidden`) and, live, what Git ignores. Stops at
   * `limits.matches` matches, `limits.files` files or `limits.bytes` read
   * (`truncated`). Files are searched in path order. */
  async search(projectId: string, relative: string, options: FileSearchOptions): Promise<FileSearchResult> {
    return this.orSaved(options, async (current) => {
      const segments = splitPath(relative);
      let layout: Layout | LiveWorld | undefined;
      if (current.view?.kind === 'task') {
        layout = await this.taskLayout(projectId, current.view.taskId, { live: !current.saved });
        if (!layout) throw new FileNotFoundError('This task has no files yet.');
      } else layout = await this.projectLayout(projectId, current);
      const secrets = await this.secretPlaces(projectId);
      const result: FileSearchResult = { path: segments.join('/'), matches: [], files: 0, hidden: 0, skipped: {},
        ...(layout.view ? { view: layout.view } : {}) };
      if ('live' in layout) await this.searchLive(projectId, layout, segments, options, secrets, result);
      else await this.searchIn(projectId, layout, segments, options, secrets, result);
      return result;
    });
  }

  private async searchIn(projectId: string, layout: Layout, segments: string[], options: FileSearchOptions,
    secrets: Set<string>, result: FileSearchResult): Promise<void> {
    const { limits } = options;
    const pattern = new RegExp(options.pattern.source, options.pattern.flags);
    const overlaps = (other: string[]) => startsWith(segments, other) || startsWith(other, segments);
    const dataAt = (full: string[]) => Boolean(placeOf(full, layout.mounts, layout.checkouts).mount);
    for (const mount of layout.mounts) if (overlaps(mount.segments)) (result.skipped.data ??= []).push(mount.segments.join('/'));
    if (dataAt(segments)) return;
    const owner = (full: string[]) => layout.checkouts.filter((checkout) => startsWith(full, checkout.segments))
      .sort((a, b) => b.segments.length - a.segments.length)[0];
    let bytes = 0;
    /** Whether a file is searched: counts what is left out; false once a limit stops the search. */
    const admit = (rel: string, size: number): boolean | undefined => {
      if (result.truncated) return false;
      if (hiddenTaskFile(rel) || secrets.has(rel)) { result.hidden++; return undefined; }
      if (size > limits.fileBytes) { result.skipped.large = (result.skipped.large ?? 0) + 1; return undefined; }
      if (result.files >= limits.files || bytes + size > limits.bytes) { result.truncated = true; return false; }
      result.files++;
      bytes += size;
      return true;
    };
    const scan = (rel: string, data: Buffer) => {
      if (data.subarray(0, 8000).includes(0)) { result.skipped.binary = (result.skipped.binary ?? 0) + 1; return; }
      matchLines(rel, data.toString('utf8'), pattern, limits, result);
    };
    for (const checkout of [...layout.checkouts].sort((a, b) => collator.compare(a.segments.join('/'), b.segments.join('/')))) {
      if (result.truncated || !overlaps(checkout.segments)) continue;
      const inside = segments.slice(checkout.segments.length).join('/');
      const prefix = inside ? `${inside}/` : '';
      await this.withRepository(projectId, checkout, async (mirror, commit) => {
        const listed = await git(mirror, ['--literal-pathspecs', 'ls-tree', '-r', '-z', '-l', commit, ...(inside ? ['--', inside] : [])]);
        if (listed.code !== 0) throw new Error(listed.stderr || listed.stdout || 'git ls-tree failed');
        const files = new Map<string, { size: number; blob?: string; saved?: ManifestEntry }>();
        for (const entry of parseTree(listed.stdout)) if (entry.kind === 'file') files.set(entry.name, { size: entry.size ?? 0, blob: entry.object });
        for (const [file, entry] of checkout.overlay?.files ?? []) {
          if (file !== inside && !file.startsWith(prefix)) continue;
          if ('deleted' in entry || 'link' in entry) files.delete(file);
          else files.set(file, { size: entry.bytes, saved: entry });
        }
        // In path order: committed files a batch at a time through one `cat-file`, saved ones between.
        let blobs: Array<{ rel: string; blob: string }> = [];
        const flush = async () => {
          const batch = blobs;
          blobs = [];
          await catBlobs(mirror, batch.map((entry) => entry.blob), (index, data) => scan(batch[index]!.rel, data));
        };
        for (const name of [...files.keys()].sort((a, b) => collator.compare(a, b))) {
          const full = [...checkout.segments, ...name.split('/')];
          if (dataAt(full) || owner(full) !== checkout) continue;
          const file = files.get(name)!;
          const admitted = admit(full.join('/'), file.size);
          if (admitted === false) break;
          if (!admitted) continue;
          if (!file.saved) { blobs.push({ rel: full.join('/'), blob: file.blob! }); continue; }
          await flush();
          scan(full.join('/'), await readChunks(checkout.overlay!.read(file.saved)));
        }
        await flush();
      });
    }
    // The world's own files outside its checkouts (a task's last save).
    if (layout.rootOverlay && !result.truncated) {
      const display = segments.join('/');
      for (const [file, entry] of [...layout.rootOverlay.files].sort(([a], [b]) => collator.compare(a, b))) {
        if ('deleted' in entry || 'link' in entry || (display && file !== display && !file.startsWith(`${display}/`))) continue;
        const full = file.split('/');
        if (owner(full) || dataAt(full)) continue;
        const admitted = admit(file, entry.bytes);
        if (admitted === false) break;
        if (admitted) scan(file, await readChunks(layout.rootOverlay.read(entry)));
      }
    }
  }

  /** A running world searched in place: one script, which lists each
   * checkout with Git (what it ignores left out) and walks the rest. */
  private async searchLive(projectId: string, live: LiveWorld, segments: string[], options: FileSearchOptions,
    secrets: Set<string>, result: FileSearchResult): Promise<void> {
    const project = await this.deps.workspaces.project(projectId, { files: true });
    const mounts = project.resources.flatMap((resource) => rootedPlaces(project, resource.path)).map((place) => splitPath(place))
      .filter((mount) => mount.length > 0);
    const overlaps = (other: string[]) => startsWith(segments, other) || startsWith(other, segments);
    for (const mount of mounts) if (overlaps(mount)) (result.skipped.data ??= []).push(mount.join('/'));
    if (mounts.some((mount) => startsWith(segments, mount))) return;
    let access: Awaited<ReturnType<NonNullable<ProjectFilesDeps['openWorld']>>>;
    try { access = await this.deps.openWorld!(live.taskId, live.handle); }
    catch (error) { throw new WorldAsleepError(firstLine(error)); }
    try {
      const args = [live.handle.root, segments.join('/'), options.pattern, options.limits, HIDDEN_TASK_FILE_RULES, [...secrets],
        mounts.map((mount) => mount.join('/'))];
      const ran = await access.world.exec('node', ['-e', LIVE_SEARCH, JSON.stringify(args)], { cwd: live.handle.root, timeoutMs: 120_000 });
      if (ran.code !== 0) throw new Error(`Couldn’t search the task’s world: ${firstLine(ran.stderr || ran.stdout)}`);
      const found = JSON.parse(ran.stdout) as { missing?: true; matches: FileSearchResult['matches']; files: number; hidden: number;
        large: number; binary: number; truncated: boolean };
      if (found.missing) throw new FileNotFoundError(`Nothing at ${segments.join('/')}`);
      result.matches = found.matches.slice(0, options.limits.matches);
      result.files = found.files;
      result.hidden = found.hidden;
      if (found.large) result.skipped.large = found.large;
      if (found.binary) result.skipped.binary = found.binary;
      if (found.truncated) result.truncated = true;
    } finally { await access.release(); }
  }

  /** The project's secret files and `.env` lines' files, by their place in a
   * world (each also as it is in a world whose root is its one checkout). */
  private async secretPlaces(projectId: string): Promise<Set<string>> {
    const project = await this.deps.workspaces.project(projectId, { files: true });
    return new Set(project.secrets.flatMap((secret) => [secret.file, secret.dotenv].filter((place): place is string => Boolean(place))
      .flatMap((place) => rootedPlaces(project, place))));
  }

  // ── layouts ─────────────────────────────────────────────────────────────────

  private async locate(projectId: string, relative: string, options: FileReadOptions): Promise<Located> {
    const segments = splitPath(relative);
    if (options.view?.kind === 'task') {
      const layout = await this.taskLayout(projectId, options.view.taskId, { live: !options.saved });
      if (!layout) throw new FileNotFoundError('This task has no files yet.');
      if ('live' in layout) return this.locateLive(projectId, layout, segments, options);
      return this.locateIn(projectId, layout, segments, options);
    }
    return this.locateIn(projectId, await this.projectLayout(projectId, options), segments, options);
  }

  /** The project's layout: each repository at its base (or `view`'s branch, or a pin). */
  private async projectLayout(projectId: string, options: Pick<FileReadOptions, 'pins' | 'view'>): Promise<Layout> {
    const manifest = await this.deps.workspaces.project(projectId, { files: true });
    const pins = options.pins;
    const branch = options.view?.kind === 'branch' ? options.view.name : undefined;
    const checkouts: Checkout[] = manifest.repositories
      .filter((repository) => !pins || pins.repositories[repository.sshUrl])
      .map((repository) => ({ name: repository.name, segments: [repository.name], role: repository.role, sshUrl: repository.sshUrl,
        branch: branch ?? repository.branch, ...(branch && branch !== repository.branch ? { fallbackBranch: repository.branch } : {}),
        ...(pins ? { commit: pins.repositories[repository.sshUrl] } : {}) }));
    const mounts = manifest.resources.filter((resource) => !pins || resource.id in pins.data)
      .map(({ revisionId, bytes, ...resource }) => ({ ...resource, segments: splitPath(resource.path),
        ...(pins ? (pins.data[resource.id] ? { revisionId: pins.data[resource.id]! } : {}) : { ...(revisionId ? { revisionId } : {}), ...(bytes !== undefined ? { bytes } : {}) }) }));
    return { checkouts, mounts, ...(branch ? { view: { kind: 'branch' as const, name: branch } } : {}) };
  }

  /** A task's world: live while it runs (and `live` is allowed), else as it
   * was last saved, else its branches on GitHub. */
  private async taskLayout(projectId: string, taskId: string, options: { live: boolean }): Promise<Layout | LiveWorld | undefined> {
    const task = await this.deps.store.getTask(taskId);
    if (!task || task.projectId !== projectId) throw new FileNotFoundError('No such task in this project.');
    const handle = ((await this.deps.store.currentWorld(taskId)) ?? task.lastView?.world) as WorldHandle | undefined;
    if (!handle) return undefined;
    const info = { kind: 'task' as const, id: task.id, ...(task.num != null ? { num: task.num } : {}), title: task.title };
    if (options.live && this.deps.openWorld && await worldRunning(this.deps.store, handle))
      return { live: true, handle, taskId, view: { ...info, mode: 'live' } };
    const project = await this.deps.workspaces.project(projectId, { files: true });
    const checkpoint = await this.deps.store.latestWorldCheckpoint(handle.id);
    if (checkpoint && checkpoint.filesystemDelta?.format === 2 && this.deps.checkpoints) {
      const saved = await this.savedFiles(checkpoint);
      const byCheckout = new Map<string, Map<string, ManifestEntry>>();
      const root = new Map<string, ManifestEntry>();
      for (const file of saved.files) {
        // As restore places them: `repo: ''` is the world root; a checkout's own name, else the first.
        const owner = file.repo === '' ? undefined : checkpoint.repos.find((repo) => repo.checkoutPath === file.repo) ?? checkpoint.repos[0];
        const into = owner ? byCheckout.get(owner.checkoutPath) ?? byCheckout.set(owner.checkoutPath, new Map()).get(owner.checkoutPath)! : root;
        into.set(file.path, file);
      }
      const repositories = await this.deps.store.listProjectRepositories(projectId);
      const wiki = (await this.deps.store.projectWiki(projectId))?.repository;
      const checkouts: Checkout[] = [];
      for (const repo of checkpoint.repos) {
        const sshUrl = repo.source ?? (await this.deps.store.getRepository(repo.repositoryId))?.sshUrl;
        if (!sshUrl) continue;
        const linked = repositories.find((candidate) => safeSame(candidate.repository.sshUrl, sshUrl));
        const role = repo.role ?? (wiki && safeSame(wiki.sshUrl, sshUrl) ? 'project-wiki' : 'development');
        const name = repo.checkoutPath === '.' ? (linked?.repository.name ?? 'repository') : repo.checkoutPath;
        const files = byCheckout.get(repo.checkoutPath);
        checkouts.push({ name, segments: repo.checkoutPath === '.' ? [] : [repo.checkoutPath], role, sshUrl, branch: repo.branch,
          ...(repo.base && repo.base !== repo.branch ? { fallbackBranch: repo.base } : {}),
          ...(repo.headSha ? { commit: repo.headSha } : {}), ...(files?.size ? { overlay: { files, read: saved.read } } : {}) });
      }
      const versions = new Map((checkpoint.resources ?? []).map((resource) => [resource.attachmentId, resource.revisionId]));
      const mounts = await Promise.all(project.resources.map(async ({ revisionId: current, bytes: _bytes, ...resource }) => {
        const attachment = versions.has(resource.id) ? undefined : await this.deps.store.getResourceAttachment(resource.id);
        const revisionId = versions.get(resource.id)
          ?? (attachment && this.deps.resources ? await this.deps.resources.workspaceRevision(attachment, taskId) : current);
        return { ...resource, segments: splitPath(resource.path), ...(revisionId ? { revisionId } : {}) };
      }));
      return { checkouts, mounts, ...(root.size ? { rootOverlay: { files: root, read: saved.read } } : {}),
        view: { ...info, mode: 'saved', savedAt: checkpoint.createdAt } };
    }
    // Never saved: what the task published (its branch on GitHub, else its base).
    const checkouts: Checkout[] = [];
    for (const repo of worldRepos(handle)) {
      const sshUrl = worldRepoSource(repo);
      const name = repo.name ?? path.posix.basename(repo.root);
      checkouts.push({ name, segments: repo.root === handle.root ? [] : [name], role: repo.role === 'project-wiki' ? 'project-wiki' : 'development',
        sshUrl, branch: repo.branch, ...(repo.base && repo.base !== repo.branch ? { fallbackBranch: repo.base } : {}) });
    }
    return { checkouts, mounts: project.resources.map(({ bytes: _bytes, ...resource }) => ({ ...resource, segments: splitPath(resource.path) })),
      view: { ...info, mode: 'published' } };
  }

  private savedFiles(checkpoint: WorldCheckpoint) {
    let pending = this.saved.get(checkpoint.id);
    if (!pending) {
      pending = this.deps.checkpoints!.savedFiles(checkpoint);
      pending.catch(() => this.saved.delete(checkpoint.id));
      if (this.saved.size >= 16) this.saved.delete(this.saved.keys().next().value!);
      this.saved.set(checkpoint.id, pending);
    }
    return pending;
  }

  private locateIn(projectId: string, layout: Layout, segments: string[], options: FileReadOptions): Located {
    const display = segments.join('/');
    const withView = (node: FileNode): FileNode => layout.view ? { ...node, view: layout.view } : node;
    const folder = (stat: () => Promise<FileNode>): Located => ({ stat: async () => withView(await stat()),
      open: () => { throw new FileAccessError('This is a folder.'); } });
    // Whoever may not view data still sees the repositories at the top level, without the files kept there.
    const { mount, checkout } = placeOf(segments, options.data ? layout.mounts : layout.mounts.filter((candidate) => candidate.segments.length), layout.checkouts);
    if (mount) {
      if (!options.data) throw new FileAccessError('Viewing data needs access to the project’s settings.');
      const inside = segments.slice(mount.segments.length);
      // Data at the root (wiki features/project-files) still shows each repository below it as its folder.
      const repositories = layout.checkouts.filter((candidate) => candidate.segments.length === segments.length + 1 && startsWith(candidate.segments, segments))
        .map((repository): FileEntry => ({ name: repository.segments.at(-1)!, kind: 'directory', mount: repository.role === 'project-wiki' ? 'wiki' : 'repository' }));
      return {
        stat: async () => withView(await this.dataStat(mount, inside, display, layout.mounts, segments, repositories, options.page)),
        open: (consume) => this.dataOpen(mount, inside, display, (file) => consume({ ...file, node: withView(file.node) })),
      };
    }
    const mounts = (directory: string[]) => overlayEntries(layout.mounts, directory, options.data);
    if (checkout) {
      const inside = segments.slice(checkout.segments.length);
      // The root checkout of a one-repository world sits beside the world's other saved files.
      const extra = checkout.segments.length ? [] : savedChildren(layout.rootOverlay, display);
      return {
        stat: async () => withView(await this.gitStat(projectId, checkout, inside, display, merge(mounts(segments), extra))),
        open: (consume) => this.gitOpen(projectId, checkout, inside, display, (file) => consume({ ...file, node: withView(file.node) })),
      };
    }
    const saved = layout.rootOverlay?.files.get(display);
    if (saved && !('deleted' in saved)) return this.savedFile(layout.rootOverlay!, saved, display, { kind: 'world' }, withView);
    if (!segments.length) {
      return folder(async () => ({ path: '', kind: 'directory', source: { kind: 'project' },
        entries: sortEntries(merge(merge(layout.checkouts.map((repository): FileEntry => ({ name: repository.name, kind: 'directory',
          mount: repository.role === 'project-wiki' ? 'wiki' : 'repository' })), savedChildren(layout.rootOverlay, '')), mounts([]))) }));
    }
    const virtual = merge(savedChildren(layout.rootOverlay, display), mounts(segments));
    if (virtual.length) return folder(async () => ({ path: display, kind: 'directory', source: { kind: 'project' }, entries: sortEntries(virtual) }));
    throw new FileNotFoundError(`Nothing at ${display}`);
  }

  /** A saved file (a task's uncommitted work) read from its checkpoint. */
  private savedFile(overlay: Overlay, entry: ManifestEntry, display: string, source: FileSource, withView: (node: FileNode) => FileNode): Located {
    const node = (): FileNode => 'link' in entry ? withView({ path: display, kind: 'symlink', source, target: entry.link })
      : withView({ path: display, kind: 'file', source, size: 'bytes' in entry ? entry.bytes : 0, ...('sha256' in entry ? { version: entry.sha256.slice(0, 40) } : {}) });
    return {
      stat: async () => node(),
      open: async (consume) => {
        const file = node();
        if (file.kind !== 'file') throw new FileAccessError(`${display} is not a file.`);
        return consume(streamOf(file, overlay.read(entry)));
      },
    };
  }

  // ── repositories ──────────────────────────────────────────────────────────

  private async withRepository<T>(projectId: string, checkout: Checkout,
    read: (mirror: string, commit: string, source: Extract<FileSource, { kind: 'repository' }>) => Promise<T>): Promise<T> {
    const credential = await this.deps.gitCredential(projectId, checkout.sshUrl);
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-files-'));
    // An empty repository (a task just made it) is an empty folder, read as
    // Git's empty tree from a repository of its own; never an error.
    const empty = async (branch: string) => {
      // A commit asked for (a task's last save) can't be in an empty repository.
      if (checkout.commit && checkout.commit !== EMPTY_TREE) throw new MirroredCommitMissing();
      const repository = path.join(scratch, 'empty.git');
      if (!fs.existsSync(repository)) {
        const made = await git(scratch, ['init', '-q', '--bare', repository]);
        if (made.code !== 0) throw new Error(made.stderr || made.stdout);
      }
      return read(repository, EMPTY_TREE, { kind: 'repository', name: checkout.name, role: checkout.role, branch, commit: EMPTY_TREE });
    };
    try {
      if (checkout.commit === EMPTY_TREE) return await empty(checkout.branch);
      const { env } = materializeGitCredential(scratch, credential);
      const attempt = (branch: string) => readMirrored(checkout.sshUrl, env, { branch, scratch, scope: credential.mirrorScope, maxAgeMs: TIP_MAX_AGE_MS,
        ...(checkout.commit ? { commit: checkout.commit } : {}) },
        (mirror, commit, at) => read(mirror, commit, { kind: 'repository', name: checkout.name, role: checkout.role, branch: at, commit }));
      try { return await attempt(checkout.branch); }
      catch (error) {
        if (error instanceof UnbornBranch) return await empty(checkout.branch);
        // A branch only some repositories have, or a task branch never pushed: its base.
        const missing = /Remote branch .* not found/.test(String((error as Error)?.message));
        if (!checkout.fallbackBranch || !(missing || (error instanceof MirroredCommitMissing && checkout.commit))) throw error;
        try { return await attempt(checkout.fallbackBranch); }
        catch (fallback) { if (fallback instanceof UnbornBranch) return await empty(checkout.fallbackBranch); throw fallback; }
      }
    } catch (error) {
      if (error instanceof FileNotFoundError || error instanceof FileAccessError || error instanceof ManifestTooLargeError) throw error;
      if (error instanceof MirroredCommitMissing) throw new FileNotFoundError(checkout.commit && checkout.overlay !== undefined || checkout.fallbackBranch
        ? `${checkout.name}: this task’s latest commits haven’t reached GitHub yet.` : `${checkout.name}: ${error.message}`);
      throw new Error(`Couldn’t read ${checkout.name}: ${firstLine(error)}`);
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  }

  private gitStat(projectId: string, checkout: Checkout, inside: string[], display: string, overlay: FileEntry[]): Promise<FileNode> {
    const rel = inside.join('/');
    const saved = checkout.overlay?.files.get(rel);
    return this.withRepository(projectId, checkout, async (mirror, commit, base) => {
      const source = checkout.overlay ? { ...base, ...(saved || savedChildren(checkout.overlay, rel).length ? { changed: true as const } : {}) } : base;
      const directory = async (tree: string | undefined, version?: string): Promise<FileNode> => {
        const listed = tree ? await listTree(mirror, tree) : [];
        const complete = tree && listed.length ? await this.dateGitEntries(checkout.sshUrl, mirror, commit, rel, tree, listed) : true;
        return { path: display, kind: 'directory', source,
          entries: sortEntries(merge(applySaved(listed, checkout.overlay, rel), overlay)),
          ...(version && !checkout.overlay ? { version } : {}), ...(complete ? {} : { modifiedPending: true as const }) };
      };
      if (saved && !('deleted' in saved)) {
        if ('link' in saved) return { path: display, kind: 'symlink', source, target: saved.link };
        return { path: display, kind: 'file', source, size: saved.bytes, version: saved.sha256.slice(0, 40) };
      }
      if (!inside.length) return directory(await revParse(mirror, `${commit}^{tree}`), `${commit}:`);
      const entry = saved ? undefined : await treeEntry(mirror, commit, rel);
      if (!entry) {
        // A folder only saved files or a data mount below it make.
        if (savedChildren(checkout.overlay, rel).length || overlay.length) return directory(undefined);
        throw new FileNotFoundError(`Nothing at ${display}`);
      }
      if (entry.kind === 'directory') return directory(entry.object, entry.object);
      if (entry.kind === 'submodule') return { path: display, kind: 'submodule', source, target: entry.object };
      if (entry.kind === 'symlink') {
        const target = await git(mirror, ['cat-file', 'blob', entry.object]);
        return { path: display, kind: 'symlink', source, target: target.stdout, version: entry.object };
      }
      // Its date, as its folder's listing has it (one walk per folder tree, cached): a WebDAV client asks for one file's.
      const parentRel = inside.slice(0, -1).join('/');
      const parentTree = parentRel ? (await treeEntry(mirror, commit, parentRel))?.object : await revParse(mirror, `${commit}^{tree}`);
      const dated: FileEntry[] = [{ name: inside.at(-1)!, kind: 'file' }];
      if (parentTree && !checkout.overlay) await this.dateGitEntries(checkout.sshUrl, mirror, commit, parentRel, parentTree, dated);
      return { path: display, kind: 'file', source, size: entry.size ?? 0, version: entry.object, ...(dated[0]!.modified !== undefined ? { modified: dated[0]!.modified } : {}) };
    });
  }

  /** Give a Git folder's entries the time of the last commit that touched
   * each (one bounded walk per tree, cached: git-times.ts); false while that
   * walk still runs. Dates are a nicety: a walk that fails leaves them out,
   * never the listing. */
  private async dateGitEntries(repository: string, mirror: string, commit: string, dir: string, tree: string, entries: FileEntry[]): Promise<boolean> {
    const { times, complete } = await (this.deps.gitTimes ?? GIT_TIMES)
      .of(repository, { mirror, ...(isPersistentMirror(mirror) ? { hold: () => holdMirror(mirror) } : {}) }, commit, dir, tree, entries.map((entry) => entry.name))
      .catch(() => ({ times: new Map<string, number>(), complete: true }));
    for (const entry of entries) {
      const at = times.get(entry.name);
      if (at !== undefined) entry.modified = at;
    }
    return complete;
  }

  private gitOpen<T>(projectId: string, checkout: Checkout, inside: string[], display: string,
    consume: (file: OpenedFile) => Promise<T>): Promise<T> {
    const rel = inside.join('/');
    const saved = checkout.overlay?.files.get(rel);
    return this.withRepository(projectId, checkout, async (mirror, commit, source) => {
      if (saved) {
        if ('deleted' in saved) throw new FileNotFoundError(`Nothing at ${display}`);
        if ('link' in saved) throw new FileAccessError(`${display} is not a file.`);
        return consume(streamOf({ path: display, kind: 'file', source: { ...source, changed: true }, size: saved.bytes,
          version: saved.sha256.slice(0, 40) }, checkout.overlay!.read(saved)));
      }
      const entry = inside.length ? await treeEntry(mirror, commit, rel) : undefined;
      if (!entry) throw new FileNotFoundError(`Nothing at ${display}`);
      if (entry.kind !== 'file') throw new FileAccessError(`${display} is not a file.`);
      const blob = catBlob(mirror, entry.object);
      return consume({ node: { path: display, kind: 'file', source, size: entry.size ?? 0, version: entry.object },
        size: entry.size ?? 0, ...blob });
    });
  }

  // ── a running world ───────────────────────────────────────────────────────

  /** Read the world itself: whatever its agent has written, committed or not.
   * tavya's own folder, Git internals, `.env` files and the project's secret
   * files never show, and no path may lead out of the world. */
  private async locateLive(projectId: string, live: LiveWorld, segments: string[], options: FileReadOptions): Promise<Located> {
    const display = segments.join('/');
    if (segments.some((segment) => HIDDEN_NAMES.has(segment))) throw new FileNotFoundError(`Nothing at ${display}`);
    const project = await this.deps.workspaces.project(projectId, { files: true });
    const hidden = await this.hiddenInWorld(projectId);
    if (hidden(display)) throw new FileNotFoundError(`Nothing at ${display}`);
    // A world whose root is the project's one checkout has its data there too.
    const mounts = project.resources.flatMap((resource) => rootedPlaces(project, resource.path).map((place) => ({ ...resource, segments: splitPath(place) })))
      .filter((mount) => mount.segments.length > 0);
    const dataMount = mounts.find((mount) => startsWith(segments, mount.segments));
    if (dataMount && !options.data) throw new FileAccessError('Viewing data needs access to the project’s settings.');
    const repos = worldRepos(live.handle);
    const withView = (node: FileNode): FileNode => ({ ...node, view: live.view });
    const inspect = async (world: World): Promise<LiveStat> => {
      const result = await world.exec('node', ['-e', LIVE_STAT, JSON.stringify([live.handle.root, display, Boolean(options.hideIgnored), project.resources.flatMap((resource) => rootedPlaces(project, resource.path))])], { cwd: live.handle.root });
      if (result.code !== 0) throw new Error(`Couldn’t read the task’s world: ${firstLine(result.stderr || result.stdout)}`);
      return JSON.parse(result.stdout) as LiveStat;
    };
    // Opening never wakes it: a world that parked since is read as saved (orSaved).
    const borrow = async () => {
      try { return await this.deps.openWorld!(live.taskId, live.handle); }
      catch (error) { throw new WorldAsleepError(firstLine(error)); }
    };
    const withWorld = async <T>(read: (world: World) => Promise<T>): Promise<T> => {
      const access = await borrow();
      try { return await read(access.world); }
      finally { await access.release(); }
    };
    const nodeOf = (stat: LiveStat): FileNode => {
      if (stat.missing || stat.outside) throw new FileNotFoundError(`Nothing at ${display}`);
      if (stat.ignored) throw new FileAccessError(`Git ignores ${display}, so it is not shown.`);
      if (stat.kind === 'symlink') return withView({ path: display, kind: 'symlink', source: { kind: 'world' }, target: stat.target ?? '' });
      if (stat.kind === 'file') return withView({ path: display, kind: 'file', source: { kind: 'world' }, size: stat.size ?? 0,
        ...(stat.version ? { version: stat.version } : {}) });
      if (stat.kind !== 'directory') throw new FileAccessError(`${display} is not a file or folder.`);
      const marks = (name: string): FileEntry['mount'] => {
        const child = [...segments, name];
        if (mounts.some((mount) => mount.segments.join('/') === child.join('/'))) return 'data';
        const repo = repos.find((candidate) => path.posix.relative(live.handle.root, candidate.root) === child.join('/'));
        return repo ? (repo.role === 'project-wiki' ? 'wiki' : 'repository') : undefined;
      };
      const entries = (stat.entries ?? []).filter((entry) => !HIDDEN_NAMES.has(entry.name) && !hidden([...segments, entry.name].join('/')))
        .map((entry): FileEntry => { const mount = marks(entry.name); return { name: entry.name, kind: entry.kind, ...(entry.size !== undefined ? { size: entry.size } : {}),
          ...(entry.modified !== undefined ? { modified: entry.modified } : {}), ...(mount ? { mount } : {}) }; });
      const left = (stat.entries?.length ?? 0) - entries.length + (stat.ignoredEntries ?? 0);
      return withView({ path: display, kind: 'directory', source: { kind: 'world' }, entries: sortEntries(entries), ...(left ? { hidden: left } : {}) });
    };
    return {
      stat: () => withWorld(async (world) => nodeOf(await inspect(world))),
      open: async (consume) => {
        const access = await borrow();
        let released = false;
        const release = async () => { if (!released) { released = true; await access.release(); } };
        try {
          const stat = await inspect(access.world);
          const node = nodeOf(stat);
          if (node.kind !== 'file') throw new FileAccessError(`${display} is not a file.`);
          const real = stat.real ?? display;
          let chunks: AsyncIterable<Buffer>;
          if (access.world.readFileStream) chunks = access.world.readFileStream(real);
          else if ((node.size ?? 0) > LIVE_UNSTREAMED_MAX) throw new FileAccessError('Too large to read from this world here.');
          else { const buffer = await access.world.readFileBuffer(real); chunks = (async function* () { yield buffer; })(); }
          const opened = streamOf(node, chunks);
          return await consume({ ...opened, done: opened.done.finally(release) });
        } finally { await release(); }
      },
    };
  }

  // ── data ──────────────────────────────────────────────────────────────────

  /** The resource's repository and the snapshot holding `inside` (an on-demand
   * version keeps each top-level folder in its own), or none yet. */
  private async dataVersion(mount: Mount): Promise<{ repository: ResticRepository; source: FileSource;
    snapshotOf: (inside: string[]) => string | undefined; parts?: Record<string, { snapshot: string }> } | undefined> {
    if (!this.deps.resources) throw new Error('Project data is unavailable on this server.');
    const attachment = await this.deps.store.getResourceAttachment(mount.id);
    if (!attachment) throw new FileNotFoundError(`Nothing at ${mount.path}`);
    const source: FileSource = { kind: 'data', id: mount.id, name: mount.name, access: mount.access,
      ...(mount.revisionId ? { revisionId: mount.revisionId } : {}) };
    const revision = mount.revisionId ? await this.deps.store.getResourceRevision(mount.revisionId) : undefined;
    if (!revision) return undefined;
    if (revision.engine !== RESTIC_ENGINE) throw new FileAccessError(`${mount.name} is still being converted to the current storage format; try again in an hour.`);
    const ref = storedRef(revision);
    const repository = this.deps.resources.restic.of(attachment, revision);
    if (ref.snapshot) return { repository, source, snapshotOf: () => ref.snapshot };
    const parts = ref.parts ?? {};
    return { repository, source, parts,
      snapshotOf: (inside) => inside.length ? (parts[inside[0]!] && inside[0] !== ROOT_PART ? parts[inside[0]!]!.snapshot : parts[ROOT_PART]?.snapshot) : undefined };
  }

  /** A snapshot folder's entries, from restic's own tree (kept by id): each
   * file with its content identity, so a file's version is its content's in
   * every snapshot (wiki features/offline-files). Nothing there lists nothing. */
  private async listing(repository: ResticRepository, snapshot: string, directory: string): Promise<SnapshotEntry[]> {
    return (await this.deps.resources!.restic.treeAt(repository, snapshot, directory)) ?? [];
  }

  /** The single file a file-shaped resource's snapshot holds. */
  private async onlyFile(repository: ResticRepository, snapshot: string): Promise<SnapshotEntry | undefined> {
    return (await this.listing(repository, snapshot, '')).find((entry) => entry.type === 'file');
  }

  private async dataStat(mount: Mount, inside: string[], display: string, mounts: Mount[], segments: string[], repositories: FileEntry[] = [], page?: ListingPage): Promise<FileNode> {
    const version = await this.dataVersion(mount);
    const source: FileSource = version?.source ?? { kind: 'data', id: mount.id, name: mount.name, access: mount.access };
    const nested = merge(overlayEntries(mounts.filter((other) => other !== mount), segments, true), repositories);
    if (mount.shape === 'file') {
      if (inside.length) throw new FileNotFoundError(`Nothing at ${display}`);
      const file = version ? await this.onlyFile(version.repository, version.snapshotOf([])!) : undefined;
      return { path: display, kind: 'file', source, size: file?.size ?? 0, ...(file ? { version: file.identity ?? tag(version!.snapshotOf([])!, '') } : {}) };
    }
    if (!version) {
      if (inside.length) throw new FileNotFoundError(`Nothing at ${display}`);
      return { path: display, kind: 'directory', source, entries: sortEntries(nested) };
    }
    const asEntry = (entry: SnapshotEntry): FileEntry => {
      const listed: FileEntry = { name: entry.name,
        kind: entry.type === 'dir' ? 'directory' : entry.type === 'symlink' ? 'symlink' : 'file', ...(entry.size !== undefined ? { size: entry.size } : {}),
        ...(entry.modifiedAt !== undefined && Number.isFinite(entry.modifiedAt) ? { modified: entry.modifiedAt } : {}) };
      if (entry.type === 'file' && entry.identity) entryContent.set(listed, { kind: 'data', id: entry.identity });
      return listed;
    };
    if (!inside.length && version.parts) {
      const folders = Object.keys(version.parts).filter((name) => name !== ROOT_PART).map((name): FileEntry => ({ name, kind: 'directory' }));
      const loose = version.parts[ROOT_PART] ? (await this.listing(version.repository, version.parts[ROOT_PART].snapshot, '')).map(asEntry) : [];
      return { path: display, kind: 'directory', source, entries: sortEntries(merge([...folders, ...loose], nested)), version: tag(Object.values(version.parts).map((part) => part.snapshot).join(','), '') };
    }
    const snapshot = version.snapshotOf(inside)!;
    if (!snapshot) throw new FileNotFoundError(`Nothing at ${display}`);
    const directory = async (dir: string): Promise<FileNode> => {
      const tree = await this.listing(version.repository, snapshot, dir);
      if (page && (page.limit !== undefined || page.after !== undefined)) {
        // One page (wiki planned/files-drive P4-2): the entries after `after` that can be on it, and what is mounted
        // there; pageListing orders and cuts them as it would the whole folder.
        const after = page.after;
        const mounted = nested.filter((entry) => after === undefined || codePointOrder(entry.name, after) > 0);
        return { path: display, kind: 'directory', source, entries: merge(treePage(inCodePointOrder(tree), page).map(asEntry), mounted), version: tag(snapshot, dir) };
      }
      return { path: display, kind: 'directory', source, entries: sortEntries(merge(tree.map(asEntry), nested)), version: tag(snapshot, dir) };
    };
    if (!inside.length) return directory('');
    const parent = inside.slice(0, -1).join('/');
    const entry = (await this.listing(version.repository, snapshot, parent)).find((candidate) => candidate.name === inside.at(-1));
    if (!entry) {
      if (nested.length) return { path: display, kind: 'directory', source, entries: sortEntries(nested) };
      throw new FileNotFoundError(`Nothing at ${display}`);
    }
    if (entry.type === 'dir') return directory(inside.join('/'));
    if (entry.type === 'symlink') return { path: display, kind: 'symlink', source, target: entry.linkTarget ?? '' };
    return { path: display, kind: 'file', source, size: entry.size ?? 0, version: entry.identity ?? tag(snapshot, inside.join('/')),
      ...(entry.modifiedAt !== undefined && Number.isFinite(entry.modifiedAt) ? { modified: entry.modifiedAt } : {}) };
  }

  private async dataOpen<T>(mount: Mount, inside: string[], display: string, consume: (file: OpenedFile) => Promise<T>): Promise<T> {
    const node = await this.dataStat(mount, inside, display, [], splitPath(mount.path).concat(inside));
    if (node.kind !== 'file') throw new FileAccessError(`${display} is not a file.`);
    const version = (await this.dataVersion(mount))!;
    if (!version) throw new FileNotFoundError(`Nothing at ${display}`);
    const snapshot = version.snapshotOf(mount.shape === 'file' ? [] : inside)!;
    const file = mount.shape === 'file' ? (await this.onlyFile(version.repository, snapshot))!.name : inside.join('/');
    const { stream, done, stop, range, content } = await this.deps.resources!.restic.open(version.repository, snapshot, file);
    return consume({ node, size: node.size ?? 0, stream, done, stop, ...(range ? { range } : {}),
      ...(content ? { holder: { repository: version.repository.name, content } } : {}) });
  }
}

interface LiveWorld { live: true; handle: WorldHandle; taskId: string; view: FileViewInfo }

/** A place of the project layout (`<repository>/<path>` in a one-repository
 * project), and the same place in a world whose root is that checkout. */
function rootedPlaces(project: Pick<WorkspaceManifest, 'workdir'>, place: string): string[] {
  const prefix = project.workdir && project.workdir !== '.' ? `${project.workdir}/` : '';
  return prefix && place.startsWith(prefix) ? [place, place.slice(prefix.length)] : [place];
}

/** Whether a task's world can be read in place without waking it: a world
 * on this host (a worktree) until it is released, a remote one while it runs. */
export async function worldRunning(store: Pick<Store, 'worldState'>, handle: WorldHandle): Promise<boolean> {
  const state = await store.worldState(handle.id);
  const local = !isRemoteWorldKind(handle.kind) && Boolean(handle.root && fs.existsSync(handle.root));
  return state === 'ready' || (local && state !== 'released');
}

/** A task's running world could not be opened without waking it. */
export class WorldAsleepError extends Error {}

interface LiveStat {
  missing?: true; outside?: true; ignored?: true; ignoredEntries?: number;
  kind?: FileKind | 'other'; size?: number; target?: string; real?: string; version?: string;
  entries?: Array<{ name: string; kind: FileKind; size?: number; modified?: number }>;
}

/** Runs in the world: what one path is, never following a link out of the
 * world root, and a folder's entries (sizes of files; links as links).
 * \`hideIgnored\`: what Git ignores there is left out (\`git check-ignore\`
 * in its folder; outside a repository nothing is). */
const LIVE_STAT = `const fs = require('node:fs'), path = require('node:path'), { spawnSync } = require('node:child_process');
const [root, rel, hideIgnored, mounts] = JSON.parse(process.argv[1]);
// Data mounted in a checkout is usually ignored by it, and is never hidden for that.
const mounted = (p) => (mounts || []).some((m) => m === p || m.startsWith(p + '/') || p.startsWith(m + '/'));
const ignoredIn = (dir, names) => {
  names = names.filter((name) => !mounted(path.relative(realRoot, path.join(dir, name)).split(path.sep).join('/')));
  if (!hideIgnored || !names.length) return new Set();
  const r = spawnSync('git', ['-C', dir, 'check-ignore', '-z', '--stdin'], { input: names.join('\\0'), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return new Set(r.status === 0 ? r.stdout.split('\\0').filter(Boolean) : []);
};
const out = (value) => { process.stdout.write(JSON.stringify(value)); process.exit(0); };
const realRoot = fs.realpathSync(root);
const target = path.join(root, rel);
let s;
try { s = fs.lstatSync(target); } catch { out({ missing: true }); }
let real;
try { real = fs.realpathSync(target); } catch { real = undefined; }
const inside = (p) => p === realRoot || p.startsWith(realRoot + path.sep);
if (s.isSymbolicLink()) out({ kind: 'symlink', target: fs.readlinkSync(target) });
if (!real || !inside(real)) out({ outside: true });
const relReal = path.relative(realRoot, real).split(path.sep).join('/');
if (rel && ignoredIn(path.dirname(real), [path.basename(real)]).size) out({ ignored: true });
if (s.isFile()) out({ kind: 'file', size: s.size, real: relReal, version: Math.floor(s.mtimeMs) + '-' + s.size });
if (!s.isDirectory()) out({ kind: 'other' });
const entries = [];
for (const entry of fs.readdirSync(real, { withFileTypes: true }).slice(0, 10000)) {
  const kind = entry.isSymbolicLink() ? 'symlink' : entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : null;
  if (!kind) continue;
  let s;
  try { s = fs.lstatSync(path.join(real, entry.name)); } catch {}
  const listed = { name: entry.name, kind };
  if (s && kind === 'file') listed.size = s.size;
  if (s) listed.modified = Math.floor(s.mtimeMs);
  entries.push(listed);
}
const ignored = ignoredIn(real, entries.map((entry) => entry.name));
const shown = entries.filter((entry) => !ignored.has(entry.name));
out({ kind: 'directory', real: relReal, entries: shown, ...(ignored.size ? { ignoredEntries: entries.length - shown.length } : {}) });`;

/** `git rev-parse` of one object name. */
async function revParse(mirror: string, name: string): Promise<string> {
  const parsed = await git(mirror, ['rev-parse', '--verify', '--quiet', name]);
  if (parsed.code !== 0) throw new Error(parsed.stderr || `git rev-parse ${name} failed`);
  return parsed.stdout.trim();
}

/** Every file in the restic trees below `roots`, a few trees read at once. */
function walkTrees(roots: Array<{ id: string; at: string[] }>, read: (id: string) => Promise<SnapshotEntry[]>,
  visit: (at: string[], entry: SnapshotEntry) => void): Promise<void> {
  const queue = [...roots];
  let running = 0, failed = false;
  return new Promise<void>((resolve, reject) => {
    const fail = (error: unknown) => { if (!failed) { failed = true; reject(error); } };
    const pump = () => {
      if (failed) return;
      if (!queue.length && !running) return resolve();
      while (running < TREE_READS && queue.length) {
        const { id, at } = queue.shift()!;
        running++;
        read(id).then((entries) => {
          running--;
          try {
            for (const entry of entries) {
              if (entry.type === 'dir' && entry.tree) queue.push({ id: entry.tree, at: [...at, entry.name] });
              else if (entry.type === 'file') visit(at, entry);
            }
          } catch (error) { return fail(error); }
          pump();
        }, fail);
      }
    };
    pump();
  });
}

/** A stream's bytes, once it and its producer are done. */
async function readAll(stream: Readable, done: Promise<void>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  await done;
  return Buffer.concat(chunks);
}

/** An async source of bytes as an OpenedFile; `stop` abandons it. */
function streamOf(node: FileNode, chunks: AsyncIterable<Buffer>): OpenedFile {
  const stream = Readable.from(chunks, { objectMode: false });
  let failure: unknown;
  const done = new Promise<void>((resolve, reject) => {
    stream.on('error', (error) => { failure = error; reject(error); });
    stream.on('close', () => { if (!failure) resolve(); });
  });
  done.catch(() => {});
  return { node, size: node.size ?? 0, stream, done, stop: () => { stream.destroy(); } };
}

/** `git archive <commit>` unpacked into `target` (a checkout's files). */
async function archive(mirror: string, commit: string, target: string): Promise<void> {
  fs.mkdirSync(target, { recursive: true });
  await new Promise<void>((resolve, reject) => {
    const producer = spawn('git', ['-c', 'core.hooksPath=/dev/null', 'archive', '--format=tar', commit], { cwd: mirror, stdio: ['ignore', 'pipe', 'pipe'] });
    const consumer = spawn('tar', ['-x', '-C', target], { stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    producer.stderr.on('data', (chunk) => { stderr += chunk; });
    consumer.stderr.on('data', (chunk) => { stderr += chunk; });
    producer.stdout.pipe(consumer.stdin);
    let left = 2, failed = false;
    const settle = (code: number | null) => {
      if (code !== 0 && !failed) { failed = true; reject(new Error(stderr.trim() || 'git archive failed')); }
      if (--left === 0 && !failed) resolve();
    };
    producer.on('close', settle);
    consumer.on('close', settle);
    producer.on('error', reject);
    consumer.on('error', reject);
  });
}

function safeSame(a: string, b: string): boolean {
  try { return sameRepository(a, b); } catch { return a === b; }
}

/** Where a path a task's agent wrote (absolute in its world, or relative to
 * its working folder) sits in its project's Files: relative to the world
 * root, which Files lays out alike. `..` and `.` resolve as a shell would
 * (`../<root's name>/docs/a.md` from the root is `docs/a.md`); a path that
 * ends up outside the world throws. */
export function worldFilesPath(handle: WorldHandle | undefined, cited: string): string {
  return worldFilesPaths(handle, cited)[0]!;
}

/** Every place a cited path may mean, most literal first: from the working
 * folder, then (a relative path) from each checkout, development before the
 * wiki. Agents link files "in their repository" while working at a world root
 * that holds several (rw-data#3: `../rw-data/docs/a.md` was the repository
 * `rw-data`'s). Readings outside the world are dropped; none left throws. */
export function worldFilesPaths(handle: WorldHandle | undefined, cited: string): string[] {
  const value = String(cited).replace(/\\/g, '/');
  if (!value) throw new Error('missing path');
  const root = String(handle?.root ?? '').replace(/\/+$/, '');
  // A handle naming no folders: the path is already root-relative.
  if (!root) return [splitPath(value).join('/')];
  const posix = (dir: string) => dir.replace(/\\/g, '/').replace(/\/+$/, '');
  const bases = [posix(worldWorkingDirectory(handle!))];
  if (!path.posix.isAbsolute(value)) {
    const repos = worldRepos(handle!);
    for (const repo of [...repos.filter((r) => r.role !== 'project-wiki'), ...repos.filter((r) => r.role === 'project-wiki')])
      if (repo.root) bases.push(posix(repo.root));
  }
  const found: string[] = [];
  for (const base of bases) {
    const resolved = path.posix.resolve(base, value);
    if (resolved !== root && !resolved.startsWith(`${root}/`)) continue;
    const relative = splitPath(resolved.slice(root.length + 1)).join('/');
    if (!found.includes(relative)) found.push(relative);
  }
  if (!found.length) throw new Error('That file is outside the task’s world.');
  return found;
}

/** `a//b/` → ['a', 'b']; `..` and `.` are refused, not resolved. */
export function splitPath(value: string): string[] {
  const segments = String(value ?? '').replace(/\\/g, '/').split('/').filter((segment) => segment !== '' && segment !== '.');
  if (segments.some((segment) => segment === '..' || segment.includes('\0'))) throw new FileNotFoundError('That path leaves the project.');
  return segments;
}

function startsWith(segments: string[], prefix: string[]): boolean {
  return prefix.length <= segments.length && prefix.every((segment, index) => segments[index] === segment);
}

/**
 * The one place `segments` is in: the deepest data mount or repository
 * checkout whose folder holds it (a mount replaces what its own folder has,
 * so it wins a tie). Data at the project root (segments []) then holds
 * everything except what lies in a repository or deeper data, instead of
 * swallowing them (wiki features/project-files).
 */
export function placeOf<M extends { segments: string[] }, C extends { segments: string[] }>(segments: string[], mounts: readonly M[],
  checkouts: readonly C[]): { mount?: M; checkout?: C } {
  const deepest = <T extends { segments: string[] }>(places: readonly T[]) => places.filter((candidate) => startsWith(segments, candidate.segments))
    .sort((a, b) => b.segments.length - a.segments.length)[0];
  const mount = deepest(mounts), checkout = deepest(checkouts);
  // A repository checked out at the root (a one-repository world) is never shadowed by data there.
  if (checkout && (!mount || checkout.segments.length > mount.segments.length || checkout.segments.length === 0)) return { checkout };
  return mount ? { mount } : {};
}

/**
 * Whether the project's top level may get data of its own (wiki
 * features/project-files): not when it has some already, and never when the
 * project has exactly one repository, whose checkout is a world's working
 * folder (data there would land inside that repository).
 */
export function topLevelOpen(places: Extract<WritePlaces, { kind: 'branch' }>): boolean {
  return !places.mounts.some((mount) => mount.segments.length === 0)
    && places.checkouts.filter((checkout) => checkout.role === 'development').length !== 1;
}

/** Whether `segments` lies in no place at all: at the top level, outside every repository and data. */
export function outsidePlaces(segments: string[], places: Extract<WritePlaces, { kind: 'branch' }>): boolean {
  const { mount, checkout } = placeOf(segments, places.mounts, places.checkouts);
  return !mount && !checkout && !holdsOtherPlace(segments, [...places.mounts, ...places.checkouts]);
}

/** Whether another place (a repository, or other data) lies strictly inside `segments`. */
export function holdsOtherPlace(segments: string[], places: ReadonlyArray<{ segments: string[] }>, own?: { segments: string[] }): boolean {
  return places.some((place) => place !== own && place.segments.length > segments.length && startsWith(place.segments, segments));
}

/** What data mounts add to `directory`: the mount itself, or the folder on the
 * way to one. With `facts` (the reader may read the data), a mount's size and
 * the time its version was made. */
function overlayEntries(mounts: Mount[], directory: string[], facts: boolean): FileEntry[] {
  const entries = new Map<string, FileEntry>();
  for (const mount of mounts) {
    if (mount.segments.length <= directory.length || !startsWith(mount.segments, directory)) continue;
    const name = mount.segments[directory.length]!;
    if (mount.segments.length === directory.length + 1)
      entries.set(name, { name, kind: mount.shape === 'file' ? 'file' : 'directory', mount: 'data',
        ...(facts && mount.bytes !== undefined ? { size: mount.bytes } : {}),
        ...(facts && mount.modifiedAt !== undefined ? { modified: mount.modifiedAt } : {}) });
    else if (!entries.has(name)) entries.set(name, { name, kind: 'directory' });
  }
  return [...entries.values()];
}

/** Entries saved files add directly inside `dir` (files, links, and the folders on the way to deeper ones). */
function savedChildren(overlay: Overlay | undefined, dir: string): FileEntry[] {
  if (!overlay) return [];
  const prefix = dir ? `${dir}/` : '';
  const entries = new Map<string, FileEntry>();
  for (const [file, entry] of overlay.files) {
    if (!file.startsWith(prefix) || 'deleted' in entry) continue;
    const rest = file.slice(prefix.length);
    const slash = rest.indexOf('/');
    if (slash >= 0) { if (!entries.has(rest.slice(0, slash))) entries.set(rest.slice(0, slash), { name: rest.slice(0, slash), kind: 'directory' }); continue; }
    entries.set(rest, 'link' in entry ? { name: rest, kind: 'symlink' } : { name: rest, kind: 'file', size: entry.bytes });
  }
  return [...entries.values()];
}

/** A commit's entries of `dir` with the task's saved changes on top: deletions removed, files replaced or added. */
function applySaved(entries: FileEntry[], overlay: Overlay | undefined, dir: string): FileEntry[] {
  if (!overlay) return entries;
  const prefix = dir ? `${dir}/` : '';
  const removed = new Set<string>();
  for (const [file, entry] of overlay.files)
    if ('deleted' in entry && file.startsWith(prefix) && !file.slice(prefix.length).includes('/')) removed.add(file.slice(prefix.length));
  const added = savedChildren(overlay, dir);
  const byName = new Map(entries.filter((entry) => !removed.has(entry.name)).map((entry) => [entry.name, entry]));
  for (const entry of added) if (entry.kind !== 'directory' || !byName.has(entry.name)) byName.set(entry.name, entry);
  return [...byName.values()];
}

/** A mount replaces what its folder has under the same name, as it does in a world. */
function merge(base: FileEntry[], overlay: FileEntry[]): FileEntry[] {
  const byName = new Map(base.map((entry) => [entry.name, entry]));
  for (const entry of overlay) {
    const existing = byName.get(entry.name);
    if (entry.mount || !existing || existing.kind !== 'directory') byName.set(entry.name, entry);
  }
  return [...byName.values()];
}

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
function sortEntries(entries: FileEntry[]): FileEntry[] {
  const rank = (entry: FileEntry) => (entry.kind === 'directory' || entry.kind === 'submodule' ? 0 : 1);
  return entries.sort((a, b) => rank(a) - rank(b) || collator.compare(a.name, b.name) || (a.name < b.name ? -1 : 1));
}

function tag(snapshot: string, file: string): string {
  return crypto.createHash('sha256').update(`${snapshot}\n${file}`).digest('hex').slice(0, 40);
}

function firstLine(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split('\n').map((line) => line.trim()).find(Boolean) ?? 'unknown error';
}

interface TreeEntry { name: string; kind: FileKind; object: string; size?: number }

function parseTree(output: string): TreeEntry[] {
  const entries: TreeEntry[] = [];
  for (const record of output.split('\0')) {
    const match = /^(\d{6}) (\w+) ([0-9a-f]{40,64}) +(-|\d+)\t([\s\S]+)$/.exec(record);
    if (!match) continue;
    const [, mode, type, object, size, name] = match;
    const kind: FileKind = type === 'tree' ? 'directory' : type === 'commit' ? 'submodule' : mode === '120000' ? 'symlink' : 'file';
    entries.push({ name: name!, kind, object: object!, ...(size !== '-' && kind === 'file' ? { size: Number(size) } : {}) });
  }
  return entries;
}

async function listTree(mirror: string, tree: string): Promise<FileEntry[]> {
  const listed = await git(mirror, ['ls-tree', '-z', '-l', tree]);
  if (listed.code !== 0) throw new Error(listed.stderr || listed.stdout || 'git ls-tree failed');
  return parseTree(listed.stdout).map((entry) => {
    const listedEntry: FileEntry = { name: entry.name, kind: entry.kind, ...(entry.size !== undefined ? { size: entry.size } : {}) };
    if (entry.kind === 'file') entryContent.set(listedEntry, { kind: 'git', id: entry.object });
    return listedEntry;
  });
}

/** The entry at `file` of `commit`, or none. */
async function treeEntry(mirror: string, commit: string, file: string): Promise<TreeEntry | undefined> {
  const listed = await git(mirror, ['--literal-pathspecs', 'ls-tree', '-z', '-l', commit, '--', file]);
  if (listed.code !== 0) throw new Error(listed.stderr || listed.stdout || 'git ls-tree failed');
  const entry = parseTree(listed.stdout)[0];
  return entry && entry.name === file ? { ...entry, name: path.posix.basename(file) } : undefined;
}

/** Each line of `text` that `pattern` matches, cut to `lineChars`, into `result` until it holds `matches`. */
function matchLines(rel: string, text: string, pattern: RegExp, limits: FileSearchOptions['limits'], result: FileSearchResult): void {
  const lines = text.split('\n');
  for (let at = 0; at < lines.length; at++) {
    pattern.lastIndex = 0;
    if (!pattern.test(lines[at]!)) continue;
    if (result.matches.length >= limits.matches) { result.truncated = true; return; }
    result.matches.push({ path: rel, line: at + 1, text: lines[at]!.replace(/\r$/, '').slice(0, limits.lineChars) });
  }
}

async function readChunks(chunks: AsyncIterable<Buffer>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of chunks) parts.push(Buffer.from(chunk));
  return Buffer.concat(parts);
}

/** Many blobs of a mirror through one `git cat-file --batch`, each handed to
 * `visit` by its index as it arrives (one blob held at a time). */
export async function catBlobs(mirror: string, ids: string[], visit: (index: number, data: Buffer) => void): Promise<void> {
  if (!ids.length) return;
  await new Promise<void>((resolve, reject) => {
    const child = spawn('git', ['-c', 'core.hooksPath=/dev/null', 'cat-file', '--batch'], { cwd: mirror, stdio: ['pipe', 'pipe', 'pipe'] });
    let pending: Buffer = Buffer.alloc(0), index = 0, size: number | undefined, stderr = '', failed = false;
    const fail = (error: Error) => { if (!failed) { failed = true; child.kill(); reject(error); } };
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdout.on('data', (chunk: Buffer) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      for (;;) {
        if (size === undefined) {
          const end = pending.indexOf(10);
          if (end < 0) return;
          const header = pending.subarray(0, end).toString('utf8');
          pending = pending.subarray(end + 1);
          const match = /^\S+ blob (\d+)$/.exec(header);
          if (!match) { index++; if (header.endsWith(' missing')) continue; return fail(new Error(`git cat-file: ${header}`)); }
          size = Number(match[1]);
        }
        if (pending.length < size + 1) return;
        try { visit(index++, pending.subarray(0, size)); } catch (error) { return fail(error as Error); }
        pending = pending.subarray(size + 1);
        size = undefined;
      }
    });
    child.on('error', fail);
    child.on('close', (code) => { if (failed) return; if (code === 0) resolve(); else reject(new Error(stderr.trim() || 'git cat-file failed')); });
    child.stdin.on('error', () => {});
    child.stdin.end(`${ids.join('\n')}\n`);
  });
}

/** Runs in the world: the text files under one path searched line by line.
 * A checkout (or a folder inside one) is listed with `git ls-files -co
 * --exclude-standard`, so what Git ignores is left out; folders outside
 * checkouts are walked. tavya's folders, secrets (the rules of
 * hiddenTaskFile, the project's secret files) and data mounts are never read;
 * links are not followed. Arguments: [root, rel, {source, flags}, limits,
 * rules, secret paths, data paths]. */
const LIVE_SEARCH = `const fs = require('node:fs'), path = require('node:path'), { spawnSync } = require('node:child_process');
const [root, rel, pattern, L, rules, secrets, data] = JSON.parse(process.argv[1]);
const re = new RegExp(pattern.source, pattern.flags);
const folders = new Set(rules.folders), names = new Set(rules.names), secretSet = new Set(secrets);
const patterns = rules.patterns.map((p) => new RegExp(p, 'i')), except = rules.except.map((p) => new RegExp(p, 'i'));
const word = new RegExp(rules.word, 'i'), code = new RegExp(rules.code, 'i');
const hidden = (r) => {
  const segs = r.split('/'), n = segs[segs.length - 1];
  if (secretSet.has(r) || names.has(n) || segs.some((s) => folders.has(s))) return true;
  if (patterns.some((p) => p.test(n)) && !except.some((p) => p.test(n))) return true;
  return word.test(n) && !code.test(n);
};
const under = (r, d) => r === d || r.startsWith(d + '/');
const out = { matches: [], files: 0, hidden: 0, large: 0, binary: 0, truncated: false };
const files = [];
const cap = L.files * 4 + 1000;
const join = (a, b) => (a ? a + '/' + b : b);
const repoFiles = (dirRel) => {
  const r = spawnSync('git', ['-C', path.join(root, dirRel), 'ls-files', '-z', '-co', '--exclude-standard'], { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
  if (r.status !== 0) return false;
  for (const f of r.stdout.split('\\0')) if (f && !f.endsWith('/')) files.push(join(dirRel, f));
  return true;
};
const walk = (dirRel) => {
  if (files.length > cap) return;
  let entries;
  try { entries = fs.readdirSync(path.join(root, dirRel), { withFileTypes: true }); } catch { return; }
  if (entries.some((e) => e.name === '.git') && repoFiles(dirRel)) return;
  for (const e of entries) {
    const child = join(dirRel, e.name);
    if (folders.has(e.name) || data.some((d) => under(child, d))) continue;
    if (e.isDirectory()) walk(child);
    else if (e.isFile()) files.push(child);
  }
};
let start;
try { start = fs.lstatSync(path.join(root, rel)); } catch { process.stdout.write(JSON.stringify({ missing: true })); process.exit(0); }
if (start.isFile()) files.push(rel);
else if (start.isDirectory()) {
  const inside = spawnSync('git', ['-C', path.join(root, rel), 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' });
  if (!(inside.status === 0 && inside.stdout.trim() === 'true' && repoFiles(rel))) walk(rel);
}
const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
const sorted = [...new Set(files)].filter((f) => !data.some((d) => under(f, d))).sort((a, b) => collator.compare(a, b) || (a < b ? -1 : 1));
let bytes = 0;
for (const f of sorted) {
  if (hidden(f)) { out.hidden++; continue; }
  let s;
  try { s = fs.lstatSync(path.join(root, f)); } catch { continue; }
  if (!s.isFile()) continue;
  if (s.size > L.fileBytes) { out.large++; continue; }
  if (out.files >= L.files || bytes + s.size > L.bytes) { out.truncated = true; break; }
  out.files++;
  bytes += s.size;
  let buf;
  try { buf = fs.readFileSync(path.join(root, f)); } catch { continue; }
  if (buf.subarray(0, 8000).includes(0)) { out.binary++; continue; }
  const lines = buf.toString('utf8').split('\\n');
  for (let i = 0; i < lines.length; i++) {
    re.lastIndex = 0;
    if (!re.test(lines[i])) continue;
    if (out.matches.length >= L.matches) { out.truncated = true; break; }
    out.matches.push({ path: f, line: i + 1, text: lines[i].replace(/\\r$/, '').slice(0, L.lineChars) });
  }
  if (out.truncated) break;
}
process.stdout.write(JSON.stringify(out));`;
