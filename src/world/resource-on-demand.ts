import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ResourceChangeSummary } from '../domain/types.js';
import type { OtherPlaces } from '../domain/other-places.js';
import { applyMerged, clearMerge, conflictKind, mergeFiles, type ConflictGroup, type FileMerge } from './resource-file-merge.js';
import { ROOT_PART, partOf, partsTotals, validPartName, type ChangeSet, type Parts, type PartsCapture, type Repository,
  type ResticProgress, type ResticResources, type ResticRunOptions, type SnapshotNode } from './restic-engine.js';
import type { World, WorldHandle } from './types.js';
import { ensureRoom, size } from './sync-room.js';
import { NativeWriteUnavailable } from './native-write.js';
import { nativeReads } from './restic-native/index.js';
import { isRemoteWorldKind, worldRepos } from './types.js';

/**
 * On-demand resources (wiki features/resource-storage, planned/compute-disk
 * item 1): a world gets a resource's listing but not its bytes, and its agent
 * fetches the top-level folders it needs with `tavya-data get`.
 *
 * Restic snapshots are whole trees and cannot be grafted, so such a resource's
 * version is a set of parts, one snapshot per top-level entry. A save backs up
 * only the parts the world fetched (or created) and keeps every other part's
 * snapshot as it was: a part the world never fetched, or dropped again, cannot
 * change, let alone be deleted. Only deleting a fetched part's files deletes
 * them. Merges compare parts by snapshot first, so most of a resource is
 * merged by keeping one snapshot id or the other, without touching any bytes.
 */

/** Where a world keeps what `tavya-data` needs, per resource. */
export const DATA_ROOT = '.karmax-injection/data';
export const DATA_TOOL = '.karmax-injection/bin/tavya-data';
export const TOOL_SOURCE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tavya-data.mjs');

export interface DataManifest {
  version: 1;
  attachmentId: string;
  name: string;
  /** Absolute path of the resource in the world, and as the agent sees it. */
  path: string;
  label: string;
  access: 'read' | 'write';
  /** restic in this world. */
  restic: string;
  parts: Parts;
  /** The repository the parts are in (wiki features/resource-storage). */
  storageLocationId?: string;
  /** What lies in its folder but is not its own ({@link otherPlaces}): never a part, never saved. */
  others?: OtherPlaces;
}

export interface DataGrant { env: Record<string, string>; expiresAt: number }

export function dataDir(attachmentId: string): string { return `${DATA_ROOT}/${attachmentId}`; }

/** The parts the world holds whole, as `tavya-data` last recorded them. A
 * world without a record holds none: nothing on its disk is then taken for a
 * part, and nothing it lacks for a deletion. */
export async function readFetched(world: World, attachmentId: string): Promise<Set<string> | undefined> {
  const entries = await readFetchedEntries(world, attachmentId);
  return entries && new Set(entries.filter((entry) => validPartName(entry)));
}

/** Everything `tavya-data` recorded as here: whole parts by name, and paths
 * fetched inside a part (`ocr/2024`; `./README.md` for a top-level file). */
export async function readFetchedEntries(world: World, attachmentId: string): Promise<string[] | undefined> {
  const text = await readOptional(world, `${dataDir(attachmentId)}/fetched.json`);
  if (text === undefined) return undefined;
  try {
    const value = JSON.parse(text);
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && fetchedEntry(entry)) : [];
  } catch { return []; }
}

/** A recorded entry: a part's name, or a path inside one. */
export function fetchedEntry(entry: string): boolean {
  if (validPartName(entry)) return true;
  const [part, ...rest] = entry.split('/');
  return validPartName(part!) && rest.length > 0 && rest.every((segment) => segment && segment !== '.' && segment !== '..' && !/[\0\n\r]/.test(segment));
}

/** The parts held only in part, each with the resource-relative paths of it
 * that are here (a top-level file's own name for `.`). A part held whole is not one. */
export function partialParts(entries: Iterable<string>): Map<string, string[]> {
  const list = [...entries];
  const whole = new Set(list.filter((entry) => validPartName(entry)));
  const partial = new Map<string, string[]>();
  for (const entry of list) {
    if (validPartName(entry)) continue;
    const part = entry.slice(0, entry.indexOf('/'));
    if (whole.has(part)) continue;
    const relative = part === ROOT_PART ? entry.slice(2) : entry;
    partial.set(part, [...(partial.get(part) ?? []), relative].sort());
  }
  return partial;
}

/** The entry recording `relative` (a resource-relative path inside `part`). */
export function partialEntry(part: string, relative: string): string {
  return part === ROOT_PART ? `./${relative}` : relative;
}

/** Record the parts held whole and, for other parts, the paths held of them:
 * `partial`, else those recorded already (a part now whole drops its paths). */
export async function writeFetched(world: World, attachmentId: string, fetched: Iterable<string>, partial?: Map<string, string[]>): Promise<void> {
  const whole = new Set([...fetched].filter((entry) => validPartName(entry)));
  const paths = partial ?? partialParts(await readFetchedEntries(world, attachmentId) ?? []);
  const entries = [...whole];
  for (const [part, relatives] of paths) if (!whole.has(part)) for (const relative of relatives) entries.push(partialEntry(part, relative));
  await writeAtomically(world, `${dataDir(attachmentId)}/fetched.json`, JSON.stringify([...new Set(entries)].sort()));
}

export async function writeManifest(world: World, manifest: DataManifest): Promise<void> {
  await writeAtomically(world, `${dataDir(manifest.attachmentId)}/manifest.json`, JSON.stringify(manifest));
}

export async function readManifest(world: World, attachmentId: string): Promise<DataManifest | undefined> {
  const text = await readOptional(world, `${dataDir(attachmentId)}/manifest.json`);
  try { return text ? JSON.parse(text) as DataManifest : undefined; } catch { return undefined; }
}

