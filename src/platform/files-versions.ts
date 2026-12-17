import crypto from 'node:crypto';
import type { Store } from '../store/db.js';
import { restoreFileShares } from '../store/file-shares.js';
import { fileHistoryAfter } from '../store/file-trash.js';
import {
  TRASH_MS, emptyTrash, existingRevisions, leaveTrash, returnToTrash, trashCandidates, trashExits, trashRows, undoEmptyTrash, type TrashCursor,
} from '../store/file-trash.js';
import { activityActor, type FileActivityRow, type FileActivityVia } from '../domain/file-activity.js';
import { FileAccessError, FileNotFoundError, splitPath, type OpenedFile, type ProjectFiles } from '../world/project-files.js';
import { FileConflictError, StorageQuotaError, type FileChangeAuthor, type ProjectFileChanges } from '../world/project-file-changes.js';
import type { ProjectResourceService } from '../world/resources.js';
import { EditRefused, RepositoryQuotaExceeded } from '../world/restic-native/index.js';
import { Labels, type FilesActivity, type FilesCaller, type PlaceInfo } from './files-activity.js';

/**
 * Versions and Trash behind the API (wiki planned/files-drive D3, D4;
 * features/project-files § Versions and Trash). No new storage, nothing
 * scanned:
 *
 * - A data file's Versions are its rows in the file activity log whose
 *   content is still in a version tavya keeps (retention deletes a version's
 *   revision row with it). A row's content lives in its own version and in
 *   every later one until the file's next change, so the version that next
 *   change replaced (its `previousVersion`) holds it longest: 30 days after
 *   that change. Restore grafts it back from there as a new version (no
 *   bytes move); a read or restore checks the content is the row's.
 * - A Git file's Versions are its commits (`git log --follow`, the mirror).
 * - Trash is the log's deletions whose previous version still exists,
 *   deleted in the last 30 days; Restore grafts the item back from that
 *   version (Git: the commit's parent), "name (restored)" when the name is
 *   taken. Delete forever and Empty trash are records: bytes go only when
 *   their 30 days end, and an undo removes the record.
 *
 * Reading needs what reading the file needs (repository:read; data
 * project:settings:read too), changing what changing it needs (merge-into
 * its branch; data project:settings:write) — FilesCaller, the permission
 * engine's answers. A place the caller may not read answers as nothing there.
 */

/** One version of a file as the API answers it. */
export interface VersionView {
  /** What files/versions/raw and restore take (opaque). */
  id: string;
  at: number;
  /** `user:<id>` | `task:<id>` (data), or the commit's author's email (Git). */
  by?: string;
  byLabel?: string;
  mine?: true;
  size?: number;
  /** What the file is now. */
  current?: true;
  /** How it came (data). */
  via?: FileActivityVia;
  /** The commit's subject (Git). */
  note?: string;
  /** The data version or Git commit that made it. */
  version: string;
  /** Its Files path then (another, before a rename). */
  path: string;
}

/** One item of Trash as the API answers it. */
export interface TrashView {
  /** What restore and delete take (the deletion's id in the log). */
  id: string;
  name: string;
  /** Where it was: its Files path. */
  path: string;
  /** The folder it was in (Files path; '' = the project's top level). */
  folder: string;
  kind: 'file' | 'folder' | 'link';
  deletedAt: number;
  by: string;
  byLabel?: string;
  mine?: true;
  /** What it held (files; folders deleted in Files). */
  size?: number;
  /** In a repository: Git keeps it in its history after Delete forever. */
  git?: true;
  /** The caller may restore it or delete it forever. */
  mayChange: boolean;
}

/** `storageFull`: refused because the organization's storage is full (the route answers 507 when nothing came back for it). */
export interface TrashItemResult { id: string; path?: string; error?: string; storageFull?: true }

