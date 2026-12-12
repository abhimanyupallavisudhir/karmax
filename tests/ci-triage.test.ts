import { describe, expect, it } from 'vitest';
import {
  elsewhereCandidates,
  decideCiFault, describeFailure, describeFault, nextInfrastructureRerunAt, triageFailedJobs,
  type ElsewhereFailure, type TargetEvidence,
} from '../src/integrations/ci-triage.js';
import { OWN_FAILURE, PR_FILES, REPLAY_1140, type ReplayStep } from './fixtures/ci-1140.js';

/** The evidence landing gathers for one failed run (core.ts ciFailureDecision). */
function evidenceFor(step: ReplayStep, flakeReruns = 0) {
  const targetJobs = step.target.run.conclusion === 'failure' ? triageFailedJobs(step.target.inspection) : [];
  const target: TargetEvidence = { url: step.target.run.url, conclusion: step.target.run.conclusion!,
    at: Date.parse(step.target.run.updatedAt), signatures: new Set(targetJobs.flatMap((job) => job.signatures)) };
  const elsewhere = new Map<string, ElsewhereFailure[]>();
  for (const other of step.elsewhere) for (const job of triageFailedJobs(other.inspection)) for (const signature of job.signatures)
    elsewhere.set(signature, [...(elsewhere.get(signature) ?? []), { branch: other.run.branch!, at: Date.parse(other.run.updatedAt), url: other.run.url }]);
  return { target, elsewhere, changedFiles: PR_FILES, flakeReruns };
}

