import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { fileURLToPath } from 'node:url';
import { Worker, bundleWorkflowCode } from '@temporalio/worker';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { bootHarness, Harness } from './helpers/harness.js';
import { TASK_QUEUE } from '../src/temporal/config.js';
import { git, gitOrThrow } from '../src/world/git.js';
import { newId } from '../src/util/id.js';
import { MockAdapter } from '../src/agent/mock.js';
import type { AgentAdapter } from '../src/agent/types.js';
import { worldRepos } from '../src/world/types.js';
import { mergeQueueId } from '../src/coordinators/names.js';
import { mergeQueueDomains } from '../src/domain/types.js';
import { GithubActionsApi, githubRequiredCheckKey } from '../src/integrations/github-actions.js';
import { brokerPublishBranch } from '../src/world/git-broker.js';
import { expectedTaskRemoteHeads, recordTaskPublication } from '../src/world/publication.js';
import { reconcileTasks } from '../src/platform/reconcile.js';
import { TriggerScheduler, createTriggerFire, createTriggerTell } from '../src/platform/trigger-scheduler.js';
import { GithubEvents } from '../src/integrations/github-events.js';
import { SharedCiRepairs } from '../src/integrations/shared-ci-failures.js';

/** The PR stage end to end under remote policy 'pr' (SPEC §5.2): the workflow
 *  opens the pull request, carries it on the view, and reconciles it with the
 *  merge outcome. Real Temporal + git; GitHub is a stub endpoint. */

const SLUG = 'acme/pipeline';
const REMOTE = `git@github.com:${SLUG}.git`;
const prs: any[] = [];
const comments: { number: number; body: string }[] = [];
let afterPrOpened: (() => Promise<void>) | undefined;
let githubReadiness: Record<string, unknown> = {};
let readinessReads = 0;
// GitHub answers UNKNOWN mergeability while it recomputes after a target moves.
let githubRecomputingReads = 0;
let beforeEnqueue: (() => Promise<void>) | undefined;
const githubReadinessBySlug = new Map<string, Record<string, unknown>>();
let mergeHttpStatus: number | undefined;
let useMergeQueue = false;
let mergeQueueAccepted = false;
const nativeQueueSlugs = new Set<string>();
const remoteBySlug = new Map<string, string>();
const providerWithdrawals: string[] = [];
let mergeFailureMessage: string | undefined;
let originDir: string;
let blockFrontHeldRepair = false;
let frontHeldRepairStarted = false;
let releaseFrontHeldRepair: (() => void) | undefined;
let frontHeldRepairGate: Promise<void> = Promise.resolve();
const exactCandidateTurns: { role: string; session?: string; messages: string[] }[] = [];
let exactCandidateRevisions = 0;
// #610: the verification starts its tests as a job and pauses for them once.
let exactCandidatePauses = 0;
// Task 389: an integration turn does not make CI green; only a new run can.
let ciStaysRedThroughIntegration = false;
// A Do repair that really fixes CI: its new head comes back green.
let repairFixesCi = false;
// The target branch's own latest push run of the CI workflow (run 50).
let targetRunConclusion: string | undefined;
let actionsHaveSteps = true;
let actionsRunAttempt = 1;
let actionsReruns = 0;
/** GitHub's answer to a rerun request instead of accepting it. */
let rerunRefusal: { status: number; message: string } | undefined;
let actionsRunConclusion = 'failure';
let actionsJobConclusion = 'timed_out';
let actionsJobLog = 'Error: The hosted runner lost communication with the server\n';
let actionsReplacementSuccess = false;
let actionsInspectionForbidden = false;
let checkAnnotations: unknown[] = [];
let annotationReads = 0;
let branchUpdates = 0;
let afterBranchUpdate: ((pr: any) => void) | undefined;
// A second pull request with a CI run of its own (44, job 101).
let secondPrRun = false;
const githubReadinessByPr = new Map<number, Record<string, unknown>>();
/** Holds the turn of a "Repair GitHub workflow" run until the test is done. */
let repairTaskGate: Promise<void> | undefined;
/** What the Do agent says in a landing repair turn (it resolves the conflict first). */
let landingRepairTurn: string | undefined;
/** Patches a workflow (by id) runs without, as a run begun before they shipped. */
const patchesOff = new Map<string, string[]>();

async function remoteForBranch(branch: string, slug?: string): Promise<string | undefined> {
  if (slug && remoteBySlug.has(slug)) return remoteBySlug.get(slug);
  if (!originDir || !fs.existsSync(originDir)) return undefined;
  for (const entry of fs.readdirSync(originDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.endsWith('.git')) continue;
    const remote = path.join(originDir, entry.name);
    if ((await git(remote, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`])).code === 0) return remote;
  }
  return undefined;
}

async function refreshPrHead(pr: any): Promise<void> {
  const remote = await remoteForBranch(pr.head.ref, pr.repo);
  if (!remote) return;
  const head = await git(remote, ['rev-parse', '--verify', `refs/heads/${pr.head.ref}^{commit}`]);
  if (head.code === 0) pr.head.sha = head.stdout.trim();
}

/** GitHub's live target tip; a PR's own `baseRefOid` stays where it was opened. */
async function targetTip(pr: any): Promise<string | undefined> {
  const remote = await remoteForBranch(pr.head.ref, pr.repo);
  if (!remote) return undefined;
  const tip = await git(remote, ['rev-parse', '--verify', `refs/heads/${pr.base.ref}^{commit}`]);
  return tip.code === 0 ? tip.stdout.trim() : undefined;
}

async function landProviderTarget(pr: any, target: string): Promise<string> {
  await refreshPrHead(pr);
  const remote = await remoteForBranch(pr.head.ref, pr.repo);
  if (!remote) throw new Error(`stub GitHub could not find remote branch ${pr.head.ref}`);
  // Like GitHub: a head that already contains the target fast-forwards it; one
  // that does not (another pull request landed meanwhile) lands as a merge commit.
  const tip = (await gitOrThrow(remote, ['rev-parse', `refs/heads/${target}`])).trim();
  let landed = pr.head.sha;
  if ((await git(remote, ['merge-base', '--is-ancestor', tip, pr.head.sha])).code !== 0) {
    const tree = (await gitOrThrow(remote, ['merge-tree', '--write-tree', tip, pr.head.sha])).trim();
    landed = (await gitOrThrow(remote, ['-c', 'user.name=GitHub', '-c', 'user.email=noreply@github.com',
      'commit-tree', tree, '-p', tip, '-p', pr.head.sha, '-m', `Merge pull request #${pr.number}`])).trim();
  }
  await gitOrThrow(remote, ['update-ref', `refs/heads/${target}`, landed]);
  pr.merge_commit_sha = landed;
  return landed;
}

const fetcher = (async (url: string, init: RequestInit = {}) => {
  const u = new URL(String(url));
  const method = init.method ?? 'GET';
  const body = init.body ? JSON.parse(String(init.body)) : {};
  const json = (status: number, value: unknown) =>
    new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
  // A private repository: the agent's report is its pull requests' description (wiki features/pr-descriptions).
  if (u.pathname === `/repos/${SLUG}` && method === 'GET') return json(200, { private: true });
  if (u.pathname === `/repos/${SLUG}/check-runs/99/annotations`) {
    annotationReads++;
    return json(200, checkAnnotations);
  }
  if (u.pathname === `/repos/${SLUG}/check-runs/99`) return json(200, { output: {} });
  if (actionsInspectionForbidden && u.pathname.startsWith(`/repos/${SLUG}/actions/`) && method === 'GET')
    return json(403, { message: 'Resource not accessible by integration' });
  if (u.pathname === `/repos/${SLUG}/actions/runs/42` && method === 'GET') return json(200, {
    id: 42, name: 'CI', workflow_id: 7, run_number: 1, run_attempt: actionsRunAttempt,
    event: 'pull_request', status: 'completed', conclusion: actionsRunConclusion, head_branch: prs[0]?.head?.ref,
    head_sha: prs[0]?.head?.sha, html_url: `https://github.com/${SLUG}/actions/runs/42`,
    created_at: '2026-08-10T00:00:00Z', updated_at: '2026-08-10T00:01:00Z',
  });
  const secondRun = () => ({
    id: 44, name: 'CI', workflow_id: 7, run_number: 3, run_attempt: 1, event: 'pull_request', status: 'completed',
    conclusion: 'failure', head_branch: prs[1]?.head?.ref, head_sha: prs[1]?.head?.sha,
    html_url: `https://github.com/${SLUG}/actions/runs/44`, created_at: '2026-08-10T00:00:00Z', updated_at: '2026-08-10T00:01:00Z',
  });
  if (secondPrRun && method === 'GET') {
    if (u.pathname === `/repos/${SLUG}/actions/runs/44`) return json(200, secondRun());
    if (u.pathname === `/repos/${SLUG}/actions/runs/44/jobs`) return json(200, { jobs: [{
      id: 101, name: 'unit tests', status: 'completed', conclusion: 'failure',
      html_url: `https://github.com/${SLUG}/actions/runs/44/job/101`,
      steps: [{ number: 1, name: 'Run tests', status: 'completed', conclusion: 'failure' }],
    }] });
    if (u.pathname === `/repos/${SLUG}/actions/runs/44/artifacts`) return json(200, { artifacts: [] });
    if (u.pathname === `/repos/${SLUG}/actions/jobs/101/logs`) return new Response(actionsJobLog);
    if (u.pathname === `/repos/${SLUG}/check-runs/101`) return json(200, { output: {} });
    if (u.pathname === `/repos/${SLUG}/check-runs/101/annotations`) return json(200, []);
  }
  if (u.pathname === `/repos/${SLUG}/actions/workflows/7/runs` && method === 'GET' && u.searchParams.get('event') === 'push')
    return json(200, { total_count: targetRunConclusion ? 1 : 0, workflow_runs: targetRunConclusion ? [{
      id: 50, name: 'CI', workflow_id: 7, run_number: 9, run_attempt: 1, event: 'push', status: 'completed',
      conclusion: targetRunConclusion, head_branch: u.searchParams.get('branch'), head_sha: 'target-tip',
      html_url: `https://github.com/${SLUG}/actions/runs/50`,
      created_at: '2026-08-10T00:00:00Z', updated_at: '2026-08-10T00:01:00Z',
    }] : [] });
  if (u.pathname === `/repos/${SLUG}/actions/runs/50` && method === 'GET') return json(200, {
    id: 50, name: 'CI', workflow_id: 7, run_number: 9, run_attempt: 1, event: 'push', status: 'completed',
    conclusion: targetRunConclusion, head_branch: 'main', head_sha: 'target-tip',
    html_url: `https://github.com/${SLUG}/actions/runs/50`, created_at: '2026-08-10T00:00:00Z', updated_at: '2026-08-10T00:01:00Z',
  });
  if (u.pathname === `/repos/${SLUG}/actions/runs/50/jobs` && method === 'GET') return json(200, { jobs: [{
    id: 98, name: 'unit tests', status: 'completed', conclusion: targetRunConclusion,
    html_url: `https://github.com/${SLUG}/actions/runs/50/job/98`,
    steps: [{ number: 3, name: 'Run tests', status: 'completed', conclusion: targetRunConclusion }],
  }] });
  if (u.pathname === `/repos/${SLUG}/actions/runs/50/artifacts` && method === 'GET') return json(200, { artifacts: [] });
  if (u.pathname === `/repos/${SLUG}/actions/jobs/98/logs` && method === 'GET') return new Response('FAIL on the target too\n');
  if (u.pathname === `/repos/${SLUG}/actions/workflows/7/runs` && method === 'GET') return json(200, {
    total_count: actionsReplacementSuccess ? 2 : 1, workflow_runs: [{
      id: 42, name: 'CI', workflow_id: 7, run_number: 1, run_attempt: actionsRunAttempt,
      event: 'pull_request', status: 'completed', conclusion: actionsRunConclusion, head_branch: prs[0]?.head?.ref,
      head_sha: prs[0]?.head?.sha, html_url: `https://github.com/${SLUG}/actions/runs/42`,
      created_at: '2026-08-10T00:00:00Z', updated_at: '2026-08-10T00:01:00Z',
    }, ...(actionsReplacementSuccess ? [{
      id: 43, name: 'CI', workflow_id: 7, run_number: 2, run_attempt: 1,
      event: 'pull_request', status: 'completed', conclusion: 'success', head_branch: prs[0]?.head?.ref,
      head_sha: prs[0]?.head?.sha, html_url: `https://github.com/${SLUG}/actions/runs/43`,
      created_at: '2026-08-10T00:02:00Z', updated_at: '2026-08-10T00:03:00Z',
    }] : []), ...(secondPrRun ? [secondRun()] : [])],
  });
  if (u.pathname === `/repos/${SLUG}/actions/runs/42/jobs` && method === 'GET') return json(200, { jobs: [{
    id: 99, name: 'unit tests', status: 'completed', conclusion: actionsJobConclusion,
    html_url: `https://github.com/${SLUG}/actions/runs/42/job/99`,
    steps: actionsHaveSteps ? [{ number: 1, name: 'Run tests', status: 'completed', conclusion: actionsJobConclusion }] : [],
  }] });
  if (u.pathname === `/repos/${SLUG}/actions/runs/42/artifacts` && method === 'GET') return json(200, { artifacts: [] });
  if (u.pathname === `/repos/${SLUG}/actions/jobs/99/logs` && method === 'GET')
    return new Response(actionsJobLog);
  if (u.pathname === `/repos/${SLUG}/actions/runs/42/rerun-failed-jobs` && method === 'POST') {
    if (rerunRefusal) return json(rerunRefusal.status, { message: rerunRefusal.message });
    actionsReruns++;
    return new Response(null, { status: 201 });
  }
  const list = u.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/pulls$/);
  if (list && method === 'GET') {
    const branch = u.searchParams.get('head')?.split(':')[1];
    const matches = prs.filter((pr) => pr.repo === list[1] && pr.head.ref === branch);
    await Promise.all(matches.map(refreshPrHead));
    return json(200, matches);
  }
  if (list && method === 'POST') {
    const pr = { repo: list[1], number: prs.length + 1, html_url: `https://github.com/${list[1]}/pull/${prs.length + 1}`,
      node_id: `PR_${prs.length + 1}`, state: 'open', merged_at: null, title: body.title, body: body.body,
      head: { ref: body.head, sha: '' }, base: { ref: body.base, sha: undefined as string | undefined } };
    prs.push(pr);
    await refreshPrHead(pr);
    pr.base.sha = await targetTip(pr);
    const hook = afterPrOpened;
    afterPrOpened = undefined;
    await hook?.();
    return json(201, pr);
  }
  if (u.pathname === '/graphql' && method === 'POST' && String(body.query).includes('PullRequestReadiness')) {
    readinessReads++;
    const querySlug = `${body.variables?.owner}/${body.variables?.name}`;
    const pr = prs.find((candidate) => candidate.repo === querySlug
      && candidate.number === Number(body.variables?.number)) ?? prs[0];
    if (pr) await refreshPrHead(pr);
    const liveTarget = pr ? await targetTip(pr) : undefined;
    const recomputing = githubRecomputingReads > 0;
    if (recomputing) githubRecomputingReads--;
    return json(200, { data: { repository: { pullRequest: {
      id: pr?.node_id ?? 'PR_1', url: pr?.html_url ?? `https://github.com/${SLUG}/pull/1`,
      state: pr?.state === 'closed' ? 'CLOSED' : 'OPEN', isDraft: false, merged: Boolean(pr?.merged_at),
      headRefOid: pr?.head?.sha ?? 'reviewed-head',
      ...(pr?.base?.sha ? { baseRefOid: pr.base.sha } : {}),
      ...(liveTarget ? { baseRef: { target: { oid: liveTarget } } } : {}),
      mergeable: recomputing ? 'UNKNOWN' : 'MERGEABLE', mergeStateStatus: recomputing ? 'UNKNOWN' : 'CLEAN',
      statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } },
      viewerCanEnableAutoMerge: false, viewerCanMergeAsAdmin: false,
      ...(pr?.queueAccepted ? { mergeQueueEntry: { id: `MQ_${pr?.number ?? 'pipeline'}` } } : {}),
      ...githubReadiness,
      ...(pr?.repo ? githubReadinessBySlug.get(pr.repo) : undefined),
      ...(pr ? githubReadinessByPr.get(pr.number) : undefined),
    } } } });
  }
  if (u.pathname === '/graphql' && method === 'POST' && String(body.query).includes('enqueuePullRequest')) {
    const hook = beforeEnqueue;
    beforeEnqueue = undefined;
    await hook?.();
    const pr = prs.find((candidate) => candidate.node_id === body.variables?.input?.pullRequestId);
    if (!useMergeQueue && !nativeQueueSlugs.has(pr?.repo))
      return json(200, { errors: [{ message: 'This branch has no merge queue' }] });
    mergeQueueAccepted = true;
    if (pr) pr.queueAccepted = true;
    return json(200, { data: { enqueuePullRequest: { mergeQueueEntry: { id: `MQ_${pr?.number ?? 'pipeline'}` } } } });
  }
  if (u.pathname === '/graphql' && method === 'POST' && String(body.query).includes('dequeuePullRequest')) {
    const pr = prs.find((candidate) => candidate.node_id === body.variables?.input?.pullRequestId);
    if (pr) pr.queueAccepted = false;
    providerWithdrawals.push(`dequeue:${body.variables?.input?.pullRequestId}`);
    return json(200, { data: { dequeuePullRequest: { mergeQueueEntry: null } } });
  }
  if (u.pathname === '/graphql' && method === 'POST' && String(body.query).includes('disablePullRequestAutoMerge')) {
    providerWithdrawals.push(`disable:${body.variables?.input?.pullRequestId}`);
    return json(200, { data: { disablePullRequestAutoMerge: { pullRequest: { id: body.variables?.input?.pullRequestId,
      autoMergeRequest: null } } } });
  }
  if (u.pathname === '/graphql' && method === 'POST') {
    return json(200, { errors: [{ message: mergeFailureMessage ?? 'GitHub did not accept the merge operation' }] });
  }
  const targetRef = u.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/git\/refs\/heads\/(.+)$/);
  if (targetRef && method === 'PATCH') {
    const pr = prs.find((candidate) => candidate.repo === targetRef[1] && candidate.head.sha === body.sha);
    if (!pr) return json(422, { message: 'Update is not a fast forward' });
    pr.state = 'closed'; pr.merged_at = new Date().toISOString();
    const landed = await landProviderTarget(pr, decodeURIComponent(targetRef[2]!));
    return json(200, { ref: `refs/heads/${decodeURIComponent(targetRef[2]!)}`, object: { sha: landed } });
  }
  const compare = u.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/compare\/(.+)\.\.\.(.+)$/);
  if (compare && method === 'GET') {
    const remote = await remoteForBranch(prs[0]?.head?.ref, compare[1]);
    if (!remote) return json(404, {});
    const [base, head] = [decodeURIComponent(compare[2]!), decodeURIComponent(compare[3]!)];
    const count = async (range: string) => Number((await gitOrThrow(remote, ['rev-list', '--count', range])).trim());
    return json(200, { ahead_by: await count(`${base}..${head}`), behind_by: await count(`${head}..${base}`),
      base_commit: { sha: (await gitOrThrow(remote, ['rev-parse', base])).trim() } });
  }
  // GitHub merges the PR's target into its head branch, guarded by the head.
  const updateBranch = u.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/update-branch$/);
  if (updateBranch && method === 'PUT') {
    const pr = prs.find((candidate) => candidate.repo === updateBranch[1] && candidate.number === Number(updateBranch[2]));
    if (!pr) return json(404, {});
    await refreshPrHead(pr);
    if (body.expected_head_sha !== pr.head.sha) return json(422, { message: 'expected head sha didn’t match current head ref.' });
    const remote = (await remoteForBranch(pr.head.ref, pr.repo))!;
    const target = (await targetTip(pr))!;
    const tree = (await gitOrThrow(remote, ['merge-tree', '--write-tree', pr.head.sha, target])).trim();
    const merged = (await gitOrThrow(remote, ['-c', 'user.name=GitHub', '-c', 'user.email=noreply@github.com',
      'commit-tree', tree, '-p', pr.head.sha, '-p', target, '-m', `Merge branch '${pr.base.ref}' into ${pr.head.ref}`])).trim();
    await gitOrThrow(remote, ['update-ref', `refs/heads/${pr.head.ref}`, merged, pr.head.sha]);
    branchUpdates++;
    afterBranchUpdate?.(pr);
    return json(202, { message: 'Updating pull request branch.' });
  }
  const merge = u.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/merge$/);
  if (merge && method === 'PUT') {
    const pr = prs.find((candidate) => candidate.repo === merge[1] && candidate.number === Number(merge[2]));
    if (!pr) return json(404, {});
    if (useMergeQueue) return json(409, { merged: false, message: 'merge queue required' });
    if (mergeHttpStatus) return json(mergeHttpStatus, {
      merged: false,
      message: mergeFailureMessage ?? (mergeHttpStatus >= 500 ? 'GitHub merge service unavailable' : 'GitHub refused the merge'),
    });
    if (body.sha !== pr.head.sha) return json(409, { merged: false, message: 'Head branch was modified' });
    pr.state = 'closed'; pr.merged_at = new Date().toISOString();
    const landed = await landProviderTarget(pr, pr.base.ref);
    return json(200, { merged: true, sha: landed, message: 'merged' });
  }
  const one = u.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/);
  if (one) {
    const pr = prs.find((candidate) => candidate.repo === one[1] && candidate.number === Number(one[2]));
    if (!pr) return json(404, {});
    if (method === 'PATCH') {
      const { base, ...rest } = body;
      Object.assign(pr, rest);
      if (body.state === 'closed') pr.queueAccepted = false;
      if (typeof base === 'string') pr.base = { ref: base };
    }
    await refreshPrHead(pr);
    return json(200, pr);
  }
  const comment = u.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/);
  if (comment && method === 'GET') {
    const page = Number(u.searchParams.get('page') ?? 1);
    const perPage = Number(u.searchParams.get('per_page') ?? 30);
    return json(200, comments.filter(entry => entry.number === Number(comment[2]))
      .slice((page - 1) * perPage, page * perPage));
  }
  if (comment && method === 'POST') {
    comments.push({ number: Number(comment[2]), body: body.body });
    return json(201, {});
  }
  return json(404, { message: `unrouted ${method} ${u.pathname}` });
}) as unknown as typeof fetch;