/** The repository grant `tavya-data` fetches with, readable by the world's user only. */
export async function writeGrant(world: World, attachmentId: string, grant: DataGrant): Promise<void> {
  const file = `${dataDir(attachmentId)}/grant.json`;
  await writeAtomically(world, file, JSON.stringify(grant), '600');
}

export async function readGrant(world: World, attachmentId: string): Promise<DataGrant | undefined> {
  const text = await readOptional(world, `${dataDir(attachmentId)}/grant.json`);
  try { return text ? JSON.parse(text) as DataGrant : undefined; } catch { return undefined; }
}

/** Install the `tavya-data` command: a launcher that finds a Node (the
 * world's own, else the one agent turns install) and the script. */
export async function installTool(world: World): Promise<string> {
  const script = `${DATA_TOOL}.mjs`;
  await world.writeFile(script, fs.readFileSync(TOOL_SOURCE, 'utf8'));
  await world.writeFile(DATA_TOOL, `#!/usr/bin/env bash
# tavya-data: fetch and drop parts of on-demand project data (run with --help).
here="$(cd -- "$(dirname -- "\${BASH_SOURCE[0]}")" && pwd)"
node="$(command -v node || true)"
if [ -z "$node" ]; then for candidate in "$here"/../agent/tools/node-*/bin/node "$here"/../*/tools/node-*/bin/node; do
  [ -x "$candidate" ] && { node="$candidate"; break; }; done; fi
[ -n "$node" ] || { echo "tavya-data needs Node.js, which this world lacks" >&2; exit 127; }
exec "$node" "$here/tavya-data.mjs" "$@"
`);
  const made = await world.exec('chmod', ['755', DATA_TOOL], { cwd: world.handle.root });
  if (made.code !== 0) throw new Error(`could not install tavya-data: ${made.stderr.trim()}`);
  return path.posix.join(world.handle.root, DATA_TOOL);
}

/** Remove the grants (and with them the world's ability to read the repositories). */
export async function removeGrants(world: World): Promise<void> {
  await world.exec('bash', ['-c', `rm -f -- ${DATA_ROOT}/*/grant.json`], { cwd: world.handle.root }).catch(() => undefined);
}

/** The top-level entries of a resource's directory in a world. */
export async function topLevel(world: World, directory: string): Promise<{ folders: string[]; loose: string[] }> {
  const folders: string[] = []; const loose: string[] = [];
  if (!isRemoteWorldKind(world.handle.kind)) {
    if (!fs.existsSync(directory)) return { folders, loose };
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) (entry.isDirectory() ? folders : loose).push(entry.name);
  } else {
    const listed = await world.exec('bash', ['-c', 'cd -- "$1" 2>/dev/null || exit 0; find . -mindepth 1 -maxdepth 1 -printf "%y %P\\0"', 'ls', directory],
      { cwd: world.handle.root, timeoutMs: 60_000 });
    if (listed.code !== 0) throw new Error(`could not list ${directory}: ${listed.stderr.trim()}`);
    for (const entry of listed.stdout.split('\0').filter(Boolean)) (entry.startsWith('d ') ? folders : loose).push(entry.slice(2));
  }
  return { folders: folders.sort(), loose: loose.sort() };
}

export type { OtherPlaces } from '../domain/other-places.js';
export { otherPlaces } from '../domain/other-places.js';

/** tavya's own folder in every world. */
const INJECTION = '.karmax-injection';

/** Every place in a world, relative to its root: each checkout, each
 * resource's target (`targets`, else those the world records) and tavya's
 * own folder. */
export function worldPlaces(handle: WorldHandle, targets?: Iterable<string>): string[] {
  const projections = Object.values((handle.meta?.resourceProjections ?? {}) as Record<string, { target?: string }>)
    .map((projection) => projection.target).filter((target): target is string => Boolean(target));
  const ephemeral = Array.isArray(handle.meta?.ephemeralPaths) ? handle.meta!.ephemeralPaths as string[] : [];
  const checkouts = worldRepos(handle).map((repo) => path.posix.relative(handle.root, repo.root));
  return [...new Set([INJECTION, ...checkouts, ...(targets ? [...targets] : [...projections, ...ephemeral])])];
}

/** A folder's top-level entries that are its own, `others` left out. */
export function ownEntries(listing: { folders: string[]; loose: string[] }, others: OtherPlaces | undefined): { folders: string[]; loose: string[] } {
  if (!others?.names.length) return listing;
  const skip = new Set(others.names);
  return { folders: listing.folders.filter((name) => !skip.has(name)), loose: listing.loose.filter((name) => !skip.has(name)) };
}

/** The deeper places inside part `name`, relative to the resource's folder. */
function insidePart(others: OtherPlaces | undefined, name: string): string[] {
  return name === ROOT_PART ? [] : (others?.inside ?? []).filter((relative) => relative.startsWith(`${name}/`));
}

/** What a world's copy says of each part it fetched whole: its stamp
 * (resource-stamp.ts) taken by `tavya-data` once the part was here, and the
 * snapshot it was then. Written in the world, so only ever a reason to skip
 * saving a part the world vouches it never touched: a wrong one can cost the
 * world its own changes, never anyone else's data. */
export interface PartStamp { snapshot: string; digest: string }

export async function readPartStamps(world: World, attachmentId: string): Promise<Record<string, PartStamp>> {
  return parsePartStamps(await readOptional(world, `${dataDir(attachmentId)}/stamps.json`));
}

export function parsePartStamps(text: string | undefined): Record<string, PartStamp> {
  const stamps: Record<string, PartStamp> = {};
  try {
    const value = text ? JSON.parse(text) as Record<string, Partial<PartStamp>> : {};
    for (const [name, stamp] of Object.entries(value && typeof value === 'object' ? value : {}))
      if (validPartName(name) && typeof stamp?.snapshot === 'string' && typeof stamp.digest === 'string')
        stamps[name] = { snapshot: stamp.snapshot, digest: stamp.digest };
  } catch { /* none */ }
  return stamps;
}

/** How a save tells a part nobody touched since it was a snapshot, without a
 * restic run: its stamp now, against one kept when it was that snapshot. */
