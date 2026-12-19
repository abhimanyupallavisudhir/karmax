import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { karmaxHome } from '../config/paths.js';
import { acquireFileLock } from '../util/file-lock.js';
import { validGitBranch } from '../util/git-ref.js';
import { git } from './git.js';
import { canonicalRepositoryIdentity } from './repository-identity.js';

/**
 * Bounded host cache of bare repository mirrors for the trusted Git broker
 * (WD-17, LT-10). A publish, merge or refresh used to clone its repository from
 * origin afresh. Now each operation asks origin only which tips it has, fetches
 * the objects the mirror lacks, and makes its scratch checkout a `--shared`
 * local clone of the mirror, which costs no network and no object copying.
 *
 * Only origin's objects ever enter a mirror. A scratch clone writes world
 * bundles, merges and anything else into its own object directory, so nothing
 * an untrusted world produced can reach another operation. The mirror holds no
 * credential, and every operation first proves with its own credential that it
 * can read the repository (ls-remote) before any mirrored object is used.
 *
 * The API server and the worker both run the broker, so coordination uses
 * host file locks: `<id>.lock` is held exclusively while the mirror is
 * fetched into or cloned from, and `<id>.use` is held shared for as long as a
 * scratch clone borrows the mirror's objects. Garbage collection and eviction
 * need `<id>.use` exclusively and are skipped while any clone is alive, so
 * they can never drop an object a clone still reads (nor one being read).
 *
 * Eviction (least recently used first; wiki ops/deriver § Git mirrors):
 * - The cache's size, KARMAX_GIT_MIRROR_MAX_BYTES (default 20 GiB), and 32
 *   repositories are soft bounds: a mirror used in the last 10 minutes, or the
 *   only one left, is kept past them. A cap below one repository's size made
 *   every read of it clone it again (tavya.io 2026-12-19: two 2.1 GB mirrors
 *   under a 2 GiB cap, re-cloned for every converter job, ~70 s each).
 * - Free disk is the hard bound: while the mirrors' filesystem has less free
 *   than KARMAX_GIT_MIRROR_MIN_FREE_BYTES (default the larger of 10% of it and
 *   20 GiB; `0` turns it off), any mirror not in use is removed, however
 *   recent, the only one too.
 * `KARMAX_GIT_MIRROR_MAX_BYTES=0` keeps no cache: each operation's mirror then
 * lives only in its own temporary directory, as it always does off Linux,
 * where those locks are unavailable.
 *
 * A scratch clone can read by SHA every object its mirror holds, including
 * those of branches origin has since deleted, so a mirror is shared only by
 * operations with the same `scope` (the tenant's enrollment of the repository,
 * or the SSH identity it authenticates as) and the same SSH user: `~/repo`
 * names a different repository for each user of one host.
 */

const MAX_MIRRORS = 32;
const DEFAULT_MAX_BYTES = 20 * 1024 ** 3;
/** The free-disk floor is at least this, and at least FLOOR_SHARE of the filesystem. */
const FLOOR_MIN_BYTES = 20 * 1024 ** 3;
const FLOOR_SHARE = 0.1;
/** A mirror used this recently is kept past the cache's size and count (never past the free-disk floor). */
export const MIRROR_RECENT_MS = 10 * 60_000;
/** How long origin's answer to a credential (ls-remote) lets reads of a commit the mirror holds skip asking again. */
export const MIRROR_PROOF_MAX_AGE_MS = 10 * 60_000;
/** Longer than the update lock is ever held: a 10-minute fetch, then up to 10
 * minutes of gc and a local clone. */
const LOCK_WAIT_MS = 30 * 60_000;
/** Recorded after every fetch so eviction need not walk every mirror. */
const SIZE_FILE = 'karmax-bytes';
/** Scratch checkouts and mirrors must never start background maintenance: it
 * can still be writing objects while the directory is removed. Mirrors run
 * `gc --auto` in the foreground instead, while no clone uses them. */
const QUIET_REPOSITORY = ['-c', 'maintenance.auto=false', '-c', 'gc.auto=0'];

export interface MirroredClone {
  /** Local scratch checkout whose `origin` points at the real remote. */
  clone: string;
  /** Stop borrowing the mirror. Call after the scratch clone is removed. */
  release: () => Promise<void>;
}

