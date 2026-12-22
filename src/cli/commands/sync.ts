import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Api } from '../api.js';
import { HttpError, selectorFor } from '../api.js';
import { accountName, type Account } from '../config.js';
import { aheadBehind, currentBranch, dirty, git, isRepository } from '../git.js';
import { resolveTarget } from '../refs.js';
import { bytes, type Phase } from '../progress.js';
import { changed, eachLimited, localChanges, pullResources, pushResources, tally } from '../resources.js';
import { writeSecretFiles } from '../secrets.js';
import { choose, CliError, EXIT, shellQuote, table, type Output } from '../util.js';
import { fingerprint, Workspace, type Manifest } from '../workspace.js';

/** A repository an adopted checkout leaves no folder for (its place would be inside that checkout). */
const NOT_HERE = 'not in this folder (tavya clone has the full layout)';

export async function fetchManifest(api: Api, target: { projectId: string; taskId?: string }): Promise<Manifest> {
  return api.get<Manifest>(target.taskId ? `/api/tasks/${encodeURIComponent(target.taskId)}/workspace`
    : `/api/projects/${encodeURIComponent(target.projectId)}/workspace`);
}

/**
 * The workspace's manifest, read as the account it acts as, and why not when it cannot be read
 * (wiki features/cli-multi-account § Workspaces). A workspace cloned before tavya recorded its account
 * (CLI ≤ 1.4) acts as whichever account is active, so with a second account signed in it could ask as
 * the wrong one and get a bare 404: the first command there settles it on the account that can see it,
 * with reads alone, and records that account, so it never follows the active one again.
 */
export async function workspaceManifest(api: Api, workspace: Workspace, command: string): Promise<Manifest> {
  const known = workspace.manifest;
  const target = { projectId: known.project.id, ...(known.task ? { taskId: known.task.id } : {}) };
  // Nothing named the account (no --account, no token) and the workspace recorded none: it may settle.
  const unsettled = !workspace.account && api.switchable && workspace.server === api.server;
  try {
    const manifest = await fetchManifest(api, target);
    if (unsettled && api.account) workspace.account = api.account.id;
    return manifest;
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 404) throw error;
    const me = api.account;
    const everyone = api.store.accounts(api.server);
    const name = (account: Account) => accountName(account, everyone);
    // Who else here can see it: reads only, and only for an account this command acts as by default.
    const others = me ? api.store.signedIn(api.server).filter((account) => account.id !== me.id) : [];
    const readers = (await Promise.all(others.map(async (account) => {
      try { return { account, manifest: await fetchManifest(api.as(account.id), target) }; } catch { return undefined; }
    }))).filter((reader) => reader !== undefined);
    const what = describeTarget(known);
    if (unsettled && me && readers.length) {
      let index: number | undefined = 0;
      if (readers.length > 1) {
        const labels = readers.map((reader) => name(reader.account));
        index = await choose(`${name(me)} cannot see ${what}; ${labels.join(' and ')} can. Act as which here? (recorded for this workspace)`, labels);
        if (index === undefined) throw new CliError(`${what} is not visible as ${name(me)}; ${labels.join(' and ')} can see it: say which, `
          + readers.map((reader) => `\`tavya ${command} --account ${selectorFor(reader.account, everyone)}\``).join(' or '), EXIT.usage);
      }
      const reader = readers[index]!;
      api.switchTo(reader.account.id, `${name(me)} cannot see this workspace; it acts as this account from now on`);
      workspace.account = reader.account.id;
      return reader.manifest;
    }
    const as = me ? ` as ${name(me)}` : api.signedIn ? ' with the token in TAVYA_TOKEN' : '';
    if (readers.length) throw new CliError(`${what} is not visible${as}; ${readers.map((reader) => name(reader.account)).join(' and ')} can see it: `
      + readers.map((reader) => `\`tavya ${command} --account ${selectorFor(reader.account, everyone)}\``).join(' or '), EXIT.notFound);
    throw new CliError(`${what} is not visible${as}${others.length ? ` (nor as ${others.map(name).join(' or ')})` : ''}: it was deleted, or `
      + `${me ? 'this account' : 'you'} lost access. Sign in as an account that can see it (\`tavya login\`), or ask the project's owner for access.`, EXIT.notFound);
  }
}