export interface PartStamps {
  /** The part's stamp now; undefined when it cannot be taken. */
  take(name: string): Promise<string | undefined>;
  /** Whether a part whose stamp is `digest` still is `snapshot`. */
  shows(name: string, snapshot: string, digest: string): boolean;
  /** Remember that a part whose stamp is `digest` is `snapshot`. */
  keep(name: string, snapshot: string, digest: string): Promise<void>;
}

/**
 * Save what a world wrote into a part it never fetched (or dropped) without
 * fetching the rest: its own files of the part (`entries`: the part's folder,
 * or the top-level files) are backed up alone, and each one that is new or
 * differs from the part's snapshot (`prior`) is grafted onto that snapshot on
 * this host (restic-native graft: no bytes move, its blobs are the backup's).
 * The files the world does not hold keep the part's; as for any unfetched
 * part, not holding a file never deletes it. 'unchanged' when none differs;
 * undefined when it cannot be done natively (native writes off, or a file
 * where the part has a folder): the caller fetches the part instead.
 */
export async function overlayPart(restic: ResticResources, place: { world: World; path: string }, repository: Repository, name: string,
  prior: Parts[string], entries: string[], options: ResticRunOptions & { quota: boolean; others?: OtherPlaces })
  : Promise<{ part: Parts[string]; fresh: string[]; added: number } | 'unchanged' | undefined> {
  if (!nativeReads() || !entries.length) return undefined;
  const exclude = insidePart(options.others, name);
  const { stamps: _stamps, partial: _partial, others: _others, ...running } = options as typeof options & { stamps?: unknown; partial?: unknown };
  const mine = { world: place.world, path: place.path, entries, ...(exclude.length ? { exclude } : {}) };
  // Saved before and untouched since (every park after the first): nothing is backed up (task #1677).
  if (await restic.unchangedSince(mine, repository, prior.snapshot, { ...running, key: `${options.key}:own:${name}` })) return 'unchanged';
  const own = await restic.backup(mine, repository, { ...running, key: `${options.key}:own:${name}` });
  try {
    const held = (await restic.nodes(repository, own.snapshot, entries)).filter((node) => node.type !== 'dir');
    const saved = new Map((await restic.nodes(repository, prior.snapshot, held.map((node) => node.path))).map((node) => [node.path, node]));
    const differs = held.filter((node) => {
      const was = saved.get(node.path);
      return !was || was.type !== node.type || was.size !== node.size || was.mtimeNs !== node.mtimeNs || was.mode !== node.mode;
    });
    if (!differs.length) return 'unchanged';
    await options.checkContinue?.();
    const written = await restic.writeFiles(repository, { parts: { [name]: prior } }, [differs.map((node) => ({ op: 'graft' as const, path: node.path,
      from: { snapshot: own.snapshot, path: node.path }, asSaved: true }))], { partOf: () => name, quota: options.quota });
    const part = written.parts?.[name];
    if (!written.results[0]?.ok || !part) return undefined;
    return { part, fresh: written.fresh, added: own.added + written.added };
  } catch (error) {
    if (error instanceof NativeWriteUnavailable) return undefined;
    throw error;
  } finally {
    // Its blobs are the new part's now; the backup itself is named by nothing.
    await restic.discard(repository, [own.snapshot]);
  }
}

/** What a part fetched whole needs room for: the world wrote into (or merges
 * into) a part it never fetched, and saving it takes all of the part's files. */
function fetchingWhole(name: string, bytes: number): string {
  return `fetching ${name === ROOT_PART ? 'its top-level files' : `${name}/`} (${size(bytes)}), which this computer never fetched, to save what was written there,`;
}

export interface PartsSave { capture: PartsCapture; fetched: Set<string>;
  /** The parts still held only in part, with what is held of each. */
  partial: Map<string, string[]>;
  /** Parts held in part that the world wrote into anyway: completed and saved whole. */
  completed: Array<{ part: string; changed: string[] }> }

/**
 * Save a world's copy of an on-demand resource whose version was `base`:
 * each part it holds (fetched, or created here) is backed up on its own and
 * replaces base's when it differs; every other part keeps base's snapshot.
 * A fetched part missing from the disk was deleted by the world. Files
 * written into a part the world never fetched join that part's snapshot
 * (overlayPart), which stays unfetched: they are not taken for the whole part,
 * and the save needs no more disk than they take.
 */
