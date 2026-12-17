/**
 * GitHub pull requests — the optional integration output of the PR stage
 * (SPEC §5.2, wiki plans/PLAN-git-config §5 `remote: 'pr'`).
 *
 * Everything here speaks the REST API with a bearer token, deliberately *not*
 * the `gh` CLI: the token is already resolvable (user App authorization for
 * human work; installation/profile/host fallback for automation/compatibility),
 * and the API is the same call from a worktree world, a cloud world,
 * or the host — so PR behavior no longer depends on a binary being installed in
 * whatever environment happens to run the activity. Human work supplies a
 * refreshable GitHub App user token; installation/static tokens remain valid
 * for automation and compatibility callers.
 */

import { createHash } from 'node:crypto';
import type { TaskPullRequest, TaskView } from '../domain/types.js';
import { taskIdOfBranch, BRAND } from '../domain/brand.js';
import { githubFetch } from './github-http.js';
import { newPrBody, refreshedPrBody, tavyaOwnsPrBody, type PrDescription } from './pr-description.js';

export interface GithubPullRequest {
  number: number;
  nodeId?: string;
  url: string;
  state: 'open' | 'closed';
  merged: boolean;
  title?: string;
  /** Its description as GitHub has it now (read on a refresh, never stored). */
  body?: string;
  head?: string;
  headSha?: string;
  base?: string;
  mergeable?: boolean | null;
  mergeableState?: string;
  mergeCommitSha?: string;
}

export interface GithubMergeResult {
  merged: boolean;
  sha?: string;
  message: string;
  /** GitHub accepted the PR into its merge queue. */
  queued?: boolean;
}

export interface GithubRefUpdateResult {
  updated: boolean;
  message: string;
}

export interface GithubComparison {
  /** Commits `head` has that `base` lacks. */
  aheadBy: number;
  /** Commits `base` has that `head` lacks: above zero, `head` never saw base's tip. */
  behindBy: number;
  /** The commit GitHub resolved `base` to for this comparison. */
  baseSha?: string;
  /** Files `head` changed since it and `base` parted (GitHub lists at most
   * 300). Absent when GitHub could not build the diff. */
  files?: string[];
}

export interface GithubBranchUpdateResult {
  requested: boolean;
  headSha?: string;
  message: string;
}

export type GithubMergeMethod = 'merge' | 'squash' | 'rebase';
export type GithubPullRequestMergeable = 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
export type GithubPullRequestMergeState =
  'BEHIND' | 'BLOCKED' | 'CLEAN' | 'DIRTY' | 'DRAFT' | 'HAS_HOOKS' | 'UNKNOWN' | 'UNSTABLE';
export type GithubPullRequestReviewDecision = 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED';
export type GithubStatusCheckState = 'ERROR' | 'EXPECTED' | 'FAILURE' | 'PENDING' | 'SUCCESS';

const FAILED_CHECK_RUN_STATES = new Set([
  'ACTION_REQUIRED', 'CANCELLED', 'FAILURE', 'STALE', 'STARTUP_FAILURE', 'TIMED_OUT',
]);

/** GitHub can retain several CheckRuns for one `(App, context name)` on the
 * current PR rollup. This happens when Actions concurrency cancels one delivery
 * in favour of a newer equivalent delivery: the aggregate remains FAILURE even
 * after the newer run succeeds. Branch protection identifies a check context
 * by App + name too, so collapse only that exact identity and retain the newest
 * observation. Legacy StatusContexts are already provider-collapsed and remain
 * untouched. */
function effectiveCheckRollup(nodes: any[]): { nodes: any[]; collapsed: boolean } {
  const checks = new Map<string, { node: any; order: number[] }>();
  const statuses: any[] = [];
  let collapsed = false;
  for (const [index, node] of nodes.entries()) {
    if (node?.__typename !== 'CheckRun') {
      statuses.push(node);
      continue;
    }
    const name = String(node.name ?? 'GitHub check');
    const appId = String(node.checkSuite?.app?.id ?? '').trim();
    // Without an App identity, two equal names may belong to distinct check
    // providers. Preserve both rather than manufacturing a supersession.
    const identity = appId ? `${appId}\0${name}` : `unidentified\0${index}`;
    const runId = Number(String(node.detailsUrl ?? '').match(/\/actions\/runs\/(\d+)(?:\/|$)/)?.[1] ?? 0);
    const suiteCreatedAt = Date.parse(String(node.checkSuite?.createdAt ?? '')) || 0;
    const startedAt = Date.parse(String(node.startedAt ?? '')) || 0;
    const completedAt = Date.parse(String(node.completedAt ?? '')) || 0;
    const suiteDatabaseId = Number(node.checkSuite?.databaseId ?? 0) || 0;
    const databaseId = Number(node.databaseId ?? 0) || 0;
    // CheckSuite creation is the provider delivery order. CheckRun start time
    // then distinguishes a later rerun within a reused suite; numeric ids are
    // stable tie-breakers only.
    const order = [suiteCreatedAt || startedAt || completedAt, startedAt,
      suiteDatabaseId, databaseId, runId];
    const prior = checks.get(identity);
    if (!prior) {
      checks.set(identity, { node, order });
      continue;
    }
    collapsed = true;
    const firstDifference = order.findIndex((value, position) => value !== prior.order[position]);
    if (firstDifference >= 0 && order[firstDifference]! > (prior.order[firstDifference] ?? 0))
      checks.set(identity, { node, order });
  }
  return { nodes: [...checks.values()].map(({ node }) => node).concat(statuses), collapsed };
}

function derivedCheckState(nodes: any[]): GithubStatusCheckState {
  let pending = false;
  for (const node of nodes) {
    if (node?.__typename === 'CheckRun') {
      const status = String(node.status ?? '').toUpperCase();
      const conclusion = String(node.conclusion ?? '').toUpperCase();
      if (FAILED_CHECK_RUN_STATES.has(conclusion)) return 'FAILURE';
      if (status !== 'COMPLETED' || !conclusion) pending = true;
      continue;
    }
    if (node?.__typename === 'StatusContext') {
      const state = String(node.state ?? '').toUpperCase();
      if (state === 'ERROR' || state === 'FAILURE') return 'FAILURE';
      if (state === 'PENDING' || state === 'EXPECTED' || !state) pending = true;
    }
  }
  return pending ? 'PENDING' : 'SUCCESS';
}

