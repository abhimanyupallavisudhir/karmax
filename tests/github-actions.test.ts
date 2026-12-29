import { describe, expect, it } from 'vitest';
import {
  GithubActionsApi,
  GithubActionsApiError,
  actionLogExcerpt,
  classifyGithubActionsFailure,
  classifyRerunRefusal,
  classifyGithubCheckStates,
  githubActionsRunIdFromUrl,
  githubRequiredCheckKey,
  reconcileGithubActionsRuns,
  renderGithubActionsFailure,
  summarizeGithubActionsFailure,
  type GithubActionsFailureInspection,
} from '../src/integrations/github-actions.js';

const run = (overrides: Record<string, unknown> = {}) => ({
  id: 42, name: 'Deploy', display_title: 'Deploy main', workflow_id: 7,
  run_number: 11, run_attempt: 2, event: 'push', status: 'completed', conclusion: 'failure',
  head_branch: 'main', head_sha: 'abc123', html_url: 'https://github.test/acme/app/actions/runs/42',
  created_at: '2026-08-09T00:00:00Z', updated_at: '2026-08-09T00:01:00Z',
  actor: { login: 'alice' }, triggering_actor: { login: 'bob' }, ...overrides,
});

it('backs off rate limits and preserves scrubbed GitHub error messages', async () => {
  const delays: number[] = [];
  let calls = 0;
  const api = new GithubActionsApi('installation-secret', {
    sleep: async (ms) => { delays.push(ms); },
    fetch: (async () => {
      calls++;
      if (calls === 1) return Response.json({ message: 'API rate limit exceeded' }, { status: 403,
        headers: { 'retry-after': '2' } });
      return Response.json({ message: 'Workflow disabled for installation-secret' }, { status: 422 });
    }) as typeof fetch,
  });
  await expect(api.listWorkflows('acme/app')).rejects.toThrow('Workflow disabled for [REDACTED]');
  expect(delays).toEqual([2000]);
  expect(calls).toBe(2);
});

