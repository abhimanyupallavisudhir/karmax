import { phase } from '../../util/phases.js';
import os from 'node:os';
import { acquire, type LockOptions } from './lock.js';
import type { NativeRepository, Snapshot } from './repository.js';
import { EditRefused, TreeEditor, type EditChange, type TreeEdit } from './tree-edit.js';
import { RepositoryWriter, type WriterStats } from './writer.js';

/**
 * A new version of a resource, written natively (wiki planned/files-drive
 * D1): the changes of one or more batches applied to the trees of its base
 * version, the new content stored, one index file, and a snapshot whose parent
 * is the base's (or, for a version kept in parts, a snapshot for each part the
 * changes touched; the others keep theirs). Everything happens under restic's
 * shared lock (lock.ts), so a `prune` never runs meanwhile, and a `backup`
 * beside it is as safe as two backups are.
 */

/** A change of a batch: a write's bytes come from `source` (a stream of any
 * size), or are `stored` already: blobs of this repository a resumable
 * upload's parts made (wiki features/project-files § Resumable uploads),
 * checked to be there, under the lock, before the file names them. */
export type FileEdit =
  | { op: 'write'; path: string; source: () => AsyncIterable<Uint8Array> | Iterable<Uint8Array>; expect?: string | null; mtime?: number }
  | { op: 'write'; path: string; stored: { content: string[]; size: number }; expect?: string | null; mtime?: number }
  | Exclude<TreeEdit, { op: 'write' }>;

/** A part of a version kept in parts: its snapshot, files and bytes. */
export interface VersionPart { snapshot: string; files: number; bytes: number }

/** The version changed: one snapshot, or parts; its totals (files and bytes) when known. */
export interface VersionBase { snapshot?: string; parts?: Record<string, VersionPart>; files?: number; bytes?: number }

/** What a batch became: its file changes, or why it was refused (nothing of it applied). */
export type BatchResult = { ok: true; changes: EditChange[] } | { ok: false; error: unknown };

export interface WrittenVersion {
  /** One snapshot (a version kept whole), or every part (unchanged ones as they were). */
  snapshot?: string; parts?: Record<string, VersionPart>;
  files: number; bytes: number;
  /** Bytes the repository grew by (new packs), as restic's `data_added_packed`. */
  added: number;
  /** Snapshots written, none of which a version names yet. */
  fresh: string[];
  results: BatchResult[];
  stats: WriterStats;
}

export interface WriteOptions {
  /** Keep the version in parts (an on-demand resource): which part a top-level entry belongs to. */
  partOf?: (node: { name: string; type: string }) => string;
  /** Refuse new data past the organization's quota. */
  quota: boolean;
  lock?: LockOptions;
  /** Called, still under the lock, when the write fails after sending
   * anything to be stored: the packs it stored that no index lists are
   * removed already (RepositoryWriter.abandon); a prune takes the rest.
   * `bytes`: what it stored (packed), an upper bound on what that leaves. */
  schedulePrune?: (bytes: number) => Promise<void>;
  /** Time, for tests. */
  now?: () => number;
}

