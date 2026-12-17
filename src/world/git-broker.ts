import { withWorktreeLock } from './worktree-lock.js';
import { concurrentMap } from '../util/concurrent-map.js';
import { conflictMarkerFiles as scanConflictMarkers } from './conflict-markers.js';
import { timed } from '../timing/index.js';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { createGitBundle, knownGitCommits, downloadGitBundle, uploadGitBundle, GitBundleTooLarge, largestAddedFiles,
  gitTransferCheck, type AddedFile, type GitBundle } from './git-transfer.js';
import { ensureWorldExcluded } from './secret-exclude.js';
import { IMPORT_HEADER, throughGateway } from './github-gateway-config.js';
import { PLATFORM_DIR } from '../domain/changed-files.js';
import { validGitBranch } from '../util/git-ref.js';
import os from 'node:os';
import path from 'node:path';
import type { World, WorldGitIdentity, WorldRepo } from './types.js';
import { recordedBase, sharesHostRefDatabase, worldRepos, worldRepoSource, worldRepoTarget } from './types.js';
import { ensureIdentity, git, isGitRepo } from './git.js';
import { finalizeMergeRepo, scratchWorktreeHome, type MergeResult } from './merge.js';
import { materializeGitCredential, type GitCredential } from './git-credential.js';
import { canonicalRepositoryIdentity } from './repository-identity.js';
import { BRAND } from '../domain/brand.js';
import { isTransportError } from '../agent/limits.js';
import { mirroredClone, type MirroredClone } from './git-mirror.js';
import { parseHostedUrl } from '../domain/hosted-repository.js';
import { isInitialBase, makeInitialBase } from './initial-base.js';

/** A remote the broker reaches with a credential of its own: SSH-shaped (GitHub's
 * own is rewritten to HTTPS) or a repository tavya hosts (`tavya:`). */
const brokerRemote = (source: string): boolean => /^(?:ssh:\/\/|git@)/.test(source) || Boolean(parseHostedUrl(source));

/** Clone options for the broker's throwaway repositories. `git fetch` and
 * `git commit` start `git maintenance run --auto`, which current Git detaches;
 * it can still be writing `.git/objects` while the clone is being deleted, and
 * the deletion then fails with ENOTEMPTY after the operation itself succeeded.
 * Given to `clone`, the options persist in the clone's config, so every later
 * command in it inherits them. */
const THROWAWAY_CLONE = ['-c', 'maintenance.auto=false', '-c', 'gc.auto=0'];

export interface GitBrokerCredential extends GitCredential {
  /** Which tenant the credential acts for, such as an organization's
   * enrollment of the repository. Only operations with the same scope share a
   * host mirror of the repository (see git-mirror.ts). */
  mirrorScope?: string;
}
export type GitBrokerAuth = Record<string, string> | ((repo: WorldRepo) => Promise<GitBrokerCredential>);
/** Called with the immutable tip actually transported, never a later world HEAD. */
export type OriginPublicationRecorder = (repo: WorldRepo, headSha: string) => void | Promise<void>;
export interface GitBrokerPublishResult {
  pushed: string[];
  skipped: string[];
  /** Per-repository diagnostics for partial publication failures. */
  errors?: Record<string, string>;
  /** Every skipped repository failed because the world could not be reached
   * (a connection that stayed lost): infrastructure, not the task's. */
  unreachable?: true;
  /** Repositories whose remote task branch had moved on (a sub-task's pull
   * request merged into it on GitHub) and was merged into the world's branch
   * before publishing (`integrateRemote`). */
  integrated?: Array<{ repo: string; branch: string; commits: number }>;
}

export interface GitBrokerEnrollmentSpec {
  /** Enrolled SSH-shaped repository URL. Credentials are resolved only by the
   * trusted broker and are never written into the task world. */
  source: string;
  /** Preferred checkout name. A deterministic suffix is added on collision. */
  name?: string;
  branch: string;
  base: string;
  target?: string;
  targetPinned?: boolean;
  identity?: WorldGitIdentity;
}

/**
 * Add a newly attached repository to an already-running world.
 *
 * The authenticated clone and any initialization push happen in a disposable
 * host directory. The world receives only a Git bundle and the public origin
 * URL, preserving the same secret boundary as ordinary world provisioning.
 * Empty repositories are initialized on their configured base branch before
 * the task branch is materialized, so children and later PRs have a real base.
 */
export async function brokerEnrollRepository(
  world: World,
  spec: GitBrokerEnrollmentSpec,
  auth: GitBrokerAuth,
): Promise<WorldRepo> {
  if (spec.name !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(spec.name))
    throw new Error('invalid checkout name');
  if (!brokerRemote(spec.source)) throw new Error('dynamic repository enrollment requires an SSH remote');
  if (!validGitBranch(spec.branch)) throw new Error(`invalid task branch "${spec.branch}"`);
  if (!validGitBranch(spec.base)) throw new Error(`invalid repository base branch "${spec.base}"`);
  if (spec.target && !validGitBranch(spec.target)) throw new Error(`invalid repository target branch "${spec.target}"`);

  const enrolled = worldRepos(world.handle).find((repo) =>
    canonicalRepositoryIdentity(worldRepoSource(repo)) === canonicalRepositoryIdentity(spec.source));
  if (enrolled) return enrolled;
  if (worldRepos(world.handle).some((repo) => repo.root === world.handle.root)) {
    throw new Error('the running world uses a flat repository layout and cannot add another checkout; retry the task to provision the newly attached repository');
  }
  if (!world.writeFileBuffer) throw new Error('this world provider cannot receive brokered Git bundles; retry the task after attaching the repository');

  // A path the agent already made (a task that began without repositories
  // may have a directory named after the repository) is never overwritten:
  // the checkout goes beside it.
  const taken = worldRepos(world.handle).map((repo) => repo.name);
  let name = uniqueEnrollmentName(taken, spec.name ?? repositoryName(spec.source));
  while ((await world.exec('test', ['-e', path.posix.join(world.handle.root, name)], { cwd: world.handle.root })).code === 0) {
    taken.push(name);
    name = uniqueEnrollmentName(taken, spec.name ?? repositoryName(spec.source));
  }
  const root = path.posix.join(world.handle.root, name);

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-git-enroll-'));
  let createdWorldPath = false;
  try {
    const provisional: WorldRepo = {
      name, repo: spec.source, root, branch: spec.branch, base: spec.base,
      ...(spec.target ? { target: spec.target } : {}), targetPinned: spec.targetPinned ?? false,
      sourceAuthority: 'origin',
    };
    const credential = await resolveCredential(auth, provisional);
    const { env } = materializeGitCredential(temp, credential);
    const clone = path.join(temp, 'repo');
    const cloned = await git(temp, ['clone', ...THROWAWAY_CLONE, '-q', '--no-checkout', spec.source, clone],
      { env, timeoutMs: 10 * 60_000 });
    if (cloned.code !== 0) throw new Error(`authenticated clone failed: ${cloned.stderr || cloned.stdout}`);

    let baseSha = await firstCommit(clone, [
      `refs/remotes/origin/${spec.branch}`,
      `refs/remotes/origin/${spec.base}`,
      'refs/remotes/origin/HEAD',
    ]);
    // An empty repository starts from the initial commit, written here only;
    // the first publication brings it to origin (publishInitialBase).
    if (!baseSha) baseSha = await makeInitialBase(clone);
    if (!baseSha) throw new Error(`repository has no resolvable base commit after initializing "${spec.base}"`);

    const bootstrapRef = 'refs/heads/karmax-enrollment-bootstrap';
    const updated = await git(clone, ['update-ref', bootstrapRef, baseSha]);
    if (updated.code !== 0) throw new Error(`could not prepare repository bootstrap: ${updated.stderr || updated.stdout}`);
    const bundlePath = path.join(temp, 'bootstrap.bundle');
    const bundled = await git(clone, ['bundle', 'create', bundlePath, bootstrapRef]);
    if (bundled.code !== 0) throw new Error(`could not package repository bootstrap: ${bundled.stderr || bundled.stdout}`);

    const made = await world.exec('mkdir', ['-p', root], { cwd: world.handle.root });
    if (made.code !== 0) throw new Error(`could not create checkout directory: ${made.stderr || made.stdout}`);
    createdWorldPath = true;
    const relativeRoot = path.posix.relative(world.handle.root, root);
    const bundleRelative = `${relativeRoot}/.karmax-enrollment.bundle`;
    await uploadGitBundle(world, bundlePath, bundleRelative);
    await worldGitOrThrow(world, root, ['init', '-q']);
    await worldGitOrThrow(world, root, ['config', 'user.name', spec.identity?.name ?? BRAND]);
    await worldGitOrThrow(world, root, ['config', 'user.email', spec.identity?.email ?? `${BRAND}@localhost`]);
    await worldGitOrThrow(world, root, ['remote', 'add', 'origin', spec.source]);
    await worldGitOrThrow(world, root, ['fetch', '.karmax-enrollment.bundle',
      `${bootstrapRef}:refs/heads/${spec.branch}`]);
    await worldGitOrThrow(world, root, ['checkout', '-q', spec.branch]);
    await world.exec('rm', ['-f', '.karmax-enrollment.bundle'], { cwd: root });

    const added: WorldRepo = { ...provisional, baseSha };
    world.handle = { ...world.handle, repos: [...worldRepos(world.handle), added] };
    return added;
  } catch (error) {
    if (createdWorldPath) await world.exec('rm', ['-rf', root], { cwd: world.handle.root }).catch(() => undefined);
    throw error;
  } finally {
    removeTemporaryDirectory(temp);
  }
}

