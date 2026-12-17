import { brokerEnrollRepository, type GitBrokerAuth } from './git-broker.js';
import { sameRepository } from './repository-identity.js';
import { isPullRequestView, proposalCheckouts } from './pr-view.js';
import { worldRepos, worldRepoSource, type World, type WorldHandle, type WorldRepo } from './types.js';
import type { Store } from '../store/db.js';
import { BRAND } from '../domain/brand.js';

export interface EnrolledProjectRepository {
  baseBranch?: string;
  targetBranch?: string;
  repository: { name: string; sshUrl: string; defaultBranch: string };
}

export interface EnrollmentOptions {
  /** Where the world's checkouts are kept: the one list every opener of the world shares. */
  store: Pick<Store, 'currentWorld' | 'updateWorldCheckouts'>;
  /** A repository this call cloned and recorded (an event, a notice). */
  onEnrolled?: (repo: WorldRepo) => Promise<void> | void;
}

const hasCheckoutOf = (repos: WorldRepo[], source: string) =>
  repos.find((repo) => sameRepository(worldRepoSource(repo), source));

/** Reconcile one live world with the project's current repository attachments.
 * The broker owns clone/bootstrap security; this helper owns the common branch
 * policy and identity projection used by both workflow activities and the
 * agent-facing collaboration API.
 *
 * A world is changed by several processes at once (the gateway's collaboration
 * tools, a sub-task's bootstrap, the lifecycle sweep), each holding a handle it
 * read when it opened the world. So what the world has is read from the store,
 * not from `world.handle`, and a clone is recorded under the world's lock: one
 * that another opener recorded meanwhile wins, and this one's clone is removed
 * (tavya-error 33504715b69cf63f: #1342's admin_docs, enrolled again as
 * admin_docs-2, whose record dropped the first). A view of the world (one pull
 * request, a proposal's checkouts) enrolls nothing: it is not the world's list. */
export async function enrollWorldRepositories(
  world: World,
  attachments: EnrolledProjectRepository[],
  auth: GitBrokerAuth,
  options: EnrollmentOptions,
): Promise<WorldRepo[]> {
  if (isPullRequestView(world.handle) || proposalCheckouts(world.handle)) return [];
  const added: WorldRepo[] = [];
  for (const attachment of attachments) {
    const stored = (await options.store.currentWorld(world.handle.id)) as WorldHandle | undefined;
    if (!stored) throw new Error(`world ${world.handle.id} is not registered`);
    world.handle = { ...world.handle, repos: stored.repos };
    if (hasCheckoutOf(worldRepos(world.handle), attachment.repository.sshUrl)) continue;
    const base = attachment.baseBranch ?? attachment.repository.defaultBranch ?? world.handle.base;
    const target = attachment.targetBranch ?? base;
    const existing = worldRepos(world.handle)[0];
    const [nameResult, emailResult] = existing
      ? await Promise.all([
          world.exec('git', ['config', '--get', 'user.name'], { cwd: existing.root }).catch(() => undefined),
          world.exec('git', ['config', '--get', 'user.email'], { cwd: existing.root }).catch(() => undefined),
        ])
      : [undefined, undefined];
    const enrolled = await brokerEnrollRepository(world, {
      source: attachment.repository.sshUrl,
      name: attachment.repository.name,
      branch: world.handle.branch,
      base,
      target,
      targetPinned: Boolean(attachment.targetBranch),
      identity: {
        name: nameResult?.code === 0 && nameResult.stdout.trim() ? nameResult.stdout.trim() : BRAND,
        email: emailResult?.code === 0 && emailResult.stdout.trim() ? emailResult.stdout.trim() : `${BRAND}@localhost`,
      },
    }, auth);
    let winner: WorldRepo | undefined;
    const durable = (await options.store.updateWorldCheckouts(stored, (repos) => {
      winner = hasCheckoutOf(repos as WorldRepo[], attachment.repository.sshUrl);
      return winner ? repos : [...repos, enrolled];
    })) as WorldHandle;
    world.handle = durable;
    if (winner) {
      // Another opener enrolled it while this one cloned: its checkout stands.
      if (winner.root !== enrolled.root) await world.exec('rm', ['-rf', enrolled.root], { cwd: world.handle.root }).catch(() => undefined);
      continue;
    }
    await options.onEnrolled?.(enrolled);
    added.push(enrolled);
  }
  return added;
}