/** Make `clone` a scratch checkout of `branch` (origin's default branch when
 * omitted) with `refs/remotes/origin/<b>` for every other branch in `also`
 * that origin has. `branch` must exist on origin, as with `git clone --branch`;
 * one with no commits yet throws `UnbornBranch`. Without `branch`, an empty
 * origin gives an empty clone (the broker's first publication). */
export async function mirroredClone(source: string, clone: string, env: Record<string, string>,
  options: { branch?: string; also?: string[]; scratch: string; scope?: string }): Promise<MirroredClone> {
  const synced = await syncMirror(source, env, options);
  const { mirror, persistent, branch, wanted } = synced;
  let releaseUse: (() => void) | undefined;
  try {
    // Nobody holds `.use` exclusively without also holding `.lock`, so this
    // never waits.
    if (persistent) releaseUse = await acquireFileLock(lockFile(mirror, 'use'), { shared: true, waitMs: LOCK_WAIT_MS });
    // A branch may have moved since ls-remote; the mirror's tip is what was
    // fetched and is what every ref in the clone must name.
    const cloned = await git(path.dirname(clone), ['clone', ...QUIET_REPOSITORY, '-q', '--no-checkout', '--shared',
      '--single-branch', ...(branch && wanted.includes(branch) ? ['--branch', branch] : []), mirror, clone]);
    if (cloned.code !== 0) throw new Error(cloned.stderr || cloned.stdout || 'git clone failed');
    const origin = await git(clone, ['remote', 'set-url', 'origin', source]);
    if (origin.code !== 0) throw new Error(origin.stderr || origin.stdout);
    for (const name of wanted) {
      if (name === branch) continue;
      const tip = await git(mirror, ['rev-parse', '--verify', `refs/heads/${name}^{commit}`]);
      const tracked = tip.code === 0 ? await git(clone, ['update-ref', `refs/remotes/origin/${name}`, tip.stdout.trim()]) : tip;
      if (tracked.code !== 0) throw new Error(tracked.stderr || tracked.stdout);
    }
  } catch (error) {
    releaseUse?.();
    throw error;
  } finally {
    synced.releaseUpdate?.();
  }
  return { clone, release: borrowRelease(mirror, persistent, releaseUse) };
}

/** Read `branch` (origin's default branch when omitted) straight from the
 * mirror, with no scratch clone: `read` gets the bare repository and the
 * branch's commit and must only read objects (the project Files page). A tip
 * origin advertised within `maxAgeMs` is trusted without asking it again, so a
 * person browsing a repository costs origin one round trip per window rather
 * than one per click; the credential was proved by that same advertisement.
 * `commit` reads that commit of the branch instead of its tip (a shared
 * snapshot): it must be in the mirror, which only ever holds origin's objects,
 * else `readMirrored` throws `MirroredCommitMissing`. A branch with no commits
 * yet throws `UnbornBranch`. */