async function firstCommit(repo: string, refs: string[]): Promise<string | undefined> {
  for (const ref of refs) {
    const result = await git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    if (result.code === 0 && /^[0-9a-f]{40,64}$/i.test(result.stdout.trim())) return result.stdout.trim();
  }
  return undefined;
}

async function worldGitOrThrow(world: World, cwd: string, args: string[]): Promise<void> {
  const result = await world.exec('git', args, { cwd, timeoutMs: 10 * 60_000 });
  if (result.code !== 0) throw new Error(result.stderr || result.stdout || `git ${args[0]} failed`);
}

function repositoryName(remote: string): string {
  const raw = remote.replace(/\/$/, '').split(/[/:]/).pop()?.replace(/\.git$/, '') || 'repo';
  const safe = raw.replace(/[^A-Za-z0-9._-]/g, '-');
  return safe && !/^\.+$/.test(safe) ? safe : 'repo';
}

function uniqueEnrollmentName(names: string[], preferred: string): string {
  const used = new Set(names);
  if (!used.has(preferred)) return preferred;
  for (let suffix = 2; ; suffix++) if (!used.has(`${preferred}-${suffix}`)) return `${preferred}-${suffix}`;
}

/** Retries cover any other transient writer; the credential file inside must
 * not outlive the operation. Node only retries ENOTEMPTY/EBUSY when maxRetries
 * is explicitly set. */
function removeTemporaryDirectory(directory: string): void {
  fs.rmSync(directory, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  });
}

export function describePublishFailures(result: GitBrokerPublishResult): string {
  if (!result.skipped.length) return '';
  return result.skipped
    .map((repo) => result.errors?.[repo] ? `${repo}: ${result.errors[repo]}` : repo)
    .join('; ');
}

/** Git's own refusal to move a branch it does not contain. A bare "rejected"
 * is not one: `! [remote rejected]` is the server refusing the push itself
 * (push protection, a ruleset, workflow permission), whatever the branch's
 * history, and treating it as a race sent task #725's new branch looking for
 * an "advanced" remote that did not exist. */
const NON_FAST_FORWARD = /non-fast-forward|fetch first|stale info/i;
const REMOTE_REJECTED = /\[remote rejected\][^\n(]*\(([^\n]+)\)/;
const PUSH_PROTECTION = /\bGH0(?:09|13)\b[\s\S]*(?:push protection|secrets detected)|GitHub push protection refused/i;
/** GitHub's own size refusals: a file over 100 MB (GH001) or a push over 2 GB. */
const GITHUB_TOO_LARGE = /\bGH001\b|exceeds GitHub's file size limit|pack exceeds maximum allowed size/i;
/** The phrase every account of a branch too large to publish carries. */
const TOO_LARGE = /\bis too large to publish\b/;
/** GitHub refusing a credential it knows the right to write: a read-only
 * token, an installation without Contents: write, a person without push access. */
const GITHUB_WRITE_REFUSED = /Write access to repository not granted|Permission to \S+ denied to|The requested URL returned error: 403|\bcan't write to\b/i;
const GIT_AUTHORIZATION = /authentication failed|permission denied|could not read from remote repository|repository not found|http basic: access denied|403\b|401\b/i;

/** Turn Git's provider prose into errors that identify the failing safety layer.
 * In particular, a remote ref race must never be rendered as an instruction to
 * connect a GitHub profile, and a local ancestry break must never mention remote
 * credentials at all. */
export function describeGitPushError(repo: WorldRepo, detail: string): string {
  const compact = detail.trim().replace(/\s+/g, ' ').slice(0, 500);
  if (PUSH_PROTECTION.test(detail)) return describePushProtection(repo, detail);
  if (GITHUB_TOO_LARGE.test(detail)) return describeTooLarge(repo, githubSizeRefusal(detail));
  const refused = REMOTE_REJECTED.exec(detail);
  if (refused) {
    const said = remoteLines(detail).filter(line => /^error:/i.test(line))
      .map(line => line.replace(/^error:\s*/i, '')).join(' ').slice(0, 500);
    return `GitHub refused the push of "${repo.branch}" (${refused[1]!.trim()}).${said ? ` GitHub said: ${said}` : ''}`;
  }
  if (NON_FAST_FORWARD.test(detail)) {
    return `remote task branch non-fast-forward for "${repo.branch}": origin advanced or diverged, so ${BRAND} did not overwrite it. `
      + `Fetch origin/${repo.branch} and integrate the remote work, or retry a ${BRAND}-owned rebase only after its exact prior PR head is recorded. `
      + `Reconnect GitHub will not fix this remote-state conflict.${compact ? ` Git said: ${compact}` : ''}`;
  }
  if (GITHUB_WRITE_REFUSED.test(detail)) {
    const said = remoteLines(detail).join(' ').slice(0, 300) || compact;
    return `GitHub refused to let ${BRAND} write to "${repo.name}": it can't write to this repository. `
      + `${BRAND}'s GitHub App needs Contents: read and write on it.${said ? ` GitHub said: ${said}` : ''}`;
  }
  if (GIT_AUTHORIZATION.test(detail)) {
    return `GitHub repository transport authorization is missing or expired for "${repo.name}". `
      + `Reconnect or re-authorize the repository's GitHub App installation, then retry.${compact ? ` Git said: ${compact}` : ''}`;
  }
  return compact || 'git push failed';
}

/** True when GitHub refused to let the credential write to the repository, in
 * Git's output or in describeGitPushError's account of it: a permission only
 * the repository's GitHub side can grant, never the branch's content. */
export function isGithubWriteRefusal(detail: string): boolean {
  return GITHUB_WRITE_REFUSED.test(detail) && !PUSH_PROTECTION.test(detail) && !REMOTE_REJECTED.test(detail);
}

/** True when Git's push output is a non-fast-forward refusal (see NON_FAST_FORWARD). */
export function isNonFastForwardPush(detail: string): boolean {
  return NON_FAST_FORWARD.test(detail) && !REMOTE_REJECTED.test(detail) && !PUSH_PROTECTION.test(detail);
}

/** True for GitHub secret-scanning push protection, in Git's output or in
 * describeGitPushError's account of it. Only rewriting the branch fixes it. */
export function isGithubPushProtectionRejection(detail: string): boolean {
  return PUSH_PROTECTION.test(detail);
}

/** A push refused for what the branch contains — a secret, or more data than
 * may be published (GitHub's file and push limits, this installation's
 * handoff limit) — in Git's output or in the accounts below. No retry,
 * credential or person fixes it: only whoever writes the branch, by taking
 * that content out of every commit that adds it. */
export function isBranchContentRejection(detail: string): boolean {
  return PUSH_PROTECTION.test(detail) || GITHUB_TOO_LARGE.test(detail) || TOO_LARGE.test(detail)
    || RECORDED_BASE_VIOLATION.test(detail);
}

function megabytes(bytes: number): string {
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.max(0.1, bytes / 1024 ** 2).toFixed(1)} MB`;
}

/** GitHub's words about which files were too large ("File x is 150.00 MB; …"). */
function githubSizeRefusal(detail: string): string {
  const files = remoteLines(detail).map(line => line.replace(/^error:\s*/i, ''))
    .filter(line => /^File .+ is [\d.]+ [KMG]B\b/.test(line)).map(line => line.replace(/;.*$/, ''));
  const pack = /pack exceeds maximum allowed size[^\n]*/i.exec(detail)?.[0];
  return files.length ? `GitHub refused it: ${files.slice(0, 5).join('; ')}${files.length > 5 ? `; and ${files.length - 5} more` : ''}, `
    + 'over GitHub\'s 100 MB limit for one file'
    : `GitHub refused it: ${pack ?? 'large files detected'}`;
}

/** What the agent needs to make a branch small enough to publish. */
function describeTooLarge(repo: WorldRepo, why: string, largest: AddedFile[] = []): string {
  return `Branch "${repo.branch}" of "${repo.name}" is too large to publish: ${why}.`
    + `${largest.length ? ` Largest files it adds: ${largest.map(file => `${file.path} (${megabytes(file.bytes)})`).join(', ')}.` : ''}`
    + ' Large data does not belong in Git: remove those files from every commit that adds them (rebase or amend the task branch;'
    + ' deleting them in a new commit is not enough), ignore them in .gitignore, and keep data as project data'
    + ' (propose_project_resource) or regenerate it; then publish again. Reconnecting GitHub or retrying will not fix this.';
}

function remoteLines(detail: string): string[] {
  return detail.split('\n').filter(line => line.startsWith('remote:'))
    .map(line => line.slice('remote:'.length).trim()).filter(Boolean);
}

/** GitHub lists each secret as "—— <type> ——" followed by its commit/path
 * locations and the URL where a person may allow it. */
function describePushProtection(repo: WorldRepo, detail: string): string {
  const secrets: Array<{ type: string; paths: string[]; commits: Set<string>; allow?: string }> = [];
  for (const line of remoteLines(detail)) {
    const heading = /^[—–-]{2,}\s*(.+?)\s*[—–-]{2,}$/.exec(line);
    if (heading) { secrets.push({ type: heading[1]!, paths: [], commits: new Set() }); continue; }
    const current = secrets.at(-1);
    if (!current) continue;
    const at = /^(?:-\s*)?(commit|path|blob_id):\s*(\S+)/.exec(line);
    if (at?.[1] === 'commit') current.commits.add(at[2]!.slice(0, 12));
    else if (at?.[1] === 'path') current.paths.push(at[2]!);
    const allow = /https:\/\/\S+\/unblock-secret\/\S+/.exec(line);
    if (allow) current.allow = allow[0];
  }
  const found = secrets.map(({ type, paths, commits }) => `${type}${paths.length
    ? ` (${paths.join(', ')}${commits.size ? ` in ${[...commits].join(', ')}` : ''})` : ''}`).join('; ');
  const allow = secrets.flatMap(({ allow: url }) => url ? [url] : []);
  return `GitHub push protection refused "${repo.branch}": it contains ${found ? `secrets: ${found}` : 'a secret'}. `
    + 'Remove each from every commit that adds it (amend or rebase the task branch), then publish again; '
    + 'a fake value in a test or example can be assembled at runtime so no literal looks like a real secret. '
    + `${allow.length ? `If it is not a real secret, a person with access can allow it: ${allow.join(' ')}. ` : ''}`
    + 'Reconnect GitHub will not fix this.';
}

const RECORDED_BASE_VIOLATION = /\blocal recorded-base ancestry violation\b/;

/** The branch dropped the commit its task was provisioned from (an agent's
 * reset or rebase). Only its author can restore it, with an ordinary merge
 * that keeps the work and brings back whatever of the base it lost. */
function recordedBaseViolation(repo: WorldRepo, base: string): string {
  return `local recorded-base ancestry violation for branch "${repo.branch}" (base ${base.slice(0, 12)}): `
    + `the branch no longer descends from commit ${base}, which this task was provisioned from. ${BRAND} did not publish it. `
    + `In ${repo.name}, run \`git merge ${base}\` on the task branch (an ordinary merge, never a reset or rebase), `
    + 'resolve any conflicts keeping the task\'s work, verify, then publish again. Reconnecting GitHub will not help.';
}

