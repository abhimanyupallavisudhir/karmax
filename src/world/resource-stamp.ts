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
import { ensureWorldExcluded } from './secret-exclude.js';

export interface CopyStamp { revisionId: string; digest: string }

export function stampKey(taskId: string, leaseId: string): string { return `resource-stamp:${taskId}:${leaseId}`; }

/** Where a lease's on-demand parts' stamps are kept, part by part, each with
 * the snapshot it showed (resource-on-demand.ts PartStamps). */
export function partStampKey(taskId: string, leaseId: string): string { return `resource-part-stamps:${taskId}:${leaseId}`; }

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
  // A world whose root is a checkout (a worktree) must not show the manifest as a new file.
  if (manifest) await ensureWorldExcluded(world, '.karmax-injection').catch(() => undefined);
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

/** One entry of a listing. `content` is everything but the status-change
 * time: type, mode, owner, group, size, modification time (and a link's target). */
interface ListingEntry { type: string; content: string; path: string }

/** One listing entry: `%y %m %U %G %s %T@ %C@ %l %P`. A link's target and
 * path are told apart only when the target holds no space. */
function parseEntry(raw: string): ListingEntry | undefined {
  const fields: string[] = [];
  let at = 0;
  for (let field = 0; field < 7; field++) {
    const end = raw.indexOf(' ', at);
    if (end < 0) return undefined;
    fields.push(raw.slice(at, end));
    at = end + 1;
  }
  const type = fields[0]!;
  const rest = raw.slice(at);
  let target = ''; let file: string;
  if (type !== 'l') {
    if (!rest.startsWith(' ')) return undefined;
    file = rest.slice(1);
  } else {
    const space = rest.indexOf(' ');
    if (space < 0 || rest.indexOf(' ', space + 1) >= 0) return undefined;
    target = rest.slice(0, space); file = rest.slice(space + 1);
  }
  return { type, content: [...fields.slice(0, 6), target].join(' '), path: file };
}

/** The script comparing two manifests of a folder (`before` must be
 * `digest`'s listing; exit 3 otherwise): their differing entries go to `out`. */
export function compareManifestsScript(before: string, after: string, digest: string, out: string): string {
  const b = quote(before); const a = quote(after);
  return `set -o pipefail; [ "$(gzip -dc -- ${b} 2>/dev/null | sha256sum | cut -d' ' -f1)" = ${quote(digest)} ] || exit 3; `
    + `LC_ALL=C comm -z -3 <(gzip -dc -- ${b}) <(gzip -dc -- ${a}) > ${quote(out)}`;
}

/**
 * Whether a copy, listed again after an undo put `putBack` back from the
 * version its manifest was taken of, is that version again: every other
 * entry is as it was (status-change time included), and each put-back file
 * has the type, mode, owner, size and modification time it had (restic
 * restores them; only its status-change time is new). A folder whose times
 * alone moved is the same folder. A file written since the undo (its
 * modification time moved) or left behind fails it. As restic's own check,
 * a write that keeps a put-back file's size and sets its old modification
 * time back would go unseen.
 */
export function onlyPutBack(differences: string, putBack: Set<string>): boolean {
  const before = new Map<string, ListingEntry>(); const now = new Map<string, ListingEntry>();
  for (const raw of differences.split('\0')) {
    if (!raw) continue;
    const added = raw.startsWith('\t');
    const entry = parseEntry(added ? raw.slice(1) : raw);
    if (!entry) return false;
    (added ? now : before).set(entry.path, entry);
  }
  for (const file of new Set([...before.keys(), ...now.keys()])) {
    const was = before.get(file); const is = now.get(file);
    if (!was || !is) return false;
    if (was.type === 'd' && is.type === 'd' && was.content.split(' ').slice(0, 4).join(' ') === is.content.split(' ').slice(0, 4).join(' ')) continue;
    if (!putBack.has(file) || was.content !== is.content) return false;
  }
  return true;
}