/** One terminally failing context from GitHub's combined check rollup. Check
 * runs and legacy commit statuses have different schemas; this is the small,
 * provider-neutral packet the Do agent needs to identify and inspect the
 * failure without scraping an opaque merge error. */
export interface GithubFailedCheck {
  name: string;
  state: string;
  url?: string;
  detail?: string;
}

/** GitHub's live merge-policy observations. This intentionally does not reduce
 * branch rules, reviews, checks, and queue state to a local `ready` boolean. */
export interface GithubPullRequestReadiness {
  nodeId: string;
  url: string;
  state: GithubPullRequest['state'];
  draft: boolean;
  merged: boolean;
  headSha: string;
  /** Current target commit used to distinguish a repeated observation from a
   * genuinely newer integration conflict, and to let a landing watcher see the
   * target move. The live ref, not `baseRefOid`: GitHub leaves that at the
   * target as of the PR's last update. */
  baseSha?: string;
  mergeable: GithubPullRequestMergeable;
  mergeStateStatus: GithubPullRequestMergeState;
  reviewDecision?: GithubPullRequestReviewDecision;
  checks?: GithubStatusCheckState;
  /** The installed App predates CI-read permissions. `mergeStateStatus` remains
   * fail-closed, but pending and failed checks cannot be distinguished until the
   * installation owner approves the App's read-only Checks/Statuses upgrade. */
  checksUnavailable?: true;
  failedChecks?: GithubFailedCheck[];
  mergeQueueEntryId?: string;
  /** Most recent durable GitHub timeline record for removal from a native
   * merge queue. `beforeCommitSha` is the speculative merge-group commit whose
   * checks/policy produced that decision, not necessarily the PR head. */
  removedFromMergeQueue?: {
    createdAt: string;
    reason?: string;
    beforeCommitSha?: string;
  };
  autoMerge?: { enabledAt: string; mergeMethod: GithubMergeMethod };
  viewerCanEnableAutoMerge: boolean;
  viewerCanMergeAsAdmin: boolean;
}

export interface GithubAutoMergeResult {
  enabled: boolean;
  pullRequestId?: string;
  enabledAt?: string;
  mergeMethod?: GithubMergeMethod;
  message: string;
}

export interface GithubPrApiOptions {
  apiBase?: string;
  fetch?: typeof fetch;
  /** The person's GitHub account the requests act as, when not the App's. */
  actor?: GithubPrActor;
}

/** Who a pull request is opened as: what a 404 from GitHub is explained with. */
export interface GithubPrActor {
  userId: string;
  accountId?: string;
  login: string;
  /** Where to accept an invitation tavya could not accept for them. */
  invitationUrl?: string;
}

/** Preserve GitHub's HTTP classification across the integration boundary so
 * callers can distinguish re-auth/user action from a transient service error. */
export class GithubApiError extends Error {
  /** GitHub's own status: the gateway never answers its 401 as tavya's (error-status.ts). */
  readonly upstream = true;
  constructor(public readonly status: number, message: string,
    /** The `errors` GitHub listed with it, e.g. `{resource: 'Comparison', field: 'diff', code: 'not_available'}`. */
    public readonly errors: Array<{ resource?: string; field?: string; code?: string }> = []) {
    super(message);
    this.name = 'GithubApiError';
  }
}

/**
 * GitHub's refusal of a pull request that would contain nothing: 422 "No
 * commits between <base> and <head>". GitHub decides what a pull request
 * contains; a world's count of the branch's own commits can only overstate it
 * (its copy of the base may be older than GitHub's), never hide work. So this
 * refusal means there is nothing to propose: a skip, never a failure.
 */
export function refusedAsEmpty(error: unknown): boolean {
  return error instanceof GithubApiError && error.status === 422 && /no commits between/i.test(error.message);
}

/** What GitHub said of one item of its `errors`. Only some carry words. */
const githubErrorWords = (item: any): string =>
  typeof item === 'string' ? item : typeof item?.message === 'string' ? item.message : '';

/** An item without words, by what it names: `PullRequest base is invalid`. */
const githubErrorSubject = (item: any): string => typeof item?.code !== 'string' ? ''
  : `${[item.resource, item.field].filter((part) => typeof part === 'string' && part).join(' ') || 'request'} is ${item.code.replace(/_/g, ' ')}`;

/** A REST error as people read it: GitHub's message and its items' words, else
 * the start of the body. "Validation Failed" alone says nothing, so there an
 * item without words is named too (tavya-error 99f8e0d95f2fd5b1). */
async function githubApiError(response: Response): Promise<GithubApiError> {
  const text = await response.text();
  let body: any;
  try { body = JSON.parse(text); } catch { /* not JSON: an HTML error page, a proxy */ }
  const errors = Array.isArray(body?.errors) ? body.errors : [];
  const said = typeof body?.message === 'string'
    ? [body.message, ...errors.map((item: any) => githubErrorWords(item)
      || (/^validation failed$/i.test(body.message) ? githubErrorSubject(item) : '')).filter(Boolean)].join(': ')
    : text;
  return new GithubApiError(response.status, `GitHub API ${response.status}: ${said.slice(0, 300)}`,
    errors.filter((item: unknown) => item && typeof item === 'object'));
}

/** GitHub's REST compare refused because building the diff took too long. */
const diffUnavailable = (error: unknown): error is GithubApiError => error instanceof GithubApiError && error.status === 422
  && error.errors.some((item) => item.field === 'diff' && item.code === 'not_available');

/** A refreshable GitHub App user authorization. A forced resolution follows a
 * 401, which is safe to retry because GitHub rejected the request before
 * executing it. Static PAT/App-token callers retain the string form. */
export type GithubTokenProvider = (options?: { forceRefresh?: boolean }) => Promise<string>;

/** `owner/name` for a GitHub remote (ssh, https, or `git@`), else undefined. */
export function githubSlug(remote: string): string | undefined {
  const match = remote.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/i);
  return match?.[1];
}

/** GitHub's prefilled "Open a pull request" page for a branch of a fork. A
 * person can always open a pull request there, whatever tavya may do with the
 * upstream repository. The description is cut to keep the address a usable
 * length, still marked as tavya's so a later refresh may update it. */