export async function readMirrored<T>(source: string, env: Record<string, string>,
  options: { branch?: string; scratch: string; scope?: string; maxAgeMs?: number; commit?: string },
  read: (repository: string, commit: string, branch: string) => Promise<T>): Promise<T> {
  if (options.branch && !validGitBranch(options.branch)) throw new Error(`Git broker rejected invalid branch "${options.branch}"`);
  if (options.commit !== undefined && !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(options.commit)) throw new MirroredCommitMissing();
  const persistent = usesPersistentMirrors();
  const mirror = persistent ? persistentMirror(source, options.scope) : undefined;
  const key = mirror ? `${mirror}\n${options.branch ?? ''}` : '';
  // A commit never changes: one the mirror already holds is read without
  // asking origin, while origin accepted a credential for this mirror (same
  // scope: the same tenant's enrollment) within MIRROR_PROOF_MAX_AGE_MS. A
  // job pinned to the version it was seen at costs origin nothing, however
  // often the branch moves.
  const proof = mirror && options.commit && options.maxAgeMs ? proofs.get(mirror) : undefined;
  if (mirror && proof && Date.now() - proof.at < MIRROR_PROOF_MAX_AGE_MS) {
    const branch = options.branch ?? proof.head;
    const held = branch ? await holdHeld(mirror, options.commit!) : undefined;
    if (held) return await readHeld(mirror, held, () => read(mirror, options.commit!, branch!));
  }
  const known = mirror && options.maxAgeMs ? recentTips.get(key) : undefined;
  if (mirror && known && Date.now() - known.at < options.maxAgeMs!) {
    const wanted = options.commit ?? known.commit;
    const held = await holdHeld(mirror, wanted);
    if (held) return await readHeld(mirror, held, () => read(mirror, wanted, known.branch));
    recentTips.delete(key);
  }
  const synced = await syncMirror(source, env, options);
  let releaseUse: (() => void) | undefined;
  let commit: string;
  try {
    if (synced.empty) throw new UnbornBranch(synced.branch);
    if (!synced.branch || !synced.wanted.includes(synced.branch)) throw new Error('origin has no default branch');
    if (synced.persistent) releaseUse = await acquireFileLock(lockFile(synced.mirror, 'use'), { shared: true, waitMs: LOCK_WAIT_MS });
    const tip = await git(synced.mirror, ['rev-parse', '--verify', `refs/heads/${synced.branch}^{commit}`]);
    if (tip.code !== 0) { releaseUse?.(); throw new Error(tip.stderr || tip.stdout); }
    commit = tip.stdout.trim();
    if (options.commit) {
      const present = await git(synced.mirror, ['cat-file', '-e', `${options.commit}^{commit}`]).catch(() => undefined);
      if (present?.code !== 0) { releaseUse?.(); throw new MirroredCommitMissing(); }
    }
  } finally { synced.releaseUpdate?.(); }
  if (key) {
    if (recentTips.size >= 256) recentTips.delete(recentTips.keys().next().value!);
    recentTips.set(key, { commit, branch: synced.branch, at: Date.now() });
  }
  const release = borrowRelease(synced.mirror, synced.persistent, releaseUse);
  try { return await read(synced.mirror, options.commit ?? commit, synced.branch); }
  finally { await release(); }
}

/** A shared `.use` hold on a persistent mirror that holds `commit`, or none
 * (no such commit, or the mirror is being evicted: eviction needs `.use`
 * exclusively, so once held the objects stay). */
async function holdHeld(mirror: string, commit: string): Promise<(() => void) | undefined> {
  if (!fs.existsSync(mirror)) return undefined;
  const releaseUse = await acquireFileLock(lockFile(mirror, 'use'), { shared: true, waitMs: LOCK_WAIT_MS });
  if (!releaseUse) return undefined;
  const present = await git(mirror, ['cat-file', '-e', `${commit}^{commit}`]).catch(() => undefined);
  if (present?.code === 0) return releaseUse;
  releaseUse();
  return undefined;
}

/** Read a mirror held by `holdHeld`, then release it as any borrow is: its use recorded (eviction is least recently used first). */
async function readHeld<T>(mirror: string, releaseUse: () => void, read: () => Promise<T>): Promise<T> {
  const release = borrowRelease(mirror, true, releaseUse);
  try { return await read(); }
  finally { await release(); }
}

/** The commit `readMirrored` was asked for is not on origin any more (a
 * force-push removed it) or was never a commit of that repository. */
export class MirroredCommitMissing extends Error {
  constructor() { super('That version is no longer in the repository.'); }
}

/** Origin has no commit on the branch asked for (origin's default when none
 * was): the repository is empty, or its HEAD names that branch unborn. Not a
 * missing branch: a reader shows an empty folder (EMPTY_TREE), a writer makes
 * the first commit. */
export class UnbornBranch extends Error {
  constructor(readonly branch: string | undefined) { super(`${branch ?? 'The default branch'} has no commits yet`); }
}

/** Git's empty tree (SHA-1), which every repository can read: what an unborn branch holds. */
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** Tips `readMirrored` last saw origin advertise, by mirror and branch. */
const recentTips = new Map<string, { commit: string; branch: string; at: number }>();
/** When origin last answered a credential for each mirror (its ls-remote), and its default branch then. */
const proofs = new Map<string, { at: number; head?: string }>();