export async function saveParts(restic: ResticResources, place: { world: World; path: string }, repository: Repository,
  base: Parts, fetched: Set<string>, options: ResticRunOptions & { quota: boolean; others?: OtherPlaces; partial?: Map<string, string[]>; stamps?: PartStamps }): Promise<PartsSave> {
  // Another place in its folder is never one of its parts: a part saved under such a name before keeps its snapshot.
  const held = new Set([...fetched].filter((name) => !options.others?.names.includes(name)));
  const partial = new Map([...options.partial ?? []].filter(([name]) => !held.has(name) && !options.others?.names.includes(name)));
  const completed: PartsSave['completed'] = [];
  const before = ownEntries(await topLevel(place.world, place.path), options.others);
  const present = new Set([...before.folders, ...(before.loose.length ? [ROOT_PART] : [])]);
  let strays = false;
  // A part held in part keeps its snapshot, unless the world changed it anyway.
  for (const [name, paths] of partial) { // deleting the entry being visited is safe in a Map
    if (!base[name]) { partial.delete(name); continue; }
    await options.checkContinue?.();
    const found = await partialChanges(restic, place, repository, base[name]!.snapshot, name, paths);
    if (!found.changed.length) continue;
    await ensureRoom(place, base[name]!.bytes, fetchingWhole(name, base[name]!.bytes));
    await completePartial(restic, place, repository, base[name]!.snapshot, name, paths, found.nodes, found.changed,
      { key: `${options.key}:complete:${name}`, ...(options.checkContinue ? { checkContinue: options.checkContinue } : {}) });
    partial.delete(name);
    held.add(name);
    present.add(name);
    strays = true;
    completed.push({ part: name, changed: found.changed });
  }
  // Parts written into without being fetched, saved as their snapshot with the world's own files laid onto it.
  const overlaid = new Map<string, Exclude<Awaited<ReturnType<typeof overlayPart>>, undefined>>();
  for (const name of present) {
    if (!validPartName(name)) throw new Error(`cannot save a top-level entry named ${JSON.stringify(name)}`);
    if (held.has(name) || partial.has(name)) continue;
    if (base[name]) {
      await options.checkContinue?.();
      // Only what the world wrote is saved, and nothing fetched: the disk it
      // takes is the task's own files (tavya-error 17ae45333697ebd9: fetching
      // pramana's 48.8 GiB of top-level databases around two files its app
      // wrote filled a 70 GB disk). The part stays unfetched.
      const laid = await overlayPart(restic, place, repository, name, base[name]!, name === ROOT_PART ? before.loose : [name], options);
      if (laid) { overlaid.set(name, laid); continue; }
      // Native writes off, or a file where the part has a folder: fetched whole, as before, if it fits.
      await ensureRoom(place, base[name]!.bytes, fetchingWhole(name, base[name]!.bytes));
      await restic.restore(place, repository, base[name]!.snapshot, { key: `${options.key}:fetch:${name}`, keep: true,
        ...(options.checkContinue ? { checkContinue: options.checkContinue } : {}) });
      strays = true;
    }
    held.add(name);
  }
  // What a part's fetch brought in is saved with it (the top-level files above all).
  const disk = strays ? ownEntries(await topLevel(place.world, place.path), options.others) : before;
  const parts: Parts = { ...base };
  const fresh: string[] = [];
  let added = 0;
  for (const [name, laid] of overlaid) {
    if (laid === 'unchanged') continue;
    parts[name] = laid.part;
    fresh.push(...laid.fresh);
    added += laid.added;
  }
  for (const name of [...held].sort()) {
    await options.checkContinue?.();
    if (!present.has(name)) { delete parts[name]; held.delete(name); continue; }
    const entries = name === ROOT_PART ? disk.loose : [name];
    const prior = base[name];
    // Untouched since it was its snapshot (fetched and only read, or saved
    // unchanged by a save cut short): no restic run. Taken before the save,
    // so a write during it is never hidden in it.
    const digest = prior && options.stamps && name !== ROOT_PART ? await options.stamps.take(name) : undefined;
    if (prior && digest && options.stamps!.shows(name, prior.snapshot, digest)) continue;
    const { stamps: _stamps, ...running } = options;
    const exclude = insidePart(options.others, name);
    // A part that changed nothing since its snapshot makes none (task #1677: Pramāṇa's saves made
    // hundreds a day, each discarded, forgotten an hour later and pruned).
    const capture = await restic.backup({ world: place.world, path: place.path, entries, ...(exclude.length ? { exclude } : {}) }, repository,
      { ...running, key: `${options.key}:${name}`, ...(prior ? { parent: prior.snapshot, skipIfUnchanged: true } : {}) });
    if (prior && capture.unchanged) {
      if (digest) await options.stamps!.keep(name, prior.snapshot, digest);
      continue;
    }
    if (prior) {
      const changes = await restic.diff(repository, prior.snapshot, capture.snapshot);
      if (changes.added + changes.modified + changes.deleted === 0) {
        await restic.discard(repository, [capture.snapshot]);
        // Kept as it is found, so the next save (or this one's retry) skips it.
        if (digest) await options.stamps!.keep(name, prior.snapshot, digest);
        continue;
      }
    }
    // A folder there only on the way to another place (`notes/` around data at `notes/raw`) is not a part of its own.
    if (!prior && !capture.files && exclude.length) { await restic.discard(repository, [capture.snapshot]); held.delete(name); continue; }
    parts[name] = { snapshot: capture.snapshot, files: capture.files, bytes: capture.bytes };
    fresh.push(capture.snapshot);
    added += capture.added;
  }
  return { capture: { parts, ...partsTotals(parts), added, fresh }, fetched: held, partial, completed };
}

/** What `to` changes relative to `from` (none: everything is new), part by
 * part; a part whose snapshot is the same is not looked at. */
export async function partChanges(restic: ResticResources, repository: Repository, from: Parts | undefined, to: Parts)
  : Promise<Omit<ResourceChangeSummary, 'attachmentId' | 'baseRevisionId'>> {
  const total = { added: 0, modified: 0, deleted: 0, bytes: 0, changedPaths: [] as string[] };
  for (const name of [...new Set([...Object.keys(from ?? {}), ...Object.keys(to)])].sort()) {
    const before = from?.[name]; const after = to[name];
    if (before?.snapshot === after?.snapshot) continue;
    let change: { added: number; modified: number; deleted: number; bytes: number; changedPaths: string[] };
    if (before && after) change = await restic.diff(repository, before.snapshot, after.snapshot);
    else {
      const files = await restic.files(repository, (after ?? before)!.snapshot);
      const paths = files.map((file) => file.path);
      change = after ? { added: files.length, modified: 0, deleted: 0, bytes: after.bytes, changedPaths: paths.slice(0, 100) }
        : { added: 0, modified: 0, deleted: files.length, bytes: 0, changedPaths: paths.slice(0, 100) };
    }
    total.added += change.added; total.modified += change.modified; total.deleted += change.deleted; total.bytes += change.bytes;
    for (const changed of change.changedPaths) if (total.changedPaths.length < 100) total.changedPaths.push(changed);
  }
  return total;
}

export interface PartsMerge {
  /** The combined version; undefined when the world already held all of it. */
  merged?: PartsCapture;
  /** The parts the world holds after the merge. */
  fetched: Set<string>;
  /** The parts it holds in part after the merge. */
  partial: Map<string, string[]>;
}