export function upstreamPullRequestUrl(slug: string, input: { base: string; headRepository: string; head: string; title: string; description: PrDescription }): string {
  const [owner, name] = repositorySlug(input.headRepository).split('/');
  const ref = (value: string) => encodeURIComponent(value).replace(/%2F/g, '/');
  const range = `${ref(input.base)}...${owner}:${name}:${ref(input.head)}`;
  const query = new URLSearchParams({ quick_pull: '1', title: input.title, body: newPrBody(input.description, 3000) });
  return `https://github.com/${repositorySlug(slug)}/compare/${range}?${query}`;
}

/** The task a PR head belongs to (re-exported for existing importers). */
export { taskIdOfBranch };

function normalize(raw: any): GithubPullRequest {
  return {
    number: Number(raw.number),
    ...(raw.node_id ? { nodeId: String(raw.node_id) } : {}),
    url: String(raw.html_url ?? raw.url ?? ''),
    state: raw.state === 'closed' ? 'closed' : 'open',
    merged: Boolean(raw.merged ?? raw.merged_at),
    ...(raw.title ? { title: String(raw.title) } : {}),
    ...(typeof raw.body === 'string' ? { body: raw.body } : {}),
    ...(raw.head?.ref ? { head: String(raw.head.ref) } : {}),
    ...(raw.head?.sha ? { headSha: String(raw.head.sha) } : {}),
    ...(raw.base?.ref ? { base: String(raw.base.ref) } : {}),
    ...(Object.prototype.hasOwnProperty.call(raw, 'mergeable') ? { mergeable: raw.mergeable == null ? null : Boolean(raw.mergeable) } : {}),
    ...(raw.mergeable_state ? { mergeableState: String(raw.mergeable_state) } : {}),
    ...(raw.merge_commit_sha ? { mergeCommitSha: String(raw.merge_commit_sha) } : {}),
  };
}

export class GithubPrApi {
  private fetcher: typeof fetch;
  private apiBase: string;
  readonly actor?: GithubPrActor;

  constructor(private token: string | GithubTokenProvider, options: GithubPrApiOptions = {}) {
    this.fetcher = githubFetch(options.fetch);
    this.apiBase = (options.apiBase ?? 'https://api.github.com').replace(/\/$/, '');
    if (options.actor) this.actor = options.actor;
  }

  /** The merge method closest to a merge commit that the repository allows. */
  async mergeMethod(slug: string): Promise<'merge' | 'squash' | 'rebase'> {
    const value = await this.request<any>(`/repos/${repositorySlug(slug)}`);
    return value?.allow_merge_commit !== false ? 'merge' : value?.allow_squash_merge !== false ? 'squash' : 'rebase';
  }

  /** Whether GitHub says the repository is private. Anything else — public,
   * internal, or no answer — is treated as readable by people the task's
   * conversation is not for. */
  async isPrivate(slug: string): Promise<boolean> {
    try { return (await this.request<any>(`/repos/${repositorySlug(slug)}`))?.private === true; }
    catch { return false; }
  }

  async get(slug: string, number: number): Promise<GithubPullRequest> {
    return normalize(await this.request(`/repos/${repositorySlug(slug)}/pulls/${number}`));
  }

  /** The open-or-closed PR for a head branch, if any: in the same repository,
   * or in the fork `headOwner` owns. */
  async findByHead(slug: string, branch: string, headOwner?: string): Promise<GithubPullRequest | undefined> {
    const owner = headOwner ?? slug.split('/')[0];
    const found = await this.request<any[]>(
      `/repos/${repositorySlug(slug)}/pulls?state=all&per_page=1&head=${encodeURIComponent(`${owner}:${branch}`)}`);
    return found?.length ? normalize(found[0]) : undefined;
  }

  /**
   * The idempotent primitive the PR stage needs: one PR per task branch, whose
   * title and description track the task. A retried stage (or a follow-up that
   * reopened Do) must update that PR, never fail on GitHub's "already exists"
   * 422 and never open a second one. The description is tavya's own section of
   * the body (pr-description.ts): `bodyKept` says someone else's text stood.
   */
  async openOrUpdate(slug: string, input: { head: string; base: string; title: string; description: PrDescription; headOwner?: string }):
  Promise<{ pr: GithubPullRequest; created: boolean; bodyKept?: true }> {
    const existing = await this.findByHead(slug, input.head, input.headOwner);
    const head = input.headOwner ? `${input.headOwner}:${input.head}` : input.head;
    let reopenRefused = false;
    if (existing?.merged) {
      const comparison = await this.comparison(slug, input.base, head);
      if (comparison.ahead_by === 0) return { pr: existing, created: false };
      if (!Number.isSafeInteger(comparison.ahead_by) || comparison.ahead_by < 0)
        throw new Error('GitHub did not report whether the branch contains new commits');
    } else if (existing) {
      let current = existing;
      // A PR closed without merging is reopened: the task is live again. GitHub
      // refuses a base change on a closed PR (task 387), so reopen on its own
      // first. If GitHub cannot reopen it (a recreated or force-pushed head), open
      // anew; any other failure is retried rather than duplicating the PR.
      if (existing.state === 'closed') {
        try { current = await this.update(slug, existing.number, { state: 'open' }); }
        catch (error) {
          if (!(error instanceof GithubApiError) || error.status !== 422) throw error;
          reopenRefused = true;
        }
      }
      if (!reopenRefused) {
        const body = refreshedPrBody(current.body ?? existing.body, input.description);
        const pr = await this.update(slug, existing.number, {
          title: input.title, ...(body !== undefined ? { body } : {}), ...(current.state === 'open' ? { base: input.base } : {}),
        });
        return { pr, created: false, ...(body === undefined && !tavyaOwnsPrBody(current.body ?? existing.body) ? { bodyKept: true as const } : {}) };
      }
    }
    try {
      return { pr: normalize(await this.request(`/repos/${repositorySlug(slug)}/pulls`, {
        method: 'POST',
        body: JSON.stringify({ title: input.title, body: newPrBody(input.description), head, base: input.base }),
      })), created: true };
    } catch (error) {
      // Lost a race (or GitHub indexed the head late) — adopt the existing PR.
      const raced = reopenRefused ? undefined : await this.findByHead(slug, input.head, input.headOwner).catch(() => undefined);
      if (!raced || raced.state !== 'open' || raced.merged) throw error;
      return { pr: raced, created: false };
    }
  }