/**
 * Trusted Git handoff for cloud worlds. The untrusted sandbox never receives a
 * write credential: it emits a git bundle, the broker downloads that bundle,
 * performs the authenticated push/merge in a short-lived host checkout, then
 * removes the checkout. Credentials remain JIT host process environment only.
 *
 * Every repo has exactly ONE authoritative repository. A repo provisioned from
 * a host-local checkout (`WorldRepo.localPath`) normally lands there — the same
 * place worktree worlds land — while an explicit `sourceAuthority: 'origin'`
 * records the PR-policy exception where GitHub owns base and landing history.
 * Without this distinction, cloud and local operations silently diverge.
 */
export async function brokerPublishBranch(
  world: World, auth: GitBrokerAuth, expectedRemoteHeads: Record<string, string> = {},
  onPublished?: OriginPublicationRecorder, options: { omitUnchangedBase?: boolean; integrateRemote?: boolean } = {},
): Promise<GitBrokerPublishResult> {
  const integrated: NonNullable<GitBrokerPublishResult['integrated']> = [];
  const result = await publishRepositories(worldRepos(world.handle), async repo => {
    // Idle capture can restore the provisioned commit from the base without
    // creating a task ref. Explicit publication still transports every branch.
    if (options.omitUnchangedBase && recordedBase(repo) && !expectedRemoteHeads[repo.name]) {
      const tip = await world.exec('git', ['rev-parse', '--verify', `refs/heads/${repo.branch}`], { cwd: repo.root });
      if (tip.code !== 0) throw new Error(`could not resolve task branch ${repo.branch}: ${tip.stderr || tip.stdout}`);
      if (tip.stdout.trim() === recordedBase(repo)) return 'omitted';
    }
    // Worktree-backed worlds already share refs with their source repository.
    // Trying to bundle/fetch the live branch back into that same repository
    // either mistakes its local path for an SSH remote or hits Git's
    // checked-out branch safety interlock. Verify the shared ref instead; no
    // transfer is necessary for another task on this Karmax host to import
    // it. Container worlds qualify too — they bind-mount the very same host
    // worktree — so this must not be a `kind === 'worktree'` test, which used
    // to fall all the way through to "Git broker requires an SSH remote".
    const shared = sharesHostRefDatabase(world.handle.kind);
    const local = await localAuthority(repo, shared);
    if (local && shared) await verifySharedWorktreeBranch(world, repo, local);
    else if (local) await importBranchToLocal(world, repo, local);
    else {
      const merged = await pushBranchToOrigin(world, repo, auth, expectedRemoteHeads[repo.name], onPublished,
        options.integrateRemote ?? false);
      if (merged) integrated.push({ repo: repo.name, branch: repo.branch, commits: merged.commits });
    }
  });
  return integrated.length ? { ...result, integrated } : result;
}

/** The host-local repository this repo is authoritative to, if any. A recorded
 * checkout that has since vanished is a loud error — silently falling back to
 * origin would reintroduce the split-brain this field exists to prevent.
 * `worldRepoIsLocal` means "this world's checkouts live on the host", i.e. the
 * caller has already established `capabilities.remote === false`. */
async function localAuthority(repo: WorldRepo, worldRepoIsLocal = false): Promise<string | undefined> {
  // PR-policy worlds explicitly name GitHub as their authority. `localPath`
  // remains useful for compatibility files and diagnostics, but must not make
  // the broker route branches or target reads back through a stale checkout.
  if (repo.sourceAuthority === 'origin') return undefined;
  if (repo.localPath) {
    if (!(await isGitRepo(repo.localPath)))
      throw new Error(`repo "${repo.name}" was provisioned from local checkout ${repo.localPath}, which is no longer a git repository`);
    return repo.localPath;
  }
  // Host-backed handles store their source checkout in `repo`; unlike an
  // explicit localPath this may also be a network URL in test/provider shapes.
  if (worldRepoIsLocal && await isGitRepo(repo.repo)) return repo.repo;
  return undefined;
}

/** A local worktree and its source checkout share one ref database. Publication
 * is therefore a consistency check, not a push or bundle round-trip. */
async function verifySharedWorktreeBranch(world: World, repo: WorldRepo, localRepo: string): Promise<void> {
  if (!validGitBranch(repo.branch)) throw new Error('Git broker rejected an invalid task branch');
  const ref = `refs/heads/${repo.branch}`;
  const worldTip = await world.exec('git', ['rev-parse', '--verify', ref], { cwd: repo.root });
  if (worldTip.code !== 0) throw new Error(`world task branch "${repo.branch}" is unavailable: ${worldTip.stderr || worldTip.stdout}`);
  const localTip = await git(localRepo, ['rev-parse', '--verify', ref]);
  if (localTip.code !== 0) throw new Error(`local task branch "${repo.branch}" is unavailable: ${localTip.stderr || localTip.stdout}`);
  if (worldTip.stdout.trim() !== localTip.stdout.trim())
    throw new Error(`world and local task branch "${repo.branch}" disagree`);
  const base = recordedBase(repo);
  if (base) {
    const ancestor = await git(localRepo, ['merge-base', '--is-ancestor', base, ref]);
    if (ancestor.code !== 0) throw new Error(recordedBaseViolation(repo, base));
  }
}