/**
 * Bring into a world's copy (saved as `mine`) what changed between `base`
 * and `theirs` (a newer published version, or a sub-task's output), part by
 * part. A part only one side changed is taken whole from that side: a
 * snapshot id, and, if the world holds the part, theirs' changed files
 * restored into it. A part both changed is merged file by file in the world
 * (fetched first if it was not there); a file both changed differently is a
 * conflict, and nothing is touched, unless `keepOwn` keeps this copy's.
 */
export async function mergeParts(restic: ResticResources, place: { world: World; path: string }, repository: Repository,
  base: Parts, theirs: Parts, mine: Parts, fetched: Set<string>,
  options: ResticRunOptions & { quota: boolean; applied?: { added: number; modified: number; deleted: number; unheldParts?: number }; source?: string;
    keepOwn?: boolean; kept?: Set<string>; merged?: Set<string>; label: string; theirsId?: string; others?: OtherPlaces;
    partial?: Map<string, string[]>;
    /** How far it has got: the parts that take work in the world, and their bytes. */
    onMerge?: (progress: ResticProgress) => void }): Promise<PartsMerge> {
  const others = new Set(options.others?.names ?? []);
  const held = new Set([...fetched].filter((name) => !others.has(name)));
  const partial = new Map([...options.partial ?? []].filter(([name]) => !held.has(name) && !others.has(name)));
  const result: Parts = {};
  const fresh: string[] = [];
  let changed = false;
  // A part named as another place (saved before such places were left out) is never brought into this folder: theirs, else mine, as it is.
  for (const name of others) {
    const kept = theirs[name] ?? mine[name];
    if (kept) result[name] = kept;
    if (kept?.snapshot !== mine[name]?.snapshot) changed = true;
  }
  const count = (change: ChangeSet) => {
    if (!options.applied) return;
    for (const kind of change.files.values()) options.applied[kind === '+' ? 'added' : kind === 'M' ? 'modified' : 'deleted']++;
  };
  // Conflicts are found in every part before any is touched.
  const plans: Array<{ name: string; theirs: ChangeSet; ours: ChangeSet }> = [];
  const conflicts: ConflictGroup[] = [];
  const names = [...new Set([...Object.keys(base), ...Object.keys(theirs), ...Object.keys(mine)])].filter((name) => !others.has(name)).sort();
  for (const name of names) {
    const b = base[name]?.snapshot; const t = theirs[name]?.snapshot; const o = mine[name]?.snapshot;
    if (t === b || t === o) { if (mine[name]) result[name] = mine[name]!; continue; }
    if (o === b) continue; // only theirs changed it: below
    const [theirsChange, oursChange] = await Promise.all([partChangeSet(restic, repository, b, t), partChangeSet(restic, repository, b, o)]);
    const both = [...theirsChange.files.keys()].filter((file) => oursChange.files.has(file));
    if (both.length) {
      const differing = (await partChangeSet(restic, repository, t, o)).files;
      const files = both.filter((candidate) => differing.has(candidate))
        .map((file) => ({ path: file, kind: conflictKind(theirsChange.files.get(file), oursChange.files.get(file)) }));
      if (files.length) conflicts.push({ base: b, theirs: t, mine: o, files });
    }
    plans.push({ name, theirs: theirsChange, ours: oursChange });
  }
  // Merged line by line, else combined by the agent (whose copy is then kept).
  let fileMerge: FileMerge | undefined;
  if (conflicts.length && !options.keepOwn) {
    fileMerge = await mergeFiles(restic, place, repository, conflicts, { ...options, key: `${options.key}:files` });
    for (const file of fileMerge.resolved) options.kept?.add(file);
  } else for (const group of conflicts) for (const file of group.files) options.kept?.add(file.path);
  const mergedIn = (name: string) => [...fileMerge?.merged ?? []].filter(([file]) => partOf(file) === name);
  const onlyTheirs = (name: string) => {
    const b = base[name]?.snapshot; const t = theirs[name]?.snapshot; const o = mine[name]?.snapshot;
    return t !== b && t !== o && o === b;
  };
  // Progress counts the parts that take work in the world; one it does not hold takes none.
  const busy = [...names.filter((name) => onlyTheirs(name) && (held.has(name) || partial.has(name))), ...plans.map((plan) => plan.name)];
  const sizeOf = (name: string) => (theirs[name] ?? mine[name] ?? base[name])?.bytes ?? 0;
  const progress = { files: 0, totalFiles: busy.length, bytes: 0, totalBytes: busy.reduce((sum, name) => sum + sizeOf(name), 0) };
  const advanced = (name: string) => {
    progress.files++; progress.bytes += sizeOf(name);
    options.onMerge?.({ ...progress });
  };
  if (busy.length) options.onMerge?.({ ...progress });
  for (const name of names) {
    if (!onlyTheirs(name)) continue;
    const t = theirs[name]?.snapshot; const o = mine[name]?.snapshot;
    // Only theirs changed this part: theirs' snapshot, and its files where the world holds the part.
    await options.checkContinue?.();
    if (theirs[name]) result[name] = theirs[name]!;
    changed = true;
    // Not in the world: its new snapshot is all it takes, so it is not compared.
    // A comparison is a host restic run over every file of the part (pramana#231:
    // 165 parts, 1.69M files, an hour, to count files that never came in).
    if (!held.has(name) && !partial.has(name)) {
      if (options.applied) options.applied.unheldParts = (options.applied.unheldParts ?? 0) + 1;
      continue;
    }
    // What the world holds of a part held in part comes from the new snapshot.
    if (partial.has(name)) {
      await refreshPartial(restic, place, repository, t, name, partial.get(name)!, { key: `${options.key}:${name}:refresh`,
        ...(options.checkContinue ? { checkContinue: options.checkContinue } : {}) });
      if (!t) partial.delete(name);
      if (options.applied) options.applied.unheldParts = (options.applied.unheldParts ?? 0) + 1;
      advanced(name);
      continue;
    }
    const change = await partChangeSet(restic, repository, o, t);
    count(change);
    if (!t) {
      await removeEntries(place, name === ROOT_PART ? [...change.files.keys()] : [name]);
      held.delete(name);
    } else await applyChange(restic, place, repository, t, change, { ...options, key: `${options.key}:${name}` });
    advanced(name);
  }
  for (const plan of plans) {
    const { name } = plan;
    const t = theirs[plan.name]?.snapshot; const o = mine[name]?.snapshot;
    await options.checkContinue?.();
    const paths: string[] = []; const deletions: string[] = [];
    for (const [file, kind] of plan.theirs.files) {
      if (plan.ours.files.has(file)) continue;
      (kind === '-' ? deletions : paths).push(file);
    }
    const lineMerged = mergedIn(name);
    if (!paths.length && !deletions.length && !lineMerged.length) { if (mine[name]) result[name] = mine[name]!; advanced(name); continue; }
    if (options.applied) for (const file of paths) options.applied[plan.theirs.files.get(file) === '+' ? 'added' : 'modified']++;
    if (options.applied) options.applied.deleted += deletions.length;
    // A part the world never fetched, holding only what it wrote there: merged
    // on the host, onto theirs' snapshot, and still not fetched (tavya-error
    // 17ae45333697ebd9: pramana's 48.8 GiB of top-level files were fetched to
    // merge a newer version around two files its app wrote, and filled the disk).
    if (!held.has(name) && !partial.has(name) && o && !lineMerged.length) {
      const laid = await mergeUnheld(restic, place, repository, name, theirs[name], o, plan, options);
      if (laid) {
        result[name] = laid.part;
        fresh.push(...laid.fresh);
        changed = true;
        advanced(name);
        continue;
      }
    }
    // Merged in the world: it needs this copy's version of the part on its disk.
    if (partial.has(name)) { await unmarkPartial(place.world, place.path, name, partial.get(name)!); partial.delete(name); }
    if (!held.has(name) && o) {
      await ensureRoom(place, mine[name]!.bytes, fetchingWhole(name, mine[name]!.bytes));
      await restic.restore(place, repository, o, { key: `${options.key}:${name}:fetch`, keep: true,
        ...(options.checkContinue ? { checkContinue: options.checkContinue } : {}) });
    }
    held.add(name);
    if (t) await restic.applyPaths(place, repository, t, { paths, deletions, removedDirectories: plan.theirs.removedDirectories,
      addedDirectories: plan.theirs.addedDirectories, own: plan.ours }, { ...options, key: `${options.key}:${name}:apply` });
    else await removeEntries(place, deletions);
    if (lineMerged.length) {
      await applyMerged(place, { merged: new Map(lineMerged), resolved: new Set() });
      for (const [file] of lineMerged) options.merged?.add(file);
    }
    const disk = ownEntries(await topLevel(place.world, place.path), options.others);
    const entries = name === ROOT_PART ? disk.loose : disk.folders.includes(name) ? [name] : [];
    if (!entries.length) { held.delete(name); changed = true; advanced(name); continue; }
    const exclude = insidePart(options.others, name);
    const saved = await restic.backup({ world: place.world, path: place.path, entries, ...(exclude.length ? { exclude } : {}) }, repository,
      { ...options, key: `${options.key}:${name}:save`, ...(o ? { parent: o } : {}) });
    // Right only if it differs from theirs exactly where this copy's own changes are.
    const stray = [...(await partChangeSet(restic, repository, t, saved.snapshot)).files.keys()].filter((file) => !plan.ours.files.has(file));
    if (stray.length) throw new Error(`${options.label} changed while newer changes were merged into it (${stray.slice(0, 3).join(', ')}); try again`);
    result[name] = { snapshot: saved.snapshot, files: saved.files, bytes: saved.bytes };
    fresh.push(saved.snapshot);
    changed = true;
    advanced(name);
  }
  await clearMerge(place.world, repository.attachment.id);
  return { ...(changed ? { merged: { parts: result, ...partsTotals(result), added: 0, fresh } } : {}), fetched: held, partial };
}

