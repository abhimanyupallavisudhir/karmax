import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { afterEach, expect, it } from 'vitest';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
const operator = fs.readFileSync(new URL('../deploy/karmax', import.meta.url), 'utf8');

function update(previousEpoch: string | undefined, targetEpoch: string, ready = false, failure = '', flags: string[] = [], env = '',
  imageLabel?: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-rollback-')); roots.push(root);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'master');
  git('config', 'user.name', 'Rollback Test'); git('config', 'user.email', 'rollback@example.test');
  fs.mkdirSync(path.join(root, 'deploy'));
  fs.writeFileSync(path.join(root, 'fixture'), 'previous');
  if (previousEpoch !== undefined) fs.writeFileSync(path.join(root, 'deploy/data-epoch'), previousEpoch);
  git('add', '.'); git('commit', '-qm', 'previous');
  const previous = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(root, 'fixture'), 'target');
  fs.writeFileSync(path.join(root, 'deploy/data-epoch'), targetEpoch);
  git('add', '.'); git('commit', '-qm', 'target');
  const target = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/master', target); git('checkout', '-q', '--detach', previous);
  fs.mkdirSync(path.join(root, 'deploy'), { recursive: true });
  fs.writeFileSync(path.join(root, 'deploy/.turnkey.env'), env);
  // Exercise the real updater against a real Git history. Only infrastructure
  // effects are stubbed; failed readiness must select the safe recovery branch.
  const script = operator.slice(0, operator.indexOf('\nusage() {')) + `
need_docker() { :; }
git() {
  case "$*" in *"fetch --prune origin master") return 0 ;; esac
  command git "$@"
}
dc() {
  printf '%s\\n' "$*" >> "$ROOT_DIR/operations"
  case "$*" in *vault-preflight*) case "${failure}" in vault) return 3 ;; vault-fatal) return 4 ;; esac; return 0 ;; esac
  case "$*" in *psql*) [ "${failure}" != role ]; return ;; esac
  [ "${failure}" != build ] || [ "$*" != "build --pull app" ]
}
# Release images: the running app's image id, the label CI wrote, tagging.
docker() {
  printf 'docker %s\\n' "$*" >> "$ROOT_DIR/images"
  case "$*" in
    "image inspect --format {{.Id}} karmax-app") echo sha256:running ;;
    *"org.opencontainers.image.revision"*) echo "${imageLabel ?? '$TARGET_SHA'}" ;;
    "image inspect "*) [ "${failure}" != missing-image ] ;;
    pull*) return 1 ;;
  esac
}
cmd_backup_candidate() { destination="$DEPLOY_DIR/backups/fixture"; mkdir -p "$destination"; [ "${failure}" != backup ]; }
ready_calls=0
wait_ready() { ready_calls=$((ready_calls + 1)); [ "${ready ? '1' : '0'}" = 1 ] || [ "$ready_calls" -gt 1 ]; }
# The edge answers before the update unless told otherwise; 'edge-breaks'
# stops answering once the candidate is up, 'edge-down' never answered.
edge_calls=0
edge_answers() {
  edge_calls=$((edge_calls + 1))
  printf 'edge probe %s\\n' "$edge_calls" >> "$ROOT_DIR/operations"
  case "${failure}" in edge-down) return 1 ;; edge-breaks) [ "$edge_calls" -eq 1 ] || [ -f "$ROOT_DIR/edge-restored" ] ;; *) return 0 ;; esac
}
sleep() { :; }
cmd_update "$@"
`;
  const file = path.join(root, 'deploy/fixture-updater'); fs.writeFileSync(file, script);
  const after = flags[0] === '--after';
  const result = spawnSync('sh', [file, ...(after ? [target, ...flags.slice(1)] : [...flags, target])], { cwd: root, encoding: 'utf8',
    env: { ...process.env, TARGET_SHA: target } });
  const read = (name: string) => fs.existsSync(path.join(root, name)) ? fs.readFileSync(path.join(root, name), 'utf8') : '';
  const operations = read('operations');
  return { ...result, operations, images: read('images'), releaseRecord: read('deploy/.release-image').trim(),
    head: git('rev-parse', 'HEAD'), previous, target,
    env: fs.readFileSync(path.join(root, 'deploy/.turnkey.env'), 'utf8') };
}

