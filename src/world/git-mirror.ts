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
 * they can never drop an object a clone still reads. Least recently used idle
 * mirrors are removed once the cache exceeds KARMAX_GIT_MIRROR_MAX_BYTES
 * (default 2 GiB) or 32 repositories. `0` keeps no cache: each operation's
 * mirror then lives only in its own temporary directory, as it always does off
 * Linux, where those locks are unavailable.
 *
 * A scratch clone can read by SHA every object its mirror holds, including
 * those of branches origin has since deleted, so a mirror is shared only by
 * operations with the same `scope` (the tenant's enrollment of the repository,
 * or the SSH identity it authenticates as) and the same SSH user: `~/repo`
 * names a different repository for each user of one host.
 */

const MAX_MIRRORS = 32;
const DEFAULT_MAX_BYTES = 2 * 1024 ** 3;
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
  const known = mirror && options.maxAgeMs ? recentTips.get(key) : undefined;
  if (mirror && known && Date.now() - known.at < options.maxAgeMs!) {
    // Eviction needs `.use` exclusively, so once held the objects stay.
    const releaseUse = await acquireFileLock(lockFile(mirror, 'use'), { shared: true, waitMs: LOCK_WAIT_MS });
    if (releaseUse) {
      try {
        const wanted = options.commit ?? known.commit;
        const present = await git(mirror, ['cat-file', '-e', `${wanted}^{commit}`]).catch(() => undefined);
        if (present?.code === 0) return await read(mirror, wanted, known.branch);
      } finally { releaseUse(); }
    }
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
      const fetched = await git(mirror, [...QUIET_REPOSITORY, 'fetch', '--no-tags', '--no-write-fetch-head', source,
        ...stale.map((name) => `+refs/heads/${name}:refs/heads/${name}`)], { env, timeoutMs: 10 * 60_000 });
      if (fetched.code !== 0) throw new Error(fetched.stderr || fetched.stdout || 'git fetch failed');
      if (persistent) await collectGarbage(mirror);
    }
  } catch (error) {
    releaseUpdate?.();
    throw error;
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
async function collectGarbage(mirror: string): Promise<void> {
  const exclusive = await acquireFileLock(lockFile(mirror, 'use'), { waitMs: 0 });
  try {
    if (exclusive) await git(mirror, ['-c', 'gc.autoDetach=false', '-c', 'maintenance.auto=false', 'gc', '--auto', '--quiet'], { timeoutMs: 10 * 60_000 });
  } finally { exclusive?.(); }
  fs.writeFileSync(path.join(mirror, SIZE_FILE), `${directoryBytes(mirror)}\n`);
}

/** Remove least recently used idle mirrors until the cache fits its bounds. */
async function evictMirrors(): Promise<void> {
  const root = mirrorRoot();
  let names: string[];
  try { names = fs.readdirSync(root).filter((name) => name.endsWith('.git')); }
  catch { return; }
  const mirrors = names.flatMap((name) => {
    const mirror = path.join(root, name);
    const stat = fs.statSync(mirror, { throwIfNoEntry: false });
    if (!stat) return [];
    let recorded = NaN;
    try { recorded = Number(fs.readFileSync(path.join(mirror, SIZE_FILE), 'utf8').trim()); } catch { /* not fetched into yet */ }
    return [{ mirror, usedAt: stat.mtimeMs, bytes: Number.isFinite(recorded) ? recorded : directoryBytes(mirror) }];
  }).sort((a, b) => a.usedAt - b.usedAt);
  let total = mirrors.reduce((sum, entry) => sum + entry.bytes, 0);
  let count = mirrors.length;
  for (const { mirror, bytes } of mirrors) {
    if (total <= maxBytes() && count <= MAX_MIRRORS) break;
    // Mirrors being updated or borrowed are skipped, never waited for.
    const update = await acquireFileLock(lockFile(mirror, 'lock'), { waitMs: 0 });
    if (!update) continue;
    try {
      const exclusive = await acquireFileLock(lockFile(mirror, 'use'), { waitMs: 0 });
      if (!exclusive) continue;
      try { fs.rmSync(mirror, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
      finally { exclusive(); }
      total -= bytes;
      count--;
    } finally { update(); }
  }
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

function maxBytes(): number {
  const configured = Number(process.env.KARMAX_GIT_MIRROR_MAX_BYTES);
  return process.env.KARMAX_GIT_MIRROR_MAX_BYTES !== undefined && Number.isFinite(configured) && configured >= 0
    ? configured : DEFAULT_MAX_BYTES;
}
