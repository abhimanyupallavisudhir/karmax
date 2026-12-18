import { parseHostedUrl } from '../domain/hosted-repository.js';
import { setupPhase } from './setup-log.js';
import { concurrentMap } from '../util/concurrent-map.js';
import { missingBaseAdjustment, missingTargetAdjustment } from './branch-fallback.js';
import { remoteName, worldCheckoutNames } from '../domain/world-location.js';

export { remoteName };
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { ReadyImageUnusable, type WorldRepo, type WorldSpec } from './types.js';
import { git, isGitRepo } from './git.js';
import { taskBranch, BRAND } from '../domain/brand.js';
import { initialBaseCommand } from './initial-base.js';

/** Minimal command/file surface a cloud sandbox exposes during trusted
 * provisioning. Adapters normalize the provider SDK's result shape and convert
 * the timeout unit; they never catch errors or interpret exit codes. */
export interface ProvisionTarget {
  run(command: string, timeoutMs: number): Promise<{ stdout: string; stderr: string; code: number }>;
  writeFile(remotePath: string, content: string | Buffer): Promise<void>;
}

export interface ProvisionRepoOptions {
  /** Workspace root inside the sandbox (single repo root or multi-repo parent). */
  root: string;
  /** Remote $HOME — clone keys are materialized under `$HOME/.ssh`. */
  home: string;
  /** Provider-specific message for repository sources that are not SSH URLs. */
  sshUrlError: string;
  /** Provider-specific warning when no corresponding host checkout exists. */
  copyGlobsWarning: string;
}

/** Provision commands default to this ceiling; a large monorepo clone over a
 * slow link can legitimately need more than the old hard-coded 10 minutes. */
export function provisionTimeoutMs(): number {
  return envInt('KARMAX_WORLD_PROVISION_TIMEOUT_MS', 10 * 60_000, 1);
}

export async function runOrThrow(target: ProvisionTarget, command: string, timeoutMs = provisionTimeoutMs()): Promise<{ stdout: string; stderr: string; code: number }> {
  const result = await target.run(command, timeoutMs);
  if (result.code !== 0) throw new Error(String(result.stderr || result.stdout || `remote command failed (${result.code})`));
  return result;
}

/** Write clone credentials into the sandbox for trusted provisioning. GitHub
 * tokens use HTTPS askpass; legacy/non-GitHub sources may use SSH keys. The
 * caller deletes every karmax-auth-* file before the agent runs. */
export async function provisionGitCredentials(target: ProvisionTarget, spec: WorldSpec, home: string): Promise<void> {
  const values = repositoryKeys(spec);
  const tokens = Object.values(spec.gitCredentials?.httpsTokens ?? {})
    .filter((value): value is string => Boolean(value));
  if (!values.length && !tokens.length) return;
  const ssh = path.posix.join(home, '.ssh');
  await runOrThrow(target, `mkdir -p ${quote(ssh)} && chmod 700 ${quote(ssh)}`);
  if (values.length)
    await runOrThrow(target, `ssh-keyscan github.com >> ${quote(path.posix.join(ssh, 'known_hosts'))} 2>/dev/null || true`);
  await concurrentMap([...new Set(values)], 3, async (key, index) => {
    const file = credentialFile(home, index);
    await target.writeFile(file, key.endsWith('\n') ? key : `${key}\n`);
    await runOrThrow(target, `chmod 600 ${quote(file)}`);
  });
  await concurrentMap([...new Set(tokens)], 3, async (token, index) => {
    const tokenFile = credentialTokenFile(home, index);
    const askpassFile = credentialAskpassFile(home, index);
    await target.writeFile(tokenFile, token);
    await target.writeFile(askpassFile, `#!/bin/sh
case "$1" in
  *Username*) printf '%s\\n' x-access-token ;;
  *) cat ${quote(tokenFile)} ;;
esac
`);
    await runOrThrow(target, `chmod 600 ${quote(tokenFile)} && chmod 700 ${quote(askpassFile)}`);
  });
}

function repositoryKeys(spec: WorldSpec): string[] {
  return Object.entries(spec.gitCredentials?.repositories ?? {})
    .filter(([source, key]) => key && !spec.gitCredentials?.httpsTokens?.[source]).map(([, key]) => key);
}

