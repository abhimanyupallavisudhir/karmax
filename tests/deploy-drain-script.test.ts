/**
 * deploy/karmax's side of the deploy drain (wiki planned/deploy-drain): when it
 * asks the running app to drain, when it does not, and that every way a drain
 * can fail ends in today's stop rather than a blocked release. Docker and
 * Compose are stubs that answer as a running installation would; the real
 * stack runs in scripts/rehearse-upgrade.sh.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, expect, it } from 'vitest';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
const operator = fs.readFileSync(new URL('../deploy/karmax', import.meta.url), 'utf8');
// The liveness rules this release's image ships (deploy/Dockerfile), pinned to LIVENESS_PROTOCOL by tests/process-anchor.test.ts.
const shipped = /^LABEL io\.tavya\.liveness="(\d+)"$/m.exec(fs.readFileSync(new URL('../deploy/Dockerfile', import.meta.url), 'utf8'))?.[1] ?? '';
const git = (cwd: string, ...args: string[]) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).stdout.trim();

interface Installation {
  /** KARMAX_DEPLOY_DRAIN_MINUTES in .turnkey.env (unset: off). */
  minutes?: string;
  /** What the app uses, as `docker stats` says it. */
  use?: string;
  /** Its cap, in bytes. */
  cap?: number;
  /** The host's available memory, MiB. */
  available?: number;
  /** How the app answers a drain request: it drains, predates draining (no control directory), refuses, or never answers. */
  app?: 'drains' | 'predates' | 'refuses' | 'silent';
  /** `docker update --memory` fails. */
  updateFails?: boolean;
  /** An earlier drainer: running or exited. */
  earlier?: 'running' | 'exited';
  /** What Compose would run now, against the running app: the same configuration and image (default), another configuration (.turnkey.env edited), another image. */
  wanted?: 'same' | 'config' | 'image';
  /** A drainer from an earlier update still finishing its turns. */
  draining?: boolean;
  /** The running app image's revision is one this checkout knows (default), or not. */
  knownRevision?: boolean;
  /** The liveness rules (io.tavya.liveness) of the running app and of the new image; '' when unlabelled. */
  oldLiveness?: string;
  newLiveness?: string;
}

