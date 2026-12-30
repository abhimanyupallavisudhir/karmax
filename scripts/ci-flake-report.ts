// How often CI fails for reasons that are not the code under test (wiki
// ops/ci, "Measuring infrastructure failures"). Reads every attempt of every
// completed run of a workflow since a date through the tavya gateway's
// read-only GitHub Actions API (KARMAX_GATEWAY_URL, KARMAX_TOKEN: any task
// with github:actions:read has both), downloads the log of each failed job and
// sorts the failures by cause.
//
//   npx tsx scripts/ci-flake-report.ts --since 2026-11-17 [--until 2026-12-01]
//       [--repository owner/name] [--workflow ci.yml] [--cache DIR]
//
// Responses are cached under --cache (default $TMPDIR/ci-flake-report), so a
// rerun after a dropped connection or an expired token fetches only what is
// missing. A test failure counts as a flake when the same job passed on the
// same commit in another attempt or run; one never rerun stays a test failure.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The rules live with landing, which acts on them (src/integrations/ci-triage.ts).
import { classifyFailure, failedTestFiles, INFRASTRUCTURE, isRunnerSetupStep, type Cause } from '../src/integrations/ci-triage.js';

export { classifyFailure, failedTestFiles, INFRASTRUCTURE, type Cause };

interface Step { number: number; name: string; conclusion: string | null }
interface Job { id: number; name: string; conclusion: string | null; steps?: Step[] }
interface Run { id: number; runNumber: number; attempt: number; status: string; conclusion: string | null; headSha: string; event: string; createdAt: string }

/** A failed job's first failed step and cause. As landing has it
 * (triageFailedJobs): a job where only GitHub's own first steps failed is
 * `runner-setup`, whatever its log (often none) says. */
export function jobCause(steps: Step[], log: string): { step: string; cause: Cause } {
  const failed = steps.filter((s) => s.conclusion === 'failure' || s.conclusion === 'timed_out');
  const step = failed[0]?.name ?? '';
  return { step, cause: failed.length && failed.every(isRunnerSetupStep) ? 'runner-setup' : classifyFailure(step, log) };
}

function option(name: string, fallback?: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : fallback;
}