export function credentialFile(home: string, index: number): string {
  return path.posix.join(home, `.ssh/karmax-auth-${index}`);
}

function credentialTokenFile(home: string, index: number): string {
  return path.posix.join(home, `.ssh/karmax-auth-token-${index}`);
}

function credentialAskpassFile(home: string, index: number): string {
  return path.posix.join(home, `.ssh/karmax-auth-askpass-${index}`);
}

function githubHttpsAuthPrefix(home: string, index: number, hostedGitBase?: string): string {
  const rewrites: Array<[string, string]> = [['url.https://github.com/.insteadOf', 'git@github.com:'],
    ['url.https://github.com/.insteadOf', 'ssh://git@ssh.github.com:443/'],
    // A repository tavya hosts: its stable `tavya:` URL is this server's.
    ...(hostedGitBase ? [[`url.${hostedGitBase}.insteadOf`, 'tavya:'] as [string, string]] : [])];
  return [
    'GIT_TERMINAL_PROMPT=0',
    `GIT_ASKPASS=${quote(credentialAskpassFile(home, index))}`,
    `GIT_CONFIG_COUNT=${rewrites.length}`,
    ...rewrites.flatMap(([key, value], at) => [`GIT_CONFIG_KEY_${at}=${quote(key)}`, `GIT_CONFIG_VALUE_${at}=${quote(value)}`]),
    '',
  ].join(' ');
}

