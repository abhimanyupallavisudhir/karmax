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
}

/** Run `call` (shell) with the operator's functions and these stubs; returns what Docker was asked. */
function run(call: string, install: Installation = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-drain-script-')); roots.push(root);
  fs.mkdirSync(path.join(root, 'deploy'));
  fs.writeFileSync(path.join(root, 'deploy/.turnkey.env'), install.minutes ? `KARMAX_DEPLOY_DRAIN_MINUTES=${install.minutes}\n` : '');
  const script = operator.slice(0, operator.indexOf('\nusage() {')) + `
log() { printf '%s\\n' "$*" >> "$ROOT_DIR/calls"; }
renamed=''
dc() {
  log "dc $*"
  case "$*" in
    "ps -q app") [ -n "$renamed" ] && printf 'old\\nnew\\n' || printf 'old\\n' ;;
    "config --services") printf 'postgresql\\ntemporal\\napp\\ncaddy\\n' ;;
  esac
}
docker() {
  log "docker $*"
  case "$*" in
    "ps -aq --filter name=^/karmax-app-draining$") ${install.earlier ? 'echo earlier' : ':'} ;;
    "ps -q --filter name=^/karmax-app-draining$") [ -n "$renamed" ] && echo old ;;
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
  expect(result.calls).toMatch(/dc up -d --remove-orphans postgresql temporal\ndc up -d --no-deps --no-recreate --scale app=2 app\ndc up -d --no-deps caddy/);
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