/** A version's id: where its bytes are and what they must be. */
interface VersionToken {
  /** d: data, g: Git. */
  k: 'd' | 'g';
  /** The place (attachment id | repository name). */
  pl: string;
  /** Data: the versions holding it, best first; Git: the commit. */
  r: string[];
  /** Its path inside the place, then. */
  p: string;
  /** Its content identity (data) or blob id (Git). */
  c: string;
}

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
function decode<T>(value: string | undefined, valid: (parsed: any) => boolean): T | undefined {
  if (!value || value.length > 4_000) return undefined;
  try { const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')); return valid(parsed) ? parsed as T : undefined; }
  catch { return undefined; }
}
const validToken = (token: any) => token && (token.k === 'd' || token.k === 'g') && typeof token.pl === 'string' && Array.isArray(token.r)
  && token.r.length >= 1 && token.r.length <= 3 && token.r.every((value: unknown) => typeof value === 'string')
  && typeof token.p === 'string' && typeof token.c === 'string';

/** Where a data file's Versions go on: the path the chain is at, below which moment, the version the newer row replaced, and
 * whether that row replaced content of the file (`o`: so if the log ends there, `h` holds the file's original). */
interface DataCursor { p: string; b: number; i?: string; h?: string; o?: 1 }

const basename = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const parentOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

export interface FilesVersionsDeps {
  store: Store;
  activity: FilesActivity;
  files: Pick<ProjectFiles, 'open' | 'stat' | 'gitHistory'>;
  resources?: Pick<ProjectResourceService, 'restoreFiles'>;
  changes: () => Pick<ProjectFileChanges, 'restoreInBranches'>;
  /** Commits a restore pushed, into the activity log (as Files' own commits). */
  recordCommits?: (projectId: string, commits: ReadonlyArray<{ repository: string; branch: string; commit: string }>, principal: string) => Promise<void>;
  /** An HMAC of `message` under the server's own key (the vault-held key that signs artifact URLs), for `purpose`: what makes version ids unforgeable. */
  seal: (purpose: string, message: string) => Promise<string>;
  now?: () => number;
}

/** A Versions cursor this server did not give for that file (400). */
export class VersionsCursorError extends Error {}

export class FilesVersions {
  constructor(private readonly deps: FilesVersionsDeps) {}

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  // ── Versions ───────────────────────────────────────────────────────────────

  /** A file's versions, newest first: `cursor` (an answer's `next`) goes on. */
  async versions(caller: FilesCaller, projectId: string, filesPath: string, options: { cursor?: string; limit?: number } = {})
    : Promise<{ versions: VersionView[]; next?: string }> {
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
    const { info, inside } = await this.deps.activity.readablePlace(caller, projectId, filesPath);
    if (info.kind === 'repository') return this.gitVersions(caller, projectId, info, filesPath, options.cursor, limit);
    return this.dataVersions(caller, projectId, info, inside, filesPath, options.cursor, limit);
  }

  private async dataVersions(caller: FilesCaller, projectId: string, info: PlaceInfo, inside: string, filesPath: string, cursor: string | undefined, limit: number)
    : Promise<{ versions: VersionView[]; next?: string }> {
    const db = this.deps.store.db;
    const at = cursor === undefined ? undefined : await this.openCursor(projectId, info.place, filesPath, cursor);
    let path = at?.p ?? inside, before = at?.b ?? Number.MAX_SAFE_INTEGER, beforeId = at?.i;
    // The version the newer row of the chain replaced: it holds the next row's content longest.
    let holder: string | undefined = at?.h;
    // The file's newest content, while it is there now: the current version holds it (at the path asked).
    let currentPending = !at;
    let head = !at;
    const current = !at ? (await this.deps.store.getResourceAttachment(info.place))?.currentRevisionId ?? undefined : undefined;
    // The oldest row so far replaced content of the file (it is not an add): if the log ends there, `holder` keeps what it replaced.
    let replaced = at?.o === 1;
    const found: Array<{ row: FileActivityRow; holders: string[]; path: string; current?: true }> = [];
    const PAGE = 100;
    let done = false;
    chain: while (found.length < limit) {
      const rows = await fileHistoryAfter(db, projectId, info.place, path, { at: before, ...(beforeId !== undefined ? { id: beforeId } : {}) }, PAGE);
      for (const row of rows) {
        before = row.at; beforeId = row.id;
        if (head && (row.kind !== 'file' || row.op === 'delete')) currentPending = false;
        head = false;
        if (row.kind === 'file' && (row.op === 'add' || row.op === 'change')) {
          if (currentPending && current) found.push({ row, holders: [current], path: inside, current: true });
          else found.push({ row, holders: [...new Set([holder, row.version].filter((value): value is string => !!value))], path: row.path });
          currentPending = false;
        }
        holder = row.previousVersion;
        replaced = row.kind === 'file' && row.op !== 'add';
        // A rename: older versions are under its old name.
        if (row.op === 'move' && row.fromPath !== undefined) { path = row.fromPath; beforeId = undefined; continue chain; }
        if (found.length >= limit) break chain;
      }
      if (rows.length < PAGE) { done = true; break; }
    }
    // The file's original, from before the log (imported or saved before it, or in a publication logged folded into its folders):
    // what the oldest row replaced, or, with no row at all, what it holds now. One tree read (wiki features/project-files § Versions and Trash).
    const original = !done ? undefined : currentPending && current ? { holder: current, path: inside, current: true as const }
      : replaced && holder ? { holder, path } : undefined;
    // Which still exist: their revision rows (retention deletes a version's row with it), in one look-up.
    const existing = await existingRevisions(db, [...found.flatMap((entry) => entry.holders), ...(original ? [original.holder] : [])]);
    if (original && existing.has(original.holder)) {
      const access = await caller.access(projectId);
      const node = await this.deps.files.stat(projectId, this.deps.activity.filesPath(info, original.path),
        { data: access.data, pins: { repositories: {}, data: { [info.place]: original.holder } } }).catch((error) => {
        if (error instanceof FileNotFoundError) return undefined;
        throw error;
      });
      if (node?.kind === 'file' && node.version) {
        const made = node.modified ?? (await this.deps.store.getResourceRevision(original.holder))?.createdAt ?? 0;
        found.push({ row: { id: '', projectId, place: info.place, path: original.path, op: 'add', kind: 'file', version: original.holder, contentId: node.version,
          ...(node.size !== undefined ? { size: node.size } : {}), at: made, actor: '', via: 'import' }, holders: [original.holder], path: original.path,
        ...(original.current ? { current: original.current } : {}) });
      }
    }
    const labels = new Labels(this.deps.store);
    const actor = activityActor(caller.principal);
    const versions: VersionView[] = [];
    for (const entry of found) {
      const holders = entry.holders.filter((id) => existing.has(id));
      if (!holders.length || !entry.row.contentId) continue;
      const token: VersionToken = { k: 'd', pl: info.place, r: holders.slice(0, 3), p: entry.path, c: entry.row.contentId };
      // The original (no row of its own) says only what the tree knows: who wrote it and how are not kept.
      const own = entry.row.id !== '';
      versions.push({ id: await this.mintId(projectId, info.place, filesPath, token), at: entry.row.at, ...own ? { by: entry.row.actor, via: entry.row.via } : {},
        ...own ? await labels.of(entry.row.actor).then((label) => label.actorLabel ? { byLabel: label.actorLabel } : {}) : {},
        ...(actor && entry.row.actor === actor ? { mine: true as const } : {}), ...(entry.row.size !== undefined ? { size: entry.row.size } : {}),
        ...(entry.current ? { current: true as const } : {}), version: entry.row.version,
        path: this.deps.activity.filesPath(info, entry.path) });
    }
    return { versions, ...(!done ? { next: await this.sealCursor(projectId, info.place, filesPath, { p: path, b: before, ...(beforeId !== undefined ? { i: beforeId } : {}),
      ...(holder ? { h: holder } : {}), ...(replaced ? { o: 1 as const } : {}) }) } : {}) };
  }

  private async gitVersions(caller: FilesCaller, projectId: string, info: Extract<PlaceInfo, { kind: 'repository' }>, filesPath: string,
    cursor: string | undefined, limit: number): Promise<{ versions: VersionView[]; next?: string }> {
    const skip = decode<{ s: number }>(cursor, (value) => value && Number.isInteger(value.s) && value.s >= 0)?.s ?? 0;
    const { commits, next } = await this.deps.files.gitHistory(projectId, filesPath, { skip, limit });
    const versions = await Promise.all(commits.map(async (commit, at): Promise<VersionView> => {
      const token: VersionToken = { k: 'g', pl: info.place, r: [commit.commit], p: commit.path, c: commit.blob! };
      return { id: await this.mintId(projectId, info.place, filesPath, token), at: commit.at, by: commit.email, byLabel: commit.author, ...(commit.size !== undefined ? { size: commit.size } : {}),
        ...(skip === 0 && at === 0 ? { current: true as const } : {}), note: commit.subject, version: commit.commit,
        path: this.deps.activity.filesPath(info, commit.path) };
    }));
    void caller;
    return { versions, ...(next !== undefined ? { next: encode({ s: next }) } : {}) };
  }

  /** A version's bytes (files/raw's answer: ranges, ETag), read from where it is kept; its content must be the version's. */
  async openVersion<T>(caller: FilesCaller, projectId: string, filesPath: string, id: string, consume: (file: OpenedFile) => Promise<T>): Promise<T> {
    const { info, token } = await this.versionOf(caller, projectId, filesPath, id);
    const access = await caller.access(projectId);
    const at = this.deps.activity.filesPath(info, token.p);
    if (token.k === 'g') {
      const layout = await this.deps.activity.layout(projectId);
      const checkout = layout.checkouts.find((candidate) => candidate.name === info.place);
      if (!checkout) throw gone();
      return this.deps.files.open(projectId, at, { data: access.data, pins: { repositories: { [checkout.sshUrl]: token.r[0]! }, data: {} } }, async (file) => {
        if (file.node.version !== token.c) { file.stop(); throw gone(); }
        return consume(file);
      }).catch((error) => { throw error instanceof FileNotFoundError ? gone() : error; });
    }
    for (const revision of token.r) {
      const opened = await this.deps.files.open(projectId, at, { data: access.data, pins: { repositories: {}, data: { [info.place]: revision } } }, async (file) => {
        if (file.node.version !== token.c) { file.stop(); return { skipped: true as const }; }
        return { value: await consume(file) };
      }).catch((error) => { if (error instanceof FileNotFoundError) return { skipped: true as const }; throw error; });
      if (!('skipped' in opened)) return opened.value;
    }
    throw gone();
  }

  /** Write a version back as the file's newest (a new version; nothing older changes). */
  async restoreVersion(caller: FilesCaller, projectId: string, filesPath: string, id: string, author: FileChangeAuthor)
    : Promise<{ path: string; version: string }> {
    const { info, inside, token } = await this.versionOf(caller, projectId, filesPath, id);
    const actor = activityActor(caller.principal);
    if (!actor) throw new FileAccessError('Only people and tasks restore versions.');
    if (!(await caller.mayWrite(projectId, info))) throw refusal(info, 'Restoring a version');
    if (token.k === 'g') {
      const done = await this.deps.changes().restoreInBranches(projectId, [{ repository: info.place, commit: token.r[0]!, from: token.p, to: inside }], author,
        { mayCommit: async () => true });
      await this.deps.recordCommits?.(projectId, done.commits, caller.principal);
      const restored = { path: this.deps.activity.filesPath(info, done.landed[0]!), version: done.commits[0]?.commit ?? token.r[0]! };
      await this.audit(caller, projectId, 'files.versions.restore', { place: info.place, path: restored.path, from: token.r[0], commit: restored.version });
      return restored;
    }
    const resources = this.requireResources();
    let last: unknown;
    for (const revision of token.r) {
      const [result] = await resources.restoreFiles(info.place, [{ revisionId: revision, path: token.p, to: inside, expect: token.c }], { actor, via: 'files' });
      if (result!.ok) {
        const restored = { path: this.deps.activity.filesPath(info, result!.path), version: result!.revisionId };
        await this.audit(caller, projectId, 'files.versions.restore', { place: info.place, path: restored.path, from: revision, revisionId: restored.version });
        return restored;
      }
      last = result!.error;
      if (!(last instanceof EditRefused) || last.kind !== 'missing') break;
    }
    throw restoreError(last);
  }

  /** A data cursor, signed for this file's Versions as ids are: it names a path and a version to read, so one the
   * caller made or edited, or one given for another file, could read what the caller may not (a version of
   * another resource, a path outside a share). */
  private async sealCursor(projectId: string, place: string, filesPath: string, cursor: DataCursor): Promise<string> {
    const body = encode(cursor);
    return `${body}.${await this.deps.seal('files-versions-cursor', idMessage(projectId, place, filesPath, body))}`;
  }

  private async openCursor(projectId: string, place: string, filesPath: string, cursor: string): Promise<DataCursor> {
    const [body, mac, extra] = cursor.split('.');
    const refused = () => new VersionsCursorError('This cursor was not given for this file\'s Versions: list them again without it.');
    if (!body || !mac || extra !== undefined) throw refused();
    const expected = await this.deps.seal('files-versions-cursor', idMessage(projectId, place, filesPath, body));
    if (mac.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) throw refused();
    const at = decode<DataCursor>(body, (value) => value && typeof value.p === 'string' && typeof value.b === 'number');
    if (!at) throw refused();
    return at;
  }

  /**
   * A version's id: its token (where its bytes are, what they must be) and an
   * HMAC under the server's key binding the project, the place and the Files
   * path its list was asked for. Nothing in it can be changed (another path
   * inside the place, another revision) or moved to another file: a path-scoped
   * reader (a share) reads only what a list of a file they may read gave them.
   */
  private async mintId(projectId: string, place: string, filesPath: string, token: VersionToken): Promise<string> {
    const body = encode(token);
    return `${body}.${await this.deps.seal('files-version', idMessage(projectId, place, filesPath, body))}`;
  }

  private async versionOf(caller: FilesCaller, projectId: string, filesPath: string, id: string) {
    const located = await this.deps.activity.readablePlace(caller, projectId, filesPath);
    const [body, mac, extra] = String(id).split('.');
    // A forged, edited or another file's id: as if that version were never kept (404), whatever it names.
    if (!body || !mac || extra !== undefined) throw gone();
    const expected = await this.deps.seal('files-version', idMessage(projectId, located.info.place, filesPath, body));
    if (mac.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) throw gone();
    const token = decode<VersionToken>(body, validToken);
    if (!token || token.pl !== located.info.place || (token.k === 'g') !== (located.info.kind === 'repository')) throw gone();
    return { ...located, token };
  }

  private requireResources(): Pick<ProjectResourceService, 'restoreFiles'> {
    if (!this.deps.resources) throw new FileAccessError('Project data is unavailable on this server.');
    return this.deps.resources;
  }

  // ── Trash ──────────────────────────────────────────────────────────────────

  /** The places of a project the caller may read, by kind; `place` (a Files path or a place id) keeps one. */
  private async readablePlaces(caller: FilesCaller, projectId: string, place?: string): Promise<Map<string, PlaceInfo>> {
    const access = await caller.access(projectId);
    const out = new Map<string, PlaceInfo>();
    if (!access.read) return out;
    const layout = await this.deps.activity.layout(projectId);
    const wanted = place === undefined ? undefined : splitPath(place).join('/');
    for (const checkout of layout.checkouts)
      out.set(checkout.name, { kind: 'repository', place: checkout.name, segments: checkout.segments, branch: checkout.branch, role: checkout.role });
    if (access.data) for (const mount of layout.mounts)
      out.set(mount.id, { kind: 'data', place: mount.id, segments: mount.segments, name: mount.name, shape: mount.shape });
    if (wanted !== undefined) for (const [id, info] of out) if (id !== place && info.segments.join('/') !== wanted) out.delete(id);
    return out;
  }

  /** A project's Trash, newest first: what was deleted in the last 30 days and can still be restored. */
  async trash(caller: FilesCaller, projectId: string, options: { place?: string; cursor?: string; limit?: number } = {})
    : Promise<{ items: TrashView[]; next?: string }> {
    const places = await this.readablePlaces(caller, projectId, options.place);
    const after = decode<TrashCursor>(options.cursor, (value) => value && typeof value.at === 'number' && typeof value.id === 'string');
    const kinds = { data: [...places.values()].filter((info) => info.kind === 'data').map((info) => info.place),
      git: [...places.values()].filter((info) => info.kind === 'repository').map((info) => info.place) };
    const page = await trashRows(this.deps.store.db, projectId, { places: kinds, since: this.now() - TRASH_MS, limit: options.limit ?? 50, ...(after ? { after } : {}) });
    const labels = new Labels(this.deps.store);
    const actor = activityActor(caller.principal);
    const writable = new Map<string, Promise<boolean>>();
    const items: TrashView[] = [];
    for (const row of page.rows) {
      const info = places.get(row.place)!;
      const path = this.deps.activity.filesPath(info, row.path);
      const mayChange = await (writable.get(row.place) ?? writable.set(row.place, caller.mayWrite(projectId, info)).get(row.place)!);
      items.push({ id: row.id, name: basename(path), path, folder: parentOf(path), kind: row.kind, deletedAt: row.at, by: row.actor,
        ...await labels.of(row.actor).then((label) => label.actorLabel ? { byLabel: label.actorLabel } : {}),
        ...(actor && row.actor === actor ? { mine: true as const } : {}), ...(row.size !== undefined ? { size: row.size } : {}),
        ...(info.kind === 'repository' ? { git: true as const } : {}), mayChange });
    }
    return { items, ...(page.next ? { next: encode(page.next) } : {}) };
  }

  /** The items the caller may change, still in Trash; the others' errors (an unreadable place reads as not in Trash). */
  /** `restoring`: an item restored already goes on too (its restore answers where it landed: a retry succeeds). */
  private async changeable(caller: FilesCaller, projectId: string, ids: readonly string[], verb: string, restoring = false) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 1_000 || ids.some((id) => typeof id !== 'string')) throw new FileAccessError('ids must list 1 to 1,000 Trash items.');
    const places = await this.readablePlaces(caller, projectId);
    const candidates = new Map((await trashCandidates(this.deps.store.db, projectId, ids)).map((candidate) => [candidate.row.id, candidate]));
    const writable = new Map<string, Promise<boolean>>();
    const ok: Array<{ row: FileActivityRow; info: PlaceInfo }> = [];
    const failed: TrashItemResult[] = [];
    for (const id of new Set(ids)) {
      const candidate = candidates.get(id);
      const info = candidate && places.get(candidate.row.place);
      const out = candidate?.out && !(restoring && candidate.out === 'restored');
      if (!candidate || !info || out || candidate.row.at < this.now() - TRASH_MS) { failed.push({ id, error: 'Not in Trash.' }); continue; }
      const may = await (writable.get(info.place) ?? writable.set(info.place, caller.mayWrite(projectId, info)).get(info.place)!);
      if (!may) { failed.push({ id, error: refusal(info, verb).message }); continue; }
      ok.push({ row: candidate.row, info });
    }
    return { ok, failed };
  }

  /** Put Trash items back where they were ("name (restored)" when that name is taken). */
  async restore(caller: FilesCaller, projectId: string, ids: readonly string[], author: FileChangeAuthor)
    : Promise<{ restored: TrashItemResult[]; failed: TrashItemResult[] }> {
    const actor = activityActor(caller.principal);
    if (!actor) throw new FileAccessError('Only people and tasks restore from Trash.');
    const { ok, failed } = await this.changeable(caller, projectId, ids, 'Restoring', true);
    const restored: TrashItemResult[] = [];
    const byPlace = new Map<string, Array<{ row: FileActivityRow; info: PlaceInfo }>>();
    for (const item of ok) byPlace.set(item.info.place, [...byPlace.get(item.info.place) ?? [], item]);
    for (const items of byPlace.values()) {
      const info = items[0]!.info;
      if (info.kind === 'data') {
        const results = await this.requireResources().restoreFiles(info.place, items.map(({ row }) => ({ revisionId: row.previousVersion ?? '', path: row.path,
          to: row.path, free: true, restores: row.id })), { actor, via: 'files' }).catch((error) => items.map(() => ({ ok: false as const, error })));
        for (const [at, result] of results.entries()) {
          const { row } = items[at]!;
          if (!result.ok) { failed.push(failure(row.id, result.error)); continue; }
          restored.push({ id: row.id, path: this.deps.activity.filesPath(info, result.path) });
          await this.reshare(projectId, info, row, result.path);
        }
        continue;
      }
      // One restore of a repository at a time on this server, each checking Trash again first: an item asked twice
      // (a double-click, two tabs, a retry) is pushed once, and the second ask answers where the first put it.
      await this.oneAtATime(`${projectId}\n${info.place}`, async () => {
        const exits = await trashExits(this.deps.store.db, items.map(({ row }) => row.id));
        const pending = items.filter(({ row }) => {
          const exit = exits.get(row.id);
          if (!exit) return true;
          if (exit.how === 'restored') restored.push({ id: row.id, path: this.deps.activity.filesPath(info, exit.path ?? row.path) });
          else failed.push({ id: row.id, error: 'Not in Trash.' });
          return false;
        });
        if (!pending.length) return;
        try {
          const done = await this.deps.changes().restoreInBranches(projectId, pending.map(({ row }) => ({ repository: info.place, commit: row.previousVersion ?? '',
            from: row.path, to: row.path, free: true })), author, { mayCommit: async () => true });
          const version = done.commits[0]?.commit;
          // Git is outside the database: the records follow the push (as the log's own Git rows do).
          await leaveTrash(this.deps.store.db, pending.map(({ row }, at) => ({ activityId: row.id, projectId, place: info.place, how: 'restored' as const,
            ...(version ? { version } : {}), path: done.landed[at]!, at: this.now(), actor })));
          await this.deps.recordCommits?.(projectId, done.commits, caller.principal);
          for (const [at, { row }] of pending.entries()) {
            restored.push({ id: row.id, path: this.deps.activity.filesPath(info, done.landed[at]!) });
            await this.reshare(projectId, info, row, done.landed[at]!);
          }
        } catch (error) {
          for (const { row } of pending) failed.push(failure(row.id, error));
        }
      });
    }
    if (restored.length) await this.audit(caller, projectId, 'files.trash.restore', { items: restored });
    return { restored, failed };
  }

  /**
   * Shares and links the item's delete ended open again where it landed
   * (wiki features/project-files § Sharing). The restore stands if this fails:
   * they stay ended, as after Delete forever, and the failure is logged.
   */
  private async reshare(projectId: string, info: PlaceInfo, row: FileActivityRow, landed: string): Promise<void> {
    await restoreFileShares(this.deps.store.db, projectId, row.id, this.deps.activity.filesPath(info, row.path), this.deps.activity.filesPath(info, landed), this.now())
      .catch((error) => console.error('[file share] opening the shares a restored delete ended failed:', error instanceof Error ? error.message : error));
  }

  private readonly queues = new Map<string, Promise<void>>();
  /** Runs `work` after every earlier one of `key` on this server. */
  private async oneAtATime(key: string, work: () => Promise<void>): Promise<void> {
    const earlier = this.queues.get(key) ?? Promise.resolve();
    const mine = earlier.then(work, work);
    const settled = mine.catch(() => {});
    this.queues.set(key, settled);
    try { await mine; } finally { if (this.queues.get(key) === settled) this.queues.delete(key); }
  }

  /** Delete forever: out of Trash now; the bytes go when their 30 days end (no older version is rewritten). Undo: `undelete`. */
  async deleteForever(caller: FilesCaller, projectId: string, ids: readonly string[]): Promise<{ deleted: string[]; failed: TrashItemResult[] }> {
    const actor = activityActor(caller.principal);
    if (!actor) throw new FileAccessError('Only people and tasks change Trash.');
    const { ok, failed } = await this.changeable(caller, projectId, ids, 'Deleting forever');
    await leaveTrash(this.deps.store.db, ok.map(({ row, info }) => ({ activityId: row.id, projectId, place: info.place, how: 'deleted' as const, at: this.now(), actor })));
    if (ok.length) await this.audit(caller, projectId, 'files.trash.delete', { ids: ok.map(({ row }) => row.id) });
    return { deleted: ok.map(({ row }) => row.id), failed };
  }

  /** Undo Delete forever: back in Trash (while their versions still exist). */
  async undelete(caller: FilesCaller, projectId: string, ids: readonly string[]): Promise<{ returned: number }> {
    if (!Array.isArray(ids) || !ids.length || ids.length > 1_000) throw new FileAccessError('ids must list 1 to 1,000 Trash items.');
    const places = await this.readablePlaces(caller, projectId);
    const rows = await trashCandidates(this.deps.store.db, projectId, ids);
    const allowed: string[] = [];
    for (const { row, out } of rows) {
      const info = places.get(row.place);
      if (out === 'deleted' && info && await caller.mayWrite(projectId, info)) allowed.push(row.id);
    }
    const returned = await returnToTrash(this.deps.store.db, projectId, allowed);
    if (returned) await this.audit(caller, projectId, 'files.trash.undelete', { ids: allowed });
    return { returned };
  }

  /** Empty trash (of `place`, else every place the caller may change): one record per place. `undo` puts it back. */
  async empty(caller: FilesCaller, projectId: string, options: { place?: string } = {}): Promise<{ emptied: number; undo?: string }> {
    const actor = activityActor(caller.principal);
    if (!actor) throw new FileAccessError('Only people and tasks change Trash.');
    const places: string[] = [];
    for (const [id, info] of await this.readablePlaces(caller, projectId, options.place)) if (await caller.mayWrite(projectId, info)) places.push(id);
    if (!places.length) return { emptied: 0 };
    const emptied = await emptyTrash(this.deps.store.db, projectId, places, this.now(), actor, this.now());
    await this.audit(caller, projectId, 'files.trash.empty', { places: emptied });
    return { emptied: emptied.length, undo: encode(emptied) };
  }

  async undoEmpty(caller: FilesCaller, projectId: string, undo: string): Promise<{ undone: number }> {
    const emptied = decode<Array<{ place: string; upTo: number }>>(undo, (value) => Array.isArray(value) && value.length <= 1_000
      && value.every((entry) => entry && typeof entry.place === 'string' && typeof entry.upTo === 'number'));
    if (!emptied) throw new FileAccessError('undo must be what Empty trash answered.');
    const places = await this.readablePlaces(caller, projectId);
    const allowed: Array<{ place: string; upTo: number }> = [];
    for (const entry of emptied) {
      const info = places.get(entry.place);
      if (info && await caller.mayWrite(projectId, info)) allowed.push(entry);
    }
    const undone = await undoEmptyTrash(this.deps.store.db, projectId, allowed);
    if (undone) await this.audit(caller, projectId, 'files.trash.unempty', { places: allowed });
    return { undone };
  }

  private async audit(caller: FilesCaller, projectId: string, action: string, detail: Record<string, unknown>): Promise<void> {
    await this.deps.store.appendAudit({ principalId: caller.principal, action, scopeKey: `project:${projectId}`, detail });
  }
}

