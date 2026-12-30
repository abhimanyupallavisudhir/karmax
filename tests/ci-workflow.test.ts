import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ci = parse(fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8'));

describe('CI workflow', () => {
  // Branch protection and Karmax's merge gate both key on this check name, so
  // it has to stand for everything a landing needs, not just one job of it.
  it('reports the required check after static checks, every test shard, deploy artifacts and the CLI release version', () => {
    const required = ci.jobs.required;
    expect(required.name).toBe('typecheck + tests');
    expect([...required.needs].sort()).toEqual(['checks', 'cli-version', 'deploy-artifacts', 'test']);
    // It must still run, and fail, when a needed job failed or was cancelled.
    expect(required.if).toBe('always()');
  });

  it('passes the required check only when every needed job succeeded', () => {
    const [step] = ci.jobs.required.steps;
    expect(step.env.RESULTS).toBe("${{ join(needs.*.result, ' ') }}");
    // Without GitHub's implicit `-e`, so the script's own exits are what count.
    const verdict = (results: string) =>
      spawnSync('bash', ['-c', step.run], { env: { ...process.env, RESULTS: results } }).status;
    expect(verdict('success success success')).toBe(0);
    for (const result of ['failure', 'cancelled', 'skipped']) {
      for (const index of [0, 1, 2]) {
        const statuses = ['success', 'success', 'success'];
        statuses[index] = result;
        expect(verdict(statuses.join(' '))).not.toBe(0);
      }
    }
    expect(verdict('')).not.toBe(0);
  });

  // The suite runs one file at a time per machine (vitest.config.ts); CI
  // divides the files between machines instead. Every shard must run, and one
  // shard's failure must not cancel the others' results.
  it('runs every shard of the suite to completion', () => {
    const test = ci.jobs.test;
    const shards: number[] = test.strategy.matrix.shard;
    expect(shards.length).toBeGreaterThan(1);
    expect(shards).toEqual(shards.map((_, index) => index + 1));
    expect(test.strategy['fail-fast']).toBe(false);
    expect(test.steps.map((step: any) => step.run))
      .toContain('npm test -- --shard=${{ matrix.shard }}/${{ strategy.job-total }}');
  });

  // tests/web-regressions.test.ts executes every web/*.test.cjs as part of the
  // suite above, so those regressions are already inside the required check.
  it('covers the standalone UI and browser regressions through the sharded suite', () => {
    expect(fs.readdirSync(path.join(repoRoot, 'web')).some((name) => name.endsWith('.test.cjs'))).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, 'tests', 'web-regressions.test.ts'))).toBe(true);
  });
});

// CI #1709 failed only on Docker Hub's anonymous pull limit (429). Every job
// that pulls from Docker Hub logs in first, except on fork pull requests, which
// get no secrets and must still run.
describe('Docker Hub login', () => {
  type Step = {
    name?: string; if?: string; uses?: string; run?: string; with?: Record<string, string>; 'continue-on-error'?: boolean;
  };
  const login = (steps: Step[]) => steps.findIndex((step) => step.uses?.startsWith('docker/login-action@'));

  it.each([
    ['test', 'npm test -- --shard='],
    ['deploy-artifacts', './deploy/karmax up '],
  ])('%s logs in, pinned, skipped without the secret and best-effort, before it pulls', (name, pull) => {
    const job = ci.jobs[name];
    const steps: Step[] = job.steps;
    const index = login(steps);
    expect(index).toBeGreaterThanOrEqual(0);
    expect(index).toBeLessThan(steps.findIndex((step) => step.run?.startsWith(pull)));
    const step = steps[index]!;
    expect(step.uses).toMatch(/^docker\/login-action@[0-9a-f]{40}$/);
    expect(job.env.DOCKERHUB_USERNAME).toBe('${{ secrets.DOCKERHUB_USERNAME }}');
    expect(step.if).toContain("env.DOCKERHUB_USERNAME != ''");
    expect(step.with).toEqual({ username: '${{ env.DOCKERHUB_USERNAME }}', password: '${{ secrets.DOCKERHUB_TOKEN }}' });
    // CI #1713: Docker Hub's authenticated path failed while anonymous pulls
    // worked; a failed login must fall back to them, not fail the job.
    expect(step['continue-on-error']).toBe(true);
  });

  // A service whose registry login fails fails the job before any step, with
  // no anonymous fallback.
  it('pulls the test shards\' services anonymously', () => {
    for (const service of Object.values<any>(ci.jobs.test.services))
      expect(service.credentials).toBeUndefined();
  });

  // So they come from a registry other than Docker Hub: an anonymous service
  // pull there failed every shard of 13 runs on 2026-12-16 (429 Too Many
  // Requests, then "authentication required"; task #1482).
  it('pulls the test shards\' services from outside Docker Hub', () => {
    for (const service of Object.values<any>(ci.jobs.test.services)) {
      const registry = String(service.image).split('/')[0]!;
      expect(registry).toMatch(/\./);
      expect(registry).not.toMatch(/(^|\.)docker\.io$/);
    }
  });
});

