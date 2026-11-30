import type { Project, RepoBranches } from '../domain/types.js';
import type { Store } from '../store/db.js';
import { defaultBranch } from '../world/git.js';
import { sameRepository } from '../world/repository-identity.js';
import { expandPath } from '../util/expand.js';

export interface RepositoryBranchDefaults {
  base: string;
  target: string;
}

/** New task records carry this after their common base/target have already been
 * resolved against repository metadata. Its absence identifies older queued
 * tasks that still need provisioning's legacy repository-default fallback. */
export const REPOSITORY_BRANCHES_RESOLVED_PARAM = '_repositoryBranchesResolved';

/**
 * Resolve the branch policy for a project's effective first repository.
 *
 * Hosted projects configure an SSH URL, which cannot be passed to `git` as a
 * working directory. Their enrolled repository record is therefore the source
 * of truth. Local/path-only projects retain the existing origin/HEAD probe.
 */
export async function repositoryBranchDefaults(
  store: Pick<Store, 'listProjectRepositories'>,
  project: Project,
  source: string | undefined,
): Promise<RepositoryBranchDefaults | undefined> {
  if (!source) return undefined;
  const linked = (await store.listProjectRepositories(project.id))
    .find((candidate) => sameRepository(candidate.repository.sshUrl, source));
  if (linked) {
    const base = linked.baseBranch ?? linked.repository.defaultBranch;
    return { base, target: linked.targetBranch ?? base };
  }

  const branch = await defaultBranch(expandPath(source)).catch(() => undefined);
  return branch ? { base: branch, target: branch } : undefined;
}

/** A stored per-repository branch map with trimmed names and empty entries
 * dropped; `undefined` when the value is not a map at all. */
export function normalizeRepoBranches(value: unknown): RepoBranches | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: RepoBranches = {};
  for (const [source, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!source.trim() || !entry || typeof entry !== 'object') continue;
    const { base, target } = entry as { base?: unknown; target?: unknown };
    const name = (branch: unknown) => (typeof branch === 'string' ? branch.trim() : '');
    if (name(base) || name(target))
      out[source.trim()] = { ...(name(base) ? { base: name(base) } : {}), ...(name(target) ? { target: name(target) } : {}) };
  }
  return out;
}

/** The entry for whichever of `sources` (spellings of one repository) the map names. */
export function repoBranchesFor(map: RepoBranches | undefined, sources: (string | undefined)[]): RepoBranches[string] | undefined {
  for (const [key, entry] of Object.entries(map ?? {})) {
    if (sources.some((source) => source && sameRepository(expandPath(key), expandPath(source)))) return entry;
  }
  return undefined;
}

const setValue = (value: unknown) => value !== undefined && value !== null && value !== '';

/**
 * Apply the per-repository branch policy to resolved task params.
 *
 * Branch policy belongs to the most specific layer that states one: a layer that
 * sets only a common base/target (an API caller's explicit base) overrides a less
 * specific per-repository map, and a task's empty map turns an inherited one off.
 * A map in effect is re-keyed to the task's repositories, and sets the common
 * pair to its first repository's branches — the pair every task view, pull
 * request and merge-queue domain reads.
 */
export function applyRepoBranches(resolved: Record<string, unknown>, layers: (Record<string, unknown> | undefined)[],
  repos: string[]): void {
  const mapLayer = layers.findIndex((layer) => normalizeRepoBranches(layer?.repoBranches) !== undefined);
  const commonLayer = layers.findIndex((layer) => setValue(layer?.base) || setValue(layer?.target));
  const stored = mapLayer < 0 || (commonLayer >= 0 && commonLayer < mapLayer)
    ? undefined : normalizeRepoBranches(layers[mapLayer]!.repoBranches);
  const map: RepoBranches = {};
  for (const source of repos) {
    const entry = repoBranchesFor(stored, [source]);
    if (entry) map[source] = entry;
  }
  if (!Object.keys(map).length) {
    delete resolved.repoBranches;
    return;
  }
  const first = map[repos[0]!];
  if (first?.base) resolved.base = first.base;
  if (first?.target) resolved.target = first.target;
  resolved.repoBranches = map;
}

