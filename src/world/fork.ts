import type { TaskRecord, WorldCheckpoint } from '../domain/types.js';
import type { World, WorldHandle } from './types.js';
import { worldRepos, worldRepoSource, worldRepoTarget } from './types.js';
import { sameRepository } from './repository-identity.js';

/** A branch choice and the optional unpublished state belonging to that choice.
 * Kept on the new task so landing the source later cannot change its meaning. */
export interface ForkWorldSource {
  taskId: string;
  base: string;
  /** Where the source lands (its common target), when known. A fork whose
   * target is this name lands where the source lands, repository by
   * repository. Absent on records written before it was kept. */
  target?: string;
  unpublished: boolean;
  repos: Array<{ source: string; name: string; base: string; target: string }>;
  /** A fork at a message: which agent's, and the files it starts from. Absent:
   * the source's now. */
  point?: { role: string; at: string;
    /** For the draft to say: the reply the fork starts after, how many
     * messages it leaves out to start there, and that turn's agent. */
    after?: { ts: number; text: string }; skipped?: number; provider?: string };
  files?: ForkFiles;
}

/** One checkout's commit when a turn ended (`TurnEnd.commits`). */
export interface TurnCommit { source: string; name: string; sha: string }

/**
 * The files a fork at a message starts from. `exact`: as they were at that
 * point; otherwise they are from later, and the draft says so. `now`: the
 * source's files when the fork starts (or its target branch, once it landed).
 */
export type ForkFiles =
  | { kind: 'checkpoint'; checkpointId: string; at: number; exact: boolean }
  | { kind: 'commits'; commits: TurnCommit[]; at: number; exact: boolean }
  | { kind: 'now'; exact: boolean };

/**
 * Which files there are for the end of a turn. `nextStart` is when any agent of
 * the task next began a turn: what was saved between the two is that point. A
 * checkpoint also holds uncommitted files and project data, so it comes before
 * the turn's commits, which are known only when the turn left nothing else.
 * Failing both, the first state after the point: the agent remembers its work
 * until then, and an earlier state would lack some of it.
 */
export function forkFilesAt(point: { endedAt: number; nextStart?: number; commits?: TurnCommit[]; landed: boolean;
  checkpoints: ReadonlyArray<{ id: string; createdAt: number }> }): ForkFiles {
  const later = point.checkpoints.filter((saved) => saved.createdAt >= point.endedAt)
    .sort((a, b) => a.createdAt - b.createdAt)[0];
  const at = later && { kind: 'checkpoint' as const, checkpointId: later.id, at: later.createdAt };
  if (at && (point.nextStart === undefined || at.at < point.nextStart)) return { ...at, exact: true };
  if (point.nextStart === undefined && !point.landed) return { kind: 'now', exact: true };
  if (point.commits?.length) return { kind: 'commits', commits: point.commits, at: point.endedAt, exact: true };
  return at ? { ...at, exact: false } : { kind: 'now', exact: false };
}

/** Where the forked task lands, as recorded with the fork: older records lack
 * `target`, but a fork of landed work starts where its source landed. */
export function forkSourceLanding(fork: ForkWorldSource | undefined): string | undefined {
  return fork?.target ?? (fork && !fork.unpublished ? fork.base : undefined);
}

/** The branch the task lands on (empty when unknown ⇒ the project default). */
export function forkLandingBranch(task: TaskRecord, handle?: WorldHandle): string {
  return task.lastView?.targetBranch ?? handle?.target ?? String(task.params.target ?? '');
}