/**
 * Merge a part the world does not hold (it holds only the files it wrote
 * there) without fetching it: theirs' snapshot with every file this copy
 * changed laid onto it (grafted from `mine`, or deleted), as the merge in the
 * world keeps them; and, of the files theirs changed that this copy did not,
 * those the world holds brought up to theirs, so a later save does not take
 * them back. Undefined when it cannot be done so (native writes off, theirs
 * removed the part, folders added or removed, a file where the other has a
 * folder): the caller merges in the world.
 */
async function mergeUnheld(restic: ResticResources, place: { world: World; path: string }, repository: Repository, name: string,
  into: Parts[string] | undefined, mine: string, plan: { theirs: ChangeSet; ours: ChangeSet }, options: ResticRunOptions & { quota: boolean })
  : Promise<{ part: Parts[string]; fresh: string[] } | undefined> {
  if (!nativeReads() || !into || plan.ours.removedDirectories.length || plan.ours.addedDirectories.length) return undefined;
  const edits = [...plan.ours.files].filter(([file, kind]) => kind !== '-' || plan.theirs.files.get(file) !== '-')
    .map(([file, kind]) => kind === '-' ? { op: 'delete' as const, path: file }
      : { op: 'graft' as const, path: file, from: { snapshot: mine, path: file }, asSaved: true });
  let part = into; let fresh: string[] = [];
  if (edits.length) {
    try {
      const written = await restic.writeFiles(repository, { parts: { [name]: into } }, [edits], { partOf: () => name, quota: options.quota });
      if (!written.results[0]?.ok || !written.parts?.[name]) return undefined;
      part = written.parts[name]!; fresh = written.fresh;
    } catch (error) {
      if (error instanceof NativeWriteUnavailable) return undefined;
      throw error;
    }
  }
  const stale = [...plan.theirs.files].filter(([file]) => !plan.ours.files.has(file));
  const here = await presentIn(place, stale.map(([file]) => file));
  const paths = stale.filter(([file, kind]) => kind !== '-' && here.has(file)).map(([file]) => file);
  const deletions = stale.filter(([file, kind]) => kind === '-' && here.has(file)).map(([file]) => file);
  if (paths.length || deletions.length)
    await restic.applyPaths(place, repository, into.snapshot, { paths, deletions, removedDirectories: [] }, { ...options, key: `${options.key}:${name}:stale` });
  return { part, fresh };
}