export async function provisionGitRepos(target: ProvisionTarget, spec: WorldSpec, options: ProvisionRepoOptions):
  Promise<{ root: string; repos: WorldRepo[]; warnings: string[]; workdir?: string; ephemeralPaths: string[] }> {
  const sources = (spec.repos?.length ? spec.repos : spec.repo ? [spec.repo] : []).map((value) => value.trim()).filter(Boolean);
  const warnings: string[] = [];
  const ephemeralPaths: string[] = [];
  if (sources.some((source) => !isSshRemote(source))) throw new Error(options.sshUrlError);
  const root = options.root;
  if (!sources.length) {
    await runOrThrow(target, `mkdir -p ${quote(root)}`);
    return { root, repos: [], warnings, ephemeralPaths, ...(spec.scratch ? { workdir: root } : {}) };
  }
  const multi = sources.length > 1 || spec.scratch || spec.layout === 'nested';
  const allNames = worldCheckoutNames([...(spec.scratch ? ['scratch'] : []), ...sources]);
  const scratchName = spec.scratch ? allNames[0]! : undefined;
  const names = (spec.scratch ? allNames.slice(1) : allNames)
    .map((name, index) => spec.checkouts?.[index]?.name ?? name);
  await setupPhase('checkout', sources.length === 1 ? 'Checking out the repository' : 'Checking out repositories', names.join(', '));
  if (multi) await runOrThrow(target, `mkdir -p ${quote(root)}`);
  const workdir = spec.scratch ? path.posix.join(root, scratchName!) : undefined;
  if (workdir) {
    await runOrThrow(target, `mkdir -p ${quote(workdir)}`);
  }
  const uniqueKeys = [...new Set(repositoryKeys(spec))];
  const uniqueTokens = [...new Set(Object.values(spec.gitCredentials?.httpsTokens ?? {})
    .filter((value): value is string => Boolean(value)))];
  const repos = await concurrentMap(sources, 3, async (source, index): Promise<WorldRepo> => {
    const recorded = spec.checkouts?.[index];
    const repoSpec = { ...spec, ...recorded };
    const branch = recorded?.branch ?? spec.branch ?? taskBranch(spec.taskId);
    const branchPolicy = recorded ?? spec.repositoryBranches?.[source];
    let base = branchPolicy?.base ?? spec.base;
    let targetBranch = branchPolicy?.target ?? spec.target;
    // A target nobody chose gives way to the repository's own default.
    const targetInherited = (spec.repositoryBranches?.[source]?.targetInherited ?? spec.targetInherited) === true;
    const repoRoot = multi ? path.posix.join(root, names[index]!) : root;
    const key = spec.gitCredentials?.httpsTokens?.[source] ? undefined : spec.gitCredentials?.repositories?.[source];
    const token = spec.gitCredentials?.httpsTokens?.[source];
    const keyIndex = key ? uniqueKeys.indexOf(key) : -1;
    const tokenIndex = token ? uniqueTokens.indexOf(token) : -1;
    // Never the world's own Git configuration: it sends the agent's GitHub
    // URLs through tavya's gateway (github-gateway-config.ts), not this clone's.
    const auth = `GIT_CONFIG_GLOBAL=/dev/null ${keyIndex >= 0
      ? `GIT_SSH_COMMAND=${quote(`ssh -i ${credentialFile(options.home, keyIndex)} -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new`)} `
      : tokenIndex >= 0 ? githubHttpsAuthPrefix(options.home, tokenIndex, spec.gitCredentials?.hostedGitBase) : ''}`;
    // A ready image already has this checkout: fetch what changed since it was built.
    const imageSha = spec.readyImage ? await reuseImageCheckout(target, spec.readyImage, source, repoRoot, auth)
      : (await cloneWithRetry(target, `${auth}git clone -q --origin origin ${quote(source)} ${quote(repoRoot)}`, repoRoot), undefined);
    const localPath = spec.copySources?.[index];
    const sourceAuthority = recorded?.sourceAuthority ?? spec.repositoryAuthorities?.[source] ?? 'project';
    if (localPath && sourceAuthority !== 'origin')
      await seedFromLocalCheckout(target, repoRoot, localPath, [base, repoSpec.branch], names[index]!, warnings);
    const requested = repoSpec.branch ?? base;
    let remoteRef = `refs/remotes/origin/${requested}`;
    const refCheck = await target.run(`git -C ${quote(repoRoot)} show-ref --verify --quiet ${quote(remoteRef)}`, 120_000);
    const remoteRefExists = refCheck.code === 0;
    if (repoSpec.branch && !remoteRefExists) throw new Error(`repository "${source}" has no remote branch "${repoSpec.branch}" to review`);
    let branchAdjustment;
    let targetFellBack = false;
    const empty = !repoSpec.branch && !remoteRefExists
      && !(await runOrThrow(target, `git -C ${quote(repoRoot)} for-each-ref --count=1 refs/remotes/origin`)).stdout.trim();
    if (empty) {
      if (targetBranch && targetBranch !== base && targetInherited) {
        const fallback = missingTargetAdjustment(names[index]!, base, targetBranch, base);
        branchAdjustment = fallback.adjustment;
        targetBranch = base;
        targetFellBack = true;
        warnings.push(fallback.warning);
      } else if (targetBranch && targetBranch !== base)
        throw new Error(`repository "${source}": target branch "${targetBranch}" does not exist; choose an existing target before starting the task`);
      await startEmptyRepository(target, repoRoot, base);
      warnings.push(`repo "${names[index]}": the repository was empty, so the task starts from an empty first commit on "${base}", published with its first push`);
    } else if (!repoSpec.branch && !remoteRefExists) {
      const fallback = await runOrThrow(target, `git -C ${quote(repoRoot)} symbolic-ref refs/remotes/origin/HEAD`);
      const prefix = 'refs/remotes/origin/';
      const ref = fallback.stdout.trim();
      if (!ref.startsWith(prefix)) throw new Error(`repository "${source}" has no named remote default branch`);
      branchAdjustment = missingBaseAdjustment(names[index]!, base, targetBranch, ref.slice(prefix.length));
      base = branchAdjustment.base;
      targetBranch = branchAdjustment.target;
      remoteRef = ref;
      warnings.push(branchAdjustment.warning);
    }
    if (!repoSpec.branch && targetBranch && targetBranch !== base) {
      const check = await target.run(`git -C ${quote(repoRoot)} show-ref --verify --quiet ${quote(`refs/remotes/origin/${targetBranch}`)}`, 120_000);
      if (check.code !== 0 && !targetInherited) throw new Error(`repository "${source}": target branch "${targetBranch}" does not exist; choose an existing target before starting the task`);
      if (check.code !== 0) {
        const head = await runOrThrow(target, `git -C ${quote(repoRoot)} symbolic-ref refs/remotes/origin/HEAD`);
        const prefix = 'refs/remotes/origin/';
        if (!head.stdout.trim().startsWith(prefix)) throw new Error(`repository "${source}" has no named remote default branch`);
        const fallback = missingTargetAdjustment(names[index]!, base, targetBranch, head.stdout.trim().slice(prefix.length), branchAdjustment);
        branchAdjustment = fallback.adjustment;
        targetBranch = branchAdjustment.target;
        targetFellBack = true;
        warnings.push(fallback.warning);
      }
    }
    const resolved = await target.run(`git -C ${quote(repoRoot)} rev-parse ${quote(remoteRef)}`, 120_000);
    const baseSha = resolved.stdout.trim();
    if (!/^[0-9a-f]{40,64}$/i.test(baseSha)) throw new Error(`repository "${source}" has no resolvable base commit`);
    await configureRepo(target, repoRoot, repoSpec, branch, true, true, base);
    const fetchedCommits = imageSha ? await commitsBetween(target, repoRoot, imageSha, baseSha) : undefined;
    return { name: names[index]!, repo: source, root: repoRoot, branch, base, ...(fetchedCommits !== undefined ? { fetchedCommits } : {}),
      ...(targetBranch ? { target: targetBranch } : {}), targetPinned: Boolean(branchPolicy?.target || targetFellBack || (branchAdjustment && index > 0)), baseSha,
      ...(branchAdjustment ? { branchAdjustment } : {}),
      ...(localPath ? { localPath } : {}), ...(sourceAuthority === 'origin' ? { sourceAuthority } : {}) };
  });
  if (repos[0]?.branchAdjustment) {
    for (const repo of repos.slice(1)) if (repo.target && repo.target !== repos[0].target) repo.targetPinned = true;
  }
  if (spec.copyGlobs?.length) {
    let copied = 0;
    for (let index = 0; index < repos.length; index++) {
      const source = spec.copySources?.[index];
      if (!source) continue;
      const uploaded = await uploadCopyGlobs(target, source, repos[index]!.root, spec.copyGlobs);
      copied += uploaded.length;
      ephemeralPaths.push(...uploaded.map((file) => multi ? `${repos[index]!.name}/${file}` : file));
    }
    if (!copied) warnings.push(options.copyGlobsWarning);
  }
  return { root, repos, warnings, ephemeralPaths, ...(workdir ? { workdir } : {}) };
}