/** Forget the tip `readMirrored` trusts for `branch` (this process just
 * pushed it), so the next read asks origin instead of showing the old one. */
export function forgetMirroredTip(source: string, scope: string | undefined, branch: string): void {
  if (!usesPersistentMirrors()) return;
  recentTips.delete(`${persistentMirror(source, scope)}\n${branch}`);
}

/** Keep a persistent mirror from eviction while a read outlives the call
 * that borrowed it (the Files page's dating walk, git-times.ts): a shared
 * `.use` hold, taken at once or not at all. None for a scratch copy (not
 * persistent) or a mirror being evicted. */
export async function holdMirror(mirror: string): Promise<(() => void) | undefined> {
  if (!isPersistentMirror(mirror)) return undefined;
  return acquireFileLock(lockFile(mirror, 'use'), { shared: true, waitMs: 0 }).catch(() => undefined);
}

/** Whether `mirror` (as a read was given it) is the host's kept mirror, not a scratch copy gone after the read. */
export function isPersistentMirror(mirror: string): boolean {
  return usesPersistentMirrors() && path.dirname(mirror) === mirrorRoot();
}

function usesPersistentMirrors(): boolean { return maxBytes() > 0 && process.platform === 'linux'; }

function persistentMirror(source: string, scope: string | undefined): string {
  return path.join(mirrorRoot(), `${crypto.createHash('sha256').update(JSON.stringify([scope ?? null, sshUser(source),
    canonicalRepositoryIdentity(source)])).digest('hex').slice(0, 32)}.git`);
}

/** Ask origin for its tips with the caller's credential, then fetch into the
 * mirror whichever wanted branches it lacks. Returns holding the update lock
 * (`releaseUpdate`), which the caller releases once it borrows the mirror. */
async function syncMirror(source: string, env: Record<string, string>,
  options: { branch?: string; also?: string[]; scratch: string; scope?: string }): Promise<{
    mirror: string; persistent: boolean; branch?: string; wanted: string[]; empty: boolean; releaseUpdate?: () => void }> {
  const named = [options.branch, ...(options.also ?? [])].filter((name): name is string => name !== undefined);
  for (const name of named) if (!validGitBranch(name)) throw new Error(`Git broker rejected invalid branch "${name}"`);
  const listed = await git(options.scratch, ['ls-remote', '--symref', source, 'HEAD', ...named.map((name) => `refs/heads/${name}`)],
    { env, timeoutMs: 2 * 60_000 });
  if (listed.code !== 0) throw new Error(listed.stderr || listed.stdout || 'git ls-remote failed');
  const advertised = parseAdvertisement(listed.stdout);
  const branch = options.branch ?? advertised.head;
  const empty = !Object.keys(advertised.tips).length;
  if (options.branch && !advertised.tips[options.branch]) {
    // No branches at all (a new repository), or HEAD names this one unborn.
    if (empty || advertised.head === options.branch) throw new UnbornBranch(options.branch);
    throw new Error(`Remote branch ${options.branch} not found in upstream origin`);
  }
  const wanted = [...new Set([branch, ...(options.also ?? [])])]
    .filter((name): name is string => Boolean(name && advertised.tips[name]));

  const persistent = usesPersistentMirrors();
  const mirror = persistent ? persistentMirror(source, options.scope) : path.join(options.scratch, 'mirror.git');
  if (persistent) fs.mkdirSync(mirrorRoot(), { recursive: true });
  const releaseUpdate = persistent ? await acquireFileLock(lockFile(mirror, 'lock'), { waitMs: LOCK_WAIT_MS }) : undefined;
  try {
    await ensureMirror(mirror);
    const stale: string[] = [];
    for (const name of wanted) {
      const local = await git(mirror, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}^{commit}`]);
      if (local.code !== 0 || local.stdout.trim() !== advertised.tips[name]) stale.push(name);
    }
    if (stale.length) {
      await dropConflictingRefs(mirror, stale);
      const fresh = persistent && !(await git(mirror, ['for-each-ref', '--count=1', '--format=x', 'refs/heads/'])).stdout.trim();
      const before = persistent && !fresh ? recordedBytes(mirror) ?? directoryBytes(mirror) : 0;
      const started = Date.now();
      const fetched = await git(mirror, [...QUIET_REPOSITORY, 'fetch', '--no-tags', '--no-write-fetch-head', source,
        ...stale.map((name) => `+refs/heads/${name}:refs/heads/${name}`)], { env, timeoutMs: 10 * 60_000 });
      if (fetched.code !== 0) throw new Error(fetched.stderr || fetched.stdout || 'git fetch failed');
      if (persistent) {
        const after = await collectGarbage(mirror);
        const bytes = Math.max(0, after - before);
        mirrorCounters.fetchedBytes += bytes;
        if (fresh) {
          mirrorCounters.clones++;
          mirrorLog(`cloned ${path.basename(mirror, '.git').slice(0, 8)}: ${megabytes(after)} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
        } else mirrorCounters.fetches++;
      }
    }
  } catch (error) {
    releaseUpdate?.();
    throw error;
  }
  if (persistent) {
    if (proofs.size >= 1_024) proofs.delete(proofs.keys().next().value!);
    proofs.set(mirror, { at: Date.now(), ...(advertised.head ? { head: advertised.head } : {}) });
  }
  return { mirror, persistent, branch, wanted, empty, releaseUpdate };
}

