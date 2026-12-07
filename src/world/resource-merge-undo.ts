/**
 * A merge into a world's copy of a resource writes the incoming files
 * straight into it (restic restore into the copy). One that fails partway — a
 * full disk, an error, a cancel, a killed worker — must not leave those files
 * there: they would read as the task's own changes from then on. pramana #227
 * (2026-12-06): a restore of a 184 GB newer version filled the disk and left
 * ~510k partial files (29.5 GB) in a copy the task never touched; every later
 * Review saved them as its own work.
 *
 * So before a merge writes anything it records, in the world, how to put the
 * copy back: which files to remove (those the merge adds) and which to
 * restore from which snapshot (the copy's own version of every other path it
 * writes). By construction none of them is a change of the copy's own. The
 * record is removed once the merge has finished; on failure the merge undoes
 * itself, and a record left by a merge that never got to (a killed worker) is
 * undone the next time anything reads or saves the copy
 * (ProjectResourceService.recoverMerge; wiki features/resource-storage § Fast sync).
 */
import path from 'node:path';
import type { World } from './types.js';
import { ensureWorldExcluded } from './secret-exclude.js';

export interface MergeUndo {
  /** The copy's absolute path in the world. */
  path: string;
  /** The restic repository (name) and snapshot holding the copy's own version of `restore`. */
  repository: string;
  snapshot: string;
  /** Paths the merge may overwrite or delete: restored from `snapshot`. */
  restore: string[];
  /** Files the merge adds: removed. */
  remove: string[];
  /** Folders the merge adds: removed once empty. */
  addedDirectories: string[];
}

/** Where an attachment's undo record is kept in a world (one copy per attachment). */
export function undoFolder(attachmentId: string): string {
  return `.karmax-injection/resource-merge-undo/${attachmentId.replace(/[^A-Za-z0-9_-]/g, '_')}`;
}

const list = (paths: string[]) => paths.map((file) => `${file}\0`).join('');
const unlist = (text: string) => text.split('\0').filter(Boolean);

/** Record how to undo a merge, before it writes anything. The record exists
 * only once `meta.json`, written last, does. */
export async function writeUndo(world: World, attachmentId: string, undo: MergeUndo): Promise<void> {
  const folder = undoFolder(attachmentId);
  await ensureWorldExcluded(world, '.karmax-injection').catch(() => undefined);
  await world.exec('rm', ['-rf', '--', folder], { cwd: world.handle.root });
  await world.writeFile(`${folder}/restore`, list(undo.restore));
  await world.writeFile(`${folder}/remove`, list(undo.remove));
  await world.writeFile(`${folder}/dirs`, list(undo.addedDirectories));
  await world.writeFile(`${folder}/meta.json`, JSON.stringify({ path: undo.path, repository: undo.repository, snapshot: undo.snapshot }));
}

/** A merge's undo record left in the world, if any. */
export async function readUndo(world: World, attachmentId: string): Promise<MergeUndo | undefined> {
  const folder = undoFolder(attachmentId);
  let meta: { path?: unknown; repository?: unknown; snapshot?: unknown };
  try { meta = JSON.parse(await world.readFile(`${folder}/meta.json`)); } catch { return undefined; }
  if (typeof meta.path !== 'string' || typeof meta.repository !== 'string' || typeof meta.snapshot !== 'string') return undefined;
  const read = async (name: string) => unlist(await world.readFile(`${folder}/${name}`).catch(() => ''));
  return { path: meta.path, repository: meta.repository, snapshot: meta.snapshot,
    restore: await read('restore'), remove: await read('remove'), addedDirectories: await read('dirs') };
}

/** The merge finished, or was undone: forget its record. */
export async function clearUndo(world: World, attachmentId: string): Promise<void> {
  await world.exec('rm', ['-rf', '--', undoFolder(attachmentId)], { cwd: world.handle.root }).catch(() => undefined);
}

/** Whether `file` (relative) is inside the copy: never undo outside it. */
export function insideCopy(file: string): boolean {
  return !!file && !path.posix.isAbsolute(file) && !file.split('/').includes('..') && !/[\n\r]/.test(file);
}
