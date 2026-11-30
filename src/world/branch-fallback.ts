import type { BranchAdjustment } from '../domain/types.js';
import { validGitBranch } from '../util/git-ref.js';

/** Record the actual named branch, never leave an unresolved name attached to
 * a checkout that was created from some other commit. Distinct targets retain
 * their independent meaning. */
export function missingBaseAdjustment(repo: string, requestedBase: string, requestedTarget: string | undefined,
  base: string): BranchAdjustment {
  if (!validGitBranch(base) || base === 'HEAD')
    throw new Error(`Repository "${repo}" has no named fallback branch for missing base "${requestedBase}"`);
  const followsBase = !requestedTarget || requestedTarget === requestedBase;
  const target = followsBase ? base : requestedTarget;
  const warning = `repo "${repo}": ${followsBase ? 'Base and target branch' : 'Base branch'} changed to "${base}" because "${requestedBase}" did not exist`
    + (followsBase ? '.' : `; target remains "${target}".`);
  return { requestedBase, requestedTarget, base, target, warning };
}

/** A target nobody chose for this task (an inherited default) that the
 * repository lacks: it lands on the repository's own default branch instead.
 * Folds into the base's adjustment when there is one, so the checkout keeps one
 * record of the names it was asked for and did not have; `warning` is this
 * step's alone. */
export function missingTargetAdjustment(repo: string, base: string, requestedTarget: string, defaultBranch: string,
  previous?: BranchAdjustment): { adjustment: BranchAdjustment; warning: string } {
  if (!validGitBranch(defaultBranch) || defaultBranch === 'HEAD')
    throw new Error(`Repository "${repo}" has no named default branch for missing target "${requestedTarget}"`);
  const warning = `repo "${repo}": target branch changed to "${defaultBranch}", its default, because "${requestedTarget}" did not exist.`;
  return { warning, adjustment: { requestedBase: previous?.requestedBase ?? base, requestedTarget, base, target: defaultBranch,
    warning: previous ? `${previous.warning} ${warning}` : warning } };
}