/** Stop borrowing a mirror: touch it (its mtime orders eviction), drop the
 * shared `.use` lock and evict what no longer fits. */
function borrowRelease(mirror: string, persistent: boolean, releaseUse: (() => void) | undefined): () => Promise<void> {
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    if (!persistent) return;
    const now = new Date();
    try { fs.utimesSync(mirror, now, now); } catch { /* evicted or unreadable: eviction copes */ }
    releaseUse?.();
    await evictMirrors();
  };
}

/** `ls-remote --symref` names the default branch and gives its tip only as
 * HEAD's, so a HEAD line counts as a tip of that branch. */
function parseAdvertisement(output: string): { head?: string; tips: Record<string, string> } {
  let head: string | undefined;
  let headTip: string | undefined;
  const tips: Record<string, string> = {};
  for (const line of output.split('\n')) {
    const symref = line.match(/^ref: refs\/heads\/(\S+)\tHEAD$/);
    if (symref) { head = symref[1]; continue; }
    const tip = line.match(/^([0-9a-f]{40}(?:[0-9a-f]{24})?)\t(HEAD|refs\/heads\/(\S+))$/);
    if (tip?.[3]) tips[tip[3]] = tip[1]!;
    else if (tip) headTip = tip[1];
  }
  if (head && headTip) tips[head] ??= headTip;
  return { head, tips };
}

/** Origin cannot hold both `a` and `a/b`, so a mirrored branch that conflicts
 * with a wanted name that way was deleted on origin, and would make the fetch
 * fail for as long as the mirror lives. Deleting a ref removes no objects, so
 * clones still borrowing the mirror are unaffected. */
async function dropConflictingRefs(mirror: string, wanted: string[]): Promise<void> {
  const listed = await git(mirror, ['for-each-ref', '--format=%(refname)', 'refs/heads/']);
  if (listed.code !== 0) throw new Error(listed.stderr || listed.stdout);
  const conflicting = listed.stdout.split('\n').filter(Boolean).filter((ref) => wanted.some((name) => {
    const branch = ref.slice('refs/heads/'.length);
    return branch.startsWith(`${name}/`) || name.startsWith(`${branch}/`);
  }));
  for (const ref of conflicting) {
    const deleted = await git(mirror, ['update-ref', '-d', ref]);
    if (deleted.code !== 0) throw new Error(deleted.stderr || deleted.stdout);
  }
}

/** The login a network remote names. Hosts resolve relative paths against
 * that user's home, so it is part of which repository is meant. */
function sshUser(source: string): string {
  if (source.includes('://')) {
    try { return decodeURIComponent(new URL(source).username); } catch { return ''; }
  }
  return source.match(/^([^@/:]+)@[^/:]+:/)?.[1] ?? '';
}

