// Task #1140 (2026-12-01, PR 1034): a correct, approved fix whose landing
// failed CI five times, none of them its own doing. Each failure woke its
// agent as a "repair", until the five repairs were spent and it parked on the
// owner. These are those five runs, as GitHub showed them (karmax's CI layout,
// the log lines that mattered), with what the target branch and the other
// branches showed at the time — and a sixth, control run whose failure really
// is the change's.
import type { GithubActionsFailureInspection, GithubActionsJob, GithubActionsRun, GithubActionsStep } from '../../src/integrations/github-actions.js';

export const SLUG = 'abhimanyupallavisudhir/karmax';
export const PR_BRANCH = 'tavya/task_mx4n3cww86dd32a2fc';
export const TARGET = 'master';
/** What the pull request changes (its own test included). */
export const PR_FILES = ['src/agent/claude-history.ts', 'tests/claude-history.test.ts'];
const WORKFLOW = 7;
const t = (time: string) => `2026-12-01T${time}:00Z`;
const stamp = (time: string) => `${t(time).replace(':00Z', ':00.0000000Z')} `;

const step = (number: number, name: string, conclusion = 'success'): GithubActionsStep =>
  ({ number, name, status: 'completed', conclusion });

/** A `tests k/10` shard; `failAt` names the step that failed. */
function shard(id: number, k: number, failAt?: string): GithubActionsJob {
  const names = ['Set up job', 'Initialize containers', 'Run actions/checkout@3d3c42e5', 'Run ./.github/actions/install',
    'Run echo "version=…"', 'Run actions/cache@55cc8345', 'Drop the runner\'s Microsoft apt source and retry apt fetches',
    'Install Chromium for browser regressions', 'Install Chromium\'s system libraries',
    'Install password-store interoperability tools', 'Run ./.github/actions/pinned-download', 'Install gopass',
    'Run ./.github/actions/temporal-cli', 'Log in to Docker Hub', `Run npm test -- --shard=${k}/10`];
  const failed = failAt ? names.indexOf(failAt) : -1;
  return {
    id, name: `tests ${k}/10`, status: 'completed', conclusion: failAt ? 'failure' : 'success',
    url: `https://github.com/${SLUG}/actions/runs/0/job/${id}`, startedAt: t('10:00'), completedAt: t('10:20'),
    steps: names.map((name, index) => step(index + 1, name,
      failed < 0 || index < failed ? (name === 'Install Chromium for browser regressions' ? 'skipped' : 'success')
        : index === failed ? 'failure' : 'skipped')),
  };
}

function checks(id: number, failAt?: 'Run npm run audit-check'): GithubActionsJob {
  const names = ['Set up job', 'Run actions/checkout@3d3c42e5', 'Install actionlint', 'Validate every repository workflow',
    'Run ./.github/actions/install', 'Run npm run audit-check', 'Run npm run typecheck', 'Run npm run lint'];
  const failed = failAt ? names.indexOf(failAt) : -1;
  return {
    id, name: 'workflows + typecheck', status: 'completed', conclusion: failAt ? 'failure' : 'success',
    url: `https://github.com/${SLUG}/actions/runs/0/job/${id}`, startedAt: t('10:00'), completedAt: t('10:04'),
    steps: names.map((name, index) => step(index + 1, name, failed < 0 || index < failed ? 'success' : index === failed ? 'failure' : 'skipped')),
  };
}

/** The required gate: it fails whenever anything it needs did. */
const gate = (id: number): GithubActionsJob => ({
  id, name: 'typecheck + tests', status: 'completed', conclusion: 'failure',
  url: `https://github.com/${SLUG}/actions/runs/0/job/${id}`, startedAt: t('10:21'), completedAt: t('10:21'),
  steps: [step(1, 'Set up job'), step(2, 'Require every check and test shard to pass', 'failure')],
});
const GATE_LOG = `${stamp('10:21')}results: failure success success success success success success success success success success success\n${stamp('10:21')}##[error]Process completed with exit code 1.`;

export interface RunFixture {
  run: GithubActionsRun;
  inspection: GithubActionsFailureInspection;
}