async function pushBranchToOrigin(
  world: World,
  repo: WorldRepo,
  auth: GitBrokerAuth,
  expectedRemoteHead?: string,
  onPublished?: OriginPublicationRecorder,
  integrateRemote = false,
): Promise<{ commits: number } | undefined> {
  // Repeated waiting-world checkpoints usually have no new commits. Only use
  // this shortcut for a tip already transported and recorded by this broker,
  // and verify the authoritative remote on every call (never trust cached refs).
  if (expectedRemoteHead && await timed('git-broker.verify-published', () =>
    verifyPublishedBranch(world, repo, auth, expectedRemoteHead))) {
    await onPublished?.(repo, expectedRemoteHead);
    return undefined;
  }
  let merged: { commits: number } | undefined;
  await withTransferredRepo(world, repo, auth, async (clone, env) => {
    const ref = `refs/heads/${repo.branch}`;
    const tip = await git(clone, ['rev-parse', '--verify', ref]);
    if (tip.code !== 0) throw new Error(tip.stderr || tip.stdout);
    let result = await git(clone, ['push', 'origin', `${ref}:${ref}`], { env });
    // Integration repair commonly rebases the task-owned proposal branch. That
    // deliberately makes its new tip a non-descendant of the prior PR head, so
    // an ordinary push cannot publish it. Replace only the exact head Karmax
    // recorded at publication: a concurrent writer makes the lease fail instead
    // of being overwritten. With no recorded head we never force an existing
    // branch—the collision needs investigation rather than an ownership guess.
    if (result.code !== 0 && expectedRemoteHead && NON_FAST_FORWARD.test(result.stderr || result.stdout)) {
      result = await git(clone, [
        'push', `--force-with-lease=${ref}:${expectedRemoteHead}`, 'origin', `${ref}:${ref}`,
      ], { env });
    }
    // A child PR merges into its parent's task branch on GitHub. The parent's
    // parked world can race that merge: its checkpoint push starts first, the
    // child advances origin a moment later, and the otherwise-clean checkpoint
    // is rejected as non-fast-forward. If origin contains the complete local
    // task branch, no judgment-bearing merge is needed and no history can be
    // lost: mirror that strict fast-forward back into the world. Genuine
    // divergence still falls through to the diagnostic below.
    if (result.code !== 0 && NON_FAST_FORWARD.test(result.stderr || result.stdout)) {
      const reconciled = await fastForwardWorldFromOrigin(world, repo, clone, env, integrateRemote);
      if (reconciled === 'fast-forward') {
        // This path adopted another writer's advance; it is not authority to
        // overwrite that writer's commit with a later amended proposal.
        return;
      }
      if (reconciled && typeof reconciled === 'object') {
        // The world now holds both: publish that merge, an ordinary fast-forward of origin.
        merged = reconciled;
        return;
      }
    }
    if (result.code !== 0) throw new Error(describeGitPushError(repo, result.stderr || result.stdout || 'push failed'));
    await onPublished?.(repo, tip.stdout.trim());
  });
  if (!merged) return undefined;
  await pushBranchToOrigin(world, repo, auth, undefined, onPublished, false);
  return merged;
}

async function verifyPublishedBranch(world: World, repo: WorldRepo, auth: GitBrokerAuth,
  expected: string): Promise<boolean> {
  if (!/^[a-f0-9]{40}$|^[a-f0-9]{64}$/.test(expected) || !validGitBranch(repo.branch)) return false;
  const source = worldRepoSource(repo);
  if (!brokerRemote(source)) return false;
  const ref = `refs/heads/${repo.branch}`;
  const tip = await world.exec('git', ['rev-parse', '--verify', ref], { cwd: repo.root });
  if (tip.code !== 0 || tip.stdout.trim() !== expected) return false;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-git-verify-'));
  try {
    const { env } = materializeGitCredential(temp, await resolveCredential(auth, repo));
    const remote = await git(temp, ['ls-remote', '--refs', source, ref], { env, timeoutMs: 30_000 });
    // A deleted or advanced branch must take the normal transport/reconciliation
    // path. Authentication failures are errors, not proof of publication.
    if (remote.code !== 0) throw new Error('Could not verify published task branch');
    return remote.stdout.trim() === `${expected}\t${ref}`;
  } finally { removeTemporaryDirectory(temp); }
}

/** Mirror a remote-ahead task branch into its sandbox without exposing the
 * broker credential there. The remote must contain the exact world tip; an
 * unrelated or rewritten remote branch is never integrated automatically.
 * With `merge`, a remote that has moved on while the world committed too (a
 * sub-task's pull request merged into this branch on GitHub, then the parent
 * worked on) is merged into the world's branch, in the world, with its own Git
 * identity — only when Git merges it cleanly and the merge touches no file the
 * world has uncommitted changes in; otherwise nothing changes and the
 * rejection stands, naming the conflicting files. */
async function fastForwardWorldFromOrigin(
  world: World,
  repo: WorldRepo,
  clone: string,
  env: Record<string, string>,
  merge = false,
): Promise<false | 'fast-forward' | { commits: number }> {
  const branchRef = `refs/heads/${repo.branch}`;
  const trackingRef = `refs/remotes/origin/${repo.branch}`;
  const fetched = await git(clone, [
    'fetch', '--no-tags', 'origin', `+${branchRef}:${trackingRef}`,
  ], { env, timeoutMs: 10 * 60_000 });
  if (fetched.code !== 0)
    throw new Error(`could not inspect the advanced remote task branch: ${fetched.stderr || fetched.stdout}`);

  const contained = await git(clone, ['merge-base', '--is-ancestor', branchRef, trackingRef]);
  if (contained.code !== 0 && !merge) return false;
  // A remote rewritten without the world's base would be no task's work to merge.
  const base = recordedBase(repo);
  if (contained.code !== 0 && base
    && (await git(clone, ['merge-base', '--is-ancestor', base, trackingRef])).code !== 0) return false;

  const transferRef = `refs/karmax/remote-ahead/${cryptoSafeName(repo.branch)}`;
  const incomingRef = 'refs/karmax/remote-ahead';
  const bundleName = `.karmax-remote-ahead-${repo.name.replace(/[^A-Za-z0-9_.-]/g, '-')}.bundle`;
  const bundleRelative = inCheckout(world, repo, bundleName);
  const bundlePath = path.join(clone, bundleName);
  try {
    const staged = await git(clone, ['update-ref', transferRef, trackingRef]);
    if (staged.code !== 0) throw new Error(staged.stderr || staged.stdout);
    const known = await knownGitCommits(args => world.exec('git', args, { cwd: repo.root }));
    const bundle = await createGitBundle(args => git(clone, args), transferRef, bundlePath, known);
    if (bundle.path) await uploadGitBundle(world, bundle.path, bundleRelative);

    const imported = await world.exec('git', [
      'fetch', bundle.path ? bundleName : '.', `${bundle.ref}:${incomingRef}`,
    ], { cwd: repo.root, timeoutMs: 10 * 60_000 });
    if (imported.code !== 0)
      throw new Error(`cloud world could not import the advanced task branch: ${imported.stderr || imported.stdout}`);
    const localTip = await world.exec('git', ['rev-parse', '--verify', branchRef], { cwd: repo.root });
    if (localTip.code !== 0)
      throw new Error(`cloud world task branch "${repo.branch}" is unavailable`);
    const stillContained = await world.exec('git', [
      'merge-base', '--is-ancestor', branchRef, incomingRef,
    ], { cwd: repo.root });
    if (stillContained.code !== 0) return merge ? await mergeIncoming(world, repo, incomingRef) : false;

    const current = await world.exec('git', ['symbolic-ref', '--quiet', 'HEAD'], { cwd: repo.root });
    const advanced = current.code === 0 && current.stdout.trim() === branchRef
      ? await world.exec('git', ['merge', '--ff-only', incomingRef], { cwd: repo.root })
      : await world.exec('git', [
          'update-ref', branchRef, incomingRef, localTip.stdout.trim(),
        ], { cwd: repo.root });
    if (advanced.code !== 0)
      throw new Error(`could not fast-forward cloud task branch "${repo.branch}": ${advanced.stderr || advanced.stdout}`);
    return 'fast-forward';
  } finally {
    await git(clone, ['update-ref', '-d', transferRef]).catch(() => undefined);
    await world.exec('git', ['update-ref', '-d', incomingRef], { cwd: repo.root }).catch(() => undefined);
    await world.exec('rm', ['-f', bundleName], { cwd: repo.root }).catch(() => undefined);
    fs.rmSync(bundlePath, { force: true });
  }
}

/** Merge the remote's advance into the world's checked-out task branch (see
 * fastForwardWorldFromOrigin). A merge Git cannot finish by itself is undone. */
async function mergeIncoming(world: World, repo: WorldRepo, incomingRef: string): Promise<false | { commits: number }> {
  const branchRef = `refs/heads/${repo.branch}`;
  const current = await world.exec('git', ['symbolic-ref', '--quiet', 'HEAD'], { cwd: repo.root });
  // Only the branch the world works on is merged into; anything else is the agent's.
  if (current.code !== 0 || current.stdout.trim() !== branchRef) return false;
  const busy = await world.exec('git', ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], { cwd: repo.root });
  if (busy.code === 0) return false;
  const counted = await world.exec('git', ['rev-list', '--count', `${branchRef}..${incomingRef}`], { cwd: repo.root });
  const commits = Number(counted.stdout.trim()) || 0;
  const merged = await world.exec('git', ['merge', '--no-edit', '--no-verify', '-m',
    `Merge origin/${repo.branch} (work merged into this branch on GitHub)`, incomingRef], { cwd: repo.root, timeoutMs: 10 * 60_000 });
  if (merged.code === 0) return { commits };
  const conflicts = await world.exec('git', ['diff', '--name-only', '--diff-filter=U'], { cwd: repo.root });
  const inMerge = await world.exec('git', ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], { cwd: repo.root });
  if (inMerge.code === 0) await world.exec('git', ['merge', '--abort'], { cwd: repo.root });
  const files = conflicts.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  const detail = files.length ? `they conflict in ${files.slice(0, 10).join(', ')}${files.length > 10 ? ', …' : ''}`
    : (merged.stderr || merged.stdout).trim().replace(/\s+/g, ' ').slice(0, 300);
  throw new Error(`remote task branch non-fast-forward for "${repo.branch}": origin has ${commits} commit${commits === 1 ? '' : 's'} `
    + `this world lacks (usually a sub-task's pull request merged into it on GitHub), and ${BRAND} could not merge them by itself: ${detail}. `
    + `Run \`git fetch origin ${repo.branch} && git merge origin/${repo.branch}\` in ${repo.name}, resolve, commit, and try again.`);
}