export function forkWorldSource(task: TaskRecord, handle?: WorldHandle): ForkWorldSource | undefined {
  const view = task.lastView;
  const landed = view?.status === 'done';
  const target = forkLandingBranch(task, handle);
  // A finished task without repositories landed nothing: its work is its final
  // checkpoint, which the fork starts from.
  if (landed && handle?.checkpointId && !worldRepos(handle).length)
    return { taskId: task.id, base: target || handle.base || 'main', ...(target ? { target } : {}), unpublished: true, repos: [] };
  const base = landed ? target : handle?.branch ?? view?.branch;
  if (!base) return undefined;
  // Each checkout lands on its own target: the common one only where it
  // follows it, never back to a name setup found missing there.
  const lands = (repo: ReturnType<typeof worldRepos>[number]) => worldRepoTarget(repo, target || repo.base) || repo.base;
  return { taskId: task.id, base, ...(target ? { target } : {}), unpublished: !landed,
    repos: handle ? worldRepos(handle).map((repo) => ({ source: worldRepoSource(repo), name: repo.name,
      base: landed ? lands(repo) : repo.branch, target: lands(repo) })) : [] };
}

type CheckpointRepo = WorldCheckpoint['repos'][number];

function recordedRepo(checkpoint: WorldCheckpoint, source: string): CheckpointRepo | undefined {
  return checkpoint.repos.find((repo) => repo.role !== 'project-wiki'
    && ((repo.source && sameRepository(repo.source, source)) || (repo.localPath && sameRepository(repo.localPath, source))));
}

/** The development repositories a fork of unpublished work provisions. Its
 * checkpoint's commits and files belong to the checkouts it recorded, so those
 * come first-class even after the project's repository list changed (WD-11);
 * requested repositories the source never had follow at their normal base. The
 * companion wiki is provisioned separately and never counted twice. */
export function forkDevelopmentSources(requested: string[], checkpoint: WorldCheckpoint | undefined,
  companions: Array<string | undefined> = []): string[] {
  if (!checkpoint) return requested;
  const sources = [...requested];
  for (const repo of checkpoint.repos) {
    const source = repo.localPath ?? repo.source;
    if (!source || repo.role === 'project-wiki'
      || companions.some((companion) => companion && sameRepository(companion, source))
      || sources.some((candidate) => recordedRepo(checkpoint, candidate) === repo)) continue;
    sources.push(source);
  }
  return sources;
}

/** Which repository owns each fork checkout's base history: the authority its
 * checkpoint recorded, since the fork's base is the source's own task branch
 * and lives only there. Undefined, leaving the current policy in charge, for a
 * repository the source never had and for a checkpoint written before
 * authorities were recorded. Such entries lack the commit identity and local
 * path recorded alongside, and omit 'origin' as well as 'project'. */
export function forkRecordedAuthority(checkpoint: WorldCheckpoint | undefined, sources: string[]): Array<'project' | 'origin' | undefined> {
  return sources.map((source) => {
    const repo = checkpoint && recordedRepo(checkpoint, source);
    return repo?.sourceAuthority ?? (repo?.gitIdentity || repo?.localPath ? 'project' : undefined);
  });
}

/** Put a fork's checkouts at its point's commits. A commit that can no longer
 * be had (its branch was rewritten or deleted) leaves that checkout where it
 * started; the warnings returned say so, to the agent and on the task. */
export async function resetForkCommits(world: World, commits: readonly TurnCommit[]): Promise<string[]> {
  const warnings: string[] = [];
  for (const commit of commits) {
    const checkout = worldRepos(world.handle).find((repo) => repo.name === commit.name && sameRepository(worldRepoSource(repo), commit.source))
      ?? worldRepos(world.handle).find((repo) => sameRepository(worldRepoSource(repo), commit.source));
    const reset = () => world.exec('git', ['reset', '--hard', commit.sha], { cwd: checkout!.root });
    if (checkout && ((await reset()).code === 0
      || ((await world.exec('git', ['fetch', '-q', 'origin', commit.sha], { cwd: checkout.root })).code === 0 && (await reset()).code === 0))) {
      checkout.baseSha = commit.sha;
      continue;
    }
    warnings.push(`${commit.name} is not as it was at the message this task forks from: commit ${commit.sha.slice(0, 12)} is no longer available. `
      + `It starts from ${checkout ? checkout.base : 'its default branch'} instead.`);
  }
  return warnings;
}
