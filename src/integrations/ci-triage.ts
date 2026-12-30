// Why a CI run failed, and whose it is to fix (wiki reviews/2026-10-12-github-landing,
// incidents/lessons § landing: #1140). Landing asks one question of every
// failed check before it wakes anyone: is it (a) the infrastructure — a mirror,
// a download, the runner — (b) something that fails elsewhere too — on the
// target branch, on other branches, or only now and then — or (c) this change?
// Only (c) goes to the task's agent and counts as one of its repairs.
//
// Pure: no I/O. The landing activity reads GitHub (the run, its jobs and logs,
// the target's and other branches' recent runs) and hands the facts in here;
// `scripts/ci-flake-report.ts` uses the same rules to measure them.
//
// Log text is repository output, so it never decides that a check passed: it
// only chooses between rerunning a failure and repairing it. The worst a
// misleading log can do is delay a repair by a few reruns and then reach a
// person, who can send it to the agent.
import type { GithubActionsFailureInspection, GithubActionsJob, GithubActionsStep } from './github-actions.js';

export type Cause =
  | 'github-download' | 'apt-mirror' | 'docker-hub' | 'npm-registry' | 'temporal-server-gone'
  | 'runner-lost' | 'account-locked' | 'shard-timeout' | 'audit-advisory' | 'typecheck' | 'lint'
  | 'test-failure' | 'unhandled-error' | 'unknown'
  /** GitHub's own first steps (`Set up job`, `Initialize containers`) failed. */
  | 'runner-setup'
  /** A step that is not a test ran out of time: the job never reached its tests. */
  | 'setup-timeout'
  /** GitHub cancelled the job (a runner shutdown, a concurrency group). */
  | 'interrupted'
  /** Pushing the release image to the container registry (GHCR) failed. */
  | 'image-registry'
  /** Something on the runner held a port the job's own server needs. */
  | 'port-held';

/** Causes outside the code under test: the network, mirrors, the runner, the test harness's Temporal. */
export const INFRASTRUCTURE: ReadonlySet<Cause> = new Set<Cause>([
  'github-download', 'apt-mirror', 'docker-hub', 'npm-registry', 'temporal-server-gone', 'runner-lost', 'account-locked',
  'runner-setup', 'setup-timeout', 'interrupted', 'image-registry', 'port-held',
]);

/** Failures that depend on the time or the runner as much as on the code, so
 * the same failure on other branches is evidence that it is not this change's.
 * A type check or lint error on another branch is that branch's own. */
const SHARED_ACROSS_BRANCHES: ReadonlySet<Cause> = new Set<Cause>(['test-failure', 'unhandled-error', 'audit-advisory']);
/** Failures a rerun may clear: a flaky test, a hang. */
const RERUN_MAY_CLEAR: ReadonlySet<Cause> = new Set<Cause>(['test-failure', 'unhandled-error', 'shard-timeout']);

