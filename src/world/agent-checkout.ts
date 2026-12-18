import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentCheckout, AgentLanded, AgentSettle } from '../domain/types.js';
import { PLATFORM_DIR } from '../domain/changed-files.js';
import { BRAND } from '../domain/brand.js';
import { ensureWorldExcluded } from './secret-exclude.js';
import { cgroupHeadroomMb } from '../activities/agent-slots.js';
import {
  recordedBase, worldRepos, worldWorkingDirectory,
  type ExecOptions, type World, type WorldHandle, type WorldProcessSpec, type WorldPtySpec, type WorldRepo,
} from './types.js';

/**
 * A called-in agent's own checkout (wiki planned/concurrent-agents § Files and
 * § Decided): one Git worktree per repository of the world, on the agent's own
 * branch `<task branch>-<agent>`, under `<world>/.karmax-injection/agents/<agent>/`.
 * Its work lands in the task's checkout only by a clean merge; a conflict is
 * left as a merge in progress in *its* worktree. Everything here runs through
 * the world's `exec`, so it works alike in local worktree worlds, E2B and VMs,
 * and every step is safe to repeat: the workflow retries activities.
 */

const LAYERS = fs.readFileSync(fileURLToPath(new URL('./agent-layers.sh', import.meta.url)), 'utf8');
export const AGENTS_DIR = `${PLATFORM_DIR}/agents`;
/** Where the snapshot commit an agent's branch started from is kept, per branch. */
const START_REF = 'refs/tavya/agent-start/';
/** The checkout's uncommitted edits an agent's conflict was handed back
 * against (a commit on the checkout's HEAD, `<branch>` per agent): once the
 * agent merged it and the checkout still is exactly that, it becomes the
 * checkout's commit and the agent's branch fast-forwards. */
const EDITS_REF = 'refs/tavya/agent-edits/';
/** Agents whose branches the world's checkpoint carries (`<branch>-agent-N`). */
const AGENT_KEY = /^agent-[0-9]+$/;
/** Never run the repository's hooks or fsmonitor for tavya's own Git work. */
const SAFE = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false'];
const FALLBACK_IDENTITY = {
  GIT_AUTHOR_NAME: BRAND, GIT_AUTHOR_EMAIL: `${BRAND}@localhost`,
  GIT_COMMITTER_NAME: BRAND, GIT_COMMITTER_EMAIL: `${BRAND}@localhost`,
};

export function agentBranchName(taskBranch: string, agent: string): string { return `${taskBranch}-${agent}`; }

function assertAgentKey(agent: string): void {
  if (!AGENT_KEY.test(agent)) throw new Error(`not a called-in agent's key: ${JSON.stringify(agent)}`);
}

export function agentDirectory(handle: WorldHandle, agent: string): string {
  return path.posix.join(handle.root.replace(/\\/g, '/'), AGENTS_DIR, agent);
}
/** tavya's own state for the agent (layers, upper dirs, port), out of its way. */
const STATE_DIR = '.tavya';
function stateDirectory(handle: WorldHandle, agent: string): string { return path.posix.join(agentDirectory(handle, agent), STATE_DIR); }

interface RepoPlace { repo: WorldRepo; branch: string; worktree: string }
function places(handle: WorldHandle, agent: string): RepoPlace[] {
  const dir = agentDirectory(handle, agent);
  return worldRepos(handle).map((repo) => ({ repo, branch: agentBranchName(repo.branch, agent), worktree: path.posix.join(dir, repo.name) }));
}