/** Import the world's task branch into its authoritative local checkout. The
 * bundle is fetched to a staging ref first so the base-ancestry guard runs
 * before any branch ref moves; the final self-fetch keeps git's refusal to
 * update a checked-out branch as the safety interlock. The world's copy of its
 * own task branch always wins over the local mirror — the only local-side
 * commits it can overwrite are this machinery's own earlier merge commits,
 * which a retry recreates. Returns the imported tip sha. */
async function importBranchToLocal(world: World, repo: WorldRepo, localRepo: string): Promise<string> {
  const staging = `refs/karmax/incoming/${cryptoSafeName(repo.branch)}`;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-git-land-'));
  try {
    await importWorldBranch(world, repo, localRepo, staging, temp);
    const base = recordedBase(repo);
    if (base) {
      const ancestor = await git(localRepo, ['merge-base', '--is-ancestor', base, staging]);
      if (ancestor.code !== 0) throw new Error(recordedBaseViolation(repo, base));
    }
    const updated = await git(localRepo, ['fetch', '.', `+${staging}:refs/heads/${repo.branch}`]);
    if (updated.code !== 0) throw new Error(`could not update local task branch "${repo.branch}": ${updated.stderr || updated.stdout}`);
    return (await git(localRepo, ['rev-parse', staging])).stdout.trim();
  } finally {
    await git(localRepo, ['update-ref', '-d', staging]);
    removeTemporaryDirectory(temp);
  }
}

/** Pull a human's pushed task-branch commits into a cloud world without ever
 * putting GitHub credentials in that world. The control plane clones through
 * the broker, uploads a credential-free bundle, and accepts only a clean
 * fast-forward. This is the reverse half of brokerPublishBranch. */
export async function brokerRefreshBranch(world: World, auth: GitBrokerAuth): Promise<{
  updated: Array<{ repo: string; branch: string; sha: string }>;
}> {
  const repos = worldRepos(world.handle);
  const updated: Array<{ repo: string; branch: string; sha: string }> = [];
  for (const repo of repos) {
    if (!validGitBranch(repo.branch)) throw new Error(`repo "${repo.name}" has an invalid task branch`);
    const dirty = await world.exec('git', ['status', '--porcelain'], { cwd: repo.root });
    if (dirty.code !== 0) throw new Error(`could not inspect repo "${repo.name}": ${dirty.stderr || dirty.stdout}`);
    if (dirty.stdout.trim()) throw new Error(`repo "${repo.name}" has uncommitted cloud changes; commit or discard them before refreshing`);

    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-git-refresh-'));
    const bundleName = `.karmax-incoming-${crypto.randomUUID()}.bundle`;
    const bundleRelative = inCheckout(world, repo, bundleName);
    try {
      const known = await knownGitCommits(args => world.exec('git', args, { cwd: repo.root }));
      const bundle = await authorityBundle(temp, repo, repo.branch, auth, known, sharesHostRefDatabase(world.handle.kind));
      if (bundle.path) await uploadGitBundle(world, bundle.path, bundleRelative);
      const fetched = await world.exec('git', ['fetch', bundle.path ? bundleName : '.',
        `${bundle.ref}:refs/karmax/handoff`], { cwd: repo.root, timeoutMs: 10 * 60_000 });
      if (fetched.code !== 0) throw new Error(`cloud world could not import the branch: ${fetched.stderr || fetched.stdout}`);
      const ancestor = await world.exec('git', ['merge-base', '--is-ancestor', 'HEAD', 'refs/karmax/handoff'], { cwd: repo.root });
      if (ancestor.code !== 0)
        throw new Error(`pushed branch for "${repo.name}" diverged from the cloud world; pull the task branch locally and push a non-destructive fast-forward`);
      const merged = await world.exec('git', ['merge', '--ff-only', 'refs/karmax/handoff'], { cwd: repo.root });
      if (merged.code !== 0) throw new Error(`could not fast-forward repo "${repo.name}": ${merged.stderr || merged.stdout}`);
      const head = await world.exec('git', ['rev-parse', 'HEAD'], { cwd: repo.root });
      if (head.code !== 0) throw new Error(`could not read refreshed commit for "${repo.name}"`);
      updated.push({ repo: repo.name, branch: repo.branch, sha: head.stdout.trim() });
    } finally {
      await world.exec('git', ['update-ref', '-d', 'refs/karmax/handoff'], { cwd: repo.root }).catch(() => undefined);
      await world.exec('rm', ['-f', bundleName], { cwd: repo.root }).catch(() => undefined);
      removeTemporaryDirectory(temp);
    }
  }
  return { updated };
}

export interface ImportedGitRef {
  repo: string; branch: string; ref: string; sha: string;
  /** World-relative path of the copy it went into, when the world has no checkout of its repository. */
  path?: string;
  /** A copy's file contents: fetched when read, through tavya's Git gateway, or all there. */
  contents?: 'on-demand' | 'full';
}
export interface GitBrokerRefreshResult {
  refs: ImportedGitRef[];
  skipped: string[];
  /** Per-repository diagnostics when other repositories refreshed successfully. */
  errors?: Record<string, string>;
}

/**
 * Where import_task_branch keeps a copy of a repository the world has no
 * checkout of (a task of another project): `<root>/.karmax-injection/imports/<repo>`.
 * The platform directory is out of Git, checkpoints, changed files and task
 * files, so a copy is never saved, proposed or landed.
 */
export const IMPORTS_DIR = `${PLATFORM_DIR}/imports`;

export interface ImportOptions {
  /** Give the world a copy of each of the source's repositories it has no
   * checkout of, its base history fetched with this access (the source
   * project's). Without it such repositories are skipped. */
  copyMissing?: GitBrokerAuth;
}

/** A world checkout (or a copy) to receive a source checkout's branch. */
interface ImportTarget { repo: WorldRepo; source: WorldRepo; copy?: { path: string; contents: 'on-demand' | 'full' } }

async function importTargets(destination: World, sources: WorldRepo[], options: ImportOptions): Promise<ImportTarget[]> {
  const own = new Map(worldRepos(destination.handle).map((repo) => [canonicalRepositoryIdentity(worldRepoSource(repo)), repo]));
  const targets: ImportTarget[] = [];
  for (const source of sources) {
    const repo = own.get(canonicalRepositoryIdentity(worldRepoSource(source)));
    if (repo) targets.push({ repo, source });
    else if (options.copyMissing && source.role !== 'project-wiki') targets.push(await referenceCopy(destination, source, options.copyMissing));
  }
  if (!targets.length) throw new Error('source and destination tasks do not share an enrolled repository');
  return targets;
}

const importRef = (sourceTaskId: string, repo: WorldRepo) =>
  `refs/tavya/tasks/${sourceTaskId.replace(/[^A-Za-z0-9._-]/g, '-')}/${repo.name.replace(/[^A-Za-z0-9._-]/g, '-')}`;
const imported = (target: ImportTarget, ref: string, sha: string): ImportedGitRef => ({ repo: target.repo.name, branch: target.source.branch, ref, sha,
  ...(target.copy ? { path: target.copy.path, contents: target.copy.contents } : {}) });

/**
 * The world's copy of `source`'s repository, made or reused. Blobless
 * (`--filter=blob:none`, file contents fetched when read) when `git ls-remote`
 * reaches the repository through tavya's Git gateway, which then checks the
 * importing task's access at every read; otherwise, or once the gateway no
 * longer serves it, a full copy built from a bundle the broker makes with
 * `auth`. Its config holds the repository's plain URL and nothing else that
 * opens it: never a credential.
 */