  async update(slug: string, number: number,
    patch: { title?: string; body?: string; base?: string; state?: 'open' | 'closed' }): Promise<GithubPullRequest> {
    return normalize(await this.request(`/repos/${repositorySlug(slug)}/pulls/${number}`, {
      method: 'PATCH', body: JSON.stringify(patch),
    }));
  }

  async comment(slug: string, number: number, body: string): Promise<void> {
    await this.request(`/repos/${repositorySlug(slug)}/issues/${number}/comments`, { method: 'POST', body: JSON.stringify({ body }) });
  }

  /** Recover the provider-side receipt even when POST succeeded but its reply was lost. */
  async commentOnce(slug: string, number: number, body: string, key: string): Promise<void> {
    const marker = `<!-- karmax-comment:${createHash('sha256').update(key).digest('hex')} -->`;
    for (let page = 1; page <= 100; page++) {
      const comments = await this.request<Array<{ body?: string }>>(
        `/repos/${repositorySlug(slug)}/issues/${number}/comments?per_page=100&page=${page}`);
      if (comments.some(comment => comment.body?.includes(marker))) return;
      if (comments.length < 100) {
        await this.comment(slug, number, `${body}\n\n${marker}`);
        return;
      }
    }
    throw new Error('cannot verify comment receipt within the pull request comment limit');
  }

  /** How `head` relates to `base`. A branch `base` is compared at its live
   * tip, which the PR's own base commit may not yet reflect. */
  async compare(slug: string, base: string, head: string): Promise<GithubComparison> {
    const value = await this.comparison(slug, base, head);
    const aheadBy = Number(value?.ahead_by);
    const behindBy = Number(value?.behind_by);
    if (!Number.isSafeInteger(aheadBy) || aheadBy < 0 || !Number.isSafeInteger(behindBy) || behindBy < 0)
      throw new Error(`GitHub did not report how ${head} relates to ${base}`);
    const files = Array.isArray(value?.files)
      ? value.files.map((file) => String(file?.filename ?? '')).filter(Boolean) : undefined;
    return { aheadBy, behindBy, ...(value?.base_commit?.sha ? { baseSha: String(value.base_commit.sha) } : {}),
      ...(files ? { files } : {}) };
  }

  /** GitHub's REST comparison of `head` with `base`. That endpoint also builds
   * the diff, and refuses when it takes too long (pramana#149: a data release);
   * then the counts come from GraphQL, which builds none. Its `ref.compare`
   * needs `base` to be a branch, so a SHA base still fails, as a plain error
   * (a GitHub hiccup to retry, not a pull request for a person to fix). */
  private async comparison(slug: string, base: string, head: string):
  Promise<{ ahead_by: number; behind_by: number; base_commit?: { sha?: string }; files?: Array<{ filename?: string }> }> {
    try {
      return await this.request(`/repos/${repositorySlug(slug)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`);
    } catch (error) {
      if (!diffUnavailable(error)) throw error;
      const [owner, name] = repositorySlug(slug).split('/');
      const value = await this.graphql<any>(
        'query($owner:String!,$name:String!,$base:String!,$head:String!){ repository(owner:$owner,name:$name){ '
        + 'ref(qualifiedName:$base){ target{ oid } compare(headRef:$head){ aheadBy behindBy } } } }',
        { owner, name, base, head },
      ).catch(() => undefined);
      const ref = value?.data?.repository?.ref;
      if (!ref?.compare) throw new Error(`GitHub could not compare ${head} with ${base}: ${error.message.replace(/^GitHub API \d+: /, '')}`);
      return { ahead_by: ref.compare.aheadBy, behind_by: ref.compare.behindBy,
        ...(ref.target?.oid ? { base_commit: { sha: String(ref.target.oid) } } : {}) };
    }
  }

  /** Mirror an explicit krmax Human-confirm decision into GitHub's native PR
   * review record. GitHub may reject self-approval or an already-settled review;
   * callers treat that as non-fatal and let repository policy decide at merge. */
  async approve(slug: string, number: number, headSha: string, body: string): Promise<void> {
    await this.request(`/repos/${repositorySlug(slug)}/pulls/${number}/reviews`, {
      method: 'POST', body: JSON.stringify({ commit_id: headSha, event: 'APPROVE', body }),
    });
  }

  /** Historical direct-merge primitive. It binds the head SHA but GitHub's API
   * exposes no expected base SHA, so current landing first uses a native queue
   * and otherwise advances the exact validated head with force:false. */
  async merge(slug: string, number: number, headSha: string,
    mergeMethod: GithubMergeMethod = 'merge'): Promise<GithubMergeResult> {
    const value = await this.request<any>(`/repos/${repositorySlug(slug)}/pulls/${number}/merge`, {
      method: 'PUT',
      body: JSON.stringify({ sha: headSha, merge_method: mergeMethod }),
    }, [405, 409, 422]);
    return {
      merged: Boolean(value?.merged),
      ...(value?.sha ? { sha: String(value.sha) } : {}),
      message: String(value?.message ?? (value?.merged ? 'Pull request merged' : 'GitHub did not merge the pull request')),
    };
  }

  /** Repositories configured with GitHub merge queues reject the direct REST
   * merge. Enqueue the same PR through GraphQL; a mutation error simply means
   * this repository is not queue-enabled (or its current policy is unmet). */
  async enqueue(nodeId: string, headSha?: string): Promise<GithubMergeResult> {
    const value = await this.graphql<any>(
      'mutation($input:EnqueuePullRequestInput!){ enqueuePullRequest(input:$input){ mergeQueueEntry{ id } } }',
      { input: { pullRequestId: nodeId, ...(headSha ? { expectedHeadOid: headSha } : {}) } },
    );
    return {
      merged: false,
      queued: Boolean(value?.data?.enqueuePullRequest?.mergeQueueEntry?.id),
      message: value?.errors?.[0]?.message
        ? String(value.errors[0].message)
        : value?.data?.enqueuePullRequest?.mergeQueueEntry?.id
          ? 'Pull request queued for merge'
          : 'GitHub did not queue the pull request',
    };
  }