/** What a version id's MAC covers: the project, the place, the Files path it was listed for (normalized), the token. */
function idMessage(projectId: string, place: string, filesPath: string, body: string): string {
  return [projectId, place, splitPath(filesPath).join('/'), body].join('\0');
}

function gone(): FileNotFoundError { return new FileNotFoundError('That version is no longer kept.'); }

function refusal(info: PlaceInfo, what: string): FileAccessError {
  return new FileAccessError(info.kind === 'data' ? `${what} needs permission to change the project’s data (project:settings:write).`
    : `${what} needs permission to land work on ${info.branch} (merge-into:${info.branch}).`);
}

/** A restore's failure in the Files API's words (404 gone, 409 conflict, 403 refused). */
function failure(id: string, error: unknown): TrashItemResult {
  const said = restoreError(error);
  return { id, error: said.message, ...(said instanceof StorageQuotaError ? { storageFull: true as const } : {}) };
}

function restoreError(error: unknown): Error {
  // No room: the same 507 as every refusal for room (uploads, files/changes, the repository server).
  if (error instanceof RepositoryQuotaExceeded || error instanceof StorageQuotaError) return new StorageQuotaError();
  if (error instanceof EditRefused) return error.kind === 'missing' ? new FileNotFoundError(error.message.startsWith('That version') ? error.message : 'That version is no longer kept.')
    : error.kind === 'conflict' ? new FileConflictError(error.message) : new FileAccessError(error.message);
  if (error instanceof Error && error.name === 'NativeWriteUnavailable') return new FileAccessError('This data can’t be restored here: restore its whole version in Settings.');
  return error instanceof Error ? error : new Error(String(error));
}
