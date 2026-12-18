/**
 * The file activity log (wiki planned/files-drive D2, features/project-files §
 * Activity): one row per file change, written by the step that makes the
 * change — a data version's revision row, a Files commit, a task's landing —
 * so Recent, Versions and Trash read it instead of scanning anything.
 *
 * Pure: what a row is, how a version's changes are told from a tree diff, and
 * how a too-large change is folded into its folders. Rows live in
 * `file_activity` (src/store/file-activity.ts).
 */

import crypto from 'node:crypto';
import type { FileActivityChange, FileActivityInput } from './types.js';

export type FileActivityOp = FileActivityChange['op'];
export type FileActivityVia = NonNullable<FileActivityInput['via']>;
export type FileActivityKind = NonNullable<FileActivityChange['kind']>;
export const FILE_ACTIVITY_OPS: readonly FileActivityOp[] = ['add', 'change', 'delete', 'move'];
export const FILE_ACTIVITY_VIAS: readonly FileActivityVia[] = ['files', 'task', 'offline', 'import', 'sync'];

/** One row of the log, as stored and answered. */
export interface FileActivityRow {
  id: string;
  projectId: string;
  /** A repository's name in the project (its folder), or a data resource's attachment id. */
  place: string;
  /** Inside the place ('' = the place itself: a file-shaped data resource). */
  path: string;
  op: FileActivityOp;
  /** A move's old path, inside the same place. */
  fromPath?: string;
  kind: FileActivityKind;
  /** The data revision id, or the Git commit, that made the change. */
  version: string;
  /** The one it replaced (a data revision or the commit's first parent); none for a first version. */
  previousVersion?: string;
  /** What the file holds now: a data content identity, or a Git blob id. None for folders and deletes. */
  contentId?: string;
  size?: number;
  at: number;
  /** `user:<id>` or `task:<id>`. */
  actor: string;
  via: FileActivityVia;
}

/** At most this many rows describe one version: past it, changes fold into their folders (`foldChanges`). */
export const FILE_ACTIVITY_ROWS_MAX = 20_000;

/** A path as an index keeps it: hashed, because PostgreSQL's B-tree refuses a key over 2,704 bytes. */
export function pathHash(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 32);
}

/** A row's id: the same change recorded twice (a retried save, a second landing check) is one row. */
export function fileActivityId(projectId: string, place: string, version: string, path: string): string {
  return `fa_${crypto.createHash('sha256').update(`${projectId}\n${place}\n${version}\n${path}`).digest('hex').slice(0, 32)}`;
}

/** `user:<id>` or `task:<id>`: who a row names. Anything else is refused. */
export function validActor(value: unknown): value is string {
  // `link:<hash>`: a file dropped through an upload-only link (src/gateway/file-sharing.ts), by nobody known.
  return typeof value === 'string' && /^(?:user|task|link):[A-Za-z0-9_.@:-]{1,200}$/.test(value);
}

/** A relative path a row may hold: no leading slash, no `.`/`..`, no empty segment, no NUL. */
export function normalActivityPath(value: string): string | undefined {
  if (typeof value !== 'string' || value.includes('\u0000')) return undefined;
  const segments = value.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (segments.some((segment) => segment === '..')) return undefined;
  return segments.join('/');
}

/** The facts of one side of a tree diff the log needs (restic-native/tree-diff's NodeFacts). */
export interface DiffSide { type: 'file' | 'dir' | 'symlink' | 'other'; size?: number; identity?: string; tree?: string }
/** One path a tree diff found changed (restic-native/tree-diff's TreeChange). */
export interface DiffChange { path: string; op: 'add' | 'change' | 'delete'; before?: DiffSide; after?: DiffSide }

const kindOf = (side: DiffSide | undefined): FileActivityKind => side?.type === 'dir' ? 'folder' : side?.type === 'symlink' ? 'link' : 'file';
const under = (path: string, folder: string) => path.startsWith(`${folder}/`);
const basename = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/**
 * A version's changes as the log keeps them, from the tree diff between it
 * and the version it replaced (sorted by path, as diffTrees answers):
 * - a folder deleted is one row (what was inside goes with it);
 * - a folder that reappears elsewhere with the same tree id is one `move`
 *   (its contents are the same bytes: nothing inside changed);
 * - a file deleted and another added with the same content, the only such
 *   pair, is a `move` (a rename; with several candidates the same name wins,
 *   else none: two adds and a delete stay what they are);
 * - an added folder is a row, and so is each file added inside it.
 */