async function ensureMirror(mirror: string): Promise<void> {
  const bare = fs.existsSync(mirror) ? await git(mirror, ['rev-parse', '--is-bare-repository']).catch(() => undefined) : undefined;
  if (bare?.code === 0 && bare.stdout.trim() === 'true') return;
  // An interrupted initialization leaves an unusable directory; start over.
  fs.rmSync(mirror, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(mirror), { recursive: true });
  const created = await git(path.dirname(mirror), ['init', '-q', '--bare', mirror]);
  if (created.code !== 0) throw new Error(created.stderr || created.stdout || 'could not create Git mirror');
  // Keep received packs as they are: exploding a small fetch of large blobs
  // into loose objects recompresses every byte.
  for (const [key, value] of [['maintenance.auto', 'false'], ['gc.autoDetach', 'false'], ['core.logAllRefUpdates', 'false'],
    ['fetch.unpackLimit', '1']]) {
    const configured = await git(mirror, ['config', key!, value!]);
    if (configured.code !== 0) throw new Error(configured.stderr || configured.stdout);
  }
}

/** Repack (and prune) only while no scratch clone borrows the mirror: a live
 * clone may need an object a force-pushed branch just left unreachable. Called
 * under the update lock; the size is recorded either way. */
async function collectGarbage(mirror: string): Promise<number> {
  const exclusive = await acquireFileLock(lockFile(mirror, 'use'), { waitMs: 0 });
  try {
    if (exclusive) await git(mirror, ['-c', 'gc.autoDetach=false', '-c', 'maintenance.auto=false', 'gc', '--auto', '--quiet'], { timeoutMs: 10 * 60_000 });
  } finally { exclusive?.(); }
  const bytes = directoryBytes(mirror);
  fs.writeFileSync(path.join(mirror, SIZE_FILE), `${bytes}\n`);
  return bytes;
}

function recordedBytes(mirror: string): number | undefined {
  try {
    const recorded = Number(fs.readFileSync(path.join(mirror, SIZE_FILE), 'utf8').trim());
    return Number.isFinite(recorded) ? recorded : undefined;
  } catch { return undefined; }
}

/**
 * Why the least recently used mirror left should go now, or undefined: the
 * free-disk floor first (whatever the mirror's age, the only one too), then
 * the cache's size and count, which never take a mirror used in the last
 * MIRROR_RECENT_MS nor the only one.
 */
export function evictionReason(cache: { bytes: number; count: number; free: number; floor: number; maxBytes: number; maxCount: number },
  usedAt: number, now: number): 'floor' | 'size' | 'count' | undefined {
  if (cache.free < cache.floor) return 'floor';
  if (cache.count <= 1 || now - usedAt < MIRROR_RECENT_MS) return undefined;
  if (cache.bytes > cache.maxBytes) return 'size';
  if (cache.count > cache.maxCount) return 'count';
  return undefined;
}

/** The free space mirrors must leave on their filesystem of `totalBytes`: KARMAX_GIT_MIRROR_MIN_FREE_BYTES, else the larger of 10% and 20 GiB. */
export function freeFloor(totalBytes: number, env: NodeJS.ProcessEnv = process.env): number {
  const configured = env.KARMAX_GIT_MIRROR_MIN_FREE_BYTES;
  const bytes = Number(configured);
  if (configured !== undefined && configured.trim() !== '' && Number.isFinite(bytes) && bytes >= 0) return bytes;
  return Math.max(FLOOR_MIN_BYTES, Math.ceil(totalBytes * FLOOR_SHARE));
}

/** Free and total bytes of the filesystem holding `directory` (as an unprivileged user may use them); unknown is all free. */
function diskSpace(directory: string): { free: number; total: number } {
  try {
    const stats = fs.statfsSync(directory);
    return { free: Number(stats.bavail) * Number(stats.bsize), total: Number(stats.blocks) * Number(stats.bsize) };
  } catch { return { free: Number.POSITIVE_INFINITY, total: 0 }; }
}