/** Which of `files` (relative to the resource's folder) are on the world's disk. */
async function presentIn(place: { world: World; path: string }, files: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  for (let at = 0; at < files.length; at += 500) {
    const run = await place.world.exec('bash', ['-c', 'cd -- "$1" || exit 0; shift; for f; do [ -e "$f" ] || [ -L "$f" ] && printf "%s\\0" "$f"; done; exit 0',
      'present', place.path, ...files.slice(at, at + 500)], { cwd: place.world.handle.root, timeoutMs: 5 * 60_000 });
    if (run.code !== 0) throw new Error(`could not look at the resource's files: ${run.stderr.trim().slice(0, 300)}`);
    for (const file of run.stdout.split('\0')) if (file) found.add(file);
  }
  return found;
}

/** What changed from one part's snapshot to another's; none: the part is not there. */
async function partChangeSet(restic: ResticResources, repository: Repository, from: string | undefined, to: string | undefined): Promise<ChangeSet> {
  if (to) return restic.changeSet(repository, from, to);
  const gone = from ? await restic.changeSet(repository, undefined, from) : { files: new Map(), removedDirectories: [], addedDirectories: [] };
  return { files: new Map([...gone.files.keys()].map((file) => [file, '-' as const])), removedDirectories: gone.addedDirectories, addedDirectories: [] };
}

async function applyChange(restic: ResticResources, place: { world: World; path: string }, repository: Repository, snapshot: string,
  change: ChangeSet, options: ResticRunOptions): Promise<void> {
  const paths: string[] = []; const deletions: string[] = [];
  for (const [file, kind] of change.files) (kind === '-' ? deletions : paths).push(file);
  if (!paths.length && !deletions.length) return;
  await restic.applyPaths(place, repository, snapshot, { paths, deletions, removedDirectories: change.removedDirectories,
    addedDirectories: change.addedDirectories }, options);
}

async function removeEntries(place: { world: World; path: string }, entries: string[]): Promise<void> {
  if (!entries.length) return;
  const list = `${DATA_ROOT}/remove-${Date.now().toString(36)}`;
  await place.world.writeFile(list, entries.map((entry) => `${entry}\0`).join(''));
  const removed = await place.world.exec('bash', ['-c', 'set -e; l="$(pwd)/$2"; cd -- "$1"; xargs -0 -r chmod -R u+w -- < "$l" 2>/dev/null || true; xargs -0 -r rm -rf -- < "$l"; rm -f -- "$l"',
    'remove', place.path, list], { cwd: place.world.handle.root, timeoutMs: 10 * 60_000 });
  if (removed.code !== 0) throw new Error(`could not remove files of the resource: ${removed.stderr.trim().slice(0, 300)}`);
}

async function readOptional(world: World, relative: string): Promise<string | undefined> {
  const probe = await world.exec('bash', ['-c', 'test -f "$1" && echo yes || echo no', 'probe', relative], { cwd: world.handle.root });
  if (probe.stdout.trim() !== 'yes') return undefined;
  return world.readFile(relative);
}

async function writeAtomically(world: World, relative: string, content: string, mode?: string): Promise<void> {
  const temporary = `${relative}.${Date.now().toString(36)}.tmp`;
  await world.writeFile(temporary, content);
  const moved = await world.exec('bash', ['-c', `${mode ? `chmod ${mode} -- "$1" && ` : ''}mv -f -- "$1" "$2"`, 'write', temporary, relative],
    { cwd: world.handle.root });
  if (moved.code !== 0) throw new Error(`could not write ${relative}: ${moved.stderr.trim()}`);
}

// ── Parts held in part (`tavya-data get <path inside a part>`) ──
// A part fetched only in part is read-only in the world: its fetched files
// and the folders leading to them are not writable, and a save keeps the
// part's snapshot as it was, so the files the world never fetched cannot be
// lost. If the world wrote into it anyway (it made it writable), the save
// first restores the rest of the part around what is there, keeping every
// file the world has and every deletion of a fetched file, then saves the
// part whole: nothing is lost either way.

/** Whether `file` is `under` or inside it. */
function within(file: string, under: string): boolean { return file === under || file.startsWith(`${under}/`); }

/** The folders inside a part that lead to `paths` (not the resource's own folder). */
function leadingFolders(part: string, paths: string[]): string[] {
  if (part === ROOT_PART) return [];
  const out = new Set<string>();
  for (const relative of paths) {
    const segments = relative.split('/');
    for (let i = 1; i < segments.length; i++) out.add(segments.slice(0, i).join('/'));
  }
  return [...out].sort();
}

/** A part's files on a world's disk: type (f, l, d…), size and modification time (ns). */
async function diskNodes(world: World, directory: string, part: string): Promise<Map<string, { type: string; size: number; mtimeNs: string }>> {
  const find = part === ROOT_PART
    ? 'cd -- "$1" 2>/dev/null || exit 0; find . -mindepth 1 -maxdepth 1 ! -type d -printf "%y %s %T@ %P\\0"'
    : 'cd -- "$1" 2>/dev/null || exit 0; [ -e "$2" ] || exit 0; find "$2" -printf "%y %s %T@ %p\\0"';
  const listed = await world.exec('bash', ['-c', find, 'nodes', directory, part], { cwd: world.handle.root, timeoutMs: 10 * 60_000 });
  if (listed.code !== 0) throw new Error(`could not list ${part} of the resource: ${listed.stderr.trim().slice(0, 300)}`);
  const out = new Map<string, { type: string; size: number; mtimeNs: string }>();
  for (const record of listed.stdout.split('\0')) {
    const match = /^(\S+) (\d+) (\d+)(?:\.(\d+))? ([\s\S]+)$/.exec(record);
    if (!match) continue;
    const ns = BigInt(match[3]!) * 1_000_000_000n + BigInt((match[4] ?? '').padEnd(9, '0').slice(0, 9));
    out.set(match[5]!, { type: match[1]!, size: Number(match[2]), mtimeNs: ns.toString() });
  }
  return out;
}