const view = (h: any) => h.query('view') as Promise<any>;

describe('software-dev with remote policy "pr" (real Temporal + git, stub GitHub)', () => {
  let h: Harness;
  let publicationTurn: AgentAdapter['runTurn'] | undefined;
  beforeAll(async () => {
    process.env.GH_TOKEN = 'ghp_pipeline';
    originDir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-pr-origin-'));
    const mock = new MockAdapter();
    const adapter: AgentAdapter = {
      provider: 'mock',
      async runTurn(input, ctx) {
        if (publicationTurn && input.role === 'do') return publicationTurn(input, ctx);
        if (landingRepairTurn !== undefined && input.role === 'do'
          && /repair it against the newest target/.test(input.messages.at(-1)?.text ?? '')) {
          githubReadiness = {};
          return mock.runTurn({ ...input, messages: [...input.messages, { id: `landing-repair-${input.messages.length}`,
            role: 'user', text: landingRepairTurn, ts: input.messages.length }] }, ctx);
        }
        if (repairTaskGate && input.role === 'do' && input.messages.some((message) => message.text.includes('A post-merge GitHub workflow')))
          await repairTaskGate;
        if (input.role === 'do' && blockFrontHeldRepair
          && input.messages.at(-1)?.text.includes('retains the front landing slot')) {
          frontHeldRepairStarted = true;
          await frontHeldRepairGate;
          githubReadiness = {};
        }
        if (input.role === 'confirm'
          && /(?:AUTOMATED INTEGRATION-REPAIR|FINAL AUTOMATED INTEGRATION) review/
            .test(input.messages.at(-1)?.text ?? '')) {
          // The repaired proposal's external CI is green by the time the
          // independent integration reviewer admits it again.
          if (!ciStaysRedThroughIntegration) githubReadiness = {};
          return mock.runTurn({
            ...input,
            messages: [...input.messages, {
              id: `integration-verdict-${input.messages.length}`,
              role: 'user',
              text: '@confirm confirm',
              ts: input.messages.length,
            }],
          }, ctx);
        }
        if (input.role === 'do' && exactCandidatePauses > 0
          && input.messages.at(-1)?.text.includes('FINAL AUTOMATED INTEGRATION verification')) {
          exactCandidatePauses--;
          exactCandidateTurns.push({ role: input.role, session: input.session, messages: input.messages.map((message) => message.text) });
          return mock.runTurn({ ...input, messages: [...input.messages, { id: `integration-tests-${input.messages.length}`,
            role: 'user', text: '@job sleep 0.3\n@pause 1 :: last', ts: input.messages.length }] }, ctx);
        }
        if (input.role === 'do'
          && (input.messages.at(-1)?.text.includes('FINAL AUTOMATED INTEGRATION verification')
            || input.messages.at(-1)?.text.includes('Finish this verification'))) {
          exactCandidateTurns.push({
            role: input.role,
            session: input.session,
            messages: input.messages.map((message) => message.text),
          });
          if (!ciStaysRedThroughIntegration) githubReadiness = {};
          const verdict = exactCandidateRevisions > 0
            ? (exactCandidateRevisions--, '@confirm revise :: Add the missing exact-candidate repair.')
            : '@confirm confirm';
          return mock.runTurn({
            ...input,
            messages: [...input.messages, {
              id: `integration-verdict-${input.messages.length}`,
              role: 'user',
              text: verdict,
              ts: input.messages.length,
            }],
          }, ctx);
        }
        if (input.role === 'do' && repairFixesCi
          && /repair it against the newest target|before anyone approves it/.test(input.messages.at(-1)?.text ?? '')) {
          githubReadiness = {};
          return mock.runTurn({
            ...input,
            messages: [...input.messages, {
              id: `ci-repair-${input.messages.length}`,
              role: 'user',
              text: '@write repaired.md :: CI repaired\n@openpr',
              ts: input.messages.length,
            }],
          }, ctx);
        }
        if (input.role === 'do'
          && input.messages.at(-1)?.text.includes('Add the missing exact-candidate repair.')) {
          return mock.runTurn({
            ...input,
            messages: [...input.messages, {
              id: `integration-repair-${input.messages.length}`,
              role: 'user',
              text: '@write front.md :: exact candidate repaired\n@openpr',
              ts: input.messages.length,
            }],
          }, ctx);
        }
        // One test below needs a competent Merge agent that resolves a conflict
        // introduced after PR creation. Keep the ordinary mock behavior for every
        // other turn, including the existing "cannot resolve" pipeline coverage.
        if (input.role === 'merge'
          && input.systemPrompt.includes('Resolve after PR')
          && input.messages.at(-1)?.text.includes('unresolved conflicts')) {
          for (const repo of worldRepos(input.world.handle)) {
            await input.world.exec('git', ['merge', 'main'], { cwd: repo.root });
            await input.world.writeFile('conflict.txt', 'resolved after PR\n');
            await input.world.exec('git', ['add', '-A'], { cwd: repo.root });
            await input.world.exec('git', ['commit', '--no-edit', '-q'], { cwd: repo.root });
          }
        }
        return mock.runTurn(input, ctx);
      },
    };
    h = await bootHarness('mock', adapter, {
      patchActivation: (patchId, workflowId) => !patchesOff.get(workflowId)?.includes(patchId),
      githubPr: { apiBase: 'https://api.github.test', fetch: fetcher },
      githubApp: {
        status: () => ({ userAuthorized: true, oauthConfigured: true }),
        activeUserAccountId: (userId: string) => `${userId}-github`,
        repositoryPermission: async (_userId: string, slug: string) => ({ slug, permission: 'write', canMerge: true }),
        userAccessToken: async (userId: string) => `${userId}-token`,
        installationToken: async () => 'installation-token',
        brokerCredentials: async () => ({ env: {} }),
        actions: () => new GithubActionsApi('installation-token', { apiBase: 'https://api.github.test', fetch: fetcher }),
      } as any,
    });
  }, 120_000);
  afterAll(async () => {
    delete process.env.GH_TOKEN;
    await h?.stop();
    if (originDir) fs.rmSync(originDir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    // Every test's target is the same repository's: its failures are not the next test's.
    for (const { key } of await h.store.kvEntries('ci-shared:')) await h.store.kvDelete(key);
    publicationTurn = undefined;
    prs.length = 0;
    comments.length = 0;
    afterPrOpened = undefined;
    githubReadiness = {};
    githubReadinessBySlug.clear();
    githubRecomputingReads = 0;
    beforeEnqueue = undefined;
    mergeHttpStatus = undefined;
    useMergeQueue = false;
    mergeQueueAccepted = false;
    nativeQueueSlugs.clear();
    remoteBySlug.clear();
    providerWithdrawals.length = 0;
    mergeFailureMessage = undefined;
    blockFrontHeldRepair = false;
    frontHeldRepairStarted = false;
    releaseFrontHeldRepair = undefined;
    frontHeldRepairGate = Promise.resolve();
    exactCandidateTurns.length = 0;
    exactCandidateRevisions = 0;
    ciStaysRedThroughIntegration = false;
    repairFixesCi = false;
    targetRunConclusion = undefined;
    actionsHaveSteps = true;
    actionsRunAttempt = 1;
    actionsReruns = 0;
    rerunRefusal = undefined;
    actionsRunConclusion = 'failure';
    actionsJobConclusion = 'timed_out';
    actionsJobLog = 'Error: The hosted runner lost communication with the server\n';
    actionsReplacementSuccess = false;
    actionsInspectionForbidden = false;
    checkAnnotations = [];
    annotationReads = 0;
    branchUpdates = 0;
    afterBranchUpdate = undefined;
    secondPrRun = false;
    githubReadinessByPr.clear();
    repairTaskGate = undefined;
    landingRepairTurn = undefined;
    patchesOff.clear();
  });

  /** origin reads as GitHub (so the PR is keyed on the slug) and pushes to a
   *  local bare repo (so the push is real). */
  async function repoWithOrigin(name: string, slug = SLUG): Promise<string> {
    const repo = await h.makeRepo(name);
    const origin = path.join(originDir, `${name}.git`);
    await gitOrThrow(originDir, ['init', '-q', '--bare', '-b', 'main', origin]);
    const remoteUrl = `git@github.com:${slug}.git`;
    await git(repo, ['remote', 'add', 'origin', remoteUrl]);
    await git(repo, ['config', `url.${origin}.insteadOf`, remoteUrl]);
    await git(repo, ['push', '-q', 'origin', 'main']);
    remoteBySlug.set(slug, origin);
    return repo;
  }

  it.each(['1.8.0', '1.26.0'])('%s corrects a missing base and target before agent work and opens the PR against the actual branch', async (version) => {
    const repo = await repoWithOrigin(`missing-base-${version}`);
    const project = await h.store.createProject(`Missing branch recovery ${version}`, { repos: [repo], remote: 'pr' });
    const connection = await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: '42', accountLogin: 'acme', accountType: 'Organization' });
    const enrolled = await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github', providerId: '77',
      owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main', private: true, gitConnectionId: connection.id });
    await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id });
    const task = await h.store.createTask({ projectId: project.id, title: 'Fallback proposal', workflow: 'software-dev',
      workflowVersion: version, params: { prompt: 'Fallback proposal', base: 'master', target: 'master', _repositoryBranchesResolved: true,
        _githubAccountId: 'a-github' }, createdBy: { kind: 'user', userId: 'a' } });
    const handle = await h.client.workflow.start(`softwareDev@${version}`, {
      taskQueue: TASK_QUEUE, workflowId: task.id, args: [{
        taskId: task.id, projectId: project.id, title: 'Fallback proposal',
        prompt: '@write repaired.txt :: preserved work\n@run git add -A && git commit -qm proposal\n@review Ready',
        base: 'master', target: 'master', project: { repos: [repo], remote: 'pr' },
      }],
    });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    const reviewed = await view(handle);
    expect(reviewed).toMatchObject({ base: 'main', targetBranch: 'main' });
    expect(reviewed.messages.map((m: any) => m.text).join('\n'))
      .toContain('Base and target branch changed to "main" because "master" did not exist');
    expect((await h.store.getTask(task.id))?.params).toMatchObject({ base: 'main', target: 'main' });
    await handle.signal('confirm');
    expect((await handle.result()).stage).toBe('done');
    expect(prs).toHaveLength(1);
    expect(prs[0].base.ref).toBe('main');
    const origin = path.join(originDir, `missing-base-${version}.git`);
    expect(await gitOrThrow(origin, ['show', 'main:repaired.txt'])).toBe('preserved work');
    expect((await git(origin, ['show-ref', '--verify', '--quiet', 'refs/heads/master'])).code).not.toBe(0);
  }, 120_000);

  // Several branches per task (software-dev 1.30, SPEC §11.1): one agent in one
  // world. A branch it opens mid-work lands as its own pull request; when it
  // finishes, the rest lands through the task's own Review — over the first.
  it('v1.30 lands a branch opened mid-work, then the task\'s own pull request merging over it', async () => {
    const repo = await repoWithOrigin('branches-two');
    const project = (await h.store.createProject('Branches two', { repos: [repo], remote: 'pr', multiPr: true }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'branches-two-installation', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: 'branches-two-repo', owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main',
      private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Split change', workflow: 'software-dev',
      workflowVersion: '1.30.0', params: { prompt: 'x', multiPr: true, _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const handle = await h.client.workflow.start('softwareDev@1.30.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id, args: [{
        taskId: task.id, projectId: project.id, title: task.title,
        prompt: "@branch docs\n@run cd ../docs && echo '# docs' > DOCS.md && git add -A && git commit -qm docs\n@ship docs\n"
          + '@write core.js :: export const core = 1;\n@run git add -A && git commit -qm core',
        base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr', multiPr: true }, githubPollMs: 10,
      }],
    });
    try {
      const origin = remoteBySlug.get(SLUG)!;
      const onMain = async (file: string) => (await git(origin, ['show', `main:${file}`])).code === 0;
      // The branch opened mid-work: its own pull request, from its own branch.
      await expect.poll(async () => (await view(handle)).subTasks?.length ?? 0, { timeout: 30_000 }).toBe(1);
      const docsId = (await view(handle)).subTasks[0] as string;
      await expect.poll(() => prs.length, { timeout: 30_000 }).toBe(1);
      expect(prs[0].head.ref).toBe(`tavya/${docsId}`);
      const docs = h.client.workflow.getHandle(docsId);
      await expect.poll(async () => { const v = await view(docs); return `${v.stage}/${v.waitingFor?.kind}`; }, { timeout: 30_000 }).toBe('review/human');
      await docs.signal('confirm');
      expect((await docs.result()).stage).toBe('done');
      expect(await onMain('DOCS.md')).toBe(true);
      expect(await onMain('core.js')).toBe(false);
      // The agent had finished: the rest is the task's own pull request and Review.
      await expect.poll(async () => { const v = await view(handle); return `${v.stage}/${v.waitingFor?.kind}`; }, { timeout: 30_000 }).toBe('review/human');
      expect(prs).toHaveLength(2);
      expect(prs[1].head.ref).toBe(`tavya/${task.id}`);
      await handle.signal('confirm');
      expect(await handle.result()).toMatchObject({ stage: 'done' });
      // It lands over the first: main keeps both.
      expect(await onMain('core.js')).toBe(true);
      expect(await onMain('DOCS.md')).toBe(true);
      expect(prs.every((pr) => pr.merged_at)).toBe(true);
    } finally {
      await handle.signal('cancel').catch(() => undefined);
    }
  }, 150_000);

  // tavya-error c3c93b22a5054075 (found by #1869, 2026-12-29): a branch's pull
  // request lands through its parent's world, whose handle id is the parent's,
  // and every record of its PR, CI and landing went on the parent; its own
  // event log (list_events, event triggers) never saw them, and its landing
  // read the parent's votes and holds instead of its own.
  it('v1.30 records a branch pull request\'s PR, CI and landing on its own task, not its parent\'s', async () => {
    const repo = await repoWithOrigin('branches-own-events');
    const project = (await h.store.createProject('Branches own events', { repos: [repo], remote: 'pr', multiPr: true }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'branches-own-events-installation', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: 'branches-own-events-repo', owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main',
      private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Split change', workflow: 'software-dev',
      workflowVersion: '1.30.0', params: { prompt: 'x', multiPr: true, _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const handle = await h.client.workflow.start('softwareDev@1.30.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id, args: [{
        taskId: task.id, projectId: project.id, title: task.title,
        prompt: "@branch docs\n@run cd ../docs && echo '# docs' > DOCS.md && git add -A && git commit -qm docs\n@ship docs\n"
          + '@write core.js :: export const core = 1;\n@run git add -A && git commit -qm core',
        base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr', multiPr: true }, githubPollMs: 10,
      }],
    });
    try {
      await expect.poll(async () => (await view(handle)).subTasks?.length ?? 0, { timeout: 30_000 }).toBe(1);
      const docsId = (await view(handle)).subTasks[0] as string;
      const docs = h.client.workflow.getHandle(docsId);
      await expect.poll(async () => { const v = await view(docs); return `${v.stage}/${v.waitingFor?.kind}`; }, { timeout: 30_000 }).toBe('review/human');
      const docsPr = prs.find((pr) => pr.head.ref === `tavya/${docsId}`)!;
      expect(docsPr).toBeDefined();
      // Its provenance names the pull request's own task.
      expect(docsPr.body).toContain(`\`${docsId}\``);
      expect(docsPr.body).not.toContain(`\`${task.id}\``);
      // A transient Actions failure on its head: rerun, then green.
      githubReadiness = {
        mergeStateStatus: 'UNSTABLE',
        statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{
          __typename: 'CheckRun', name: 'unit tests', status: 'COMPLETED', conclusion: 'TIMED_OUT',
          detailsUrl: `https://github.com/${SLUG}/actions/runs/42/job/99`,
        }] } },
      };
      await docs.signal('confirm');
      await expect.poll(() => actionsReruns, { timeout: 30_000 }).toBe(1);
      githubReadiness = {};
      expect((await docs.result()).stage).toBe('done');

      const own = await h.store.eventsSince(docsId, 0);
      const parents = await h.store.eventsSince(task.id, 0);
      const aboutDocsPr = (event: { payload?: any }) => event.payload?.number === docsPr.number;
      expect(own.filter((event) => event.type === 'github.ci.rerun-requested')).toHaveLength(1);
      expect(own.some((event) => event.type === 'pr.opened' && aboutDocsPr(event))).toBe(true);
      expect(own.some((event) => event.type === 'github.pr.merged' && aboutDocsPr(event))).toBe(true);
      expect(own.some((event) => event.type === 'merge.result')).toBe(true);
      expect(own.some((event) => event.type === 'push.head' && event.payload?.branch === `tavya/${docsId}`)).toBe(true);
      // None of it on the parent, whose world it went through.
      expect(parents.filter((event) => (event.type.startsWith('github.') || event.type.startsWith('pr.')) && aboutDocsPr(event))
        .map((event) => event.type)).toEqual([]);
      expect(parents.some((event) => event.type === 'push.head' && event.payload?.branch === `tavya/${docsId}`)).toBe(false);
      expect(parents.filter((event) => event.type.startsWith('github.ci.') || event.type === 'merge.result')).toEqual([]);
      // The parent's world keeps what happened to it: the pull request's snapshot.
      expect(parents.some((event) => event.type === 'pull-request.snapshot' && event.payload?.childTaskId === docsId)).toBe(true);
    } finally {
      await handle.signal('cancel').catch(() => undefined);
    }
  }, 150_000);

  // The same, for a landing under way when the fix deployed: what an earlier
  // release recorded on the parent about this pull request still counts, so it
  // does not ask GitHub for the same rerun again.
  it('v1.30 keeps a branch pull request\'s landing records its parent holds from before', async () => {
    const repo = await repoWithOrigin('branches-inherited-events');
    const project = (await h.store.createProject('Branches inherited events', { repos: [repo], remote: 'pr', multiPr: true }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'branches-inherited-events-installation', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: 'branches-inherited-events-repo', owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main',
      private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Split change', workflow: 'software-dev',
      workflowVersion: '1.30.0', params: { prompt: 'x', multiPr: true, _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const handle = await h.client.workflow.start('softwareDev@1.30.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id, args: [{
        taskId: task.id, projectId: project.id, title: task.title,
        prompt: "@branch docs\n@run cd ../docs && echo '# docs' > DOCS.md && git add -A && git commit -qm docs\n@ship docs\n"
          + '@write core.js :: export const core = 1;\n@run git add -A && git commit -qm core',
        base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr', multiPr: true }, githubPollMs: 10,
      }],
    });
    try {
      await expect.poll(async () => (await view(handle)).subTasks?.length ?? 0, { timeout: 30_000 }).toBe(1);
      const docsId = (await view(handle)).subTasks[0] as string;
      const docs = h.client.workflow.getHandle(docsId);
      await expect.poll(async () => { const v = await view(docs); return `${v.stage}/${v.waitingFor?.kind}`; }, { timeout: 30_000 }).toBe('review/human');
      const docsPr = prs.find((pr) => pr.head.ref === `tavya/${docsId}`)!;
      // An earlier release asked for this run's rerun and recorded it on the parent.
      (await h.store.appendEvent({ taskId: task.id, type: 'github.ci.rerun-requested', ts: Date.now(), payload: {
        repo: 'docs', slug: SLUG, number: docsPr.number, headSha: docsPr.head.sha,
        key: `${SLUG}#${docsPr.number}:${docsPr.head.sha}:workflow:7:check:unit tests`,
        runId: 42, observedAttempt: 1, rerunNumber: 1, reason: 'infrastructure' } }));
      githubReadiness = {
        mergeStateStatus: 'UNSTABLE',
        statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{
          __typename: 'CheckRun', name: 'unit tests', status: 'COMPLETED', conclusion: 'TIMED_OUT',
          detailsUrl: `https://github.com/${SLUG}/actions/runs/42/job/99`,
        }] } },
      };
      await docs.signal('confirm');
      await expect.poll(async () => (await view(docs)).waitingFor?.detail ?? '', { timeout: 30_000 })
        .toMatch(/Rerunning the failed jobs/);
      await new Promise((resolve) => setTimeout(resolve, 500));
      githubReadiness = {};
      expect((await docs.result()).stage).toBe('done');
      // That rerun was already asked for: not again.
      expect(actionsReruns).toBe(0);
      expect((await h.store.eventsSince(docsId, 0)).filter((event) => event.type === 'github.ci.rerun-requested')).toEqual([]);
    } finally {
      await handle.signal('cancel').catch(() => undefined);
    }
  }, 150_000);

  // tavya-error 418ba394d9ba31f1 (News Platform #6, 2026-12-22): the agent had
  // finished and its pull request waited 4.4 days in Review. Every 5 minutes the
  // task reread it, republished its whole view and parked its world again: 19 MB
  // of history a day, until Temporal ended the run at its 50 MB limit and the
  // task failed with "Workflow history size exceeds limit".
  it('v1.30 waits for its pull request in Review without recording the time passing', async () => {
    const repo = await repoWithOrigin('branches-quiet');
    const project = (await h.store.createProject('Branches quiet', { repos: [repo], remote: 'pr', multiPr: true }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'branches-quiet-installation', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: 'branches-quiet-repo', owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main',
      private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Quiet wait', workflow: 'software-dev',
      workflowVersion: '1.30.0', params: { prompt: 'x', multiPr: true, _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const handle = await h.client.workflow.start('softwareDev@1.30.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id, args: [{
        taskId: task.id, projectId: project.id, title: task.title,
        // The agent's only work is its branch's pull request, and it finishes.
        prompt: "@branch docs\n@run cd ../docs && echo '# docs' > DOCS.md && git add -A && git commit -qm docs\n@ship docs\n",
        base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr', multiPr: true }, githubPollMs: 10,
        // A reread of the pull request every 50 ms stands for one every 5 minutes.
        pullRequestRecheckMs: 50,
      }],
    });
    const scheduled = async () => {
      const counts: Record<string, number> = {};
      for (const event of (await handle.fetchHistory()).events ?? []) {
        const name = event.activityTaskScheduledEventAttributes?.activityType?.name;
        if (name) counts[name] = (counts[name] ?? 0) + 1;
      }
      return counts;
    };
    try {
      await expect.poll(async () => (await view(handle)).subTasks?.length ?? 0, { timeout: 30_000 }).toBe(1);
      const docs = h.client.workflow.getHandle((await view(handle)).subTasks[0] as string);
      await expect.poll(async () => { const v = await view(docs); return `${v.stage}/${v.waitingFor?.kind}`; }, { timeout: 30_000 }).toBe('review/human');
      await expect.poll(async () => (await view(handle)).waitingFor?.detail, { timeout: 30_000 })
        .toBe('Waiting for the pull request for "docs" to land');
      const before = await scheduled();
      // Sixty rereads' worth of waiting at the old fixed interval.
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      const after = await scheduled();
      const added = (name: string) => (after[name] ?? 0) - (before[name] ?? 0);
      // Nothing it shows changed, so nothing is published or parked again...
      expect(added('publishView')).toBe(0);
      expect(added('parkWaitingWorld')).toBe(0);
      // ...and it still rereads its pull request, ever less often (50, 100, 200 … ms).
      expect(added('settledChildTasks')).toBeGreaterThanOrEqual(2);
      expect(added('settledChildTasks')).toBeLessThanOrEqual(7);
      // The pull request landing still ends the wait, and the task with it.
      await docs.signal('confirm');
      expect((await docs.result()).stage).toBe('done');
      expect((await handle.result()).stage).toBe('done');
    } finally {
      await handle.signal('cancel').catch(() => undefined);
    }
  }, 150_000);

  // tavya-error ebc162504b2ad0c5 (#1342): an agent opened a branch's pull
  // request with a placeholder description, then again at the same commit with
  // the real one. The second call answered as a repeat of the first and the
  // pull request kept the placeholder.
  it('v1.30 takes a new description when a branch is opened again at the same commit', async () => {
    const repo = await repoWithOrigin('branches-describe');
    const project = (await h.store.createProject('Branches describe', { repos: [repo], remote: 'pr', multiPr: true }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'branches-describe-installation', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: 'branches-describe-repo', owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main',
      private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Described change', workflow: 'software-dev',
      workflowVersion: '1.30.0', params: { prompt: 'x', multiPr: true, _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const handle = await h.client.workflow.start('softwareDev@1.30.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id, args: [{
        taskId: task.id, projectId: project.id, title: task.title,
        prompt: "@branch docs\n@run cd ../docs && echo '# docs' > DOCS.md && git add -A && git commit -qm docs\n"
          + '@ship docs :: docs: Guide :: PLACEHOLDER\n@ship docs :: docs: Guide :: The full description.\n@incomplete',
        base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr', multiPr: true }, githubPollMs: 10,
      }],
    });
    try {
      await expect.poll(async () => (await view(handle)).messages.map((m: any) => m.text).join('\n'), { timeout: 30_000 })
        .toMatch(/shipped: docs as [^\n]*\n[^\n]*shipped: docs as [^\n]*\(updated\)/);
      expect((await view(handle)).subTasks).toHaveLength(1);
      const docs = h.client.workflow.getHandle((await view(handle)).subTasks[0] as string);
      await expect.poll(async () => (await view(docs)).reviewInfo?.pullRequestDescription, { timeout: 30_000 }).toBe('The full description.');
      await expect.poll(async () => { const v = await view(docs); return `${v.stage}/${v.waitingFor?.kind}`; }, { timeout: 30_000 }).toBe('review/human');
      expect(prs).toHaveLength(1);
      await expect.poll(() => prs[0].body, { timeout: 30_000 }).toContain('The full description.');
      expect(prs[0].body).not.toContain('PLACEHOLDER');
    } finally {
      await handle.signal('cancel').catch(() => undefined);
    }
  }, 150_000);

  // tavya-error e5a9fbaf44022fa3 (#1342, karmax PR 1368, 2026-12-18 03:26):
  // the pull request, waiting in Review, took its agent's update and went back
  // to Do, where its run continued as new before moving its worktree. The next
  // run carried "open the pull request" but not the commit to open it at: it
  // pushed and reviewed the branch at the old commit, and GitHub never saw the
  // update while the Reviewer was told it had.
  it('v1.30 moves a pull request to its update when its run continues as new before the move', async () => {
    const repo = await repoWithOrigin('branches-continued');
    const project = (await h.store.createProject('Branches continued', { repos: [repo], remote: 'pr', multiPr: true }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'branches-continued-installation', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: 'branches-continued-repo', owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main',
      private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Continued change', workflow: 'software-dev',
      workflowVersion: '1.30.0', params: { prompt: 'x', multiPr: true, _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const handle = await h.client.workflow.start('softwareDev@1.30.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id, args: [{
        taskId: task.id, projectId: project.id, title: task.title,
        prompt: "@branch docs\n@run cd ../docs && echo '# docs' > DOCS.md && git add -A && git commit -qm docs\n@ship docs\n@incomplete",
        base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr', multiPr: true }, githubPollMs: 10,
        // A run long enough that the pull request's next Do starts a new run.
        continueAfterEvents: 40,
      }],
    });
    try {
      const origin = remoteBySlug.get(SLUG)!;
      await expect.poll(async () => (await view(handle)).subTasks?.length ?? 0, { timeout: 30_000 }).toBe(1);
      const docsId = (await view(handle)).subTasks[0] as string;
      const docs = h.client.workflow.getHandle(docsId);
      await expect.poll(async () => { const v = await view(docs); return `${v.stage}/${v.waitingFor?.kind}`; }, { timeout: 30_000 }).toBe('review/human');
      const firstRun = (await docs.describe()).runId;
      const first = (await git(origin, ['rev-parse', `refs/heads/tavya/${docsId}`])).stdout.trim();
      // The agent opens it again with one more commit while it is in Review.
      await handle.signal('followUp', { id: 'u-more', role: 'user', author: 'user:a', ts: Date.now(),
        text: "More.\n@run cd ../docs && echo 'more' >> DOCS.md && git commit -qam more\n@ship docs\n@incomplete" });
      const checkout = worldRepos((await h.store.currentWorld(task.id)) as any).find((candidate) => candidate.name === 'docs')!;
      await expect.poll(async () => (await git(checkout.root, ['rev-parse', 'HEAD'])).stdout.trim(), { timeout: 30_000 }).not.toBe(first);
      const updated = (await git(checkout.root, ['rev-parse', 'HEAD'])).stdout.trim();
      // Its run continued as new on the way back to Review...
      await expect.poll(async () => (await docs.describe()).runId, { timeout: 30_000 }).not.toBe(firstRun);
      // ...and the update still reaches GitHub, and is what is reviewed and lands.
      await expect.poll(async () => (await git(origin, ['rev-parse', `refs/heads/tavya/${docsId}`])).stdout.trim(), { timeout: 30_000 })
        .toBe(updated);
      await expect.poll(async () => { const v = await view(docs); return `${v.stage}/${v.waitingFor?.kind}`; }, { timeout: 30_000 }).toBe('review/human');
      await docs.signal('confirm');
      expect((await docs.result()).stage).toBe('done');
      expect((await git(origin, ['show', 'main:DOCS.md'])).stdout).toContain('more');
    } finally {
      await handle.signal('cancel').catch(() => undefined);
    }
  }, 150_000);

  // tavya-error 36c8650d5f6ee058 (#1342, karmax PR 1368): the pull request's
  // Reviewer ran `git checkout -q <sha>` in its worktree, detaching HEAD. Every
  // later open_pr moved only that HEAD: the pull request was reviewed at the new
  // commit while its branch, which is what is pushed and lands, stayed behind,
  // and GitHub never saw the update.
  it('v1.30 pushes a branch opened again after an agent detached its pull request\'s worktree', async () => {
    const repo = await repoWithOrigin('branches-detached');
    const project = (await h.store.createProject('Branches detached', { repos: [repo], remote: 'pr', multiPr: true }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'branches-detached-installation', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: 'branches-detached-repo', owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main',
      private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Updated change', workflow: 'software-dev',
      workflowVersion: '1.30.0', params: { prompt: 'x', multiPr: true, _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const handle = await h.client.workflow.start('softwareDev@1.30.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id, args: [{
        taskId: task.id, projectId: project.id, title: task.title,
        prompt: "@branch docs\n@run cd ../docs && echo '# docs' > DOCS.md && git add -A && git commit -qm docs\n@ship docs\n"
          // What its Reviewer did: test the commit it was shown, detached.
          + '@run cd ../.karmax-injection/pull-requests/* && git checkout -q --detach\n'
          + "@run cd ../docs && echo 'more' >> DOCS.md && git commit -qam more\n@ship docs\n@incomplete",
        base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr', multiPr: true }, githubPollMs: 10,
      }],
    });
    try {
      const origin = remoteBySlug.get(SLUG)!;
      await expect.poll(async () => (await view(handle)).messages.map((m: any) => m.text).join('\n'), { timeout: 30_000 })
        .toMatch(/shipped: docs as [^\n]*\(updated\)/);
      const docsId = (await view(handle)).subTasks[0] as string;
      const docs = h.client.workflow.getHandle(docsId);
      const checkout = worldRepos((await h.store.currentWorld(task.id)) as any).find((candidate) => candidate.name === 'docs')!;
      const updated = (await git(checkout.root, ['rev-parse', 'HEAD'])).stdout.trim();
      // The update reaches GitHub: its branch, and the pull request, are at the new commit.
      await expect.poll(async () => (await git(origin, ['rev-parse', `refs/heads/tavya/${docsId}`])).stdout.trim(), { timeout: 30_000 })
        .toBe(updated);
      await expect.poll(async () => { const v = await view(docs); return `${v.stage}/${v.waitingFor?.kind}`; }, { timeout: 30_000 }).toBe('review/human');
      expect(prs).toHaveLength(1);
      // And what lands is what was reviewed.
      await docs.signal('confirm');
      expect((await docs.result()).stage).toBe('done');
      expect((await git(origin, ['show', 'main:DOCS.md'])).stdout).toContain('more');
    } finally {
      await handle.signal('cancel').catch(() => undefined);
    }
  }, 150_000);

  it('opens the PR at the PR stage and closes it once the merge lands', async () => {
    const repo = await repoWithOrigin('app');
    const taskId = newId('task');
    const handle = await h.client.workflow.start('softwareDev@1.8.0', {
      taskQueue: TASK_QUEUE,
      workflowId: taskId,
      args: [{
        taskId,
        projectId: 'p1',
        title: 'Add a greeter',
        // The Do agent commits its own work — without a commit the branch has
        // nothing to propose and GitHub rejects the pull request outright.
        prompt: 'Implement it.\n@write greet.js :: export const g = () => "hi";\n'
          + '@run git add -A && git commit -q -m "add greet.js"\n@review Added greet.js',
        base: 'main',
        target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' },
      }],
    });

    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    expect((await view(handle)).pr).toBeUndefined(); // Review IS the gate; the PR comes after it
    await handle.signal('confirm');
    const result = await handle.result();
    expect(result.stage).toBe('done');

    expect(prs).toHaveLength(1);
    expect(prs[0].title).toBe('Add a greeter');
    expect(prs[0].body).toContain('greet.js'); // the agent's report, in a private repository
    expect(prs[0].head.ref).toBe(`tavya/${taskId}`);
    // The branch reached origin, the merge landed, and the PR was reconciled.
    const origin = path.join(originDir, 'app.git');
    expect((await git(origin, ['rev-parse', '--verify', `tavya/${taskId}`])).code).toBe(0);
    expect((await git(origin, ['show', 'main:greet.js'])).stdout).toContain('export const g');
    expect(prs[0].state).toBe('closed');
    expect(comments.map((c) => c.body).join('\n')).toContain('merged this branch into `main`');

    const final = await view(handle);
    expect(final.prs).toHaveLength(1);
    expect(final.prs[0]).toMatchObject({ slug: SLUG, number: 1, state: 'closed' });
    expect(final.prs[0].repo).toContain('app');
    expect(final.pr.url).toBe(`https://github.com/${SLUG}/pull/1`);
  }, 120_000);

  it('has the Merge agent commit and prepare an uncommitted Do result before opening the PR', async () => {
    const repo = await repoWithOrigin('uncommitted');
    const taskId = newId('task');
    const handle = await h.client.workflow.start('softwareDev@1.11.0', {
      taskQueue: TASK_QUEUE,
      workflowId: taskId,
      args: [{
        taskId,
        projectId: 'p1',
        title: 'Commit before PR',
        // Task 399's exact shape: Do creates the requested file and finishes
        // without committing it. The branch-preparation half of Merge must run
        // before openPr, because GitHub cannot open a PR for a dirty-but-empty
        // branch. The protected-target merge still happens afterwards.
        prompt: '@write kablooga.md :: # Kablooga\n@review Added kablooga.md',
        base: 'main',
        target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' },
      }],
    });

    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    await handle.signal('confirm');
    expect((await handle.result()).stage).toBe('done');

    expect(prs).toHaveLength(1);
    expect(prs[0].head.ref).toBe(`tavya/${taskId}`);
    const origin = path.join(originDir, 'uncommitted.git');
    // The proposed remote branch already contains the Merge agent's commit;
    // preparation did not happen only after the PR had captured an empty head.
    expect((await git(origin, ['show', `tavya/${taskId}:kablooga.md`])).stdout)
      .toContain('# Kablooga');
    expect((await git(origin, ['show', 'main:kablooga.md'])).stdout)
      .toContain('# Kablooga');
    const final = await view(handle);
    const merge = final.transcripts.find((transcript: any) => transcript.role === 'merge');
    expect(merge.messages.map((message: any) => message.text).join('\n')).toMatch(/before opening the pull request/i);
    expect(merge.messages.filter((message: any) => message.role === 'user')).toHaveLength(1); // no duplicate initial Merge turn
  }, 120_000);

  it('v1.13 opens the explicit proposal before Review and merges without a Merge agent', async () => {
    const repo = await repoWithOrigin('github-authoritative');
    const project = (await h.store.createProject('GitHub authoritative', { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: '42', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github', providerId: '77',
      owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main', private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'GitHub merge', workflow: 'software-dev',
      workflowVersion: '1.13.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const taskId = task.id;
    const handle = await h.client.workflow.start('softwareDev@1.13.0', {
      taskQueue: TASK_QUEUE,
      workflowId: taskId,
      args: [{
        taskId, projectId: project.id, title: 'GitHub merge', prompt: '@write proposal.md :: reviewed proposal\n@review Ready',
        base: 'main', target: 'main', project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' },
      }],
    });

    await expect.poll(async () => {
      const current = await view(handle);
      return `${current.stage}/${current.prs?.length ?? 0}`;
    }, { timeout: 30_000 }).toBe('review/1');
    expect(prs[0].state).toBe('open');
    await handle.signal('confirm');
    expect(await handle.result()).toMatchObject({ stage: 'done', sha: prs[0].merge_commit_sha });
    expect(prs[0].state).toBe('closed');
    const final = await view(handle);
    expect(final.pr).toMatchObject({ merged: true, state: 'closed', headSha: prs[0].head.sha });
    expect(final.transcripts.some((transcript: any) => transcript.role === 'merge')).toBe(false);
    expect(final.messages.map((message: any) => message.text).join('\n')).toMatch(/Open PR was refused: the proposal has uncommitted changes/i);
    // GitHub is authoritative, and completion also mirrors its landed target
    // into the enrolled local checkout.
    const origin = path.join(originDir, 'github-authoritative.git');
    expect((await git(origin, ['show', 'main:proposal.md'])).stdout).toContain('reviewed proposal');
    expect((await git(repo, ['rev-parse', 'main'])).stdout.trim())
      .toBe((await git(origin, ['rev-parse', 'main'])).stdout.trim());
  }, 120_000);

  it.each(['recorded checkpoint', 'unrecorded checkpoint'])(
    'publishes an amended %s through real Git and exposes Finish', async (scenario) => {
      const repo = await repoWithOrigin(`checkpoint-${scenario.split(' ')[0]}`);
      const project = (await h.store.createProject(`Checkpoint publication ${scenario}`, { repos: [repo], remote: 'pr' }));
      const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
        installationId: '42', accountLogin: 'acme', accountType: 'Organization' }));
      const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github', providerId: '77',
        owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main', private: true, gitConnectionId: connection.id }));
      (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
      const task = (await h.store.createTask({ projectId: project.id, title: 'Amended checkpoint', workflow: 'software-dev',
        workflowVersion: '1.13.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
        createdBy: { kind: 'user', userId: 'a' } }));
      let turns = 0;
      let amendedHead = '';
      publicationTurn = async (input, ctx) => {
        const checkout = worldRepos(input.world.handle)[0]!;
        const cwd = checkout.root;
        if (++turns === 1) {
          fs.writeFileSync(path.join(cwd, 'proposal.md'), 'original checkpoint\n');
          await gitOrThrow(cwd, ['add', '-A']);
          await gitOrThrow(cwd, ['commit', '-qm', 'checkpoint']);
          // Same broker transport as a parked cloud world: the credential lives
          // in the trusted host and only the bundle leaves the world.
          const origin = remoteBySlug.get(SLUG)!;
          const remoteCheckout = { ...checkout, repo: REMOTE, source: REMOTE, sourceAuthority: 'origin' as const };
          const remoteWorld = Object.assign(Object.create(input.world), {
            handle: { ...input.world.handle, root: cwd, repos: [remoteCheckout] },
            readFileBuffer: (file: string) => fs.promises.readFile(path.join(cwd, file)),
          });
          const result = await brokerPublishBranch(remoteWorld, {
            GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${origin}.insteadOf`, GIT_CONFIG_VALUE_0: REMOTE,
          }, {}, scenario === 'recorded checkpoint' ? recordTaskPublication(h.store, task.id) : undefined);
          expect(result.skipped, JSON.stringify(result.errors)).toEqual([]);
          fs.writeFileSync(path.join(cwd, 'proposal.md'), 'final amended proposal\n');
          await gitOrThrow(cwd, ['add', '-A']);
          await gitOrThrow(cwd, ['commit', '--amend', '--no-edit', '-q']);
          amendedHead = (await git(cwd, ['rev-parse', 'HEAD'])).stdout.trim();
        } else {
          expect(scenario).toBe('unrecorded checkpoint');
          expect(turns).toBe(2);
          expect(input.messages.at(-1)?.text).toMatch(/Open PR needs a branch repair/);
          // The old commit is the agent's superseded checkpoint. Preserve the
          // final tree while reconnecting ancestry, without overwriting origin.
          await gitOrThrow(cwd, ['fetch', 'origin', checkout.branch]);
          await gitOrThrow(cwd, ['merge', '-s', 'ours', '--no-edit', `origin/${checkout.branch}`]);
        }
        ctx.openPr();
        return { termination: { kind: 'success' as const, status: 'completed' }, output: 'Ready for review' };
      };
      const handle = await h.client.workflow.start('softwareDev@1.13.0', {
        taskQueue: TASK_QUEUE, workflowId: task.id,
        args: [{ taskId: task.id, projectId: project.id, title: task.title, prompt: 'Amend the checkpoint',
          base: 'main', target: 'main', project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' } }],
      });
      await expect.poll(async () => {
        const current = await view(handle);
        return `${current.stage}/${current.prs?.length ?? 0}`;
      }, { timeout: 30_000 }).toBe('review/1');
      const review = await view(handle);
      expect(review.status).toBe('waiting');
      expect(review.actions).toContainEqual(expect.objectContaining({ name: 'confirm', label: 'Finish', tip: 'Approve and merge the PR', enabled: true }));
      expect(turns).toBe(scenario === 'recorded checkpoint' ? 1 : 2);
      expect((await h.store.eventsOfType(task.id, 'resolve.auto'))).toHaveLength(0);
      const origin = remoteBySlug.get(SLUG)!;
      const head = (await git(origin, ['rev-parse', `tavya/${task.id}`])).stdout.trim();
      expect(review.pr.headSha).toBe(head);
      expect((await git(origin, ['rev-parse', `${head}^{tree}`])).stdout.trim())
        .toBe((await git(repo, ['rev-parse', `${amendedHead}^{tree}`])).stdout.trim());
      expect(Object.values((await expectedTaskRemoteHeads(h.store, task.id)))).toContain(head);
      await handle.signal('cancel');
      await handle.result();
    }, 120_000);

  // Task #725: GitHub push protection refused a branch whose tests held a
  // realistic fake key. The refusal parked the task for a person with a
  // misleading "advanced remote" error; only the agent can rewrite its commits.
  it('returns a push-protection refusal to the Do agent as a branch repair', async () => {
    const repo = await repoWithOrigin('push-protection');
    const origin = remoteBySlug.get(SLUG)!;
    fs.writeFileSync(path.join(origin, 'hooks', 'pre-receive'), [
      '#!/bin/sh',
      'while read old new ref; do',
      '  if git ls-tree -r --name-only "$new" | grep -qx leak.txt; then',
      '    echo "error: GH013: Repository rule violations found for $ref." >&2',
      '    echo "- GITHUB PUSH PROTECTION" >&2',
      '    echo "    - Push cannot contain secrets" >&2',
      '    echo "      —— Stripe API Key ——————————————" >&2',
      '    echo "       locations:" >&2',
      '    echo "         - commit: $new" >&2',
      '    echo "           path: leak.txt:1" >&2',
      '    exit 1',
      '  fi',
      'done',
    ].join('\n') + '\n', { mode: 0o755 });
    const project = (await h.store.createProject('Push protection', { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: '42', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github', providerId: '77',
      owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main', private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Push protection', workflow: 'software-dev',
      workflowVersion: '1.13.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const repairs: string[] = [];
    publicationTurn = async (input, ctx) => {
      const cwd = worldRepos(input.world.handle)[0]!.root;
      if (!repairs.length && !/branch repair/.test(input.messages.at(-1)?.text ?? '')) {
        fs.writeFileSync(path.join(cwd, 'leak.txt'), 'a realistic fake key\n');
        await gitOrThrow(cwd, ['add', '-A']);
        await gitOrThrow(cwd, ['commit', '-qm', 'proposal']);
      } else {
        repairs.push(input.messages.at(-1)!.text);
        await gitOrThrow(cwd, ['rm', '-q', 'leak.txt']);
        fs.writeFileSync(path.join(cwd, 'clean.txt'), 'assembled at runtime\n');
        await gitOrThrow(cwd, ['add', '-A']);
        await gitOrThrow(cwd, ['commit', '--amend', '--no-edit', '-q']);
      }
      ctx.openPr();
      return { termination: { kind: 'success' as const, status: 'completed' }, output: 'Ready for review' };
    };
    const handle = await h.client.workflow.start('softwareDev@1.13.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id,
      args: [{ taskId: task.id, projectId: project.id, title: task.title, prompt: 'Propose',
        base: 'main', target: 'main', project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' } }],
    });
    await expect.poll(async () => {
      const current = await view(handle);
      return `${current.stage}/${current.status}/${current.prs?.length ?? 0}`;
    }, { timeout: 30_000 }).toBe('review/waiting/1');
    expect(repairs).toHaveLength(1);
    expect(repairs[0]).toMatch(/Open PR needs a branch repair/);
    expect(repairs[0]).toMatch(/GitHub push protection refused .*Stripe API Key \(leak\.txt:1 in [0-9a-f]{12}\)/);
    expect(repairs[0]).not.toMatch(/non-fast-forward|advanced remote/i);
    expect((await h.store.eventsOfType(task.id, 'resolve.auto'))).toHaveLength(0);
    const head = (await git(origin, ['rev-parse', `tavya/${task.id}`])).stdout.trim();
    expect((await git(origin, ['ls-tree', '-r', '--name-only', head])).stdout.split('\n')).toContain('clean.txt');
    expect((await git(origin, ['ls-tree', '-r', '--name-only', head])).stdout.split('\n')).not.toContain('leak.txt');
    await handle.signal('cancel');
    await handle.result();
  }, 120_000);

  // pramana (2026-11-09, task_mw7ofs473f32255012): a branch adding 1.2 GB of
  // data could not be pushed, and Open PR stopped the task for its parent as
  // an error. What a branch contains is its agent's to change, as for a secret.
  it('returns a branch too large to publish to the Do agent as a branch repair', async () => {
    const repo = await repoWithOrigin('too-large');
    const origin = remoteBySlug.get(SLUG)!;
    fs.writeFileSync(path.join(origin, 'hooks', 'pre-receive'), [
      '#!/bin/sh',
      'while read old new ref; do',
      '  if git ls-tree -r --name-only "$new" | grep -qx data.bin; then',
      '    echo "error: File data.bin is 150.00 MB; this exceeds GitHub\'s file size limit of 100.00 MB" >&2',
      '    echo "error: GH001: Large files detected. You may want to try Git Large File Storage - https://git-lfs.github.com." >&2',
      '    exit 1',
      '  fi',
      'done',
    ].join('\n') + '\n', { mode: 0o755 });
    const project = (await h.store.createProject('Too large', { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: '42', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github', providerId: '77',
      owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main', private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Too large', workflow: 'software-dev',
      workflowVersion: '1.13.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const repairs: string[] = [];
    publicationTurn = async (input, ctx) => {
      const cwd = worldRepos(input.world.handle)[0]!.root;
      if (!repairs.length && !/branch repair/.test(input.messages.at(-1)?.text ?? '')) {
        fs.writeFileSync(path.join(cwd, 'data.bin'), 'pretend 150 MB\n');
        await gitOrThrow(cwd, ['add', '-A']);
        await gitOrThrow(cwd, ['commit', '-qm', 'proposal']);
      } else {
        repairs.push(input.messages.at(-1)!.text);
        await gitOrThrow(cwd, ['rm', '-q', 'data.bin']);
        fs.writeFileSync(path.join(cwd, 'fetch-data.sh'), 'regenerates data.bin\n');
        await gitOrThrow(cwd, ['add', '-A']);
        await gitOrThrow(cwd, ['commit', '--amend', '--no-edit', '-q']);
      }
      ctx.openPr();
      return { termination: { kind: 'success' as const, status: 'completed' }, output: 'Ready for review' };
    };
    const handle = await h.client.workflow.start('softwareDev@1.13.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id,
      args: [{ taskId: task.id, projectId: project.id, title: task.title, prompt: 'Propose',
        base: 'main', target: 'main', project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' } }],
    });
    await expect.poll(async () => {
      const current = await view(handle);
      return `${current.stage}/${current.status}/${current.prs?.length ?? 0}`;
    }, { timeout: 30_000 }).toBe('review/waiting/1');
    expect(repairs).toHaveLength(1);
    expect(repairs[0]).toMatch(/Open PR needs a branch repair/);
    expect(repairs[0]).toMatch(/is too large to publish: GitHub refused it: File data\.bin is 150\.00 MB/);
    expect(repairs[0]).toMatch(/remove those files from every commit/);
    expect((await h.store.eventsOfType(task.id, 'resolve.auto'))).toHaveLength(0);
    const head = (await git(origin, ['rev-parse', `tavya/${task.id}`])).stdout.trim();
    expect((await git(origin, ['ls-tree', '-r', '--name-only', head])).stdout.split('\n')).not.toContain('data.bin');
    await handle.signal('cancel');
    await handle.result();
  }, 120_000);

  it('v1.22 restores a cancelled Review by reopening the same exact PR before Review', async () => {
    const repo = await repoWithOrigin('cancelled-review-restore');
    const project = (await h.store.createProject('Cancelled Review restore', { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'restore-installation', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: 'restore-repo', owner: 'acme', name: 'pipeline', sshUrl: REMOTE,
      defaultBranch: 'main', private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({
      projectId: project.id,
      title: 'Restore cancelled Review',
      workflow: 'software-dev',
      workflowVersion: '1.22.0',
      params: { prompt: 'restore it', base: 'main', target: 'main', repos: [repo], remote: 'pr', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' },
    }));
    const handle = await h.client.workflow.start('softwareDev@1.22.0', {
      taskQueue: TASK_QUEUE,
      workflowId: task.id,
      args: [{
        taskId: task.id,
        projectId: project.id,
        title: task.title,
        prompt: '@write restored.md :: exact proposal\n@run git add -A && git commit -q -m proposal\n@openpr',
        base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' },
      }],
    });

    await expect.poll(async () => `${(await view(handle)).stage}/${(await view(handle)).prs?.length ?? 0}`,
      { timeout: 30_000 }).toBe('review/1');
    const reviewed = { number: prs[0].number, head: prs[0].head.sha };
    await handle.signal('cancel');
    expect((await handle.result()).stage).toBe('cancelled');
    expect(prs[0].state).toBe('closed');
    expect((await h.store.getTask(task.id))?.lastView?.state.recoveryWorld).toBeTruthy();

    const token = (await h.tokens.mintPrincipal('user:a', ['*'], project.id)).token;
    expect((await h.store.effectiveProjectConfig(project)).remote).toBe('pr');
    const restoring = await h.api.moveTaskStage(token, task.id, 'review');
    expect(restoring).toMatchObject({ stage: 'pr', state: { restoringTo: 'review' } });
    await expect.poll(async () => {
      const current = (await h.store.getTask(task.id))?.lastView;
      return `${current?.stage}/${current?.prs?.length ?? 0}/${current?.prs?.[0]?.state}`;
    }, { timeout: 30_000 }).toBe('review/1/open');
    expect(prs).toHaveLength(1);
    expect(prs[0]).toMatchObject({ number: reviewed.number, state: 'open' });
    expect(prs[0].head.sha).toBe(reviewed.head);

    await h.api.signalTask(token, task.id, 'confirm');
    await expect.poll(async () => (await h.store.getTask(task.id))?.lastView?.stage, { timeout: 30_000 }).toBe('done');
  }, 120_000);

  it('v1.23 keeps a manually merged PR marked merged when its task is cancelled', async () => {
    const repo = await repoWithOrigin('manual-merge-before-cancel');
    const taskId = newId('task');
    const handle = await h.client.workflow.start('softwareDev@1.23.0', {
      taskQueue: TASK_QUEUE,
      workflowId: taskId,
      args: [{
        taskId,
        projectId: 'p1',
        title: 'Manual merge before cancel',
        prompt: '@write manual.md :: merged on GitHub\n@run git add -A && git commit -q -m manual\n@openpr',
        base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' },
      }],
    });

    await expect.poll(async () => `${(await view(handle)).stage}/${prs.length}`,
      { timeout: 30_000 }).toBe('review/1');
    prs[0].state = 'closed';
    prs[0].merged_at = new Date().toISOString();

    await handle.signal('cancel');
    await expect(handle.result()).resolves.toMatchObject({ stage: 'cancelled' });
    const final = await view(handle);
    expect(final.pr).toMatchObject({ state: 'closed', merged: true });
    expect(final.prs[0]).toMatchObject({ state: 'closed', merged: true });
  }, 120_000);

  it('v1.14 returns terminal CI failures to Do with failed-check context, then reviews the repaired head again', async () => {
    const repo = await repoWithOrigin('github-ci-repair');
    const project = (await h.store.createProject('GitHub CI repair', { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: '42', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github', providerId: '77',
      owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main', private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Repair failing CI', workflow: 'software-dev',
      workflowVersion: '1.14.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const handle = await h.client.workflow.start('softwareDev@1.14.0', {
      taskQueue: TASK_QUEUE,
      workflowId: task.id,
      args: [{
        taskId: task.id, projectId: project.id, title: 'Repair failing CI',
        prompt: '@write ci.md :: tested proposal\n@review Ready for CI', base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' },
        githubPollMs: 10,
      }],
    });

    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    actionsJobConclusion = 'failure';
    actionsJobLog = [
      'FAIL tests/web-console-ux.test.ts:54 reconnect behavior',
      'AssertionError: expected app.js to contain if (wsHadDropped) { refreshTasks()',
      'Received source fixtures: billing payment spending limit budget prepaid;',
      'quota for Actions minutes and included minutes; Actions is disabled; workflows are disabled;',
      'no hosted runners; not permitted to use this action; resource not accessible by integration;',
      'requires approval; approve and run; action required.',
    ].join('\n');
    // Task 278: GitHub repeats test errors as check annotations. The payment
    // identifier in that source excerpt must not turn CI repair into billing.
    checkAnnotations = [{ path: 'tests/web-regressions.test.ts', start_line: 14,
      annotation_level: 'failure',
      message: 'ReferenceError: taskRecord is not defined\n taskPaymentsHtml("tp-payments", true)\n' +
        'Expected "recent account payments have failed"; "Actions is disabled"; "requires approval"; ' +
        '"The hosted runner lost communication with the server"; "Canceling since a higher priority waiting request exists"',
    }];
    githubReadiness = {
      mergeStateStatus: 'UNSTABLE',
      statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{
        __typename: 'CheckRun', databaseId: 99, name: 'unit tests', status: 'COMPLETED', conclusion: 'FAILURE',
        detailsUrl: `https://github.com/${SLUG}/actions/runs/42/job/99`,
      }] } },
    };
    const beforeLanding = (await h.store.eventsSince(task.id, 0)).at(-1)?.seq ?? 0;
    await handle.signal('confirm');
    // A failing test the change does not touch is rerun once first (#1140); it fails again.
    await expect.poll(() => actionsReruns, { timeout: 30_000 }).toBe(1);
    actionsRunAttempt = 2;

    await expect.poll(async () => {
      const current = await view(handle);
      const context = current.messages.map((message: any) => message.text).join('\n');
      return `${current.stage}/${/web-console-ux\.test\.ts:54.*wsHadDropped.*refreshTasks/is.test(context)}`;
    }, { timeout: 30_000 }).toBe('review/true');
    const repairViews = (await h.store.eventsSince(task.id, beforeLanding))
      .filter((event) => event.type === 'view.updated').map((event) => event.payload);
    expect(repairViews).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: 'do', status: 'active' }),
    ]));
    expect((await h.store.eventsSince(task.id, beforeLanding))
      .filter((event) => event.type === 'github.ci.repair-requested')).toHaveLength(1);
    const repaired = await view(handle);
    expect(annotationReads).toBeGreaterThan(0);
    expect(repaired.prs).toHaveLength(1);
    expect(repaired.messages.map((message: any) => message.text).join('\n'))
      .toMatch(/Classification: revision.*repair the proposal/is);
    githubReadiness = {};
    await handle.signal('confirm');
    expect(await handle.result()).toMatchObject({ stage: 'done', sha: prs[0].merge_commit_sha });
  }, 120_000);

  it('reruns one transient Actions failure on the exact PR head without asking the agent to edit code', async () => {
    const repo = await repoWithOrigin('github-transient-ci');
    const project = (await h.store.createProject('Transient GitHub CI', { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'transient-actions', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github', providerId: 'transient-repo',
      owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main', private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Retry transient CI', workflow: 'software-dev',
      workflowVersion: '1.16.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const handle = await h.client.workflow.start('softwareDev@1.16.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id, args: [{
        taskId: task.id, projectId: project.id, title: task.title,
        prompt: '@write transient.md :: no code defect\n@review Ready', base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' }, githubPollMs: 25,
      }],
    });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    githubReadiness = {
      mergeStateStatus: 'UNSTABLE',
      statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{
        __typename: 'CheckRun', name: 'unit tests', status: 'COMPLETED', conclusion: 'TIMED_OUT',
        detailsUrl: `https://github.com/${SLUG}/actions/runs/42/job/99`,
      }] } },
    };
    await handle.signal('confirm');
    await expect.poll(() => actionsReruns, { timeout: 30_000 }).toBe(1);
    await expect.poll(async () => (await view(handle)).waitingFor?.detail, { timeout: 30_000 })
      .toMatch(/^GitHub’s runner shut down mid-job\. Not this change: it failed before any of its code ran\. Rerunning the failed jobs\./);
    expect((await h.store.eventsSince(task.id, 0)).filter((event) => event.type === 'github.ci.rerun-requested')).toHaveLength(1);
    // GitHub now reports the same exact head green. No Do repair/re-review turn
    // was needed for a provider interruption.
    githubReadiness = {};
    expect(await handle.result()).toMatchObject({ stage: 'done' });
    expect(actionsReruns).toBe(1);
  }, 120_000);

  // Task 389: a failed step went to Do, which judged it unrelated and resubmitted
  // the exact head. Only a new run could change GitHub's answer, yet nothing
  // started one, so the task polled 20 times and handed a person the raw log.
  it('reruns failed CI once when the CI repair resubmits the exact head, then lands', async () => {
    const repo = await repoWithOrigin('github-unchanged-repair');
    const project = (await h.store.createProject('Unchanged CI repair', { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'unchanged-repair', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: 'unchanged-repair-repo', owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main',
      private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Unrelated CI failure', workflow: 'software-dev',
      workflowVersion: '1.26.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const handle = await h.client.workflow.start('softwareDev@1.26.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id, args: [{
        taskId: task.id, projectId: project.id, title: task.title,
        prompt: '@write unrelated.md :: correct proposal\n@review Ready', base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' }, githubPollMs: 10,
      }],
    });
    ciStaysRedThroughIntegration = true;
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    actionsJobConclusion = 'failure';
    actionsJobLog = 'FAIL tests/unrelated.test.ts > times out\nAssertionError: expected \'do\' to be \'review\'\n';
    githubReadiness = {
      mergeStateStatus: 'UNSTABLE',
      statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{
        __typename: 'CheckRun', name: 'unit tests', status: 'COMPLETED', conclusion: 'FAILURE',
        detailsUrl: `https://github.com/${SLUG}/actions/runs/42/job/99`,
      }] } },
    };
    const head = prs[0].head.sha;
    await handle.signal('confirm');

    // A failing test the change does not touch is rerun once first (#1140); it fails again.
    await expect.poll(() => actionsReruns, { timeout: 30_000 }).toBe(1);
    actionsRunAttempt = 2;
    await expect.poll(() => actionsReruns, { timeout: 30_000 }).toBe(2);
    const events = await h.store.eventsSince(task.id, 0);
    expect(events.filter((event) => event.type === 'github.ci.repair-requested')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'github.ci.rerun-requested')).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ runId: 42, observedAttempt: 1, reason: 'flake-check' }) }),
      expect.objectContaining({ payload: expect.objectContaining({ runId: 42, observedAttempt: 2, reason: 'unchanged-after-repair' }) }),
    ]);
    expect(prs[0].head.sha).toBe(head);
    // The rerun passes on the same head.
    actionsRunAttempt = 3;
    actionsRunConclusion = 'success';
    actionsJobConclusion = 'success';
    githubReadiness = {};
    expect(await handle.result()).toMatchObject({ stage: 'done' });
    expect(actionsReruns).toBe(2);
    // No person was asked anything after the initial Review.
    expect((await h.store.eventsSince(task.id, 0)).filter((event) => event.type === 'view.updated'
      && event.payload?.waitingFor === 'human' && event.payload?.stage !== 'review')).toHaveLength(0);
  }, 120_000);

  // Task 450 (2026-10-01): another task's PR landed 3 s before this one's
  // fallback merge, so GitHub answered UNKNOWN while it recomputed. The
  // landing watcher compared preflights, and GitHub's PR `baseRefOid` never
  // moved, so the settled answer matched the pre-move preflight exactly: the
  // task held the front slot for hours and every task behind it waited.
  it('lands when the target moves between the landing preflight and the merge', async () => {
    const repo = await repoWithOrigin('github-target-moved');
    const project = (await h.store.createProject('Target moved before landing', { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'target-moved', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: 'target-moved-repo', owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main',
      private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Land after a neighbour', workflow: 'software-dev',
      workflowVersion: '1.26.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const handle = await h.client.workflow.start('softwareDev@1.26.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id, args: [{
        taskId: task.id, projectId: project.id, title: task.title,
        prompt: '@write neighbour.md :: reviewed proposal\n@review Ready', base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' }, githubPollMs: 10,
      }],
    });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    // The preflight has passed when the provider is asked to take the PR.
    beforeEnqueue = async () => {
      const origin = remoteBySlug.get(SLUG)!;
      const landed = (await gitOrThrow(origin, ['-c', 'user.name=Neighbour', '-c', 'user.email=neighbour@example.test',
        'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'Another task landed'])).trim();
      await gitOrThrow(origin, ['update-ref', 'refs/heads/main', landed]);
      githubRecomputingReads = 1;
    };
    await handle.signal('confirm');

    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('done');
    expect(prs[0]).toMatchObject({ state: 'closed', merged_at: expect.any(String) });
    expect((await h.store.eventsSince(task.id, 0)).some((event) => event.type === 'view.updated'
      && /still computing landing readiness/.test(String(event.payload?.waitingDetail ?? '')))).toBe(true);
  }, 120_000);

  it('asks a person, briefly, only when CI fails again after that rerun', async () => {
    const repo = await repoWithOrigin('github-unchanged-repair-refail');
    const project = (await h.store.createProject('Unchanged CI repair fails again', { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'unchanged-repair-refail', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: 'unchanged-repair-refail-repo', owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main',
      private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Reproducible CI failure', workflow: 'software-dev',
      workflowVersion: '1.26.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const handle = await h.client.workflow.start('softwareDev@1.26.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id, args: [{
        taskId: task.id, projectId: project.id, title: task.title,
        prompt: '@write refail.md :: proposal\n@review Ready', base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' }, githubPollMs: 10,
      }],
    });
    ciStaysRedThroughIntegration = true;
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    actionsJobConclusion = 'failure';
    actionsJobLog = `FAIL tests/unrelated.test.ts > times out\n${'noisy runner output\n'.repeat(2_000)}`;
    githubReadiness = {
      mergeStateStatus: 'UNSTABLE',
      statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{
        __typename: 'CheckRun', name: 'unit tests', status: 'COMPLETED', conclusion: 'FAILURE',
        detailsUrl: `https://github.com/${SLUG}/actions/runs/42/job/99`,
      }] } },
    };
    await handle.signal('confirm');
    // The log's tail names no test, so it goes to Do at once (which finds
    // nothing to change), then is rerun once.
    await expect.poll(() => actionsReruns, { timeout: 30_000 }).toBe(1);
    // The rerun fails the same way.
    actionsRunAttempt = 2;

    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 30_000 }).toBe('human');
    const waiting = (await view(handle)).waitingFor!;
    expect(waiting.summary).toBe('CI failed again after a rerun');
    expect(waiting.reason).toBe('ci');
    expect(waiting.detail).toMatch(/found nothing to fix in this change, and it failed again after a rerun/i);
    expect(waiting.detail).toContain(`https://github.com/${SLUG}/actions/runs/42`);
    expect(waiting.detail).toContain('unit tests');
    expect(waiting.detail).not.toContain('noisy runner output');
    expect(waiting.detail!.length).toBeLessThan(1_000);
    expect(actionsReruns).toBe(1);
    await handle.signal('cancel');
    await expect(handle.result()).resolves.toMatchObject({ stage: 'cancelled' });
  }, 120_000);

  // Task 597: the failure was master's, and its fix landed on master while the
  // PR kept failing a rerun of a head without it. Asking a person to Confirm
  // only re-read that failure, so the task never landed.
  it('brings a moved target into the PR instead of asking a person when CI fails again', async () => {
    const repo = await repoWithOrigin('github-refail-target-moved');
    const project = (await h.store.createProject('CI fixed on the target', { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'refail-target-moved', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: 'refail-target-moved-repo', owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main',
      private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Fixed on the target', workflow: 'software-dev',
      workflowVersion: '1.26.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const handle = await h.client.workflow.start('softwareDev@1.26.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id, args: [{
        taskId: task.id, projectId: project.id, title: task.title,
        prompt: '@write moved.md :: proposal\n@review Ready', base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' }, githubPollMs: 10,
      }],
    });
    ciStaysRedThroughIntegration = true;
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    actionsJobConclusion = 'failure';
    actionsJobLog = 'FAIL rehearse > restore leaves the app unhealthy\n';
    githubReadiness = {
      mergeStateStatus: 'UNSTABLE',
      statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{
        __typename: 'CheckRun', name: 'rehearse', status: 'COMPLETED', conclusion: 'FAILURE',
        detailsUrl: `https://github.com/${SLUG}/actions/runs/42/job/99`,
      }] } },
    };
    const reviewed = prs[0].head.sha;
    await handle.signal('confirm');
    // The target has not moved yet: the unchanged head is rerun, as before.
    await expect.poll(() => actionsReruns, { timeout: 30_000 }).toBe(1);
    expect(branchUpdates).toBe(0);

    // The fix lands on the target, and the rerun of the old head fails again.
    const origin = remoteBySlug.get(SLUG) ?? await remoteForBranch(prs[0].head.ref, SLUG);
    const fixed = (await gitOrThrow(origin!, ['-c', 'user.name=Neighbour', '-c', 'user.email=neighbour@example.test',
      'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'Fix the restore'])).trim();
    await gitOrThrow(origin!, ['update-ref', 'refs/heads/main', fixed]);
    afterBranchUpdate = () => { githubReadiness = {}; };
    actionsRunAttempt = 2;

    expect(await handle.result()).toMatchObject({ stage: 'done' });
    expect(branchUpdates).toBe(1);
    expect(actionsReruns).toBe(1);
    expect(prs[0].head.sha).not.toBe(reviewed);
    expect((await gitOrThrow(origin!, ['merge-base', '--is-ancestor', fixed, prs[0].head.sha])).trim()).toBe('');
    const events = await h.store.eventsSince(task.id, 0);
    expect(events.filter((event) => event.type === 'github.pr.branch-updated')).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ previousHeadSha: reviewed, headSha: prs[0].head.sha }) }),
    ]);
    // Nobody was asked to weigh a failure the target had already fixed.
    expect(events.filter((event) => event.type === 'view.updated'
      && event.payload?.waitingFor === 'human' && event.payload?.stage !== 'review')).toHaveLength(0);
  }, 120_000);

  // Task 603: a test shard ran past its timeout on every rerun of the same
  // head while the fix (rebalanced shards) landed on the target.
  it('brings a moved target in instead of asking a person when reruns stay transiently broken', async () => {
    const repo = await repoWithOrigin('github-transient-target-moved');
    const project = (await h.store.createProject('Transient CI fixed on the target', { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'transient-target-moved', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: 'transient-target-moved-repo', owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main',
      private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Shard timeout', workflow: 'software-dev',
      workflowVersion: '1.26.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const handle = await h.client.workflow.start('softwareDev@1.26.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id, args: [{
        taskId: task.id, projectId: project.id, title: task.title,
        prompt: '@write shard.md :: proposal\n@review Ready', base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' }, githubPollMs: 10,
      }],
    });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    githubReadiness = {
      mergeStateStatus: 'UNSTABLE',
      statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{
        __typename: 'CheckRun', name: 'tests 4/5', status: 'COMPLETED', conclusion: 'TIMED_OUT',
        detailsUrl: `https://github.com/${SLUG}/actions/runs/42/job/99`,
      }] } },
    };
    const reviewed = prs[0].head.sha;
    await handle.signal('confirm');
    await expect.poll(() => actionsReruns, { timeout: 30_000 }).toBe(1);
    actionsRunAttempt = 2;
    await expect.poll(() => actionsReruns, { timeout: 30_000 }).toBe(2);
    actionsRunAttempt = 3;
    await expect.poll(() => actionsReruns, { timeout: 30_000 }).toBe(3);
    expect(branchUpdates).toBe(0);

    // The fix lands on the target, and the third rerun times out again.
    const origin = remoteBySlug.get(SLUG) ?? await remoteForBranch(prs[0].head.ref, SLUG);
    const fixed = (await gitOrThrow(origin!, ['-c', 'user.name=Neighbour', '-c', 'user.email=neighbour@example.test',
      'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'Rebalance the shards'])).trim();
    await gitOrThrow(origin!, ['update-ref', 'refs/heads/main', fixed]);
    afterBranchUpdate = () => { githubReadiness = {}; };
    actionsRunAttempt = 4;

    expect(await handle.result()).toMatchObject({ stage: 'done' });
    expect(branchUpdates).toBe(1);
    expect(actionsReruns).toBe(3);
    expect(prs[0].head.sha).not.toBe(reviewed);
    expect((await h.store.eventsSince(task.id, 0)).filter((event) => event.type === 'view.updated'
      && event.payload?.waitingFor === 'human' && event.payload?.stage !== 'review')).toHaveLength(0);
  }, 120_000);

  it.each([
    ['action_required', 'GitHub Actions action required'],
    ['startup_failure', 'GitHub Actions failure needs inspection'],
    ['failure', 'GitHub Actions failure needs inspection'],
  ])('projects a structured %s hold with neutral status and durable evidence', async (conclusion, summary) => {
    const repo = await repoWithOrigin(`github-${conclusion}`);
    const project = (await h.store.createProject(`GitHub ${conclusion}`, { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'action-required', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: 'action-required-repo', owner: 'acme', name: 'pipeline', sshUrl: REMOTE,
      defaultBranch: 'main', private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Approve GitHub Actions', workflow: 'software-dev',
      workflowVersion: '1.21.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const handle = await h.client.workflow.start('softwareDev@1.21.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id, args: [{
        taskId: task.id, projectId: project.id, title: task.title,
        prompt: '@write approval.md :: exact proposal\n@review Ready', base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' }, githubPollMs: 25,
      }],
    });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    actionsRunConclusion = conclusion;
    actionsHaveSteps = false;
    actionsJobConclusion = conclusion;
    actionsJobLog = 'Unrecognized provider diagnostic: account locked due to a billing issue.\n';
    githubReadiness = {
      mergeStateStatus: 'UNSTABLE',
      statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{
        __typename: 'CheckRun', name: 'unit tests', status: 'COMPLETED', conclusion: conclusion.toUpperCase(),
        detailsUrl: `https://github.com/${SLUG}/actions/runs/42/job/99`,
      }] } },
    };
    await handle.signal('confirm');

    await expect.poll(async () => (await view(handle)).waitingFor, { timeout: 30_000 }).toMatchObject({
      kind: 'human',
      summary,
      detail: expect.stringMatching(new RegExp(`run CI #1.*concluded ${conclusion}.*Inspect`, 'is')),
    });
    // Person-facing: the brief form, never the provider log.
    expect((await view(handle)).waitingFor?.detail).not.toContain('billing issue');
    // The workflow query is live state; publishView persists the projection in
    // the following activity. Wait for that durable boundary instead of racing
    // the worker immediately after the query observes the hold.
    await expect.poll(async () => (await h.store.getTask(task.id))?.lastView?.waitingFor, { timeout: 30_000 }).toMatchObject({
      kind: 'human', summary,
    });
    const waitEvent = (await h.store.eventsSince(task.id, 0)).findLast((event) =>
      event.type === 'view.updated' && event.payload?.waitingSummary === summary);
    expect(waitEvent?.payload).toMatchObject({ waitingFor: 'human', waitingSummary: summary });

    expect(actionsReruns).toBe(0);
    expect((await h.store.eventsSince(task.id, 0)).filter(event => event.type === 'github.ci.repair-requested')).toHaveLength(0);
    await handle.signal('cancel');
    await expect(handle.result()).resolves.toMatchObject({ stage: 'cancelled' });
  }, 120_000);

  it('accepts a successful exact-revision replacement for superseded CI without reopening the proposal', async () => {
    const repo = await repoWithOrigin('github-superseded-ci');
    const project = (await h.store.createProject('Superseded GitHub CI', { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'superseded-actions', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github', providerId: 'superseded-repo',
      owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main', private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Ignore superseded CI', workflow: 'software-dev',
      workflowVersion: '1.16.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const handle = await h.client.workflow.start('softwareDev@1.16.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id, args: [{
        taskId: task.id, projectId: project.id, title: task.title,
        prompt: '@write superseded.md :: exact proposal\n@review Ready', base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' }, githubPollMs: 25,
      }],
    });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    actionsRunConclusion = 'cancelled';
    actionsJobConclusion = 'cancelled';
    actionsJobLog = 'Canceling since a higher priority waiting request for CI-refs/pull/106/merge exists\n';
    actionsReplacementSuccess = true;
    githubReadiness = {
      mergeStateStatus: 'CLEAN',
      statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{
        __typename: 'CheckRun', name: 'unit tests', status: 'COMPLETED', conclusion: 'CANCELLED',
        detailsUrl: `https://github.com/${SLUG}/actions/runs/42/job/99`,
      }] } },
    };
    await handle.signal('confirm');
    await expect(handle.result()).resolves.toMatchObject({ stage: 'done' });
    expect(actionsReruns).toBe(0);
    expect((await h.store.eventsSince(task.id, 0)).filter((event) => event.type === 'github.ci.superseded'))
      .toEqual([expect.objectContaining({ payload: expect.objectContaining({ runId: 42, supersedingRunId: 43 }) })]);
    expect((await view(handle)).messages.map((message: any) => message.text).join('\n'))
      .not.toMatch(/repair it against the newest target/i);
  }, 120_000);

  it('lands from a newer successful check-rollup duplicate when Actions inspection is forbidden', async () => {
    const repo = await repoWithOrigin('github-actions-forbidden');
    const project = (await h.store.createProject('Forbidden GitHub Actions inspection', { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'forbidden-actions', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github', providerId: 'forbidden-repo',
      owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main', private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Explain missing Actions access', workflow: 'software-dev',
      workflowVersion: '1.16.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const handle = await h.client.workflow.start('softwareDev@1.16.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id, args: [{
        taskId: task.id, projectId: project.id, title: task.title,
        prompt: '@write forbidden.md :: exact proposal\n@review Ready', base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' }, githubPollMs: 25,
      }],
    });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    actionsInspectionForbidden = true;
    githubReadiness = {
      mergeStateStatus: 'CLEAN',
      statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [
        { __typename: 'CheckRun', databaseId: 98, name: 'unit tests', status: 'COMPLETED', conclusion: 'CANCELLED',
          startedAt: '2026-08-10T00:00:00Z', completedAt: '2026-08-10T00:01:00Z',
          detailsUrl: `https://github.com/${SLUG}/actions/runs/42/job/98`,
          checkSuite: { app: { id: 'APP_actions' } } },
        { __typename: 'CheckRun', databaseId: 99, name: 'unit tests', status: 'COMPLETED', conclusion: 'SUCCESS',
          startedAt: '2026-08-10T00:02:00Z', completedAt: '2026-08-10T00:03:00Z',
          detailsUrl: `https://github.com/${SLUG}/actions/runs/43/job/99`,
          checkSuite: { app: { id: 'APP_actions' } } },
      ] } },
    };
    await handle.signal('confirm');
    await expect(handle.result()).resolves.toMatchObject({ stage: 'done' });
    expect(actionsReruns).toBe(0);
  }, 120_000);

  it('bounds a structured cancellation with no visible replacement outside landing admission', async () => {
    const repo = await repoWithOrigin('github-actions-forbidden-bounded');
    const project = (await h.store.createProject('Bound forbidden GitHub Actions inspection', { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'forbidden-actions-bounded', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github', providerId: 'forbidden-repo-bounded',
      owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main', private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Bound unavailable Actions inspection', workflow: 'software-dev',
      workflowVersion: '1.16.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const handle = await h.client.workflow.start('softwareDev@1.16.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id, args: [{
        taskId: task.id, projectId: project.id, title: task.title,
        prompt: '@write bounded.md :: exact proposal\n@review Ready', base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' }, githubPollMs: 25,
      }],
    });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    actionsInspectionForbidden = true;
    githubReadiness = {
      mergeStateStatus: 'CLEAN',
      statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{
        __typename: 'CheckRun', name: 'unit tests', status: 'COMPLETED', conclusion: 'CANCELLED',
        detailsUrl: `https://github.com/${SLUG}/actions/runs/42/job/98`,
        description: 'Canceling since a higher priority waiting request for CI-refs/pull/106/merge exists',
      }] } },
    };
    const key = githubRequiredCheckKey({ repository: SLUG, pullRequest: 1,
      headSha: prs[0]!.head.sha, workflowId: 0, check: 'unit tests' });
    for (let poll = 1; poll < 20; poll++) (await h.store.appendEvent({
      taskId: task.id, type: 'github.ci.external-wait', ts: poll,
      payload: { key, slug: SLUG, number: 1, candidateHead: prs[0]!.head.sha, poll },
    }));
    await handle.signal('confirm');
    await expect.poll(async () => (await view(handle)).waitingFor?.detail, { timeout: 30_000 })
      .toMatch(/same externally blocked CI state after 20 bounded observations.*owns no admission slot/is);
    const current = await view(handle);
    expect(current.stage).toBe('merge');
    expect(current.waitingFor?.kind).toBe('human');
    expect(current.state?.mergeDomain).toBeUndefined();
    await handle.signal('cancel');
    await expect(handle.result()).resolves.toMatchObject({ stage: 'cancelled' });
  }, 120_000);

  it('v1.16 preserves intent authorization and automatically reviews a CI repair before landing', async () => {
    const repo = await repoWithOrigin('github-intent-repair');
    const project = (await h.store.createProject('Intent-authorized CI repair', { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: '53', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github', providerId: '88',
      owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main', private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Repair without human churn', workflow: 'software-dev',
      workflowVersion: '1.16.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const handle = await h.client.workflow.start('softwareDev@1.16.0', {
      taskQueue: TASK_QUEUE,
      workflowId: task.id,
      args: [{
        taskId: task.id, projectId: project.id, title: 'Repair without human churn',
        prompt: '@write intent.md :: repaired proposal\n@review Ready for intent review',
        base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' },
        githubPollMs: 10,
      }],
    });

    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    githubReadiness = {
      mergeStateStatus: 'UNSTABLE',
      statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{
        __typename: 'CheckRun', name: 'integration tests', status: 'COMPLETED', conclusion: 'FAILURE',
        detailsUrl: 'https://github.test/checks/intent-repair',
      }] } },
    };
    await handle.signal('confirm');

    await expect.poll(async () => {
      const current = await view(handle);
      return JSON.stringify({
        stage: current.stage,
        status: current.status,
        waitingFor: current.waitingFor,
        landing: current.landing,
        lastMessage: current.messages.at(-1)?.text,
      });
    }, { timeout: 30_000 }).toContain('"stage":"done"');
    expect(await handle.result()).toMatchObject({ stage: 'done', sha: prs[0].merge_commit_sha });
    const final = await view(handle);
    expect(final.landing).toMatchObject({ authorization: 'authorized', validation: 'passed', provider: 'none' });
    expect(final.transcripts.find((transcript: any) => transcript.role === 'confirm')?.messages
      .some((message: any) => message.text.includes('AUTOMATED INTEGRATION-REPAIR review'))).toBe(true);
    expect(final.messages.map((message: any) => message.text).join('\n')).toMatch(/intent authorization is preserved/i);
  }, 120_000);

  it('v1.16 releases the krmax admission queue after GitHub accepts durable queue ownership', async () => {
    const repo = await repoWithOrigin('github-provider-queue');
    const project = (await h.store.createProject('Provider-owned queue', { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: '54', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github', providerId: '89',
      owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main', private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Queue without blocking', workflow: 'software-dev',
      workflowVersion: '1.16.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    useMergeQueue = true;
    const handle = await h.client.workflow.start('softwareDev@1.16.0', {
      taskQueue: TASK_QUEUE,
      workflowId: task.id,
      args: [{
        taskId: task.id, projectId: project.id, title: 'Queue without blocking',
        prompt: '@write queued.md :: provider queue\n@review Ready', base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' },
        githubPollMs: 50,
      }],
    });

    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    await handle.signal('confirm');
    await expect.poll(async () => {
      const current = await view(handle);
      return `${current.stage}/${current.waitingFor?.kind}/${current.landing?.provider}`
        + `/${current.mergeQueue === undefined}/${current.state.mergeDomains === undefined}/${current.state.mergeDomain === undefined}`;
    }, { timeout: 30_000 }).toMatch(/merge\/github\/(queued|validating)\/true\/true\/true/);
    await handle.signal('cancel');
    await expect(handle.result()).resolves.toMatchObject({ stage: 'cancelled' });
  }, 120_000);

  it('v1.26 keeps sibling PRs independently queued and cancelling one does not withdraw the other', async () => {
    const repo = await repoWithOrigin('kept-provider-attempts');
    const project = (await h.store.createProject('Kept provider attempts', { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'kept-attempts', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github', providerId: 'kept-attempts',
      owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main', private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const first = (await h.store.createTask({ projectId: project.id, title: 'Provider attempt A', workflow: 'software-dev', workflowVersion: '1.26.0',
      params: { prompt: 'A', _githubAccountId: 'a-github' }, createdBy: { kind: 'user', userId: 'a' } }));
    const second = (await h.store.createTask({ projectId: project.id, title: 'Provider attempt B', workflow: 'software-dev', workflowVersion: '1.26.0',
      params: { prompt: 'B', _githubAccountId: 'a-github' }, createdBy: { kind: 'user', userId: 'a' }, intentId: first.intentId }));
    (await h.store.setSettings(project.id, '__common__', { otherAttempts: 'keep' }));
    useMergeQueue = true;
    const handles = await Promise.all([first, second].map((task, index) => h.client.workflow.start('softwareDev@1.26.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id,
      args: [{
        taskId: task.id, intentId: first.intentId, projectId: project.id, title: task.title,
        prompt: `@write proposal-${index}.md :: attempt ${index}\n@run git add -A && git commit -q -m proposal\n@openpr`,
        base: 'main', target: 'main', githubPollMs: 50,
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' },
      }],
    })));
    try {
      for (const handle of handles) await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
      await Promise.all(handles.map((handle) => handle.signal('confirm')));
      await expect.poll(() => prs.filter((pr) => pr.queueAccepted).length, { timeout: 30_000 }).toBe(2);
      for (const handle of handles) {
        await expect.poll(async () => {
          const current = await view(handle);
          return Object.values(current.landing?.participants ?? {}).map((item: any) => `${item.owner}:${item.state}`);
        }, { timeout: 30_000 }).toEqual(['provider:queued']);
        expect((await view(handle)).state.mergeDomains).toBeUndefined();
      }
      const group = (await h.store.attemptGroup(first.id))!;
      const cancelledIndex = group.committedAttemptId === first.id ? 0 : 1;
      const survivorIndex = 1 - cancelledIndex;
      const cancelledTask = [first, second][cancelledIndex]!;
      const survivor = [first, second][survivorIndex]!;
      const cancelledPr = prs.find((pr) => pr.head.ref === `tavya/${cancelledTask.id}`)!;
      const survivingPr = prs.find((pr) => pr.head.ref === `tavya/${survivor.id}`)!;
      await handles[cancelledIndex]!.signal('cancel');
      expect(await handles[cancelledIndex]!.result()).toMatchObject({ stage: 'cancelled' });
      // Cancellation closes its PR; GitHub removes a closed PR from its queue.
      // Explicit dequeue is used for repair, which keeps the PR open.
      expect(cancelledPr.state).toBe('closed');
      expect(cancelledPr.queueAccepted).toBe(false);
      expect(providerWithdrawals).not.toContain(`dequeue:${survivingPr.node_id}`);
      expect(survivingPr.state).toBe('open');
      expect(survivingPr.queueAccepted).toBe(true);
      expect((await h.store.attemptGroup(first.id))?.principalAttemptId).toBe(survivor.id);
      survivingPr.state = 'closed';
      survivingPr.merged_at = new Date().toISOString();
      survivingPr.queueAccepted = false;
      await landProviderTarget(survivingPr, 'main');
      await handles[survivorIndex]!.signal('providerChanged');
      expect(await handles[survivorIndex]!.result()).toMatchObject({ stage: 'done' });
      const remote = remoteBySlug.get(SLUG)!;
      expect((await git(remote, ['show', `main:proposal-${survivorIndex}.md`])).stdout).toContain(`attempt ${survivorIndex}`);
      expect((await git(remote, ['show', `main:proposal-${cancelledIndex}.md`])).code).not.toBe(0);
    } finally {
      await Promise.all(handles.map((handle) => handle.signal('cancel').catch(() => undefined)));
    }
  }, 120_000);

  it('v1.18 keeps a repair at the front and has the same Do session verify the exact head', async () => {
    const repo = await repoWithOrigin('github-front-held-repair');
    const project = (await h.store.createProject('Front-held exact landing', { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: '55', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github', providerId: '90',
      owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main', private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Repair at the front', workflow: 'software-dev',
      workflowVersion: '1.18.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    useMergeQueue = true; // The front-held protocol deliberately ignores provider queue admission.
    githubReadiness = {
      mergeStateStatus: 'UNSTABLE',
      statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{
        __typename: 'CheckRun', name: 'integration', status: 'COMPLETED', conclusion: 'FAILURE',
        detailsUrl: 'https://github.test/checks/front-held',
      }] } },
    };
    blockFrontHeldRepair = true;
    exactCandidateRevisions = 1;
    frontHeldRepairGate = new Promise<void>((resolve) => { releaseFrontHeldRepair = resolve; });
    const handle = await h.client.workflow.start('softwareDev@1.18.0', {
      taskQueue: TASK_QUEUE,
      workflowId: task.id,
      args: [{
        taskId: task.id, projectId: project.id, title: 'Repair at the front',
        prompt: '@write front.md :: exact candidate\n@review Ready', base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' },
        githubPollMs: 10,
      }],
    });

    try {
      await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
      await handle.signal('confirm');
      await expect.poll(() => frontHeldRepairStarted, { timeout: 30_000 }).toBe(true);
      const repairing = await view(handle);
      expect(repairing.stage).toBe('do');
      expect(repairing.state.mergeDomains?.length).toBeGreaterThan(0);
      for (const domain of repairing.state.mergeDomains as string[]) {
        const queue = await h.client.workflow.getHandle(mergeQueueId(domain)).query('queue') as any;
        expect(queue.current).toBe(task.id);
      }
      expect(mergeQueueAccepted).toBe(false);

      releaseFrontHeldRepair?.();
      releaseFrontHeldRepair = undefined;
      expect(await handle.result()).toMatchObject({ stage: 'done', sha: expect.any(String) });
      const final = await view(handle);
      expect(exactCandidateTurns).toHaveLength(2);
      expect(exactCandidateTurns).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: 'do', session: expect.stringMatching(/^mock-/) }),
      ]));
      expect(new Set(exactCandidateTurns.map((turn) => turn.session)).size).toBe(1);
      expect(final.transcripts.find((transcript: any) => transcript.role === 'do')?.messages
        .some((message: any) => message.text.includes('FINAL AUTOMATED INTEGRATION verification'))).toBe(true);
      expect(final.transcripts.find((transcript: any) => transcript.role === 'confirm')?.messages
        .some((message: any) => message.text.includes('FINAL AUTOMATED INTEGRATION verification')) ?? false).toBe(false);
      expect(final.landing).toMatchObject({ authorization: 'authorized', validation: 'passed', provider: 'none' });
      expect(mergeQueueAccepted).toBe(false);
    } finally {
      releaseFrontHeldRepair?.();
      blockFrontHeldRepair = false;
    }
  }, 120_000);

  it('resumes an exact-candidate verification that pauses for its tests, instead of asking for human Review (#610)', async () => {
    const repo = await repoWithOrigin('github-verification-pause');
    const project = (await h.store.createProject('Verification pause', { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: '57', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github', providerId: '92',
      owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main', private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Verify after tests', workflow: 'software-dev',
      workflowVersion: '1.18.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    githubReadiness = {};
    exactCandidateTurns.length = 0;
    exactCandidatePauses = 1;
    const handle = await h.client.workflow.start('softwareDev@1.18.0', {
      taskQueue: TASK_QUEUE,
      workflowId: task.id,
      args: [{
        taskId: task.id, projectId: project.id, title: 'Verify after tests',
        prompt: '@write verified.md :: exact candidate\n@review Ready', base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' },
        githubPollMs: 10, waitMinuteMs: 50,
      }],
    });
    try {
      await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
      await handle.signal('confirm');
      // Once approved it never comes back to a person: the paused verification
      // is resumed in the same session when its job finishes, and confirms.
      await expect.poll(() => exactCandidatePauses, { timeout: 30_000, interval: 20 }).toBe(0);
      await expect.poll(async () => (await view(handle)).stage, { timeout: 60_000, interval: 20 })
        .toSatisfy((stage: string) => stage === 'done' || stage === 'review');
      expect((await view(handle)).stage).toBe('done');
      expect(await handle.result()).toMatchObject({ stage: 'done', sha: expect.any(String) });
      expect(exactCandidatePauses).toBe(0);
      expect(exactCandidateTurns).toHaveLength(2);
      expect(new Set(exactCandidateTurns.map((turn) => turn.session)).size).toBe(1);
      expect(exactCandidateTurns[1]!.messages.at(-1)).toMatch(/your job has finished[\s\S]*Finish this verification/);
      expect((await view(handle)).landing).toMatchObject({ authorization: 'authorized', validation: 'passed' });
    } finally {
      exactCandidatePauses = 0;
    }
  }, 120_000);

  it('v1.20 releases fallback admission before a CI repair and rejoins only after open_pr', async () => {
    const repo = await repoWithOrigin('github-fair-ejection');
    const project = (await h.store.createProject('Fair landing ejection', { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: '56', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github', providerId: '91',
      owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main', private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Release failed admission', workflow: 'software-dev',
      workflowVersion: '1.20.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const handle = await h.client.workflow.start('softwareDev@1.20.0', {
      taskQueue: TASK_QUEUE,
      workflowId: task.id,
      args: [{
        taskId: task.id, projectId: project.id, title: 'Release failed admission',
        prompt: '@write fair.md :: candidate\n@review Ready', base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr', landingAuthority: 'auto' },
        githubPollMs: 10,
      }],
    });

    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    githubReadiness = {
      mergeStateStatus: 'UNSTABLE',
      statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{
        __typename: 'CheckRun', name: 'integration', status: 'COMPLETED', conclusion: 'FAILURE',
        detailsUrl: 'https://github.test/checks/fair',
      }] } },
    };
    await handle.signal('confirm');

    await expect.poll(async () => {
      const current = await view(handle);
      return `${current.stage}/${current.messages.at(-1)?.text ?? ''}`;
    }, { timeout: 30_000 }).toMatch(/do\/.*released every tavya admission slot/is);
    const repairing = await view(handle);
    expect(repairing.mergeQueue).toBeUndefined();
    expect(repairing.state.mergeDomains).toBeUndefined();
    expect(repairing.landing).toMatchObject({ provider: 'ejected', validation: 'failed' });
    expect(exactCandidateTurns).toEqual([]);
    expect(mergeQueueAccepted).toBe(false);
    for (const domain of mergeQueueDomains(repairing.world, 'main', project.id)) {
      const queue = await h.client.workflow.getHandle(mergeQueueId(domain)).query('queue') as any;
      expect(queue.current).not.toBe(task.id);
      expect(queue.queue).not.toContain(task.id);
    }

    await handle.signal('cancel');
    await expect(handle.result()).resolves.toMatchObject({ stage: 'cancelled' });
  }, 120_000);

  // Production 2026-10-09..12: every CI repair under fair landing was followed
  // by a second Do turn told it was the "FINAL AUTOMATED INTEGRATION
  // verification ... at the front of the landing queue", before CI had run on
  // the repaired head and with no queue slot held. The same agent re-checked its
  // own repair; when the target had moved it sent the task back to Do again,
  // although landing updates a merely-behind branch itself, and a check that
  // ended without a decision dropped the task back to human Review.
  it('v1.29 lands a CI repair through CI and the landing checks, without a second self-verification turn', async () => {
    const repo = await repoWithOrigin('github-fair-repair-lands');
    const project = (await h.store.createProject('Fair repair lands', { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'fair-repair', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: 'fair-repair-repo', owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main',
      private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Repair and land', workflow: 'software-dev',
      workflowVersion: '1.29.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const handle = await h.client.workflow.start('softwareDev@1.29.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id, args: [{
        taskId: task.id, projectId: project.id, title: task.title,
        prompt: '@write proposal.md :: proposal\n@review Ready', base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' }, githubPollMs: 10,
      }],
    });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    actionsJobConclusion = 'failure';
    actionsJobLog = 'FAIL tests/proposal.test.ts > a real defect\nAssertionError: expected 1 to be 2\n';
    githubReadiness = {
      mergeStateStatus: 'UNSTABLE',
      statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{
        __typename: 'CheckRun', name: 'unit tests', status: 'COMPLETED', conclusion: 'FAILURE',
        detailsUrl: `https://github.com/${SLUG}/actions/runs/42/job/99`,
      }] } },
    };
    repairFixesCi = true;
    const reviewed = prs[0].head.sha;
    await handle.signal('confirm');
    // A failing test the change does not touch is rerun once first (#1140); it fails again.
    await expect.poll(() => actionsReruns, { timeout: 30_000 }).toBe(1);
    actionsRunAttempt = 2;

    expect(await handle.result()).toMatchObject({ stage: 'done' });
    expect(prs[0].head.sha).not.toBe(reviewed);
    const origin = remoteBySlug.get(SLUG)!;
    expect(await gitOrThrow(origin, ['show', 'main:repaired.md'])).toBe('CI repaired');
    const events = await h.store.eventsSince(task.id, 0);
    expect(events.filter((event) => event.type === 'github.ci.repair-requested')).toHaveLength(1);
    // No verification turn, no Merge-stage confirm wait, no second human Review.
    expect(exactCandidateTurns).toEqual([]);
    const views = events.filter((event) => event.type === 'view.updated').map((event) => event.payload);
    expect(views.filter((payload: any) => payload.stage === 'merge' && payload.waitingFor === 'confirm')).toEqual([]);
    const landingStarted = views.findIndex((payload: any) => payload.stage === 'merge');
    expect(landingStarted).toBeGreaterThan(0);
    expect(views.slice(landingStarted).filter((payload: any) => payload.stage === 'review')).toEqual([]);
    expect((await view(handle)).landing).toMatchObject({ authorization: 'authorized', validation: 'passed' });
  }, 120_000);

  // thesis #12 (2026-12-07): Confirm, then landing found a pull request
  // conflicting with the target and sent the task back to Do to repair it. The
  // agent resolved the conflict and reported, but did not call open_pr; its run
  // had begun before #1119 (no explicit asks), and only front-held landing
  // resubmitted a finished repair, so it waited 48 minutes in Do for a person's
  // "Back to review" — for work that person had already approved.
  const LANDING_REPAIR_RESUBMITS = 'software-dev-landing-repair-resubmits-v1';
  const EXPLICIT_ASKS = 'software-dev-explicit-asks-v1';
  const EXPLICIT_ASKS_LIVE = 'software-dev-explicit-asks-live-v1';
  let replayBundle: Promise<{ code: string }> | undefined;
  /** Replays the run's own history on today's code: what it recorded live, a
   *  marker taken mid-run included, must decide the same again. */
  async function replays(handle: { fetchHistory(): Promise<any>; workflowId: string }) {
    replayBundle ??= bundleWorkflowCode({ workflowsPath: fileURLToPath(new URL('../src/workflows/index.ts', import.meta.url)) });
    await Worker.runReplayHistory({ workflowBundle: await replayBundle }, await handle.fetchHistory(), handle.workflowId);
  }
  const markers = async (handle: { fetchHistory(): Promise<any> }) => ((await handle.fetchHistory()).events ?? [])
    .filter((event: any) => event.markerRecordedEventAttributes?.markerName === 'core_patch')
    .flatMap((event: any) => Object.values(event.markerRecordedEventAttributes.details ?? {})
      .flatMap((data: any) => (data?.payloads ?? []).map((payload: any) => Buffer.from(payload.data).toString())))
    .map((data: string) => { try { return JSON.parse(data).id ?? data; } catch { return data; } });

  async function fairLandingTask(name: string, prompt: string, off: string[] = []) {
    const repo = await repoWithOrigin(name);
    const project = (await h.store.createProject(name, { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: name, accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: `${name}-repo`, owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main',
      private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: name, workflow: 'software-dev',
      workflowVersion: '1.30.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    patchesOff.set(task.id, off);
    const handle = await h.client.workflow.start('softwareDev@1.30.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id, args: [{
        taskId: task.id, projectId: project.id, title: task.title, prompt, base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' }, githubPollMs: 10,
      }],
    });
    return { task, handle };
  }
  /** Confirm, and landing finds the pull request conflicting with its target. */
  async function confirmIntoConflict(handle: any) {
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    githubReadiness = { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' };
    await handle.signal('confirm');
  }
  /** Commits what the turn wrote, as the agent on thesis #12 did (and pushed). */
  const COMMIT = '@run (git rev-parse --git-dir >/dev/null 2>&1 && git add -A && git commit -qm "Resolve the conflict") || for d in */; do git -C "$d" add -A && git -C "$d" commit -qm "Resolve the conflict"; done';
  /** Ends a turn without open_pr (the mock agent otherwise calls it), as thesis #12's did: `completed:false`. */
  const NO_OPEN_PR = '@incomplete';
  const parkedInDo = async (handle: any) => {
    const current = await view(handle);
    return `${current.stage}/${current.status}/${current.waitingFor?.kind ?? ''}`;
  };

  for (const scenario of ['started before #1119', 'started after #1119'] as const) {
    it(`lands a conflict repair whose agent forgot open_pr, without asking again (run ${scenario})`, async () => {
      const { task, handle } = await fairLandingTask(`repair-resubmits-${scenario.split(' ')[1]}`,
        '@write proposal.md :: proposal\n@openpr', scenario === 'started before #1119' ? [EXPLICIT_ASKS, EXPLICIT_ASKS_LIVE] : []);
      // Its Status card still says Working: a report would be held for that; a repair is not.
      if (scenario === 'started after #1119')
        await h.store.changeTodo(task.id, 'resolve', () => ({ id: 'resolve', title: 'Resolve the conflict', section: 'work',
          owner: 'agent', status: 'working', done: false, createdBy: 'agent',
          createdAt: Date.now(), updatedAt: Date.now(), changedAt: Date.now() }));
      landingRepairTurn = `@write resolved.md :: resolved against the newest target\n${COMMIT}\n@say The pull request now merges cleanly; I rebuilt and ran the tests.\n${NO_OPEN_PR}`;
      await confirmIntoConflict(handle);

      expect(await handle.result()).toMatchObject({ stage: 'done' });
      expect(await gitOrThrow(remoteBySlug.get(SLUG)!, ['show', 'main:resolved.md'])).toBe('resolved against the newest target');
      const views = (await h.store.eventsSince(task.id, 0)).filter((event) => event.type === 'view.updated').map((event) => event.payload as any);
      const landing = views.findIndex((payload) => payload.stage === 'merge');
      expect(landing).toBeGreaterThan(0);
      // After Confirm nobody was asked anything: no Review, no Needs input, no second repair turn.
      expect(views.slice(landing).filter((payload) => payload.stage === 'review' || payload.waitingFor === 'human')).toEqual([]);
      expect((await view(handle)).messages.filter((message: any) => /repair it against the newest target/.test(message.text))).toHaveLength(1);
      expect(await markers(handle)).toContain(LANDING_REPAIR_RESUBMITS);
      await replays(handle);
    }, 180_000);
  }

  it('without the repair rule, the same run waits in Do for a person (the old behaviour, thesis #12)', async () => {
    const { handle } = await fairLandingTask('repair-waits-before',
      '@write proposal.md :: proposal\n@openpr', [EXPLICIT_ASKS, EXPLICIT_ASKS_LIVE, LANDING_REPAIR_RESUBMITS]);
    landingRepairTurn = `@write resolved.md :: resolved\n${COMMIT}\n@say The pull request now merges cleanly.\n${NO_OPEN_PR}`;
    await confirmIntoConflict(handle);
    await expect.poll(() => parkedInDo(handle), { timeout: 30_000 }).toBe('do/waiting/human');
    // Replayed on today's code, the old decision stands: no marker, same wait.
    expect(await markers(handle)).not.toContain(LANDING_REPAIR_RESUBMITS);
    await replays(handle);
    await handle.signal('openPr');
    expect(await handle.result()).toMatchObject({ stage: 'done' });
  }, 180_000);

  it('a conflict repair that ends with a question still waits for the answer', async () => {
    const { handle } = await fairLandingTask('repair-asks',
      '@write proposal.md :: proposal\n@openpr', [EXPLICIT_ASKS, EXPLICIT_ASKS_LIVE]);
    landingRepairTurn = '@write resolved.md :: half resolved\n' + COMMIT + '\n@say Both sides changed the abstract. Which should I keep?\\n```form\\n{"label": "Keep which abstract?", "options": ["Master\'s", "This branch\'s"]}\\n```\n' + NO_OPEN_PR;
    await confirmIntoConflict(handle);
    await expect.poll(() => parkedInDo(handle), { timeout: 30_000 }).toBe('do/waiting/human');
    expect((await view(handle)).landing).toMatchObject({ provider: 'ejected' });
    await handle.signal('cancel');
    await expect(handle.result()).resolves.toMatchObject({ stage: 'cancelled' });
  }, 180_000);

  it('a run begun before explicit asks sends a report turn to Review from its next turn on', async () => {
    // Off at its start, as for every run begun before #1119 deployed.
    const { handle } = await fairLandingTask('explicit-asks-live',
      `@write report.md :: findings\n${COMMIT}\n@say I wrote up the findings in report.md.\n${NO_OPEN_PR}`, [EXPLICIT_ASKS]);
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    expect(await markers(handle)).toEqual(expect.arrayContaining([EXPLICIT_ASKS_LIVE]));
    expect(await markers(handle)).not.toContain(EXPLICIT_ASKS);
    await replays(handle);
    await handle.signal('cancel');
    await expect(handle.result()).resolves.toMatchObject({ stage: 'cancelled' });

    // Before this change such a run parked the same turn in Do as Needs input.
    const old = await fairLandingTask('explicit-asks-old',
      `@write report.md :: findings\n${COMMIT}\n@say I wrote up the findings in report.md.\n${NO_OPEN_PR}`, [EXPLICIT_ASKS, EXPLICIT_ASKS_LIVE]);
    await expect.poll(() => parkedInDo(old.handle), { timeout: 30_000 }).toBe('do/waiting/human');
    await replays(old.handle);
    await old.handle.signal('cancel');
    await expect(old.handle.result()).resolves.toMatchObject({ stage: 'cancelled' });
  }, 180_000);

  // #1861 (2026-12-29): landing's automatic rerun got GitHub's "403 This
  // workflow is already running" (that run was already rerunning), and parked
  // the task on its owner. The rerun then failed on the change's own test, but
  // the hold never looked again: 18 h with a person, not the agent.
  const LANDING_HOLD_RECHECKS = 'software-dev-landing-hold-rechecks-v1';
  const ownFailure = () => {
    actionsJobConclusion = 'failure';
    actionsJobLog = 'FAIL tests/default-organization-ui.test.ts > the organization home\nReferenceError: takePushOpen is not defined\n';
    githubReadiness = {
      mergeStateStatus: 'UNSTABLE',
      statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{
        __typename: 'CheckRun', name: 'unit tests', status: 'COMPLETED', conclusion: 'FAILURE',
        detailsUrl: `https://github.com/${SLUG}/actions/runs/42/job/99`,
      }] } },
    };
  };
  /** The task went back to Do with the failure, and nobody was asked after Review. */
  async function repairedByDo(taskId: string, handle: any) {
    await expect.poll(async () => (await h.store.eventsSince(taskId, 0))
      .filter((event) => event.type === 'github.ci.repair-requested').length, { timeout: 30_000 }).toBe(1);
    await expect.poll(async () => (await view(handle)).messages.map((message: any) => message.text).join('\n'), { timeout: 30_000 })
      .toMatch(/takePushOpen is not defined/);
    // Published views reach the store a moment after the live view.
    await expect.poll(async () => {
      const views = (await h.store.eventsSince(taskId, 0)).filter((event) => event.type === 'view.updated');
      const confirmedAt = views.findIndex((event) => event.payload?.stage === 'merge');
      return confirmedAt >= 0 && views.slice(confirmedAt).some((event) => event.payload?.stage === 'do');
    }, { timeout: 30_000 }).toBe(true);
  }

  it('follows a run GitHub is already rerunning instead of asking a person, then sends its own failure to Do', async () => {
    const { task, handle } = await fairLandingTask('rerun-underway', '@write underway.md :: proposal\n@review Ready');
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    ownFailure();
    rerunRefusal = { status: 403, message: 'This workflow is already running' };
    await handle.signal('confirm');
    // A test the change does not touch failed: rerun once. GitHub is already
    // rerunning it, so landing waits for that attempt.
    await expect.poll(async () => (await h.store.eventsSince(task.id, 0))
      .filter((event) => event.type === 'github.ci.rerun-requested').map((event) => event.payload?.underway), { timeout: 30_000 })
      .toEqual([true]);
    expect((await view(handle)).waitingFor?.kind).not.toBe('human');

    // That attempt fails the same way: the change's own failure, for Do.
    actionsRunAttempt = 2;
    await repairedByDo(task.id, handle);
    expect((await h.store.eventsSince(task.id, 0)).filter((event) => event.type === 'view.updated'
      && event.payload?.waitingFor === 'human' && event.payload?.stage !== 'review')).toHaveLength(0);
    await replays(handle);
    await handle.signal('cancel');
    await expect(handle.result()).resolves.toMatchObject({ stage: 'cancelled' });
  }, 180_000);

  it('tells a person what to do on GitHub when a rerun is refused, and leaves them when the run moves on', async () => {
    const { task, handle } = await fairLandingTask('rerun-refused', '@write refused.md :: proposal\n@review Ready');
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    ownFailure();
    rerunRefusal = { status: 403, message: 'Resource not accessible by integration' };
    await handle.signal('confirm');
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 30_000 }).toBe('human');
    const held = (await view(handle)).waitingFor!;
    expect(held).toMatchObject({ reason: 'ci', summary: 'GitHub refused the CI rerun' });
    expect(held.detail).toMatch(/“Actions: Read and write” permission on acme\/pipeline.*rerun the failed jobs yourself at https:\/\/github\.com\/acme\/pipeline\/actions\/runs\/42/s);

    // The person reruns it on GitHub; it fails the same way. GitHub's
    // webhook wakes the hold, which hands the failure to Do by itself.
    actionsRunAttempt = 2;
    await handle.signal('providerChanged');
    await repairedByDo(task.id, handle);
    await replays(handle);
    await handle.signal('cancel');
    await expect(handle.result()).resolves.toMatchObject({ stage: 'cancelled' });
  }, 180_000);

  it('rechecks a hold begun before holds watched GitHub when asked to', async () => {
    const { task, handle } = await fairLandingTask('rerun-refused-before', '@write before.md :: proposal\n@review Ready',
      [LANDING_HOLD_RECHECKS]);
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    ownFailure();
    rerunRefusal = { status: 403, message: 'Resource not accessible by integration' };
    await handle.signal('confirm');
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 30_000 }).toBe('human');
    actionsRunAttempt = 2;
    await handle.signal('providerChanged');
    // Such a hold does not watch GitHub by itself…
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect((await view(handle)).waitingFor?.kind).toBe('human');
    // …until it is asked to look again (the sweep after the deploy).
    await handle.signal('recheckLanding');
    await repairedByDo(task.id, handle);
    await replays(handle);
    await handle.signal('cancel');
    await expect(handle.result()).resolves.toMatchObject({ stage: 'cancelled' });
  }, 180_000);

  // #597, #553 and others (2026-10-10..11): the upgrade rehearsal failed on
  // master itself. Every open PR failed it too, and each woke its Do agent to
  // find "not my change"; the fix then had to be merged into each by hand.
  it('waits for a target that fails the same check, then brings its fix in without waking Do', async () => {
    const repo = await repoWithOrigin('github-target-red');
    const project = (await h.store.createProject('Target red', { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'target-red', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: 'target-red-repo', owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main',
      private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Behind a red target', workflow: 'software-dev',
      workflowVersion: '1.29.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const handle = await h.client.workflow.start('softwareDev@1.29.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id, args: [{
        taskId: task.id, projectId: project.id, title: task.title,
        prompt: '@write red.md :: proposal\n@review Ready', base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' }, githubPollMs: 10,
      }],
    });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    actionsJobConclusion = 'failure';
    actionsJobLog = 'FAIL rehearse > restore leaves the app unhealthy\n';
    targetRunConclusion = 'failure';
    githubReadiness = {
      mergeStateStatus: 'UNSTABLE',
      statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{
        __typename: 'CheckRun', name: 'unit tests', status: 'COMPLETED', conclusion: 'FAILURE',
        detailsUrl: `https://github.com/${SLUG}/actions/runs/42/job/99`,
      }] } },
    };
    const reviewed = prs[0].head.sha;
    const turnsBefore = (await h.store.eventsSince(task.id, 0)).filter((event) => event.type === 'turn.prompt').length;
    await handle.signal('confirm');

    await expect.poll(async () => (await view(handle)).waitingFor?.detail ?? '', { timeout: 30_000 })
      .toMatch(/"main" fails the same check/);
    const waiting = await view(handle);
    expect(waiting.stage).toBe('merge');
    expect(waiting.waitingFor?.detail).toContain(`https://github.com/${SLUG}/actions/runs/50`);
    let events = await h.store.eventsSince(task.id, 0);
    expect(events.filter((event) => event.type === 'github.ci.repair-requested')).toEqual([]);
    expect(events.filter((event) => event.type === 'github.ci.target-red')).toHaveLength(1);
    expect(actionsReruns).toBe(0);

    // The target is fixed: a new commit, and its own run passes.
    const origin = remoteBySlug.get(SLUG)!;
    const fixed = (await gitOrThrow(origin, ['-c', 'user.name=Neighbour', '-c', 'user.email=neighbour@example.test',
      'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'Fix the restore on the target'])).trim();
    await gitOrThrow(origin, ['update-ref', 'refs/heads/main', fixed]);
    targetRunConclusion = 'success';
    afterBranchUpdate = () => { githubReadiness = {}; };

    expect(await handle.result()).toMatchObject({ stage: 'done' });
    expect(branchUpdates).toBe(1);
    expect(prs[0].head.sha).not.toBe(reviewed);
    events = await h.store.eventsSince(task.id, 0);
    expect(events.filter((event) => event.type === 'github.ci.repair-requested')).toEqual([]);
    expect(events.filter((event) => event.type === 'turn.prompt')).toHaveLength(turnsBefore);
  }, 120_000);

  // Two pull requests behind the same red master: one task repairs it, nobody
  // is told, each wait links that task, and both land once master is green.
  it('starts one repair task for a failure two pull requests share with the target, and resumes both', async () => {
    const repo = await repoWithOrigin('github-shared-red');
    const project = (await h.store.createProject('Shared red', { repos: [repo], remote: 'pr', defaultBase: 'main', defaultTarget: 'main' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'shared-red', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: 'shared-red-repo', owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main',
      private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    let releaseRepair!: () => void;
    repairTaskGate = new Promise<void>((resolve) => { releaseRepair = resolve; });
    const scheduler = new TriggerScheduler({ store: h.store, bus: h.bus, fire: createTriggerFire(h.api, h.tokens),
      tell: createTriggerTell(h.api, h.tokens), inboxSweepMs: 0, reconcileMs: 0 });
    h.api.setTriggerArmer(scheduler);
    await scheduler.start();
    const repairs = new SharedCiRepairs({ store: h.store, scheduler,
      github: new GithubEvents({ api: h.api, store: h.store, tokens: h.tokens }) });
    const repairRuns = async () => (await h.store.listTasks(project.id)).filter((task) => task.params?.runOf);
    try {
      const handles = [];
      for (const name of ['first', 'second']) {
        const task = (await h.store.createTask({ projectId: project.id, title: `Shared red ${name}`, workflow: 'software-dev',
          workflowVersion: '1.29.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
          createdBy: { kind: 'user', userId: 'a' } }));
        const handle = await h.client.workflow.start('softwareDev@1.29.0', {
          taskQueue: TASK_QUEUE, workflowId: task.id, args: [{
            taskId: task.id, projectId: project.id, title: task.title,
            prompt: `@write ${name}.md :: proposal\n@review Ready`, base: 'main', target: 'main',
            project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' }, githubPollMs: 10,
          }],
        });
        await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
        handles.push(handle);
      }
      expect(prs).toHaveLength(2);
      actionsJobConclusion = 'failure';
      actionsJobLog = 'FAIL rehearse > restore leaves the app unhealthy\n';
      targetRunConclusion = 'failure';
      secondPrRun = true;
      for (const [pr, run, job] of [[1, 42, 99], [2, 44, 101]] as const) githubReadinessByPr.set(pr, {
        mergeStateStatus: 'UNSTABLE',
        statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{
          __typename: 'CheckRun', name: 'unit tests', status: 'COMPLETED', conclusion: 'FAILURE',
          detailsUrl: `https://github.com/${SLUG}/actions/runs/${run}/job/${job}`,
        }] } },
      });
      for (const handle of handles) await handle.signal('confirm');
      for (const handle of handles) await expect.poll(async () => (await view(handle)).waitingFor?.summary ?? '', { timeout: 30_000 })
        .toBe('Waiting for main: a task to fix it is starting');

      await repairs.run();
      await scheduler.drain();
      const [repair] = await repairRuns();
      expect(repair).toMatchObject({ title: 'Repair GitHub workflow CI', params: { trigger: { type: 'github.workflow.failed',
        key: `workflow:${enrolled.id}:50`, payload: { source: 'landing', runId: 50, branch: 'main', repository: SLUG } } } });
      for (const handle of handles) {
        await expect.poll(async () => (await view(handle)).waitingFor?.summary ?? '', { timeout: 30_000 })
          .toBe(`Waiting for main: #${repair!.num} is fixing it`);
        const { waitingFor } = await view(handle);
        expect(waitingFor).toMatchObject({ kind: 'github', repairTask: { id: repair!.id, num: repair!.num,
          url: expect.stringMatching(new RegExp(`/shared-red/tasks/${repair!.num}$`)) } });
        expect(waitingFor.detail).toContain(`[#${repair!.num}](${waitingFor.repairTask.url}) is fixing it`);
      }
      // Master's own webhook, late: the same event, so no second repair, and the open one is not told again.
      await new GithubEvents({ api: h.api, store: h.store, tokens: h.tokens }).recordFailures([{ projectId: project.id,
        type: 'github.workflow.failed', payload: { repository: SLUG, repositoryId: enrolled.id, workflow: 'CI', runId: 50, attempt: 1,
          conclusion: 'failure', headSha: 'target-tip', branch: 'main', url: `https://github.com/${SLUG}/actions/runs/50`, source: 'workflow_run' } }]);
      await repairs.run();
      await scheduler.sweepProjectEvents();
      await scheduler.drain();
      expect(await repairRuns()).toHaveLength(1);
      expect(await h.store.listProjectEvents(project.id, { type: 'github.workflow.failed' })).toHaveLength(1);

      // Master is fixed: both bring the fix in and land, with no turn of their agents.
      const origin = remoteBySlug.get(SLUG)!;
      const fixed = (await gitOrThrow(origin, ['-c', 'user.name=Neighbour', '-c', 'user.email=neighbour@example.test',
        'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'Fix the restore on the target'])).trim();
      await gitOrThrow(origin, ['update-ref', 'refs/heads/main', fixed]);
      afterBranchUpdate = (pr) => githubReadinessByPr.delete(pr.number);
      targetRunConclusion = 'success';
      for (const handle of handles) expect(await handle.result()).toMatchObject({ stage: 'done' });
      for (const handle of handles) {
        const events = await h.store.eventsSince(handle.workflowId, 0);
        expect(events.filter((event) => ['github.ci.repair-requested', 'task.mentioned'].includes(event.type))).toEqual([]);
      }
      expect((await h.store.eventsSince(repair!.id, 0)).filter((event) => event.type === 'task.mentioned')).toEqual([]);
      expect(await repairRuns()).toHaveLength(1);
      await h.client.workflow.getHandle(repair!.id).signal('cancel');
    } finally {
      releaseRepair();
      await scheduler.stop();
    }
  }, 180_000);

  // #1140: two apt outages each woke the agent as a "repair". Infrastructure
  // is rerun instead, with no turn and no repair charged; when the reruns run
  // out, a person gets a CI hold — Retry CI, Send to the agent, Cancel — and
  // only Send to the agent wakes it, with the diagnostics.
  it('reruns an apt failure without waking Do, then holds it as CI with Retry CI and Send to the agent', async () => {
    const repo = await repoWithOrigin('github-apt-outage');
    const project = (await h.store.createProject('Apt outage', { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'apt-outage', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: 'apt-outage-repo', owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main',
      private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Behind an apt outage', workflow: 'software-dev',
      workflowVersion: '1.29.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const handle = await h.client.workflow.start('softwareDev@1.29.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id, args: [{
        taskId: task.id, projectId: project.id, title: task.title,
        prompt: '@write apt.md :: proposal\n@review Ready', base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' }, githubPollMs: 10,
      }],
    });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    actionsJobConclusion = 'failure';
    actionsJobLog = [
      'Err:3 http://azure.archive.ubuntu.com/ubuntu noble/universe amd64 pass all 1.7.4-6',
      '  Could not connect to azure.archive.ubuntu.com:80 (52.252.75.106), connection timed out',
      'E: Failed to fetch http://azure.archive.ubuntu.com/ubuntu/pool/universe/p/password-store/pass_1.7.4-6_all.deb',
      '##[error]Process completed with exit code 100.',
    ].join('\n');
    targetRunConclusion = 'success';
    githubReadiness = {
      mergeStateStatus: 'UNSTABLE',
      statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{
        __typename: 'CheckRun', name: 'unit tests', status: 'COMPLETED', conclusion: 'FAILURE',
        detailsUrl: `https://github.com/${SLUG}/actions/runs/42/job/99`,
      }] } },
    };
    const turnsBefore = (await h.store.eventsSince(task.id, 0)).filter((event) => event.type === 'turn.prompt').length;
    await handle.signal('confirm');

    // Each rerun fails the same way; the failure is long past, so none waits.
    for (let rerun = 1; rerun <= 3; rerun++) {
      await expect.poll(() => actionsReruns, { timeout: 30_000 }).toBe(rerun);
      actionsRunAttempt = rerun + 1;
      await handle.signal('providerChanged');
    }
    await expect.poll(async () => (await view(handle)).waitingFor?.reason, { timeout: 30_000 }).toBe('ci');
    const held = await view(handle);
    expect(held.stage).toBe('merge');
    expect(held.waitingFor.detail).toMatch(/^Installing system packages failed: Ubuntu’s package mirror did not answer\. Not this change: it failed before any of its code ran\. It failed 4 times in a row/);
    expect(held.waitingFor.detail).not.toMatch(/E: Failed to fetch/);
    expect(held.actions.filter((action: any) => !action.args).map((action: any) => [action.name, action.label]))
      .toEqual([['confirm', expect.any(String)], ['repairCi', 'Send to the agent'], ['cancel', 'Cancel']]);
    let events = await h.store.eventsSince(task.id, 0);
    expect(events.filter((event) => event.type === 'github.ci.repair-requested')).toEqual([]);
    expect(events.filter((event) => event.type === 'turn.prompt')).toHaveLength(turnsBefore);
    expect(held.landing?.repairAttempts ?? 0).toBe(0);

    // Send to the agent: Do gets the failure, diagnostics included.
    await handle.signal('repairCi');
    await expect.poll(async () => ((await view(handle)).messages ?? []).map((message: any) => message.text).join('\n'),
      { timeout: 30_000 }).toMatch(/E: Failed to fetch.*A person sent you this CI failure/s);
    expect((await view(handle)).stage).not.toBe('merge');
    await handle.signal('cancel');
    await handle.result().catch(() => undefined);
  }, 120_000);

  // task_mv4cq5d21b04c13faf (2026-10-11): the code PR landed while the wiki PR
  // still waited, and the wiki PR then conflicted: half the task was on master
  // and the other half went back to Do. Fallback landing merged each pull
  // request the moment it alone was ready.
  it('lands no fallback pull request of a task until every one of them is ready', async () => {
    const slugA = 'acme/together-a';
    const slugB = 'acme/together-b';
    const repoA = await repoWithOrigin('together-a', slugA);
    const repoB = await repoWithOrigin('together-b', slugB);
    const project = (await h.store.createProject('Land together', { repos: [repoA, repoB], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'together-installation', accountLogin: 'acme', accountType: 'Organization' }));
    for (const [providerId, name, slug] of [['together-a', 'together-a', slugA], ['together-b', 'together-b', slugB]] as const) {
      const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
        providerId, owner: 'acme', name, sshUrl: `git@github.com:${slug}.git`, defaultBranch: 'main', private: true,
        gitConnectionId: connection.id }));
      (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    }
    githubReadinessBySlug.set(slugB, {
      mergeStateStatus: 'CLEAN',
      statusCheckRollup: { state: 'PENDING', contexts: { nodes: [] } },
    });
    const task = (await h.store.createTask({ projectId: project.id, title: 'Land two together', workflow: 'software-dev',
      workflowVersion: '1.29.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const nameA = path.basename(repoA);
    const nameB = path.basename(repoB);
    const handle = await h.client.workflow.start('softwareDev@1.29.0', {
      taskQueue: TASK_QUEUE,
      workflowId: task.id,
      args: [{
        taskId: task.id, projectId: project.id, title: 'Land two together',
        prompt: `@write ${nameA}/a.md :: A\n@write ${nameB}/b.md :: B\n`
          + `@run git -C ${nameA} add -A && git -C ${nameA} commit -q -m A\n`
          + `@run git -C ${nameB} add -A && git -C ${nameB} commit -q -m B\n@openpr`,
        base: 'main', target: 'main',
        project: { repos: [repoA, repoB], defaultBase: 'main', defaultTarget: 'main', remote: 'pr', landingAuthority: 'auto' },
        githubPollMs: 10,
      }],
    });

    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    await handle.signal('confirm');
    await expect.poll(async () => (await view(handle)).waitingFor?.detail ?? '', { timeout: 30_000 })
      .toMatch(/required checks/);
    // Several more landing passes while B's checks run: A must not land alone.
    for (let i = 0; i < 3; i++) {
      await handle.signal('providerChanged');
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    expect(prs.find((candidate) => candidate.repo === slugA)?.merged_at).toBeFalsy();
    expect(prs.find((candidate) => candidate.repo === slugB)?.merged_at).toBeFalsy();

    githubReadinessBySlug.set(slugB, {
      mergeStateStatus: 'CLEAN',
      statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } },
    });
    await handle.signal('providerChanged');
    await expect(handle.result()).resolves.toMatchObject({ stage: 'done' });
    expect(prs.find((candidate) => candidate.repo === slugA)?.merged_at).toBeTruthy();
    expect(prs.find((candidate) => candidate.repo === slugB)?.merged_at).toBeTruthy();
  }, 120_000);

  // #612 (2026-10-12): CI failed at 19:50 while the proposal waited for
  // Review; the owner approved it at 20:33 and only then did the repair start.
  it('sends a CI failure found while Review waits to Do before anyone approves', async () => {
    const repo = await repoWithOrigin('github-review-ci');
    const project = (await h.store.createProject('Review CI', { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'review-ci', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: 'review-ci-repo', owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main',
      private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Red during Review', workflow: 'software-dev',
      workflowVersion: '1.29.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const handle = await h.client.workflow.start('softwareDev@1.29.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id, args: [{
        taskId: task.id, projectId: project.id, title: task.title,
        prompt: '@write review.md :: proposal\n@review Ready', base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' }, githubPollMs: 10,
      }],
    });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    const reviewed = prs[0].head.sha;
    // Pending checks wake Review too, and change nothing.
    githubReadiness = { statusCheckRollup: { state: 'PENDING', contexts: { nodes: [] } } };
    await handle.signal('providerChanged');
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect((await view(handle)).stage).toBe('review');

    actionsJobConclusion = 'failure';
    actionsJobLog = 'FAIL tests/review.test.ts > a real defect\nAssertionError: expected 1 to be 2\n';
    githubReadiness = {
      mergeStateStatus: 'UNSTABLE',
      statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{
        __typename: 'CheckRun', name: 'unit tests', status: 'COMPLETED', conclusion: 'FAILURE',
        detailsUrl: `https://github.com/${SLUG}/actions/runs/42/job/99`,
      }] } },
    };
    repairFixesCi = true;
    await handle.signal('providerChanged');
    // A failing test the change does not touch is rerun once first (#1140); it fails again.
    await expect.poll(() => actionsReruns, { timeout: 30_000 }).toBe(1);
    actionsRunAttempt = 2;
    await handle.signal('providerChanged');

    // Back in Review with the repaired head, which nobody has approved yet.
    await expect.poll(async () => {
      const current = await view(handle);
      return current.stage === 'review' && prs[0].head.sha !== reviewed;
    }, { timeout: 30_000 }).toBe(true);
    const repairPrompt = (await view(handle)).messages.map((message: any) => message.text).join('\n');
    expect(repairPrompt).toMatch(/unit tests[\s\S]*before anyone approves it/);
    const beforeConfirm = (await h.store.eventsSince(task.id, 0)).at(-1)?.seq ?? 0;
    await handle.signal('confirm');
    expect(await handle.result()).toMatchObject({ stage: 'done' });
    const events = await h.store.eventsSince(task.id, 0);
    expect(events.filter((event) => event.type === 'github.ci.repair-requested')).toHaveLength(1);
    // Landing found nothing left to repair.
    expect((await h.store.eventsSince(task.id, beforeConfirm)).filter((event) => event.type === 'view.updated'
      && event.payload?.stage === 'do')).toEqual([]);
  }, 120_000);

  it('v1.21 gives each repository its own landing owner and leases only the fallback target', async () => {
    const slugA = 'acme/pipeline-a';
    const slugB = 'acme/pipeline-b';
    const repoA = await repoWithOrigin('participant-a', slugA);
    const repoB = await repoWithOrigin('participant-b', slugB);
    const project = (await h.store.createProject('Participant landing', { repos: [repoA, repoB], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'participant-installation', accountLogin: 'acme', accountType: 'Organization' }));
    for (const [providerId, name, slug] of [['participant-a', 'pipeline-a', slugA], ['participant-b', 'pipeline-b', slugB]] as const) {
      const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
        providerId, owner: 'acme', name, sshUrl: `git@github.com:${slug}.git`, defaultBranch: 'main', private: true,
        gitConnectionId: connection.id }));
      (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    }
    nativeQueueSlugs.add(slugA);
    githubReadinessBySlug.set(slugB, {
      mergeStateStatus: 'CLEAN',
      statusCheckRollup: { state: 'PENDING', contexts: { nodes: [] } },
    });
    const task = (await h.store.createTask({ projectId: project.id, title: 'Land two participants', workflow: 'software-dev',
      workflowVersion: '1.21.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const nameA = path.basename(repoA);
    const nameB = path.basename(repoB);
    const handle = await h.client.workflow.start('softwareDev@1.21.0', {
      taskQueue: TASK_QUEUE,
      workflowId: task.id,
      args: [{
        taskId: task.id, projectId: project.id, title: 'Land two participants',
        prompt: `@write ${nameA}/a.md :: A\n@write ${nameB}/b.md :: B\n`
          + `@run git -C ${nameA} add -A && git -C ${nameA} commit -q -m A\n`
          + `@run git -C ${nameB} add -A && git -C ${nameB} commit -q -m B\n@openpr`,
        base: 'main', target: 'main',
        project: { repos: [repoA, repoB], defaultBase: 'main', defaultTarget: 'main', remote: 'pr', landingAuthority: 'auto' },
        githubPollMs: 10,
      }],
    });

    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    await handle.signal('confirm');
    await expect.poll(async () => {
      const current = await view(handle);
      const participants = Object.values(current.landing?.participants ?? {}) as any[];
      return participants.map((candidate) => `${candidate.slug}:${candidate.owner}:${candidate.state}`).sort().join('|');
    }, { timeout: 30_000 }).toBe(`${slugA}:provider:queued|${slugB}:karmax:waiting`);
    const waiting = await view(handle);
    expect(waiting.state.mergeDomains).toEqual([`github:${slugB}:main`]);

    githubReadinessBySlug.set(slugB, {
      mergeStateStatus: 'CLEAN',
      statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } },
    });
    await handle.signal('providerChanged');
    await expect.poll(async () => prs.find((candidate) => candidate.repo === slugB)?.merged_at,
      { timeout: 30_000 }).toBeTruthy();

    const queuedA = prs.find((candidate) => candidate.repo === slugA)!;
    queuedA.state = 'closed';
    queuedA.merged_at = new Date().toISOString();
    queuedA.queueAccepted = false;
    await landProviderTarget(queuedA, 'main');
    await handle.signal('providerChanged');
    await expect(handle.result()).resolves.toMatchObject({ stage: 'done' });
    const final = await view(handle);
    expect(Object.values(final.landing.participants)).toEqual(expect.arrayContaining([
      expect.objectContaining({ slug: slugA, owner: 'merged', state: 'merged' }),
      expect.objectContaining({ slug: slugB, owner: 'merged', state: 'merged' }),
    ]));
    expect(final.state.mergeDomains).toBeUndefined();
  }, 120_000);

  /** A reviewed two-repository proposal whose first PR was merged outside
   *  karmax (a parent integrating the head), the second still open. */
  async function reviewWithOneExternallyMergedPr(name: string) {
    const slugA = `acme/${name}-a`;
    const slugB = `acme/${name}-b`;
    const repoA = await repoWithOrigin(`${name}-a`, slugA);
    const repoB = await repoWithOrigin(`${name}-b`, slugB);
    const project = (await h.store.createProject(`External merge ${name}`, { repos: [repoA, repoB], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: `${name}-installation`, accountLogin: 'acme', accountType: 'Organization' }));
    for (const [slug, repoName] of [[slugA, `${name}-a`], [slugB, `${name}-b`]] as const) {
      const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
        providerId: slug, owner: 'acme', name: repoName, sshUrl: `git@github.com:${slug}.git`, defaultBranch: 'main',
        private: true, gitConnectionId: connection.id }));
      (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    }
    const task = (await h.store.createTask({ projectId: project.id, title: 'Externally merged', workflow: 'software-dev',
      workflowVersion: '1.26.0', params: { prompt: 'x', _githubAccountId: 'a-github' }, createdBy: { kind: 'user', userId: 'a' } }));
    const nameA = path.basename(repoA);
    const nameB = path.basename(repoB);
    const handle = await h.client.workflow.start('softwareDev@1.26.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id,
      args: [{
        taskId: task.id, projectId: project.id, title: task.title,
        prompt: `@write ${nameA}/a.md :: A\n@write ${nameB}/b.md :: B\n`
          + `@run git -C ${nameA} add -A && git -C ${nameA} commit -q -m A\n`
          + `@run git -C ${nameB} add -A && git -C ${nameB} commit -q -m B\n@openpr`,
        base: 'main', target: 'main', githubPollMs: 10,
        project: { repos: [repoA, repoB], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' },
      }],
    });
    await expect.poll(async () => `${(await view(handle)).stage}/${prs.length}`, { timeout: 30_000 }).toBe('review/2');
    const merged = prs.find((candidate) => candidate.repo === slugA)!;
    await landProviderTarget(merged, 'main');
    merged.state = 'closed';
    merged.merged_at = new Date().toISOString();
    return { task, project, handle, merged, open: prs.find((candidate) => candidate.repo === slugB)!, slugB };
  }

  // Item 9 of the 2026-09-26 review follow-up: a PR integrated outside karmax
  // before Review is confirmed must settle as merged, and its open sibling
  // must land normally rather than be closed.
  it('v1.26 settles an externally merged PR and lands its open sibling on confirm', async () => {
    const { handle, merged, open, slugB } = await reviewWithOneExternallyMergedPr('confirm-after-merge');
    await handle.signal('confirm');
    await expect(handle.result()).resolves.toMatchObject({ stage: 'done' });
    expect(open).toMatchObject({ state: 'closed' });
    expect(open.merged_at).toBeTruthy();
    expect(merged.merged_at).toBeTruthy();
    expect((await git(remoteBySlug.get(slugB)!, ['show', 'main:b.md'])).stdout).toContain('B');
    const final = await view(handle);
    expect(final.prs.map((candidate: any) => candidate.merged)).toEqual([true, true]);
    expect(comments.some((comment) => /was cancelled/.test(comment.body ?? ''))).toBe(false);
  }, 120_000);

  // Task #395: marking a Review done stopped its workflow through cancellation,
  // whose cleanup closed the still-open PR and dropped that work.
  it('marking a Review done keeps its still-open pull requests open', async () => {
    const { task, project, handle, open } = await reviewWithOneExternallyMergedPr('manual-done');
    const token = (await h.tokens.mintPrincipal('user:a', ['*'], project.id)).token;
    expect(await h.api.moveTaskStage(token, task.id, 'done')).toMatchObject({ stage: 'done', status: 'done' });
    await handle.result().catch(() => undefined);
    expect(open.state).toBe('open');
    expect(comments.some((comment) => /was cancelled/.test(comment.body ?? ''))).toBe(false);
    expect((await h.store.getTask(task.id))?.lastView).toMatchObject({ stage: 'done', status: 'done' });
  }, 120_000);

  // Task #367: Temporal terminated a run for its history size while it waited
  // to land the last of its PRs. One had merged, so past the point of no
  // return Done was the only way out, and the rest never landed.
  it('retries a run terminated mid-Landing after a partial merge and lands the rest', async () => {
    const { task, project, handle, merged, open, slugB } = await reviewWithOneExternallyMergedPr('terminated-retry');
    const token = (await h.tokens.mintPrincipal('user:a', ['*'], project.id)).token;
    const dependent = (await h.store.createTask({ projectId: project.id, title: 'After the landing', workflow: 'software-dev',
      workflowVersion: '1.26.0', params: { prompt: 'next', triggers: [{ kind: 'dependency', tasks: [task.id], on: 'success' }] } }));
    (await h.store.updateTaskParams(dependent.id, { ...dependent.params, triggerState: 'armed' }));
    const fired: string[] = [];
    const scheduler = new TriggerScheduler({ store: h.store, bus: h.bus, fire: async (id) => void fired.push(id) });
    await scheduler.start();
    try {
      // B's CI stays pending, so the run waits in Landing with A already merged.
      githubReadinessBySlug.set(slugB, { statusCheckRollup: { state: 'PENDING', contexts: { nodes: [] } } });
      await handle.signal('confirm');
      // Reconciliation fails the run from its stored view, which an activity
      // saves after the live one changes: wait for that, not the query.
      await expect.poll(async () => {
        const current = (await h.store.getTask(task.id))?.lastView;
        return `${current?.stage}/${current?.pointOfNoReturnPassed}`;
      }, { timeout: 30_000 }).toBe('merge/true');
      await handle.terminate('Workflow history size exceeds limit.');
      (await reconcileTasks(h.store, h.client));

      const failed = (await h.api.getTaskView(token, task.id))!;
      expect(failed).toMatchObject({ stage: 'failed', pointOfNoReturnPassed: true, state: { failedFrom: 'merge' } });
      expect(failed.stageTransitions?.map((move) => move.target)).toEqual(['do', 'done']);

      githubReadinessBySlug.delete(slugB);
      await h.api.moveTaskStage(token, task.id, 'do');
      const retried = h.client.workflow.getHandle(task.id);
      // The replacement starts past the point of no return: nothing offers to
      // cancel or discard the half that already landed.
      await expect.poll(async () => (await view(retried)).stage, { timeout: 30_000 }).toBe('do');
      const resumed = await view(retried);
      expect(resumed.pointOfNoReturnPassed).toBe(true);
      expect(resumed.actions.find((action: any) => action.name === 'cancel')?.enabled ?? false).toBe(false);
      await expect.poll(async () => (await view(retried)).status, { timeout: 30_000 }).toBe('waiting');
      await h.api.signalTask(token, task.id, 'followUp', '@openpr');

      await expect(retried.result()).resolves.toMatchObject({ stage: 'done' });
      // The merged PR was left alone; the open one landed.
      expect(merged.merged_at).toBeTruthy();
      expect(open.merged_at).toBeTruthy();
      expect((await git(remoteBySlug.get(slugB)!, ['show', 'main:b.md'])).stdout).toContain('B');
      expect((await view(retried)).prs).toEqual([expect.objectContaining({ slug: slugB, merged: true })]);
      // Failing did not satisfy the dependent; landing did, once.
      await expect.poll(() => fired, { timeout: 30_000 }).toEqual([dependent.id]);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(fired).toEqual([dependent.id]);
    } finally {
      await scheduler.stop();
    }
  }, 120_000);

  it('v1.21 withdraws queued provider siblings before returning a failed participant to Do', async () => {
    const slugA = 'acme/withdraw-a';
    const slugB = 'acme/withdraw-b';
    const repoA = await repoWithOrigin('withdraw-a', slugA);
    const repoB = await repoWithOrigin('withdraw-b', slugB);
    const project = (await h.store.createProject('Withdraw siblings', { repos: [repoA, repoB], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'withdraw-installation', accountLogin: 'acme', accountType: 'Organization' }));
    for (const [providerId, name, slug] of [['withdraw-a', 'withdraw-a', slugA], ['withdraw-b', 'withdraw-b', slugB]] as const) {
      const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github', providerId,
        owner: 'acme', name, sshUrl: `git@github.com:${slug}.git`, defaultBranch: 'main', private: true,
        gitConnectionId: connection.id }));
      (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    }
    nativeQueueSlugs.add(slugA);
    githubReadinessBySlug.set(slugB, {
      mergeStateStatus: 'CLEAN', statusCheckRollup: { state: 'PENDING', contexts: { nodes: [] } },
    });
    const task = (await h.store.createTask({ projectId: project.id, title: 'Withdraw siblings', workflow: 'software-dev',
      workflowVersion: '1.21.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const nameA = path.basename(repoA);
    const nameB = path.basename(repoB);
    const handle = await h.client.workflow.start('softwareDev@1.21.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id, args: [{
        taskId: task.id, projectId: project.id, title: 'Withdraw siblings',
        prompt: `@write ${nameA}/a.md :: A\n@write ${nameB}/b.md :: B\n`
          + `@run git -C ${nameA} add -A && git -C ${nameA} commit -q -m A\n`
          + `@run git -C ${nameB} add -A && git -C ${nameB} commit -q -m B\n@openpr`,
        base: 'main', target: 'main', githubPollMs: 10,
        project: { repos: [repoA, repoB], defaultBase: 'main', defaultTarget: 'main', remote: 'pr', landingAuthority: 'auto' },
      }],
    });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    await handle.signal('confirm');
    await expect.poll(async () => Object.values((await view(handle)).landing?.participants ?? {})
      .map((candidate: any) => `${candidate.slug}:${candidate.owner}`).sort().join('|'),
    { timeout: 30_000 }).toBe(`${slugA}:provider|${slugB}:karmax`);

    githubReadinessBySlug.set(slugB, {
      mergeStateStatus: 'UNSTABLE',
      statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{
        __typename: 'StatusContext', context: 'integration', state: 'FAILURE', description: 'cross-repo contract failed',
      }] } },
    });
    await handle.signal('providerChanged');
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('do');
    expect(providerWithdrawals).toEqual(expect.arrayContaining(['dequeue:PR_1', 'disable:PR_1']));
    const repairing = await view(handle);
    expect(repairing.state.mergeDomains).toBeUndefined();
    expect(repairing.landing.participants['acme/withdraw-a#1']).toMatchObject({ owner: 'unowned', state: 'ready' });
    expect(repairing.messages.map((message: any) => message.text).join('\n')).toMatch(/cross-repo contract failed/i);
    await handle.signal('cancel');
    await expect(handle.result()).resolves.toMatchObject({ stage: 'cancelled' });
  }, 120_000);

  it('keeps large conversations out of landing polls through worker replay and successful landing', async () => {
    const repo = await repoWithOrigin('github-history-size');
    const project = (await h.store.createProject('Bounded landing history', { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'history-size', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: 'history-size-repo', owner: 'acme', name: 'pipeline', sshUrl: REMOTE,
      defaultBranch: 'main', private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Large CI conversation', workflow: 'software-dev',
      workflowVersion: '1.26.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const log = 'CI diagnostic detail '.repeat(15_000);
    const handle = await h.client.workflow.start('softwareDev@1.26.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id, args: [{
        taskId: task.id, projectId: project.id, title: task.title,
        prompt: `${log}\n@write history.md :: preserved proposal\n@review Ready`, base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' }, githubPollMs: 60_000,
      }],
    });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    githubReadiness = { mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' };
    await handle.signal('confirm');
    const publications = async () => (await h.store.eventsSince(task.id, 0)).filter((e) => e.type === 'view.updated').length;
    // Let the read-only watcher settle before stopping its worker. Each wake
    // must complete a real GitHub read without republishing the conversation.
    const watcherId = `${task.id}/landing-watch/0`;
    const waitForPoll = async () => {
      await expect.poll(async () => {
        const description = await h.client.workflowService.describeWorkflowExecution({
          namespace: h.client.options.namespace, execution: { workflowId: watcherId },
        }).catch(() => undefined);
        const current = (await h.store.getTask(task.id))?.lastView;
        return !!description && current?.stage === 'merge' && current.waitingFor?.kind === 'github'
          && !description.pendingActivities?.length && !description.pendingWorkflowTask;
      }, { timeout: 30_000 }).toBe(true);
    };
    const advancePolls = async (count: number) => {
      for (let i = 0; i < count; i++) {
        const previous = readinessReads;
        await handle.signal('providerChanged');
        await expect.poll(() => readinessReads, { timeout: 10_000 }).toBeGreaterThan(previous);
        await waitForPoll();
      }
    };
    await waitForPoll();
    const initialPublications = await publications();
    await advancePolls(5);
    await h.restartWorker();
    await advancePolls(5);
    expect(await publications()).toBe(initialPublications);
    const live = await view(handle);
    expect(live.stage).toBe('merge');
    expect(live.messages.map((m: any) => m.text).join('\n')).toContain(log);
    expect((await h.store.getTask(task.id))?.lastView?.messages).toEqual(live.messages);
    githubReadiness = {};
    await handle.signal('providerChanged');
    await expect(handle.result()).resolves.toMatchObject({ stage: 'done' });
    expect((await git(remoteBySlug.get(SLUG)!, ['show', 'main:history.md'])).stdout).toContain('preserved proposal');
    // Keep each diagnostic response below gRPC's 4MB limit even with the large
    // initial prompt. Fetching the default 1000-event page can exceed it.
    const events = [];
    let nextPageToken: Uint8Array | undefined;
    do {
      const page = await h.client.workflowService.getWorkflowExecutionHistory({
        namespace: h.client.options.namespace, execution: { workflowId: task.id },
        maximumPageSize: 50, nextPageToken,
      });
      events.push(...(page.history?.events ?? []));
      nextPageToken = page.nextPageToken ?? undefined;
    } while (nextPageToken?.length);
    const scheduled = events.flatMap((e) => e.activityTaskScheduledEventAttributes?.activityType?.name === 'publishView'
      ? [e.activityTaskScheduledEventAttributes] : []);
    const decode = (payload: any) => JSON.parse(Buffer.from(payload.data).toString());
    const bodies = scheduled.map((e) => decode(e.input!.payloads![1]));
    expect(bodies.filter((v) => v.messages === undefined).length).toBeGreaterThan(0);
    expect(JSON.stringify(events).length).toBeLessThan(10_000_000);
    // Idle GitHub observations add no publication commands at all.
    expect(scheduled.length).toBeLessThan(35);
    expect((await h.store.getTask(task.id))?.lastView?.messages).toEqual(live.messages);
  }, 240_000);

  it('unsticks a v1.12 execution when GitHub reports a conflict only in the merge refusal', async () => {
    const repo = await repoWithOrigin('github-legacy-conflict');
    const project = (await h.store.createProject('Legacy GitHub conflict', { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: '45', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github', providerId: '80',
      owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main', private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Unstick legacy conflict', workflow: 'software-dev',
      workflowVersion: '1.12.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const handle = await h.client.workflow.start('softwareDev@1.12.0', {
      taskQueue: TASK_QUEUE,
      workflowId: task.id,
      args: [{
        taskId: task.id, projectId: project.id, title: 'Unstick legacy conflict',
        prompt: '@write legacy-conflict.md :: repaired proposal\n@review Ready', base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' },
      }],
    });

    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    githubReadiness = { mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' };
    mergeHttpStatus = 409;
    mergeFailureMessage = 'Pull Request has merge conflicts';
    await handle.signal('confirm');

    await expect.poll(async () => {
      const current = await view(handle);
      const context = current.messages.map((message: any) => message.text).join('\n');
      return `${current.stage}/${/merge conflicts.*Finish the Do turn/is.test(context)}`;
    }, { timeout: 30_000 }).toBe('review/true');

    githubReadiness = {};
    mergeHttpStatus = undefined;
    mergeFailureMessage = undefined;
    await handle.signal('confirm');
    expect(await handle.result()).toMatchObject({ stage: 'done', sha: prs[0].merge_commit_sha });
  }, 120_000);

  // #1230: GitHub errors back off for hours instead of holding a person after
  // three, and that wait takes a follow-up, which returns the task to Do.
  it('v1.14 backs off transient GitHub errors and lets a follow-up during the backoff return to Do', async () => {
    const repo = await repoWithOrigin('github-error-recovery');
    const project = (await h.store.createProject('GitHub error recovery', { repos: [repo], remote: 'pr' }));
    const connection = (await h.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: '44', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await h.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github', providerId: '79',
      owner: 'acme', name: 'pipeline', sshUrl: REMOTE, defaultBranch: 'main', private: true, gitConnectionId: connection.id }));
    (await h.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Recover GitHub', workflow: 'software-dev',
      workflowVersion: '1.14.0', params: { prompt: 'x', _githubAccountId: 'a-github' },
      createdBy: { kind: 'user', userId: 'a' } }));
    const handle = await h.client.workflow.start('softwareDev@1.14.0', {
      taskQueue: TASK_QUEUE,
      workflowId: task.id,
      args: [{
        taskId: task.id, projectId: project.id, title: 'Recover GitHub',
        prompt: '@write retry.md :: retry proposal\n@review Ready', base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' },
        githubPollMs: 10,
      }],
    });

    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    mergeHttpStatus = 503;
    await handle.signal('confirm');
    await expect.poll(async () => {
      const current = await view(handle);
      return `${current.stage}/${current.status}/${current.waitingFor?.kind}/${current.actions.map((action: any) => action.name).join(',')}`
        + `/${/Trying again in \d+ s \(attempt [4-9]\)/.test(current.waitingFor?.detail ?? '')}`;
    }, { timeout: 30_000 }).toBe('merge/waiting/github/followUp,cancel/true');

    mergeHttpStatus = undefined;
    await handle.signal('followUp', { id: 'repair-github', role: 'user', text: 'Retry from Do after the GitHub outage.', ts: Date.now() }, 'do');
    await expect.poll(async () => {
      const current = await view(handle);
      return `${current.stage}/${current.messages.some((message: any) => message.text.includes('Retry from Do'))}`;
    }, { timeout: 30_000 }).toBe('review/true');
    await handle.signal('confirm');
    expect(await handle.result()).toMatchObject({ stage: 'done' });
  }, 120_000);

  /** Task 419 was already pinned to 1.10.0 when branch-before-PR shipped. Its
   *  recorded workflow must remain replay-compatible, but a newly fixed activity
   *  can let its empty PR stage be a no-op; the historical Merge stage then does
   *  exactly what it always did: commit the dirty result and land it safely. */
  it('lets a pinned 1.10 workflow with uncommitted work continue past its empty PR stage', async () => {
    const repo = await repoWithOrigin('pinned-1-10');
    const taskId = newId('task');
    const handle = await h.client.workflow.start('softwareDev@1.10.0', {
      taskQueue: TASK_QUEUE,
      workflowId: taskId,
      args: [{
        taskId,
        projectId: 'p1',
        title: 'Historical dirty branch',
        prompt: '@write historical.md :: preserved by Merge\n@review Added historical.md',
        base: 'main',
        target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' },
      }],
    });

    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    await handle.signal('confirm');
    expect((await handle.result()).stage).toBe('done');

    expect(prs).toHaveLength(0); // this historical pin cannot add a post-Merge PR command
    const origin = path.join(originDir, 'pinned-1-10.git');
    expect((await git(origin, ['show', 'main:historical.md'])).stdout).toContain('preserved by Merge');
    const final = await view(handle);
    const merge = final.transcripts.find((transcript: any) => transcript.role === 'merge');
    expect(merge.messages.map((message: any) => message.text).join('\n')).toMatch(/commit any work that should land/i);
  }, 120_000);

  it('pushes a post-PR conflict resolution back to the pull-request branch before landing it', async () => {
    const repo = await repoWithOrigin('post-pr-conflict');
    fs.writeFileSync(path.join(repo, 'conflict.txt'), 'base\n');
    await git(repo, ['add', '-A']);
    await git(repo, ['commit', '-q', '-m', 'add conflict base']);
    await git(repo, ['push', '-q', 'origin', 'main']);

    const taskId = newId('task');
    const handle = await h.client.workflow.start('softwareDev@1.11.0', {
      taskQueue: TASK_QUEUE,
      workflowId: taskId,
      args: [{
        taskId,
        projectId: 'p1',
        title: 'Resolve after PR',
        prompt: '@write conflict.txt :: task version\n@review Changed conflict.txt',
        base: 'main',
        target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' },
      }],
    });

    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    // Race the target immediately after GitHub accepts the initial PR. The first
    // protected landing now conflicts, so the Merge agent must resolve it after
    // the PR already exists.
    afterPrOpened = async () => {
      fs.writeFileSync(path.join(repo, 'conflict.txt'), 'target version\n');
      await git(repo, ['add', '-A']);
      await git(repo, ['commit', '-q', '-m', 'race target after PR']);
    };
    await handle.signal('confirm');
    expect((await handle.result()).stage).toBe('done');

    const origin = path.join(originDir, 'post-pr-conflict.git');
    expect((await git(origin, ['show', `tavya/${taskId}:conflict.txt`])).stdout)
      .toBe('resolved after PR\n');
    expect((await git(origin, ['show', 'main:conflict.txt'])).stdout)
      .toBe('resolved after PR\n');
    const merge = (await view(handle)).transcripts.find((transcript: any) => transcript.role === 'merge');
    expect(merge.messages.map((message: any) => message.text).join('\n')).toContain('unresolved conflicts');
  }, 120_000);

  /** Workflow versions are pinned per execution (SPEC §5.1): a task started
   *  before the PR lifecycle existed keeps running the behavior it recorded, so
   *  the reconcile/close steps must be gated by version, not by policy alone. */
  it('leaves the PR untouched after the merge for an execution pinned to 1.7.0', async () => {
    const repo = await repoWithOrigin('legacy');
    const taskId = newId('task');
    const handle = await h.client.workflow.start('softwareDev@1.7.0', {
      taskQueue: TASK_QUEUE,
      workflowId: taskId,
      args: [{
        taskId,
        projectId: 'p1',
        title: 'Legacy',
        prompt: 'Implement it.\n@write legacy.js :: export const l = 1;\n'
          + '@run git add -A && git commit -q -m "add legacy.js"\n@review Added legacy.js',
        base: 'main',
        target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', remote: 'pr' },
      }],
    });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    await handle.signal('confirm');
    expect((await handle.result()).stage).toBe('done');

    // The PR still opens — that half of the stage is version-independent.
    expect(prs).toHaveLength(1);
    expect(prs[0].head.ref).toBe(`tavya/${taskId}`);
    // …but nothing reconciles it, exactly as this version's history recorded.
    expect(prs[0].state).toBe('open');
    expect(comments).toEqual([]);
  }, 120_000);
});
