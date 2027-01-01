import { contentIdentity } from './identity.js';
import { RepositoryIntegrityError } from './format.js';
import type { NativeRepository } from './repository.js';
import type { RepositoryWriter } from './writer.js';

/**
 * Changing a version's folders without restoring it (wiki planned/files-drive
 * D1): the trees on the way to each change are read, changed in memory and
 * written again; every other folder keeps its tree id, so a change costs the
 * depth of its path, not the size of the resource. A move or rename is a tree
 * edit (no bytes); a copy points at the same blobs and subtrees (no bytes).
 *
 * The rules are those of a world's files (project-file-changes.ts
 * WORLD_CHANGES): a write makes the folders on its way and replaces a file
 * (keeping its mode and owner) but never a folder; nothing goes into Git's or
 * tavya's own folders; a folder cannot go inside itself. A batch is applied
 * whole or not at all (`apply` undoes what it did before refusing).
 */

/** One change, paths relative to the version's root. A write's bytes are
 * already saved: it names their blobs. `expect`: the content identity it
 * replaces (an editor's save), or null when nothing may be there yet.
 * `mtime`: the file's own modified time (epoch ms; an import keeps the
 * source's), else the version's time. */
export type TreeEdit =
  | { op: 'write'; path: string; content: string[]; size: number; expect?: string | null; mtime?: number }
  | { op: 'mkdir'; path: string }
  /** `expect`: the content identity the file must still have (a sync client deletes only what it saw). `seen`: the
   * activity log's seq a sync client read to (a folder deleted as it saw it); the version's writer checks it against the
   * log (ResourceService.changeFiles), not this editor. */
  | { op: 'delete'; path: string; expect?: string; seen?: number }
  | { op: 'copy' | 'move'; from: string; to: string }
  | GraftEdit;

/**
 * A file or folder of an earlier version put back (Versions and Trash, wiki
 * planned/files-drive D3, D4): its node, read from `from.snapshot` (a snapshot
 * of the same repository, read under the write's lock) at `from.path`, placed
 * at `path` — no bytes move, its blobs and subtrees are the repository's
 * already. `expect`: the content identity the file must have there. Something
 * at `path` already: `free` puts it beside it as "name (restored)"; otherwise
 * a file replaces a file (a version restored), never a folder.
 */
export interface GraftEdit { op: 'graft'; path: string; from: { snapshot: string; path: string }; expect?: string; free?: boolean;
  /** Keep the node exactly as it was saved, its times too, also over a file already there: a world's own file laid onto a
   * part it never fetched (resource-on-demand.ts overlayPart), not a version restored. */
  asSaved?: boolean }

/** What a change did to one file or folder (the file activity log's row, D2). */
export interface EditChange { path: string; op: 'add' | 'change' | 'delete' | 'move'; fromPath?: string; kind?: 'file' | 'folder' | 'link'; contentId?: string; size?: number }

/** A change that cannot be made: `conflict` (something is in the way, or
 * changed since it was opened), `missing` (nothing there), `refused` (never allowed). */
export class EditRefused extends Error {
  constructor(message: string, readonly kind: 'conflict' | 'missing' | 'refused') { super(message); this.name = 'EditRefused'; }
}

/** A node as stored: its JSON fields (numbers past 2^53 kept as raw JSON). */
type Node = Record<string, unknown> & { name: string; type: string };
/** The folder a dir node's subtree holds, once it is read (never serialized). */
const DIR = Symbol('dir');
type Loaded = Node & { [DIR]?: Folder };

/** A folder read into memory: its nodes by name; `changed` once an entry was added, removed or replaced. */
class Folder {
  constructor(readonly nodes: Map<string, Loaded>, public changed: boolean, readonly tree?: string) {}
}

const HIDDEN = new Set(['.git', '.karmax-injection']);
const DIR_MODE = 2147484141; // os.ModeDir | 0755, as restic stores it
const FILE_MODE = 420; // 0644
const EMPTY_TREE = '{"nodes":[]}\n';

