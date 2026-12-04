import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { wikiRoot } from './wiki.js';
import { withDirectoryLock } from '../world/worktree-lock.js';
import { materializeGitCredential, type GitCredential } from '../world/git-credential.js';
import { BRAND } from '../domain/brand.js';
import { NotFoundError, ValidationError } from '../platform/errors.js';

export const PROJECT_WIKI_BRANCH = 'main';

function git(root: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: env ? { ...process.env, ...env } : process.env,
    // Remote wiki provisioning runs before the gateway binds. An unreachable SSH
    // endpoint must fail best-effort setup, never freeze the entire task system.
    timeout: 15_000,
    killSignal: 'SIGKILL',
  }).trim();
}

function gitAsync(root: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', root, ...args], {
      encoding: 'utf8',
      env: env ? { ...process.env, ...env } : process.env,
      timeout: 15_000,
      killSignal: 'SIGKILL',
    }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout.trim());
    });
  });
}

function setRemote(root: string, remote: string): void {
  let exists = true;
  try { git(root, ['remote', 'get-url', 'origin']); } catch { exists = false; }
  git(root, exists ? ['remote', 'set-url', 'origin', remote] : ['remote', 'add', 'origin', remote]);
}

/** Canonical writes, task landings, and remote reconciliation share one lane
 * across the gateway and activity worker. Keep the lock outside the checkout
 * so initial repository creation neither dirties the wiki nor pre-creates .git. */
export async function serializeProjectWikiOperation<T>(root: string, operation: () => Promise<T> | T): Promise<T> {
  const resolved = path.resolve(root);
  const lock = path.join(path.dirname(resolved), `.${path.basename(resolved)}.karmax-wiki.lock`);
  return withDirectoryLock(lock, async () => operation());
}

export class ProjectWikiPublishError extends Error {
  readonly code = 'wiki_remote_sync_failed';
  readonly status = 502;

  constructor(cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`Project wiki was committed locally, but publishing it to GitHub failed: ${detail}`);
    this.name = 'ProjectWikiPublishError';
    this.cause = cause;
  }
}

/** Existing project wiki folders are migrated in place: initializing Git does
 * not rewrite any page, and the first commit simply establishes their baseline. */
export function ensureProjectWikiRepository(contentDir: string, projectId: string): string {
  const root = wikiRoot(contentDir, 'project', projectId);
  fs.mkdirSync(root, { recursive: true });
  if (!fs.existsSync(path.join(root, '.git'))) {
    execFileSync('git', ['init', '-q', '-b', PROJECT_WIKI_BRANCH, root]);
    git(root, ['config', 'user.name', BRAND]);
    git(root, ['config', 'user.email', `${BRAND}@localhost`]);
  }
  try { git(root, ['rev-parse', '--verify', 'HEAD']); }
  catch {
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '--allow-empty', '-m', `${BRAND}: initialize project wiki`]);
  }
  try { git(root, ['rev-parse', '--verify', `refs/heads/${PROJECT_WIKI_BRANCH}`]); }
  catch { git(root, ['branch', PROJECT_WIKI_BRANCH, 'HEAD']); }
  const current = git(root, ['branch', '--show-current']);
  if (current && current !== PROJECT_WIKI_BRANCH) git(root, ['switch', '-q', PROJECT_WIKI_BRANCH]);
  return root;
}

/** Remove a deleted project's wiki: its repository and branch views. It runs in
 * the wiki's Git lane, so an in-flight sync cannot write into it mid-removal. */
export async function removeProjectWikiRepository(contentDir: string, projectId: string): Promise<void> {
  const root = wikiRoot(contentDir, 'project', projectId);
  await serializeProjectWikiOperation(root, async () => {
    await fs.promises.rm(path.join(contentDir, 'wiki-views', projectId), { recursive: true, force: true });
    await fs.promises.rm(root, { recursive: true, force: true });
  });
}

/** Gateway startup must not run Git synchronously on the HTTP event loop. */
export async function ensureProjectWikiRepositoryAsync(contentDir: string, projectId: string): Promise<string> {
  return ensureWikiRepositoryAt(wikiRoot(contentDir, 'project', projectId), 'project wiki');
}

/** The organization wiki's canonical checkout as a Git repository too (wiki
 * features/organization-wiki): its folder migrates in place, its first commit
 * the baseline of what was there. */
export async function ensureOrganizationWikiRepository(contentDir: string, organizationId: string): Promise<string> {
  return ensureWikiRepositoryAt(wikiRoot(contentDir, 'organization', organizationId), 'organization wiki');
}

