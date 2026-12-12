import { sameRepository } from './repository-identity.js';
import { worldRepoSource, worldRepos, type WorldHandle, type WorldRepo } from './types.js';

/**
 * Mark the project's wiki checkout (cloned from `wikiSource`) and choose the
 * agent's working folder, as world setup does for every task world — and a
 * ready image's builder for its world, so resource paths resolve to the same
 * places (wiki features/ready-images). A platform-owned companion must not
 * unexpectedly move agents out of the project's only development repository:
 * `root` stays the world boundary so the wiki remains accessible, and that
 * development checkout becomes the default cwd. Genuine multi-development-repo
 * projects keep the encompassing root as their working directory. Returns the
 * development checkouts.
 */
export function selectWorkdir(handle: WorldHandle, wikiSource: string | undefined): WorldRepo[] {
  if (wikiSource && handle.repos?.length) {
    const wiki = handle.repos.find((repo) => sameRepository(worldRepoSource(repo), wikiSource) || sameRepository(repo.repo, wikiSource));
    if (wiki) wiki.role = 'project-wiki';
  }
  const developmentRepos = worldRepos(handle).filter((repo) => repo.role !== 'project-wiki');
  if (developmentRepos.length === 1) handle.workdir = developmentRepos[0]!.root;
  return developmentRepos;
}
