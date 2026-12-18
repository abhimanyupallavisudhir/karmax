import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git, gitWithInput } from './git.js';
import { readMirrored } from './git-mirror.js';
import { materializeGitCredential } from './git-credential.js';
import type { GitBrokerCredential } from './git-broker.js';
import { WorkspaceService } from './workspace.js';
import type { Store } from '../store/db.js';
import { insertFileActivity } from '../store/file-activity.js';
import { FILE_ACTIVITY_ROWS_MAX, changesFromDiff, foldChanges, type DiffChange, type DiffSide, type FileActivityVia } from '../domain/file-activity.js';
import type { FileActivityChange } from '../domain/types.js';

/**
 * What one Git commit changed, as the file activity log keeps it (wiki
 * planned/files-drive D2): its own diff against its first parent — a Files
 * commit, or the merge (or squash) commit a task's landing made. Read with
 * `git diff-tree -r -t` so folders come with their tree ids, then told the
 * same way as a data version's tree diff (`changesFromDiff`): a folder
 * deleted is one row, a rename one move. Sizes from one `cat-file
 * --batch-check`. Submodules are not files of the repository: left out.
 */
export async function gitCommitChanges(gitDir: string, commit: string, from?: string): Promise<{ previous?: string; changes: FileActivityChange[] }> {
  const id = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
  if (!id.test(commit)) throw new Error('not a commit id');
  // A fast-forward names where the branch was (`from`): every commit it brought counts. Else the first parent.
  const usable = from && id.test(from) && from !== commit
    && (await git(gitDir, ['merge-base', '--is-ancestor', from, commit])).code === 0 ? from : undefined;
  const parent = usable ? undefined : await git(gitDir, ['rev-parse', '--verify', '-q', `${commit}^1`]);
  const previous = usable ?? (parent?.code === 0 ? parent.stdout.trim() : undefined);
  const diffed = await git(gitDir, ['diff-tree', '-r', '-t', '-z', '--raw', '--no-renames', '--no-commit-id', ...(previous ? [previous] : ['--root']), commit],
    { timeoutMs: 5 * 60_000 });
  if (diffed.code !== 0) throw new Error(diffed.stderr.trim() || 'git diff-tree failed');
  const raw = parseRawDiff(diffed.stdout);
  // Sizes of the blobs the commit holds now.
  const blobs = [...new Set(raw.flatMap((entry) => entry.after?.type === 'file' && entry.after.identity ? [entry.after.identity] : []))];
  const sizes = new Map<string, number>();
  if (blobs.length) {
    const checked = await gitWithInput(gitDir, ['cat-file', '--batch-check=%(objectname) %(objectsize)'], `${blobs.join('\n')}\n`, {});
    if (checked.code === 0) for (const line of checked.stdout.split('\n')) {
      const [id, size] = line.split(' ');
      if (id && size && /^\d+$/.test(size)) sizes.set(id, Number(size));
    }
  }
  for (const entry of raw) if (entry.after?.type === 'file' && entry.after.identity && sizes.has(entry.after.identity)) entry.after.size = sizes.get(entry.after.identity);
  return { ...(previous ? { previous } : {}), changes: changesFromDiff(raw.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) };
}

const ZERO = /^0+$/;

/** `git diff-tree -z --raw` output as tree-diff changes (a type change is a delete and an add). */
export function parseRawDiff(stdout: string): DiffChange[] {
  const fields = stdout.split('\0');
  const out: DiffChange[] = [];
  for (let at = 0; at < fields.length - 1;) {
    const meta = fields[at++]!;
    if (!meta.startsWith(':')) continue;
    const [oldMode, newMode, oldId, newId, status] = meta.slice(1).split(' ');
    const path = fields[at++]!;
    if (status?.startsWith('R') || status?.startsWith('C')) at++; // never asked for (--no-renames), skipped if present
    const side = (mode: string | undefined, id: string | undefined): DiffSide | undefined => {
      if (!mode || ZERO.test(mode) || !id) return undefined;
      if (mode === '040000') return { type: 'dir', tree: id };
      if (mode === '160000') return { type: 'other' };
      if (mode === '120000') return { type: 'symlink', identity: id };
      return { type: 'file', identity: id };
    };
    const before = side(oldMode, oldId), after = side(newMode, newId);
    if (before?.type === 'other' || after?.type === 'other') continue;
    if (before && after) {
      if (before.type === 'dir' && after.type === 'dir') continue; // a folder whose contents changed: its files say what
      if (before.type === after.type) out.push({ path, op: 'change', before, after });
      else { out.push({ path, op: 'delete', before }); out.push({ path, op: 'add', after }); }
    } else if (before) out.push({ path, op: 'delete', before });
    else if (after) out.push({ path, op: 'add', after });
  }
  return out;
}

/** A commit that reached a project's repository: by Files (its commit) or a task's landing (`commit`, else the branch's tip just after). */
export interface GitLanding { repository: string; branch: string; commit?: string;
  /** Where the branch was before (a fast-forward of several commits): the diff starts there. */
  from?: string }

export interface GitActivityDeps {
  store: Store;
  /** The credential the host reads a project repository with (project-files' projectRepositoryCredential). */
  gitCredential: (projectId: string, sshUrl: string) => Promise<GitBrokerCredential>;
}

/**
 * Record what each landing's commit changed in the file activity log, from
 * the commit's own diff, read on the host (the repository's mirror, or a
 * self-hosted local repository itself). Each commit's rows are one
 * transaction; a commit recorded already adds nothing (rows are keyed by
 * commit and path). Git is outside the database, so this follows the push
 * (stated trade-off: a process lost between the two leaves that commit out).
 */
export async function recordGitLandings(deps: GitActivityDeps, input: { projectId: string; actor: string; via: FileActivityVia;
  landings: readonly GitLanding[]; localRepositories?: ReadonlyMap<string, string> }): Promise<number> {
  if (!input.landings.length) return 0;
  const manifest = await new WorkspaceService(deps.store).project(input.projectId);
  let written = 0;
  for (const landing of input.landings) {
    const repository = manifest.repositories.find((candidate) => candidate.name === landing.repository);
    const local = input.localRepositories?.get(landing.repository);
    const read = async (gitDir: string, tip: string) => {
      const commit = landing.commit ?? tip;
      const { previous, changes } = await gitCommitChanges(gitDir, commit, landing.from);
      if (!changes.length) return;
      written += await deps.store.db.transaction(() => insertFileActivity(deps.store.db, { projectId: input.projectId, place: landing.repository,
        version: commit, ...(previous ? { previousVersion: previous } : {}), at: Date.now(), actor: input.actor, via: input.via, branch: landing.branch,
        ...(changes.length > FILE_ACTIVITY_ROWS_MAX ? { folded: true } : {}), changes: foldChanges(changes) }));
    };
    if (local && path.isAbsolute(local) && fs.existsSync(local)) {
      const tip = await git(local, ['rev-parse', '--verify', `refs/heads/${landing.branch}^{commit}`]);
      if (tip.code !== 0 && !landing.commit) continue;
      await read(local, tip.stdout.trim());
      continue;
    }
    if (!repository) continue;
    const credential = await deps.gitCredential(input.projectId, repository.sshUrl);
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-file-activity-'));
    try {
      const { env } = materializeGitCredential(scratch, credential);
      await readMirrored(repository.sshUrl, env, { branch: landing.branch, scratch, scope: credential.mirrorScope, ...(landing.commit ? { commit: landing.commit } : {}) },
        (mirror, commit) => read(mirror, commit));
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  }
  return written;
}
