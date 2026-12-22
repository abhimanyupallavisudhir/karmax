import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ci = parse(fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8'));
const ciSource = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');
const workflow = parse(fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'deploy.yml'), 'utf8'));
const installAction = parse(fs.readFileSync(path.join(repoRoot, '.github', 'actions', 'install', 'action.yml'), 'utf8'));
const deploy = workflow.jobs.deploy;
const script: string = JSON.stringify(deploy.steps);
const operator = fs.readFileSync(path.join(repoRoot, 'deploy', 'karmax'), 'utf8');

describe('post-push deployment to the public instance', () => {
  it('gives validation jobs read-only GitHub authority and does not persist checkout credentials', () => {
    expect(ci.permissions).toEqual({ contents: 'read' });
    for (const job of Object.values(ci.jobs) as Array<{ steps?: Array<{ uses?: string; with?: Record<string, unknown> }> }>) {
      for (const step of job.steps ?? []) {
        if (step.uses?.startsWith('actions/checkout@')) expect(step.with?.['persist-credentials']).toBe(false);
      }
    }
  });

  it('does not execute arbitrary dependency install scripts in CI', () => {
    const install = JSON.stringify(installAction.runs.steps);
    expect(install).toContain('npm ci --ignore-scripts');
    expect(install).toContain('npm rebuild @swc/core esbuild node-pty protobufjs');
    expect(install).not.toMatch(/npm (?:ci|install)(?! --ignore-scripts)/);
    for (const name of ['checks', 'test'])
      expect(ci.jobs[name].steps.map((step: { uses?: string }) => step.uses)).toContain('./.github/actions/install');
  });

  // CI-29: every job used to reinstall 1.5 GB of node_modules. The cache is
  // only as safe as its key: another lockfile or Node ABI must never hit it.
  it('restores node_modules only for the same lockfile, platform and exact Node version', () => {
    const steps = installAction.runs.steps as Array<{ id?: string; uses?: string; if?: string; run?: string; with?: Record<string, string> }>;
    const cache = steps.find((step) => step.uses?.startsWith('actions/cache@'))!;
    expect(cache.with?.path).toBe('node_modules');
    for (const part of ['runner.os', 'runner.arch', 'steps.node.outputs.version', "hashFiles('package-lock.json')"])
      expect(cache.with?.key).toContain(part);
    expect(cache.with?.['restore-keys']).toBeUndefined();
    for (const step of steps.filter((candidate) => /npm (ci|rebuild)/.test(candidate.run ?? '')))
      expect(step.if).toBe(`steps.${cache.id}.outputs.cache-hit != 'true'`);
  });

  it('downloads Chromium only when the cached browser is not the locked Playwright release', () => {
    const steps = JSON.stringify(ci.jobs.test.steps);
    expect(steps).toContain('~/.cache/ms-playwright');
    expect(steps).toContain('playwright-${{ runner.os }}-${{ runner.arch }}-${{ steps.playwright.outputs.version }}');
    expect(steps).toContain('npx playwright install --with-deps chromium');
    expect(steps).toContain('npx playwright install-deps chromium');
  });
  it('schema-validates every workflow with a version-and-checksum-pinned actionlint', () => {
    const download = ci.jobs.checks.steps.find((step: { uses?: string }) => step.uses === './.github/actions/pinned-download');
    expect(download.with.url).toContain('/actionlint/releases/download/v1.7.12/');
    expect(download.with.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(ciSource).toContain('Validate every repository workflow');
    expect(ciSource).toContain('unexpected key "queue"');
  });

  it('pins downloaded workflow tools to immutable hashes', () => {
    const steps = [installAction.runs.steps, ...Object.values(ci.jobs).map((job: any) => job.steps ?? [])].flat() as Array<{ uses?: string }>;
    for (const step of steps) {
      if (step.uses && !step.uses.startsWith('./')) expect(step.uses).toMatch(/^[\w.-]+\/[^@]+@[0-9a-f]{40}$/);
    }
    // Release assets come through the checksum-keyed cache (tests/ci-workflow.test.ts, "pinned downloads").
    const temporal = parse(fs.readFileSync(path.join(repoRoot, '.github', 'actions', 'temporal-cli', 'action.yml'), 'utf8'));
    const download = temporal.runs.steps.find((step: { uses?: string }) => step.uses === './.github/actions/pinned-download');
    expect(download.with.url).toMatch(/\/temporalio\/cli\/releases\/download\/v[\d.]+\//);
    expect(download.with.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(ci.jobs.test.steps.map((step: { uses?: string }) => step.uses)).toContain('./.github/actions/temporal-cli');
  });

  it('exists, so a landed commit reaches the VPS without anyone SSHing in by hand', () => {
    expect(deploy).toBeDefined();
    expect(script).toContain("./deploy/.karmax-runner start '$DEPLOY_SHA'");
  });

  it('is separate from PR CI and starts only after the master CI workflow succeeds', () => {
    expect(ci.jobs.deploy).toBeUndefined();
    expect(workflow.on.workflow_run.workflows).toContain('CI');
    expect(workflow.on.workflow_run.branches).toContain('master');
    expect(deploy.if).toContain("workflow_run.conclusion == 'success'");
  });

  it('requires deployment artifacts to build before the required CI check succeeds', () => {
    expect(ci.jobs.required.needs).toContain('deploy-artifacts');
    expect(JSON.stringify(ci.jobs['deploy-artifacts'].steps)).toContain('docker run --rm karmax-app');
  });

  it('runs the actual Docker integration suites on CI test shards', () => {
    expect(ci.jobs.test.env?.KARMAX_SKIP_DOCKER).toBeUndefined();
  });

  it('passes the exact SHA validated by CI instead of pulling an arbitrary newer master', () => {
    expect(JSON.stringify(deploy.env)).toContain('github.event.workflow_run.head_sha');
    expect(script).toContain("git show '$DEPLOY_SHA:deploy/karmax'");
    expect(script).toContain("./deploy/.karmax-runner start '$DEPLOY_SHA'");
    expect(operator.split('cmd_update() {')[1]?.split('\n}')[0]).not.toContain('pull --ff-only');
  });

  it('polls a detached host update so losing the runner connection cannot interrupt deployment', () => {
    expect(script).toContain('deploy/.updates/');
    expect(script).toContain('status');
    expect(script).toContain('sleep 10');
    expect(script).toContain('after $attempt polls');
  });

  // Promote run 50971726801 (2026-12-22): the pre-update backup failed, and the
  // rollback's image builds that followed filled the 100-line tail the step
  // printed, so the error itself showed only on the host.
  it('prints the whole host log of a failed update', () => {
    const step = (deploy.steps as Array<{ id?: string; run?: string }>).find((candidate) => candidate.id === 'deploy')!;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-failed-'));
    try {
      const bin = path.join(root, 'bin');
      fs.mkdirSync(bin);
      const log = path.join(root, 'log');
      fs.writeFileSync(log, ['Error: ENOENT: the backup error', ...Array.from({ length: 300 }, (_, line) => `#${line} rollback build`)].join('\n'));
      fs.writeFileSync(path.join(bin, 'ssh'), [
        '#!/bin/sh',
        'for last; do :; done',
        'case "$last" in',
        '  *"karmax-runner start"*) cat >/dev/null; echo "Detached deployment." ;;',
        "  *\"/status'\"*) echo failed:1 ;;",
        `  *"/log'"*) sh -c "$(printf '%s' "$last" | sed "s#'/opt/karmax/deploy/.updates/[^']*/log'#'$FAKE_LOG'#")" ;;`,
        '  *) echo "unexpected ssh: $last" >&2; exit 9 ;;',
        'esac', ''].join('\n'), { mode: 0o755 });
      const result = spawnSync('bash', ['-e', '-c', step.run!], {
        encoding: 'utf8', cwd: root,
        env: { ...process.env, HOME: root, PATH: `${bin}:${process.env.PATH}`, DEPLOY_SHA: 'a'.repeat(40), RUN_KEY: '1-1',
          DEPLOY_ENVIRONMENT: 'production', TARGET: 'deploy@host', SSH_KEY: 'key', KNOWN_HOSTS: 'host', GH_TOKEN: 'token',
          ACTOR: 'bot', RELEASE_IMAGE: `img@sha256:${'0'.repeat(64)}`, GITHUB_OUTPUT: path.join(root, 'output'),
          GITHUB_STEP_SUMMARY: path.join(root, 'summary'), FAKE_LOG: log } });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('deployment failed: failed:1');
      expect(result.stdout).toContain('Error: ENOENT: the backup error');
      expect(result.stdout).toContain('#299 rollback build');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  // Run 50443835141 (2026-12-19): a dispatch of 17b0ddd97 reached staging after
  // the newer e3f177f7 was already there. The updater rightly skipped it and
  // reported success, the smoke check then demanded 17b0ddd97 and failed, and
  // the verdict overwrote 17b0ddd97's earlier deploy/staging success.
  describe('a deploy the environment already superseded', () => {
    type Step = { id?: string; name?: string; if?: string; uses?: string; run?: string };
    const steps = deploy.steps as Step[];
    const requested = 'a'.repeat(40);
    const newer = 'b'.repeat(40);
    const runDeploy = (head: string, contains: boolean) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-superseded-'));
      try {
        const bin = path.join(root, 'bin');
        fs.mkdirSync(bin);
        // The host, as the deploy step reaches it: the updater has finished.
        fs.writeFileSync(path.join(bin, 'ssh'), [
          '#!/bin/sh',
          'for last; do :; done',
          'case "$last" in',
          '  *"karmax-runner start"*) cat >/dev/null; echo "Detached deployment." ;;',
          "  *\"/status'\"*) echo success ;;",
          '  *"tail -n 100"*) echo "update log" ;;',
          '  *"rev-parse"*) echo "$FAKE_HEAD" ;;',
          '  *"merge-base --is-ancestor"*) [ "$FAKE_CONTAINS" = 1 ] ;;',
          '  *) echo "unexpected ssh: $last" >&2; exit 9 ;;',
          'esac', ''].join('\n'), { mode: 0o755 });
        const output = path.join(root, 'output');
        const summary = path.join(root, 'summary');
        const result = spawnSync('bash', ['-e', '-c', steps.find((step) => step.id === 'deploy')!.run!], {
          encoding: 'utf8', cwd: root,
          env: { ...process.env, HOME: root, PATH: `${bin}:${process.env.PATH}`, DEPLOY_SHA: requested, RUN_KEY: '1-1',
            DEPLOY_ENVIRONMENT: 'staging', TARGET: 'deploy@host', SSH_KEY: 'key', KNOWN_HOSTS: 'host', GH_TOKEN: 'token',
            ACTOR: 'bot', RELEASE_IMAGE: `img@sha256:${'0'.repeat(64)}`, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary,
            FAKE_HEAD: head, FAKE_CONTAINS: contains ? '1' : '0' } });
        const read = (file: string) => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
        return { status: result.status, stderr: result.stderr, stdout: result.stdout, output: read(output), summary: read(summary) };
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    };

    it('is told apart from a deploy of its own revision, and from a host on a diverged one', () => {
      const deployed = runDeploy(requested, true);
      expect(deployed.status, deployed.stderr).toBe(0);
      expect(deployed.output).not.toContain('superseded=');

      const superseded = runDeploy(newer, true);
      expect(superseded.status, superseded.stderr).toBe(0);
      expect(superseded.output).toContain(`superseded=${newer}`);
      expect(superseded.stdout).toContain('::notice title=Superseded::');
      expect(superseded.summary).toContain(newer);

      // Neither the commit nor a descendant of it: the host is not what any deploy left.
      const diverged = runDeploy(newer, false);
      expect(diverged.status).not.toBe(0);
      expect(diverged.stderr).toContain(newer);
      expect(runDeploy('not a sha', true).status).not.toBe(0);
    });

    it('smoke-checks, records and canaries nothing, so the commit keeps the verdict it earned', () => {
      const after = steps.slice(steps.findIndex((step) => step.id === 'deploy') + 1);
      const gated = after.filter((step) => step.if?.includes('steps.deploy') || step.id === 'due');
      for (const id of ['edge', 'smoke', 'due']) expect(gated.map((step) => step.id)).toContain(id);
      for (const step of gated) expect(step.if, step.id ?? step.uses ?? step.name).toContain("steps.deploy.outputs.superseded == ''");
      const record = steps.find((step) => step.name === 'Record the verdict on the commit')!;
      expect(record.if).toContain("steps.deploy.outputs.superseded == ''");
      // The canary's later steps follow its due output, which a superseded deploy never sets.
      for (const name of ["Install the canary's browser driver", 'Canary'])
        expect(steps.find((step) => step.name === name)!.if).toContain("steps.due.outputs.due == 'true'");
    });
  });

  it('accepts only a successful push from this repository and checks ancestry before executing candidate code', () => {
    expect(deploy.if).toContain("workflow_run.event == 'push'");
    expect(deploy.if).toContain('workflow_run.head_repository.full_name == github.repository');
    expect(script.indexOf('merge-base --is-ancestor')).toBeLessThan(script.indexOf("git show '$DEPLOY_SHA:deploy/karmax'"));
  });

  it('serialises deploys per environment using only GitHub-supported concurrency fields', () => {
    expect(deploy.concurrency.group).toBe("deploy-${{ inputs.environment || (vars.STAGING_URL != '' && 'staging' || 'production') }}");
    expect(deploy.environment).toBe("${{ inputs.environment || (vars.STAGING_URL != '' && 'staging' || 'production') }}");
    expect(deploy.concurrency['cancel-in-progress']).toBe(false);
    // An unknown key invalidates the whole workflow before any run is created.
    // GitHub's concurrency schema supports exactly these two fields.
    expect(Object.keys(deploy.concurrency).sort()).toEqual(['cancel-in-progress', 'group']);
  });

  // The edge Workers ride with the release (wiki features/edge-worker-deploy):
  // #1315's Worker change waited 4 h, #1319's fix 9 h, for a deploy by hand.
  it('brings the edge Workers to the release on production, right after the app, with the token only on stdin', () => {
    type Step = { id?: string; name?: string; if?: string; uses?: string; run?: string; shell?: string; env?: Record<string, string> };
    const steps = deploy.steps as Step[];
    const at = (id: string) => steps.findIndex((step) => step.id === id);
    const edge = steps[at('edge')]!;
    expect(at('deploy')).toBeLessThan(at('edge'));
    expect(at('edge')).toBeLessThan(at('smoke'));
    // Staging runs no Workers of its own; a failed app deploy skips it.
    expect(edge.if).toBe("${{ env.DEPLOY_ENVIRONMENT == 'production' && steps.deploy.outputs.superseded == '' }}");
    // A production-environment secret, never a repository one, reaching the host on stdin: never argv, never a file there.
    expect(edge.env?.CLOUDFLARE_API_TOKEN).toBe('${{ secrets.CLOUDFLARE_WORKERS_DEPLOY_TOKEN }}');
    expect(edge.run).toMatch(/printf '%s\\n' "\$CLOUDFLARE_API_TOKEN" \| ssh -o StrictHostKeyChecking=yes/);
    expect(edge.run).toContain('read -r CLOUDFLARE_API_TOKEN');
    expect(edge.run).toContain('./deploy/karmax deploy-edge');
    expect(edge.run!.match(/\$CLOUDFLARE_API_TOKEN/g)).toHaveLength(2); // the check and the printf
    // Its failure fails the run (pipefail: ssh's status, not tee's), and says so.
    expect(edge.shell).toBe('bash');
    expect(edge.run).toContain('|| status=$?');
    expect(edge.run).toContain('::error title=Edge Workers::');
    // A deployed commit from before deploy-edge is skipped, not failed (the step is master's, the commit may be older).
    expect(edge.run).toContain('grep -q "^  deploy-edge)" ./deploy/karmax');
    expect(operator).toContain('\n  deploy-edge) cmd_deploy_edge "$@" ;;');
  });

  it('still smoke-checks an app whose edge Worker failed, and records that the release is not a success', () => {
    type Step = { id?: string; if?: string; uses?: string; run?: string; env?: Record<string, string> };
    const steps = deploy.steps as Step[];
    const afterEdge = steps.slice(steps.findIndex((step) => step.id === 'edge') + 1, steps.findIndex((step) => step.id === 'smoke') + 1);
    for (const step of afterEdge) expect(step.if, step.uses ?? step.id).toBe("${{ !cancelled() && steps.deploy.outcome == 'success' && steps.deploy.outputs.superseded == '' }}");
    const verdict = steps.find((step) => step.run?.includes('context="deploy/$DEPLOY_ENVIRONMENT"'))!;
    expect(verdict.env?.EDGE).toBe('${{ steps.edge.outcome }}');
    const decide = (deployed: string, smoked: string, edge: string) => execFileSync('bash', ['-c',
      `${verdict.run!.split('gh api')[0]} echo "$state|$description"`], { env: { ...process.env, DEPLOYED: deployed, SMOKED: smoked, EDGE: edge, IMAGE: 'img@sha256:1' } })
      .toString().trim();
    expect(decide('success', 'success', 'success')).toBe('success|img@sha256:1');
    expect(decide('success', 'success', 'skipped')).toBe('success|img@sha256:1'); // staging, or nothing to do
    expect(decide('success', 'success', 'failure')).toBe('failure|Deployed and smoke-checked; an edge Worker failed');
    expect(decide('success', 'failure', 'failure')).toBe('failure|Deployed; the smoke check failed');
    expect(decide('failure', 'skipped', 'skipped')).toBe('failure|The deploy failed');
  });

  it('syncs the Workers without touching the installation\'s settings or restarting the app', () => {
    const command = operator.split('cmd_deploy_edge() {')[1]?.split('\n}')[0] ?? '';
    expect(command).toContain('dc run --rm --no-deps -T -e CLOUDFLARE_API_TOKEN -e CLOUDFLARE_ACCOUNT_ID app npm run --silent deploy-edge < /dev/null');
    expect(command).not.toMatch(/>\s*"?\$ENV_FILE|\bmv\b|\bsed\b|\bup -d\b|restart/);
  });

  // Trust-on-first-use here would let anyone who can answer on port 22 collect
  // the deploy key, so the host key is pinned as a secret instead.
  it('pins the VPS host key rather than accepting an unknown one', () => {
    expect(script).toContain('StrictHostKeyChecking=yes');
    expect(script).toContain('secrets.VPS_KNOWN_HOSTS');
    expect(script).not.toContain('ssh-keyscan');
    expect(script).not.toContain('StrictHostKeyChecking=no');
    expect(script).not.toContain('accept-new');
  });

  // Every push snapshots the vault and Temporal history before rebuilding.
  // Unpruned, that grows without bound until the disk fills and the instance
  // stops taking writes.
  // The operator script owns retention (tests/deploy-lifecycle.test.ts pins the
  // policy). A daily copy is the provider's job: tavya.io's one.com image is
  // daily and off-host, where a nightly snapshot on the same disk was neither.
  it('retains manual backups while pruning only automatic snapshots', () => {
    const update = operator.split('cmd_update() {')[1]?.split('\n}')[0] ?? '';
    const reclaim = operator.split('reclaim_space() {')[1]?.split('\n}')[0] ?? '';
    expect(update).toContain('reclaim_space');
    expect(reclaim).toContain('prune_backups');
    expect(script).not.toContain('rm -rf');
    const workflows = fs.readdirSync(path.join(repoRoot, '.github', 'workflows'))
      .map((file) => fs.readFileSync(path.join(repoRoot, '.github', 'workflows', file), 'utf8'));
    expect(workflows.filter((text) => text.includes('deploy/karmax backup'))).toEqual([]);
  });

  // `cmd_backup` runs inside the live app container. The backup API rejects a
  // live instance unless that choice is explicit; omitting the flag made every
  // post-push deploy fail before `git pull`, permanently stranding production.
  it('explicitly permits the pre-deploy online snapshot', () => {
    expect(operator).toContain('npm run backup -- --allow-running "$temporary"');
  });

  it('rolls back the source and service when readiness fails', () => {
    const update = operator.split('cmd_update() {')[1]?.split('\n}')[0] ?? '';
    expect(update).toContain('rolling back');
    expect(update).toContain('checkout --detach "$previous"');
    expect(update).toContain('wait_ready');
  });

  it('builds first and snapshots with the validated candidate instead of the old live image', () => {
    const update = operator.split('cmd_update() {')[1]?.split('\n}')[0] ?? '';
    expect(update.indexOf('if ! candidate_images; then')).toBeLessThan(update.indexOf('if ! cmd_backup_candidate'));
    expect(operator).toContain('dc run --rm --no-deps app npm run backup');
  });
});

it.each(['trusted', 'unreviewed'])('checks ancestry before executing a %s deployment updater', (candidate) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-deploy-provenance-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  try {
    git('init', '-q', '-b', 'master');
    git('config', 'user.name', 'Deployment Test');
    git('config', 'user.email', 'deploy@example.test');
    fs.mkdirSync(path.join(root, 'deploy'));
    fs.writeFileSync(path.join(root, 'deploy/karmax'), '#!/bin/sh\necho trusted > executed\n');
    // The real detached runner, as the deploy step loads it from the candidate.
    fs.copyFileSync(path.join(import.meta.dirname, '../deploy/update-runner.sh'), path.join(root, 'deploy/update-runner.sh'));
    git('add', '.'); git('commit', '-qm', 'trusted');
    const trusted = git('rev-parse', 'HEAD');
    git('update-ref', 'refs/remotes/origin/master', trusted);
    git('checkout', '-qb', 'task');
    fs.writeFileSync(path.join(root, 'deploy/karmax'), '#!/bin/sh\necho unreviewed > executed\n');
    git('add', '.'); git('commit', '-qm', 'unreviewed');
    const unreviewed = git('rev-parse', 'HEAD');
    git('checkout', '-q', 'master');
    const run = deploy.steps.find((step: any) => step.run?.includes('ssh -o')).run as string;
    // GitHub runs `run:` steps with bash -e -o pipefail; the host is `root`.
    const result = spawnSync('bash', ['-eo', 'pipefail', '-c', `
git() { if [ "$1" = fetch ]; then return 0; fi; command git "$@"; }
docker() { cat >/dev/null; }
ssh() { bash -c "\${@: -1}"; }
export -f git docker
` + run.replaceAll('/opt/karmax', root).replaceAll('~/.ssh', `'${root}/ssh'`).replaceAll('sleep 10', 'sleep 0.2')], { cwd: root, encoding: 'utf8', env: {
      ...process.env, DEPLOY_SHA: candidate === 'trusted' ? trusted : unreviewed, RUN_KEY: '1-1',
      SSH_KEY: 'fake-key', KNOWN_HOSTS: 'fake-host', TARGET: 'fake-target', GH_TOKEN: 'token', ACTOR: 'ci',
      RELEASE_IMAGE: `ghcr.io/owner/karmax-app@sha256:${'a'.repeat(64)}`,
    } });
    if (candidate === 'trusted') {
      expect(result.status, result.stderr).toBe(0);
      expect(fs.readFileSync(path.join(root, 'executed'), 'utf8')).toBe('trusted\n');
    } else {
      expect(result.status, result.stderr).not.toBe(0);
      expect(fs.existsSync(path.join(root, 'executed'))).toBe(false);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// CI-3: the detached runner executes a copy of the updater from
// deploy/.updates/<key>/, which must still find the instance it updates. This
// runs the real deploy step, runner and updater against a configured checkout;
// only Docker (and the SSH hop) are fakes.
it('updates a configured instance through the detached copy of the updater', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-deploy-e2e-'));
  const origin = path.join(root, 'origin.git');
  const host = path.join(root, 'opt-karmax');
  const bin = path.join(root, 'bin');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  try {
    fs.mkdirSync(bin);
    execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin]);
    execFileSync('git', ['clone', '-q', origin, host]);
    git(host, 'config', 'user.name', 'Deployment Test');
    git(host, 'config', 'user.email', 'deploy@example.test');
    fs.mkdirSync(path.join(host, 'deploy'));
    for (const file of ['karmax', 'update-runner.sh', 'compact-backups.sh', 'compose.turnkey.yml'])
      fs.copyFileSync(path.join(repoRoot, 'deploy', file), path.join(host, 'deploy', file));
    git(host, 'add', '.'); git(host, 'commit', '-qm', 'live'); git(host, 'push', '-q', 'origin', 'master');
    const live = git(host, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(host, 'feature.txt'), 'candidate\n');
    git(host, 'add', '.'); git(host, 'commit', '-qm', 'candidate'); git(host, 'push', '-q', 'origin', 'master');
    const candidate = git(host, 'rev-parse', 'HEAD');
    git(host, 'checkout', '-q', '--detach', live);
    // Ten earlier restore points: the update's own snapshot retires the oldest.
    const earlier = Array.from({ length: 10 }, (_, i) => `predeploy-202609${String(10 + i)}T000000Z`);
    for (const name of earlier) fs.mkdirSync(path.join(host, 'deploy/backups', name, 'control-plane'), { recursive: true });
    // The instance configuration lives beside the operator, outside Git.
    fs.writeFileSync(path.join(host, 'deploy/.turnkey.env'), 'KARMAX_DOMAIN=example.com\nPOSTGRES_PASSWORD=fixture\n');
    fs.mkdirSync(path.join(host, 'deploy/.secrets'));
    for (const secret of ['auth_secret', 'vault_key', 'world_ref_key'])
      fs.writeFileSync(path.join(host, 'deploy/.secrets', secret), secret);
    const log = path.join(root, 'docker.jsonl');
    fs.writeFileSync(path.join(bin, 'docker'), `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
if (args.includes('cp')) {
  fs.mkdirSync(args.at(-1), { recursive: true });
  fs.writeFileSync(path.join(args.at(-1), 'manifest.json'), '{}');
}
if (args.includes('pg_dump')) process.stdout.write('dump');
// The release image CI built: labelled with the commit it was built from.
if (args.join(' ').includes('org.opencontainers.image.revision')) process.stdout.write(process.env.FAKE_IMAGE_REVISION + '\\n');
if (args[0] === 'login') require('node:fs').readFileSync(0);
`, { mode: 0o755 });
    const releaseImage = `ghcr.io/owner/karmax-app@sha256:${'f'.repeat(64)}`;
    const run = deploy.steps.find((step: any) => step.run?.includes('ssh -o')).run as string;
    const result = spawnSync('bash', ['-eo', 'pipefail', '-c', `
ssh() { (cd ${JSON.stringify(root)} && bash -c "\${@: -1}"); }
` + run.replaceAll('/opt/karmax', host).replaceAll('~/.ssh', `'${root}/ssh'`).replaceAll('sleep 10', 'sleep 0.2')], {
      cwd: root, encoding: 'utf8', timeout: 60_000, env: {
        ...process.env, PATH: `${bin}:${process.env.PATH}`, DEPLOY_SHA: candidate, RUN_KEY: '7-1',
        SSH_KEY: 'fake-key', KNOWN_HOSTS: 'fake-host', TARGET: 'fake-target', GH_TOKEN: 'run-token', ACTOR: 'ci',
        RELEASE_IMAGE: releaseImage, FAKE_IMAGE_REVISION: candidate,
      } });
    const status = path.join(host, 'deploy/.updates/7-1');
    expect(result.status, `${result.stdout}\n${result.stderr}\n${fs.existsSync(path.join(status, 'log')) ? fs.readFileSync(path.join(status, 'log'), 'utf8') : ''}`).toBe(0);
    expect(fs.readFileSync(path.join(status, 'status'), 'utf8').trim()).toBe('success');
    expect(fs.readFileSync(path.join(status, 'log'), 'utf8')).toContain(`Update complete at ${candidate}.`);
    expect(git(host, 'rev-parse', 'HEAD')).toBe(candidate);
    // The image copies sources with their checkout modes and runs as the app
    // user, so the runner's private umask must not reach the checkout: 0600
    // sources are unreadable to the app, and so is the rollback's checkout.
    expect(fs.statSync(path.join(host, 'feature.txt')).mode & 0o044).toBe(0o044);
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[]);
    // The copy drove the instance's own Compose project and environment.
    expect(calls.some(args => args.includes('up') && args.includes(path.join(host, 'deploy/.turnkey.env')))).toBe(true);
    const snapshots = fs.readdirSync(path.join(host, 'deploy/backups')).filter(name => name.startsWith('predeploy-')).sort();
    expect(snapshots).toHaveLength(10);
    expect(snapshots.slice(0, 9)).toEqual(earlier.slice(1));
    expect(snapshots[9]).not.toBe(earlier[9]);
    // CI's release image ran, pulled with the run's token into a throwaway
    // client configuration, and recorded for later restarts; nothing was built.
    expect(calls).toContainEqual(['pull', '-q', releaseImage]);
    expect(calls).toContainEqual(['tag', releaseImage, 'karmax-app']);
    expect(calls.some(args => args.includes('build') && args.includes('app'))).toBe(false);
    expect(fs.readFileSync(path.join(host, 'deploy/.release-image'), 'utf8').trim()).toBe(releaseImage);
    // Superseded layers and the replaced image are cleaned up once the new app is ready.
    const up = calls.findIndex(args => args.includes('up'));
    expect(calls.findIndex(args => args.join(' ').startsWith('builder prune -f'))).toBeGreaterThan(up);
    expect(calls.findIndex(args => args.join(' ') === 'image prune -f')).toBeGreaterThan(up);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// Staging first, then production: build once, deploy the same image to both
// (wiki ops/release-and-deploy, "Path to production").
describe('build once, staging, promotion', () => {
  const promote = parse(fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'promote.yml'), 'utf8'));
  const check = parse(fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'production-check.yml'), 'utf8'));
  const step = (name: string) => deploy.steps.find((candidate: any) => candidate.name === name);

  it('publishes the image CI built and booted, only from this job and only for a push or a dispatch', () => {
    const artifacts = ci.jobs['deploy-artifacts'];
    expect(artifacts.permissions).toEqual({ contents: 'read', packages: 'write' });
    for (const [name, job] of Object.entries(ci.jobs) as Array<[string, any]>)
      if (name !== 'deploy-artifacts') expect(job.permissions?.packages).toBeUndefined();
    const publish = artifacts.steps.find((candidate: any) => candidate.name === 'Publish the release image');
    expect(publish.if).toContain("github.event_name == 'push' || github.event_name == 'workflow_dispatch'");
    // The tag is the commit, and the image must say it was built from it.
    expect(publish.run).toContain('org.opencontainers.image.revision');
    expect(publish.run).toContain('docker push "$image:$SHA"');
    const steps = artifacts.steps.map((candidate: any) => candidate.name);
    expect(steps.indexOf('Publish the release image')).toBeGreaterThan(steps.indexOf('Install the turnkey stack and boot the hosted control plane'));
  });

  it('labels the image with its commit, last, so a new commit rebuilds nothing above it', () => {
    const dockerfile = fs.readFileSync(path.join(repoRoot, 'deploy', 'Dockerfile'), 'utf8');
    const lines = dockerfile.split('\n');
    expect(lines.findIndex((line) => line.startsWith('ARG KARMAX_REVISION'))).toBeGreaterThan(lines.findIndex((line) => line.startsWith('COPY src')));
    expect(dockerfile).toContain('LABEL org.opencontainers.image.revision=$KARMAX_REVISION');
    expect(dockerfile).toContain('ENV KARMAX_REVISION=$KARMAX_REVISION');
    expect(operator).toContain('KARMAX_REVISION=$(git -C "$ROOT_DIR" rev-parse --verify -q HEAD');
  });

  it('starts the app with the commits its revision is made of, since an image has no history', () => {
    expect(operator).toContain('KARMAX_REVISION_HISTORY=$(git -C "$ROOT_DIR" log -n 500 --abbrev=12 --format=%h');
    const compose = fs.readFileSync(path.join(repoRoot, 'deploy', 'compose.turnkey.yml'), 'utf8');
    expect(compose).toContain('KARMAX_REVISION_HISTORY: ${KARMAX_REVISION_HISTORY:-}');
    // Never baked in: one image runs on staging and production, and a new commit must not rebuild its layers.
    expect(fs.readFileSync(path.join(repoRoot, 'deploy', 'Dockerfile'), 'utf8')).not.toContain('REVISION_HISTORY');
  });

  it('deploys to staging when there is one, else to production, and is callable for production', () => {
    expect(workflow.on.workflow_call.inputs.environment.required).toBe(true);
    expect(workflow.on.workflow_dispatch.inputs.environment.options).toEqual(['production', 'staging']);
    expect(deploy.env.DEPLOY_SHA).toBe('${{ inputs.sha || github.event.workflow_run.head_sha }}');
    expect(workflow.permissions).toEqual({ contents: 'read', packages: 'read', statuses: 'write' });
  });

  it('names the release image by digest and hands it to the host updater', () => {
    expect(step('Name the release image').run).toContain('imagetools inspect "$repository:$DEPLOY_SHA"');
    expect(step('Name the release image').run).toContain('@sha256:[0-9a-f]{64}$');
    expect(script).toContain("./deploy/.karmax-runner start '$DEPLOY_SHA' '$RUN_KEY' ./deploy/.karmax-update '$RELEASE_IMAGE'");
    // The token reaches the host on stdin, never in a command line or a file it keeps.
    const ssh = step('Deploy the validated revision over SSH').run as string;
    expect(ssh).toContain('printf \'%s\' "$GH_TOKEN" | ssh');
    expect(ssh).toContain('--password-stdin');
    expect(ssh).not.toMatch(/-p\s+["']?\$GH_TOKEN/);
  });

  it('smoke-checks the deployed commit in the same job and records the verdict with the image', () => {
    const names = deploy.steps.map((candidate: any) => candidate.name ?? candidate.uses);
    expect(names.indexOf('Smoke-check the deployed instance')).toBeGreaterThan(names.indexOf('Deploy the validated revision over SSH'));
    expect(step('Smoke-check the deployed instance').run).toContain('--revision "$DEPLOY_SHA"');
    const record = step('Record the verdict on the commit');
    expect(record.if).toContain('!cancelled()');
    expect(record.run).toContain('context="deploy/$DEPLOY_ENVIRONMENT"');
    expect(record.run).toContain('state=success description=$IMAGE');
    // A deploy that passed staging is promotable only with its image named.
    const verdict = (deployed: string, smoked: string) => {
      const run = record.run.replace(/gh api[\s\S]*?>\/dev\/null\n/, '');
      return spawnSync('bash', ['-c', run], { encoding: 'utf8', env: { ...process.env,
        DEPLOYED: deployed, SMOKED: smoked, IMAGE: 'img@sha256:x', DEPLOY_ENVIRONMENT: 'staging' } }).stdout.trim();
    };
    expect(verdict('success', 'success')).toBe('deploy/staging: success (img@sha256:x)');
    expect(verdict('success', 'failure')).toBe('deploy/staging: failure (Deployed; the smoke check failed)');
    expect(verdict('failure', 'skipped')).toBe('deploy/staging: failure (The deploy failed)');
  });

  it('promotes on a schedule through the same deploy, with the image staging ran', () => {
    expect(promote.on.schedule).toHaveLength(1);
    expect(promote.jobs.choose.if).toBe("vars.STAGING_URL != ''");
    const production = promote.jobs.production;
    expect(production.uses).toBe('./.github/workflows/deploy.yml');
    expect(production.with).toEqual({ environment: 'production', sha: '${{ needs.choose.outputs.sha }}',
      image: '${{ needs.choose.outputs.image }}' });
    expect(production.secrets).toBe('inherit');
    // A called workflow cannot have more authority than its caller grants.
    expect(promote.permissions).toEqual(workflow.permissions);
    expect(JSON.stringify(promote.jobs.choose.steps)).toContain('DEPLOYS_PAUSED');
  });

  it('runs the canary on staging only, after its smoke check, inside the deploy job that holds staging', () => {
    const names = deploy.steps.map((candidate: any) => candidate.name ?? candidate.uses);
    const due = step('Is a canary due?');
    const canary = step('Canary');
    expect(due.if).toBe("${{ env.DEPLOY_ENVIRONMENT == 'staging' && steps.deploy.outputs.superseded == '' }}");
    expect(due.env.CANARY_MODE).toBe("${{ inputs.canary || 'due' }}");
    expect(canary.if).toBe("${{ steps.due.outputs.due == 'true' }}");
    // After the smoke check and its verdict: a failed smoke check skips it (no always()).
    expect(names.indexOf('Canary')).toBeGreaterThan(names.indexOf('Record the verdict on the commit'));
    expect(names.indexOf('Is a canary due?')).toBeGreaterThan(names.indexOf('Smoke-check the deployed instance'));
    // It judges the exact commit staging runs, and records canary/staging on it.
    expect(canary.run).toContain('--revision "$DEPLOY_SHA" --status "$DEPLOY_SHA"');
    expect(canary.env.CANARY_TOKEN).toBe('${{ secrets.STAGING_CANARY_TOKEN }}');
    // In this job, so no deploy changes staging under it; never a job of its own in the group.
    expect(Object.keys(workflow.jobs)).toEqual(['deploy']);
    expect(deploy['timeout-minutes']).toBeGreaterThanOrEqual(30 + canary['timeout-minutes']);
    expect(workflow.on.workflow_dispatch.inputs.canary.options).toEqual(['due', 'always', 'never']);
  });

  // A workflow_run runs master head's deploy.yml but checks out the commit CI
  // validated, which may be older: the first deploy after the canary landed ran
  // its steps against a commit without scripts/canary (run 47281350289).
  it('skips the canary, without failing, for a deployed commit that predates it', () => {
    const run = step('Is a canary due?').run as string;
    const decide = (withScript: boolean) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'canary-due-'));
      try {
        if (withScript) {
          fs.mkdirSync(path.join(root, 'scripts', 'canary'), { recursive: true });
          fs.writeFileSync(path.join(root, 'scripts', 'canary', 'due.mjs'), "console.log('ran due.mjs')\n");
        }
        const output = path.join(root, 'output');
        const result = spawnSync('bash', ['-e', '-c', run], { cwd: root, encoding: 'utf8',
          env: { ...process.env, GITHUB_OUTPUT: output, DEPLOY_SHA: 'a'.repeat(40) } });
        return { status: result.status, stdout: result.stdout, output: fs.existsSync(output) ? fs.readFileSync(output, 'utf8') : '' };
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    };
    const old = decide(false);
    expect(old.status).toBe(0);
    expect(old.output).toContain('due=false');
    expect(old.stdout).toContain('predates the canary');
    const current = decide(true);
    expect(current.status).toBe(0);
    expect(current.stdout).toContain('ran due.mjs');
  });

  it('promotes only what passed the canary, and records who promoted without it', () => {
    const choose = promote.jobs.choose.steps.find((candidate: any) => candidate.id === 'choose');
    expect(promote.on.workflow_dispatch.inputs.skip_canary).toMatchObject({ type: 'boolean', default: false });
    expect(choose.env.PROMOTE_SKIP_CANARY).toBe("${{ github.event_name == 'workflow_dispatch' && inputs.skip_canary }}");
    // The override is a commit status, which needs statuses: write in the choosing job's token.
    expect(promote.permissions.statuses).toBe('write');
    const script = fs.readFileSync(path.join(repoRoot, 'scripts', 'promote.mjs'), 'utf8');
    expect(script).toContain("context: CANARY_OVERRIDE");
    expect(script).toContain('Promoted without a passing canary by ${actor}');
  });

  it('checks production every 15 minutes, and staging when there is one', () => {
    expect(check.on.schedule[0].cron).toBe('*/15 * * * *');
    expect(JSON.stringify(check.jobs.production.steps)).toContain('node scripts/smoke.mjs');
    expect(check.jobs.staging.if).toBe("vars.STAGING_URL != ''");
    // It tells a deploy's restart from an outage by GitHub's deployments (Deploy's
    // `environment`), never by joining Deploy's concurrency group: GitHub keeps one
    // pending run per group, so a check there would cancel a waiting deploy.
    expect(check.permissions).toEqual({ contents: 'read', deployments: 'read' });
    for (const environment of ['production', 'staging']) {
      const smoke = check.jobs[environment].steps.at(-1);
      expect(smoke.run).toContain(`--environment ${environment}`);
      expect(smoke.env.GH_TOKEN).toBe('${{ secrets.GITHUB_TOKEN }}');
      expect(check.jobs[environment].concurrency).toBeUndefined();
    }
    expect(check.concurrency.group).toBe('production-check');
    expect(script).not.toContain('--environment');
  });
});