/** Run `call` (shell) with the operator's functions and these stubs; returns what Docker was asked. */
function run(call: string, install: Installation = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-drain-script-')); roots.push(root);
  fs.mkdirSync(path.join(root, 'deploy'));
  fs.writeFileSync(path.join(root, 'deploy/.turnkey.env'), install.minutes ? `KARMAX_DEPLOY_DRAIN_MINUTES=${install.minutes}\n` : '');
  // The checkout: the running release's commit, data epoch 6.
  fs.writeFileSync(path.join(root, 'deploy/data-epoch'), '6\n');
  git(root, 'init', '-q'); git(root, 'add', 'deploy/data-epoch');
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'release');
  const revision = install.knownRevision === false ? 'f'.repeat(40) : git(root, 'rev-parse', 'HEAD');
  const wanted = install.wanted ?? 'same';
  const script = operator.slice(0, operator.indexOf('\nusage() {')) + `
log() { printf '%s\\n' "$*" >> "$ROOT_DIR/calls"; }
renamed=''
dc() {
  log "dc $*"
  case "$*" in
    "ps -q app") [ -n "$renamed" ] && printf 'old\\nnew\\n' || printf '${install.draining ? 'drainer\\n' : ''}old\\n' ;;
    "config --services") printf 'postgresql\\ntemporal\\napp\\ncaddy\\n' ;;
    "config --hash app") echo 'app ${wanted === 'config' ? 'edited' : 'running'}' ;;
  esac
}
docker() {
  log "docker $*"
  case "$*" in
    "ps -aq --filter name=^/karmax-app-draining$") ${install.earlier ? 'echo earlier' : install.draining ? 'echo drainer' : ':'} ;;
    "inspect -f {{.State.Running}} drainer") echo true ;;
    "ps -q --filter name=^/karmax-app-draining$") [ -n "$renamed" ] && echo old; ${install.draining ? 'echo drainer' : ':'} ;;
    "inspect -f {{.Name}} drainer") echo /karmax-app-draining ;;
    "inspect -f {{index .Config.Labels \\"com.docker.compose.config-hash\\"}} old") echo running ;;
    "inspect -f {{index .Config.Labels \\"org.opencontainers.image.revision\\"}} old") echo ${revision} ;;
    "inspect -f {{.Image}} old") echo sha256:running ;;
    "inspect -f {{index .Config.Labels \\"io.tavya.liveness\\"}} old") echo ${install.oldLiveness ?? shipped} ;;
    "inspect -f {{index .Config.Labels \\"io.tavya.liveness\\"}} karmax-app") echo ${install.newLiveness ?? shipped} ;;
    "image inspect -f {{.Id}} karmax-app") echo sha256:${wanted === 'image' ? 'built' : 'running'} ;;
    "inspect -f {{.State.Running}} earlier") echo ${install.earlier === 'running' ? 'true' : 'false'} ;;
    "inspect -f {{.Name}} old") [ -n "$renamed" ] && echo /karmax-app-draining || echo /karmax-app-1 ;;
    "inspect -f {{.Name}} new") echo /karmax-app-3 ;;
    "inspect -f {{.HostConfig.Memory}} old") echo ${install.cap ?? 7516192768} ;;
    "stats --no-stream --format {{.MemUsage}} old") echo '${install.use ?? '2.25GiB'} / 7GiB' ;;
    "exec -u 0 old sh -c"*) case "${install.app ?? 'drains'}" in predates) return 3 ;; esac ;;
    "exec old sh -c"*) case "${install.app ?? 'drains'}" in drains) echo '{"phase":"draining","inFlight":2}' ;; refuses) echo '{"phase":"refused"}' ;; esac ;;
    "update --memory"*) ${install.updateFails ? 'return 1' : ':'} ;;
    "rename old karmax-app-draining") renamed=1 ;;
  esac
}
host_available_mb() { echo ${install.available ?? 11254}; }
sleep() { :; }
${call}
printf 'DRAINER=%s\\n' "\${DRAINER:-}" >> "$ROOT_DIR/calls"
`;
  const file = path.join(root, 'deploy/fixture'); fs.writeFileSync(file, script);
  const result = spawnSync('sh', [file], { cwd: root, encoding: 'utf8' });
  const calls = fs.existsSync(path.join(root, 'calls')) ? fs.readFileSync(path.join(root, 'calls'), 'utf8') : '';
  return { ...result, calls, drainer: /DRAINER=(.*)/.exec(calls)?.[1] ?? '' };
}

it('does not drain unless the switch is on', () => {
  const off = run('start_drain 6 6');
  expect(off.drainer).toBe('');
  expect(off.calls).not.toContain('docker exec');
});

it('drains a running app that acknowledges, sets it aside and caps its memory at its use and half again', () => {
  const result = run('start_drain 6 6', { minutes: '30' });
  expect(result.drainer).toBe('old');
  expect(result.calls).toContain('docker exec -u 0 old sh -c');
  expect(result.calls).toContain('docker update --restart=no old');
  expect(result.calls).toContain('docker rename old karmax-app-draining');
  // 2.25 GiB = 2304 MiB in use: max(× 1.5, + 512 MiB) = 3456 MiB, under its 7 GiB cap.
  expect(result.calls).toContain('docker update --memory 3456m --memory-swap 3456m old');
  expect(result.stdout).toContain('drains its running turns for up to 30 min');
});

it('never caps a small drainer below what it uses plus 512 MiB, nor raises a cap', () => {
  expect(run('start_drain 6 6', { minutes: '30', use: '600MiB' }).calls).toContain('docker update --memory 1112m');
  const tight = run('start_drain 6 6', { minutes: '30', use: '2.25GiB', cap: 3 * 1024 ** 3 });
  expect(tight.drainer).toBe('old');
  expect(tight.calls).not.toContain('docker update --memory');
});

it('keeps draining when its memory cap cannot be lowered', () => {
  const result = run('start_drain 6 6', { minutes: '30', updateFails: true });
  expect(result.drainer).toBe('old');
  expect(result.stdout).toContain("Could not lower the draining release's memory cap");
});

