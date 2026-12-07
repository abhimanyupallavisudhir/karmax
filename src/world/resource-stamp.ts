/**
 * A cheap fingerprint of a writable resource's copy in a world, so a copy
 * nobody touched is not saved again at every park, Review and Confirm.
 *
 * Saving an unchanged copy costs little upload (restic deduplicates) but a
 * restic run in the world each time: a job, its repository opened through the
 * edge, a scan of every file, a dry run to see the files settled, a diff on
 * the server. About 10 s per resource on E2B, and every task of a project with
 * a writable resource paid it at Confirm and at every park, and every look at
 * Review paid it again.
 *
 * The stamp is the SHA-256 of every entry's type, mode, size, modification
 * and status-change times (nanoseconds) and link target, in one `find` in the
 * world. It is taken when the copy's content is known (just restored, or just
 * before a save whose result is recorded) and kept with the version that
 * content is (kv `resource-stamp:<task>:<lease>`). A copy whose stamp still
 * matches is that version.
 *
 * Stricter than restic's own change detection (`--ignore-inode`: size and
 * modification time): the status-change time moves on every write, chmod,
 * rename or link and cannot be set back, so an edit that restores the old
 * modification time is still seen. Anything the stamp cannot vouch for (no
 * GNU find, a copy that is gone, a world restored some other way) falls back
 * to a save, as before.
 *
 * The listing the stamp hashes is also kept, gzipped, as the copy's manifest
 * (`.karmax-injection/resource-manifests/<lease>.gz`) when the stamp is kept
 * with a version. Its content's SHA-256 is that stamp, so it vouches for
 * itself: a manifest whose digest is not the kept stamp is stale and unused.
 * Walking the copy again and comparing listings names every file changed
 * since that version (`changedSince`), in about the time of a stamp: what a
 * sub-task's delivery needs to know of the copy, without saving all of it
 * (wiki features/resource-storage § Fast sync).
 */
import path from 'node:path';
import type { World } from './types.js';
import type { ChangeSet } from './restic-engine.js';

export interface CopyStamp { revisionId: string; digest: string }

export function stampKey(taskId: string, leaseId: string): string { return `resource-stamp:${taskId}:${leaseId}`; }

/** One entry of a folder's listing: type, mode, owner, group, size,
 * modification and status-change times, link target, path. */
const ENTRY = '%y %m %U %G %s %T@ %C@ %l %P\\0';

/** Where a lease's manifest is kept in its world. */
export function manifestPath(root: string, leaseId: string): string {
  return path.posix.join(root, '.karmax-injection/resource-manifests', `${leaseId.replace(/[^A-Za-z0-9_-]/g, '_')}.gz`);
}

/** The script that prints a copy's stamp, or fails. With `manifest`, a
 * folder's listing is also written there (gzipped); failing to write it
 * (a full disk) leaves the stamp as it is and the manifest unusable. */
export function stampScript(target: string, file: boolean, manifest?: string): string {
  const at = quote(target);
  // A single-file resource that is a symlink is saved as its target.
  if (file)
    return `set -o pipefail; t=$(readlink -e -- ${at}) && { printf '%s\\n' "$t"; find -L ${at} -maxdepth 0 -printf '%y %m %U %G %s %T@ %C@\\n'; } | sha256sum`;
  if (!manifest) return `set -o pipefail; cd -- ${at} && find . -printf '${ENTRY}' | LC_ALL=C sort -z | sha256sum`;
  const m = quote(manifest);
  // tee -p: a manifest that cannot be written never cuts the stamp's stream short.
  return `set -o pipefail; mkdir -p -- "$(dirname -- ${m})" 2>/dev/null; cd -- ${at} && find . -printf '${ENTRY}' | LC_ALL=C sort -z`
    + ` | tee -p >({ gzip -1 > ${m}.tmp && mv -f -- ${m}.tmp ${m}; } 2>/dev/null || rm -f -- ${m}.tmp) | sha256sum`;
}

/** A copy's stamp, or undefined when it cannot be taken (then nothing is
 * assumed). `manifest`: also keep its listing there ({@link manifestPath}). */
export async function stampCopy(world: World, target: string, file: boolean, manifest?: string): Promise<string | undefined> {
  if (!target || target === '/' || target === world.handle.root) return undefined; // the world's whole root: never cheap
  try {
    const result = await world.exec('bash', ['-c', stampScript(target, file, manifest)], { cwd: world.handle.root });
    const digest = /^([0-9a-f]{64})\b/.exec(result.stdout.trim())?.[1];
    return result.code === 0 ? digest : undefined;
  } catch { return undefined; }
}