  /** Best-effort saga cleanup when a sibling PR fails after this participant
   * was already handed to GitHub.  A race may have merged it already; callers
   * therefore treat a refusal as an observed partial landing, never as rollback. */
  async dequeue(nodeId: string): Promise<{ withdrawn: boolean; message: string }> {
    const value = await this.graphql<any>(
      'mutation($input:DequeuePullRequestInput!){ dequeuePullRequest(input:$input){ mergeQueueEntry{ id } } }',
      { input: { pullRequestId: nodeId } },
    );
    const message = value?.errors?.[0]?.message
      ? String(value.errors[0].message)
      : 'Pull request removed from the merge queue';
    return { withdrawn: !value?.errors?.length, message };
  }

  /** Takes a pull request out of draft (GraphQL markPullRequestReadyForReview).
   * An App needs Pull requests: Read and write on the repository; GitHub says
   * "Resource not accessible by integration" (FORBIDDEN) without it. */
  async markReadyForReview(nodeId: string): Promise<{ ready: boolean; message: string; forbidden?: boolean }> {
    const value = await this.graphql<any>(
      'mutation($input:MarkPullRequestReadyForReviewInput!){ markPullRequestReadyForReview(input:$input){ pullRequest{ id isDraft } } }',
      { input: { pullRequestId: nodeId } },
    );
    const error = value?.errors?.[0];
    if (error) return { ready: false, message: String(error.message ?? 'GitHub did not mark it ready'),
      ...(error.type === 'FORBIDDEN' || /not accessible by integration|permission/i.test(String(error.message)) ? { forbidden: true } : {}) };
    const draft = value?.data?.markPullRequestReadyForReview?.pullRequest?.isDraft;
    return draft === false ? { ready: true, message: 'Marked ready for review' }
      : { ready: false, message: 'GitHub did not mark it ready' };
  }

  async disableAutoMerge(nodeId: string): Promise<{ withdrawn: boolean; message: string }> {
    const value = await this.graphql<any>(
      'mutation($input:DisablePullRequestAutoMergeInput!){ disablePullRequestAutoMerge(input:$input){ pullRequest{ id autoMergeRequest{ enabledAt } } } }',
      { input: { pullRequestId: nodeId } },
    );
    const message = value?.errors?.[0]?.message
      ? String(value.errors[0].message)
      : 'Pull request auto-merge disabled';
    return { withdrawn: !value?.errors?.length, message };
  }

  /** Atomically advance a target ref to the exact candidate that CI inspected.
   * `force:false` is the compare-and-swap property we need: if the target moved
   * beyond a commit contained in `headSha`, GitHub rejects the non-fast-forward
   * update instead of manufacturing a different, unvalidated merge result. */
  async fastForwardTarget(slug: string, target: string, headSha: string): Promise<GithubRefUpdateResult> {
    const value = await this.request<any>(
      `/repos/${repositorySlug(slug)}/git/refs/heads/${target.split('/').map(encodeURIComponent).join('/')}`,
      { method: 'PATCH', body: JSON.stringify({ sha: headSha, force: false }) },
      [409, 422],
    );
    return {
      updated: Boolean(value?.ref && value?.object?.sha === headSha),
      message: String(value?.message ?? (value?.ref ? 'Target advanced to the validated pull-request head' : 'GitHub did not advance the target ref')),
    };
  }