export function changesFromDiff(diff: readonly DiffChange[]): FileActivityChange[] {
  // Folders deleted or added whole.
  const deletedFolders = diff.filter((change) => change.op === 'delete' && change.before?.type === 'dir').map((change) => change.path);
  const addedFolders = diff.filter((change) => change.op === 'add' && change.after?.type === 'dir');
  // A folder's move: its old tree appears whole at a new path.
  const byTree = new Map<string, string[]>();
  for (const path of deletedFolders) {
    const tree = diff.find((change) => change.path === path && change.op === 'delete')!.before?.tree;
    if (tree) byTree.set(tree, [...(byTree.get(tree) ?? []), path]);
  }
  const folderMoves = new Map<string, string>(); // new path → old
  for (const added of addedFolders) {
    const tree = added.after?.tree;
    const from = tree ? byTree.get(tree) : undefined;
    if (!from?.length) continue;
    // Only the outermost: a moved folder's own subfolders come along.
    if ([...folderMoves.keys()].some((moved) => under(added.path, moved))) continue;
    const old = from.find((path) => basename(path) === basename(added.path)) ?? (from.length === 1 ? from[0]! : undefined);
    if (!old) continue;
    folderMoves.set(added.path, old);
    from.splice(from.indexOf(old), 1);
  }
  const movedFrom = new Set(folderMoves.values());
  const gone = (path: string) => deletedFolders.some((folder) => under(path, folder));
  const insideMove = (path: string) => [...folderMoves.keys()].some((folder) => under(path, folder));

  const out: FileActivityChange[] = [];
  const fileDeletes: DiffChange[] = [];
  const fileAdds: DiffChange[] = [];
  for (const change of diff) {
    // Inside a folder deleted, or moved whole: that folder's one row says it.
    if (change.op === 'delete' && gone(change.path)) continue;
    if (change.op === 'add' && insideMove(change.path)) continue;
    if (change.op === 'delete' && change.before?.type === 'dir') {
      if (!movedFrom.has(change.path)) out.push({ path: change.path, op: 'delete', kind: 'folder' });
      continue;
    }
    if (change.op === 'add' && change.after?.type === 'dir') {
      const from = folderMoves.get(change.path);
      out.push(from !== undefined ? { path: change.path, op: 'move', fromPath: from, kind: 'folder' } : { path: change.path, op: 'add', kind: 'folder' });
      continue;
    }
    if (change.op === 'delete' && change.before?.type === 'file') { fileDeletes.push(change); continue; }
    if (change.op === 'add' && change.after?.type === 'file') { fileAdds.push(change); continue; }
    out.push(row(change));
  }
  // Renames: one delete and one add of the same content.
  const addsByIdentity = new Map<string, DiffChange[]>();
  for (const add of fileAdds) if (add.after?.identity) addsByIdentity.set(add.after.identity, [...(addsByIdentity.get(add.after.identity) ?? []), add]);
  const deletesByIdentity = new Map<string, DiffChange[]>();
  for (const del of fileDeletes) if (del.before?.identity) deletesByIdentity.set(del.before.identity, [...(deletesByIdentity.get(del.before.identity) ?? []), del]);
  const paired = new Set<DiffChange>();
  for (const [identity, deletes] of deletesByIdentity) {
    const adds = (addsByIdentity.get(identity) ?? []).filter((add) => !paired.has(add));
    for (const del of deletes) {
      const sameName = adds.filter((add) => !paired.has(add) && basename(add.path) === basename(del.path));
      const open = adds.filter((add) => !paired.has(add));
      const add = sameName.length === 1 ? sameName[0] : deletes.length === 1 && open.length === 1 ? open[0] : undefined;
      if (!add) continue;
      paired.add(add); paired.add(del);
      out.push({ path: add.path, op: 'move', fromPath: del.path, kind: 'file', ...(add.after?.identity ? { contentId: add.after.identity } : {}),
        ...(add.after?.size !== undefined ? { size: add.after.size } : {}) });
    }
  }
  for (const change of [...fileDeletes, ...fileAdds]) if (!paired.has(change)) out.push(row(change));
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function row(change: DiffChange): FileActivityChange {
  const now = change.op === 'delete' ? undefined : change.after;
  // A deleted file keeps the size it had (Trash shows it).
  const sized = change.op === 'delete' ? change.before : now;
  return { path: change.path, op: change.op, kind: kindOf(change.after ?? change.before),
    ...(now?.type === 'file' && now.identity ? { contentId: now.identity } : {}),
    ...(sized?.type === 'file' && sized.size !== undefined ? { size: sized.size } : {}) };
}

/**
 * Changes past `max` rows folded into their folders: the deepest level at
 * which every change, named by its folder there, fits. A folder stands for
 * what changed inside it: `add` when it is new, `delete` when it went, else
 * `change`. A version that rewrote 1.6 M files is a few thousand folder rows,
 * not 1.6 M file rows (stated trade-off: those files' own histories start at
 * their next change).
 */
export function foldChanges(changes: readonly FileActivityChange[], max = FILE_ACTIVITY_ROWS_MAX): FileActivityChange[] {
  if (changes.length <= max) return [...changes];
  const deepest = Math.max(...changes.map((change) => change.path.split('/').length));
  for (let depth = deepest - 1; depth >= 1; depth--) {
    const folded = foldAt(changes, depth);
    if (folded.length <= max) return folded;
  }
  return foldAt(changes, 1).slice(0, max);
}

function foldAt(changes: readonly FileActivityChange[], depth: number): FileActivityChange[] {
  const out = new Map<string, FileActivityChange>();
  const folders = new Map<string, Set<FileActivityOp>>();
  for (const change of changes) {
    const segments = change.path.split('/');
    // A move out of its folder keeps its own row: its old path is in another folder.
    if (segments.length <= depth) { out.set(change.path, change); continue; }
    const folder = segments.slice(0, depth).join('/');
    folders.set(folder, (folders.get(folder) ?? new Set()).add(change.op));
  }
  for (const [folder, ops] of folders) {
    const own = out.get(folder);
    if (own) continue; // the folder's own row (added, deleted, moved) says it already
    out.set(folder, { path: folder, kind: 'folder', op: ops.size === 1 && (ops.has('add') || ops.has('delete')) ? [...ops][0]! : 'change' });
  }
  return [...out.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Who a caller is in the log: a person (`user:<id>`), or the task an agent works for (`task:<id>`). */
export function activityActor(principal: string | undefined): string | undefined {
  if (!principal) return undefined;
  if (validActor(principal)) return principal;
  const agent = /^task-agent:([^:]+)(?::|$)/.exec(principal);
  return agent && validActor(`task:${agent[1]}`) ? `task:${agent[1]}` : undefined;
}