export function parseStamp(value: string | undefined): CopyStamp | undefined {
  try {
    const parsed = value ? JSON.parse(value) as Partial<CopyStamp> : undefined;
    return parsed && typeof parsed.revisionId === 'string' && typeof parsed.digest === 'string'
      ? { revisionId: parsed.revisionId, digest: parsed.digest } : undefined;
  } catch { return undefined; }
}

function quote(value: string): string { return `'${value.replace(/'/g, `'\\''`)}'`; }

/** What changed in a folder copy since the listing in `manifest` was taken,
 * per entry: a file added (`+`), changed (`M`, also a type change) or
 * removed (`-`), and folders added or removed. A folder whose entries
 * changed is not itself a change. */
export type CopyChanges = ChangeSet;

/** The script comparing a folder with its manifest: exit 3 when the manifest
 * is not `digest`'s listing; otherwise the listing's entries that differ are
 * written to `out` (NUL-separated, an entry only the copy now has led by a
 * tab, as `comm` prints it). */
export function changedSinceScript(target: string, manifest: string, digest: string, out: string): string {
  const at = quote(target); const m = quote(manifest); const o = quote(out);
  return `set -o pipefail; [ "$(gzip -dc -- ${m} 2>/dev/null | sha256sum | cut -d' ' -f1)" = ${quote(digest)} ] || exit 3; `
    + `cd -- ${at} && find . -printf '${ENTRY}' | LC_ALL=C sort -z | LC_ALL=C comm -z -3 <(gzip -dc -- ${m}) - > ${o}`;
}

/** Every entry of a folder copy that differs from its manifest, which must be
 * the listing whose digest is `digest` (a kept stamp); undefined when it is
 * not (stale, missing), or when an entry cannot be read unambiguously (a
 * link whose target holds a space): then the caller compares contents. */
export async function changedSince(world: World, target: string, manifest: string, digest: string): Promise<CopyChanges | undefined> {
  if (!target || target === '/' || target === world.handle.root) return undefined;
  const out = `${manifest}.changes-${Date.now().toString(36)}`;
  try {
    const result = await world.exec('bash', ['-c', changedSinceScript(target, manifest, digest, out)], { cwd: world.handle.root });
    if (result.code !== 0) return undefined;
    const relative = path.posix.relative(world.handle.root, out);
    return parseChanges((await world.readFileBuffer(relative)).toString('utf8'));
  } catch { return undefined; } finally {
    await world.exec('rm', ['-f', '--', out], { cwd: world.handle.root }).catch(() => undefined);
  }
}

/** Read `comm -z -3`'s output of two listings ({@link changedSinceScript}). */
export function parseChanges(text: string): CopyChanges | undefined {
  const before = new Map<string, string>(); const now = new Map<string, string>();
  for (const raw of text.split('\0')) {
    if (!raw) continue;
    const added = raw.startsWith('\t');
    const entry = parseEntry(added ? raw.slice(1) : raw);
    if (!entry) return undefined;
    if (entry.path === '') continue; // the folder itself
    (added ? now : before).set(entry.path, entry.type);
  }
  const files = new Map<string, '+' | 'M' | '-'>(); const addedDirectories: string[] = []; const removedDirectories: string[] = [];
  for (const file of new Set([...before.keys(), ...now.keys()])) {
    const was = before.get(file); const is = now.get(file);
    if (was === 'd' && is === 'd') continue; // its entries changed, or its times: not a change of its own
    if (was === 'd' && is === undefined) { removedDirectories.push(file); continue; }
    if (is === 'd' && was === undefined) { addedDirectories.push(file); continue; }
    if (was === 'd') removedDirectories.push(file); // became a file (or link)
    if (is === 'd') addedDirectories.push(file); // a file became a folder
    files.set(file, was === undefined || was === 'd' ? '+' : is === undefined || is === 'd' ? '-' : 'M');
  }
  return { files, addedDirectories, removedDirectories };
}

/** One listing entry: `%y %m %U %G %s %T@ %C@ %l %P`. A link's target and
 * path are told apart only when the target holds no space. */
function parseEntry(raw: string): { type: string; path: string } | undefined {
  let at = 0;
  for (let field = 0; field < 7; field++) {
    at = raw.indexOf(' ', at);
    if (at < 0) return undefined;
    at++;
  }
  const type = raw.slice(0, raw.indexOf(' '));
  const rest = raw.slice(at);
  if (type !== 'l') return rest.startsWith(' ') ? { type, path: rest.slice(1) } : undefined;
  const space = rest.indexOf(' ');
  if (space < 0 || rest.indexOf(' ', space + 1) >= 0) return undefined;
  return { type, path: rest.slice(space + 1) };
}