for (const [name, install, said] of [
  ['the data epoch changes', { minutes: '30' }, 'No drain across data epochs 6 -> 7'],
  ['memory is short', { minutes: '30', available: 3000 }, 'No drain: 3000 MiB free'],
  ['the app predates draining', { minutes: '30', app: 'predates' }, 'predates draining'],
  ['the app refuses (another drains)', { minutes: '30', app: 'refuses' }, 'did not drain (refused)'],
  ['the app never answers', { minutes: '30', app: 'silent' }, 'did not drain (no answer)'],
] as const) it(`stops the app as before when ${name}`, () => {
  const result = run(`start_drain 6 ${name === 'the data epoch changes' ? 7 : 6}`, install as Installation);
  expect(result.drainer).toBe('');
  expect(result.stdout).toContain(said);
  expect(result.calls).not.toContain('docker rename');
});

it('starts the new release beside the drainer, then hands off and takes the usual name', () => {
  const result = run('start_drain 6 6 && up_beside_drainer && hand_off', { minutes: '30' });
  expect(result.calls).toMatch(/dc up -d --no-build --remove-orphans postgresql temporal\ndc up -d --no-build --no-deps --no-recreate --scale app=2 app\ndc up -d --no-build --no-deps caddy/);
  expect(result.calls).toMatch(/docker exec -u 0 old sh -c [\s\S]* sh handoff \{\}/);
  expect(result.calls).toContain('docker rename new karmax-app-1');
});

it('ends an earlier drain at the next update, and removes a finished one', () => {
  expect(run('end_earlier_drains', { earlier: 'running' }).calls).toMatch(/docker stop -t 60 earlier\ndocker rm -f earlier/);
  const finished = run('end_earlier_drains', { earlier: 'exited' }).calls;
  expect(finished).not.toContain('docker stop');
  expect(finished).toContain('docker rm -f earlier');
});

it('ends the drain at once when the release fails', () => {
  const result = run('start_drain 6 6 && end_drain_now', { minutes: '30' });
  expect(result.calls).toMatch(/docker stop -t 60 old\ndocker rm -f old/);
  expect(result.drainer).toBe('');
});

// ── Every replacement of the app drains, not only a release's (2026-12-18: `karmax up` after
// KARMAX_DERIVER=on in .turnkey.env recreated the app on the same image and restarted 5 turns).

/** `karmax up` as an operator runs it on a configured instance, the image already built. */
const up = `need_docker() { :; }; configure() { :; }; preview_tls_ready() { :; }; recorded_release_image() { return 1; }
build_images() { log build_images; }; wait_ready() { log wait_ready; }; wait_edge_serving() { :; }; print_finish() { :; }
cmd_up`;

it('drains the app when `karmax up` replaces it for an edited .turnkey.env, on the same image', () => {
  const result = run(up, { minutes: '30', wanted: 'config' });
  expect(result.status, result.stderr).toBe(0);
  expect(result.drainer).toBe('old');
  expect(result.calls).toContain('docker rename old karmax-app-draining');
  // The new app starts beside the drainer, then people are handed over to it.
  expect(result.calls).toMatch(/dc up -d --no-build --no-deps --no-recreate --scale app=2 app\ndc up -d --no-build --no-deps caddy\nwait_ready/);
  expect(result.calls).toMatch(/wait_ready[\s\S]*sh handoff \{\}/);
  expect(result.calls).not.toContain('dc up -d --no-build --remove-orphans\n');
});

// An edge command or seal-secrets changes only the app's settings: it restarts the app alone, as before
// the drain (`dc up app`), and nothing else whose configuration may have drifted.
it('restarts the app alone for a command that changed only its settings, draining it beside the rest', () => {
  const drained = run('up_stack --app', { minutes: '30', wanted: 'config' });
  expect(drained.drainer).toBe('old');
  expect(drained.calls).toContain('dc up -d --no-build --no-deps --no-recreate --scale app=2 app');
  expect(drained.calls).not.toMatch(/dc up [^\n]*(postgresql|temporal|caddy|--remove-orphans)/);
  const off = run('up_stack --app', { wanted: 'config' });
  expect(off.drainer).toBe('');
  expect(off.calls).toMatch(/dc up -d --no-build app\n?$/m);
  expect(off.calls).not.toMatch(/dc up [^\n]*(postgresql|temporal|caddy|--remove-orphans)/);
});