/** JSON text kept as it is when stringified (Node 21+; not yet in TypeScript's lib). */
const rawJSON = (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON;

/** A JSON number of 16+ digits: after a key, in an array, or after spaces there (a string may match too: then the parse is only slower). */
const WIDE_NUMBER = /[:,[]\s*-?\d{16,}/;

/** Parse a tree blob keeping every number exact (restic's inodes and device ids are 64-bit). */
export function parseTree(plain: Buffer): Node[] {
  const text = plain.toString('utf8');
  // Only a number of 16+ digits can pass 2^53; a digit run inside a string (a
  // content id's hex) is no number, and the exact parse costs ~6× JSON.parse.
  const exact = WIDE_NUMBER.test(text)
    ? JSON.parse(text, (_key, value, context?: { source?: string }) =>
      typeof value === 'number' && !Number.isSafeInteger(value) && context?.source ? rawJSON(context.source) : value)
    : JSON.parse(text);
  if (!exact || (exact.nodes !== null && !Array.isArray(exact.nodes))) throw new RepositoryIntegrityError('a tree is malformed');
  return (exact.nodes ?? []) as Node[];
}

/** A tree's JSON as restic writes it: nodes sorted by name (bytewise, as Go compares strings), then a newline. */
export function treeJson(nodes: Iterable<Node>): string {
  const sorted = [...nodes].map((node) => ({ node, key: Buffer.from(node.name, 'utf8') })).sort((a, b) => Buffer.compare(a.key, b.key));
  return `{"nodes":[${sorted.map(({ node }) => JSON.stringify(node)).join(',')}]}\n`;
}

/** restic's time format (RFC 3339 with nanoseconds, UTC). */
function timestamp(at: number): string { return new Date(at).toISOString().replace(/\.(\d{3})Z$/, '.$1000000Z'); }

/** Totals of a part of the version that changed: files and bytes added (negative: removed). */
export interface Delta { files: number; bytes: number }

export class TreeEditor {
  private readonly root: Folder;
  /** Undo steps of the batch being applied. */
  private undo: Array<() => void> = [];
  /** Top-level names a change touched (the parts it touched, on demand). */
  readonly touched = new Set<string>();
  /** Files and bytes added under each top-level name. */
  readonly deltas = new Map<string, Delta>();

  /** `roots`: the version's root trees (one, or one per part: their entries together). */
  private constructor(private readonly repository: NativeRepository, root: Folder, private readonly now: () => number) { this.root = root; }

  static async open(repository: NativeRepository, roots: readonly string[], now: () => number = Date.now): Promise<TreeEditor> {
    const nodes = new Map<string, Loaded>();
    for (const tree of roots) for (const node of await readTree(repository, tree)) nodes.set(node.name, node);
    return new TreeEditor(repository, new Folder(nodes, false, roots.length === 1 ? roots[0] : undefined), now);
  }

  /** The version's top-level entries now. */
  entries(): Node[] { return [...this.root.nodes.values()]; }

  /** Apply a batch, all of it or none; the file changes it made. */
  async apply(batch: readonly TreeEdit[]): Promise<EditChange[]> {
    this.undo = [];
    const changes: EditChange[] = [];
    const touched = new Set(this.touched);
    const deltas = new Map([...this.deltas].map(([name, delta]) => [name, { ...delta }]));
    try {
      for (const edit of batch) await this.one(edit, changes);
      return changes;
    } catch (error) {
      for (const step of this.undo.reverse()) step();
      this.touched.clear(); for (const name of touched) this.touched.add(name);
      this.deltas.clear(); for (const [name, delta] of deltas) this.deltas.set(name, delta);
      throw error;
    } finally { this.undo = []; }
  }

  private async one(edit: TreeEdit, changes: EditChange[]): Promise<void> {
    if (edit.op === 'write') {
      const { folder, name, owner: parent } = await this.place(edit.path, true, changes);
      const existing = folder.nodes.get(name);
      const leaf = edit.path.split('/').pop()!;
      if (existing?.type === 'dir') throw new EditRefused(`${edit.path} is a folder.`, 'conflict');
      if (edit.expect === null && existing) throw new EditRefused(`${leaf} already exists.`, 'conflict');
      if (edit.expect && !existing) throw new EditRefused(`${leaf} was deleted since you opened it.`, 'conflict');
      if (edit.expect && (existing!.type !== 'file' || contentIdentity(contents(existing!)) !== edit.expect))
        throw new EditRefused(`${leaf} changed since you opened it.`, 'conflict');
      const owner = existing?.type === 'file' ? existing : parent;
      const at = timestamp(this.now());
      const modified = edit.mtime !== undefined && Number.isFinite(edit.mtime) && edit.mtime >= 0 ? timestamp(edit.mtime) : at;
      const node: Node = { name, type: 'file', mode: existing?.type === 'file' && typeof existing.mode === 'number' ? existing.mode : FILE_MODE,
        mtime: modified, atime: at, ctime: at, ...ownership(owner), ...(edit.size ? { size: edit.size } : {}), links: 1, content: edit.content };
      this.set(folder, name, node);
      const old = existing?.type === 'file' ? numberOf(existing.size) : 0;
      this.add(edit.path, existing?.type === 'file' ? 0 : 1, edit.size - old);
      changes.push({ path: edit.path, op: existing ? 'change' : 'add', kind: 'file', contentId: contentIdentity(edit.content), size: edit.size });
    } else if (edit.op === 'mkdir') {
      const { folder, name, owner } = await this.place(edit.path, true, changes);
      if (folder.nodes.has(name)) throw new EditRefused(`${edit.path} already exists.`, 'conflict');
      this.set(folder, name, this.newFolder(name, owner));
      this.touch(edit.path);
      changes.push({ path: edit.path, op: 'add', kind: 'folder' });
    } else if (edit.op === 'delete') {
      const { folder, name } = await this.place(edit.path, false, changes);
      const node = folder.nodes.get(name);
      if (!node) throw new EditRefused(`Nothing at ${edit.path}`, 'missing');
      if (edit.expect !== undefined && (node.type !== 'file' || contentIdentity(contents(node)) !== edit.expect))
        throw new EditRefused(`${edit.path.split('/').pop()} changed since you opened it.`, 'conflict');
      const counted = await this.count(node);
      this.remove(folder, name);
      this.add(edit.path, -counted.files, -counted.bytes);
      // A folder's row keeps what it held (Trash shows its size).
      changes.push({ path: edit.path, op: 'delete', ...describe(node), ...(node.type === 'dir' ? { size: counted.bytes } : {}) });
    } else if (edit.op === 'graft') {
      await this.graft(edit, changes);
    } else {
      const from = await this.place(edit.from, false, changes);
      const node = from.folder.nodes.get(from.name);
      if (!node) throw new EditRefused(`Nothing at ${edit.from}`, 'missing');
      if (edit.to === edit.from || edit.to.startsWith(`${edit.from}/`)) throw new EditRefused('A folder can’t go inside itself.', 'conflict');
      const to = await this.place(edit.to, true, changes);
      if (to.folder.nodes.has(to.name)) throw new EditRefused(`${edit.to} already exists.`, 'conflict');
      const counted = top(edit.from) === top(edit.to) && edit.op === 'move' ? { files: 0, bytes: 0 } : await this.count(node);
      if (edit.op === 'move') {
        this.remove(from.folder, from.name);
        this.set(to.folder, to.name, { ...node, name: to.name });
        this.add(edit.from, -counted.files, -counted.bytes);
        this.add(edit.to, counted.files, counted.bytes);
        changes.push({ path: edit.to, op: 'move', fromPath: edit.from, ...describe(node) });
      } else {
        this.set(to.folder, to.name, { ...copyLoaded(node), name: to.name });
        this.add(edit.to, counted.files, counted.bytes);
        changes.push({ path: edit.to, op: 'add', ...describe(node) });
        if (node.type === 'dir') await this.walk(node, edit.to, (path, child) => { changes.push({ path, op: 'add', ...describe(child) }); });
      }
    }
  }

  private async graft(edit: GraftEdit, changes: EditChange[]): Promise<void> {
    const node = await this.nodeIn(edit.from.snapshot, edit.from.path);
    if (!node || (node.type !== 'file' && node.type !== 'dir' && node.type !== 'symlink'))
      throw new EditRefused(`${edit.from.path || 'That'} is not in that version any more.`, 'missing');
    if (edit.expect && (node.type !== 'file' || contentIdentity(contents(node)) !== edit.expect))
      throw new EditRefused(`${edit.from.path} is not in that version any more.`, 'missing');
    const placed = await this.place(edit.path, true, changes);
    let name = placed.name;
    const existing = placed.folder.nodes.get(name);
    if (existing && edit.free) name = await this.freeName(placed.folder, name);
    else if (existing && (existing.type === 'dir' || node.type === 'dir')) throw new EditRefused(`${edit.path} already exists.`, 'conflict');
    const path = [...edit.path.split('/').slice(0, -1), name].join('/');
    const replaced = name === placed.name ? placed.folder.nodes.get(name) : undefined;
    // A version restored over the file is a new version of it: modified now. A Trash item comes back as it was.
    const at = timestamp(this.now());
    const graft: Loaded = { ...node, name, ...(replaced && !edit.asSaved ? { mtime: at, ctime: at } : {}) };
    const counted = await this.count(graft);
    const before = replaced ? await this.count(replaced) : { files: 0, bytes: 0 };
    this.set(placed.folder, name, graft);
    this.add(path, counted.files - before.files, counted.bytes - before.bytes);
    if (node.type === 'dir') changes.push({ path, op: 'add', kind: 'folder', size: counted.bytes });
    else changes.push({ path, op: replaced ? 'change' : 'add', ...describe(graft) });
  }

  /** The node at `path` of a snapshot (an earlier version), or undefined; '' is a file-shaped version's one file. */
  private async nodeIn(snapshot: string, path: string): Promise<Node | undefined> {
    let tree: string;
    try { tree = (await this.repository.snapshot(snapshot)).tree; }
    catch { throw new EditRefused('That version is no longer kept.', 'missing'); }
    const segments = path ? path.split('/') : [];
    if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return undefined;
    let nodes = await readTree(this.repository, tree);
    if (!segments.length) return nodes.length === 1 ? nodes[0] : undefined;
    for (let at = 0; at < segments.length; at++) {
      const node = nodes.find((candidate) => candidate.name === segments[at]);
      if (!node || at === segments.length - 1) return node;
      if (node.type !== 'dir' || typeof node.subtree !== 'string') return undefined;
      nodes = await readTree(this.repository, node.subtree);
    }
    return undefined;
  }

  /** "name (restored).ext", then "(restored 2)"…: the first a folder does not hold. */
  private async freeName(folder: Folder, name: string): Promise<string> {
    const dot = name.lastIndexOf('.');
    const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
    for (let n = 1; ; n++) {
      const candidate = `${stem} (restored${n > 1 ? ` ${n}` : ''})${ext}`;
      if (!folder.nodes.has(candidate)) return candidate;
    }
  }

  /** Write every folder that changed, deepest first; the version's new top-level entries. */
  async save(writer: RepositoryWriter): Promise<Node[]> {
    await this.saveFolder(this.root, writer);
    return this.entries().map(strip);
  }

  /** A tree for some of the top-level entries (a part's root), saved. */
  async saveRoot(writer: RepositoryWriter, nodes: Node[]): Promise<string> {
    return writer.saveTree(nodes.length ? treeJson(nodes.map(strip)) : EMPTY_TREE);
  }

  /** Saves the changed folders under `folder`; whether any did change. */
  private async saveFolder(folder: Folder, writer: RepositoryWriter): Promise<boolean> {
    let changed = folder.changed;
    for (const [name, node] of folder.nodes) {
      const child = node[DIR];
      if (!child || !(await this.saveFolder(child, writer))) continue;
      const subtree = await writer.saveTree(treeJson([...child.nodes.values()].map(strip)));
      const saved: Loaded = { ...node, subtree, ...(child.changed ? { mtime: timestamp(this.now()) } : {}) };
      // Saved: the folder now is that tree, unchanged from here on.
      saved[DIR] = new Folder(child.nodes, false, subtree);
      folder.nodes.set(name, saved);
      changed = true;
    }
    return changed;
  }

  /** The folder holding `path` and its name there; with `make`, the folders on the way are made. */
  private async place(path: string, make: boolean, changes: EditChange[]): Promise<{ folder: Folder; name: string; owner?: Node }> {
    const segments = path.split('/');
    if (segments.some((segment) => !segment || segment === '.' || segment === '..' || HIDDEN.has(segment)))
      throw new EditRefused('That path can’t be changed.', 'refused');
    let folder = this.root;
    // Whose new files are made here: the folder's own node (at the top level, any entry's).
    let owner: Node | undefined = [...this.root.nodes.values()].find((node) => node.type === 'dir' || node.type === 'file');
    for (let at = 0; at < segments.length - 1; at++) {
      const name = segments[at]!;
      const node = folder.nodes.get(name);
      const where = segments.slice(0, at + 1).join('/');
      if (!node) {
        if (!make) throw new EditRefused(`Nothing at ${segments.slice(0, -1).join('/')}`, 'missing');
        const made = this.newFolder(name, owner);
        this.set(folder, name, made);
        this.touch(where);
        changes.push({ path: where, op: 'add', kind: 'folder' });
        folder = made[DIR]!;
        owner = made;
        continue;
      }
      if (node.type === 'file') throw new EditRefused(`${where} is a file.`, 'conflict');
      if (node.type !== 'dir') throw new EditRefused(`${where} isn’t a folder.`, 'refused');
      folder = await this.open(node);
      owner = node;
    }
    return { folder, name: segments.at(-1)!, owner };
  }

  /** A dir node's folder, read once. */
  private async open(node: Loaded): Promise<Folder> {
    if (node[DIR]) return node[DIR];
    const tree = typeof node.subtree === 'string' ? node.subtree : undefined;
    if (!tree) throw new RepositoryIntegrityError('a folder without a tree');
    const folder = new Folder(new Map((await readTree(this.repository, tree)).map((child) => [child.name, child as Loaded])), false, tree);
    node[DIR] = folder;
    return folder;
  }

  private newFolder(name: string, owner: Node | undefined): Loaded {
    const at = timestamp(this.now());
    const node: Loaded = { name, type: 'dir', mode: DIR_MODE, mtime: at, atime: at, ctime: at, ...ownership(owner), content: null, subtree: null };
    node[DIR] = new Folder(new Map(), true);
    return node;
  }

  private set(folder: Folder, name: string, node: Loaded): void {
    const before = folder.nodes.get(name), changed = folder.changed;
    folder.nodes.set(name, node);
    folder.changed = true;
    this.undo.push(() => { if (before) folder.nodes.set(name, before); else folder.nodes.delete(name); folder.changed = changed; });
  }

  private remove(folder: Folder, name: string): void {
    const before = folder.nodes.get(name)!, changed = folder.changed;
    folder.nodes.delete(name);
    folder.changed = true;
    this.undo.push(() => { folder.nodes.set(name, before); folder.changed = changed; });
  }

  private touch(path: string): void { this.touched.add(top(path)); }

  private add(path: string, files: number, bytes: number): void {
    this.touch(path);
    const delta = this.deltas.get(top(path)) ?? { files: 0, bytes: 0 };
    delta.files += files; delta.bytes += bytes;
    this.deltas.set(top(path), delta);
  }

  /** Files and bytes under some of the top-level entries (before `save`). */
  async countEntries(names: Iterable<string>): Promise<Delta> {
    const total = { files: 0, bytes: 0 };
    for (const name of names) {
      const node = this.root.nodes.get(name);
      if (!node) continue;
      const counted = await this.count(node);
      total.files += counted.files; total.bytes += counted.bytes;
    }
    return total;
  }

  /** Files and their bytes in a node (a folder: everything under it). */
  private async count(node: Loaded): Promise<Delta> {
    if (node.type === 'file') return { files: 1, bytes: numberOf(node.size) };
    const total = { files: 0, bytes: 0 };
    if (node.type === 'dir') await this.walk(node, '', (_path, child) => { if (child.type === 'file') { total.files++; total.bytes += numberOf(child.size); } });
    return total;
  }

  /** Every node under a folder node, with its path below `prefix`. */
  private async walk(node: Loaded, prefix: string, visit: (path: string, node: Node) => void): Promise<void> {
    const children = node[DIR] ? [...node[DIR].nodes.values()]
      : await this.repository.tree(typeof node.subtree === 'string' ? node.subtree : '') as Loaded[];
    for (const child of children) {
      const path = prefix ? `${prefix}/${child.name}` : child.name;
      visit(path, child);
      if (child.type === 'dir') await this.walk(child, path, visit);
    }
  }
}

async function readTree(repository: NativeRepository, id: string): Promise<Node[]> {
  return parseTree(await repository.blob(id, 'tree'));
}

/** A node with what was read under it copied, so changing one copy never changes the other. */
function copyLoaded(node: Loaded): Loaded {
  const copy: Loaded = { ...node };
  const folder = node[DIR];
  if (folder) copy[DIR] = new Folder(new Map([...folder.nodes].map(([name, child]) => [name, copyLoaded(child)])), folder.changed, folder.tree);
  return copy;
}

/** A node as written: without what was read under it. */
function strip(node: Loaded): Node {
  if (!(DIR in node)) return node;
  const { [DIR]: _folder, ...plain } = node;
  return plain as Node;
}

function ownership(node: Node | undefined): Record<string, unknown> {
  if (!node) return { uid: 0, gid: 0 };
  return { uid: node.uid ?? 0, gid: node.gid ?? 0, ...(node.user ? { user: node.user } : {}), ...(node.group ? { group: node.group } : {}) };
}

function contents(node: Node): string[] { return Array.isArray(node.content) ? node.content as string[] : []; }
function numberOf(value: unknown): number { return typeof value === 'number' ? value : Number(value ?? 0) || 0; }
function top(path: string): string { return path.split('/')[0]!; }

function describe(node: Node): Pick<EditChange, 'kind' | 'contentId' | 'size'> {
  if (node.type === 'dir') return { kind: 'folder' };
  if (node.type === 'file') return { kind: 'file', contentId: contentIdentity(contents(node)), size: numberOf(node.size) };
  return { kind: 'link' };
}