describe('CI failure triage', () => {
  // #1140: five failures, none of them the change's; each one woke its agent.
  it('replays #1140: not one of its five failures goes to the agent', () => {
    for (const step of REPLAY_1140) {
      const verdict = decideCiFault(triageFailedJobs(step.failed.inspection), evidenceFor(step));
      expect({ ci: step.ci, fault: verdict.fault }).toEqual({ ci: step.ci, fault: step.expected });
    }
    // Had the flake failed again on its rerun, it would have been the change's to repair.
    const flake = REPLAY_1140.find((step) => step.ci === 3399)!;
    expect(decideCiFault(triageFailedJobs(flake.failed.inspection), evidenceFor(flake, 1)).fault).toBe('this-change');
  });

  it('sends a failure of the change\'s own test to the agent at once', () => {
    const verdict = decideCiFault(triageFailedJobs(OWN_FAILURE.failed.inspection), evidenceFor(OWN_FAILURE));
    expect(verdict.fault).toBe('this-change');
    expect(verdict.deciding.map((job) => job.tests)).toEqual([['tests/claude-history.test.ts']]);
    expect(describeFailure(verdict)).toBe('Tests failed: tests/claude-history.test.ts');
    expect(describeFault(verdict, 'master')).toMatch(/^Probably this change/);
  });

  it('names apt and mirror failures as infrastructure, in plain words', () => {
    const chromium = REPLAY_1140.find((step) => step.ci === 3401)!;
    const jobs = triageFailedJobs(chromium.failed.inspection);
    // The required gate only repeats the shard: it is left out.
    expect(jobs.map((job) => [job.name, job.step, job.cause, job.infrastructure])).toEqual([
      ['tests 5/10', 'Install Chromium\'s system libraries', 'apt-mirror', true],
    ]);
    const verdict = decideCiFault(jobs, evidenceFor(chromium));
    expect(`${describeFailure(verdict)}. ${describeFault(verdict, 'master')}`).toBe(
      'Installing system packages failed: Ubuntu’s package mirror did not answer. Not this change: it failed before any of its code ran.');
    const pass = REPLAY_1140.find((step) => step.ci === 3402)!;
    expect(triageFailedJobs(pass.failed.inspection).map((job) => job.cause)).toEqual(['apt-mirror']);
  });

  it('matches a failing test on the target by file, whatever shard ran it', () => {
    const shared = REPLAY_1140.find((step) => step.ci === 3395)!;
    const jobs = triageFailedJobs(shared.failed.inspection);
    expect(jobs.map((job) => job.name)).toEqual(['tests 4/10', 'tests 7/10']);
    expect(jobs.flatMap((job) => job.signatures)).toEqual(['test:tests/opencode-tools.test.ts', 'test:tests/opencode-effort.test.ts']);
    const verdict = decideCiFault(jobs, evidenceFor(shared));
    expect(describeFault(verdict, 'master')).toBe('Not this change: master fails the same way.');
    // Only one of the two failing on the target is not enough.
    const evidence = evidenceFor(shared);
    const partial = { ...evidence, target: { ...evidence.target, signatures: new Set(['test:tests/opencode-tools.test.ts']) } };
    expect(decideCiFault(jobs, partial).fault).toBe('unproven');
  });

  it('counts other branches only when the target has not passed since they failed', () => {
    const audit = REPLAY_1140.find((step) => step.ci === 3392)!;
    const jobs = triageFailedJobs(audit.failed.inspection);
    expect(jobs.map((job) => [job.cause, job.signatures])).toEqual([['audit-advisory', ['audit']]]);
    const evidence = evidenceFor(audit);
    expect(decideCiFault(jobs, evidence)).toMatchObject({ fault: 'elsewhere', branches: ['tavya/task_mx4m1aaaaa', 'tavya/task_mx4m2bbbbb'] });
    // The target passed after both failures: newer evidence, so the failure here is this change's.
    const passedSince = { ...evidence, target: { ...evidence.target, at: Date.parse('2026-12-01T10:04:00Z') } };
    expect(decideCiFault(jobs, passedSince).fault).toBe('this-change');
    // One other branch is not enough.
    const one = new Map([...evidence.elsewhere].map(([signature, failures]) => [signature, failures.slice(0, 1)]));
    expect(decideCiFault(jobs, { ...evidence, elsewhere: one }).fault).toBe('this-change');
  });

  it('never takes another branch\'s type check or lint error as evidence', () => {
    const typecheck = { name: 'workflows + typecheck', step: 'Run npm run typecheck', cause: 'typecheck' as const,
      infrastructure: false, tests: [], files: ['src/a.ts'], signatures: ['step:workflows + typecheck › Run npm run typecheck'] };
    const elsewhere = new Map([[typecheck.signatures[0]!, [{ branch: 'a', at: 2, url: '' }, { branch: 'b', at: 3, url: '' }]]]);
    expect(decideCiFault([typecheck], { elsewhere, flakeReruns: 0 }).fault).toBe('this-change');
  });

  it('reruns a test failure the change does not touch once, but not one in its own tests', () => {
    const flake = REPLAY_1140.find((step) => step.ci === 3399)!;
    const jobs = triageFailedJobs(flake.failed.inspection);
    expect(decideCiFault(jobs, evidenceFor(flake)).fault).toBe('unproven');
    expect(decideCiFault(jobs, { ...evidenceFor(flake), changedFiles: ['tests/fork-target-branch.browser.test.ts'] }).fault).toBe('this-change');
  });

  it('tells setup and runner failures from the tests', () => {
    const job = (steps: Array<[string, string]>, conclusion = 'failure') => ({
      id: 1, name: 'tests 1/10', status: 'completed', conclusion, url: '',
      steps: steps.map(([name, stepConclusion], index) => ({ number: index + 1, name, status: 'completed', conclusion: stepConclusion })),
    });
    const triage = (one: ReturnType<typeof job>, log = '') => triageFailedJobs({ jobs: [], failedJobs: [{ ...one, log: { excerpt: log, downloadedBytes: 0, truncated: false } }] })[0]!;
    expect(triage(job([['Set up job', 'failure']])).cause).toBe('runner-setup');
    // A repository step named like GitHub's own is not one.
    expect(triage(job([['Set up job', 'success'], ['Run x', 'success'], ['Set up job', 'failure']])).cause).toBe('unknown');
    expect(triage(job([['Set up job', 'success'], ['Install gopass', 'timed_out']], 'timed_out')).cause).toBe('setup-timeout');
    expect(triage(job([['Set up job', 'success'], ['Run npm test -- --shard=1/10', 'failure']]),
      '##[error]The action \'Run npm test -- --shard=1/10\' has timed out after 25 minutes.').cause).toBe('shard-timeout');
    expect(triage(job([['Set up job', 'success'], ['Run npm test -- --shard=1/10', 'failure']]),
      'Error: The runner has received a shutdown signal.').infrastructure).toBe(true);
    expect(triage(job([['Set up job', 'success'], ['Run npm test', 'cancelled']], 'cancelled')).cause).toBe('interrupted');
    // A test that fails beside a line that looks like apt is a test failure.
    const both = triage(job([['Set up job', 'success'], ['Run npm test -- --shard=1/10', 'failure']]),
      ' FAIL  tests/apt-mirror.test.ts > reports E: Failed to fetch\nE: Failed to fetch http://example/x.deb');
    expect([both.cause, both.infrastructure]).toEqual(['test-failure', false]);
  });

  it('spaces infrastructure reruns out, then stops', () => {
    expect([0, 1, 2, 3].map((done) => nextInfrastructureRerunAt(0, done))).toEqual([60_000, 300_000, 1_200_000, undefined]);
  });

  // 2026-12-05: karmax · Mobile's manual release run on master (a Play upload
  // for an app not created yet) failed while every push run was green. A
  // release dispatch is not CI: it is never evidence that a failure is shared.
  it('reads only other branches\' CI runs as evidence of a shared failure, never a manual release run', () => {
    const at = '2026-12-03T02:09:10Z';
    const run = (id: number, branch: string, event: string, conclusion = 'failure', headSha = `sha${id}`) =>
      ({ id, branch, event, conclusion, headSha, updatedAt: at });
    const ours = run(1, 'tavya/task_a', 'pull_request');
    const picked = elsewhereCandidates([
      ours,
      run(47016390818, 'master', 'workflow_dispatch'),
      run(3, 'master', 'schedule'),
      run(4, 'tavya/task_b', 'pull_request'),
      run(5, 'tavya/task_b', 'pull_request'),
      run(6, 'tavya/task_c', 'pull_request', 'success'),
      run(7, 'master', 'push'),
    ], ours, Date.parse(at) - 86_400_000);
    expect(picked.map((r) => r.id)).toEqual([4, 7]);
  });
});