it('never builds while it replaces the app: `up` and `update` build first', () => {
  for (const fn of ['up_stack', 'up_beside_drainer']) {
    const body = operator.slice(operator.indexOf(`\n${fn}() {`), operator.indexOf('\n}\n', operator.indexOf(`\n${fn}() {`)));
    const ups = body.split('\n').filter((line) => /\bdc up\b/.test(line.replace(/#.*/, '')));
    expect(ups.length, fn).toBeGreaterThan(0);
    for (const line of ups) expect(line, fn).toContain('--no-build');
  }
});

it('drains the app when `karmax up` replaces it for a new image', () => {
  expect(run(up, { minutes: '30', wanted: 'image' }).drainer).toBe('old');
});

it('leaves an unchanged app alone: `karmax up` neither drains nor restarts it', () => {
  const result = run(up, { minutes: '30' });
  expect(result.status, result.stderr).toBe(0);
  expect(result.drainer).toBe('');
  expect(result.calls).not.toContain('docker exec');
  expect(result.calls).toContain('dc up -d --no-build --remove-orphans\n');
});

it('drains the app at `restart`, which replaces it although nothing Compose sees changed', () => {
  const result = run(`need_docker() { :; }; require_sealed_secrets_open() { :; }; wait_ready() { log wait_ready; }
touch "$ENV_FILE"; cmd_restart`, { minutes: '30' });
  expect(result.status, result.stderr).toBe(0);
  expect(result.drainer).toBe('old');
  expect(result.calls).toMatch(/dc up -d --no-build --no-deps --no-recreate --scale app=2 app\ndc up -d --no-build --no-deps caddy\nwait_ready/);
  // Switch off: today's restart, said so.
  const off = run(`need_docker() { :; }; require_sealed_secrets_open() { :; }; wait_ready() { :; }; touch "$ENV_FILE"; cmd_restart`);
  expect(off.stdout).toContain('No drain (KARMAX_DEPLOY_DRAIN_MINUTES is off)');
  expect(off.calls).toContain('dc up -d --force-recreate --no-build app');
  // Another service restarts in place, as before; `restart app` is the app's drain.
  const deriver = run(`need_docker() { :; }; touch "$ENV_FILE"; cmd_restart deriver`, { minutes: '30' });
  expect(deriver.status, deriver.stderr).toBe(0);
  expect(deriver.drainer).toBe('');
  expect(deriver.calls).toContain('dc restart deriver');
  expect(deriver.calls).not.toContain('dc up');
  const app = run(`need_docker() { :; }; require_sealed_secrets_open() { :; }; wait_ready() { :; }
touch "$ENV_FILE"; cmd_restart app`, { minutes: '30' });
  expect(app.drainer).toBe('old');
});

it('keeps an earlier drainer finishing its turns when `up` leaves the app as it is', () => {
  const result = run(up, { minutes: '30', draining: true });
  expect(result.calls).not.toContain('docker stop');
  expect(result.calls).toContain('dc up -d --no-build --no-deps --no-recreate --scale app=2 app');
  expect(result.calls).not.toContain('dc up -d --no-build --remove-orphans\n');
});

it('says the running turns stop when `up` replaces the app with the switch off', () => {
  const result = run(up, { wanted: 'config' });
  expect(result.drainer).toBe('');
  expect(result.stdout).toContain('No drain (KARMAX_DEPLOY_DRAIN_MINUTES is off)');
  expect(result.calls).toContain('dc up -d --no-build --remove-orphans\n');
});

it('does not drain into an app whose release this checkout does not know (its data epoch is unknown)', () => {
  const result = run(up, { minutes: '30', wanted: 'config', knownRevision: false });
  expect(result.drainer).toBe('');
  expect(result.stdout).toContain("the running release's data epoch is unknown");
});

// CEO review of PR 1/2: a release from before PR 1/2 judges a pid as if every
// process were in its own namespace, and would take the other's records for
// orphans (and the other its own). No drain unless both follow the same rules.
it('drains only between releases that judge each other\'s processes alike', () => {
  // An image with no label (a release from before PR 1/2) is a mismatch, even beside another without one.
  // The value this release ships. The PR 2/2 description names it (io.tavya.liveness="1"): change both together.
  expect(shipped).toBe('1');
  const next = String(Number(shipped) + 1);
  for (const [oldLiveness, newLiveness] of [['', shipped], [shipped, ''], ['', ''], [shipped, next]] as const) {
    const result = run(up, { minutes: '30', wanted: 'image', oldLiveness, newLiveness });
    expect(result.drainer).toBe('');
    expect(result.calls).not.toContain('docker exec -u 0 old');
    // Stopped as before: compose recreates the app in place, no second app beside it.
    expect(result.calls).toContain('dc up -d --no-build --remove-orphans\n');
    expect(result.calls).not.toContain('--scale app=2');
    expect(result.stdout).toContain(`liveness rules ${oldLiveness || 'none'} -> ${newLiveness || 'none'}`);
  }
  // The same shipped label on both sides drains.
  expect(run(up, { minutes: '30', wanted: 'image', oldLiveness: shipped, newLiveness: shipped }).drainer).toBe('old');
});

it('replaces the app only through up_stack, apart from the stops that must not drain', () => {
  // Where each `dc up` / `dc stop` / `dc restart` / `dc down` is, by function.
  const found: Record<string, number> = {};
  let fn = '';
  for (const line of operator.split('\n')) {
    const start = /^([a-z_]+)\(\) \{/.exec(line);
    if (start) fn = start[1]!;
    const calls = line.replace(/#.*/, '').match(/\bdc (up|stop|restart|down)\b/g) ?? [];
    for (const call of calls) found[`${fn}: ${call}`] = (found[`${fn}: ${call}`] ?? 0) + 1;
  }
  expect(found).toEqual({
    // The one path that may replace the app, draining it.
    'up_stack: dc up': 3, 'up_beside_drainer: dc up': 3,
    // A failed update's drain has ended: back to the previous release, or stopped across data epochs.
    'cmd_update: dc up': 1, 'cmd_update: dc stop': 1,
    // A restore replaces the data under the app: everything stops first.
    'cmd_restore: dc up': 3, 'cmd_restore: dc down': 1,
    // A drainer would create vault keys under the key being retired: the app must stop.
    'cmd_rotate_vault_key: dc up': 3, 'cmd_rotate_vault_key: dc stop': 1,
    // Back on the plain secrets after a failed seal, beside the drainer if there is one.
    'cmd_seal_secrets: dc up': 1,
    // `restart SERVICE` for another service restarts it in place; the app goes through up_stack.
    'cmd_restart: dc restart': 1,
    // `down` (in the command switch after usage) stops everything, as asked.
    'usage: dc down': 1,
  });
});

// A backup copies the snapshot the live app wrote: with a drainer beside it, `compose cp app:` could
// copy from the drainer (the lower container number), which never wrote it.
it('copies a backup from the live app, never the drainer', () => {
  const beside = run('app_cp /tmp/snapshot "$ROOT_DIR/out"', { draining: true });
  expect(beside.calls).toContain('docker cp old:/tmp/snapshot');
  expect(beside.calls).not.toContain('dc cp');
  expect(run('app_cp /tmp/snapshot "$ROOT_DIR/out"').calls).toContain('dc cp app:/tmp/snapshot');
  // Every copy out of the app goes through app_cp.
  expect(operator.match(/\bdc cp "app:/g)).toHaveLength(1);
});

// Only the drainer left (the new app died): the copy and the exec fail, never exit the script, so
// cmd_backup_candidate's `if ! app_cp …` removes the partial backup.
it('fails a copy or exec with no live app, so the caller cleans up', () => {
  const alone = run(`live_app_id() { return 1; }
if app_cp /tmp/snapshot "$ROOT_DIR/out"; then log copied; else log "cp failed $?"; fi
app_exec rm -rf /tmp/snapshot || log "exec failed $?"
log cleaned up`, { draining: true });
  expect(alone.status).toBe(0);
  expect(alone.calls).toContain('cp failed 1');
  expect(alone.calls).toContain('exec failed 1');
  expect(alone.calls).toContain('cleaned up');
  expect(alone.calls).not.toContain('docker cp');
  expect(alone.stderr).toContain('the app is not running');
});