describe('GitHub Actions API', () => {
  const inspection = (log: string, overrides: Partial<GithubActionsFailureInspection['run']> = {}): GithubActionsFailureInspection => ({
    run: {
      id: 42, name: 'CI', workflowId: 7, runNumber: 11, attempt: 1, event: 'pull_request',
      status: 'completed', conclusion: 'failure', branch: 'tavya/task', headSha: 'abc123',
      url: 'https://github.test/acme/app/actions/runs/42', createdAt: '', updatedAt: '', ...overrides,
    },
    jobs: [],
    failedJobs: [{ id: 99, name: 'test', status: 'completed', conclusion: 'failure', url: 'https://github.test/jobs/99',
      steps: [{ number: 1, name: 'Run tests', status: 'completed', conclusion: 'failure' }],
      log: { excerpt: log, downloadedBytes: log.length, truncated: false } }],
    artifacts: [], notices: [],
  });

  const misleading = [
    'taskPaymentsHtml("tp-payments", true)',
    'ACTION_REQUIRED', 'startup_failure', 'CANCELLED', 'timed_out',
    'Recent account payments have failed or your spending limit needs to be increased',
    'The job was not started because your account is locked due to a billing issue.',
    'Actions is disabled for this repository',
    'Resource not accessible by integration',
    'requires approval; approve and run; action required',
    'Quota for Actions minutes exhausted; no included minutes',
    'The hosted runner lost communication with the server',
    'The operation was canceled',
    'Canceling since a higher priority waiting request for CI exists',
    'billing'.repeat(20_000),
  ];

  it.each(misleading.map((text, index) => [index, text] as const))(
    'does not classify repository-controlled text as provider evidence (%s)', (_index, text) => {
      const value = inspection(text);
      value.run.name = text;
      value.run.displayTitle = text;
      value.notices = [`Could not read logs for ${text}`];
      value.failedJobs[0]!.name = text;
      value.failedJobs[0]!.steps[0]!.name = text;
      const decision = classifyGithubActionsFailure(value, { checkContext: text });
      expect(decision.disposition).toBe('revision');
      expect(decision.waitReason).toBeUndefined();
    });

  it.each(['action_required', 'cancelled', 'timed_out', 'stale', 'startup_failure'])(
    'classifies structured %s independently of annotation wording', (conclusion) => {
      for (const checkContext of misleading) {
        const value = inspection(checkContext, { conclusion });
        value.failedJobs[0]!.conclusion = conclusion;
        value.failedJobs[0]!.steps = [];
        expect(classifyGithubActionsFailure(value, { checkContext }).disposition)
          .toBe(['action_required', 'startup_failure'].includes(conclusion) ? 'human' : 'retry');
      }
    });

  it.each(misleading.map((text, index) => [index, text] as const))(
    'keeps unstarted or uninspectable failures neutral regardless of wording (%s)', (_index, text) => {
      const value = inspection('');
      value.failedJobs = [];
      const decision = classifyGithubActionsFailure(value, { checkContext: text });
      expect(decision).toMatchObject({ disposition: 'human', waitReason: 'GitHub Actions failure needs inspection' });
      expect(decision.reason).not.toMatch(/billing|account|cannot fix/i);
      expect(renderGithubActionsFailure(decision)).toContain(text.slice(0, 100));
    });

  it('uses every job, including failures outside the downloaded log cap', () => {
    const value = inspection('');
    value.jobs = [{ ...value.failedJobs[0]!, id: 101 }];
    value.failedJobs = [];
    expect(classifyGithubActionsFailure(value).disposition).toBe('revision');
  });

  it('recognizes failure evidence even if logs are unavailable and ignores cancelled fixtures', () => {
    const value = inspection('');
    delete value.failedJobs[0]!.log;
    value.notices = ['Could not read logs for billing: Resource not accessible by integration'];
    expect(classifyGithubActionsFailure(value).disposition).toBe('revision');
  });

  it('keeps diagnostics for code repair without using them as authority', () => {
    const text = 'tests/billing.test.ts:14: expected "recent account payments have failed"';
    const decision = classifyGithubActionsFailure(inspection('test failed'), { checkContext: text });
    expect(decision.disposition).toBe('revision');
    expect(renderGithubActionsFailure(decision)).toContain(text);
  });

  it('prioritizes failed execution evidence over a different interrupted job', () => {
    const value = inspection('error', { conclusion: 'cancelled' });
    value.jobs = [{ ...value.failedJobs[0]!, id: 102, conclusion: 'timed_out', steps: [] }];
    expect(classifyGithubActionsFailure(value).disposition).toBe('revision');
  });

  it('retries when the only failed step is a gate that ran after an interrupted job (task 459)', () => {
    const value = inspection('results: success cancelled success', { conclusion: 'cancelled' });
    value.failedJobs[0]!.startedAt = '2026-10-01T21:03:09Z';
    value.jobs = [
      { id: 103, name: 'tests 1/5', status: 'completed', conclusion: 'success', url: '', steps: [],
        startedAt: '2026-10-01T20:37:40Z', completedAt: '2026-10-01T20:52:00Z' },
      { id: 104, name: 'tests 3/5', status: 'completed', conclusion: 'cancelled', url: '',
        steps: [{ number: 4, name: 'Install system libraries', status: 'completed', conclusion: 'cancelled' }],
        startedAt: '2026-10-01T20:37:40Z', completedAt: '2026-10-01T21:03:02Z' },
    ];
    expect(classifyGithubActionsFailure(value).disposition).toBe('retry');
  });

  it('still repairs a failure that ran alongside the interrupted job, gate or not', () => {
    const value = inspection('results: failure cancelled', { conclusion: 'cancelled' });
    value.failedJobs[0]!.startedAt = '2026-10-01T21:03:09Z';
    value.jobs = [
      { id: 103, name: 'tests 1/5', status: 'completed', conclusion: 'failure', url: '',
        steps: [{ number: 5, name: 'Run tests', status: 'completed', conclusion: 'failure' }],
        startedAt: '2026-10-01T20:37:40Z', completedAt: '2026-10-01T20:52:00Z' },
      { id: 104, name: 'tests 3/5', status: 'completed', conclusion: 'timed_out', url: '', steps: [],
        startedAt: '2026-10-01T20:37:40Z', completedAt: '2026-10-01T21:03:02Z' },
    ];
    expect(classifyGithubActionsFailure(value).disposition).toBe('revision');
  });

  // CI #1711/#1716/#1720 (2026-10-09): Docker Hub refused the shards' postgres
  // service image, so every shard failed at GitHub's own "Initialize
  // containers" before a test ran, and the aggregate gate failed after them.
  // Each sent Do to look for a code defect that did not exist.
  it('reruns a failure confined to the runner setting the job up, and the gate that ran after it', () => {
    const value = inspection('results: failure failure');
    value.failedJobs[0]!.startedAt = '2026-10-09T21:10:00Z';
    value.jobs = [
      { id: 103, name: 'tests 1/8', status: 'completed', conclusion: 'failure', url: '',
        steps: [{ number: 1, name: 'Set up job', status: 'completed', conclusion: 'success' },
          { number: 2, name: 'Initialize containers', status: 'completed', conclusion: 'failure' }],
        startedAt: '2026-10-09T21:00:00Z', completedAt: '2026-10-09T21:04:00Z' },
      { id: 104, name: 'tests 2/8', status: 'completed', conclusion: 'failure', url: '',
        steps: [{ number: 1, name: 'Set up job', status: 'completed', conclusion: 'failure' }],
        startedAt: '2026-10-09T21:00:00Z', completedAt: '2026-10-09T21:01:00Z' },
    ];
    expect(classifyGithubActionsFailure(value)).toMatchObject({ disposition: 'retry' });
  });

  it('still repairs a test failure beside a job that failed while being set up', () => {
    const value = inspection('FAIL tests/x.test.ts');
    value.jobs = [
      { id: 104, name: 'tests 2/8', status: 'completed', conclusion: 'failure', url: '',
        steps: [{ number: 2, name: 'Initialize containers', status: 'completed', conclusion: 'failure' }],
        startedAt: '2026-10-09T21:00:00Z', completedAt: '2026-10-09T21:01:00Z' },
    ];
    expect(classifyGithubActionsFailure(value).disposition).toBe('revision');
  });

  it('does not take a repository step named like a runner step for setup', () => {
    const value = inspection('error');
    value.failedJobs[0]!.steps = [{ number: 4, name: 'Set up job', status: 'completed', conclusion: 'failure' }];
    expect(classifyGithubActionsFailure(value).disposition).toBe('revision');
  });

  it('does not invent a cause when all jobs are skipped or metadata is partial', () => {
    const value = inspection('');
    value.failedJobs = [];
    value.jobs = [{ id: 102, name: 'billing', status: 'completed', conclusion: 'skipped', steps: [], url: '' }];
    value.notices = ['Job listing capped at 1,000', 'Failed to read logs: Actions is disabled'];
    expect(classifyGithubActionsFailure(value)).toMatchObject({
      disposition: 'human', waitReason: 'GitHub Actions failure needs inspection',
    });
  });

  it('routes post-merge failures to deployment recovery', () => {
    expect(classifyGithubActionsFailure(inspection('anything'), { postMerge: true }).disposition).toBe('deployment');
    expect(githubActionsRunIdFromUrl('https://github.com/acme/app/actions/runs/123/job/456')).toBe(123);
    expect(githubActionsRunIdFromUrl('https://github.com/acme/app/pull/1')).toBeUndefined();
  });

  it('classifies fallback checks from state fields only', () => {
    for (const state of ['FAILURE', 'ERROR', 'UNKNOWN', 'conclusion: CANCELLED', 'requires approval'])
      expect(classifyGithubCheckStates([state])).toBeUndefined();
    expect(classifyGithubCheckStates(['ACTION_REQUIRED'])).toMatchObject({ disposition: 'human' });
    expect(classifyGithubCheckStates(['STARTUP_FAILURE'])).toMatchObject({ disposition: 'human' });
    for (const state of ['CANCELLED', 'TIMED_OUT', 'STALE'])
      expect(classifyGithubCheckStates([state])).toMatchObject({ disposition: 'retry' });
  });

  it('reconciles duplicate run observations by canonical exact-head validation identity', () => {
    const identity = { repository: 'Acme/App', pullRequest: 118, headSha: 'c19ce3c', workflowId: 7, check: 'CI' };
    const cancelled = inspection('The operation was canceled.', {
      id: 365, workflowId: 7, runNumber: 365, attempt: 1, conclusion: 'cancelled',
      headSha: 'c19ce3c',
      pullRequests: [{ number: 118, headSha: 'c19ce3c' }],
    }).run;
    const active = { ...cancelled, id: 366, runNumber: 366, status: 'in_progress', conclusion: undefined };
    const key = githubRequiredCheckKey(identity);
    expect(key).toBe('acme/app#118:c19ce3c:workflow:7:check:ci');
    expect(reconcileGithubActionsRuns(identity, cancelled, [cancelled, active])).toMatchObject({
      key, current: { id: 366, attempt: 1 }, replacement: { id: 366 },
    });
    expect(reconcileGithubActionsRuns(identity, cancelled, [cancelled, active]).successful).toBeUndefined();

    const successful = { ...active, status: 'completed', conclusion: 'success' };
    expect(reconcileGithubActionsRuns(identity, cancelled, [cancelled, successful])).toMatchObject({
      current: { id: 366 }, replacement: { id: 366 }, successful: { id: 366 },
    });
    const laterFailure = { ...successful, id: 368, runNumber: 368, conclusion: 'failure' };
    const failedCurrent = reconcileGithubActionsRuns(identity, cancelled, [successful, laterFailure]);
    expect(failedCurrent).toMatchObject({ current: { id: 368 }, replacement: { id: 368 } });
    expect(failedCurrent.successful).toBeUndefined();
    const duplicateCancelled = { ...cancelled, id: 366, runNumber: 366,
      updatedAt: '2026-08-14T00:03:00Z' };
    const survivingRerun = { ...cancelled, id: 365, runNumber: 365, attempt: 2,
      status: 'completed', conclusion: 'success', updatedAt: '2026-08-14T00:15:00Z' };
    expect(reconcileGithubActionsRuns(identity, duplicateCancelled,
      [duplicateCancelled, survivingRerun])).toMatchObject({
      current: { id: 365, attempt: 2 }, successful: { id: 365, attempt: 2 },
    });
    // A run for another revision or workflow never becomes a replacement.
    const foreign = { ...active, id: 367, workflowId: 8,
      pullRequests: [{ number: 118, headSha: 'different-head' }] };
    expect(reconcileGithubActionsRuns(identity, cancelled, [foreign]).current.id).toBe(365);
  });

  // PR #540 (2026-10-08): its head's run was cancelled, and GitHub listed the
  // previous head's green run with `pull_requests[].head.sha` set to the PR's
  // *current* head. That field describes the PR now, not the commit the run
  // tested, so the old run satisfied the new head and broken tests landed.
  it('never lets a run of an earlier PR head satisfy the current head', () => {
    const identity = { repository: 'acme/app', pullRequest: 540, headSha: 'b3897fd', workflowId: 7, check: 'tests 1/5' };
    const cancelled = inspection('The operation was canceled.', {
      id: 1622, runNumber: 1622, conclusion: 'cancelled', headSha: 'b3897fd',
      updatedAt: '2026-10-08T22:06:38Z',
      pullRequests: [{ number: 540, headSha: 'b3897fd' }],
    }).run;
    const earlierHead = { ...cancelled, id: 1613, runNumber: 1613, conclusion: 'success', headSha: 'f79e196',
      updatedAt: '2026-10-08T21:11:58Z' };
    const reconciliation = reconcileGithubActionsRuns(identity, cancelled, [cancelled, earlierHead]);
    expect(reconciliation.successful).toBeUndefined();
    expect(reconciliation.current.id).toBe(1622);
    expect(reconciliation.runs.map((candidate) => candidate.id)).toEqual([1622]);
    // Nor does the observed run itself count when it tested another commit.
    expect(reconcileGithubActionsRuns(identity, earlierHead, [cancelled]).successful).toBeUndefined();
  });

  it('lists normalized runs with bounded provider filters', async () => {
    let requested = '';
    const api = new GithubActionsApi('installation-token', { apiBase: 'https://api.github.test',
      fetch: (async (input, init) => {
        requested = String(input);
        expect((init?.headers as Record<string, string>).authorization).toBe('Bearer installation-token');
        return Response.json({ total_count: 1, workflow_runs: [run()] });
      }) as typeof fetch });

    await expect(api.listRuns('acme/app', {
      branch: 'main', status: 'failure', workflow: 'deploy.yml', page: 2, perPage: 10,
    })).resolves.toEqual({ total: 1, page: 2, perPage: 10, runs: [expect.objectContaining({
      id: 42, name: 'Deploy', displayTitle: 'Deploy main', attempt: 2, conclusion: 'failure',
      branch: 'main', actor: 'alice', triggeringActor: 'bob',
    })] });
    const url = new URL(requested);
    expect(url.pathname).toBe('/repos/acme/app/actions/workflows/deploy.yml/runs');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ branch: 'main', status: 'failure', page: '2', per_page: '10' });
    await expect(api.listRuns('acme/app', { status: 'made-up' as any })).rejects.toThrow('invalid GitHub Actions status');
  });

  it('inspects failed jobs, steps, bounded logs, and artifact metadata without leaking signed URLs or auth', async () => {
    const calls: Array<{ url: string; auth?: string }> = [];
    const signed = 'https://results.blob.core.windows.net/log.txt?sig=super-secret';
    const fakeFetch = async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input);
      calls.push({ url, auth: (init.headers as Record<string, string> | undefined)?.authorization });
      const pathname = new URL(url).pathname;
      if (pathname === '/repos/acme/app/actions/runs/42') return Response.json(run());
      if (pathname === '/repos/acme/app/actions/runs/42/jobs') return Response.json({ jobs: [{
        id: 99, name: 'deploy-production', status: 'completed', conclusion: 'failure',
        html_url: 'https://github.test/jobs/99', runner_name: 'hosted',
        steps: [{ number: 1, name: 'Checkout', status: 'completed', conclusion: 'success' },
          { number: 2, name: 'Deploy', status: 'completed', conclusion: 'failure' }],
      }, { id: 100, name: 'lint', status: 'completed', conclusion: 'success', html_url: 'https://github.test/jobs/100' }] });
      if (pathname === '/repos/acme/app/actions/runs/42/artifacts') return Response.json({ artifacts: [{
        id: 5, name: 'deployment-report', size_in_bytes: 1234, expired: false,
        created_at: '2026-08-09T00:00:00Z', expires_at: '2026-08-16T00:00:00Z',
      }] });
      if (pathname === '/repos/acme/app/actions/jobs/99/logs')
        return new Response(null, { status: 302, headers: { location: signed } });
      if (url === signed) return new Response('setup\nDeploying\n##[error]permission denied\nError: process exited 1\n');
      return new Response('not found', { status: 404 });
    };
    const api = new GithubActionsApi('installation-token', { apiBase: 'https://api.github.test', fetch: fakeFetch as typeof fetch });

    const result = await api.inspectFailure('acme/app', 42);
    expect(result).toMatchObject({
      run: { id: 42, conclusion: 'failure' },
      jobs: [{ id: 99, steps: [{ name: 'Checkout' }, { name: 'Deploy', conclusion: 'failure' }] }, { id: 100 }],
      failedJobs: [{ id: 99, log: { downloadedBytes: expect.any(Number), truncated: false } }],
      artifacts: [{ id: 5, name: 'deployment-report', sizeBytes: 1234, expired: false }],
      notices: [],
    });
    expect(result.failedJobs[0]!.log!.excerpt).toContain('permission denied');
    expect(JSON.stringify(result)).not.toContain('super-secret');
    expect(calls.find((call) => call.url === signed)?.auth).toBeUndefined();
    expect(calls.filter((call) => call.url.startsWith('https://api.github.test')).every((call) => call.auth === 'Bearer installation-token')).toBe(true);
  });

  it('bounds downloaded log bytes and returned diagnostics', async () => {
    const large = `${'ordinary output\n'.repeat(10_000)}##[error]late failure\n`;
    const api = new GithubActionsApi('token', { apiBase: 'https://api.github.test',
      maxLogDownloadBytes: 64 * 1024, maxLogExcerptChars: 4 * 1024, maxJobLogs: 1,
      fetch: (async (input) => {
        const pathname = new URL(String(input)).pathname;
        if (pathname.endsWith('/runs/42')) return Response.json(run());
        if (pathname.endsWith('/runs/42/jobs')) return Response.json({ jobs: [{ id: 99, name: 'test', status: 'completed', conclusion: 'failure', steps: [] }] });
        if (pathname.endsWith('/runs/42/artifacts')) return Response.json({ artifacts: [] });
        if (pathname.endsWith('/jobs/99/logs')) return new Response(large);
        return new Response('not found', { status: 404 });
      }) as typeof fetch });
    const result = await api.inspectFailure('acme/app', 42);
    expect(result.failedJobs[0]!.log).toMatchObject({ downloadedBytes: 64 * 1024, truncated: true });
    expect(result.failedJobs[0]!.log!.excerpt.length).toBeLessThanOrEqual(4 * 1024 + 50);
  });

  it('refreshes one rejected installation token and supports only the explicit write primitives', async () => {
    const calls: Array<{ path: string; method: string; body?: string; auth?: string }> = [];
    let first = true;
    const api = new GithubActionsApi(async (options) => options?.forceRefresh ? 'fresh' : 'stale', {
      apiBase: 'https://api.github.test', fetch: (async (input, init = {}) => {
        const path = new URL(String(input)).pathname;
        calls.push({ path, method: init.method ?? 'GET', body: String(init.body ?? ''),
          auth: (init.headers as Record<string, string>).authorization });
        if (first) { first = false; return new Response('expired', { status: 401 }); }
        return new Response(null, { status: path.endsWith('/dispatches') ? 204 : path.endsWith('/cancel') ? 202 : 201 });
      }) as typeof fetch,
    });

    await expect(api.rerun('acme/app', 42, true)).resolves.toEqual({ accepted: true, action: 'rerun-failed' });
    await expect(api.rerun('acme/app', 42, false)).resolves.toEqual({ accepted: true, action: 'rerun' });
    await expect(api.cancel('acme/app', 42)).resolves.toEqual({ accepted: true, action: 'cancel' });
    await expect(api.dispatch('acme/app', 'deploy.yml', 'main', { environment: 'production', dry_run: false }))
      .resolves.toEqual({ accepted: true, workflow: 'deploy.yml', ref: 'main' });
    expect(calls[1]).toMatchObject({ path: '/repos/acme/app/actions/runs/42/rerun-failed-jobs', auth: 'Bearer fresh' });
    expect(calls.map((call) => call.path)).toEqual(expect.arrayContaining([
      '/repos/acme/app/actions/runs/42/rerun', '/repos/acme/app/actions/runs/42/cancel',
      '/repos/acme/app/actions/workflows/deploy.yml/dispatches',
    ]));
    expect(calls.at(-1)!.body).toBe(JSON.stringify({ ref: 'main', inputs: { environment: 'production', dry_run: 'false' } }));
    await expect(api.dispatch('acme/app', '../workflow', 'main')).rejects.toThrow('workflow must be');
  });

  it('preserves API status classification and extracts useful log context', async () => {
    const api = new GithubActionsApi('token', { fetch: (async () => new Response('forbidden', { status: 403 })) as typeof fetch });
    const error = await api.listRuns('acme/app').catch((value) => value);
    expect(error).toBeInstanceOf(GithubActionsApiError);
    expect(error.status).toBe(403);
    expect(actionLogExcerpt('noise\nbefore\nError: broken\nafter\n')).toContain('before\nError: broken\nafter');
  });

  // Task #735 (CI #2250): GitHub locked the account over a declined bill, so
  // every job ended in 2 s with no steps and no log (404). The only evidence
  // was each check run's annotation, and the person was told nothing but
  // "Inspect the startup diagnostics".
  it('reports why GitHub never started a job, without treating it as ownership evidence', async () => {
    const billing = 'The job was not started because your account is locked due to a billing issue.';
    const paths: string[] = [];
    const api = new GithubActionsApi('token', { apiBase: 'https://api.github.test', fetch: (async (input) => {
      const url = new URL(String(input)); paths.push(url.pathname);
      const job = (id: number, name: string, steps: unknown[] = []) => ({ id, name, status: 'completed', conclusion: 'failure',
        steps, check_run_url: `https://api.github.test/repos/acme/app/check-runs/${id + 1000}` });
      if (url.pathname.endsWith('/runs/42')) return Response.json(run({ run_attempt: 1 }));
      if (url.pathname.endsWith('/runs/42/jobs')) return Response.json({ jobs: [job(98, 'tests 1/2'), job(99, 'tests 2/2'),
        job(97, 'lint', [{ number: 2, name: 'Lint', status: 'completed', conclusion: 'failure' }])] });
      if (url.pathname.endsWith('/runs/42/artifacts')) return Response.json({ artifacts: [] });
      if (/\/check-runs\/\d+\/annotations$/.test(url.pathname)) return Response.json([
        { path: '.github', start_line: 1, end_line: 1, annotation_level: 'failure', message: billing },
        { path: '.github', start_line: 1, end_line: 1, annotation_level: 'notice', message: 'The ubuntu-latest label will migrate' },
      ]);
      return new Response('not found', { status: 404 });
    }) as typeof fetch });
    const inspected = await api.inspectFailure('acme/app', 42);
    expect(inspected.failedJobs.map((job) => job.startupErrors)).toEqual([[billing], [billing], undefined]);
    // A job that ran steps can annotate anything; only never-started jobs are asked.
    expect(paths).not.toContain('/repos/acme/app/check-runs/1097/annotations');
    expect(inspected.notices).toEqual(['Could not read logs for lint: GitHub job log download failed (404)']);

    const decision = classifyGithubActionsFailure({ ...inspected, failedJobs: inspected.failedJobs.slice(0, 2),
      jobs: inspected.jobs.slice(0, 2), notices: [] });
    expect(decision.disposition).toBe('human');
    const summary = summarizeGithubActionsFailure(decision);
    expect(summary).toContain(`GitHub did not start the failed jobs: ${billing}`);
    expect(summarizeGithubActionsFailure({ ...decision, inspection: { ...inspected } }))
      .toContain(`GitHub did not start tests 1/2, tests 2/2: ${billing}`);
    expect(summary.split(billing)).toHaveLength(2);
    expect(summary).not.toContain('Could not read logs');
    expect(renderGithubActionsFailure(decision)).toContain(`GitHub did not start this job: ${billing}`);
  });

  it('rejects private signed-log redirects before making an unauthenticated SSRF request', async () => {
    const calls: string[] = [];
    const api = new GithubActionsApi('token', { apiBase: 'https://api.github.test', fetch: (async (input) => {
      const url = String(input); calls.push(url);
      const pathname = new URL(url).pathname;
      if (pathname.endsWith('/runs/42')) return Response.json(run());
      if (pathname.endsWith('/runs/42/jobs')) return Response.json({ jobs: [{ id: 99, name: 'test', status: 'completed', conclusion: 'failure', steps: [] }] });
      if (pathname.endsWith('/runs/42/artifacts')) return Response.json({ artifacts: [] });
      if (pathname.endsWith('/jobs/99/logs')) return new Response(null, { status: 302,
        headers: { location: 'https://127.0.0.1/private-log' } });
      return new Response('should not be reached');
    }) as typeof fetch });
    const inspected = await api.inspectFailure('acme/app', 42);
    expect(inspected.failedJobs[0]!.log).toBeUndefined();
    expect(inspected.notices[0]).toMatch(/private job-log location/);
    expect(calls).not.toContain('https://127.0.0.1/private-log');
  });
});