it('stops instead of starting legacy code against migrated state', () => {
  const result = update(undefined, '2\n');
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('code-only rollback refused');
  expect(result.operations).toContain('stop app');
  expect(result.operations.match(/up -d/g)).toHaveLength(1);
  expect(result.head).toBe(result.target);
});
it('retains automatic rollback within the same data epoch', () => {
  const result = update('2\n', '2\n');
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('production was restored');
  expect(result.operations.match(/up -d/g)).toHaveLength(2);
  expect(result.head).toBe(result.previous);
});
it('completes a healthy epoch transition', () => {
  const result = update(undefined, '2\n', true);
  expect(result.status).toBe(0);
  expect(result.head).toBe(result.target);
  expect(result.operations).not.toContain('stop app');
});
// A KARMAX_DATABASE_URL left in karmax.env keeps the app on the superuser
// silently; the deploy log is where an operator would notice.
it('reports which role the app connects as after a healthy update, never failing on it', () => {
  const healthy = update(undefined, '2\n', true);
  expect(healthy.status).toBe(0);
  expect(healthy.operations).toMatch(/up -d --no-build --remove-orphans\n(?:.*\n)*exec -T postgresql psql/);
  const unreadable = update(undefined, '2\n', true, 'role');
  expect(unreadable.status).toBe(0);
  expect(unreadable.stderr).toContain('could not ask PostgreSQL');
  expect(unreadable.stdout).toContain('Update complete');
});
// e2b was written as the default only because nothing else could be; `up`
// rewrote it, but tavya.io is only ever updated, so its organizations stayed
// on an E2B no one had connected (2026-10-29).
it('makes a stale E2B default Any, and a rollback puts it back', () => {
  const env = 'KARMAX_DOMAIN=example.test\nKARMAX_CLOUD_WORLD_PROVIDER=e2b\nPOSTGRES_PASSWORD=p\n';
  const healthy = update('2\n', '2\n', true, '', [], env);
  expect(healthy.status).toBe(0);
  expect(healthy.env).toBe(env.replace('=e2b', '=any'));
  const rolledBack = update('2\n', '2\n', false, '', [], env);
  expect(rolledBack.stderr).toContain('production was restored');
  expect(rolledBack.env).toBe(env);
  const chosen = 'KARMAX_CLOUD_WORLD_PROVIDER=hetzner\n';
  expect(update('2\n', '2\n', true, '', [], chosen).env).toBe(chosen);
});
it('rejects a malformed epoch before changing the deployment', () => {
  const result = update('2\n', 'not-an-epoch\n');
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('invalid data epoch');
  expect(result.head).toBe(result.previous);
  expect(result.operations).toBe('');
});

it('refuses a forward Git commit that would downgrade the data epoch', () => {
  const result = update('2\n', '1\n');
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('refusing data epoch downgrade');
  expect(result.head).toBe(result.previous);
  expect(result.operations).toBe('');
});

