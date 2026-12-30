import path from 'node:path';
import { taskBranch } from '../domain/brand.js';
import { type World, type WorldHandle, type WorldRepo, worldRepos, worldRepoTarget } from './types.js';

/**
 * One pull request of a task with several branches (SPEC §11.1), seen as a
 * world. A task's agent works in its one world, one checkout per branch; when
 * it opens a branch's pull request on its own, that pull request lands through a record of its own
 * which reviews and lands a snapshot of the branch from a worktree in the SAME
 * world: `<root>/.karmax-injection/pull-requests/<sub-task>`, on the sub-task's
 * branch. No second sandbox and no second agent: changes Review asks for are
 * the task's agent's, made in its own checkout, and moved here when it opens
 * the pull request again.
 *
 * The view's handle is the task's world handle (its id is the task's world's,
 * so its lease, park and checkpoints stay that world's) with `repos` narrowed
 * to the pull request's worktree. `openWorld` returns the world through the
 * view, so every activity — Review packet, PR, merge, landing — sees that one
 * checkout. What such an activity does is the pull request's own task's work:
 * it records on, reads and acts for `handleTaskId(handle)`, never `handle.id`.
 */
export interface PullRequestViewMeta {
  /** The sub-task owning the pull request. */
  pullRequest: string;
}

export function pullRequestRoot(handle: WorldHandle, childTaskId: string): string {
  return path.posix.join(handle.root, '.karmax-injection', 'pull-requests', childTaskId);
}

/** The view handle of `childTaskId`'s pull request of `checkout`. */
export function pullRequestHandle(handle: WorldHandle, checkout: WorldRepo, childTaskId: string, liveTarget: string): WorldHandle {
  const root = pullRequestRoot(handle, childTaskId);
  const target = worldRepoTarget(checkout, liveTarget);
  const repo: WorldRepo = { ...checkout, root, branch: taskBranch(childTaskId), base: target, target, targetPinned: true };
  delete repo.branchAdjustment;
  return { ...handle, branch: repo.branch, base: target, target, workdir: root, repos: [repo], meta: { ...handle.meta, pullRequest: childTaskId } };
}

/** The task a world handle works for. A pull request's view is its parent's
 * world, so its `id` is the parent's; but the work done through it (its PR,
 * CI, Review and landing; their events, people and authority) is the pull
 * request's own task's. Use `handle.id` only for the world itself: its state,
 * lease, lock, park and checkpoints (tavya-error c3c93b22a5054075). */
export function handleTaskId(handle: Pick<WorldHandle, 'id' | 'meta'>): string {
  const pullRequest = handle.meta?.pullRequest;
  return typeof pullRequest === 'string' && pullRequest ? pullRequest : handle.id;
}

export function isPullRequestView(handle: Pick<WorldHandle, 'meta'> | undefined): boolean {
  return typeof handle?.meta?.pullRequest === 'string';
}

/** `view`, a view's handle, laid over `world`, a handle of the same world:
 * possibly a newer generation than the one the view was made on (a restore,
 * a move, a resize), whose kind, generation and meta it takes. */
export function viewHandle(world: WorldHandle, view: WorldHandle): WorldHandle {
  // What makes it a view travels with it: whatever is handed the world can tell
  // its checkouts are not all of the world's.
  const covers = proposalCheckouts(view);
  return { ...world, branch: view.branch, base: view.base, target: view.target, workdir: view.workdir,
    repos: view.repos, meta: { ...world.meta, pullRequest: view.meta?.pullRequest, ...(covers ? { proposalCheckouts: covers } : {}) } };
}

/** `world` seen through a pull request's view: its handle is the view's, and
 * nothing else changes. The world object itself is shared and left untouched. */
export function pullRequestView(world: World, view: WorldHandle): World {
  let handle: WorldHandle = viewHandle(world.handle, view);
  return new Proxy(world, {
    get(target, property, receiver) {
      if (property === 'handle') return handle;
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
    set(target, property, value) {
      if (property === 'handle') { handle = value as WorldHandle; return true; }
      return Reflect.set(target, property, value);
    },
  });
}

/** The task's own proposal, when some of its checkouts already went out as
 * pull requests of their own (SPEC §11.1): a handle whose `meta.proposalCheckouts`
 * names the checkouts it covers. `openWorld` serves the world narrowed to them,
 * so readiness, PR, Review packet and landing cover exactly those. */
export function proposalCheckouts(handle: Pick<WorldHandle, 'meta'> | undefined): string[] | undefined {
  const names = handle?.meta?.proposalCheckouts;
  return Array.isArray(names) ? names.map(String) : undefined;
}

/** `world` seen as the task's own proposal covering only the checkouts named
 * `names`. Its handle says so (`proposalCheckouts`): without it, a narrowed
 * view passes for the whole world, and enrolling the project's repositories
 * into it cloned the checkouts it hides again (karmax-2, panagent-2 in #1295). */
export function proposalView(world: World, names: string[]): World {
  return pullRequestView(world, { ...world.handle, repos: worldRepos(world.handle).filter((repo) => names.includes(repo.name)),
    meta: { ...world.handle.meta, proposalCheckouts: names } });
}