/** Set (true) on a task record whose common target someone chose for this task:
 * its own value, differing from what it would inherit (its project's or
 * organization's default, else its first repository's) and from where the task
 * it forks lands. Only a chosen target is applied to a repository that lacks
 * it, and refused there before the task starts; an inherited one gives way to
 * the repository's own branches (wiki features/branches-per-repo). */
export const TARGET_CHOSEN_PARAM = '_targetChosen';

/** Whether a task's own common target is a choice rather than an inherited
 * name: set, and different from both what it would inherit and the branch the
 * task it forks lands on. */
export function targetChosen(own: unknown, inherited: string | undefined, forkLanding: string | undefined): boolean {
  const name = typeof own === 'string' ? own.trim() : '';
  return Boolean(name) && name !== inherited && name !== forkLanding;
}

/** One repository's branches for a new world. `target` is omitted where the
 * repository follows the task's common target unpinned. `targetInherited`:
 * nobody chose that target for this repository, so a repository without it
 * lands on its own default branch instead of failing Setup; undefined where
 * the repository follows the common target (the world's own flag applies). */
export interface RepositoryBranchPlan { base: string; target?: string; targetInherited?: boolean }

export interface RepositoryBranchInputs {
  /** The task's common pair; `targetChosen` per TARGET_CHOSEN_PARAM; `resolved`
   * per REPOSITORY_BRANCHES_RESOLVED_PARAM. */
  common: { base?: string; target?: string; targetChosen: boolean; resolved: boolean };
  /** The task's own per-repository entry (its `repoBranches`). */
  own?: { base?: string; target?: string };
  /** The project's attachment of this repository: its branch policy and default branch. */
  attachment?: { baseBranch?: string; targetBranch?: string; defaultBranch: string };
  /** This repository's checkout in the task being forked, when the fork starts from it. */
  fork?: { base: string; target?: string };
  /** A sub-task stacked on its parent's branch in every repository. */
  childStack?: boolean;
}

/**
 * Where one repository of a task starts and lands, in order: an explicit
 * per-repository choice (the task's own entry, its project's attachment
 * policy), the forked task's branches for that repository, then the task's
 * common pair. A common target nobody chose never overrides the fork source's
 * own target for a repository (thesis #12: the common "master" replaced cv's
 * "main"). Undefined: the repository follows the common pair as it is.
 */
export function planRepositoryBranches(input: RepositoryBranchInputs): RepositoryBranchPlan | undefined {
  const { common, own, attachment, fork, childStack } = input;
  const commonTarget = common.target ?? common.base;
  let plan: RepositoryBranchPlan | undefined;
  /** A target this repository was given on its own, never stood in for. */
  let ownTarget: string | undefined;
  const ownBase = own?.base ?? common.base;
  if (!childStack && own && ownBase) {
    ownTarget = own.target;
    plan = { base: ownBase, ...(own.target && own.target !== commonTarget ? { target: own.target } : {}) };
  } else if (attachment && childStack && common.base) {
    // Stacked on the parent's published branch in every repository.
    plan = { base: common.base, target: commonTarget };
    ownTarget = commonTarget;
  } else if (attachment && (!common.resolved || attachment.baseBranch || attachment.targetBranch)) {
    // Records without the resolved marker predate the common resolver and keep
    // the catalog fallback; otherwise only an explicit attachment policy applies.
    const base = attachment.baseBranch ?? (common.resolved ? common.base! : attachment.defaultBranch);
    ownTarget = attachment.targetBranch ?? (attachment.baseBranch ? base : attachment.defaultBranch);
    plan = { base, target: ownTarget };
  }
  if (fork) {
    const target = ownTarget ?? (common.targetChosen ? commonTarget : fork.target || commonTarget);
    return target ? { base: fork.base, target, targetInherited: !ownTarget && !common.targetChosen } : { base: fork.base };
  }
  if (plan && ownTarget) plan.targetInherited = false;
  return plan;
}