async function ensureWikiRepositoryAt(root: string, what: string): Promise<string> {
  return serializeProjectWikiOperation(root, async () => {
    await fs.promises.mkdir(root, { recursive: true });
    if (!fs.existsSync(path.join(root, '.git'))) {
      await gitAsync(root, ['init', '-q', '-b', PROJECT_WIKI_BRANCH]);
      await gitAsync(root, ['config', 'user.name', BRAND]);
      await gitAsync(root, ['config', 'user.email', `${BRAND}@localhost`]);
    }
    try { await gitAsync(root, ['rev-parse', '--verify', 'HEAD']); }
    catch {
      await gitAsync(root, ['add', '-A']);
      await gitAsync(root, ['commit', '-q', '--allow-empty', '-m', `${BRAND}: initialize ${what}`]);
    }
    try { await gitAsync(root, ['rev-parse', '--verify', `refs/heads/${PROJECT_WIKI_BRANCH}`]); }
    catch { await gitAsync(root, ['branch', PROJECT_WIKI_BRANCH, 'HEAD']); }
    const current = await gitAsync(root, ['branch', '--show-current']);
    if (current && current !== PROJECT_WIKI_BRANCH) await gitAsync(root, ['switch', '-q', PROJECT_WIKI_BRANCH]);
    return root;
  });
}

/**
 * Commit wiki changes.
 *
 * `pathspecs` scopes the commit to the entries the caller actually touched.
 * `git add -A` stages the WHOLE shared canonical root, and the root is shared by
 * every agent and browser tab editing that project's wiki — so with two
 * concurrent edits (write A → write B → commit A → commit B) commit A carried
 * B's half-finished page and commit B was empty. The version history then
 * attributes each change to the wrong author and the wrong message, which is
 * exactly what the history exists to prevent.
 *
 * Omitting `pathspecs` keeps the old whole-tree behaviour, which is still what
 * baseline/initialization commits want.
 *
 * The two per-page call sites in `src/platform/api.ts` (`wiki: update …` and
 * `wiki: delete …`) pass their page path so a per-page edit is a per-page commit;
 * a rename passes both the new and previous path.
 */
export function commitProjectWiki(root: string, message: string, pathspecs?: string[], author?: string): string {
  const specs = (pathspecs ?? []).filter((spec) => spec && !spec.startsWith('-') && !spec.includes('..'));
  // `--` separates pathspecs from options, so a page path can never be read as a
  // git flag even if the filter above is bypassed.
  git(root, specs.length ? ['add', '--all', '--', ...specs] : ['add', '-A']);
  // Who made the edit, when it was a person or an agent (the committer stays the platform).
  const by = author ? [`--author=${wikiAuthor(author)}`] : [];
  try { git(root, ['commit', '-q', ...by, '-m', message, ...(specs.length ? ['--', ...specs] : [])]); }
  catch (error) {
    const status = git(root, ['status', '--porcelain', ...(specs.length ? ['--', ...specs] : [])]);
    if (status) throw error;
  }
  return git(root, ['rev-parse', 'HEAD']);
}

/** A principal (`user:…`, `task:…`) as a Git author: it names the editor without an e-mail address. */
export function wikiAuthor(principal: string): string {
  const name = principal.replace(/[<>\n\r]/g, '').trim() || BRAND;
  return `${name} <${name.replace(/[^A-Za-z0-9._-]+/g, '-')}@${BRAND}.invalid>`;
}

export function projectWikiBranches(root: string): string[] {
  try {
    return git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])
      .split('\n').map((value) => value.trim()).filter(Boolean);
  } catch {
    return [PROJECT_WIKI_BRANCH];
  }
}

/** Where branches fetched from the wiki's remote are kept: beside the
 * canonical branches, never among them, so the picker (refs/heads) and the
 * worktree worlds that check branches out of this repository never meet one. */
const REMOTE_BRANCHES = 'refs/remotes/origin/';

/** A wiki branch name the views accept. */
function checkedWikiBranch(root: string, ref: string): void {
  let valid = /^[A-Za-z0-9._/-]+$/.test(ref) && !ref.includes('..') && !ref.startsWith('-');
  if (valid) try { git(root, ['check-ref-format', '--branch', ref]); } catch { valid = false; }
  if (!valid) throw new ValidationError(`"${ref}" is not a branch name`);
}

/** The ref a wiki branch is read from: its canonical branch, else what was
 * last fetched of it from the wiki's remote (fetchProjectWikiBranch). */