async function main(): Promise<void> {
  const gateway = process.env.KARMAX_GATEWAY_URL;
  const token = process.env.KARMAX_TOKEN;
  if (!gateway || !token) throw new Error('KARMAX_GATEWAY_URL and KARMAX_TOKEN are needed (run it in a tavya task)');
  const since = option('since');
  if (!since) throw new Error('--since YYYY-MM-DD is needed');
  const until = option('until', '9999')!;
  const repository = option('repository', 'abhimanyupallavisudhir/karmax')!;
  const workflow = option('workflow', 'ci.yml')!;
  const cache = option('cache', path.join(os.tmpdir(), 'ci-flake-report'))!;
  fs.mkdirSync(cache, { recursive: true });

  const api = async <T>(query: string, key?: string): Promise<T> => {
    const file = key && path.join(cache, `${key}.json`);
    if (file && fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
    for (let attempt = 1; ; attempt++) {
      // A dropped connection ("fetch failed") is retried like a 5xx.
      const response = await fetch(`${gateway}/api/agent/github/actions/runs${query}`, { headers: { Authorization: `Bearer ${token}` } })
        .catch((error: unknown) => { if (attempt >= 5) throw error; return undefined; });
      if (!response) { await new Promise((resolve) => setTimeout(resolve, 2000 * attempt)); continue; }
      if (response.ok) {
        const body = await response.json() as T;
        if (file) fs.writeFileSync(file, JSON.stringify(body));
        return body;
      }
      if (attempt >= 5 || response.status === 401 || response.status === 403 || response.status === 404)
        throw new Error(`${query}: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    }
  };
  const repo = `repository=${encodeURIComponent(repository)}`;

  const runs: Run[] = [];
  for (let page = 1; ; page++) {
    // The newest pages change as runs complete, so run lists are never cached.
    const { runs: batch } = await api<{ runs: Run[] }>(`?${repo}&workflow=${workflow}&perPage=100&page=${page}`);
    runs.push(...batch);
    if (batch.length < 100 || batch.at(-1)!.createdAt < since) break;
  }
  const window = runs.filter((run) => run.status === 'completed' && run.createdAt >= since && run.createdAt < until);
  console.error(`${window.length} completed runs since ${since}`);

  const attempts: Array<{ run: Run; attempt: number; jobs: Job[] }> = [];
  const queue = window.flatMap((run) => Array.from({ length: run.attempt }, (_, i) => ({ run, attempt: i + 1 })));
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const { jobs } = await api<{ jobs: Job[] }>(`/${next.run.id}?${repo}&view=jobs&attempt=${next.attempt}&perPage=50`, `jobs-${next.run.id}-${next.attempt}`);
      attempts.push({ ...next, jobs });
    }
  }));

  const readLog = async (run: Run, attempt: number, job: Job): Promise<string> => {
    const file = path.join(cache, `log-${job.id}.txt`);
    if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8');
    // The gateway returns a bounded tail; page back 250 lines at a time (under its character cap).
    const pages: string[] = [];
    try {
      for (let offset = 0; pages.length < 40; offset += 250) {
        const { log } = await api<{ log: { excerpt: string; retainedLines: number } }>(
          `/${run.id}?${repo}&view=log&jobId=${job.id}&attempt=${attempt}&tailLines=250&maxChars=32000&offsetLines=${offset}`);
        pages.unshift(log.excerpt);
        if (offset + 250 >= log.retainedLines) break;
      }
    } catch (error) {
      // A job GitHub never really started (it failed in `Set up job`) has no
      // log: its check run's annotations say what went wrong instead.
      if (!/HTTP 404/.test(String(error))) throw error;
      const { annotations } = await api<{ annotations: Array<{ message: string }> }>(
        `/${run.id}?${repo}&view=annotations&jobId=${job.id}&attempt=${attempt}`);
      pages.splice(0, pages.length, '[no log (HTTP 404); annotations:]', ...annotations.map((a) => a.message));
    }
    fs.writeFileSync(file, pages.join('\n'));
    return pages.join('\n');
  };

  const passed = new Set<string>();
  for (const { run, jobs } of attempts) for (const job of jobs) if (job.conclusion === 'success') passed.add(`${run.headSha}|${job.name}`);

  interface Failure { run: Run; attempt: number; job: string; step: string; cause: Cause; files: string[]; flake: boolean }
  const failures: Failure[] = [];
  const failed = attempts.flatMap(({ run, attempt, jobs }) => jobs
    // The aggregate required check only repeats the others.
    .filter((job) => (job.conclusion === 'failure' || job.conclusion === 'timed_out') && job.name !== 'typecheck + tests')
    .map((job) => ({ run, attempt, job })));
  await Promise.all(Array.from({ length: 5 }, async () => {
    for (let next = failed.shift(); next; next = failed.shift()) {
      const { run, attempt, job } = next;
      const log = await readLog(run, attempt, job);
      const { step, cause } = jobCause(job.steps ?? [], log);
      const flake = (cause === 'test-failure' || cause === 'unhandled-error') && passed.has(`${run.headSha}|${job.name}`);
      failures.push({ run, attempt, job: job.name, step, cause, files: failedTestFiles(log), flake });
    }
  }));

  const total = attempts.length;
  const per100 = (n: number) => (n / total * 100).toFixed(1);
  const attemptsWith = (match: (f: Failure) => boolean) => new Set(failures.filter(match).map((f) => `${f.run.id}#${f.attempt}`)).size;
  const causes = [...new Set(failures.map((f) => f.cause))];
  console.log(`## ${workflow} ${since} → ${until === '9999' ? 'now' : until}: ${window.length} runs, ${total} attempts\n`);
  console.log('| cause | infrastructure | failed attempts | per 100 attempts | failed jobs | steps |');
  console.log('|---|---|---|---|---|---|');
  for (const cause of causes.sort((a, b) => attemptsWith((f) => f.cause === b) - attemptsWith((f) => f.cause === a))) {
    const these = failures.filter((f) => f.cause === cause);
    const steps = [...new Set(these.map((f) => f.step.replace(/--shard=\S+/, '--shard=N')))].join('; ');
    console.log(`| ${cause} | ${INFRASTRUCTURE.has(cause) ? 'yes' : ''} | ${attemptsWith((f) => f.cause === cause)} | ${per100(attemptsWith((f) => f.cause === cause))} | ${these.length} | ${steps} |`);
  }
  const infrastructure = attemptsWith((f) => INFRASTRUCTURE.has(f.cause));
  const flakes = attemptsWith((f) => f.flake);
  console.log(`\nInfrastructure: ${infrastructure} attempts failed, **${per100(infrastructure)} per 100**.`);
  console.log(`Test flakes (the same job passed on the same commit): ${flakes} attempts, ${per100(flakes)} per 100.`);
  const flaky = new Map<string, number>();
  for (const f of failures.filter((f) => f.flake)) for (const file of f.files) flaky.set(file, (flaky.get(file) ?? 0) + 1);
  if (flaky.size) console.log(`Flaky files: ${[...flaky].sort((a, b) => b[1] - a[1]).map(([file, n]) => `${file} ×${n}`).join(', ')}`);
  const listed = failures.filter((f) => INFRASTRUCTURE.has(f.cause)).sort((a, b) => a.run.createdAt.localeCompare(b.run.createdAt));
  if (listed.length) {
    console.log('\nInfrastructure failures:');
    for (const f of listed) console.log(`- CI #${f.run.runNumber} attempt ${f.attempt} (${f.run.createdAt.slice(0, 16)}Z) ${f.job} › ${f.step}: ${f.cause}${f.files.length ? ` (${f.files.join(', ')})` : ''}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