const LOG_RULES: Array<[Cause, RegExp]> = [
  ['account-locked', /account is locked due to a billing issue/],
  ['github-download', /curl: \(\d+\).*(returned error: (5\d\d|6\d\d|429)|github\.com.*Could not connect)|restic: downloading .*HTTP \d{3}|(fetch\.sh|wal-g): https?:\/\/\S+: gave up/],
  // apt-get exits 100 on these; Playwright's install-deps wraps the same apt run (CI #3401, #3402).
  ['apt-mirror', /E: (Failed to fetch|Unable to fetch)|Temporary failure resolving|Hash Sum mismatch|is no longer signed|Could not connect to \S*(archive|security|ports)\.ubuntu\.com|Failed to install browser dependencies/],
  // Docker Hub's outages: a 5xx or 429 from its registry or token service (CI
  // #5530: a 502 for a blob of temporalio/admin-tools), and anonymous pulls
  // refused as a bad login (2026-12-16, every shard's postgres service).
  ['docker-hub', /toomanyrequests|unauthorized: authentication required|TLS handshake timeout|failed to resolve source metadata for docker\.io|unexpected status from \w+ request to https:\/\/(registry-1|auth)\.docker\.io\S*: (5\d\d|429)|authentication required - incorrect username or password/],
  ['npm-registry', /npm (ERR!|error) (code (ETIMEDOUT|ECONNRESET|E5\d\d|EAI_AGAIN)|network)/],
  ['temporal-server-gone', /Namespace \S+ was not found or otherwise could not be described.*(Connection refused|tcp connect error)|Runtime singleton has already been instantiated|Temporal dev server \S+ exited unexpectedly/],
  ['runner-lost', /The runner has received a shutdown signal|lost communication with the server/],
  // GHCR answered the release image's push with an outage (master CI #4114, #4165).
  ['image-registry', /error from registry: (unavailable|internal server error|service unavailable)|failed to copy: failed to do request: \w+ "https:\/\/ghcr\.io\/.*(connection reset by peer|i\/o timeout|EOF)/],
  // The turnkey edge on the runner's network: some runners hold 127.0.0.2:443
  // (`outbound-proxy`), which fails Caddy's bind of every address (task #1142).
  ['port-held', /listen tcp [^\s:]*:\d+: bind: address already in use[\s\S]*Caddy failed to start/],
  ['shard-timeout', /has timed out after \d+ minutes/],
];

/** A job log without colour codes or the timestamp GitHub puts before each line. */
const plain = (log: string) => log.replace(/\x1b\[[0-9;]*m/g, '').replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/gm, '');

/** A download retry that a later attempt may have made good is not a failure:
 * curl's error before fetch.sh's (or the wal-g build's) "download failed
 * (attempt n/N)", fetch-restic's "…; retrying", and a service image pull
 * GitHub backs off from and tries again. Only a "gave up" or
 * fetch-restic's last error says the download failed (CI #4119's Temporal CLI rode out three 504s,
 * then a test failed: task #1142). */
const withoutRecoveredRetries = (text: string) => text
  .replace(/^.*curl: \(\d+\).*\n(?=.*(fetch\.sh|wal-g): .*: download failed \(attempt \d+\/\d+\))/gm, '')
  .replace(/^.*restic: downloading .*; retrying$/gm, '')
  // GitHub's own pull of a job's service image, which it retries (CI #4703:
  // a 502 from Docker Hub, the next pull worked, then a test failed).
  .replace(/^Error response from daemon: .*\n(?=##\[warning\]Docker pull failed with exit code \d+, back off)/gm, '');

/** The cause of one failed job, from the step that failed and the job's log. */
export function classifyFailure(step: string, log: string): Cause {
  const text = withoutRecoveredRetries(plain(log));
  if (/npm run typecheck/.test(step)) return 'typecheck';
  if (/npm run lint/.test(step)) return 'lint';
  if (/audit-check/.test(step)) return 'audit-advisory';
  for (const [cause, rule] of LOG_RULES) if (rule.test(text)) return cause;
  if (/^\s*FAIL\s+\S/m.test(text)) return 'test-failure';
  if (/Unhandled Errors?/.test(text)) return 'unhandled-error';
  return 'unknown';
}

/** The test files a job's log reports as failed (Vitest and Jest print `FAIL <file>`). */
export function failedTestFiles(log: string): string[] {
  const text = plain(log);
  return [...new Set([...text.matchAll(/^\s*FAIL\s+((?:[\w.-]+\/)*[\w.-]+\.(?:test|spec|browser\.test)\.\w+)/gm)].map((m) => m[1]!))];
}

/** Source files a failure names: failing tests, and the files of compiler and linter errors. */
export function filesNamedInFailure(log: string): string[] {
  const text = plain(log);
  const compiler = [...text.matchAll(/^\s*((?:[\w.-]+\/)+[\w.-]+\.[cm]?[jt]sx?)(?:\(\d+,\d+\)|:\d+:\d+)/gm)].map((m) => m[1]!);
  return [...new Set([...failedTestFiles(log), ...compiler])].slice(0, 50);
}

const FAILED = new Set(['failure', 'timed_out']);
export const failedSteps = (job: GithubActionsJob) => job.steps.filter((step) => FAILED.has(String(step.conclusion ?? '').toLowerCase()));

/** GitHub's own first steps of a job: `Set up job` is always step 1, and
 * `Initialize containers` (service and job containers) follows it. Matched by
 * position as well as name, so a repository step cannot claim to be one. */
export function isRunnerSetupStep(step: Pick<GithubActionsStep, 'number' | 'name'>): boolean {
  return (step.number === 1 && step.name === 'Set up job')
    || (step.number <= 2 && step.name === 'Initialize containers');
}

const TEST_STEP = /\b(tests?|vitest|jest|pytest|mocha|spec|e2e|playwright test)\b/i;

/** One failed job, as landing weighs it. */
export interface FailedJob {
  name: string;
  url?: string;
  /** The first step that failed ('' when GitHub showed none). */
  step: string;
  cause: Cause;
  infrastructure: boolean;
  /** Test files the log reports as failed. */
  tests: string[];
  /** Files the failure names (tests, compiler and lint errors). */
  files: string[];
  /** What must match for the same failure seen on another run to count as this one. */
  signatures: string[];
}

/** A job name or step without its shard: `tests 3/10` and `tests 5/10` are one job. */
export const unsharded = (text: string) => text.replace(/\b\d+\s*\/\s*\d+\b/g, 'N/N').replace(/--shard=\S+/g, '--shard=N');

function signaturesOf(name: string, step: string, cause: Cause, tests: string[]): string[] {
  if (tests.length) return tests.map((file) => `test:${file}`);
  // An audit fails the same way wherever it runs; any other step without named
  // tests is only identified by where it failed.
  if (cause === 'audit-advisory') return ['audit'];
  return [`step:${unsharded(name)} › ${unsharded(step)}`];
}

/** Every failed job of a run, with its cause. A gate job that only reports
 * the others (`if: always()` over `needs`) is left out: it started after they
 * had all finished and shows no cause of its own. */
export function triageFailedJobs(inspection: Pick<GithubActionsFailureInspection, 'jobs' | 'failedJobs'>): FailedJob[] {
  const logs = new Map(inspection.failedJobs.map((job) => [job.id, job.log?.excerpt ?? '']));
  const byId = new Map<number, GithubActionsJob>();
  for (const job of [...inspection.jobs, ...inspection.failedJobs]) byId.set(job.id, job);
  const failed = [...byId.values()].filter((job) => ['failure', 'timed_out', 'cancelled'].includes(String(job.conclusion ?? '').toLowerCase()));
  const triaged = failed.map((job) => {
    const conclusion = String(job.conclusion ?? '').toLowerCase();
    const steps = failedSteps(job);
    const step = steps[0]?.name ?? '';
    const log = logs.get(job.id) ?? '';
    let cause: Cause;
    if (conclusion === 'cancelled' && !steps.length) cause = 'interrupted';
    else if (steps.length && steps.every(isRunnerSetupStep)) cause = 'runner-setup';
    else {
      cause = classifyFailure(step, log);
      // A step that is not a test ran out of time: setup never finished.
      const timedOut = steps.find((candidate) => String(candidate.conclusion).toLowerCase() === 'timed_out')
        ?? (conclusion === 'timed_out' ? job.steps.find((candidate) => String(candidate.conclusion).toLowerCase() === 'cancelled') : undefined);
      if ((cause === 'unknown' || cause === 'shard-timeout') && timedOut && !TEST_STEP.test(timedOut.name)) cause = 'setup-timeout';
      else if (cause === 'unknown' && conclusion === 'timed_out') cause = 'shard-timeout';
    }
    const tests = failedTestFiles(log);
    // Tests that failed on their own, beside a line that looks like a mirror
    // or a download (a test may print one), are test failures. A Temporal
    // server or runner that died takes its tests with it.
    if (tests.length && INFRASTRUCTURE.has(cause) && cause !== 'temporal-server-gone' && cause !== 'runner-lost') cause = 'test-failure';
    return {
      job,
      triage: {
        name: job.name, ...(job.url ? { url: job.url } : {}), step, cause,
        infrastructure: INFRASTRUCTURE.has(cause),
        tests, files: filesNamedInFailure(log), signatures: signaturesOf(job.name, step, cause, tests),
      } satisfies FailedJob,
    };
  });
  const finished = (job: GithubActionsJob) => Date.parse(job.completedAt ?? '');
  return triaged.filter(({ job, triage }) => {
    if (triage.cause !== 'unknown' || triaged.length < 2) return true;
    const started = Date.parse(job.startedAt ?? '');
    const others = triaged.filter((other) => other.job.id !== job.id).map((other) => finished(other.job));
    return !(Number.isFinite(started) && others.every((at) => Number.isFinite(at) && started >= at));
  }).map(({ triage }) => triage);
}

/** The target branch's latest finished CI run of the same workflow. */
export interface TargetEvidence {
  url: string;
  conclusion: string;
  /** When it finished (epoch ms). */
  at: number;
  /** Signatures of its failed jobs (empty when it passed). */
  signatures: ReadonlySet<string>;
}

/**
 * Runs that test a branch's code: pushes, pull requests and merge queues. A
 * `workflow_dispatch` run is someone releasing or deploying by hand (a store
 * upload, a deploy) and `schedule`/`workflow_run` follow other things: their
 * failures say nothing about whether a change breaks CI, so they are never
 * evidence that a failure is shared, and never hold a landing (the same rule
 * as the metrics' default branch red: src/domain/metrics.ts branchCiRun).
 */
export const CI_EVIDENCE_EVENTS: ReadonlySet<string> = new Set(['push', 'pull_request', 'pull_request_target', 'merge_group']);

/** Other branches' recent failed CI runs worth reading for the same failure as `run`: the newest per branch, at most five, since `since`. */
export function elsewhereCandidates<T extends { id: number; headSha: string; branch?: string | null; event: string; conclusion?: string | null; updatedAt: string }>(
  runs: readonly T[], run: Pick<T, 'id' | 'headSha' | 'branch'>, since: number): T[] {
  const picked: T[] = [];
  for (const other of runs) {
    if (picked.length >= 5) break;
    if (other.id === run.id || other.headSha === run.headSha || !other.branch || other.branch === run.branch) continue;
    if (!CI_EVIDENCE_EVENTS.has(other.event)) continue;
    if (String(other.conclusion ?? '').toLowerCase() !== 'failure' || (Date.parse(other.updatedAt) || 0) < since) continue;
    if (picked.some((seen) => seen.branch === other.branch)) continue;
    picked.push(other);
  }
  return picked;
}

/** The same failure seen on another branch's recent run. */
export interface ElsewhereFailure { branch: string; at: number; url: string }

export interface CiEvidence {
  target?: TargetEvidence;
  /** Signature → recent failures of it on other branches (and older runs of the target). */
  elsewhere?: ReadonlyMap<string, readonly ElsewhereFailure[]>;
  /** Files this pull request changes, when known. */
  changedFiles?: readonly string[];
  /** Reruns already made on this head to tell a flaky failure apart. */
  flakeReruns: number;
}

/** Whose failure it is:
 * - `infrastructure`: it never reached the code (a). Rerun with backoff.
 * - `target`: the target fails the same on its own latest run (b). Wait for its fix, then merge it in.
 * - `elsewhere`: other branches fail the same, and the target has not shown otherwise since (b).
 * - `unproven`: a test failure this change does not touch, never rerun yet (b, until a rerun says).
 * - `repairing`: `target` or `elsewhere`, in the pull request of the task that
 *   is repairing it: landing hands it to that task's agent, as `this-change`.
 * - `this-change`: none of the above (c). The agent repairs it. */
export type CiFault = 'infrastructure' | 'target' | 'elsewhere' | 'unproven' | 'repairing' | 'this-change';

export interface CiVerdict {
  fault: CiFault;
  jobs: FailedJob[];
  /** The jobs that decided it (the ones not explained by infrastructure, unless all are). */
  deciding: FailedJob[];
  /** Branches that fail the same, for `elsewhere`. */
  branches?: string[];
}

/** At least this many other branches must fail the same way recently. */
export const ELSEWHERE_BRANCHES = 2;

export function decideCiFault(jobs: readonly FailedJob[], evidence: CiEvidence): CiVerdict {
  const real = jobs.filter((job) => !job.infrastructure);
  if (!real.length) return { fault: 'infrastructure', jobs: [...jobs], deciding: [...jobs] };
  const target = evidence.target;
  const onTarget = (job: FailedJob) => target?.conclusion === 'failure' && job.signatures.every((s) => target.signatures.has(s));
  // A target run that passed after those failures is newer evidence: it ran
  // the target as it is now and found nothing wrong.
  const greenSince = target && target.conclusion === 'success' ? target.at : -Infinity;
  const branchesFor = (job: FailedJob) => {
    if (!SHARED_ACROSS_BRANCHES.has(job.cause)) return [];
    const per = job.signatures.map((signature) => new Set((evidence.elsewhere?.get(signature) ?? [])
      .filter((failure) => failure.at > greenSince).map((failure) => failure.branch)));
    return per.every((branches) => branches.size >= ELSEWHERE_BRANCHES) ? [...new Set(per.flatMap((b) => [...b]))] : [];
  };
  const changed = new Set(evidence.changedFiles ?? []);
  const unproven = (job: FailedJob) => RERUN_MAY_CLEAR.has(job.cause) && evidence.flakeReruns === 0
    && !job.tests.some((file) => changed.has(file));
  const verdicts = real.map((job) => onTarget(job) ? 'target' as const
    : branchesFor(job).length ? 'elsewhere' as const
    : unproven(job) ? 'unproven' as const : 'this-change' as const);
  const deciding = [...real];
  if (verdicts.includes('this-change')) return { fault: 'this-change', jobs: [...jobs], deciding: real.filter((_, i) => verdicts[i] === 'this-change') };
  if (verdicts.includes('unproven')) return { fault: 'unproven', jobs: [...jobs], deciding };
  if (verdicts.every((verdict) => verdict === 'target')) return { fault: 'target', jobs: [...jobs], deciding };
  return { fault: 'elsewhere', jobs: [...jobs], deciding, branches: [...new Set(real.flatMap(branchesFor))].sort() };
}

/** Reruns of an infrastructure failure, and how long after it failed each starts. */
export const INFRASTRUCTURE_RERUN_DELAYS_MS = [60_000, 5 * 60_000, 20 * 60_000] as const;

/** When the next rerun of an infrastructure failure is due, or undefined when they are used up. */
export function nextInfrastructureRerunAt(failedAt: number, rerunsDone: number): number | undefined {
  const delay = INFRASTRUCTURE_RERUN_DELAYS_MS[rerunsDone];
  return delay === undefined ? undefined : failedAt + delay;
}

const CAUSE_WORDS: Record<Cause, string> = {
  'github-download': 'a download from GitHub failed',
  'apt-mirror': 'installing system packages failed: Ubuntu’s package mirror did not answer',
  'docker-hub': 'pulling a Docker image failed',
  'npm-registry': 'installing npm packages failed: the registry did not answer',
  'temporal-server-gone': 'the test harness’s Temporal server stopped',
  'runner-lost': 'GitHub’s runner shut down mid-job',
  'account-locked': 'GitHub locked the account’s Actions (billing)',
  'runner-setup': 'GitHub could not set up the job',
  'setup-timeout': 'a setup step ran out of time before the tests started',
  interrupted: 'GitHub cancelled the job',
  'image-registry': 'pushing the release image failed: the container registry did not answer',
  'port-held': 'something on GitHub’s runner held a port the stack needs',
  'shard-timeout': 'the tests ran out of time',
  'audit-advisory': 'the dependency audit failed (a new security advisory)',
  typecheck: 'the type check failed',
  lint: 'lint failed',
  'test-failure': 'tests failed',
  'unhandled-error': 'the tests hit an unhandled error',
  unknown: 'a step failed',
};

/** What failed, in a few plain words: "tests failed: tests/a.test.ts, tests/b.test.ts". */
export function describeFailedJob(job: FailedJob): string {
  const words = CAUSE_WORDS[job.cause];
  if (job.tests.length) return `${words}: ${job.tests.slice(0, 4).join(', ')}${job.tests.length > 4 ? ` and ${job.tests.length - 4} more` : ''}`;
  if (job.cause === 'unknown' && job.step) return `“${job.step}” failed in ${job.name}`;
  return words;
}

/** The distinct failures of a verdict's deciding jobs, as one sentence. */
export function describeFailure(verdict: Pick<CiVerdict, 'deciding'>): string {
  const parts = [...new Set(verdict.deciding.map(describeFailedJob))];
  const text = parts.slice(0, 3).join('; ') + (parts.length > 3 ? `; and ${parts.length - 3} more` : '');
  return text ? text[0]!.toUpperCase() + text.slice(1) : 'A check failed';
}

/** Whether it is this change's fault, in plain words. */
export function describeFault(verdict: Pick<CiVerdict, 'fault' | 'branches'> & { deciding?: FailedJob[] }, target: string): string {
  switch (verdict.fault) {
    case 'infrastructure': return 'Not this change: it failed before any of its code ran.';
    case 'target': return `Not this change: ${target} fails the same way.`;
    case 'elsewhere': return `Not this change: ${verdict.branches?.length ?? 'other'} other branches fail the same way.`;
    case 'unproven': return verdict.deciding?.some((job) => job.tests.length)
      ? 'Probably not this change: it does not touch the failing tests.'
      : 'Not known yet whether it is this change: a rerun will tell.';
    case 'repairing': return `This task is repairing ${target}, and this failure is part of what it still has to fix.`;
    case 'this-change': return 'Probably this change: it fails only here.';
  }
}