describe('deploy artifacts', () => {
  type Step = { id?: string; name?: string; if?: string; run?: string; env?: Record<string, string> };
  const steps: Step[] = ci.jobs['deploy-artifacts'].steps;
  const runs = steps.map((step) => step.run ?? '').join('\n');
  const scope = steps.find((step) => step.id === 'scope')!;

  // CI-13: the image used to be built and never started, so nothing proved a
  // hosted cell boots on PostgreSQL and Temporal the way operators install it.
  it('installs the turnkey stack with the operator command and routes the edge to it', () => {
    expect(runs).toContain('./deploy/karmax up karmax.localhost preview.karmax.localhost');
    expect(runs).toContain("[ \"$redirect\" = '308 https://karmax.localhost/api/health/ready' ]");
    // Caddy runs on the host network (CI-8): it reaches the app as its
    // reverse_proxy does, through its loopback site, not by Compose DNS. The
    // app's own host port is one of 4505-4506 (two apps during a deploy drain).
    expect(runs).toContain('docker compose exec -T caddy wget -qO- http://127.0.0.1:4504/api/health/ready');
    expect(runs).not.toContain('app:4505');
    expect(runs).not.toContain('127.0.0.1:4505');
  });

  it('proves the booted app uses its own database role and never sees the superuser password (CI-7)', () => {
    expect(runs).toContain("[ \"$sessions\" = 'karmax superuser=false' ]");
    expect(runs).toContain("grep -F 'The app connects to PostgreSQL as karmax, not a superuser.'");
    expect(runs).toContain('/run/karmax-database/*');
    expect(runs).toContain("tableowner <> 'karmax'");
    expect(runs).toContain('grep -qF "$password"');
  });

  it('checks every artifact only when the change can affect one', () => {
    for (const step of steps.slice(steps.indexOf(scope) + 1))
      expect(step.if, step.name).toContain("steps.scope.outputs.artifacts == 'true'");
  });

  describe('decides the scope from the pull request\'s changed paths', () => {
    /** Run the scope step on a merge commit that changes `files`. */
    function decide(event: string, files: string[]): string {
      const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-ci-scope-'));
      try {
        const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=ci', '-c', 'user.email=ci@example.test',
          '-c', 'commit.gpgsign=false', ...args], { cwd: repo });
        git('init', '-q');
        git('commit', '-q', '--allow-empty', '-m', 'base');
        for (const file of files) {
          fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
          fs.writeFileSync(path.join(repo, file), 'changed\n');
        }
        git('add', '-A');
        git('commit', '-q', '--allow-empty', '-m', 'change');
        const output = path.join(repo, 'output');
        const result = spawnSync('bash', ['-e', '-c', scope.run!], {
          cwd: repo, encoding: 'utf8', env: { ...process.env, EVENT: event, GITHUB_OUTPUT: output },
        });
        expect(result.status, result.stderr).toBe(0);
        return fs.readFileSync(output, 'utf8');
      } finally { fs.rmSync(repo, { recursive: true, force: true }); }
    }

    it.each([
      [['src/main.ts']],
      [['web/app.js', 'tests/gateway.test.ts']],
      [['deploy/README.md']],
      [['package-lock.json']],
      [['.dockerignore']],
      [['.github/workflows/ci.yml']],
      [['environments/browser/Dockerfile']],
      [['a new top-level file']],
    ])('builds when %j changes', (files) => {
      expect(decide('pull_request', files)).toBe('artifacts=true\n');
    });

    it.each([
      [['tests/gateway.test.ts', 'tests/helpers/harness.ts']],
      [['docs/response-timing.md', 'README.md', 'TESTING.md']],
      [['web/lists.test.cjs', 'web/sub/deep.test.cjs']],
      [['design/logo.svg', 'benchmarks/results/README.md', 'scripts/lint.ts']],
      [['.github/workflows/live.yml', '.github/CODEOWNERS']],
    ])('skips when only %j changes', (files) => {
      expect(decide('pull_request', files)).toBe('artifacts=false\n');
    });

    it.each(['push', 'merge_group', 'workflow_dispatch'])('always builds on %s', (event) => {
      expect(decide(event, ['tests/gateway.test.ts'])).toBe('artifacts=true\n');
    });
  });
});