async function run(world: World, cwd: string, args: string[], env?: Record<string, string>) {
  return world.exec('git', [...SAFE, ...args], { cwd, ...(env ? { env } : {}), timeoutMs: 10 * 60_000 });
}
async function must(world: World, cwd: string, args: string[], env?: Record<string, string>): Promise<string> {
  const result = await run(world, cwd, args, env);
  if (result.code !== 0) throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${(result.stderr || result.stdout).trim().slice(0, 800)}`);
  return result.stdout;
}
async function revision(world: World, cwd: string, ref: string): Promise<string | undefined> {
  const result = await run(world, cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  return result.code === 0 ? result.stdout.trim() || undefined : undefined;
}
async function isAncestor(world: World, cwd: string, ancestor: string, of: string): Promise<boolean> {
  return (await run(world, cwd, ['merge-base', '--is-ancestor', ancestor, of])).code === 0;
}
const nul = (value: string) => value.split('\0').filter(Boolean);
/** Commits need an author: the checkout's own identity, else tavya's. */
async function identityEnv(world: World, cwd: string): Promise<Record<string, string> | undefined> {
  const email = await run(world, cwd, ['config', 'user.email']);
  return email.code === 0 && email.stdout.trim() ? undefined : FALLBACK_IDENTITY;
}

/** A commit of the checkout's working tree (tracked changes and untracked
 * files that are not ignored) whose parent is HEAD, made with a temporary
 * index: the checkout's index, refs and history are untouched. HEAD itself
 * when nothing differs. `treeOnly`: just the tree. */
const SNAPSHOT = `set -e
idx=$(git rev-parse --git-path index); case $idx in /*) ;; *) idx="$PWD/$idx" ;; esac
tmp=$(mktemp); trap 'rm -f "$tmp" "$tmp.lock"' EXIT
if [ -f "$idx" ]; then cp "$idx" "$tmp"; else rm -f "$tmp"; fi
export GIT_INDEX_FILE=$tmp
g() { git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c commit.gpgSign=false "$@"; }
g add -A
tree=$(g write-tree)
if [ "$1" = tree ]; then echo "$tree"; exit 0; fi
head=$(g rev-parse HEAD)
if [ "$tree" = "$(g rev-parse "HEAD^{tree}")" ]; then echo "$head"; exit 0; fi
g config user.email >/dev/null 2>&1 || export GIT_AUTHOR_NAME=${BRAND} GIT_AUTHOR_EMAIL=${BRAND}@localhost GIT_COMMITTER_NAME=${BRAND} GIT_COMMITTER_EMAIL=${BRAND}@localhost
g commit-tree "$tree" -p "$head" -m "$2"`;

async function snapshot(world: World, root: string, what: 'commit' | 'tree', message = 'Snapshot of the checkout'): Promise<string> {
  const result = await world.exec('bash', ['-c', SNAPSHOT, 'tavya-snapshot', what, message], { cwd: root, timeoutMs: 10 * 60_000 });
  if (result.code !== 0) throw new Error(`could not snapshot ${root}: ${(result.stderr || result.stdout).trim().slice(0, 800)}`);
  return result.stdout.trim();
}

interface WorktreeEntry { path: string; branch?: string; prunable?: boolean }
async function worktreeList(world: World, root: string): Promise<WorktreeEntry[]> {
  const out = await must(world, root, ['worktree', 'list', '--porcelain']);
  return out.split('\n\n').map((block) => {
    const entry: WorktreeEntry = { path: '' };
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) entry.path = line.slice(9);
      else if (line.startsWith('branch ')) entry.branch = line.slice(7);
      else if (line.startsWith('prunable')) entry.prunable = true;
    }
    return entry;
  }).filter((entry) => entry.path);
}

async function layers(world: World, args: string[], env?: Record<string, string>): Promise<string[]> {
  const result = await world.exec('bash', ['-c', LAYERS, 'agent-layers', ...args], { cwd: world.handle.root,
    timeoutMs: 30 * 60_000, ...(env ? { env } : {}) });
  if (result.code !== 0) throw new Error(`agent layers failed: ${(result.stderr || result.stdout).trim().slice(0, 800)}`);
  return result.stdout.split('\n').filter(Boolean);
}

/** The start point of a new (or refreshed) agent branch. */
async function startPoint(world: World, repo: WorldRepo, agent: string, from: 'working-tree' | 'head') {
  const head = (await must(world, repo.root, ['rev-parse', 'HEAD'])).trim();
  if (from === 'head') return { start: head, snapshot: undefined };
  const commit = await snapshot(world, repo.root, 'commit', `Snapshot of the task's checkout for ${agent}`);
  return { start: commit, snapshot: commit === head ? undefined : commit };
}

async function setStart(world: World, root: string, branch: string, snapshotCommit: string | undefined): Promise<void> {
  if (snapshotCommit) await must(world, root, ['update-ref', `${START_REF}${branch}`, snapshotCommit]);
  else await run(world, root, ['update-ref', '-d', `${START_REF}${branch}`]);
}

/** The agent's worktree carries the checkout's identity and ignore rules
 * (secret excludes are per worktree, else its `.env` would be committed),
 * plus every entry placed in it: a link or copy of an ignored folder is not
 * matched by a `folder/` pattern, and must never land. */
const SYNC_CONFIG = `set -e
checkout=$1; wt=$2; exclude=$3; shift 3
g() { git -c core.hooksPath=/dev/null "$@"; }
g -C "$checkout" config extensions.worktreeConfig true
for key in user.name user.email user.signingKey gpg.format commit.gpgSign; do
  want=$(g -C "$checkout" config --get "$key" || true)
  have=$(g -C "$wt" config --get "$key" || true)
  if [ "$want" != "$have" ]; then
    if [ -n "$want" ]; then g -C "$wt" config --worktree "$key" "$want"; else g -C "$wt" config --worktree --unset "$key" || true; fi
  fi
done
base=$(g -C "$checkout" config --path --get core.excludesFile || printf %s "\${XDG_CONFIG_HOME:-$HOME/.config}/git/ignore")
mkdir -p "$(dirname "$exclude")"
{ if [ -f "$base" ]; then cat "$base"; fi; printf '\n'; for p in "$@"; do printf '/%s\n' "$p"; done; } > "$exclude.tmp"
mv "$exclude.tmp" "$exclude"
[ "$(g -C "$wt" config --get core.excludesFile || true)" = "$exclude" ] || g -C "$wt" config --worktree core.excludesFile "$exclude"`;

/** Make or reuse the agent's worktree of one repository. */
async function ensureWorktree(world: World, place: RepoPlace, agent: string, from: 'working-tree' | 'head'): Promise<void> {
  const { repo, branch, worktree } = place;
  const listed = await worktreeList(world, repo.root);
  const mine = listed.find((entry) => entry.path === worktree);
  let created = false;
  if (!mine || mine.prunable || mine.branch !== `refs/heads/${branch}`) {
    if (mine && !mine.prunable) await run(world, repo.root, ['worktree', 'remove', '--force', worktree]);
    await run(world, repo.root, ['worktree', 'prune']);
    // A leftover directory (a lost registration): its mounts first, then it.
    await layers(world, ['--release', worktree]);
    await world.exec('rm', ['-rf', worktree], { cwd: world.handle.root });
    if (await revision(world, repo.root, `refs/heads/${branch}`)) {
      await must(world, repo.root, ['worktree', 'add', '-q', worktree, branch]);
    } else {
      const { start, snapshot: snap } = await startPoint(world, repo, agent, from);
      await must(world, repo.root, ['worktree', 'add', '-q', '-b', branch, worktree, start]);
      await setStart(world, repo.root, branch, snap);
      created = true;
    }
  }
  if (!created) await refresh(world, place, agent, from);
}

async function syncConfig(world: World, place: RepoPlace, state: string, placed: string[]): Promise<void> {
  const exclude = path.posix.join(state, 'exclude', place.repo.name);
  const synced = await world.exec('bash', ['-c', SYNC_CONFIG, 'tavya-sync', place.repo.root, place.worktree, exclude, ...placed], { cwd: place.repo.root });
  if (synced.code !== 0) throw new Error(`could not configure ${place.worktree}: ${(synced.stderr || synced.stdout).trim().slice(0, 500)}`);
}

/** A worktree whose branch has nothing unlanded starts this turn where a new
 * one would (the checkout's working tree or HEAD), so an agent called again
 * sees what landed meanwhile. One with unlanded work keeps it. */
async function refresh(world: World, place: RepoPlace, agent: string, from: 'working-tree' | 'head'): Promise<void> {
  const { repo, branch, worktree } = place;
  if (await revision(world, worktree, 'MERGE_HEAD')) return;
  const tip = await revision(world, repo.root, `refs/heads/${branch}`);
  const head = await revision(world, repo.root, 'HEAD');
  if (!tip || !head) return;
  const start = await revision(world, repo.root, `${START_REF}${branch}`);
  if (!(tip === start || await isAncestor(world, repo.root, tip, head))) return;
  const status = await must(world, worktree, ['status', '--porcelain', '-z']);
  if (nul(status).length) return;
  // Already where a new one would start: nothing to redo.
  if (from === 'head' ? tip === head : await revision(world, repo.root, `${tip}^`) === head
    && await snapshot(world, repo.root, 'tree') === (await must(world, repo.root, ['rev-parse', `${tip}^{tree}`])).trim()) return;
  const next = await startPoint(world, repo, agent, from);
  if (next.start !== tip) await must(world, worktree, ['reset', '-q', '--hard', next.start]);
  await setStart(world, repo.root, branch, next.snapshot);
}

/** Top-level Git-ignored entries of a checkout (node_modules, .venv, dist, .env). */
async function ignoredEntries(world: World, root: string): Promise<string[]> {
  const out = await must(world, root, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory', '--no-empty-directory']);
  const entries = new Set<string>();
  for (const item of nul(out)) {
    const trimmed = item.replace(/\/$/, '');
    if (!trimmed || trimmed.includes('/') || trimmed === PLATFORM_DIR || trimmed === '.git') continue;
    entries.add(trimmed);
  }
  return [...entries].sort();
}

/** Project data placed inside a repository (resource projections): shared, never copied. */
function dataPaths(handle: WorldHandle, repo: WorldRepo): string[] {
  const root = handle.root.replace(/\\/g, '/').replace(/\/+$/, '');
  const prefix = path.posix.relative(root, repo.root.replace(/\\/g, '/'));
  return Object.values((handle.meta?.resourceProjections ?? {}) as Record<string, { target?: string }>)
    .map((projection) => projection.target?.replace(/\/+$/, ''))
    .filter((target): target is string => !!target && target !== '.')
    .flatMap((target) => !prefix ? [target] : target.startsWith(`${prefix}/`) ? [target.slice(prefix.length + 1)] : []);
}

/** A port no process listens on, kept for the agent across turns. */
const PICK_PORT = `f="$1/port"
if [ -s "$f" ]; then cat "$f"; exit 0; fi
listening=$(for t in /proc/net/tcp /proc/net/tcp6; do [ -r "$t" ] && tail -n +2 "$t"; done | while read -r _ local _ st _; do
  [ "$st" = 0A ] && echo $((16#\${local##*:})); done | sort -u)
taken=$(cat "$1"/../../*/${STATE_DIR}/port 2>/dev/null)
port=$2
while printf '%s\\n%s\\n' "$listening" "$taken" | grep -qx "$port"; do port=$((port + 1)); done
mkdir -p "$1"; echo "$port" > "$f"; echo "$port"`;

export interface PrepareOptions {
  /** Tests: force the no-root fallback (copies and links). */
  overlay?: boolean;
  /** Tests: copies above this size are shared links instead (default 5 GB). */
  copyLimitBytes?: number;
}

export interface PrepareTimings { worktreeMs?: number; snapshotMs: Record<string, number>; mountMs: Record<string, number>; copyMs: Record<string, number> }

/** Make (first call) or refresh the agent's own checkout. */
export async function prepareAgentWorktrees(world: World, agent: string, from: 'working-tree' | 'head',
  options: PrepareOptions = {}): Promise<AgentCheckout & { timings: PrepareTimings; mode: 'overlay' | 'copy' }> {
  assertAgentKey(agent);
  const handle = world.handle;
  const dir = agentDirectory(handle, agent);
  const state = stateDirectory(handle, agent);
  await ensureWorldExcluded(world, PLATFORM_DIR).catch(() => undefined);
  const timings: PrepareTimings = { snapshotMs: {}, mountMs: {}, copyMs: {} };
  const started = Date.now();
  const all = places(handle, agent);
  if (!all.length) throw new Error('this world has no Git checkout to give an agent');
  for (const place of all) await ensureWorktree(world, place, agent, from);
  timings.worktreeMs = Date.now() - started;
  const args: string[] = [];
  const dataNotices: string[] = [];
  for (const place of all) {
    const { repo, worktree } = place;
    const data = dataPaths(handle, repo);
    const sharedTops = new Set(data.map((target) => target.split('/')[0]!));
    const entries = await ignoredEntries(world, repo.root);
    await syncConfig(world, place, state, [...new Set([...entries, ...data])]);
    for (const entry of entries) {
      const key = `${repo.name}/${entry}`;
      // An ignored folder holding project data is shared whole.
      if (sharedTops.has(entry)) args.push('link', `${repo.root}/${entry}`, `${worktree}/${entry}`, key);
      else args.push('cow', `${repo.root}/${entry}`, `${worktree}/${entry}`, key);
    }
    for (const target of data) {
      const top = target.split('/')[0]!;
      if (!args.includes(`${repo.name}/${top}`)) args.push('link', `${repo.root}/${target}`, `${worktree}/${target}`, `${repo.name}/${target}`);
      dataNotices.push(`${worktree}/${target}`);
    }
  }
  const env: Record<string, string> = {
    ...(options.overlay === false ? { TAVYA_AGENT_OVERLAY: '0' } : {}),
    ...(options.copyLimitBytes !== undefined ? { TAVYA_AGENT_COPY_LIMIT: String(options.copyLimitBytes) } : {}),
  };
  const lines = await layers(world, [state, ...args], Object.keys(env).length ? env : undefined);
  let mode: 'overlay' | 'copy' = 'copy';
  const shared: string[] = [];
  const failed: string[] = [];
  for (const line of lines) {
    const [what, key, value] = line.split(' ');
    if (what === 'mode') mode = key === 'overlay' ? 'overlay' : 'copy';
    else if (what === 'snapshot' && key) timings.snapshotMs[key] = Number(value);
    else if (what === 'mounted' && key) timings.mountMs[key] = Number(value);
    else if (what === 'copied' && key) timings.copyMs[key] = Number(value);
    else if (what === 'shared' && key) shared.push(key);
    else if (what === 'failed' && key) failed.push(key);
  }
  const notices: string[] = [];
  if (mode === 'copy') notices.push('Ignored files of the checkout (dependencies, build output) were copied into your worktree once; '
    + 'they do not follow later changes in the checkout.');
  if (shared.length) notices.push(`Too large to copy, so shared with the task's checkout (a change there is a change for everyone): ${
    shared.map((key) => worktreeOf(all, key)).join(', ')}.`);
  if (failed.length) notices.push(`Could not give you your own copy of: ${failed.map((key) => worktreeOf(all, key)).join(', ')}.`);
  if (dataNotices.length) notices.push(`Project data is shared with the other agents, not copied: ${dataNotices.join(', ')}.`);
  const port = Number((await world.exec('bash', ['-c', PICK_PORT, 'tavya-port', state, String(portBase(agent))], { cwd: handle.root })).stdout.trim());
  const workdirRepo = repoOfWorkdir(handle, all);
  const workdir = workdirRepo
    ? path.posix.join(workdirRepo.worktree, path.posix.relative(workdirRepo.repo.root, worldWorkingDirectory(handle)))
    : dir;
  return {
    agent,
    repos: all.map(({ repo, branch, worktree }) => ({ name: repo.name, root: worktree, branch, checkoutRoot: repo.root })),
    workdir: workdir.replace(/\/+$/, '') || dir,
    ...(Number.isInteger(port) && port > 0 ? { port } : {}),
    ...(notices.length ? { notices } : {}),
    timings, mode,
  };
}

function worktreeOf(all: RepoPlace[], key: string): string {
  const [name, ...rest] = key.split('/');
  const place = all.find((candidate) => candidate.repo.name === name);
  return place ? `${place.worktree}/${rest.join('/')}` : key;
}
function portBase(agent: string): number { return 4100 + 10 * Number(agent.slice('agent-'.length) || 0); }
function repoOfWorkdir(handle: WorldHandle, all: RepoPlace[]): RepoPlace | undefined {
  const workdir = worldWorkingDirectory(handle).replace(/\/+$/, '');
  return all.find(({ repo }) => workdir === repo.root.replace(/\/+$/, '') || workdir.startsWith(`${repo.root.replace(/\/+$/, '')}/`));
}

/** What the agent's branch brings that the checkout's HEAD lacks: nothing
 * when it is already there, else the files it changes since it started (its
 * start snapshot, while that has not landed) or since the merge base. */
async function unlanded(world: World, place: RepoPlace) {
  const { repo, branch } = place;
  const tip = await revision(world, repo.root, `refs/heads/${branch}`);
  const head = (await must(world, repo.root, ['rev-parse', 'HEAD'])).trim();
  if (!tip || await isAncestor(world, repo.root, tip, head)) return { head, tip, files: [] as string[] };
  const start = await revision(world, repo.root, `${START_REF}${branch}`);
  const fromStart = start && start !== tip && await isAncestor(world, repo.root, start, tip) && !(await isAncestor(world, repo.root, start, head));
  // Merged the checkout's uncommitted edits (a hand-back): what it changes is what it adds to them.
  const edits = await mergedEdits(world, place, head, tip);
  const from = start === tip ? tip : fromStart ? start : edits ?? (await must(world, repo.root, ['merge-base', head, tip])).trim();
  const files = nul(await must(world, repo.root, ['diff', '-z', '--name-only', '--no-renames', from, tip]));
  return { head, tip, start: fromStart ? start : undefined, files };
}

/** The checkout's edits the agent's branch merged after a hand-back, while
 * they still sit on the checkout's HEAD. */
async function mergedEdits(world: World, place: RepoPlace, head: string, tip: string): Promise<string | undefined> {
  const edits = await revision(world, place.repo.root, `${EDITS_REF}${place.branch}`);
  if (!edits || await revision(world, place.repo.root, `${edits}^`) !== head) return undefined;
  return await isAncestor(world, place.repo.root, edits, tip) ? edits : undefined;
}

/** A conflict found at landing goes back as the agent's own merge of what it
 * conflicts with (the checkout's HEAD, or a commit of its uncommitted edits),
 * left in progress in its worktree as settling does; never twice. */
async function handBackMerge(world: World, place: RepoPlace, target: string): Promise<string[]> {
  const { worktree } = place;
  const present = (await worktreeList(world, place.repo.root)).some((entry) => entry.path === worktree && !entry.prunable);
  if (!present) return [];
  if (!await revision(world, worktree, 'MERGE_HEAD'))
    await run(world, worktree, ['-c', 'commit.gpgSign=false', 'merge', '--no-edit', '--no-ff', target], await identityEnv(world, worktree));
  return nul(await must(world, worktree, ['diff', '-z', '--name-only', '--diff-filter=U']));
}

/** `git merge-tree --write-tree`: the merged tree, or the conflicted paths. */
async function mergeTree(world: World, root: string, ours: string, theirs: string): Promise<{ tree?: string; conflicts?: string[] }> {
  const result = await run(world, root, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', ours, theirs]);
  if (result.code !== 0 && result.code !== 1) throw new Error(`git merge-tree failed: ${(result.stderr || result.stdout).trim().slice(0, 500)}`);
  const [tree, ...rest] = nul(result.stdout);
  return result.code === 0 ? { tree } : { conflicts: [...new Set(rest)] };
}

function labelled(all: RepoPlace[], name: string, files: string[]): string[] {
  return all.length > 1 ? files.map((file) => `${name}/${file}`) : files;
}

/** Which of these files of the worktree still hold conflict markers. */
async function stillMarked(world: World, worktree: string, files: string[]): Promise<string[]> {
  const found: string[] = [];
  for (let offset = 0; offset < files.length; offset += 128) {
    const batch = files.slice(offset, offset + 128);
    const result = await world.exec('bash', ['-c', 'for f in "$@"; do [ -e "$f" ] || continue; grep -qE "^<{7}( |$)" -- "$f" && printf "%s\\0" "$f"; done; exit 0',
      'tavya-marked', ...batch], { cwd: worktree });
    found.push(...nul(result.stdout));
  }
  return found;
}

/** Files that still hold conflict markers in the index but did not in either side. */
async function markedFiles(world: World, worktree: string, files: string[]): Promise<string[]> {
  if (!files.length) return [];
  /** In the index (`ref` undefined) or a commit. */
  const grep = async (ref?: string) => {
    const found = new Set<string>();
    for (let offset = 0; offset < files.length; offset += 128) {
      const batch = files.slice(offset, offset + 128);
      const open = await run(world, worktree, ['--literal-pathspecs', 'grep', ...(ref ? [] : ['--cached']), '-z', '-l', '-E', '^<{7}( |$)',
        ...(ref ? [ref] : []), '--', ...batch]);
      for (const file of nul(open.stdout)) found.add(ref ? file.slice(ref.length + 1) : file);
    }
    return found;
  };
  const staged = await grep();
  if (!staged.size) return [];
  const before = new Set([...await grep('HEAD'), ...await grep('MERGE_HEAD')]);
  return [...staged].filter((file) => !before.has(file));
}

/** After its turn: commit what it left, then check its branch against the checkout. */
export async function settleAgentWorktrees(world: World, agent: string, message: string): Promise<AgentSettle> {
  assertAgentKey(agent);
  const all = places(world.handle, agent);
  const files: string[] = [];
  const conflicts: string[] = [];
  let clean = false;
  for (const place of all) {
    const { repo, worktree } = place;
    const present = (await worktreeList(world, repo.root)).some((entry) => entry.path === worktree && !entry.prunable);
    if (present) {
      const merging = await revision(world, worktree, 'MERGE_HEAD');
      if (merging) {
        // Unmerged files it edited free of conflict markers are resolved, `git add` or not.
        const unmerged = nul(await must(world, worktree, ['diff', '-z', '--name-only', '--diff-filter=U']));
        const open = await stillMarked(world, worktree, unmerged);
        if (open.length) { conflicts.push(...labelled(all, repo.name, open)); continue; }
      }
      await must(world, worktree, ['add', '-A']);
      if (merging) {
        const changed = nul(await must(world, worktree, ['diff', '-z', '--cached', '--name-only', 'HEAD']));
        const marked = await markedFiles(world, worktree, changed);
        if (marked.length) { conflicts.push(...labelled(all, repo.name, marked)); continue; }
      }
      const staged = (await run(world, worktree, ['diff', '--cached', '--quiet'])).code !== 0;
      if (staged || merging) await must(world, worktree, ['-c', 'commit.gpgSign=false', 'commit', '-q', '--no-verify', '-m', message],
        await identityEnv(world, worktree));
    }
    const state = await unlanded(world, place);
    if (!state.files.length) continue;
    files.push(...labelled(all, repo.name, state.files));
    const merged = await mergeTree(world, repo.root, state.head, state.tip!);
    if (!merged.conflicts) { clean = true; continue; }
    if (!present) { conflicts.push(...labelled(all, repo.name, merged.conflicts)); continue; }
    // Handed back: the merge of the checkout's HEAD, left in progress in its worktree.
    await run(world, worktree, ['-c', 'commit.gpgSign=false', 'merge', '--no-edit', '--no-ff', state.head], await identityEnv(world, worktree));
    const unmerged = nul(await must(world, worktree, ['diff', '-z', '--name-only', '--diff-filter=U']));
    conflicts.push(...labelled(all, repo.name, unmerged.length ? unmerged : merged.conflicts));
  }
  if (conflicts.length) return { state: 'conflict', files, conflicts };
  return { state: clean ? 'clean' : 'nothing', files };
}

type LandPlan = { place: RepoPlace; tip: string; files: string[]; how: 'snapshot' | 'edits' | 'keep' | 'merge'; edits?: string };

const LANDED_NOTE = 'landed.json';

/** Merge the agent's branch into the checkout, never leaving markers there:
 * every repository is checked first, and nothing changes if any conflicts. */
export async function landAgentWorktrees(world: World, agent: string, label: string): Promise<AgentLanded> {
  assertAgentKey(agent);
  const all = places(world.handle, agent);
  const plans: LandPlan[] = [];
  const conflicted: Array<{ repo: string; files: string[]; conflicts: string[] }> = [];
  const tips: Record<string, string> = {};
  for (const place of all) {
    const { repo } = place;
    const busy = await revision(world, repo.root, 'MERGE_HEAD')
      ?? nul(await must(world, repo.root, ['diff', '-z', '--name-only', '--diff-filter=U']))[0];
    if (busy) throw new Error(`the task's checkout ${repo.root} has a merge in progress; ${label}'s work lands once it is finished`);
    const state = await unlanded(world, place);
    if (state.tip) tips[repo.name] = state.tip;
    if (!state.files.length) continue;
    const tip = state.tip!;
    // The checkout still is exactly what the agent started from: take that
    // snapshot as the checkout's commit, and the branch fast-forwards.
    if (state.start) {
      const parent = await revision(world, repo.root, `${state.start}^`);
      if (parent === state.head && await snapshot(world, repo.root, 'tree') === (await must(world, repo.root, ['rev-parse', `${state.start}^{tree}`])).trim()) {
        plans.push({ place, tip, files: state.files, how: 'snapshot' });
        continue;
      }
    }
    const dirty = parseStatus(await must(world, repo.root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']));
    const onHead = await mergeTree(world, repo.root, state.head, tip);
    if (!dirty.length) {
      if (onHead.conflicts) {
        const unmerged = await handBackMerge(world, place, state.head);
        conflicted.push({ repo: repo.name, files: state.files, conflicts: unmerged.length ? unmerged : onHead.conflicts });
        continue;
      }
      plans.push({ place, tip, files: state.files, how: 'merge' });
      continue;
    }
    // The agent merged these very edits after a hand-back: they become the checkout's commit.
    const edits = await mergedEdits(world, place, state.head, tip);
    if (edits && await snapshot(world, repo.root, 'tree') === (await must(world, repo.root, ['rev-parse', `${edits}^{tree}`])).trim()) {
      plans.push({ place, tip, files: state.files, how: 'edits', edits });
      continue;
    }
    // Judged with the checkout's uncommitted edits as they are.
    // A retried landing reuses the commit it handed back while the edits are unchanged:
    // a new one (another second, another hash) would not be what the agent is merging.
    const handed = await revision(world, repo.root, `${EDITS_REF}${place.branch}`);
    const asIs = handed && await revision(world, repo.root, `${handed}^`) === state.head
      && await snapshot(world, repo.root, 'tree') === (await must(world, repo.root, ['rev-parse', `${handed}^{tree}`])).trim()
      ? handed
      : await snapshot(world, repo.root, 'commit', `Agent's uncommitted edits, kept before ${label}'s work landed`);
    const withEdits = await mergeTree(world, repo.root, asIs, tip);
    if (withEdits.conflicts) {
      await must(world, repo.root, ['update-ref', `${EDITS_REF}${place.branch}`, asIs]);
      const unmerged = await handBackMerge(world, place, asIs);
      conflicted.push({ repo: repo.name, files: state.files, conflicts: unmerged.length ? unmerged : withEdits.conflicts });
      continue;
    }
    const changing = onHead.tree ? nul(await must(world, repo.root, ['diff', '-z', '--name-only', '--no-renames', state.head, onHead.tree])) : [];
    const overlap = !!onHead.conflicts || dirty.some((file) => changing.some((changed) => changed === file || changed.startsWith(`${file}/`) || file.startsWith(`${changed}/`)));
    plans.push({ place, tip, files: state.files, how: overlap ? 'keep' : 'merge' });
  }
  if (conflicted.length) return { state: 'conflict', files: conflicted.flatMap((one) => labelled(all, one.repo, one.files)),
    conflicts: conflicted.flatMap((one) => labelled(all, one.repo, one.conflicts)) };
  const notePath = path.posix.join(path.posix.relative(world.handle.root.replace(/\\/g, '/'), stateDirectory(world.handle, agent)), LANDED_NOTE);
  if (!plans.length) {
    // A retry of a landing that went through answers as it did.
    const note = await world.readFile(notePath).then((text) => JSON.parse(text) as { tips: Record<string, string>; result: AgentLanded }).catch(() => undefined);
    if (note && Object.keys(tips).length && Object.entries(tips).every(([name, tip]) => note.tips[name] === tip)) return note.result;
    return { state: 'nothing', files: [] };
  }
  let keptEdits = false;
  const kept: Array<{ repo: string; sha: string }> = [];
  const files: string[] = [];
  for (const plan of plans) {
    const { place, tip, files: changed, how } = plan;
    const { repo, branch } = place;
    const identity = await identityEnv(world, repo.root);
    if (how === 'snapshot') {
      await must(world, repo.root, ['reset', '-q', (await revision(world, repo.root, `${START_REF}${branch}`))!]);
    } else if (how === 'edits') {
      await must(world, repo.root, ['reset', '-q', plan.edits!]);
      keptEdits = true;
      kept.push({ repo: repo.name, sha: plan.edits! });
    } else if (how === 'keep') {
      await must(world, repo.root, ['add', '-A']);
      await must(world, repo.root, ['-c', 'commit.gpgSign=false', 'commit', '-q', '--no-verify', '-m',
        `Agent's uncommitted edits, kept before ${label}'s work landed`], identity);
      keptEdits = true;
      kept.push({ repo: repo.name, sha: (await must(world, repo.root, ['rev-parse', 'HEAD'])).trim() });
    }
    const merged = await run(world, repo.root, ['-c', 'commit.gpgSign=false', 'merge', '--ff', '--no-edit', '-m', `${label}'s work`, tip], identity);
    if (merged.code !== 0) {
      if (await revision(world, repo.root, 'MERGE_HEAD')) await run(world, repo.root, ['merge', '--abort']);
      throw new Error(`${label}'s work could not be merged into ${repo.root}: ${(merged.stderr || merged.stdout).trim().slice(0, 500)}`);
    }
    await run(world, repo.root, ['update-ref', '-d', `${START_REF}${branch}`]);
    await run(world, repo.root, ['update-ref', '-d', `${EDITS_REF}${branch}`]);
    files.push(...labelled(all, repo.name, changed));
  }
  const result: AgentLanded = { state: 'landed', files, ...(keptEdits ? { keptEdits, kept } : {}) };
  await world.writeFile(notePath, JSON.stringify({ tips, result })).catch(() => undefined);
  return result;
}

function parseStatus(value: string): string[] {
  const parts = nul(value);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const row = parts[i]!;
    out.push(row.slice(3));
    if (row[0] === 'R' || row[0] === 'C') out.push(parts[++i]!);
  }
  return out;
}

/** Unmount its overlays and remove its worktrees; its branches stay. */
export async function releaseAgentWorktrees(world: World, agent: string): Promise<void> {
  assertAgentKey(agent);
  const dir = agentDirectory(world.handle, agent);
  await layers(world, ['--release', dir]);
  for (const { repo, worktree } of places(world.handle, agent)) {
    await run(world, repo.root, ['worktree', 'remove', '--force', worktree]);
    await run(world, repo.root, ['worktree', 'prune']);
  }
  const removed = await world.exec('bash', ['-c', 'rm -rf "$1" 2>/dev/null || sudo -n rm -rf "$1"', 'tavya-rm', dir], { cwd: world.handle.root });
  if (removed.code !== 0) throw new Error(`could not remove ${dir}: ${removed.stderr.trim().slice(0, 300)}`);
}

/** The world's free memory in MB: MemAvailable, or the cgroup v2 limit less
 * its working set when that is tighter (as agent-slots measures the host). */
const MEMORY = `awk '/^MemTotal:/ { t = $2 } /^MemAvailable:/ { a = $2 } END { print "meminfo", t, a }' /proc/meminfo
c=/sys/fs/cgroup
if [ -r $c/memory.max ] && [ -r $c/memory.current ]; then
  printf 'cgroup %s %s %s\\n' "$(cat $c/memory.max)" "$(cat $c/memory.current)" "$(awk '$1 == "inactive_file" { print $2 }' $c/memory.stat 2>/dev/null)"
fi`;
export async function worldFreeMemoryMb(world: World): Promise<number | undefined> {
  const result = await world.exec('bash', ['-c', MEMORY], { cwd: world.handle.root, timeoutMs: 30_000 });
  if (result.code !== 0) return undefined;
  let total: number | undefined, available: number | undefined, cgroup: number | undefined;
  for (const line of result.stdout.split('\n')) {
    const [kind, ...values] = line.trim().split(/\s+/);
    if (kind === 'meminfo') { total = Number(values[0]) * 1024; available = Number(values[1]) * 1024; }
    if (kind === 'cgroup' && values[0] !== 'max') cgroup = cgroupHeadroomMb(Number(values[0]), Number(values[1]), Number(values[2] || 0), total);
  }
  const host = available !== undefined && Number.isFinite(available) && available > 0 ? available / (1024 * 1024) : undefined;
  if (host === undefined) return cgroup;
  return Math.round(cgroup === undefined ? host : Math.min(host, cgroup));
}

/** The world as a called-in agent's turn sees it: its default directory is
 * its own worktree, and every command, process and terminal started through
 * it carries `PORT` and `TAVYA_AGENT` (jobs it starts inherit them). */
export function agentCheckoutWorld(world: World, checkout: AgentCheckout): World {
  return agentEnvWorld(world, agentCheckoutEnv(checkout), checkout.workdir);
}

/** The world with `env` on every command, process and terminal started
 * through it, and `workdir` (when given) as its default directory. */
export function agentEnvWorld(world: World, env: Record<string, string>, workdir?: string): World {
  let source: WorldHandle | undefined, view: WorldHandle | undefined;
  return new Proxy(world, {
    get(target, property, receiver) {
      if (property === 'handle') {
        if (!workdir) return target.handle;
        if (target.handle !== source) { source = target.handle; view = { ...source, workdir }; }
        return view;
      }
      if (property === 'withoutProjectEnvironment')
        return () => agentEnvWorld(target.withoutProjectEnvironment?.() ?? target, env, workdir);
      if (property === 'exec') return (cmd: string, args: string[], opts: ExecOptions = {}) =>
        target.exec(cmd, args, { ...opts, ...(opts.cwd ?? workdir ? { cwd: opts.cwd ?? workdir } : {}), env: { ...env, ...opts.env } });
      if (property === 'startProcess') return (spec: WorldProcessSpec) =>
        target.startProcess({ ...spec, ...(spec.cwd ?? workdir ? { cwd: spec.cwd ?? workdir } : {}), env: { ...env, ...spec.env } });
      if (property === 'openPty') return (spec: WorldPtySpec = {}) =>
        target.openPty({ ...spec, ...(spec.cwd ?? workdir ? { cwd: spec.cwd ?? workdir } : {}), env: { ...env, ...spec.env } });
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
    set(target, property, value) {
      // The world's own handle never takes the agent's directory.
      if (property === 'handle') { target.handle = workdir ? { ...value, workdir: target.handle.workdir } : value; return true; }
      return Reflect.set(target, property, value);
    },
  });
}

/** The environment a called-in agent's harness gets. */
export function agentCheckoutEnv(checkout: AgentCheckout): Record<string, string> {
  return { TAVYA_AGENT: checkout.agent, ...(checkout.port ? { PORT: String(checkout.port) } : {}) };
}

// ── Checkpoint: agent branches travel with the world ───────────────────────

export interface CarriedAgentBranch { agent: string; branch: string; headSha: string; startSha?: string }

/** Where a checkpoint keeps one repository's agent branches (a Git bundle). */
export function agentBundlePath(checkoutPath: string): string {
  return `${PLATFORM_DIR}/agent-branches/${checkoutPath === '.' ? '_' : checkoutPath.replace(/\//g, '_')}.bundle`;
}

/** Every `<branch>-agent-N` of a checkout, with the commit it started from,
 * bundled (relative to the provisioned commit) at `bundle` when it has
 * commits a fresh clone lacks. */
export async function bundleAgentBranches(world: World, repo: WorldRepo, bundle: string): Promise<{ branches: CarriedAgentBranch[]; bundled: boolean }> {
  const prefix = `${repo.branch}-agent-`;
  const listed = await run(world, repo.root, ['for-each-ref', '--format=%(refname) %(objectname)', `refs/heads/${prefix}*`]);
  if (listed.code !== 0) return { branches: [], bundled: false };
  const branches: CarriedAgentBranch[] = [];
  for (const line of listed.stdout.split('\n').filter(Boolean)) {
    const [ref, sha] = line.split(' ');
    const branch = ref!.slice('refs/heads/'.length);
    const agent = branch.slice(repo.branch.length + 1);
    if (!AGENT_KEY.test(agent) || !sha) continue;
    const startSha = await revision(world, repo.root, `${START_REF}${branch}`);
    branches.push({ agent, branch, headSha: sha, ...(startSha ? { startSha } : {}) });
  }
  if (!branches.length) return { branches, bundled: false };
  const exclude = recordedBase(repo) ?? await revision(world, repo.root, `refs/remotes/origin/${repo.base}`)
    ?? await revision(world, repo.root, `refs/heads/${repo.base}`);
  const refs = branches.flatMap((carried) => [`refs/heads/${carried.branch}`, ...(carried.startSha ? [`${START_REF}${carried.branch}`] : [])]);
  const absolute = path.posix.join(world.handle.root.replace(/\\/g, '/'), bundle);
  await world.exec('mkdir', ['-p', path.posix.dirname(absolute)], { cwd: world.handle.root });
  const made = await run(world, repo.root, ['bundle', 'create', '-q', absolute, ...refs, ...(exclude ? ['--not', exclude] : [])]);
  return { branches, bundled: made.code === 0 };
}

/** Put a checkpoint's agent branches back into a restored (or forked) checkout,
 * renamed onto `branch` (the restored task branch). Returns what could not be. */
export async function restoreAgentBranches(world: World, repo: WorldRepo, carried: CarriedAgentBranch[], bundle: string | undefined): Promise<string[]> {
  const lost: string[] = [];
  const absolute = bundle ? path.posix.join(world.handle.root.replace(/\\/g, '/'), bundle) : undefined;
  await run(world, repo.root, ['worktree', 'prune']);
  for (const branch of carried) {
    const name = agentBranchName(repo.branch, branch.agent);
    const fetchFrom = async (source: string, target: string) => absolute
      && (await run(world, repo.root, ['fetch', '-q', '--no-tags', absolute, `+${source}:${target}`])).code === 0;
    const have = await revision(world, repo.root, branch.headSha);
    const ok = have
      ? (await run(world, repo.root, ['update-ref', `refs/heads/${name}`, branch.headSha])).code === 0
      : await fetchFrom(`refs/heads/${branch.branch}`, `refs/heads/${name}`);
    if (!ok) { lost.push(name); continue; }
    if (branch.startSha) {
      if (await revision(world, repo.root, branch.startSha)) await run(world, repo.root, ['update-ref', `${START_REF}${name}`, branch.startSha]);
      else await fetchFrom(`${START_REF}${branch.branch}`, `${START_REF}${name}`);
    }
  }
  if (absolute) await world.exec('rm', ['-f', absolute], { cwd: world.handle.root });
  return lost;
}