// #1210, #1214 (2026-12-04): GitHub answered 502 "Server Error" to every
// listing of these runs' jobs with per_page=100 (also 20 and 10), while pages
// of 5 or 1 succeeded. Landing asked for 100, failed four times, and held both
// tasks on a person; #1214's failure was a type error in its own new file.
describe('listing a run GitHub cannot list in large pages', () => {
  const jobs = Array.from({ length: 15 }, (_, index) => ({
    id: 1000 + index, run_id: 42, name: index === 2 ? 'workflows + typecheck' : `tests ${index}/15`,
    status: 'completed', conclusion: index === 2 ? 'failure' : 'success', html_url: `https://github.test/jobs/${1000 + index}`,
    started_at: '2026-12-04T00:26:29Z', completed_at: '2026-12-04T00:27:59Z',
    steps: index === 2
      ? [{ number: 9, name: 'Run npm run typecheck', status: 'completed', conclusion: 'failure' }]
      : [{ number: 1, name: 'Run tests', status: 'completed', conclusion: 'success' }],
  }));
  const github = (largestServed: number, calls: string[]) => (async (input: string | URL) => {
    const url = new URL(String(input));
    calls.push(`${url.pathname}?${url.searchParams}`);
    if (url.pathname === '/repos/acme/app/actions/runs/42') return Response.json(run({ event: 'pull_request' }));
    if (url.pathname === '/repos/acme/app/actions/runs/42/artifacts') return Response.json({ total_count: 0, artifacts: [] });
    if (url.pathname === '/repos/acme/app/actions/runs/42/jobs') {
      const perPage = Number(url.searchParams.get('per_page'));
      if (perPage > largestServed) return Response.json({ message: 'Server Error' }, { status: 502 });
      const page = Number(url.searchParams.get('page'));
      return Response.json({ total_count: jobs.length, jobs: jobs.slice((page - 1) * perPage, page * perPage) });
    }
    if (url.pathname === '/repos/acme/app/actions/jobs/1002/logs')
      return new Response("tests/authz-properties.test.ts(730,8): error TS2339: Property 'skipIf' does not exist\n##[error]Process completed with exit code 2.\n");
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  it('lists every job in smaller pages and finds the failed step', async () => {
    const calls: string[] = [];
    const delays: number[] = [];
    const api = new GithubActionsApi('token', { apiBase: 'https://api.github.test', fetch: github(5, calls),
      sleep: async (ms) => { delays.push(ms); } });
    const inspected = await api.inspectFailure('acme/app', 42);
    expect(inspected.jobs.map((job) => job.id)).toEqual(jobs.map((job) => job.id));
    expect(inspected.failedJobs).toMatchObject([{ id: 1002, log: { excerpt: expect.stringContaining("Property 'skipIf' does not exist") } }]);
    expect(classifyGithubActionsFailure(inspected).disposition).toBe('revision');
    // 100 and 25 fail once each, without a wait; 5 serves three pages.
    expect(calls.filter((call) => call.includes('/jobs?')).map((call) => new URLSearchParams(call.split('?')[1]).get('per_page')))
      .toEqual(['100', '25', '5', '5', '5']);
    expect(delays).toEqual([]);
  });

  it('retries a momentary server error, and gives up on one that lasts', async () => {
    let failures = 1;
    const delays: number[] = [];
    const flaky = (async (input: string | URL) => {
      if (new URL(String(input)).pathname === '/repos/acme/app/actions/workflows' && failures-- > 0)
        return Response.json({ message: 'Server Error' }, { status: 502 });
      return Response.json({ total_count: 0, workflows: [] });
    }) as typeof fetch;
    const api = new GithubActionsApi('token', { apiBase: 'https://api.github.test', fetch: flaky, sleep: async (ms) => { delays.push(ms); } });
    await expect(api.listWorkflows('acme/app')).resolves.toMatchObject({ workflows: [] });
    expect(delays).toEqual([1000]);

    const calls: string[] = [];
    const lasting = new GithubActionsApi('token', { apiBase: 'https://api.github.test', fetch: github(0, calls),
      sleep: async (ms) => { delays.push(ms); } });
    await expect(lasting.inspectFailure('acme/app', 42)).rejects.toMatchObject({ status: 502 });
    // Only the smallest page is waited for and asked again.
    expect(calls.filter((call) => call.includes('per_page=1&'))).toHaveLength(3);
    expect(delays).toEqual([1000, 1000, 3000]);
  });
});

// #1861: GitHub's 403 "This workflow is already running" to a rerun request
// parked a task on its owner; a run already rerunning is no refusal.
describe('what a refused rerun means', () => {
  const context = { slug: 'acme/app', runId: 42, runUrl: 'https://github.com/acme/app/actions/runs/42', app: 'tavya' };
  const failed = (status: number, said: string) =>
    new GithubActionsApiError(status, `GitHub Actions API request failed (${status}): ${said}`);

  it('treats a run already running or queued as underway, whatever the status says', () => {
    for (const error of [failed(403, 'This workflow is already running'), failed(409, 'Workflow run is already queued'),
      failed(422, 'This workflow run is not completed'), failed(403, 'The workflow run is still in progress')])
      expect(classifyRerunRefusal(error, context)).toEqual({ kind: 'underway' });
  });

  it('says what a person must do on GitHub when it is really refused', () => {
    const permission = classifyRerunRefusal(failed(403, 'Resource not accessible by integration'), context);
    expect(permission).toMatchObject({ kind: 'refused' });
    expect(permission.kind === 'refused' && permission.advice).toMatch(/“Actions: Read and write” permission on acme\/app.*Configure.*rerun the failed jobs yourself at https:\/\/github\.com\/acme\/app\/actions\/runs\/42.*Retry CI/s);
    const gone = classifyRerunRefusal(failed(404, 'Not Found'), context);
    expect(gone.kind === 'refused' && gone.advice).toMatch(/no longer finds run 42.*start a new run.*Retry CI/s);
    const old = classifyRerunRefusal(failed(422, 'Unable to retry this workflow run because it was created over a month ago'), context);
    expect(old.kind === 'refused' && old.advice).toMatch(/created over a month ago.*Re-run all jobs at https:\/\/github\.com\/acme\/app\/actions\/runs\/42/s);
    const locked = classifyRerunRefusal(failed(403, 'account locked'), context);
    expect(locked.kind === 'refused' && locked.advice).toMatch(/“account locked”.*Fix what GitHub says, or rerun the failed jobs yourself/s);
  });

  it('leaves GitHub outages and other errors to a later try', () => {
    expect(classifyRerunRefusal(failed(502, 'Bad gateway'), context)).toEqual({ kind: 'transient' });
    expect(classifyRerunRefusal(new Error('socket hang up'), context)).toEqual({ kind: 'transient' });
  });
});
