/**
 * Two processes of one installation in different pid namespaces — an app
 * container draining beside its successor on the same data volume (wiki
 * planned/deploy-drain) — must judge each other by what the kernel shares
 * between them (a lock on an anchor file), never by pids or /proc/locks, which
 * each namespace sees only for itself. The "other container" here is a real
 * process in a new pid namespace (`unshare --pid`), as the same user.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import readline from 'node:readline';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { processStartTick } from '../src/util/processes.js';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-pid-ns-'));
fs.chmodSync(HOME, 0o755);
process.env.KARMAX_HOME = HOME;

// Root only to make the namespace; the process in it runs as this user, as both containers do.
const UNSHARE = ['-n', 'unshare', '--pid', '--fork', '--mount-proc', 'setpriv',
  `--reuid=${process.getuid?.()}`, `--regid=${process.getgid?.()}`, '--clear-groups'];
const canUnshare = process.platform === 'linux'
  && spawnSync('sudo', [...UNSHARE, 'true'], { stdio: 'ignore', timeout: 10_000 }).status === 0;
const withNamespaces = canUnshare ? describe : describe.skip;

let liveness: typeof import('../src/util/process-liveness.js');
let custody: typeof import('../src/agent/custody.js');
let work: typeof import('../src/agent/work-environment.js');

beforeAll(async () => {
  liveness = await import('../src/util/process-liveness.js');
  custody = await import('../src/agent/custody.js');
  work = await import('../src/agent/work-environment.js');
});
const children: ChildProcess[] = [];
const AGENTS = path.join(HOME, 'state', 'agents');
const LIVE = path.join(HOME, 'state', 'instances', 'live');
const CODEX_HOME = path.join(HOME, 'codex-home');
afterEach(async () => {
  for (const child of children.splice(0)) await stop(child);
  // Each test starts from a clean volume: a namespace's number is reused once
  // it is freed, so an earlier test's records could carry the next one's name.
  fs.rmSync(AGENTS, { recursive: true, force: true });
  fs.rmSync(CODEX_HOME, { recursive: true, force: true });
  liveness.resetProcessLivenessForTests();
});
afterAll(() => fs.rmSync(HOME, { recursive: true, force: true }));

const WORLD = 'task_other_container';

interface Other { child: ChildProcess; pid: number; ns: string; agentPid: number; record: string; profile: string }

/** A process in another pid namespace that does what a draining app's turn
 * does on the shared volume: pins a world, registers an agent it spawned, and
 * writes a Codex work profile. It reports what it did, once its agent record
 * is on the volume, and waits. */
async function otherContainer(): Promise<Other> {
  const src = (file: string) => JSON.stringify(new URL(`../src/${file}`, import.meta.url).href);
  const code = `
    import { spawn } from 'node:child_process';
    import fs from 'node:fs';
    import { SharedWorldCoordination } from ${src('world/shared-coordination.ts')};
    import { registerAgent } from ${src('agent/custody.ts')};
    import { codexWorkProfile } from ${src('agent/work-environment.ts')};
    import { pidNamespace } from ${src('util/process-liveness.ts')};
    const shared = new SharedWorldCoordination(${JSON.stringify(path.join(HOME, 'state', 'world-coordination'))});
    await shared.holdAccess(${JSON.stringify(WORLD)});
    const agent = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
    registerAgent({ pid: agent.pid, cmd: 'sleep', owner: process.pid, startedAt: Date.now() });
    // registerAgent never fails a turn over its record: make sure it is there before reporting.
    const record = agent.pid + '@' + pidNamespace() + '.json';
    const recordFile = ${JSON.stringify(AGENTS)} + '/' + record;
    for (let waited = 0; !fs.existsSync(recordFile); waited += 50) {
      if (waited >= 10_000) { console.error('no agent record at ' + recordFile); process.exit(3); }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    fs.mkdirSync(${JSON.stringify(CODEX_HOME)}, { recursive: true });
    codexWorkProfile({ profile: { provider: 'codex' }, secretEnv: { WORK_SECRET: 'x' },
      resolvedAuth: { configHome: ${JSON.stringify(CODEX_HOME)} } });
    const profile = fs.readdirSync(${JSON.stringify(CODEX_HOME)}).find((name) => name.startsWith('karmax-work-' + process.pid + '-'));
    console.log(JSON.stringify({ pid: process.pid, ns: pidNamespace(), agentPid: agent.pid, record, profile }));
    // Ends when the test closes its input: the test cannot signal a process sudo started.
    process.stdin.resume();
    process.stdin.on('end', () => process.exit(0));
  `;
  // sudo resets the environment: name what the process needs.
  const child = spawn('sudo', [...UNSHARE, 'env', `KARMAX_HOME=${HOME}`, `PATH=${process.env.PATH}`,
    process.execPath, '--import', 'tsx', '--input-type=module', '-e', code], { stdio: ['pipe', 'pipe', 'inherit'] });
  children.push(child);
  const line = await new Promise<string>((resolve, reject) => {
    readline.createInterface({ input: child.stdout! }).once('line', resolve);
    child.once('close', (status) => reject(new Error(`the other container exited (${status})`)));
  });
  return { child, ...JSON.parse(line) };
}