it('terminates a readiness probe whose server accepts the request but never replies', async () => {
  const expression = operator.split('wait_ready() {')[1]!.match(/node -e "([^"]+)"/)![1]!;
  let requested = false;
  const server = createServer(() => { requested = true; });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const child = spawn(process.execPath, ['-e', expression.replace('127.0.0.1:4505', `127.0.0.1:${port}`)], { stdio: 'ignore' });
  const watchdog = setTimeout(() => child.kill('SIGKILL'), 10_000);
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject); child.once('exit', resolve);
    });
    expect(requested).toBe(true);
    expect(code).toBe(1);
  } finally {
    clearTimeout(watchdog);
    child.kill();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it.each(['build', 'backup'])('keeps the previous deployment when candidate %s fails before startup', failure => {
  const result = update(undefined, '2\n', false, failure);
  expect(result.status).toBe(1);
  expect(result.head).toBe(result.previous);
  expect(result.operations).not.toContain('up -d');
  expect(result.operations).not.toContain('stop app');
});

// The vault binding (AU-27), the CVC split (AU-31) and the per-item usage
// records rewrite data the previous release cannot read. A readiness failure
// after that first boot must stop, not restart the previous image against it.
it('puts the one-way vault migration behind its own data epoch', () => {
  const epoch = Number(fs.readFileSync(new URL('../deploy/data-epoch', import.meta.url), 'utf8').trim());
  expect(epoch).toBeGreaterThanOrEqual(3);
  const readme = fs.readFileSync(new URL('../deploy/README.md', import.meta.url), 'utf8');
  expect(readme).toMatch(/Epoch 3[^]*vault[^]*one-way/);
  // The previous release reads only secrets.json: its way back is the backup.
  expect(readme).toContain('the only way back is the pre-update backup');
  expect(readme).not.toContain('entries.pre-v2');
});

// Moving the vault into the application database (wiki planned/host-local-state)
// retires the vault directory the epoch 4 release reads: rolling back to it
// would start on no secrets, or on a copy that missed every later write.
it('puts the vault\'s move into the database behind data epoch 5', () => {
  const epoch = Number(fs.readFileSync(new URL('../deploy/data-epoch', import.meta.url), 'utf8').trim());
  expect(epoch).toBeGreaterThanOrEqual(5);
  const readme = fs.readFileSync(new URL('../deploy/README.md', import.meta.url), 'utf8');
  expect(readme).toMatch(/Epoch 5[^]*application database[^]*pre-update backup/);
});

// #367 review item 4: automatic rollback cannot cross epoch 3, so a first
// boot that would refuse the vault key, stop on an unreadable entry or
// quarantine one is caught with the new image before the switch.
it('keeps the previous app serving when the vault preflight finds anything', () => {
  const result = update('2\n', '3\n', true, 'vault');
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('vault preflight');
  expect(result.stderr).toContain('--accept-vault-findings');
  const operations = result.operations.split('\n');
  const preflight = operations.findIndex(line => line.includes('vault-preflight'));
  expect(preflight).toBeGreaterThan(operations.findIndex(line => line === 'build --pull app'));
  expect(result.operations).not.toContain('up -d');
  expect(result.head).toBe(result.previous);
});

it('reads the vault flag after the revision too', () => {
  const result = update('2\n', '3\n', true, 'vault', ['--after', '--accept-vault-findings']);
  expect(result.status, result.stderr).toBe(0);
  expect(result.head).toBe(result.target);
  expect(update('2\n', '3\n', true, '', ['--after', '--no-such-flag']).stderr).toContain('unknown update option');
});

it('never proceeds past a finding the new release could not boot with', () => {
  const result = update('2\n', '3\n', true, 'vault-fatal', ['--accept-vault-findings']);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('could not boot');
  expect(result.stderr).not.toContain('--accept-vault-findings');
  expect(result.operations).not.toContain('up -d');
  expect(result.head).toBe(result.previous);
});

it('proceeds past the vault preflight only when told to', () => {
  const result = update('2\n', '3\n', true, 'vault', ['--accept-vault-findings']);
  expect(result.status, result.stderr).toBe(0);
  expect(result.head).toBe(result.target);
  expect(result.operations).toContain('vault-preflight');
});

// CI-8: a release that moves Caddy (to the host network, the app to a loopback
// port) is only deployed once a request crosses the edge again; otherwise the
// previous release, and its edge, come back.
it('rolls back a release after which the edge stops answering', () => {
  const result = update('2\n', '2\n', true, 'edge-breaks');
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('no longer answers through Caddy');
  expect(result.stderr).toContain('automatic rollback');
  expect(result.operations.match(/up -d/g)).toHaveLength(2);
  expect(result.operations).toContain('logs --tail=50 caddy');
  expect(result.head).toBe(result.previous);
});

it('deploys when the edge keeps answering', () => {
  const result = update('2\n', '2\n', true);
  expect(result.status, result.stderr).toBe(0);
  expect(result.head).toBe(result.target);
  expect(result.operations.match(/edge probe/g)!.length).toBeGreaterThanOrEqual(2);
});

it('does not gate a release on an edge that never answered (no certificate or DNS yet)', () => {
  const result = update('2\n', '2\n', true, 'edge-down');
  expect(result.status, result.stderr).toBe(0);
  expect(result.head).toBe(result.target);
  expect(result.operations.match(/edge probe/g)).toHaveLength(1);
});

it('leaves a healthy app running when only the edge breaks across data epochs', () => {
  const result = update('2\n', '3\n', true, 'edge-breaks');
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('app left running');
  expect(result.operations).not.toContain('stop app');
  expect(result.head).toBe(result.target);
});

// Build once, deploy everywhere: CI's image for the commit runs instead of a
// build here, and a rollback re-tags what ran before instead of rebuilding it.
const releaseImage = `ghcr.io/owner/karmax-app@sha256:${'d'.repeat(64)}`;
it('deploys the release image CI built for the commit instead of building the app', () => {
  const result = update('2\n', '2\n', true, '', ['--image', releaseImage]);
  expect(result.status, result.stderr).toBe(0);
  expect(result.images).toContain('docker tag sha256:running karmax-app:previous');
  expect(result.images).toContain(`docker tag ${releaseImage} karmax-app`);
  expect(result.operations).toContain('build postgresql caddy');
  expect(result.operations).not.toContain('build --pull app');
  // Checked before the switch: the replay check and backup ran the release image.
  expect(result.operations.indexOf('build postgresql caddy')).toBeLessThan(result.operations.indexOf('replay-check'));
  expect(result.releaseRecord).toBe(releaseImage);
  expect(result.head).toBe(result.target);
});
it('refuses a release image built from another commit before changing anything', () => {
  const result = update('2\n', '2\n', true, '', ['--image', releaseImage], '', 'e'.repeat(40));
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`was built from ${'e'.repeat(40)}, not`);
  expect(result.operations).toBe('');
  expect(result.head).toBe(result.previous);
  expect(update('2\n', '2\n', true, 'missing-image', ['--image', releaseImage]).stderr).toContain('could not be pulled');
  const tagged = update('2\n', '2\n', true, '', ['--image', 'ghcr.io/owner/karmax-app:latest']);
  expect(tagged.status).toBe(1);
  expect(tagged.stderr).toContain('named by its digest');
});
it('rolls a failed release image back to the image that ran, without rebuilding it', () => {
  const result = update('2\n', '2\n', false, '', ['--image', releaseImage]);
  expect(result.stderr).toContain('production was restored');
  expect(result.images).toContain('docker tag karmax-app:previous karmax-app');
  expect(result.operations).not.toMatch(/build (--pull )?app/);
  expect(result.releaseRecord).toBe('');
  expect(result.head).toBe(result.previous);
  // A gate that stops before the switch puts the running image's tag back too.
  const stopped = update('2\n', '2\n', true, 'backup', ['--image', releaseImage]);
  expect(stopped.stderr).toContain('could not be backed up');
  expect(stopped.images).toContain('docker tag karmax-app:previous karmax-app');
});
