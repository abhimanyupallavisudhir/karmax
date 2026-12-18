import type { GitHubAppService, GitHubRepositoryPermission } from './github-app.js';

type MergeRightsSource = Pick<GitHubAppService, 'activeUserAccountId' | 'repositoryPermission'>;

/** GitHub's own words for a rate limit, primary or secondary, on a 403. */
const RATE_LIMITED = /rate.?limit|secondary limit|abuse/i;

/** tavya's record that a person holds no GitHub authorization it can use: no
 * token, one GitHub rejected or let expire (github-app.ts refreshUserAccessToken),
 * a closed account, an account no longer linked. A refresh that merely failed
 * to complete (`refresh_request_failed`) is not one of these. */
const NO_USABLE_AUTHORIZATION = /\[(refresh_rejected|refresh_token_missing|refresh_token_expired)\]|Connect GitHub on your profile|account is closed|not connected to the delegated human/;

/** The HTTP status GitHub answered a failed REST call with, if it answered. */
function githubStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown; upstream?: unknown })?.status;
  if ((error as { upstream?: unknown })?.upstream === true && typeof status === 'number') return status;
  const said = (error instanceof Error ? error.message : String(error)).match(/\bGitHub API (\d{3})\b/)?.[1];
  return said ? Number(said) : undefined;
}

/**
 * Whether a failed permission check is GitHub saying no: the one place that
 * decides it, so no two checks of the same person can disagree (#1006).
 *
 * A refusal is an answer: a 4xx that is not a rate limit (404, 403 such as SSO
 * enforcement or an App without access, a 401 GitHub repeats after a forced
 * token refresh), or a person whose GitHub authorization is gone. Everything
 * else — 5xx, 429, a primary or secondary rate limit, a timeout, a dropped
 * connection, a token refresh that did not complete, any error GitHub did not
 * answer — means tavya could not find out, never that the person cannot merge.
 */
export function githubRefused(error: unknown): boolean {
  if (error instanceof GitHubUnreachableError) return false;
  const status = githubStatus(error);
  if (status !== undefined) return status >= 400 && status < 500 && status !== 408 && status !== 429
    && !(status === 403 && RATE_LIMITED.test(error instanceof Error ? error.message : String(error)));
  return NO_USABLE_AUTHORIZATION.test(error instanceof Error ? error.message : String(error));
}

/** GitHub could not be asked whether someone can merge: try again later,
 * never ask a person as if they could not. */
export class GitHubUnreachableError extends Error {
  /** Answered as 503 by the gateway (error-status.ts): try again. */
  readonly status = 503;
  constructor(readonly slug: string | undefined, readonly causeDetail: string) {
    super(`GitHub could not be reached to check merge access${slug ? ` for ${slug}` : ''} (${causeDetail}).`);
    this.name = 'GitHubUnreachableError';
  }

  static from(error: unknown, slug?: string): GitHubUnreachableError {
    if (error instanceof GitHubUnreachableError) return error;
    return new GitHubUnreachableError(slug, (error instanceof Error ? error.message : String(error)).slice(0, 300));
  }
}

/** A person's permission on one repository, as GitHub answers it: undefined
 * when GitHub refused (`githubRefused`), a `GitHubUnreachableError` when it
 * could not be asked. Every merge-rights check goes through here. */
export async function mergePermission(github: Pick<MergeRightsSource, 'repositoryPermission'>, userId: string, slug: string,
  accountId?: string): Promise<GitHubRepositoryPermission | undefined> {
  try {
    return await github.repositoryPermission(userId, slug, accountId);
  } catch (error) {
    if (githubRefused(error)) return undefined;
    throw GitHubUnreachableError.from(error, slug);
  }
}

/** Whether a person's connected GitHub account can merge into every one of
 * `slugs`. Advisory: GitHub is re-asked immediately before a real merge.
 * Throws `GitHubUnreachableError` when GitHub could not answer. */
export async function canMergeAll(github: MergeRightsSource, userId: string, slugs: string[], accountId?: string): Promise<boolean> {
  const account = accountId ?? (await github.activeUserAccountId(userId));
  if (!account || !slugs.length) return false;
  const permissions = await Promise.all(slugs.map((slug) => mergePermission(github, userId, slug, account)));
  return permissions.every((permission) => permission?.canMerge);
}

/** The people, in order, who can merge into every one of `slugs`: whom a
 * merge nobody else can authorize asks. Throws `GitHubUnreachableError` when
 * GitHub could not answer for someone: a partial list would name the wrong people. */
export async function mergeCapableUsers(github: MergeRightsSource, userIds: string[], slugs: string[]): Promise<string[]> {
  const capable: string[] = [];
  for (const userId of userIds) if (await canMergeAll(github, userId, slugs)) capable.push(userId);
  return capable;
}