  /** Inspect the PR state GitHub uses when deciding whether and how it may
   * merge, including reviews, checks, queue state, and viewer capabilities. */
  async readiness(slug: string, number: number): Promise<GithubPullRequestReadiness> {
    const [owner, name, ...extra] = repositorySlug(slug).split('/');
    if (!owner || !name || extra.length) throw new Error(`Invalid GitHub repository slug: ${slug}`);
    const query = (checkLevel: 'details' | 'aggregate' | 'none') => `query PullRequestReadiness($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          id url state isDraft merged headRefOid baseRefOid baseRef { target { oid } } mergeable mergeStateStatus reviewDecision
          ${checkLevel === 'none' ? '' : `statusCheckRollup {
            state
            ${checkLevel === 'details' ? `contexts(first: 50) {
              pageInfo { hasNextPage }
              nodes {
                __typename
                ... on CheckRun {
                  databaseId name status conclusion detailsUrl startedAt completedAt
                  checkSuite { databaseId createdAt app { id } }
                }
                ... on StatusContext { context state targetUrl description }
              }
            }` : ''}
          }`}
          mergeQueueEntry { id }
          timelineItems(last: 10, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) {
            nodes {
              ... on RemovedFromMergeQueueEvent {
                createdAt reason beforeCommit { oid }
              }
            }
          }
          autoMergeRequest { enabledAt mergeMethod }
          viewerCanEnableAutoMerge viewerCanMergeAsAdmin
        }
      }
    }`;
    let value = await this.graphql<any>(query('details'), { owner, name, number });
    const firstError = value?.errors?.map((error: any) => String(error?.message ?? '')).join('; ') ?? '';
    // Some GitHub App installations can read the aggregate status rollup but
    // not enumerate CheckRun nodes. GitHub rejects the whole GraphQL response in
    // that case, so retry the same readiness query without optional details.
    // The gate still gets exact PENDING/FAILURE/SUCCESS state and never treats a
    // permission error as green; only names/URLs are omitted.
    if (value?.errors?.length && /resource not accessible by integration/i.test(firstError)) {
      value = await this.graphql<any>(query('aggregate'), { owner, name, number });
    }
    let checksUnavailable = false;
    const aggregateError = value?.errors?.map((error: any) => String(error?.message ?? '')).join('; ') ?? '';
    // Apps created before CI inspection was part of landing have neither the
    // Checks nor Commit-status repository permission. The rollup field itself is
    // then forbidden. Fetch the remaining policy state for diagnosis, but mark
    // CI unavailable so exact landing waits fail-closed for the installation
    // owner to approve the read-only upgrade.
    if (value?.errors?.length && /resource not accessible by integration/i.test(aggregateError)) {
      value = await this.graphql<any>(query('none'), { owner, name, number });
      checksUnavailable = true;
    }
    if (value?.errors?.length) {
      const message = value.errors.map((error: any) => String(error?.message ?? 'Unknown error')).join('; ');
      const kinds = value.errors.map((error: any) => String(error?.type ?? error?.extensions?.type ?? '').toUpperCase());
      const status = /rate.?limit|secondary limit|abuse/i.test(message)
        ? 429
        : kinds.some((kind: string) => kind === 'FORBIDDEN' || kind === 'UNAUTHORIZED')
          ? 403
          : kinds.some((kind: string) => kind === 'NOT_FOUND')
            ? 404
            : 502;
      throw new GithubApiError(status, `GitHub GraphQL: ${message.slice(0, 300)}`);
    }
    const raw = value?.data?.repository?.pullRequest;
    if (!raw) throw new GithubApiError(404, `GitHub pull request ${slug}#${number} was not found`);
    const rollupNodes = raw.statusCheckRollup?.contexts?.nodes ?? [];
    const effectiveRollup = effectiveCheckRollup(rollupNodes);
    const completeRollup = raw.statusCheckRollup?.contexts?.pageInfo?.hasNextPage !== true;
    const effectiveCheckState = effectiveRollup.collapsed
      && completeRollup
      && raw.statusCheckRollup?.state === 'FAILURE'
      ? derivedCheckState(effectiveRollup.nodes)
      : raw.statusCheckRollup?.state;
    const failedCheckCandidates = (completeRollup ? effectiveRollup.nodes : rollupNodes).flatMap((node: any) => {
      if (node?.__typename === 'CheckRun') {
        const state = String(node.conclusion ?? node.status ?? 'UNKNOWN');
        if (!FAILED_CHECK_RUN_STATES.has(state)) return [];
        return [{
          name: String(node.name ?? 'GitHub check'), state,
          ...(node.databaseId ? { databaseId: Number(node.databaseId) } : {}),
          ...(node.detailsUrl ? { url: String(node.detailsUrl) } : {}),
        }];
      }
      if (node?.__typename === 'StatusContext') {
        const state = String(node.state ?? 'UNKNOWN');
        if (!['ERROR', 'FAILURE'].includes(state)) return [];
        return [{
          name: String(node.context ?? 'GitHub status'), state,
          ...(node.targetUrl ? { url: String(node.targetUrl) } : {}),
          ...(node.description ? { detail: String(node.description).slice(0, 1200) } : {}),
        }];
      }
      return [];
    }) as Array<GithubFailedCheck & { databaseId?: number }>;
    const failedChecks = await this.enrichFailedChecks(slug, failedCheckCandidates);
    const removed = (raw.timelineItems?.nodes ?? []).filter(Boolean).at(-1);
    const baseSha = raw.baseRef?.target?.oid ?? raw.baseRefOid;
    return {
      nodeId: String(raw.id),
      url: String(raw.url),
      state: raw.state === 'OPEN' ? 'open' : 'closed',
      draft: Boolean(raw.isDraft),
      merged: Boolean(raw.merged),
      headSha: String(raw.headRefOid),
      ...(baseSha ? { baseSha: String(baseSha) } : {}),
      mergeable: raw.mergeable as GithubPullRequestMergeable,
      mergeStateStatus: raw.mergeStateStatus as GithubPullRequestMergeState,
      ...(raw.reviewDecision ? { reviewDecision: raw.reviewDecision as GithubPullRequestReviewDecision } : {}),
      ...(effectiveCheckState ? { checks: effectiveCheckState as GithubStatusCheckState } : {}),
      ...(checksUnavailable ? { checksUnavailable: true as const } : {}),
      ...(failedChecks.length ? { failedChecks } : {}),
      ...(raw.mergeQueueEntry?.id ? { mergeQueueEntryId: String(raw.mergeQueueEntry.id) } : {}),
      ...(removed?.createdAt ? { removedFromMergeQueue: {
        createdAt: String(removed.createdAt),
        ...(removed.reason ? { reason: String(removed.reason) } : {}),
        ...(removed.beforeCommit?.oid ? { beforeCommitSha: String(removed.beforeCommit.oid) } : {}),
      } } : {}),
      ...(raw.autoMergeRequest ? { autoMerge: { enabledAt: String(raw.autoMergeRequest.enabledAt),
        mergeMethod: String(raw.autoMergeRequest.mergeMethod).toLowerCase() as GithubMergeMethod } } : {}),
      viewerCanEnableAutoMerge: Boolean(raw.viewerCanEnableAutoMerge),
      viewerCanMergeAsAdmin: Boolean(raw.viewerCanMergeAsAdmin),
    };
  }

  /** Failed checks for an arbitrary commit, including a temporary merge-group
   * commit that is no longer reachable through the PR head after queue
   * ejection. Both Checks and legacy commit-status providers are represented. */
  async failedChecksForRef(slug: string, ref: string): Promise<GithubFailedCheck[]> {
    const encoded = encodeURIComponent(ref);
    const [runs, combined] = await Promise.all([
      this.request<any>(`/repos/${repositorySlug(slug)}/commits/${encoded}/check-runs?per_page=100&filter=latest`)
        .catch(() => undefined),
      this.request<any>(`/repos/${repositorySlug(slug)}/commits/${encoded}/status?per_page=100`)
        .catch(() => undefined),
    ]);
    const candidates: Array<GithubFailedCheck & { databaseId?: number }> = [];
    for (const run of runs?.check_runs ?? []) {
      const state = String(run?.conclusion ?? run?.status ?? 'UNKNOWN').toUpperCase();
      if (!FAILED_CHECK_RUN_STATES.has(state)) continue;
      candidates.push({
        name: String(run?.name ?? 'GitHub check'), state,
        ...(run?.id ? { databaseId: Number(run.id) } : {}),
        ...(run?.details_url ? { url: String(run.details_url) } : {}),
      });
    }
    for (const status of combined?.statuses ?? []) {
      const state = String(status?.state ?? 'UNKNOWN').toUpperCase();
      if (!['ERROR', 'FAILURE'].includes(state)) continue;
      candidates.push({
        name: String(status?.context ?? 'GitHub status'), state,
        ...(status?.target_url ? { url: String(status.target_url) } : {}),
        ...(status?.description ? { detail: String(status.description).slice(0, 1200) } : {}),
      });
    }
    return this.enrichFailedChecks(slug, candidates);
  }