function runOf(id: number, runNumber: number, branch: string, headSha: string, at: string, failed: Array<[GithubActionsJob, string]>,
  passing: GithubActionsJob[] = [], event = branch === TARGET ? 'push' : 'pull_request'): RunFixture {
  const run: GithubActionsRun = {
    id, name: 'CI', workflowId: WORKFLOW, runNumber, attempt: 1, event, status: 'completed',
    conclusion: failed.length ? 'failure' : 'success', branch, headSha,
    url: `https://github.com/${SLUG}/actions/runs/${id}`, createdAt: t(at), updatedAt: t(at),
  };
  const jobs = [...passing, ...failed.map(([job]) => job)];
  return {
    run,
    inspection: {
      run, jobs, artifacts: [], notices: [],
      failedJobs: failed.map(([job, log]) => ({ ...job, log: { excerpt: log, downloadedBytes: log.length, truncated: false } })),
    },
  };
}

const AUDIT_LOG = [
  '# npm audit report', '', 'cross-spawn  <7.1.2', 'Severity: critical',
  'Regular Expression Denial of Service (ReDoS) in cross-spawn - https://github.com/advisories/GHSA-ghv9-86vm-4v8m',
  'fix available via `npm audit fix`', '1 critical severity vulnerability',
  'Not allowlisted: GHSA-ghv9-86vm-4v8m (critical)', '##[error]Process completed with exit code 1.',
].map((line) => `${stamp('10:03')}${line}`).join('\n');
const timedOut = (file: string) => [
  ` FAIL  ${file} > runs a turn's tools through OpenCode`, 'Error: Test timed out in 120000ms.',
  'If this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".',
  ' Test Files  1 failed | 23 passed (24)', '##[error]Process completed with exit code 1.',
].map((line) => `${stamp('10:19')}${line}`).join('\n');
const LOCATOR_LOG = [
  ' FAIL  tests/fork-target-branch.browser.test.ts > picks the fork\'s target branch',
  'TimeoutError: locator.click: Timeout 15000ms exceeded.', 'Call log:', '  - waiting for getByRole(\'button\', { name: \'Target\' })',
  ' Test Files  1 failed | 21 passed (22)', '##[error]Process completed with exit code 1.',
].map((line) => `${stamp('10:18')}${line}`).join('\n');
const CHROMIUM_DEPS_LOG = [
  'Err:41 http://azure.archive.ubuntu.com/ubuntu noble-updates/main amd64 libnss3 amd64 2:3.98-1build1',
  '  Could not connect to azure.archive.ubuntu.com:80 (52.252.75.106), connection timed out',
  'E: Failed to fetch http://azure.archive.ubuntu.com/ubuntu/pool/main/n/nss/libnss3_3.98-1build1_amd64.deb  Could not connect to azure.archive.ubuntu.com:80 (52.252.75.106), connection timed out',
  'E: Unable to fetch some archives, maybe run apt-get update or try with --fix-missing?',
  'Failed to install browser dependencies', 'Error: Installation process exited with code: 100',
  '##[error]Process completed with exit code 1.',
].map((line) => `${stamp('10:07')}${line}`).join('\n');
const PASS_TOOLS_LOG = [
  'Err:3 http://azure.archive.ubuntu.com/ubuntu noble/universe amd64 pass all 1.7.4-6',
  '  Could not connect to azure.archive.ubuntu.com:80 (52.252.75.106), connection timed out',
  'E: Failed to fetch http://azure.archive.ubuntu.com/ubuntu/pool/universe/p/password-store/pass_1.7.4-6_all.deb  Could not connect to azure.archive.ubuntu.com:80 (52.252.75.106), connection timed out',
  'E: Unable to fetch some archives, maybe run apt-get update or try with --fix-missing?',
  '##[error]Process completed with exit code 100.',
].map((line) => `${stamp('10:06')}${line}`).join('\n');
const OWN_LOG = [
  ' FAIL  tests/claude-history.test.ts > streams a history over 512 MiB',
  'AssertionError: expected 536870913 to be 536870912', ' Test Files  1 failed | 20 passed (21)',
  '##[error]Process completed with exit code 1.',
].map((line) => `${stamp('10:15')}${line}`).join('\n');

/** One step of the replay: the pull request's failed run, what the target and
 * the other branches showed then, and what landing should make of it. */