// A release-CDN outage (HTTP 504 on 2026-11-09, HTTP 618 for hours on
// 2026-12-01: CI #3350, #3352, #3356, #3360) failed every job that downloaded
// a GitHub release asset, before any test ran (ops/ci; task #1127 added curl
// retries, task #1139 the cache). Pinned assets come from the Actions cache, and a miss
// downloads with backoff and a fresh query string per attempt.
describe('pinned downloads', () => {
  const action = path.join(repoRoot, '.github', 'actions', 'pinned-download');
  const fetchScript = path.join(action, 'fetch.sh');
  const githubFiles = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? githubFiles(path.join(dir, entry.name))
      : /\.(ya?ml)$/.test(entry.name) ? [path.join(dir, entry.name)] : []);

  it('fetches no release asset in a workflow except through the cache', () => {
    const direct = githubFiles(path.join(repoRoot, '.github')).flatMap((file) =>
      fs.readFileSync(file, 'utf8').split('\n')
        .filter((line) => /\b(curl|wget)\b.*releases\/download/.test(line))
        .map((line) => `${path.relative(repoRoot, file)}: ${line.trim()}`));
    expect(direct).toEqual([]);
  });

  // A Docker build cannot reach the Actions cache: there a release asset is
  // fetched with the same backoff (wal-g: CI #3437 gave up after curl's own
  // four tries in 7 s; restic: scripts/fetch-restic.mjs).
  it('fetches release assets in image builds with backoff, never in one curl', () => {
    const deploy = path.join(repoRoot, 'deploy');
    const dockerfiles = fs.readdirSync(deploy).filter((name) => name.endsWith('Dockerfile'));
    let fetching = 0;
    for (const name of dockerfiles) {
      const text = fs.readFileSync(path.join(deploy, name), 'utf8');
      if (!text.includes('releases/download')) continue;
      fetching++;
      expect(text, name).not.toMatch(/\b(curl|wget)\b[^\n]*releases\/download/);
      expect(text, name).toMatch(/for attempt in 1 2 3 4 5 6 7 8; do/);
      expect(text, name).toMatch(/gave up after 8 attempts/);
      expect(text, name).toMatch(/\?attempt=\$attempt/);
    }
    expect(fetching).toBeGreaterThanOrEqual(1);
  });

  it('caches each asset under its checksum', () => {
    const steps = parse(fs.readFileSync(path.join(action, 'action.yml'), 'utf8')).runs.steps;
    expect(steps[0].uses).toMatch(/^actions\/cache@[0-9a-f]{40}$/);
    expect(steps[0].with.key).toBe('pinned-download-${{ inputs.sha256 }}');
    expect(steps[0].with.path).toBe('~/.cache/karmax/downloads/${{ inputs.sha256 }}');
  });

  async function serve(answer: (url: string, n: number) => { status: number; body?: string }) {
    const http = await import('node:http');
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
      seen.push(req.url!);
      const { status, body } = answer(req.url!, seen.length);
      res.writeHead(status).end(body ?? '');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as import('node:net').AddressInfo;
    return { url: `http://127.0.0.1:${port}/releases/download/v1/tool.tar.gz`, seen, close: () => new Promise((r) => server.close(r)) };
  }
  const sha = (text: string) => execFileSync('sha256sum', { input: text }).toString().split(' ')[0]!;
  const runFetch = (url: string, sum: string, dest: string) => new Promise<number | null>((resolve) => {
    const { spawn } = require('node:child_process') as typeof import('node:child_process');
    spawn(fetchScript, [url, sum, dest], { env: { ...process.env, FETCH_FIRST_DELAY: '0' }, stdio: 'ignore' })
      .on('exit', (code) => resolve(code));
  });

  it('rides out an edge that keeps answering an error for the bare path', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-download-'));
    // The bare path is "stuck" on 618; a query string reaches the origin, which fails once more first.
    const edge = await serve((url, n) => !url.includes('?') ? { status: 618 } : n < 3 ? { status: 504 } : { status: 200, body: 'tool' });
    try {
      expect(await runFetch(edge.url, sha('tool'), path.join(dir, 'tool'))).toBe(0);
      expect(fs.readFileSync(path.join(dir, 'tool'), 'utf8')).toBe('tool');
      expect(new Set(edge.seen).size).toBe(edge.seen.length);
    } finally {
      await edge.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never accepts a body whose checksum is wrong', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-download-'));
    const edge = await serve(() => ({ status: 200, body: 'truncat' }));
    try {
      expect(await runFetch(edge.url, sha('tool'), path.join(dir, 'tool'))).not.toBe(0);
      expect(fs.readdirSync(dir)).toEqual([]);
      expect(edge.seen.length).toBe(8);
    } finally {
      await edge.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Some AWS-hosted ubuntu-26.04 runners (image 20261207.23.1) boot with a 0-byte
// ubuntu.sources (actions/runner-images#15501), so apt knows no Ubuntu package:
// 11 test shards failed "Unable to locate package fonts-unifont" on 2026-12-09
// and 12-10 (task #1142). The apt-sources action writes it again before any apt
// step, and apt installs retry after a pause (the image's own zz-retries
// overrides any Acquire::Retries a workflow writes into apt.conf.d).
describe('apt sources', () => {
  const action = path.join(repoRoot, '.github', 'actions', 'apt-sources');
  const runner = (files: Record<string, string>) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apt-sources-'));
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
    const repair = () => spawnSync(path.join(action, 'repair.sh'), { env: { ...process.env, APT_ROOT: root }, encoding: 'utf8' });
    const read = (file: string) => fs.existsSync(path.join(root, file)) ? fs.readFileSync(path.join(root, file), 'utf8') : undefined;
    return { root, repair, read, done: () => fs.rmSync(root, { recursive: true, force: true }) };
  };
  const osRelease = 'NAME="Ubuntu"\nVERSION_ID="26.04"\nVERSION_CODENAME=resolute\nUBUNTU_CODENAME=resolute\n';
  const configured = 'Types: deb\nURIs: mirror+file:/etc/apt/apt-mirrors.txt\nSuites: resolute resolute-updates resolute-backports\nComponents: main universe restricted multiverse\nSigned-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg\n';
  const microsoft = 'Types: deb\nURIs: https://packages.microsoft.com/ubuntu/26.04/prod\nSuites: resolute\nComponents: main\n';

  it('writes an empty ubuntu.sources again from cloud-init\'s template, and drops the Microsoft source', () => {
    const r = runner({
      'etc/os-release': osRelease,
      'etc/apt/sources.list.d/ubuntu.sources': '',
      'etc/apt/sources.list.d/microsoft-prod.sources': microsoft,
      'etc/cloud/templates/sources.list.ubuntu.deb822.tmpl': configured,
      'etc/apt/apt-mirrors.txt': 'http://us-west-2.ec2.archive.ubuntu.com/ubuntu/\tpriority:1\n',
    });
    try {
      const run = r.repair();
      expect(run.status).toBe(0);
      expect(run.stdout).toContain('actions/runner-images#15501');
      expect(r.read('etc/apt/sources.list.d/ubuntu.sources')).toBe(configured);
      expect(r.read('etc/apt/sources.list.d/microsoft-prod.sources')).toBeUndefined();
    } finally { r.done(); }
  });

  it('writes a stock source through the mirror list when the template is unusable', () => {
    const r = runner({
      'etc/os-release': osRelease,
      'etc/apt/sources.list.d/ubuntu.sources': '',
      'etc/cloud/templates/sources.list.ubuntu.deb822.tmpl': '## template:jinja\nTypes: deb\nURIs: {{mirror}}\n',
      'etc/apt/apt-mirrors.txt': 'http://us-east-1.ec2.archive.ubuntu.com/ubuntu/\tpriority:1\n',
    });
    try {
      expect(r.repair().status).toBe(0);
      const written = r.read('etc/apt/sources.list.d/ubuntu.sources')!;
      expect(written).toContain('URIs: mirror+file:/etc/apt/apt-mirrors.txt');
      expect(written).toContain('Suites: resolute resolute-updates resolute-backports resolute-security');
      expect(written).toContain('Components: main universe restricted multiverse');
    } finally { r.done(); }
  });

  it('leaves a healthy runner\'s Ubuntu sources alone', () => {
    const r = runner({ 'etc/os-release': osRelease, 'etc/apt/sources.list.d/ubuntu.sources': configured });
    try {
      const run = r.repair();
      expect(run.status).toBe(0);
      expect(run.stdout).toBe('');
      expect(r.read('etc/apt/sources.list.d/ubuntu.sources')).toBe(configured);
    } finally { r.done(); }
  });

  it('runs a failed apt install again, and gives up with its exit code', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apt-retry-'));
    const count = path.join(dir, 'count');
    const flaky = (failures: number) => spawnSync(path.join(action, 'retry.sh'),
      ['bash', '-c', `n=$(($(cat ${count} 2>/dev/null || echo 0) + 1)); echo $n > ${count}; [ $n -gt ${failures} ] || exit 100`],
      { env: { ...process.env, APT_RETRY_DELAYS: '0 0' }, encoding: 'utf8' });
    try {
      expect(flaky(2).status).toBe(0);
      expect(fs.readFileSync(count, 'utf8').trim()).toBe('3');
      fs.rmSync(count);
      expect(flaky(5).status).toBe(100);
      expect(fs.readFileSync(count, 'utf8').trim()).toBe('3');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('repairs the sources before every apt step, and every apt install retries', () => {
    let checked = 0;
    for (const file of fs.readdirSync(path.join(repoRoot, '.github', 'workflows')).filter((name) => /\.ya?ml$/.test(name))) {
      const workflow = parse(fs.readFileSync(path.join(repoRoot, '.github', 'workflows', file), 'utf8'));
      for (const [name, job] of Object.entries<any>(workflow.jobs)) {
        const steps: Array<{ uses?: string; run?: string }> = job.steps ?? [];
        const repaired = steps.findIndex((step) => step.uses === './.github/actions/apt-sources');
        steps.forEach((step, index) => {
          if (!/apt-get (update|install)|playwright install(-deps| --with-deps)/.test(step.run ?? '')) return;
          expect(repaired, `${file} ${name}: ${step.run}`).toBeGreaterThanOrEqual(0);
          expect(index, `${file} ${name}: ${step.run}`).toBeGreaterThan(repaired);
          expect(step.run, `${file} ${name}`).toContain('.github/actions/apt-sources/retry.sh');
          checked++;
        });
      }
    }
    expect(checked).toBeGreaterThanOrEqual(4);
  });
});