/** Run `code` once in a namespace of its own and return what it printed: a
 * sibling of `otherContainer`'s, as two containers are (an ancestor namespace
 * sees its descendants' processes and locks; siblings see none of each other's). */
async function inSiblingNamespace(code: string): Promise<string> {
  const child = spawn('sudo', [...UNSHARE, 'env', `KARMAX_HOME=${HOME}`, `PATH=${process.env.PATH}`,
    process.execPath, '--import', 'tsx', '--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => { out += chunk; });
  const [status] = await once(child, 'close');
  if (status !== 0) throw new Error(`the sibling exited ${status}`);
  return out.trim();
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, 'close');
  // It exits; as its namespace's init, it takes everything in the namespace with it.
  child.stdin!.end();
  await closed;
}

withNamespaces('processes of two pid namespaces on one data volume', () => {
  it('sees the other namespace\'s live owner by its anchor, and its death when it ends', async () => {
    const other = await otherContainer();
    expect(other.ns).not.toBe(liveness.pidNamespace());
    // Never probed yet: alive, the answer that takes nothing from a live process.
    expect(liveness.ownerAlive({ owner: other.pid, ownerNs: other.ns })).toBe(true);
    await liveness.probeForeignAnchors();
    // The pid means nothing here: by pid alone, the live owner would look dead or be a stranger.
    expect(liveness.ownerAlive({ owner: other.pid, ownerNs: other.ns })).toBe(true);
    expect(liveness.foreignProcessesLive()).toBe(true);
    await stop(other.child);
    await liveness.probeForeignAnchors();
    expect(liveness.ownerAlive({ owner: other.pid, ownerNs: other.ns })).toBe(false);
    expect(liveness.foreignProcessesLive()).toBe(false);
    // Its anchor was removed by the probe that found it free; it stays dead.
    expect(fs.readdirSync(LIVE).filter((name) => name.startsWith(`${other.ns}-`))).toEqual([]);
    expect(liveness.ownerAlive({ owner: other.pid, ownerNs: other.ns })).toBe(false);
  });

  // CEO review of PR 1/2: the anchor existed before its lock, so another
  // namespace's probe in that gap found it free and deleted it; the owner then
  // held a lock on an unlinked file and looked dead to everyone for good.
  it('never shows another namespace its anchor unlocked, even when it probes between create and lock', async () => {
    const us = { owner: process.pid, ownerNs: liveness.pidNamespace()!, ownerStart: processStartTick(process.pid)! };
    const judge = `
      import { ownerAlive, probeForeignAnchors } from ${JSON.stringify(new URL('../src/util/process-liveness.ts', import.meta.url).href)};
      await probeForeignAnchors();
      console.log(JSON.stringify({ alive: ownerAlive(${JSON.stringify(us)}) }));
      process.exit(0);`;
    let inGap: unknown;
    liveness.onAnchorCreatedForTests(() => {
      // Runs to completion here, between this process creating its anchor and locking it.
      const probe = spawnSync('sudo', [...UNSHARE, 'env', `KARMAX_HOME=${HOME}`, `PATH=${process.env.PATH}`,
        process.execPath, '--import', 'tsx', '--input-type=module', '-e', judge], { encoding: 'utf8', timeout: 60_000 });
      inGap = { ...JSON.parse(probe.stdout.trim()), files: fs.readdirSync(LIVE) };
    });
    expect(liveness.holdProcessAnchor(HOME)).toBe(true);
    const anchor = `${us.ownerNs}-${us.owner}-${us.ownerStart}.lock`;
    // In the gap there was nothing under the anchor's name to find free (its
    // temporary name is no anchor's), so nothing was removed.
    expect((inGap as { files: string[] }).files).not.toContain(anchor);
    // After: there, locked, and alive to another namespace.
    expect(fs.existsSync(path.join(LIVE, anchor))).toBe(true);
    expect(JSON.parse(await inSiblingNamespace(judge))).toEqual({ alive: true });
    expect(fs.existsSync(path.join(LIVE, anchor))).toBe(true);
  });

  it('says alive when the anchor directory cannot be read', async () => {
    const other = await otherContainer();
    await stop(other.child);
    fs.chmodSync(LIVE, 0o000);
    try {
      // Without a start tick the owner is found by listing the directory: unreadable, so alive.
      expect(liveness.ownerAlive({ owner: other.pid, ownerNs: other.ns })).toBe(true);
    } finally { fs.chmodSync(LIVE, 0o755); }
    await liveness.probeForeignAnchors();
    expect(liveness.ownerAlive({ owner: other.pid, ownerNs: other.ns })).toBe(false);
  });

  // CEO review of the follow-up PR: unsure must be busy here too, or a caller
  // (the trigger scheduler) runs work the draining app may still be doing.
  it('says another namespace uses the home when the anchor directory cannot be read', async () => {
    const other = await otherContainer();
    await stop(other.child);
    await liveness.probeForeignAnchors();
    expect(liveness.foreignProcessesLive()).toBe(false);
    fs.chmodSync(LIVE, 0o000);
    try { expect(liveness.foreignProcessesLive()).toBe(true); }
    finally { fs.chmodSync(LIVE, 0o755); }
    expect(liveness.foreignProcessesLive()).toBe(false);
    // A home whose anchor directory was never made has no other process.
    expect(liveness.foreignProcessesLive(fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-no-live-')))).toBe(false);
  });

  it('sees a world pinned in its own container, where /proc/locks hides it', async () => {
    const module = JSON.stringify(new URL('../src/world/shared-coordination.ts', import.meta.url).href);
    const answer = await inSiblingNamespace(`
      import fs from 'node:fs';
      import { SharedWorldCoordination } from ${module};
      const dir = ${JSON.stringify(path.join(HOME, 'state', 'world-coordination'))};
      const shared = new SharedWorldCoordination(dir);
      const release = await shared.holdAccess('task_own_container');
      // The lock's taker (a flock helper) has exited, so this namespace's /proc/locks does not list it.
      const listed = fs.readFileSync('/proc/locks', 'utf8').includes(':' + fs.statSync(shared.filename('task_own_container', 'access')).ino + ' ');
      const pinned = await new SharedWorldCoordination(dir).hasAccess('task_own_container');
      release();
      const after = await shared.hasAccess('task_own_container');
      console.log(JSON.stringify({ listed, pinned, after }));
      process.exit(0);
    `);
    // Before: hasAccess read /proc/locks and answered false, so a world in use could be parked.
    expect(JSON.parse(answer)).toEqual({ listed: false, pinned: true, after: false });
  });

  it('knows a world is pinned by a process this namespace\'s /proc/locks cannot see', async () => {
    await otherContainer();
    const module = JSON.stringify(new URL('../src/world/shared-coordination.ts', import.meta.url).href);
    const answer = await inSiblingNamespace(`
      import { SharedWorldCoordination } from ${module};
      const shared = new SharedWorldCoordination(${JSON.stringify(path.join(HOME, 'state', 'world-coordination'))});
      console.log(JSON.stringify({ pinned: await shared.hasAccess(${JSON.stringify(WORLD)}), idle: await shared.hasAccess('task_nobody_uses') }));
      process.exit(0);
    `);
    // Before: /proc/locks hid the pin, and the world looked idle — free to park under the other's turn.
    expect(JSON.parse(answer)).toEqual({ pinned: true, idle: false });
  });

  it('leaves the other namespace\'s agent records and work profiles alone while it lives, and clears them after', async () => {
    const other = await otherContainer();
    // Only this child's own record: <agent pid>@<its namespace>.
    const recorded = () => fs.existsSync(path.join(AGENTS, other.record));
    expect(other.record).toBe(`${other.agentPid}@${other.ns}.json`);
    expect(recorded()).toBe(true);
    expect(other.profile).toMatch(new RegExp(`-n${other.ns}-`));

    await liveness.probeForeignAnchors();
    const reaped = custody.reapOrphans();
    expect(reaped.skipped).toBeGreaterThanOrEqual(1);
    expect(recorded()).toBe(true);
    expect(work.sweepCodexWorkProfiles(CODEX_HOME)).toBe(0);
    expect(fs.existsSync(path.join(CODEX_HOME, other.profile))).toBe(true);

    await stop(other.child);
    await liveness.probeForeignAnchors();
    const after = custody.reapOrphans();
    // Cleared without a signal: the other namespace's pids name nothing here.
    expect(after.reaped).toBe(0);
    expect(recorded()).toBe(false);
    expect(work.sweepCodexWorkProfiles(CODEX_HOME)).toBe(1);
    expect(fs.existsSync(path.join(CODEX_HOME, other.profile))).toBe(false);
  });

  // CEO review of PR 1/2: the reaper believed a record's content over its name,
  // so a record of another namespace that named no namespace inside (written
  // without an anchor, or half-written) was judged by a pid of this one.
  it('judges another namespace\'s record by the namespace in its name, and never deletes one it cannot read', async () => {
    const other = await otherContainer();
    const unnamed = path.join(AGENTS, `5151@${other.ns}.json`);
    const half = path.join(AGENTS, `5152@${other.ns}.json`);
    fs.writeFileSync(unnamed, JSON.stringify({ pid: 5151, cmd: 'sleep', owner: other.pid, startedAt: Date.now() }));
    fs.writeFileSync(half, '{"pid": 5152, "cmd": "sl');
    await liveness.probeForeignAnchors();
    custody.reapOrphans();
    expect([fs.existsSync(unnamed), fs.existsSync(half)]).toEqual([true, true]);
    await stop(other.child);
    await liveness.probeForeignAnchors();
    custody.reapOrphans();
    // Its owner is gone: the readable record goes; the unreadable one is never this namespace's to delete.
    expect([fs.existsSync(unnamed), fs.existsSync(half)]).toEqual([false, true]);
  });

  it('keeps two namespaces\' records of the same pid apart', () => {
    const pid = 4242;
    const elsewhere = path.join(AGENTS, `${pid}@1.json`);
    fs.mkdirSync(path.dirname(elsewhere), { recursive: true });
    fs.writeFileSync(elsewhere, JSON.stringify({ pid, cmd: 'sleep', owner: 7, ownerNs: '1', ownerStart: '1', startedAt: Date.now(),
      custodyId: crypto.randomUUID(), taskId: 't' }));
    custody.registerAgent({ pid, cmd: 'sleep', owner: process.pid, startedAt: Date.now(), taskId: 't' });
    custody.unregisterAgent(pid);
    // Ours was removed; theirs, of the same number, was never touched by our register or unregister.
    expect(JSON.parse(fs.readFileSync(elsewhere, 'utf8')).owner).toBe(7);
    fs.rmSync(elsewhere);
  });
});