const DISK_TYPE: Record<string, string> = { f: 'file', l: 'symlink', d: 'dir' };

/** What differs, in a part a world holds in part, from the part's snapshot:
 * a file it has that is not one of the snapshot's (a new file anywhere in the
 * part), a fetched file whose size or modification time differs (as restic
 * judges a change), or a fetched file it lacks. Only the fetched subtrees of
 * the snapshot are read. */
export async function partialChanges(restic: ResticResources, place: { world: World; path: string }, repository: Repository,
  snapshot: string, part: string, paths: string[]): Promise<{ changed: string[]; nodes: SnapshotNode[] }> {
  const [nodes, disk] = await Promise.all([restic.nodes(repository, snapshot, paths), diskNodes(place.world, place.path, part)]);
  const saved = new Map(nodes.map((node) => [node.path, node]));
  const changed: string[] = [];
  for (const [file, here] of disk) {
    if (here.type === 'd') continue;
    const before = saved.get(file);
    const fetched = paths.some((entry) => within(file, entry));
    if (!before || !fetched) { changed.push(`${file} (new)`); continue; }
    if (DISK_TYPE[here.type] !== before.type || (before.type === 'file' && (before.size !== here.size || before.mtimeNs !== here.mtimeNs)))
      changed.push(`${file} (changed)`);
  }
  for (const node of nodes) if (node.type !== 'dir' && !disk.has(node.path)) changed.push(`${node.path} (deleted)`);
  return { changed: changed.sort(), nodes };
}

async function runList(world: World, script: string, items: string[], directory: string, what: string): Promise<void> {
  if (!items.length) return;
  const list = `${DATA_ROOT}/list-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await world.writeFile(list, items.map((item) => `${item}\0`).join(''));
  const run = await world.exec('bash', ['-c', `l="$(pwd)/$2"; cd -- "$1" || exit 1; ${script}; s=$?; rm -f -- "$l"; exit $s`, what, directory, list],
    { cwd: world.handle.root, timeoutMs: 10 * 60_000 });
  if (run.code !== 0) throw new Error(`could not ${what}: ${run.stderr.trim().slice(0, 300)}`);
}

/** Make what a world holds of a part read-only: the fetched paths and the folders leading to them. */
export async function markPartial(world: World, directory: string, part: string, paths: string[]): Promise<void> {
  await runList(world, 'xargs -0 -r chmod -R a-w -- < "$l"', paths, directory, 'make the fetched files read-only');
  await runList(world, 'xargs -0 -r chmod a-w -- < "$l"', leadingFolders(part, paths), directory, 'make the fetched files read-only');
}

/** Give a part held in part its write permission back (to change what is held of it). */
export async function unmarkPartial(world: World, directory: string, part: string, paths: string[]): Promise<void> {
  const targets = part === ROOT_PART ? paths : [part];
  await runList(world, 'xargs -0 -r sh -c \'for p; do [ -e "$p" ] || [ -L "$p" ] || continue; chmod -R u+w -- "$p"; done\' sh < "$l"',
    targets, directory, 'make the fetched files writable');
}

/** Restore `paths` of a part (resource-relative) from its snapshot, read-only;
 * `held` are the part's paths already here, which stay read-only too. */
export async function restorePartial(restic: ResticResources, place: { world: World; path: string }, repository: Repository,
  snapshot: string, part: string, paths: string[], held: string[], options: ResticRunOptions): Promise<void> {
  await unmarkPartial(place.world, place.path, part, held);
  await restic.restoreFiles(place.world, repository, snapshot, paths, place.path, options);
  await markPartial(place.world, place.path, part, [...new Set([...held, ...paths])]);
}

/** A part held in part that the world changed anyway: restore the rest of it
 * around what is there (`changes` found the change), give the fetched files
 * the snapshot's permissions back, and leave the part whole for its save. */
export async function completePartial(restic: ResticResources, place: { world: World; path: string }, repository: Repository,
  snapshot: string, part: string, paths: string[], nodes: SnapshotNode[], changed: string[], options: ResticRunOptions): Promise<void> {
  await unmarkPartial(place.world, place.path, part, paths);
  await runList(place.world, 'xargs -0 -r sh -c \'for p; do [ -d "$p" ] && chmod u+w -- "$p"; done; true\' sh < "$l"',
    leadingFolders(part, paths), place.path, 'make the part writable');
  await restic.restoreAround(place, repository, snapshot, paths, options);
  // What the world did not change gets back the permissions it was saved with.
  const touched = new Set(changed.map((entry) => entry.replace(/ \((new|changed|deleted)\)$/, '')));
  const modes = nodes.filter((node) => !touched.has(node.path)).flatMap((node) => [node.mode.toString(8), node.path]);
  await runList(place.world, 'while IFS= read -r -d "" m && IFS= read -r -d "" p; do [ -e "$p" ] && [ ! -L "$p" ] && chmod "$m" -- "$p"; done < "$l"; true',
    modes, place.path, 'restore the permissions of the fetched files');
}

/** A part held in part whose snapshot a merge replaced: what is held of it is
 * restored from the new snapshot (or removed, when the part is gone). */
export async function refreshPartial(restic: ResticResources, place: { world: World; path: string }, repository: Repository,
  snapshot: string | undefined, part: string, paths: string[], options: ResticRunOptions): Promise<void> {
  await unmarkPartial(place.world, place.path, part, paths);
  await removeEntries(place, part === ROOT_PART ? paths : [part]);
  if (snapshot) {
    await restic.restoreFiles(place.world, repository, snapshot, paths, place.path, options);
    await markPartial(place.world, place.path, part, paths);
  }
}