/** "project personal/admin_docs (proj_…)", "task #12 of personal/admin_docs (task_…)". */
function describeTarget(manifest: Manifest): string {
  const project = `${manifest.organization?.slug ?? manifest.organization?.name ?? '?'}/${manifest.project.name}`;
  return manifest.task ? `task ${manifest.task.number != null ? `#${manifest.task.number}` : manifest.task.id} of ${project} (${manifest.task.id})`
    : `project ${project} (${manifest.project.id})`;
}

/** Git configuration that sends `origin`'s credentials (github.com's, or a
 * tavya server's for the repositories it hosts) through `tavya git-credential`. */
export function tavyaCredentialConfig(origin = 'https://github.com'): string[] {
  const self = [process.execPath, ...(process.argv[1] ? [process.argv[1]] : [])].map(shellQuote).join(' ');
  return [`credential.${origin}.helper=`, `credential.${origin}.helper=!${self} git-credential`,
    `credential.${origin}.useHttpPath=true`];
}

/** A repository tavya hosts (`tavya:<id>/<name>.git`): cloned from its server over HTTPS. */
export function hostedCloneUrl(sshUrl: string, server: string): string | undefined {
  const match = /^tavya:(repo_[a-z0-9]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/.exec(sshUrl);
  return match ? `${server.replace(/\/$/, '')}/git/${match[1]}/${match[2]}.git` : undefined;
}

function httpsUrl(sshUrl: string): string {
  const match = /^git@github\.com:(.+)$/.exec(sshUrl);
  return match ? `https://github.com/${match[1]}` : sshUrl;
}

/** The newest of git's progress records ("Receiving objects:  45% (…), 12.30 MiB | 1.20 MiB/s"), if any. */
export function latestGitProgress(records: string[]): string | undefined {
  for (let index = records.length - 1; index >= 0; index--) {
    const record = records[index]!.replace(/^remote: /, '').trim();
    if (/^[A-Z][a-z]+(?: [a-z]+)*: /.test(record)) return record;
  }
  return undefined;
}

/** Git commands run at once: repositories are fetched and cloned side by side. */
const GIT_AT_ONCE = 6;

/**
 * How many Git commands may run at once. ssh asks for a key's passphrase on the
 * terminal itself, so on a terminal without an ssh agent, repositories reached
 * over ssh go one at a time (as before); elsewhere nothing can prompt.
 */
export function gitAtOnce(urls: string[], options: { terminal: boolean; env?: Record<string, string | undefined> }): number {
  const env = options.env ?? process.env;
  const ssh = urls.some((url) => /^ssh:\/\/|^[\w.-]+@[\w.-]+:/.test(url));
  return options.terminal && ssh && !env.SSH_AUTH_SOCK && !env.GIT_SSH_COMMAND ? 1 : GIT_AT_ONCE;
}

/** Run `work` on each repository, {@link gitAtOnce} at a time; on a terminal the first goes alone,
 * so a one-time prompt (a host key, a credential helper's sign-in) is answered once. */
async function eachRepository(repositories: Manifest['repositories'], work: (repository: Manifest['repositories'][number]) => Promise<void>) {
  const terminal = Boolean(process.stdin.isTTY);
  const limit = gitAtOnce(repositories.map((repository) => repository.sshUrl), { terminal });
  const [first, ...rest] = repositories;
  if (terminal && limit > 1 && first) { await work(first); await eachLimited(rest, limit, work); }
  else await eachLimited(repositories, limit, work);
}

/** Git's own words about a failure, without its progress records. */
function gitReason(output: string): string {
  return output.trim().split(/[\r\n]+/).filter((line) => line && !latestGitProgress([line]) && !line.startsWith('Cloning into '))
    .slice(-2).join(' ');
}

/** Repositories cloned or fetched side by side, as one "Repositories" phase. */
class GitPhase {
  private readonly running = new Map<string, string | undefined>();
  private finished = 0;
  readonly live: boolean;

  constructor(readonly phase: Phase, out: Output, private readonly verb: string) { this.live = out.progress.mode === 'live'; }

  /** Git's options for its progress (records only when they are drawn), and where its stderr goes. */
  start(name: string): { flag: string; onStderr?: (chunk: string) => void } {
    this.running.set(name, undefined);
    this.refresh();
    if (!this.live) return { flag: '--quiet' };
    let pending = '';
    return {
      flag: '--progress',
      onStderr: (chunk) => {
        const records = (pending + chunk).split(/[\r\n]/);
        pending = records.pop()!;
        const record = latestGitProgress(records);
        if (record) { this.running.set(name, record); this.refresh(); }
      },
    };
  }

  end(name: string): void {
    this.running.delete(name);
    this.finished++;
    this.phase.update({ items: this.finished });
    this.refresh();
  }

  private refresh(): void {
    const names = [...this.running.keys()];
    const first = names[0];
    if (!first) { this.phase.detail(undefined); this.phase.waiting(undefined); return; }
    const record = this.running.get(names.at(-1)!);
    const shown = `${first}${names.length > 1 ? ` +${names.length - 1}` : ''}`;
    this.phase.detail(record ? `${shown}: ${record}` : shown);
    this.phase.waiting(`git (${this.verb} ${shown})`);
  }
}

async function cloneRepository(destination: string, repository: Manifest['repositories'][number], out: Output, viaTavya: boolean,
  server: string, git_: GitPhase): Promise<boolean> {
  const root = path.dirname(destination);
  fs.mkdirSync(root, { recursive: true });
  // `--config` is written into the new repository before it fetches, so the clone itself uses it.
  // A repository tavya hosts has no credentials but tavya's: its own sign-in, always.
  const hosted = hostedCloneUrl(repository.sshUrl, server);
  const entries = hosted ? tavyaCredentialConfig(new URL(server).origin) : viaTavya ? tavyaCredentialConfig() : [];
  const config = entries.flatMap((entry) => ['--config', entry]);
  const url = hosted ?? (viaTavya ? httpsUrl(repository.sshUrl) : repository.sshUrl);
  const progress = git_.start(repository.name);
  // Blobless: every commit and tree, but only the files of the checked-out commit; Git fetches older
  // files when something (log -p, blame, checking out another commit) first needs them.
  const cloneAt = (branch: string) => git(root, ['clone', progress.flag, '--filter=blob:none', ...config,
    '--branch', branch, url, destination], progress.onStderr ? { onStderr: progress.onStderr } : {});
  let result = await cloneAt(repository.branch);
  if (result.code !== 0 && repository.base && repository.base !== repository.branch) {
    // A task's wiki branch exists only once the task changed its wiki.
    result = await cloneAt(repository.base);
  }
  if (result.code !== 0 && /Remote branch .* not found/.test(result.stderr) && await emptyRemote(root, url, entries)) {
    // No commits yet (a task just made it): an empty checkout on its branch, as Files shows it.
    result = await git(root, ['clone', '-q', ...config, url, destination]);
    if (result.code === 0) result = await git(destination, ['symbolic-ref', 'HEAD', `refs/heads/${repository.branch}`]);
  }
  git_.end(repository.name);
  if (result.code === 0) { out.progress.detail(`${repository.name}: cloned (${repository.branch})`); return true; }
  const output = (result.stderr || result.stdout).trim();
  const reason = gitReason(output);
  if (repository.role === 'project-wiki') { out.warn(`project Memory not cloned: ${reason}`); return false; }
  throw new CliError(`cloning ${repository.sshUrl} failed: ${reason}\n${hosted ? `Check that you can reach ${server} and see this project.` : !viaTavya && /access rights|Repository not found|Permission denied/i.test(output)
    ? aliasHint(repository.sshUrl) ?? GENERIC_HINT : GENERIC_HINT}`);
}

/**
 * Clone or update every repository, a few at a time. `update` brings an existing checkout up to date
 * (pull); without it, every repository is cloned (clone).
 */
async function syncRepositories(workspace: Workspace, out: Output, update: boolean): Promise<Record<string, string>> {
  const repositories = workspace.manifest.repositories;
  const results: Record<string, string> = Object.fromEntries(repositories.map((repository) => [repository.name, '']));
  if (!repositories.length) return results;
  const phase = out.progress.phase('Repositories', { total: { items: repositories.length }, unit: 'repositories', waitingOn: 'git' });
  const tracker = new GitPhase(phase, out, update ? 'fetching' : 'cloning');
  const one = async (repository: Manifest['repositories'][number]) => {
    const dir = workspace.checkout(repository.name);
    if (!isRepository(dir)) {
      if (workspace.nested(repository.name)) { results[repository.name] = NOT_HERE; tracker.end(repository.name); return; }
      results[repository.name] = await cloneRepository(dir, repository, out, Boolean(workspace.gitViaTavya), workspace.server, tracker)
        ? 'cloned' : 'skipped';
      return;
    }
    results[repository.name] = await updateRepository(dir, repository, out, tracker);
    out.progress.detail(`${repository.name}: ${results[repository.name]}`);
  };
  try { await eachRepository(repositories, one); } catch (error) { phase.fail((error as Error).message.split('\n')[0]!); throw error; }
  phase.finish(tally(Object.fromEntries(Object.entries(results).map(([name, state]) => [name, state.split(' (')[0]!]))));
  return results;
}

/** Fetch the branch and bring the checkout up to it: a fast-forward, or local commits rebased on top (a clean checkout only). */
async function updateRepository(dir: string, repository: Manifest['repositories'][number], out: Output, tracker: GitPhase): Promise<string> {
  const progress = tracker.start(repository.name);
  const fetch = (branch: string) => git(dir, ['fetch', progress.flag, 'origin', branch], progress.onStderr ? { onStderr: progress.onStderr } : {});
  try {
    let fetched = await fetch(repository.branch);
    let branch = repository.branch;
    if (fetched.code !== 0 && repository.base) { branch = repository.base; fetched = await fetch(branch); }
    // Origin has no commits yet: nothing to bring.
    if (fetched.code !== 0 && await emptyRemote(dir, 'origin')) return 'up to date';
    if (fetched.code !== 0) { out.warn(`${repository.name}: fetch failed: ${gitReason(fetched.stderr)}`); return 'failed'; }
    const cmd = gitIn(dir);
    const unfinished = await inProgress(dir);
    if (unfinished) {
      out.warn(`${repository.name}: a ${unfinished} is in progress; finish it (\`${cmd} ${unfinished} --continue\`) or undo it (\`${cmd} ${unfinished} --abort\`), then \`tavya pull\``);
      return `${unfinished} in progress`;
    }
    const current = await currentBranch(dir);
    if (current !== branch) {
      if (current) out.info(`${repository.name}: on ${current}; fetched ${branch} without changing your checkout`);
      return `fetched (on ${current ?? 'a detached HEAD'}, not ${branch})`;
    }
    const upstream = `origin/${branch}`;
    const counts = await aheadBehind(dir, upstream);
    if (!counts || counts.behind === 0) return 'up to date';
    const remote = remoteName(repository);
    const commitFirst = `commit them, then pull: \`${cmd} add -A && ${cmd} commit && tavya pull\``;
    if (counts.ahead === 0) {
      const merged = await git(dir, ['merge', '--ff-only', '--quiet', upstream]);
      if (merged.code === 0) return 'updated';
      out.warn(`${repository.name}: uncommitted changes to files ${remote} changed; ${commitFirst}`);
      return 'not updated (uncommitted changes)';
    }
    // Diverged: what a person means by pull is their commits on top of the remote's.
    if ((await dirty(dir)).length) {
      out.warn(`${repository.name}: ${remote} has commits you don't have, and you have uncommitted changes; ${commitFirst}`);
      return 'diverged';
    }
    const rebased = await git(dir, ['rebase', '--quiet', upstream]);
    if (rebased.code === 0) return `rebased (${plural(counts.ahead, 'local commit')} on top)`;
    const output = `${rebased.stdout}\n${rebased.stderr}`;
    if (await inProgress(dir)) await git(dir, ['rebase', '--abort']);
    if (/CONFLICT|could not apply/i.test(output)) {
      out.warn(`${repository.name}: your ${plural(counts.ahead, 'commit')} conflict with ${remote}'s; nothing was changed. To resolve by hand:\n`
        + `  ${cmd} rebase ${upstream}\n  # fix the conflicted files, then: ${cmd} add <files> && ${cmd} rebase --continue\n  tavya push`);
      return 'conflict';
    }
    out.warn(`${repository.name}: could not rebase your ${plural(counts.ahead, 'commit')} onto ${upstream}: ${gitReason(output)}; nothing was changed`);
    return 'diverged';
  } finally { tracker.end(repository.name); }
}

/** `git -C <checkout>` as the person would type it from here (`git` inside it). */
export function gitIn(dir: string, from = process.cwd()): string {
  const relative = path.relative(from, dir);
  return relative ? `git -C ${shellQuote(relative.startsWith('..') ? dir : relative)}` : 'git';
}

/** Where a repository's origin is, in the words a person knows it by. */
function remoteName(repository: Manifest['repositories'][number]): string {
  return /github\.com[:/]/.test(repository.sshUrl) ? 'GitHub' : hostedCloneUrl(repository.sshUrl, 'https://x') ? 'tavya' : 'origin';
}

/** Git refused a push because the remote has commits the local branch lacks. */
export function behindRemote(stderr: string): boolean {
  return /\[rejected\][^\n]*\((?:fetch first|non-fast-forward)\)/.test(stderr);
}

/** A rebase, merge or cherry-pick left half done in a checkout. */
async function inProgress(dir: string): Promise<string | undefined> {
  for (const [name, what] of [['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'], ['MERGE_HEAD', 'merge'], ['CHERRY_PICK_HEAD', 'cherry-pick']] as const) {
    const found = (await git(dir, ['rev-parse', '--git-path', name])).stdout.trim();
    if (found && fs.existsSync(path.resolve(dir, found))) return what;
  }
  return undefined;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Whether `remote` has no branches at all: a repository nobody has pushed to yet. */
async function emptyRemote(cwd: string, remote: string, config: string[] = []): Promise<boolean> {
  const listed = await git(cwd, [...config.flatMap((entry) => ['-c', entry]), 'ls-remote', '--heads', remote]);
  return listed.code === 0 && !listed.stdout.trim();
}

const GENERIC_HINT = 'Git uses your own GitHub credentials: check that you can access this repository.';

/** Host aliases in an OpenSSH config that reach github.com (`Host work` + `HostName github.com`). */
export function githubSshAliases(config: string): string[] {
  const aliases: string[] = [];
  let hosts: string[] = [];
  for (const line of config.split(/\r?\n/)) {
    const match = /^\s*(\w+)(?:\s*=\s*|\s+)(.*?)\s*$/.exec(line);
    if (!match) continue;
    const keyword = match[1]!.toLowerCase();
    const value = match[2]!.replace(/"/g, '');
    if (keyword === 'host') hosts = value.split(/\s+/).filter((host) => !/[*?!]/.test(host) && host.toLowerCase() !== 'github.com');
    else if (keyword === 'match') hosts = [];
    else if (keyword === 'hostname' && value.toLowerCase() === 'github.com') aliases.push(...hosts);
  }
  return [...new Set(aliases)];
}

/** GitHub refused the default key: the user may reach the repository's account through an alias in ~/.ssh/config. */
function aliasHint(sshUrl: string): string | undefined {
  const owner = /^git@github\.com:([^/]+)\//.exec(sshUrl)?.[1];
  let config = '';
  try { config = fs.readFileSync(path.join(os.homedir(), '.ssh', 'config'), 'utf8'); } catch { return undefined; }
  const aliases = githubSshAliases(config);
  if (!owner || !aliases.length) return undefined;
  const alias = aliases.find((entry) => entry.toLowerCase().includes(owner.toLowerCase())) ?? (aliases.length === 1 ? aliases[0] : '<alias>');
  return `Your github.com SSH key may belong to another GitHub account. To reach ${owner}'s repositories through `
    + `${alias === '<alias>' ? `one of your ~/.ssh/config aliases (${aliases.join(', ')})` : `${alias} from ~/.ssh/config`}, run once:\n`
    + `  git config --global url."git@${alias}:${owner}/".insteadOf "git@github.com:${owner}/"`;
}

export async function clone(api: Api, ref: string, directory: string | undefined, out: Output,
  options: { resources: boolean; secrets: boolean; gitViaTavya?: boolean }) {
  const project = out.progress.phase('Project', { waitingOn: new URL(api.server).host });
  const target = await resolveTarget(api, ref);
  const manifest = await fetchManifest(api, { projectId: target.project.id, ...(target.taskId ? { taskId: target.taskId } : {}) });
  const root = path.resolve(directory ?? manifest.directory);
  if (fs.existsSync(root) && fs.readdirSync(root).length) { project.fail(`${root} is not empty`); throw new CliError(`${root} already exists and is not empty`, EXIT.usage); }
  project.finish(describeManifest(manifest));
  fs.mkdirSync(root, { recursive: true });
  const workspace = Workspace.create(root, api.server, manifest);
  if (api.account) workspace.account = api.account.id;
  if (options.gitViaTavya) workspace.gitViaTavya = true;
  await syncRepositories(workspace, out, false);
  const report = await syncData(api, workspace, out, { resources: options.resources, secrets: options.secrets, force: false });
  const where = path.relative(process.cwd(), workspace.workdir) || '.';
  out.result({ root, workdir: workspace.workdir, manifest, ...report }, out.quiet ? undefined
    : `Cloned ${manifest.organization.slug ?? manifest.organization.name}/${manifest.project.name}${manifest.task ? ` #${manifest.task.number ?? manifest.task.id}` : ''} into ${path.relative(process.cwd(), root) || '.'}\n`
    + `  cd ${shellQuote(where)}${manifest.install.length ? '\n  tavya setup     # install dependencies' : ''}`);
}

/** "personal/thesis: 15 repositories, 16 data resources (2.2 GB)". */
function describeManifest(manifest: Manifest): string {
  const data = manifest.resources.reduce((sum, resource) => sum + (resource.bytes ?? 0), 0);
  return `${manifest.organization.slug ?? manifest.organization.name}/${manifest.project.name}${manifest.task ? ` #${manifest.task.number ?? manifest.task.id}` : ''}: `
    + [plural(manifest.repositories.length, 'repository').replace('repositorys', 'repositories'),
      manifest.resources.length ? `${plural(manifest.resources.length, 'data resource')} (${bytes(data)})` : ''].filter(Boolean).join(', ');
}

async function syncData(api: Api, workspace: Workspace, out: Output, options: { resources: boolean; secrets: boolean; force: boolean }) {
  const resources = options.resources ? await pullResources(api, workspace, out, options.force) : {};
  const declared = workspace.manifest.secrets.filter((secret) => (secret.file || secret.dotenv) && secret.configured);
  let secrets = false;
  if (options.secrets) {
    const phase = declared.length ? out.progress.phase('Secret files', { waitingOn: new URL(api.server).host }) : undefined;
    secrets = await writeSecretFiles(api, workspace, out, options.force);
    const files = [...new Set(declared.map((secret) => secret.dotenv ?? secret.file!))];
    phase?.[secrets ? 'finish' : 'fail'](secrets ? files.join(', ') : 'not written');
  }
  return { resources, secretFiles: secrets };
}

export async function pull(api: Api, workspace: Workspace, out: Output, options: { force: boolean; resources: boolean; secrets: boolean }) {
  const project = out.progress.phase('Project', { waitingOn: new URL(api.server).host });
  const manifest = await workspaceManifest(api, workspace, 'pull');
  project.finish(describeManifest(manifest));
  workspace.manifest = manifest;
  workspace.save();
  const repositories = await syncRepositories(workspace, out, true);
  const data = await syncData(api, workspace, out, options);
  out.result({ repositories, ...data }, out.quiet ? undefined : summarize(repositories, data.resources));
}

/** What the phases' summaries do not say: each repository or resource not simply up to date. */
function summarize(repositories: Record<string, string>, resources: Record<string, string>): string {
  const rows = [...Object.entries(repositories), ...Object.entries(resources)]
    .filter(([, state]) => !['up to date', 'current', 'empty', 'unchanged'].includes(state));
  return rows.length ? table(rows) : 'Everything is up to date.';
}

export async function push(api: Api, workspace: Workspace, out: Output, options: { overwrite: boolean; git: boolean; resources: boolean }) {
  const manifest = workspace.manifest;
  const task = manifest.task;
  const repositories = options.git ? await pushRepositories(workspace, out) : {};
  const pushedGit = Object.values(repositories).includes('pushed');
  let resources: Record<string, string> = {};
  let snapshots: Array<{ id: string; snapshot: string }> = [];
  if (options.resources) {
    const wanted = manifest.resources.filter((resource) => {
      if (!changed(localChanges(workspace, resource))) return false;
      if (resource.access !== 'write' && task) { out.warn(`${resource.name}: read-only in tasks; local changes are not pushed`); return false; }
      return true;
    });
    ({ results: resources, snapshots } = await pushResources(api, workspace, wanted, out, { task: Boolean(task), overwrite: options.overwrite }));
  }
  let imported: unknown;
  if (task && (pushedGit || snapshots.length)) {
    const phase = out.progress.phase('Task world', { waitingOn: `${new URL(api.server).host} (bringing it into the task's cloud world)` });
    try {
      imported = await api.post(`/api/tasks/${encodeURIComponent(task.id)}/import-local`, { git: pushedGit, resources: snapshots });
      for (const entry of snapshots) {
        const resource = manifest.resources.find((candidate) => candidate.id === entry.id)!;
        workspace.setResource(resource.id, { ...workspace.resource(resource.id), snapshot: entry.snapshot,
          fingerprint: fingerprint(workspace.path(resource.path)) });
        resources[resource.name] = 'pushed';
      }
      phase.finish(`imported into #${task.number ?? task.id}`);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      phase.fail('not imported');
      out.warn(`${pushedGit ? 'pushed to GitHub, but ' : ''}not brought into the cloud world: ${error.message}. Run \`tavya push\` again when the task waits for review.`);
    }
  }
  const rows = [...Object.entries(repositories), ...Object.entries(resources)].filter(([, state]) => state !== 'up to date');
  out.result({ repositories, resources, ...(imported ? { imported } : {}) },
    out.quiet ? undefined : rows.length ? table(rows) : 'Nothing to push.');
}

/** Push each repository's branch where it has commits GitHub lacks, as one "Repositories" phase. */
async function pushRepositories(workspace: Workspace, out: Output): Promise<Record<string, string>> {
  const manifest = workspace.manifest;
  const task = manifest.task;
  const repositories: Record<string, string> = {};
  const present = manifest.repositories.filter((repository) => isRepository(workspace.checkout(repository.name)));
  if (!present.length) return repositories;
  const phase = out.progress.phase('Repositories', { total: { items: present.length }, unit: 'repositories', waitingOn: 'git' });
  const tracker = new GitPhase(phase, out, 'pushing');
  const one = async (repository: Manifest['repositories'][number]) => {
    const dir = workspace.checkout(repository.name);
    const progress = tracker.start(repository.name);
    try {
      const uncommitted = (await dirty(dir)).length;
      const cmd = gitIn(dir);
      if (uncommitted) out.warn(`${repository.name}: ${plural(uncommitted, 'uncommitted change')} not pushed; to commit them: \`${cmd} add -A && ${cmd} commit\``);
      const branch = await currentBranch(dir);
      if (!branch) { repositories[repository.name] = 'detached HEAD'; return; }
      if (task && branch !== repository.branch) {
        out.warn(`${repository.name}: on ${branch}; a task workspace pushes ${repository.branch}`);
        repositories[repository.name] = 'skipped';
        return;
      }
      const counts = await aheadBehind(dir, `origin/${branch}`);
      if (counts && counts.ahead === 0) { repositories[repository.name] = 'up to date'; return; }
      const pushed = await git(dir, ['push', progress.flag, ...(counts ? [] : ['-u']), 'origin', `${branch}:${branch}`],
        progress.onStderr ? { onStderr: progress.onStderr } : {});
      if (pushed.code !== 0 && behindRemote(pushed.stderr)) {
        // The remote moved on (another computer, a task's merge): git's own hints say `git pull`, which is not how a workspace pulls.
        repositories[repository.name] = 'behind';
        rejected.push(`${repository.name}: ${remoteName(repository)} has commits you don't have; run \`tavya pull\`, then \`tavya push\`.`);
        return;
      }
      if (pushed.code !== 0) throw new CliError(`pushing ${repository.name} failed: ${gitReason(pushed.stderr || pushed.stdout)}`);
      repositories[repository.name] = 'pushed';
      out.progress.detail(`${repository.name}: pushed ${branch}`);
    } finally { tracker.end(repository.name); }
  };
  for (const repository of present) repositories[repository.name] = '';
  const rejected: string[] = [];
  try { await eachRepository(present, one); } catch (error) { phase.fail((error as Error).message.split('\n')[0]!); throw error; }
  if (rejected.length) { phase.fail(tally(repositories)); throw new CliError(rejected.join('\n'), EXIT.conflict); }
  phase.finish(tally(repositories));
  return repositories;
}

export async function status(api: Api | undefined, workspace: Workspace, out: Output) {
  let manifest = workspace.manifest;
  if (api) try { manifest = await workspaceManifest(api, workspace, 'status'); }
  catch (error) { out.warn((error as Error).message); }
  const rows: string[][] = [];
  const result: Record<string, unknown> = { project: manifest.project, ...(manifest.task ? { task: manifest.task } : {}), repositories: {}, resources: {} };
  for (const repository of manifest.repositories) {
    const dir = workspace.checkout(repository.name);
    if (!isRepository(dir)) { rows.push([repository.name, workspace.nested(repository.name) ? NOT_HERE : 'not cloned (tavya pull)']); continue; }
    const branch = await currentBranch(dir);
    const counts = branch ? await aheadBehind(dir, `origin/${branch}`) : undefined;
    const uncommitted = (await dirty(dir)).length;
    const parts = [branch ?? 'detached', counts ? (counts.ahead || counts.behind ? `↑${counts.ahead} ↓${counts.behind}` : 'up to date') : 'not pushed',
      ...(uncommitted ? [`${uncommitted} uncommitted`] : [])];
    (result.repositories as Record<string, unknown>)[repository.name] = { branch, ...counts, uncommitted };
    rows.push([repository.name, parts.join('  ')]);
  }
  for (const resource of manifest.resources) {
    const state = workspace.resource(resource.id);
    const local = changed(localChanges(workspace, resource));
    const behind = Boolean(resource.revisionId && state.revisionId !== resource.revisionId);
    (result.resources as Record<string, unknown>)[resource.name] = { localChanges: local, newerOnServer: behind };
    rows.push([resource.name, [local ? `${local} file${local === 1 ? '' : 's'} changed locally` : '',
      behind ? 'newer version on the server' : '', !local && !behind ? 'up to date' : ''].filter(Boolean).join(', ')]);
  }
  if (manifest.secrets.length) rows.push(['secrets', manifest.secrets.map((secret) => secret.variable ?? secret.file ?? secret.name).join(', ')]);
  out.result(result, table(rows));
}

export async function diff(workspace: Workspace, out: Output, name?: string) {
  const resources = workspace.manifest.resources.filter((resource) => !name || resource.name === name || resource.id === name);
  if (name && !resources.length) throw new CliError(`no resource "${name}" in this workspace`, EXIT.notFound);
  const result: Record<string, unknown> = {};
  const lines: string[] = [];
  for (const resource of resources) {
    const changes = localChanges(workspace, resource);
    result[resource.name] = changes;
    if (!changed(changes)) continue;
    lines.push(`${resource.name} (${resource.path})`);
    for (const file of changes.added) lines.push(`  + ${file}`);
    for (const file of changes.modified) lines.push(`  M ${file}`);
    for (const file of changes.deleted) lines.push(`  - ${file}`);
  }
  out.result(result, lines.join('\n') || 'No local changes to resources.');
}