/** Rewrite the sandbox's remote-tracking refs with the host checkout's truth.
 * A world provisioned from a local-path repo must fork off the LOCAL branch
 * state: the checkout is the authoritative repository (merges land there, see
 * git-broker.ts) and origin is only clone transport, so origin may lag it
 * indefinitely. Seeding runs right after the clone and overwrites
 * `refs/remotes/origin/<ref>`, leaving the rest of provisioning (branch
 * checkout, baseSha resolution) untouched. Best-effort: on failure the world
 * falls back to origin's state, with a warning that says so. */
async function seedFromLocalCheckout(target: ProvisionTarget, repoRoot: string, localRepo: string,
  refs: Array<string | undefined>, name: string, warnings: string[]): Promise<void> {
  const wanted = [...new Set(refs.filter((ref): ref is string => Boolean(ref)))];
  try {
    if (!(await isGitRepo(localRepo))) return;
    const seeds: string[] = [];
    const bases: string[] = [];
    for (const ref of wanted) {
      const local = await git(localRepo, ['rev-parse', '--verify', '--quiet', `refs/heads/${ref}`]);
      if (local.code !== 0) continue; // ref lives only on origin (if anywhere) — the clone state stands
      const localSha = local.stdout.trim();
      const origin = await target.run(`git -C ${quote(repoRoot)} rev-parse --verify --quiet ${quote(`refs/remotes/origin/${ref}`)}`, 120_000);
      const originSha = origin.code === 0 ? origin.stdout.trim() : undefined;
      if (originSha === localSha) continue;
      if (originSha && (await git(localRepo, ['cat-file', '-e', `${originSha}^{commit}`])).code === 0) bases.push(originSha);
      else if (originSha) warnings.push(`repo "${name}": origin/${ref} has commits the local checkout lacks — the world forked off the local state`);
      seeds.push(ref);
    }
    if (!seeds.length) return;
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-world-seed-'));
    try {
      const bundlePath = path.join(temp, 'seed.bundle');
      const bundled = await git(localRepo, ['bundle', 'create', bundlePath,
        ...seeds.map((ref) => `refs/heads/${ref}`), ...(bases.length ? ['--not', ...bases] : [])]);
      if (bundled.code !== 0) throw new Error(bundled.stderr || bundled.stdout);
      const bundleName = '.karmax-seed.bundle';
      const bundleRemote = path.posix.join(repoRoot, bundleName);
      await target.writeFile(bundleRemote, fs.readFileSync(bundlePath));
      const refspecs = seeds.map((ref) => quote(`+refs/heads/${ref}:refs/remotes/origin/${ref}`)).join(' ');
      await runOrThrow(target, `git -C ${quote(repoRoot)} fetch ${quote(bundleName)} ${refspecs} && rm -f ${quote(bundleRemote)}`);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  } catch (error) {
    warnings.push(`repo "${name}": could not seed from local checkout ${localRepo} — using its origin state (${error instanceof Error ? error.message : String(error)})`);
  }
}

async function uploadCopyGlobs(target: ProvisionTarget, sourceRoot: string, remoteRoot: string, globs: string[]): Promise<string[]> {
  if (!fs.existsSync(sourceRoot)) return [];
  const entries = fs.readdirSync(sourceRoot, { withFileTypes: true });
  const copied = new Set<string>();
  for (const glob of globs) {
    const pattern = globToRegExp(glob);
    for (const entry of entries) {
      if (!entry.isFile() || !pattern.test(entry.name)) continue;
      await target.writeFile(path.posix.join(remoteRoot, entry.name), fs.readFileSync(path.join(sourceRoot, entry.name)));
      copied.add(entry.name);
    }
  }
  return [...copied];
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

/**
 * Make a ready image's checkout of `source` at `root` this world's clone: the
 * same repository, its working tree as committed (Git-ignored files such as
 * dependencies stay: that is the point), and every branch fetched. Returns the
 * commit the image had checked out. Anything unexpected is ReadyImageUnusable:
 * the world is then made without the image, never half from it.
 */
async function reuseImageCheckout(target: ProvisionTarget, image: NonNullable<WorldSpec['readyImage']>, source: string,
  root: string, auth: string): Promise<string> {
  if (!image.repos.some((repo) => repo.root === root && repo.source === source))
    throw new ReadyImageUnusable(`the ready image has no checkout of ${source} at ${root}`);
  // As stored: `remote get-url` would show it rewritten by provisioning's own insteadOf.
  const origin = await target.run(`git -C ${quote(root)} config --get remote.origin.url`, 120_000);
  if (origin.code !== 0 || origin.stdout.trim() !== source)
    throw new ReadyImageUnusable(`the ready image's checkout at ${root} is not a clone of ${source}`);
  const head = await target.run(`git -C ${quote(root)} rev-parse --verify HEAD`, 120_000);
  const sha = head.stdout.trim();
  if (head.code !== 0 || !/^[0-9a-f]{40,64}$/i.test(sha)) throw new ReadyImageUnusable(`the ready image's checkout at ${root} has no commit`);
  // `clean` without -x keeps ignored files: installed dependencies and data restored into the checkout.
  const tidy = await target.run(`git -C ${quote(root)} reset -q --hard && git -C ${quote(root)} clean -fdq`, provisionTimeoutMs());
  if (tidy.code !== 0) throw new ReadyImageUnusable(`could not reset the ready image's checkout at ${root}: ${(tidy.stderr || tidy.stdout).trim().slice(0, 300)}`);
  const attempts = 1 + envInt('KARMAX_WORLD_CLONE_RETRIES', 2, 0);
  for (let attempt = 1; ; attempt++) {
    const fetched = await target.run(`${auth}git -C ${quote(root)} fetch -q --prune --tags --force origin`, provisionTimeoutMs());
    if (fetched.code === 0) return sha;
    if (attempt >= attempts)
      throw new ReadyImageUnusable(`could not fetch ${source} into the ready image: ${(fetched.stderr || fetched.stdout).trim().slice(0, 300)}`);
    await new Promise((resolve) => setTimeout(resolve, envInt('KARMAX_WORLD_CLONE_RETRY_MS', 2_000, 0) * attempt));
  }
}

/** How many commits `to` has that `from` lacks; undefined when Git cannot say. */
async function commitsBetween(target: ProvisionTarget, root: string, from: string, to: string): Promise<number | undefined> {
  const counted = await target.run(`git -C ${quote(root)} rev-list --count ${quote(`${from}..${to}`)}`, 120_000);
  const value = Number(counted.stdout.trim());
  return counted.code === 0 && Number.isInteger(value) ? value : undefined;
}

/** Network clones fail transiently (DNS hiccup, provider egress warm-up); a
 * failed provision destroys the whole sandbox and rebills the attempt, so a
 * couple of in-place retries are much cheaper than a workflow-level retry. */
async function cloneWithRetry(target: ProvisionTarget, command: string, repoRoot: string): Promise<void> {
  const attempts = 1 + envInt('KARMAX_WORLD_CLONE_RETRIES', 2, 0);
  for (let attempt = 1; ; attempt++) {
    try {
      await runOrThrow(target, command);
      return;
    } catch (error) {
      if (attempt >= attempts) throw error;
      // A failed clone can leave a partial checkout that would fail the retry.
      await target.run(`rm -rf ${quote(repoRoot)}`, 120_000).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, envInt('KARMAX_WORLD_CLONE_RETRY_MS', 2_000, 0) * attempt));
    }
  }
}