  /** CheckRun summary/text fields are permission-sensitive in GraphQL. Fetch
   * them and the concrete file annotations separately so a Do agent receives
   * the complete provider diagnostic whenever GitHub makes it available. */
  private async enrichFailedChecks(slug: string,
    candidates: Array<GithubFailedCheck & { databaseId?: number }>): Promise<GithubFailedCheck[]> {
    for (const check of candidates) {
      if (!check.databaseId) continue;
      const run = await this.request<any>(`/repos/${repositorySlug(slug)}/check-runs/${check.databaseId}`)
        .catch(() => undefined);
      const output = run?.output
        ? [run.output.title, run.output.summary, run.output.text]
          .map((value) => typeof value === 'string' ? value.trim() : '')
          .filter(Boolean).join('\n')
        : '';
      const annotations = await this.request<any[]>(
        `/repos/${repositorySlug(slug)}/check-runs/${check.databaseId}/annotations?per_page=100`,
      ).catch(() => undefined);
      const rendered = (Array.isArray(annotations) ? annotations : []).map((annotation) => {
        const location = annotation.path
          ? `${annotation.path}${annotation.start_line ? `:${annotation.start_line}` : ''}`
          : undefined;
        const message = [annotation.title, annotation.message, annotation.raw_details]
          .map((value) => typeof value === 'string' ? value.trim() : '').filter(Boolean).join(' — ');
        return `${location ? `${location}: ` : ''}${message || annotation.annotation_level || 'check annotation'}`;
      }).join('\n');
      const detail = [check.detail, output, rendered].filter(Boolean).join('\n').slice(0, 24_000);
      if (detail) check.detail = detail;
    }
    return candidates.map(({ databaseId: _databaseId, ...check }) => check);
  }

  /** Enable GitHub auto-merge only while the PR still points at `headSha`. */
  async enableAutoMerge(nodeId: string, headSha: string,
    mergeMethod: GithubMergeMethod = 'merge'): Promise<GithubAutoMergeResult> {
    const value = await this.graphql<any>(`mutation EnablePullRequestAutoMerge($input: EnablePullRequestAutoMergeInput!) {
      enablePullRequestAutoMerge(input: $input) {
        pullRequest { id autoMergeRequest { enabledAt mergeMethod } }
      }
    }`, { input: { pullRequestId: nodeId, expectedHeadOid: headSha, mergeMethod: mergeMethod.toUpperCase() } });
    const raw = value?.data?.enablePullRequestAutoMerge?.pullRequest;
    const request = raw?.autoMergeRequest;
    return {
      enabled: Boolean(request),
      ...(raw?.id ? { pullRequestId: String(raw.id) } : {}),
      ...(request?.enabledAt ? { enabledAt: String(request.enabledAt) } : {}),
      ...(request?.mergeMethod ? { mergeMethod: String(request.mergeMethod).toLowerCase() as GithubMergeMethod } : {}),
      message: value?.errors?.[0]?.message
        ? String(value.errors[0].message)
        : request ? 'Pull request auto-merge enabled' : 'GitHub did not enable pull request auto-merge',
    };
  }