/** Apply `batches` to `base` and write the new version; when none applies, no version is written (`snapshot`/`parts` undefined). */
export async function writeVersion(repository: NativeRepository, base: VersionBase | undefined, batches: readonly FileEdit[][],
  options: WriteOptions): Promise<WrittenVersion> {
  const now = options.now ?? Date.now;
  if (base?.parts && !options.partOf) throw new Error('a version kept in parts stays in parts');
  // What the version starts from is read while the lock settles (lock.ts), under it.
  const lock = await phase('native.lock', () => acquire(repository, options.lock, async () => {
    // A prune may have rewritten the index since it was read. Listed now,
    // after our lock was written, the index is current (and stays so while
    // the lock is held); a refresh begun before it may predate a prune.
    await phase('native.index', () => repository.refreshIndex({ fresh: true }));
    const baseSnapshots = new Map<string, Snapshot>();
    const roots: string[] = [];
    const partNames = base?.parts ? Object.keys(base.parts) : [];
    for (const id of base?.snapshot ? [base.snapshot] : partNames.map((name) => base!.parts![name]!.snapshot)) {
      // The current version's: there while it is current (forget keeps it, and a prune cannot run under this lock).
      const snapshot = await phase('native.base-snapshot', () => repository.snapshot(id, { cached: true }));
      baseSnapshots.set(id, snapshot);
      roots.push(snapshot.tree);
    }
    return { baseSnapshots, editor: await phase('native.trees-open', () => TreeEditor.open(repository, roots, now)) };
  }));
  const writer = new RepositoryWriter(repository, { quota: options.quota, held: () => lock.check() });
  try {
    const { baseSnapshots, editor } = lock.settled;
    const partOf = options.partOf;
    const before = new Map(editor.entries().map((node) => [node.name, partOf?.(node)]));
    const results: BatchResult[] = [];
    /** A refused batch stored blobs that nothing will name (they go into the index with the rest): a prune takes them. */
    let refusedStored = false;
    let refusedBytes = 0;
    for (const batch of batches) {
      const stored = writer.stats.dataBlobs + writer.stats.treeBlobs;
      const storedBytes = writer.stats.dataAddedPacked;
      try {
        const edits: TreeEdit[] = [];
        for (const edit of batch) {
          if (edit.op !== 'write') { edits.push(edit); continue; }
          const { content, size } = await phase('native.content', () => 'stored' in edit ? storedContent(repository, edit.stored) : writer.saveFile(edit.source()));
          edits.push({ op: 'write', path: edit.path, content, size, ...(edit.expect !== undefined ? { expect: edit.expect } : {}),
            ...(edit.mtime !== undefined ? { mtime: edit.mtime } : {}) });
        }
        results.push({ ok: true, changes: await phase('native.edit', () => editor.apply(edits)) });
      } catch (error) {
        if (!(error instanceof EditRefused)) {
          // Not the batch's own fault (storage, the network): nothing is written.
          throw error;
        }
        results.push({ ok: false, error });
        if (writer.stats.dataBlobs + writer.stats.treeBlobs > stored) { refusedStored = true; refusedBytes += writer.stats.dataAddedPacked - storedBytes; }
      }
    }
    if (refusedStored) await options.schedulePrune?.(refusedBytes);
    if (!results.some((result) => result.ok)) {
      await writer.flush();
      return { files: base?.files ?? 0, bytes: base?.bytes ?? 0, added: writer.stats.dataAddedPacked, fresh: [], results, stats: writer.stats };
    }
    const at = new Date(now()).toISOString();
    const template = baseSnapshots.values().next().value as Snapshot | undefined;
    const snapshotOf = (tree: string, parent: string | undefined, files: number, bytes: number): Snapshot => {
      const from = (parent && baseSnapshots.get(parent)) || template;
      const info = os.userInfo();
      return {
        time: at, ...(parent ? { parent } : {}), tree,
        paths: Array.isArray(from?.paths) && from.paths.length ? from.paths : ['/'],
        hostname: typeof from?.hostname === 'string' ? from.hostname : 'tavya',
        username: typeof from?.username === 'string' ? from.username : info.username,
        ...(typeof from?.uid === 'number' ? { uid: from.uid } : {}), ...(typeof from?.gid === 'number' ? { gid: from.gid } : {}),
        ...(Array.isArray(from?.tags) ? { tags: from.tags } : {}),
        program_version: 'tavya (restic format, written natively)',
        summary: { backup_start: at, backup_end: new Date(now()).toISOString(), files_new: 0, files_changed: 0, files_unmodified: 0,
          dirs_new: 0, dirs_changed: 0, dirs_unmodified: 0, data_blobs: writer.stats.dataBlobs, tree_blobs: writer.stats.treeBlobs,
          data_added: writer.stats.dataAdded, data_added_packed: writer.stats.dataAddedPacked,
          // Never below zero: restic reads these as unsigned and refuses the whole repository over a negative one
          // (a base whose totals were unknown, then a delete; found by C1's tests).
          total_files_processed: Math.max(0, files), total_bytes_processed: Math.max(0, bytes) },
      };
    };
    if (!partOf) {
      const delta = [...editor.deltas.values()].reduce((sum, one) => ({ files: sum.files + one.files, bytes: sum.bytes + one.bytes }), { files: 0, bytes: 0 });
      const tree = await phase('native.trees-save', async () => editor.saveRoot(writer, await editor.save(writer)));
      const files = Math.max(0, (base?.files ?? 0) + delta.files), bytes = Math.max(0, (base?.bytes ?? 0) + delta.bytes);
      const [snapshot] = (await phase('native.finish', () => writer.finish([snapshotOf(tree, base?.snapshot, files, bytes)]))).snapshots as [string];
      return { snapshot, files, bytes, added: writer.stats.dataAddedPacked, fresh: [snapshot], results, stats: writer.stats };
    }
    // In parts: the parts a change touched (where a touched entry was, or is now) get new snapshots.
    const after = new Map(editor.entries().map((node) => [node.name, partOf(node)]));
    const changed = new Set<string>();
    const recount = new Set<string>();
    for (const name of editor.touched) {
      const was = before.get(name), is = after.get(name);
      if (was !== undefined) changed.add(was);
      if (is !== undefined) changed.add(is);
      if (was !== undefined && is !== undefined && was !== is) { recount.add(was); recount.add(is); }
    }
    // A base kept whole becomes parts: every part is new, and counted.
    const whole = !base?.parts;
    const parts: Record<string, VersionPart> = {};
    for (const [name, part] of Object.entries(base?.parts ?? {})) if (!changed.has(name)) parts[name] = part;
    const members = new Map<string, string[]>();
    for (const [name, part] of after) if (whole || changed.has(part)) members.set(part, [...members.get(part) ?? [], name]);
    // Totals first: counting reads trees as they are in memory, before they are saved.
    const totals = new Map<string, { files: number; bytes: number }>();
    for (const [name, names] of members) {
      const prior = base?.parts?.[name];
      if (whole || !prior || recount.has(name)) { totals.set(name, await phase('native.count', () => editor.countEntries(names))); continue; }
      const total = { files: prior.files, bytes: prior.bytes };
      for (const [entry, delta] of editor.deltas) if ((after.get(entry) ?? before.get(entry)) === name) { total.files += delta.files; total.bytes += delta.bytes; }
      totals.set(name, total);
    }
    const entries = new Map((await phase('native.trees-save', () => editor.save(writer))).map((node) => [node.name, node]));
    const fresh: string[] = [];
    const pending: Array<{ name: string; tree: string; files: number; bytes: number; parent?: string }> = [];
    for (const [name, names] of members) {
      const prior = base?.parts?.[name];
      pending.push({ name, tree: await phase('native.trees-save', () => editor.saveRoot(writer, names.map((entry) => entries.get(entry)!))), ...totals.get(name)!,
        ...(prior ? { parent: prior.snapshot } : whole && base?.snapshot ? { parent: base.snapshot } : {}) });
    }
    const written = (await phase('native.finish', () => writer.finish(pending.map((part) => snapshotOf(part.tree, part.parent, part.files, part.bytes))))).snapshots;
    for (const [i, part] of pending.entries()) {
      const snapshot = written[i]!;
      parts[part.name] = { snapshot, files: part.files, bytes: part.bytes };
      fresh.push(snapshot);
    }
    const files = Object.values(parts).reduce((sum, part) => sum + part.files, 0), bytes = Object.values(parts).reduce((sum, part) => sum + part.bytes, 0);
    return { parts, files, bytes, added: writer.stats.dataAddedPacked, fresh, results, stats: writer.stats };
  } catch (error) {
    await abandoned(writer, error, options.schedulePrune);
    throw error;
  } finally { await phase('native.unlock', () => lock.release()); }
}

/** A write that failed: what its writer stored and no index lists goes now;
 * if it sent anything, a prune is asked for (the rest, and anything stored
 * after it gave up waiting). Never hides the write's own error. */
export async function abandoned(writer: RepositoryWriter, error: unknown, schedulePrune?: (bytes: number) => Promise<void>): Promise<void> {
  await writer.abandon(error).catch(() => undefined);
  if (writer.stored) await schedulePrune?.(writer.stats.dataAddedPacked).catch((failure: unknown) =>
    console.warn(`native restic writer: prune not scheduled: ${failure instanceof Error ? failure.message : String(failure)}`));
}

/** Blobs an upload stored, if every one is still there (the index was read
 * under this lock) and they hold the size it declared; else the write is
 * refused: a prune took them after the upload expired. */
async function storedContent(repository: NativeRepository, stored: { content: string[]; size: number }): Promise<{ content: string[]; size: number }> {
  const gone = () => new EditRefused('the upload expired before it was saved: upload the file again', 'missing');
  if (stored.content.some((id) => !repository.has(id, 'data'))) throw gone();
  if (await repository.contentSize(stored.content) !== stored.size) throw gone();
  return { content: [...stored.content], size: stored.size };
}