export function projectWikiBranchRef(root: string, ref: string): string | undefined {
  for (const candidate of [`refs/heads/${ref}`, `${REMOTE_BRANCHES}${ref}`]) {
    try { git(root, ['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`]); return candidate; }
    catch { /* not here */ }
  }
  return undefined;
}

/** A wiki branch the repository does not have (any more). */
export class WikiBranchMissing extends NotFoundError {
  constructor(readonly branch: string) { super(`That branch no longer exists: ${branch}`); }
}

/** The wiki's remote could not be asked for a branch. */
export class WikiRemoteUnavailable extends Error {
  readonly status = 502;
  constructor() { super('Couldn’t reach the wiki’s repository to read that branch; try again in a moment.'); }
}

/**
 * Bring one branch from the wiki's remote (its GitHub repository, or tavya's
 * own Git host) into the canonical repository, kept apart under
 * refs/remotes/origin: a cloud task's wiki branch reaches the remote when it
 * is published or its pull request opens, never this repository. Whether the
 * remote has it; a branch the remote no longer has is forgotten here too, so
 * a deleted branch is never shown from an old fetch.
 */
export async function fetchProjectWikiBranch(root: string, branch: string,
  target: { remote: string; credential: GitCredential }): Promise<boolean> {
  checkedWikiBranch(root, branch);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-wiki-auth-'));
  const tracking = `${REMOTE_BRANCHES}${branch}`;
  try {
    const { env } = materializeGitCredential(dir, target.credential);
    let listed: string;
    try { listed = await gitAsync(root, ['ls-remote', '--heads', target.remote, `refs/heads/${branch}`], env); }
    catch { throw new WikiRemoteUnavailable(); }
    if (!listed.split('\n').some((line) => line.trim().endsWith(`\trefs/heads/${branch}`))) {
      await gitAsync(root, ['update-ref', '-d', tracking]).catch(() => undefined);
      return false;
    }
    try { await gitAsync(root, ['fetch', '--no-tags', '--quiet', target.remote, `+refs/heads/${branch}:${tracking}`], env); }
    catch { if (!projectWikiBranchRef(root, branch)) throw new WikiRemoteUnavailable(); }
    return true;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Materialize a read-only branch view as a detached worktree. This is kept
 * outside the repository so wiki traversal never exposes Git internals. The
 * branch is the canonical one, else the copy fetched from the wiki's remote;
 * one it has neither of is a WikiBranchMissing, in plain words. */
export function projectWikiBranchView(contentDir: string, projectId: string, ref: string): string {
  const root = ensureProjectWikiRepository(contentDir, projectId);
  checkedWikiBranch(root, ref);
  const branchRef = projectWikiBranchRef(root, ref);
  if (!branchRef) throw new WikiBranchMissing(ref);
  const key = crypto.createHash('sha256').update(ref).digest('hex').slice(0, 16);
  const view = path.join(contentDir, 'wiki-views', projectId, key);
  fs.mkdirSync(path.dirname(view), { recursive: true });
  const head = git(root, ['rev-parse', branchRef]);
  // REUSE a valid view instead of rebuilding it. This is a read path — two people
  // opening the same wiki branch at the same time is the normal case — and the
  // unconditional `worktree remove --force` + re-add meant the second request
  // deleted the directory the first was midway through reading, so the first saw
  // a half-empty wiki (or ENOENT). A detached worktree already at the right commit
  // is byte-identical to the one the rebuild would produce, so there is nothing to
  // gain from rebuilding it.
  if (fs.existsSync(path.join(view, '.git'))) {
    try {
      if (git(view, ['rev-parse', 'HEAD']) === head) return view;
      // Same view, different commit: move it forward in place rather than
      // deleting and recreating the directory under a concurrent reader.
      git(view, ['checkout', '-q', '--detach', head]);
      return view;
    } catch { /* corrupt or stale view — fall through and rebuild it */ }
  }
  if (fs.existsSync(view)) {
    try { git(root, ['worktree', 'remove', '--force', view]); }
    catch { fs.rmSync(view, { recursive: true, force: true }); }
  }
  // Deliberately no `worktree prune` here. A prune frees admin-dir names across
  // the whole repo, and this wiki repo is also checked out into every multi-repo
  // world — so a prune racing a world's `worktree remove` can hand that world's
  // name away mid-removal (see src/world/worktree-lock.ts). This view's own name
  // is the content hash below, which nothing else can be given, and `add` just
  // suffixes it if the rm fallback above left a stale entry; world create and
  // destroy prune the repo properly, under the lock.
  git(root, ['worktree', 'add', '--force', '--detach', view, branchRef]);
  return view;
}

async function reconcileProjectWikiRemote(root: string, remote: string, credential: GitCredential): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-wiki-auth-'));
  try {
    // The canonical checkout is shared with the wiki editor. Its normal writes
    // are committed before entering this serialized lane, so dirt here means an
    // interrupted/manual operation that must be preserved rather than swept
    // into an automatic remote reconciliation merge.
    const status = git(root, ['status', '--porcelain']);
    if (status) throw new Error(`canonical project wiki has uncommitted changes:\n${status}`);
    const { env } = materializeGitCredential(dir, credential);
    setRemote(root, remote);
    // A PR-policy task is landed by GitHub, so origin/main can legitimately be
    // ahead of the canonical local checkout the next time the gateway starts.
    // Fetch and reconcile that history before publishing local wiki edits. A
    // blind push here used to fail forever with "fetch first" after every wiki
    // PR merge because the retry repeated the exact same push without fetching.
    const remoteHead = await gitAsync(root,
      ['ls-remote', '--heads', 'origin', `refs/heads/${PROJECT_WIKI_BRANCH}`], env);
    if (remoteHead) {
      const tracking = `refs/remotes/origin/${PROJECT_WIKI_BRANCH}`;
      await gitAsync(root, ['fetch', '--no-tags', 'origin',
        `+refs/heads/${PROJECT_WIKI_BRANCH}:${tracking}`], env);
      let remoteIsAncestor = true;
      try { git(root, ['merge-base', '--is-ancestor', tracking, PROJECT_WIKI_BRANCH]); }
      catch { remoteIsAncestor = false; }
      if (!remoteIsAncestor) {
        try {
          // This fast-forwards the ordinary GitHub-merge case. If local wiki
          // edits raced the remote merge, retain both with a normal merge commit
          // rather than overwriting either side. Unrelated history is possible
          // when a repository was initialized manually before it was connected.
          await gitAsync(root, [
            '-c', `user.name=${BRAND}`, '-c', `user.email=${BRAND}@localhost`,
            'merge', '--no-edit', '--allow-unrelated-histories',
            '-m', `${BRAND}: sync origin/${PROJECT_WIKI_BRANCH}`,
            tracking,
          ]);
        } catch (error) {
          // Never leave the shared canonical wiki in a conflicted merge state.
          await gitAsync(root, ['merge', '--abort']).catch(() => undefined);
          throw error;
        }
      }
    }
    await gitAsync(root, ['push', '-u', 'origin', `${PROJECT_WIKI_BRANCH}:${PROJECT_WIKI_BRANCH}`], env);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Wire/reconcile a canonical project wiki with its remote. This shares the
 * same lane as interface edits, so startup synchronization cannot race a save. */
export async function setProjectWikiRemote(root: string, remote: string, credential: GitCredential): Promise<void> {
  await serializeProjectWikiOperation(root, () => reconcileProjectWikiRemote(root, remote, credential));
}

/** Apply one canonical wiki mutation and publish its resulting commit before
 * acknowledging the write. `publish` is resolved inside the repository lane so
 * its short-lived credential and the fetch/merge/push are contiguous with the
 * commit. A task-branch edit must not use this helper: it lands through the
 * task's ordinary Review/Merge path instead.
 *
 * The mutation is awaited before anything is published: KarmaxApi's are async,
 * and calling one without awaiting it published the previous commit, then left
 * a refused edit ("an entry already exists") as a rejection nothing handled
 * until the push had finished (tavya-error 898a8a05d25ae93e). A refused
 * mutation is the caller's own error, never a publish failure. */
export async function mutateAndPublishProjectWiki<T>(
  root: string,
  mutation: () => T | Promise<T>,
  publish: () => Promise<{ remote: string; credential: GitCredential } | undefined>,
): Promise<T> {
  return serializeProjectWikiOperation(root, async () => {
    const result = await mutation();
    try {
      const target = await publish();
      if (target) await reconcileProjectWikiRemote(root, target.remote, target.credential);
    } catch (error) {
      throw new ProjectWikiPublishError(error);
    }
    return result;
  });
}

/**
 * A project wiki page's content as the last commit at or before `at` (ms)
 * left it, from the canonical wiki's Git history; undefined when the page did
 * not exist then or the history cannot be read. A fork's Notes as they stood
 * at its fork point (wiki features/long-running).
 */
export function wikiPageAt(root: string, pagePath: string, at: number): string | undefined {
  const safe = pagePath.replace(/^\/+|\/+$/g, '');
  if (!safe || safe.split('/').some((part) => !part || part === '..' || part.startsWith('-'))) return undefined;
  try {
    const commit = git(root, ['log', '-1', '--format=%H', `--before=@${Math.floor(at / 1000)}`, '--', `${safe}/`]).trim();
    if (!/^[0-9a-f]{40,64}$/.test(commit)) return undefined;
    const names = git(root, ['ls-tree', '--name-only', `${commit}:${safe}`]).split('\n');
    const file = ['SKILL.md', 'MEMORY.md'].find((name) => names.includes(name));
    return file ? git(root, ['show', `${commit}:${safe}/${file}`]) : undefined;
  } catch { return undefined; }
}