export interface ReplayStep {
  ci: number;
  what: string;
  failed: RunFixture;
  /** The target's latest finished push run at the time. */
  target: RunFixture;
  /** Other branches' recent failed runs at the time. */
  elsewhere: RunFixture[];
  expected: 'elsewhere' | 'target' | 'unproven' | 'infrastructure' | 'this-change';
}

const head = (n: number) => `pr-head-${n}`;
const green = (id: number, at: string) => runOf(id, id - 9000, TARGET, `master-${id}`, at, [], [checks(id * 10), shard(id * 10 + 1, 1)]);

export const REPLAY_1140: ReplayStep[] = [
  {
    ci: 3392, what: 'npm run audit-check: a critical cross-spawn advisory published that day',
    failed: runOf(13392, 3392, PR_BRANCH, head(1), '10:05', [[checks(133921, 'Run npm run audit-check'), AUDIT_LOG], [gate(133929), GATE_LOG]]),
    // Master last ran before the advisory was published.
    target: green(13380, '08:40'),
    elsewhere: [
      runOf(13390, 3390, 'tavya/task_mx4m1aaaaa', 'other-1', '09:50', [[checks(133901, 'Run npm run audit-check'), AUDIT_LOG], [gate(133909), GATE_LOG]]),
      runOf(13391, 3391, 'tavya/task_mx4m2bbbbb', 'other-2', '10:01', [[checks(133911, 'Run npm run audit-check'), AUDIT_LOG], [gate(133919), GATE_LOG]]),
    ],
    expected: 'elsewhere',
  },
  {
    ci: 3395, what: 'opencode-tools / opencode-effort timing out on every branch, master included',
    failed: runOf(13395, 3395, PR_BRANCH, head(2), '11:20', [
      [shard(133954, 4, 'Run npm test -- --shard=4/10'), timedOut('tests/opencode-tools.test.ts')],
      [shard(133957, 7, 'Run npm test -- --shard=7/10'), timedOut('tests/opencode-effort.test.ts')],
      [gate(133959), GATE_LOG]]),
    // Master's own run: the same two files, on other shards.
    target: runOf(13394, 3394, TARGET, 'master-3394', '11:00', [
      [shard(133943, 3, 'Run npm test -- --shard=3/10'), timedOut('tests/opencode-tools.test.ts')],
      [shard(133946, 6, 'Run npm test -- --shard=6/10'), timedOut('tests/opencode-effort.test.ts')],
      [gate(133949), GATE_LOG]]),
    elsewhere: [],
    expected: 'target',
  },
  {
    ci: 3399, what: 'fork-target-branch.browser locator timeout: a flake',
    failed: runOf(13399, 3399, PR_BRANCH, head(3), '12:30', [
      [shard(133992, 2, 'Run npm test -- --shard=2/10'), LOCATOR_LOG], [gate(133999), GATE_LOG]]),
    target: green(13397, '12:10'),
    elsewhere: [],
    expected: 'unproven',
  },
  {
    ci: 3401, what: 'Install Chromium\'s system libraries: Ubuntu mirror connection failures',
    failed: runOf(13401, 3401, PR_BRANCH, head(4), '13:10', [
      [shard(134015, 5, 'Install Chromium\'s system libraries'), CHROMIUM_DEPS_LOG], [gate(134019), GATE_LOG]]),
    target: green(13400, '12:55'),
    elsewhere: [],
    expected: 'infrastructure',
  },
  {
    ci: 3402, what: 'Install password-store interop: apt exit 100',
    failed: runOf(13402, 3402, PR_BRANCH, head(5), '13:40', [
      [shard(134028, 8, 'Install password-store interoperability tools'), PASS_TOOLS_LOG], [gate(134029), GATE_LOG]]),
    target: green(13400, '12:55'),
    elsewhere: [],
    expected: 'infrastructure',
  },
];

/** The control: a failure in the test the pull request itself changed. */
export const OWN_FAILURE: ReplayStep = {
  ci: 3403, what: 'the pull request\'s own test fails',
  failed: runOf(13403, 3403, PR_BRANCH, head(6), '14:10', [
    [shard(134033, 3, 'Run npm test -- --shard=3/10'), OWN_LOG], [gate(134039), GATE_LOG]]),
  target: green(13400, '12:55'),
  elsewhere: [],
  expected: 'this-change',
};