async function referenceCopy(world: World, source: WorldRepo, auth: GitBrokerAuth): Promise<ImportTarget> {
  const url = worldRepoSource(source);
  const identity = canonicalRepositoryIdentity(url);
  const name = (source.name || 'repository').replace(/[^A-Za-z0-9._-]/g, '-').replace(/^\.+/, '') || 'repository';
  const root = world.handle.root;
  const at = (dir: string) => world.exec('git', ['-C', dir, 'config', '--get', 'tavya.importSource'], { cwd: root });
  // Out of the checkout at the world's root, if there is one.
  await ensureWorldExcluded(world, PLATFORM_DIR).catch(() => undefined);
  let relative = '';
  for (const candidate of [name, `${name}-${crypto.createHash('sha256').update(identity).digest('hex').slice(0, 8)}`]) {
    const dir = `${IMPORTS_DIR}/${candidate}`;
    const marker = await at(path.posix.join(root, dir));
    const exists = (await world.exec('test', ['-e', dir], { cwd: root })).code === 0;
    if (!exists || (marker.code === 0 && marker.stdout.trim() === identity)) { relative = dir; break; }
  }
  if (!relative) relative = `${IMPORTS_DIR}/${name}-${crypto.randomUUID().slice(0, 8)}`;
  const absolute = path.posix.join(root, relative);
  const repo: WorldRepo = { ...source, name: path.posix.basename(relative), root: absolute };
  const target = (contents: 'on-demand' | 'full'): ImportTarget => ({ repo, source, copy: { path: relative, contents } });

  const made = (await at(absolute)).code === 0;
  const blobless = made && (await world.exec('git', ['-C', absolute, 'config', '--get', 'remote.origin.promisor'], { cwd: root })).stdout.trim() === 'true';
  if (made && !blobless) return target('full');
  const gateway = await reachableThroughGateway(world, url);
  if (made && gateway) return target('on-demand');
  // A blobless copy the gateway no longer serves would fail every read: rebuilt in full.
  if (made) await world.exec('rm', ['-rf', '--', relative], { cwd: root });
  await world.exec('mkdir', ['-p', IMPORTS_DIR], { cwd: root });
  const settings = ['--config', `tavya.importSource=${identity}`, '--config', `http.extraHeader=${IMPORT_HEADER}: ${identity}`];
  const base = source.target ?? source.base;
  if (gateway) {
    for (const branch of validGitBranch(base) ? [['--branch', base], []] : [[]]) {
      const cloned = await world.exec('git', ['clone', '-q', '--filter=blob:none', '--no-checkout', '--single-branch', ...branch, ...settings,
        url, relative], { cwd: root, timeoutMs: 30 * 60_000, env: { GIT_TERMINAL_PROMPT: '0' } });
      if (cloned.code === 0) return target('on-demand');
      await world.exec('rm', ['-rf', '--', relative], { cwd: root });
    }
  }
  const init = await world.exec('git', ['init', '-q', relative], { cwd: root });
  if (init.code !== 0) throw new Error(`could not make a copy of "${source.name}" in the world: ${init.stderr || init.stdout}`);
  for (const [key, value] of [['tavya.importSource', identity], ['remote.origin.url', url], ['remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*']] as const)
    await gitTransferCheck(world.exec('git', ['config', key, value], { cwd: absolute }));
  // Its base history, through the broker: the task's branch then comes as a thin
  // bundle. A base the broker cannot read (a parent task's unpublished branch)
  // leaves the copy empty, and the branch's bundle then carries all its history.
  if (validGitBranch(base)) await brokerFetchRef(world, repo, base, `refs/remotes/origin/${base}`, auth, false, { readOnly: true }).catch(() => undefined);
  return target('full');
}

/** Whether the world's Git reaches `url` through tavya's gateway, and the gateway serves it now. */
async function reachableThroughGateway(world: World, url: string): Promise<boolean> {
  const cwd = world.handle.root;
  const routed = await world.exec('git', ['ls-remote', '--get-url', url], { cwd });
  if (routed.code !== 0 || !throughGateway(routed.stdout)) return false;
  const probe = await world.exec('git', ['-c', `http.extraHeader=${IMPORT_HEADER}: ${canonicalRepositoryIdentity(url)}`, 'ls-remote', url, 'HEAD'],
    { cwd, timeoutMs: 60_000, env: { GIT_TERMINAL_PROMPT: '0' } });
  return probe.code === 0;
}

/** Fetch another task branch through the trusted broker and expose it as a
 * namespaced local ref. Nothing is merged automatically: the receiving agent
 * can inspect, test, cherry-pick, or merge it using ordinary local Git. */
export async function brokerImportTaskBranch(destination: World, source: import('./types.js').WorldHandle,
  sourceTaskId: string, auth: GitBrokerAuth, options: ImportOptions = {}): Promise<ImportedGitRef[]> {
  const result: ImportedGitRef[] = [];
  for (const target of await importTargets(destination, worldRepos(source), options)) {
    const ref = importRef(sourceTaskId, target.repo);
    const sha = await brokerFetchRef(destination, target.repo, target.source.branch, ref, auth);
    result.push(imported(target, ref, sha));
  }
  return result;
}

/** Import another task's branch straight from its running world, through the
 * host: no push, no remote, and nothing asked of its agent (wiki
 * features/task-files). Each checkout the two worlds share (or a copy, with
 * `copyMissing`): a bundle of what the destination lacks, made in the source
 * world, carried over in bounded pieces, fetched into
 * `refs/tavya/tasks/<source>/<repo>` (where brokerImportTaskBranch puts a
 * published branch). */