/** Give an empty repository's world its base branch: the initial commit
 * (initial-base.ts) as `origin/<base>`, written in the world only. Setup's
 * clone token is read-only, so nothing here may write to the remote; the
 * trusted broker publishes this same commit before the task's first push. */
async function startEmptyRepository(target: ProvisionTarget, repoRoot: string, base: string): Promise<void> {
  const made = await runOrThrow(target, initialBaseCommand(repoRoot));
  const sha = made.stdout.trim();
  if (!/^[0-9a-f]{40,64}$/i.test(sha)) throw new Error(`could not start empty repository on "${base}": no initial commit`);
  await runOrThrow(target, `git -C ${quote(repoRoot)} update-ref ${quote(`refs/remotes/origin/${base}`)} ${quote(sha)}`);
}

async function configureRepo(target: ProvisionTarget, root: string, spec: WorldSpec, branch: string,
  hasOrigin: boolean, requestedRemoteRefExists = false, base = spec.base): Promise<void> {
  const identity = spec.gitIdentity;
  await runOrThrow(target, `git -C ${quote(root)} config user.name ${quote(identity?.name ?? BRAND)} && git -C ${quote(root)} config user.email ${quote(identity?.email ?? `${BRAND}@localhost`)}`);
  // Commit signing stays in the trusted Git broker. Leaving a long-lived signing
  // key in an agent-controlled world would make the isolation boundary moot.
  if (!hasOrigin) return;
  // Provisioning owns this checkout, so it states each branch (-B) rather than
  // assuming it is absent: the work branch may be the base itself (a checkout
  // stacked on the task's own branch, restored without its recorded branch),
  // and a reused clone may hold a stale local branch of that name (tavya-error
  // 206732ab3422a7e8: `-b` refused both, on every retry).
  const startBranch = `git -C ${quote(root)} checkout -q -B ${quote(branch)}`;
  const checkout = spec.branch
    ? `git -C ${quote(root)} checkout -q -B ${quote(spec.branch)} ${quote(`origin/${spec.branch}`)}`
    : requestedRemoteRefExists
      ? `git -C ${quote(root)} checkout -q -B ${quote(base)} ${quote(`origin/${base}`)}${branch === base ? '' : ` && ${startBranch}`}`
      : startBranch;
  await runOrThrow(target, checkout);
}

function isSshRemote(value: string): boolean {
  return /^(?:ssh:\/\/|git@)[^\s]+/.test(value) || Boolean(parseHostedUrl(value));
}

function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function envInt(name: string, fallback: number, min: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= min ? Math.floor(value) : fallback;
}