/** Remove least recently used mirrors not in use while the cache is past its bounds (`evictionReason`). */
async function evictMirrors(): Promise<void> {
  const root = mirrorRoot();
  let names: string[];
  try { names = fs.readdirSync(root).filter((name) => name.endsWith('.git')); }
  catch { return; }
  const mirrors = names.flatMap((name) => {
    const mirror = path.join(root, name);
    const stat = fs.statSync(mirror, { throwIfNoEntry: false });
    if (!stat) return [];
    return [{ mirror, usedAt: stat.mtimeMs, bytes: recordedBytes(mirror) ?? directoryBytes(mirror) }];
  }).sort((a, b) => a.usedAt - b.usedAt);
  const space = diskSpace(root);
  const cache = { bytes: mirrors.reduce((sum, entry) => sum + entry.bytes, 0), count: mirrors.length, free: space.free,
    floor: freeFloor(space.total), maxBytes: maxBytes(), maxCount: MAX_MIRRORS };
  const now = Date.now();
  for (const { mirror, usedAt, bytes } of mirrors) {
    const reason = evictionReason(cache, usedAt, now);
    if (!reason) continue;
    // Mirrors being updated or borrowed (mid-read) are skipped, never waited for.
    const update = await acquireFileLock(lockFile(mirror, 'lock'), { waitMs: 0 });
    if (!update) continue;
    try {
      const exclusive = await acquireFileLock(lockFile(mirror, 'use'), { waitMs: 0 });
      if (!exclusive) continue;
      try { fs.rmSync(mirror, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
      finally { exclusive(); }
      for (const key of recentTips.keys()) if (key.startsWith(`${mirror}\n`)) recentTips.delete(key);
      proofs.delete(mirror);
      cache.bytes -= bytes;
      cache.count--;
      cache.free = Number.isFinite(cache.free) ? Math.max(cache.free + bytes, diskSpace(root).free) : cache.free;
      mirrorCounters.evictions[reason]++;
      mirrorLog(`evicted ${path.basename(mirror, '.git').slice(0, 8)} (${reason}): ${megabytes(bytes)}, idle ${Math.round((now - usedAt) / 1000)} s; `
        + `${cache.count} left, ${megabytes(cache.bytes)}, ${megabytes(cache.free)} free`);
    } finally { update(); }
  }
}

/** What this process's mirror cache did since it started (wiki ops/deriver § Git mirrors; `/api/metrics`). */
export const mirrorCounters = { clones: 0, fetches: 0, fetchedBytes: 0, evictions: { floor: 0, size: 0, count: 0 } };

/** The persistent mirrors now: how many and their recorded bytes (what `/api/metrics` reports). */
export function mirrorCache(): { count: number; bytes: number } {
  if (!usesPersistentMirrors()) return { count: 0, bytes: 0 };
  let names: string[];
  try { names = fs.readdirSync(mirrorRoot()).filter((name) => name.endsWith('.git')); } catch { return { count: 0, bytes: 0 }; }
  return { count: names.length, bytes: names.reduce((sum, name) => sum + (recordedBytes(path.join(mirrorRoot(), name)) ?? 0), 0) };
}

let mirrorLog: (line: string) => void = (line) => console.warn(`[git-mirror] ${line}`);
/** Where clones and evictions are told (tests silence it). */
export function onMirrorLog(log: (line: string) => void): void { mirrorLog = log; }

function megabytes(bytes: number): string {
  return Number.isFinite(bytes) ? `${(bytes / 1024 ** 2).toFixed(bytes < 10 * 1024 ** 2 ? 1 : 0)} MiB` : 'unknown';
}

/** Lock files live beside their mirror and are never removed: a contender may
 * still hold one open (see acquireFileLock). */
function lockFile(mirror: string, kind: 'lock' | 'use'): string {
  return `${mirror.slice(0, -'.git'.length)}.${kind}`;
}

function directoryBytes(directory: string): number {
  let total = 0;
  const pending = [directory];
  while (pending.length) {
    const current = pending.pop()!;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const child = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(child);
      else if (entry.isFile()) total += fs.statSync(child, { throwIfNoEntry: false })?.size ?? 0;
    }
  }
  return total;
}

function mirrorRoot(): string { return path.join(karmaxHome(), 'cache', 'git-mirrors'); }

/** KARMAX_GIT_MIRROR_MAX_BYTES, else 20 GiB. Empty is unset (Compose passes `${VAR:-}` as ''), never 0, which turns the cache off. */
function maxBytes(): number {
  const raw = process.env.KARMAX_GIT_MIRROR_MAX_BYTES;
  const configured = Number(raw);
  return raw !== undefined && raw.trim() !== '' && Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_MAX_BYTES;
}