export async function brokerImportLiveTaskBranch(destination: World, source: World, sourceTaskId: string,
  options: ImportOptions = {}): Promise<ImportedGitRef[]> {
  const result: ImportedGitRef[] = [];
  for (const target of await importTargets(destination, worldRepos(source.handle), options)) {
    const { repo, source: sourceRepo } = target;
    if (!validGitBranch(sourceRepo.branch)) throw new Error('Git broker rejected an invalid task branch');
    const ref = importRef(sourceTaskId, repo);
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-git-live-import-'));
    const outgoing = `.karmax-transfer-${crypto.randomUUID()}.bundle`;
    const incoming = `.karmax-import-${crypto.randomUUID()}.bundle`;
    try {
      const known = await knownGitCommits(args => destination.exec('git', args, { cwd: repo.root }),
        [recordedBase(repo)].filter((sha): sha is string => !!sha), [ref]);
      const bundle = await createGitBundle(args => source.exec('git', args, { cwd: sourceRepo.root, timeoutMs: 10 * 60_000 }),
        `refs/heads/${sourceRepo.branch}`, outgoing, known);
      if (bundle.path) {
        const local = path.join(temp, 'live.bundle');
        await downloadGitBundle(source, inCheckout(source, sourceRepo, outgoing), local);
        await uploadGitBundle(destination, local, inCheckout(destination, repo, incoming));
      }
      const fetched = await destination.exec('git', ['fetch', bundle.path ? incoming : '.', `+${bundle.ref}:${ref}`],
        { cwd: repo.root, timeoutMs: 10 * 60_000 });
      if (fetched.code !== 0) throw new Error(`world could not import branch "${sourceRepo.branch}": ${fetched.stderr || fetched.stdout}`);
      result.push(imported(target, ref, bundle.sha));
    } finally {
      await source.exec('rm', ['-f', outgoing], { cwd: sourceRepo.root }).catch(() => undefined);
      await destination.exec('rm', ['-f', incoming], { cwd: repo.root }).catch(() => undefined);
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }
  return result;
}

/** Refresh an upstream branch without putting a clone key in the sandbox. The
 * resulting origin/* ref behaves exactly like a normal git fetch to the agent. */
export async function brokerRefreshUpstream(world: World, auth: GitBrokerAuth,
  requestedBranch?: string, targetAuthority: 'project' | 'origin' = 'project'): Promise<GitBrokerRefreshResult> {
  const refreshed: ImportedGitRef[] = [];
  const skipped: string[] = [];
  const errors: Record<string, string> = {};
  for (const repo of worldRepos(world.handle)) {
    try {
      const branch = requestedBranch ?? repo.target ?? repo.base;
      if (!validGitBranch(branch)) throw new Error(`invalid upstream branch "${branch}"`);
      const ref = `refs/remotes/origin/${branch}`;
      const sha = await brokerFetchRef(world, repo, branch, ref, auth, targetAuthority === 'origin');
      refreshed.push({ repo: repo.name, branch, ref, sha });
    } catch (error) {
      skipped.push(repo.name);
      errors[repo.name] = error instanceof Error ? error.message : String(error);
    }
  }
  if (!refreshed.length && !skipped.length) throw new Error('task world has no remote repository');
  return { refs: refreshed, skipped, ...(skipped.length ? { errors } : {}) };
}

async function brokerFetchRef(world: World, destinationRepo: WorldRepo, branch: string, destinationRef: string,
  auth: GitBrokerAuth, preferOrigin = false, options: { readOnly?: boolean } = {}): Promise<string> {
  if (!validGitBranch(branch)) throw new Error(`Git broker rejected invalid branch "${branch}"`);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-git-import-'));
  const bundleName = `.karmax-import-${crypto.randomUUID()}.bundle`;
  const bundleRelative = inCheckout(world, destinationRepo, bundleName);
  try {
    const known = await knownGitCommits(args => world.exec('git', args, { cwd: destinationRepo.root }),
      [recordedBase(destinationRepo)].filter((sha): sha is string => !!sha), [destinationRef]);
    const bundle = await authorityBundle(temp, destinationRepo, branch, auth,
      known, sharesHostRefDatabase(world.handle.kind), preferOrigin, options);
    if (bundle.path) await uploadGitBundle(world, bundle.path, bundleRelative);
    // Tracking/staging refs may legitimately move backwards or diverge.
    const fetched = await world.exec('git', ['fetch', bundle.path ? bundleName : '.', `+${bundle.ref}:${destinationRef}`],
      { cwd: destinationRepo.root, timeoutMs: 10 * 60_000 });
    if (fetched.code !== 0) throw new Error(`world could not import branch "${branch}": ${fetched.stderr || fetched.stdout}`);
    const head = await world.exec('git', ['rev-parse', destinationRef], { cwd: destinationRepo.root });
    if (head.code !== 0) throw new Error(`could not resolve imported ref ${destinationRef}`);
    return head.stdout.trim();
  } finally {
    await world.exec('rm', ['-f', bundleName], { cwd: destinationRepo.root }).catch(() => undefined);
    removeTemporaryDirectory(temp);
  }
}

function cryptoSafeName(value: string): string { return value.replace(/[^A-Za-z0-9._-]/g, '-'); }

/** Bundle `branch` from the repo's authoritative source: the host-local
 * checkout when the world was provisioned from one and it holds the ref
 * (branches of tasks that predate local landing still live only on origin),
 * otherwise an authenticated clone of the SSH remote. Destination-owned commit
 * IDs thin the bundle to missing history. */
async function authorityBundle(temp: string, repo: WorldRepo, branch: string, auth: GitBrokerAuth,
  known: string[], worldRepoIsLocal = false, preferOrigin = false, options: { readOnly?: boolean } = {}): Promise<GitBundle> {
  const bundlePath = path.join(temp, 'incoming.bundle');
  const local = preferOrigin ? undefined : await localAuthority(repo, worldRepoIsLocal);
  if (local && (await git(local, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).code === 0)
    return createGitBundle(args => git(local, args, { timeoutMs: 10 * 60_000 }), `refs/heads/${branch}`, bundlePath, known);
  const source = worldRepoSource(repo);
  if (!brokerRemote(source)) throw new Error('Git broker requires an SSH remote');
  const credential = await resolveCredential(auth, repo);
  const { env } = materializeGitCredential(temp, credential);
  if (branch === repo.base && !options.readOnly) await publishInitialBase(repo, source, env, temp);
  let scratch;
  try { scratch = await mirroredClone(source, path.join(temp, 'repo'), env, { branch, scratch: temp, scope: mirrorScope(credential) }); }
  catch (error) { throw new Error(`could not fetch branch "${branch}": ${error instanceof Error ? error.message : String(error)}`); }
  try {
    return await createGitBundle(args => git(scratch.clone, args, { timeoutMs: 10 * 60_000 }), `refs/heads/${branch}`, bundlePath, known);
  } finally {
    try { removeTemporaryDirectory(scratch.clone); } finally { await scratch.release(); }
  }
}

export async function brokerFinalizeMerge(
  world: World,
  target: string,
  identity: WorldGitIdentity | undefined,
  auth: GitBrokerAuth,
): Promise<MergeResult> {
  const repos = worldRepos(world.handle);
  if (!repos.length) return { merged: false, landedFiles: [], note: 'cloud scratch world has no remote repository' };
  if (!validGitBranch(target)) throw new Error(`invalid target branch "${target}"`);
  const landedFiles: string[] = [];
  let sha: string | undefined;
  for (const repo of repos) {
    const repoTarget = worldRepoTarget(repo, target);
    if (!validGitBranch(repoTarget)) throw new Error(`invalid target branch "${repoTarget}" for ${repo.root}`);
    const dirty = await world.exec('git', ['status', '--porcelain'], { cwd: repo.root });
    if (dirty.code !== 0) return { merged: false, landedFiles, note: `repo "${repo.name}": could not inspect worktree: ${dirty.stderr || dirty.stdout}` };
    if (dirty.stdout.trim()) {
      return {
        merged: false,
        landedFiles,
        dirty: dirty.stdout.split('\n').map((line) => line.slice(3).trim()).filter(Boolean).map((file) => repos.length > 1 ? `${repo.name}/${file}` : file).join('\n'),
        note: `repo "${repo.name}": uncommitted changes — commit what belongs in the change; gitignore or delete what does not`,
      };
    }
    try {
      const local = await localAuthority(repo);
      if (local) {
        // Land in the authoritative local checkout through the exact machinery
        // worktree worlds use — same conflict guards, same target worktree.
        // Nothing is pushed here: origin only moves under the project's remote
        // policy (the pushTarget activity), like every local merge.
        await importBranchToLocal(world, repo, local);
        const one = await landLocalBranch(local, repo, repoTarget, world.handle.id, identity);
        landedFiles.push(...one.landedFiles.map((file) => repos.length > 1 ? `${repo.name}/${file}` : file));
        if (!one.merged) return { ...one, landedFiles };
        sha = one.sha;
        continue;
      }
      const one = await withTransferredRepo(world, repo, auth, async (clone, env) => {
        const fetched = await git(clone, ['fetch', 'origin', repoTarget], { env });
        if (fetched.code !== 0) throw new Error(`target "${repoTarget}" is unavailable: ${fetched.stderr || fetched.stdout}`);
        const changed = await git(clone, ['diff', '-z', '--name-only', `origin/${repoTarget}...${repo.branch}`]);
        if (changed.code !== 0) throw new Error(`could not list changed files: ${changed.stderr}`);
        const files = changed.stdout.split('\0').filter(Boolean);
        const marked = await conflictMarkerFiles(clone, repo.branch, files);
        if (marked.length) return { merged: false, landedFiles: files, conflict: marked.join('\n'), note: 'conflict markers are committed in the branch' } satisfies MergeResult;
        const checkout = await git(clone, ['checkout', '-q', '-B', repoTarget, `origin/${repoTarget}`]);
        if (checkout.code !== 0) throw new Error(checkout.stderr || checkout.stdout);
        if (!identity) await ensureIdentity(clone);
        const merge = await git(clone, [
          ...identityArgs(identity),
          'merge', '--no-ff', '--no-edit', '-m', `${BRAND}: merge ${repo.branch} into ${repoTarget}`, repo.branch,
        ]);
        if (merge.code !== 0) {
          const conflicts = await git(clone, ['diff', '--name-only', '--diff-filter=U']);
          await git(clone, ['merge', '--abort']);
          return { merged: false, landedFiles: files, conflict: conflicts.stdout.trim() || merge.stderr || merge.stdout } satisfies MergeResult;
        }
        const pushBranch = await git(clone, ['push', 'origin', `refs/heads/${repo.branch}:refs/heads/${repo.branch}`], { env });
        if (pushBranch.code !== 0) throw new Error(`branch push failed: ${pushBranch.stderr || pushBranch.stdout}`);
        // A concurrent target update becomes a safe non-fast-forward failure; no
        // remote history is overwritten and Temporal can retry through Resolve.
        const pushTarget = await git(clone, ['push', 'origin', `refs/heads/${repoTarget}:refs/heads/${repoTarget}`], { env });
        if (pushTarget.code !== 0) throw new Error(`target push failed (protected or advanced concurrently): ${pushTarget.stderr || pushTarget.stdout}`);
        const head = await git(clone, ['rev-parse', 'HEAD']);
        return { merged: true, sha: head.stdout.trim(), landedFiles: files } satisfies MergeResult;
      }, repoTarget);
      landedFiles.push(...one.landedFiles.map((file) => repos.length > 1 ? `${repo.name}/${file}` : file));
      if (!one.merged) return { ...one, landedFiles };
      sha = one.sha;
    } catch (error) {
      return { merged: false, landedFiles, note: `repo "${repo.name}": ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  return { merged: true, sha, landedFiles, note: `landed by the trusted Git broker${repos.length > 1 ? ` across ${repos.length} repos` : ''}` };
}

/**
 * Push every repo's task branch to its origin. Unlike `brokerPublishBranch`
 * (which routes a repo to its authoritative destination), remote policy 'pr'
 * explicitly sanctions the remote op — so the branch goes to origin even for
 * repos whose merges land in a host-local checkout, because that is where the
 * pull request has to read it from.
 */
export async function brokerPushBranches(
  world: World,
  auth: GitBrokerAuth,
  repos: WorldRepo[] = worldRepos(world.handle),
  expectedRemoteHeads: Record<string, string> = {},
  onPublished?: OriginPublicationRecorder,
): Promise<GitBrokerPublishResult> {
  return publishRepositories(repos, async repo => { await pushBranchToOrigin(world, repo, auth, expectedRemoteHeads[repo.name], onPublished); });
}

/** Publish each repository, at most three repositories at once; checkouts of
 * one repository run in order. `run` returns 'omitted' for a checkout that had
 * nothing to publish, which is reported as neither pushed nor skipped. */
async function publishRepositories(repos: WorldRepo[], run: (repo: WorldRepo) => Promise<void | 'omitted'>): Promise<GitBrokerPublishResult> {
  const groups = new Map<string, Array<{ repo: WorldRepo; index: number }>>();
  repos.forEach((repo, index) => {
    const key = canonicalRepositoryIdentity(worldRepoSource(repo));
    const group = groups.get(key) ?? [];
    group.push({ repo, index }); groups.set(key, group);
  });
  const failures: Array<string | undefined> = new Array(repos.length);
  const causes: unknown[] = [];
  const omitted = new Set<number>();
  await concurrentMap([...groups.values()], 3, async group => {
    for (const { repo, index } of group) {
      try { if ((await run(repo)) === 'omitted') omitted.add(index); }
      catch (error) { failures[index] = error instanceof Error ? error.message : String(error); causes.push(error); }
    }
  });
  const pushed: string[] = [], skipped: string[] = [];
  const errors: Record<string, string> = {};
  repos.forEach((repo, index) => {
    if (omitted.has(index)) return;
    if (failures[index] === undefined) pushed.push(repo.name);
    else { skipped.push(repo.name); errors[repo.name] = failures[index]!; }
  });
  return { pushed, skipped, ...(skipped.length ? { errors } : {}),
    ...(causes.length && causes.every(isTransportError) ? { unreachable: true as const } : {}) };
}

/** Negotiate against the actual receiving repository, never stale sandbox
 * origin refs. Pin and import only the named task branch, independently of HEAD. */
/** A file in a checkout's directory, as a world-relative path for the file
 * API: `<name>/<file>` for a nested checkout, `<file>` for one at the world
 * root, and wherever else a checkout lives (a pull request's worktree,
 * SPEC §11.1). */
function inCheckout(world: World, repo: WorldRepo, file: string): string {
  const relative = path.posix.relative(world.handle.root, repo.root);
  if (relative.startsWith('..') || path.posix.isAbsolute(relative))
    return worldRepos(world.handle).length > 1 ? `${repo.name}/${file}` : file;
  return relative ? path.posix.join(relative, file) : file;
}

async function importWorldBranch(world: World, repo: WorldRepo, receiver: string, destinationRef: string, temp: string): Promise<void> {
  if (!validGitBranch(repo.branch)) throw new Error('Git broker rejected an invalid task branch');
  const transferName = `.karmax-transfer-${crypto.randomUUID()}.bundle`;
  const transferRel = inCheckout(world, repo, transferName);
  const known = await knownGitCommits(args => git(receiver, args), [recordedBase(repo)].filter((sha): sha is string => !!sha),
    [destinationRef, `refs/remotes/origin/${repo.branch}`]);
  try {
    const bundle = await createGitBundle(args => world.exec('git', args,
      { cwd: repo.root, timeoutMs: 10 * 60_000 }), `refs/heads/${repo.branch}`, transferName, known);
    const bundlePath = path.join(temp, 'world.bundle');
    if (bundle.path) {
      try { await downloadGitBundle(world, transferRel, bundlePath); }
      catch (error) {
        if (!(error instanceof GitBundleTooLarge)) throw error;
        const largest = await largestAddedFiles(args => world.exec('git', args, { cwd: repo.root, timeoutMs: 5 * 60_000 }),
          (script, args) => world.exec('sh', ['-c', script, 'sh', ...args], { cwd: repo.root, timeoutMs: 5 * 60_000 }),
          bundle.sha, known);
        throw new Error(describeTooLarge(repo, `its commits add ${megabytes(error.bytes)} of Git objects, `
          + `more than the ${megabytes(error.limitBytes)} a branch may add at once`, largest), { cause: error });
      }
    }
    const fetched = await git(receiver, ['fetch', bundle.path ? bundlePath : '.', `+${bundle.ref}:${destinationRef}`],
      { timeoutMs: 10 * 60_000 });
    if (fetched.code !== 0) throw new Error(`bundle import failed: ${fetched.stderr || fetched.stdout}`);
  } finally {
    await world.exec('rm', ['-f', transferName], { cwd: repo.root }).catch(() => undefined);
  }
}

/** Land an imported task branch in its authoritative local checkout, through
 * the same per-repo primitive local worktree worlds use. The branch is checked
 * out in a throwaway worktree so `finalizeMergeRepo`'s guards (conflict
 * markers, target-into-branch merge, target-worktree landing) run unchanged. */
async function landLocalBranch(localRepo: string, repo: WorldRepo, target: string, worldId: string,
  identity?: WorldGitIdentity): Promise<MergeResult> {
  // Under karmax storage, never beside the user's repository: a crash between
  // `worktree add` and the `finally` would otherwise litter their source tree
  // with a directory they never created.
  const tmp = path.join(scratchWorktreeHome(), `.karmax-land-${cryptoSafeName(worldId)}-${cryptoSafeName(repo.name)}`);
  await withWorktreeLock(localRepo, async () => {
    if (fs.existsSync(tmp)) {
      await git(localRepo, ['worktree', 'remove', '--force', tmp]);
      removeTemporaryDirectory(tmp);
    }
    const added = await git(localRepo, ['worktree', 'add', '--force', tmp, repo.branch]);
    if (added.code !== 0) throw new Error(`could not check out the task branch for landing: ${added.stderr || added.stdout}`);
  });
  try {
    return await finalizeMergeRepo({ ...repo, repo: localRepo, root: tmp }, target, worldId, identity);
  } finally {
    await withWorktreeLock(localRepo, async () => {
      await git(localRepo, ['worktree', 'remove', '--force', tmp]);
      removeTemporaryDirectory(tmp);
    });
  }
}

async function withTransferredRepo<T>(
  world: World,
  repo: WorldRepo,
  auth: GitBrokerAuth,
  use: (clone: string, env: Record<string, string>) => Promise<T>,
  branch?: string,
): Promise<T> {
  if (branch && !validGitBranch(branch)) throw new Error('invalid broker clone branch');
  const source = worldRepoSource(repo);
  if (!brokerRemote(source)) throw new Error('Git broker requires an SSH remote');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-git-broker-'));
  let operationFailed = false;
  let scratch: MirroredClone | undefined;
  try {
    const credential = await resolveCredential(auth, repo);
    const { env } = materializeGitCredential(temp, credential);
    await publishInitialBase(repo, source, env, temp);
    // The mirror supplies history; origin is asked only for its current tips
    // and the objects the mirror lacks (WD-17, LT-10). The task branch stays a
    // negotiation base, so an already-published checkpoint is not sent again.
    scratch = await timed('git-broker.clone', () => mirroredClone(source, path.join(temp, 'repo'), env,
      { branch, also: [repo.branch], scratch: temp, scope: mirrorScope(credential) }))
      .catch((error) => { throw new Error(`authenticated clone failed: ${error instanceof Error ? error.message : String(error)}`); });
    const clone = scratch.clone;
    await timed('git-broker.import-world', () => importWorldBranch(world, repo, clone, `refs/heads/${repo.branch}`, temp));
    const base = recordedBase(repo);
    if (base) {
      const ancestor = await git(clone, ['merge-base', '--is-ancestor', base, `refs/heads/${repo.branch}`]);
      if (ancestor.code !== 0) throw new Error(recordedBaseViolation(repo, base));
    }
    return await timed('git-broker.operation', () => use(clone, env));
  } catch (error) {
    operationFailed = true;
    throw error;
  } finally {
    try {
      try { removeTemporaryDirectory(temp); } finally { await scratch?.release(); }
    } catch (cleanupError) {
      // Cleanup must not replace the useful Git rejection (for example a stale
      // force-with-lease) with an incidental filesystem error.
      if (!operationFailed) throw cleanupError;
    }
  }
}

/** A task that started on an empty repository has the initial commit
 * (initial-base.ts) as its base, which Setup could not publish: its clone
 * token is read-only. Publish it to `repo.base` with the broker's credential
 * before the first write to that repository, so the base exists before any
 * task branch (GitHub makes the first branch pushed the default branch) and
 * before a landing reads the target. Never moves a base that exists: if
 * origin already has one, from another task or a person, it stays. One push
 * per write, only for such tasks; once origin has it, it says up to date. */
async function publishInitialBase(repo: WorldRepo, source: string, env: Record<string, string>, temp: string): Promise<void> {
  if (!validGitBranch(repo.base) || !await isInitialBase(recordedBase(repo))) return;
  const scratch = path.join(temp, 'initial-base');
  const init = await git(temp, ['init', '-q', '--bare', scratch]);
  if (init.code !== 0) throw new Error(`could not prepare the repository's first commit: ${init.stderr || init.stdout}`);
  const sha = await makeInitialBase(scratch);
  const pushed = await git(scratch, ['push', source, `${sha}:refs/heads/${repo.base}`], { env, timeoutMs: 5 * 60_000 });
  const detail = pushed.stderr || pushed.stdout;
  // Rejected only because origin's base exists and is not this commit: keep it.
  if (pushed.code !== 0 && !/\[rejected\]/.test(detail))
    throw new Error(describeGitPushError({ ...repo, branch: repo.base }, detail || 'push failed'));
}

async function resolveCredential(auth: GitBrokerAuth, repo: WorldRepo): Promise<GitBrokerCredential> {
  return typeof auth === 'function' ? auth(repo) : { env: auth };
}

/** A credential without an explicit scope is partitioned by the SSH identity
 * it authenticates as (a Git profile's key file names its organization), and
 * only credentials with neither share the unscoped mirror. */
function mirrorScope(credential: GitBrokerCredential): string | undefined {
  if (credential.mirrorScope) return credential.mirrorScope;
  const identity = credential.sshKey ?? credential.env?.GIT_SSH_COMMAND;
  return identity ? `ssh:${crypto.createHash('sha256').update(identity).digest('hex')}` : undefined;
}

function identityArgs(identity?: WorldGitIdentity): string[] {
  if (!identity) return [];
  const args = ['-c', `user.name=${identity.name}`, '-c', `user.email=${identity.email}`];
  if (identity.signingKeyPath) args.push('-c', 'gpg.format=ssh', '-c', `user.signingKey=${identity.signingKeyPath}`, '-c', 'commit.gpgsign=true');
  return args;
}

async function conflictMarkerFiles(dir: string, branch: string, files: string[]): Promise<string[]> {
  return scanConflictMarkers(args => git(dir, args), branch, files);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