  /** Ask GitHub to merge the current base into a merely-behind PR branch. This
   * is mechanical and expected-head guarded: a real conflict is returned to the
   * caller, while a racing writer gets a 422 rather than being overwritten. */
  async updateBranch(slug: string, number: number, expectedHeadSha: string): Promise<GithubBranchUpdateResult> {
    const value = await this.request<any>(`/repos/${repositorySlug(slug)}/pulls/${number}/update-branch`, {
      method: 'PUT', body: JSON.stringify({ expected_head_sha: expectedHeadSha }),
    }, [422]);
    const message = String(value?.message ?? 'GitHub accepted the pull-request branch update');
    if (/conflict|expected head|head sha|not mergeable|cannot be updated/i.test(message))
      return { requested: false, message };

    // The endpoint is asynchronous. Usually the ref moves immediately; waiting
    // briefly here lets the activity return the new reviewed identity instead of
    // misclassifying GitHub's own update as an external branch replacement on
    // the next reconciliation pass.
    for (let attempt = 0; attempt < 20; attempt++) {
      const current = await this.get(slug, number);
      if (current.headSha && current.headSha !== expectedHeadSha)
        return { requested: true, headSha: current.headSha, message };
      if (attempt < 19) await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return { requested: true, message };
  }

  private async graphql<T = any>(query: string, variables: Record<string, unknown>): Promise<T> {
    return this.request<T>('/graphql', { method: 'POST', body: JSON.stringify({ query, variables }) });
  }

  private async request<T = any>(pathname: string, init: RequestInit = {}, accepted: number[] = []): Promise<T> {
    const send = async (forceRefresh = false) => {
      const token = typeof this.token === 'function'
        ? await this.token(forceRefresh ? { forceRefresh: true } : undefined)
        : this.token;
      return this.fetcher(`${this.apiBase}${pathname}`, { ...init, headers: {
        accept: 'application/vnd.github+json', authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28', 'content-type': 'application/json',
        'user-agent': BRAND, ...(init.headers ?? {}),
      } });
    };
    let response = await send();
    if (response.status === 401 && typeof this.token === 'function') response = await send(true);
    if (!response.ok && !accepted.includes(response.status))
      throw await githubApiError(response);
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }
}

/** A karmax event minted from a GitHub PR webhook delivery, correlated to the
 *  task whose branch the PR heads (SPEC §5.4 — the dispatcher's GitHub feed). */
export interface GithubPrWebhookEvent {
  taskId: string;
  type: string;
  payload: Record<string, unknown>;
}

/** Semantic idempotency key for webhook observations GitHub commonly delivers
 * more than once under different delivery ids. Only head-bound synchronize and
 * completed-check observations are coalesced; lifecycle transitions remain an
 * ordered event stream. */
export function githubPrWebhookObservationKey(event: GithubPrWebhookEvent): string | undefined {
  const payload = event.payload;
  const repo = String(payload.repo ?? '').toLowerCase();
  const headSha = String(payload.headSha ?? '').toLowerCase();
  if (!repo || !headSha) return undefined;
  if (event.type === 'github.pr.synchronize')
    return `${event.taskId}:${repo}#${Number(payload.number)}:${headSha}:synchronize`;
  if (event.type === 'github.check.completed')
    return `${event.taskId}:${repo}#${Number(payload.number ?? 0)}:${headSha}:check-run:${Number(payload.checkId ?? 0)}:${String(payload.name ?? '').toLowerCase()}:${String(payload.url ?? '')}:${String(payload.conclusion ?? '').toLowerCase()}`;
  return undefined;
}

/**
 * Apply GitHub's latest PR state to every projection of that PR in a task view.
 * Workflow snapshots are otherwise frozen once an execution ends, even though
 * the pull request can still be merged, closed, or reopened directly on GitHub.
 * A merge is immutable, so a delayed older delivery may never regress it.
 */
export function reconcilePullRequestView(
  view: TaskView,
  payload: Record<string, unknown>,
): TaskView {
  const slug = typeof payload.repo === 'string' ? payload.repo.toLowerCase() : '';
  const number = Number(payload.number);
  const state = payload.state === 'open' || payload.state === 'closed' ? payload.state : undefined;
  const merged = payload.merged === true;
  if (!slug || !Number.isInteger(number) || !state) return view;

  let changed = false;
  const reconcile = (pr: TaskPullRequest | undefined): TaskPullRequest | undefined => {
    if (!pr || pr.slug.toLowerCase() !== slug || pr.number !== number) return pr;
    const nextMerged = Boolean(pr.merged) || merged;
    const nextState = nextMerged ? 'closed' as const : state;
    if (pr.state === nextState && Boolean(pr.merged) === nextMerged) return pr;
    changed = true;
    return { ...pr, state: nextState, merged: nextMerged };
  };

  const pr = reconcile(view.pr);
  const prs = view.prs?.map((candidate) => reconcile(candidate)!);
  const checkouts = view.checkouts?.map((checkout) => {
    const next = reconcile(checkout.pr);
    return next === checkout.pr ? checkout : { ...checkout, pr: next };
  });
  return changed ? { ...view, pr, prs, checkouts } : view;
}

/**
 * Apply the PR states `source` records to the same PRs in `view` (WF-32).
 * `mergedOnly` carries just merges, which are immutable, for when `source`
 * may be older than `view`: a workflow never sees a webhook's reconciliation,
 * so its next publication would otherwise report a merged PR open again.
 */
export function withPullRequestStates(view: TaskView, source: TaskView | undefined, options: { mergedOnly?: boolean } = {}): TaskView {
  const known = source ? [source.pr, ...(source.prs ?? []), ...(source.checkouts ?? []).map((checkout) => checkout.pr)] : [];
  return known.reduce((next, pr) => !pr || (options.mergedOnly && !pr.merged) ? next
    : reconcilePullRequestView(next, { repo: pr.slug, number: pr.number, state: pr.state, merged: pr.merged === true }), view);
}

/**
 * Normalize a `pull_request` / `pull_request_review` delivery into the karmax
 * event a trigger can match (`github.pr.merged`, `github.pr.closed`,
 * `github.pr.review`, …). Only PRs whose head is a karmax task branch produce
 * events: those are the ones that belong to a task's timeline.
 */
export function pullRequestWebhookEvent(event: string, payload: any): GithubPrWebhookEvent | undefined {
  const repositoryId = payload?.repository?.id;
  if (!repositoryId) return undefined;
  if (event === 'check_run') {
    const heads = payload?.check_run?.pull_requests;
    if (!Array.isArray(heads) || !heads.length || heads.some((pr: any) =>
      pr.head?.repo?.id !== repositoryId || pr.head?.ref !== payload.check_run.check_suite?.head_branch)) return undefined;
    const taskId = taskIdOfBranch(payload?.check_run?.check_suite?.head_branch);
    if (!taskId || payload?.action !== 'completed') return undefined;
    const run = payload.check_run;
    return { taskId, type: 'github.check.completed', payload: {
      name: String(run.name ?? 'GitHub check'),
      ...(run.id ? { checkId: Number(run.id) } : {}),
      conclusion: String(run.conclusion ?? ''),
      status: String(run.status ?? ''),
      branch: String(run.check_suite.head_branch),
      ...(run.check_suite?.head_sha ? { headSha: String(run.check_suite.head_sha) } : {}),
      ...(run.pull_requests?.[0]?.number ? { number: Number(run.pull_requests[0].number) } : {}),
      ...(run.details_url ? { url: String(run.details_url) } : {}),
      ...(payload?.repository?.full_name ? { repo: String(payload.repository.full_name) } : {}),
    } };
  }
  const pr = payload?.pull_request;
  const taskId = taskIdOfBranch(pr?.head?.ref);
  if (!taskId || pr.head?.repo?.id !== repositoryId) return undefined;
  const base = {
    number: Number(pr.number),
    url: String(pr.html_url ?? ''),
    repo: String(payload?.repository?.full_name ?? ''),
    branch: String(pr.head.ref),
    target: String(pr.base?.ref ?? ''),
    state: pr.state === 'closed' ? 'closed' : 'open',
    merged: Boolean(pr.merged ?? pr.merged_at),
    ...(pr.head?.sha ? { headSha: String(pr.head.sha) } : {}),
    ...(pr.title ? { title: String(pr.title) } : {}),
  };
  if (event === 'pull_request') {
    // "merged" is an action in karmax's vocabulary even though GitHub folds it
    // into `closed` — it is the outcome triggers actually care about.
    const action = payload.action === 'closed' && base.merged ? 'merged' : String(payload.action ?? '');
    if (!action) return undefined;
    return { taskId, type: `github.pr.${action}`, payload: { ...base, action } };
  }
  if (event === 'pull_request_review') {
    if (!['OWNER', 'MEMBER', 'COLLABORATOR'].includes(payload?.review?.author_association)) return undefined;
    const review = String(payload?.review?.state ?? '').toLowerCase();
    if (!review) return undefined;
    return { taskId, type: 'github.pr.review', payload: { ...base, review,
      ...(payload.review?.user?.login ? { reviewer: String(payload.review.user.login) } : {}) } };
  }
  return undefined;
}

function repositorySlug(slug: string): string {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(slug)
    || slug.split('/').some((part) => part === '.' || part === '..'))
    throw new Error('Invalid GitHub repository slug');
  return slug;
}
