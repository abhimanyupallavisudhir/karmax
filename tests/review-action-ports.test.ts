import { spawn, execFile, execFileSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReviewActionRunner, addressInUseNote } from '../src/gateway/review-actions.js';
import { reclaimPorts } from '../src/world/reclaim-ports.js';
import { SecretScrubber } from '../src/agent/activity.js';
import { loopbackPort, loopbackPorts, publicAddress } from '../src/domain/loopback.js';
import { serverActionWarnings } from '../src/agent/review-info.js';
import type { ExecutionRecord } from '../src/domain/types.js';

// Task 364: the agent verified its landing-page server on :4173 and left it
// running. "Live preview" then started a second copy, which died with
// EADDRINUSE; its preview lease was revoked and the tab showed a TLS error.
//
// xatra #18 (2026-12-23, an Agent37 VM): the owner clicked "Preview India
// Atlas with audio" five times; every click after the first died with
// "OSError: [Errno 98] Address already in use". The first click's server still
// ran, tavya started a second copy beside it, and the port reclaim never ran:
// a secret delivered to the task held "127.0.0.1", so the stored action's
// openUrl read `http://[redacted]:8765/india.html` and named no port.

type Proc = { kill: ReturnType<typeof vi.fn>; exit: (code: number | null) => void; output: (data: string) => void };

function fakeRunner(kind: string, remote: boolean, opts: {
  reclaim?: () => Promise<{ code: number; stdout: string; stderr: string }>;
  executions?: ExecutionRecord[];
} = {}) {
  const calls: string[] = [];
  const frames: { id: string; data: string; stream?: string }[] = [];
  const executions = new Map<string, ExecutionRecord>((opts.executions ?? []).map((e) => [e.id, e]));
  const procs: Proc[] = [];
  const world = {
    exec: vi.fn(async (cmd: string, args: string[]) => {
      calls.push(`exec ${cmd} ${args.slice(4).join(' ')}`);
      return opts.reclaim ? opts.reclaim() : { code: 0, stderr: '', stdout: '4173 2414 node scripts/preview-landing.mjs\n' };
    }),
    startProcess: vi.fn(async () => {
      calls.push('start');
      const outputs = new Set<(data: string) => void>();
      const exits = new Set<(code: number | null) => void>();
      const proc: Proc = {
        exit: (code) => { for (const listener of exits) listener(code); exits.clear(); },
        output: (data) => { for (const listener of outputs) listener(data); },
        kill: vi.fn(async () => { setTimeout(() => proc.exit(143), 5); }),
      };
      procs.push(proc);
      return {
        onOutput: (listener: (data: string) => void) => { outputs.add(listener); return () => outputs.delete(listener); },
        onExit: (listener: (code: number | null) => void) => { exits.add(listener); return () => exits.delete(listener); },
        kill: proc.kill,
      };
    }),
  };
  const store = {
    getTask: async () => ({ projectId: 'project' }), getProject: async () => ({ id: 'project', organizationId: 'org' }),
    createExecution: async (input: any) => {
      executions.set(input.id, { ...input, state: 'starting', startedAt: Date.now(), heartbeatAt: Date.now() });
    },
    setExecutionRunning: async (id: string) => { const e = executions.get(id); if (e) e.state = 'running'; },
    finishExecution: async (id: string, exitCode: number | null, state?: ExecutionRecord['state']) => {
      const e = executions.get(id);
      if (e && ['starting', 'running', 'stop-requested'].includes(e.state)) Object.assign(e, { exitCode, state: state ?? (exitCode === 0 ? 'succeeded' : 'failed') });
    },
    requestExecutionStop: async (id: string) => {
      const e = executions.get(id);
      if (!e || !['starting', 'running'].includes(e.state)) return false;
      e.state = 'stop-requested';
      return true;
    },
    listExecutions: async (taskId: string) => [...executions.values()].filter((e) => e.taskId === taskId).reverse(),
    appendExecutionFrame: async (id: string, data: string, stream?: string) => { frames.push({ id, data, stream }); },
    createPreviewLease: async (lease: any) => lease, revokePreviewLease: async () => undefined,
    heartbeatExecution: async () => {}, execution: async (id: string) => executions.get(id),
  };
  const worlds = { get: () => ({ capabilities: { remote } }), open: async () => world };
  const runner = new ReviewActionRunner(worlds as any, store as any);
  const start = (server: boolean, openUrls = ['http://localhost:4173/']) => runner.start({ taskId: 'task',
    world: { id: 'world', kind } as any, label: 'Live preview', command: 'npm run preview:landing', server, openUrls });
  const system = (id?: string) => frames.filter((f) => f.stream === 'system' && (!id || f.id === id)).map((f) => f.data).join('');
  return { calls, frames, world, runner, start, executions, procs, system };
}

describe('review server ports', () => {
  it('stops a stale listener on its declared port before starting in an isolated world', async () => {
    const { calls, frames, runner, start } = fakeRunner('e2b', true);
    try {
      const rec = await start(true);
      expect(calls).toEqual(['exec sh 4173', 'start']);
      const notice = 'Stopped an earlier process on port 4173: node scripts/preview-landing.mjs\n';
      expect(frames).toEqual([{ id: rec.procId, data: notice, stream: 'system' }]);
      expect(rec.output).toBe(notice);
    } finally { await runner.stopAll(); }
  });

  it('never stops processes for one-shot commands or on a host shared with other work', async () => {
    for (const [kind, remote, server] of [['e2b', true, false], ['worktree', false, true]] as const) {
      const { calls, runner, start } = fakeRunner(kind, remote);
      try {
        await start(server);
        expect(calls).toEqual(['start']);
      } finally { await runner.stopAll(); }
    }
  });

  it('restarts a server action whose earlier run still runs (xatra #18)', async () => {
    const { runner, start, executions, procs, system } = fakeRunner('agent37', true, { reclaim: async () => ({ code: 0, stdout: '', stderr: '' }) });
    try {
      const first = await start(true);
      const second = await start(true);
      expect(procs).toHaveLength(2);
      expect(procs[0]!.kill).toHaveBeenCalledWith('SIGTERM');
      expect(executions.get(first.procId)?.state).toBe('cancelled');
      expect(system(first.procId)).toBe('Stopped: this action was started again.\n');
      expect(system(second.procId)).toBe('Stopped the earlier run of this action.\n');
      expect(executions.get(second.procId)?.state).toBe('running');
      expect(procs[1]!.kill).not.toHaveBeenCalled();
    } finally { await runner.stopAll(); }
  });

  it('restarts even when the action names no port, and a double click starts one server', async () => {
    const { runner, start, procs, calls } = fakeRunner('agent37', true);
    try {
      await start(true, []);
      const [a, b] = await Promise.all([start(true, []), start(true, [])]);
      expect(a.procId).toBe(b.procId);
      expect(procs).toHaveLength(2);
      expect(procs[0]!.kill).toHaveBeenCalled();
      expect(calls.filter((call) => call.startsWith('exec'))).toEqual([]);
    } finally { await runner.stopAll(); }
  });

  it('marks a run whose gateway is gone as lost and frees its port by reclaim', async () => {
    const orphan: ExecutionRecord = { id: 'execution_old', organizationId: 'org', projectId: 'project', taskId: 'task',
      worldId: 'world', generation: 1, kind: 'review-action', label: 'Live preview', server: true, openUrls: [],
      state: 'running', startedAt: Date.now() - 600_000, heartbeatAt: Date.now() - 300_000 };
    const { runner, start, executions, calls, system } = fakeRunner('agent37', true, { executions: [orphan] });
    try {
      const rec = await start(true);
      expect(executions.get('execution_old')?.state).toBe('lost');
      expect(calls).toEqual(['exec sh 4173', 'start']);
      expect(system(rec.procId)).toBe('Stopped the earlier run of this action.\n'
        + 'Stopped an earlier process on port 4173: node scripts/preview-landing.mjs\n');
    } finally { await runner.stopAll(); }
  });

  it('says when the reclaim itself failed instead of swallowing it, and still starts', async () => {
    const { runner, start, system, calls } = fakeRunner('agent37', true, { reclaim: async () => { throw new Error('SSH channel closed'); } });
    try {
      const rec = await start(true);
      expect(system(rec.procId)).toBe('Could not free port 4173: SSH channel closed\n');
      expect(calls.at(-1)).toBe('start');
    } finally { await runner.stopAll(); }
    const failing = fakeRunner('e2b', true, { reclaim: async () => ({ code: 1, stdout: '', stderr: 'sh: 1: awk: not found\n' }) });
    try {
      const rec = await failing.start(true);
      expect(failing.system(rec.procId)).toBe('Could not free port 4173: sh: 1: awk: not found\n');
    } finally { await failing.runner.stopAll(); }
  });

  it('names a port it could not free in one plain line, and adds no second one when the server then fails', async () => {
    const { runner, start, system, procs, frames } = fakeRunner('agent37', true,
      { reclaim: async () => ({ code: 0, stdout: '4173 99 python3 -m http.server\nbusy 4173 99 python3 -m http.server\nbusy 8080 -\n', stderr: '' }) });
    try {
      const rec = await start(true, ['http://localhost:4173/', 'http://127.0.0.1:8080/']);
      expect(system(rec.procId)).toBe('Stopped an earlier process on port 4173: python3 -m http.server\n'
        + 'Port 4173 is in use by python3 -m http.server; stopping it failed.\n'
        + 'Port 8080 is in use by a process tavya cannot see; stopping it failed.\n');
      procs[0]!.output('OSError: [Errno 98] Address already in use\n');
      procs[0]!.exit(1);
      await vi.waitFor(() => expect(runner.get(rec.procId)).toBeUndefined());
      expect(frames.filter((f) => f.stream === 'system')).toHaveLength(1);
    } finally { await runner.stopAll(); }
  });

  it('adds one plain line when a server dies with EADDRINUSE', async () => {
    expect(addressInUseNote({ output: 'Error: listen EADDRINUSE: address already in use :::3000', ports: [] }))
      .toBe('A port this server needs is in use. Its action names no http://localhost:<port>/ address, so tavya cannot free it.\n');
    expect(addressInUseNote({ output: 'OSError: [Errno 98] Address already in use', ports: [8765] }))
      .toBe('A port this server needs is in use (not 8765, which tavya freed before starting it).\n');
    expect(addressInUseNote({ output: 'OSError: [Errno 98] Address already in use', ports: [8765], portsReported: true })).toBeUndefined();
    expect(addressInUseNote({ output: 'ModuleNotFoundError', ports: [] })).toBeUndefined();
    const { runner, start, system, procs } = fakeRunner('agent37', true);
    try {
      const rec = await start(true, []);
      procs[0]!.output('Traceback …\nOSError: [Errno 98] Address already in use\n');
      procs[0]!.exit(1);
      await vi.waitFor(() => expect(system(rec.procId)).toContain('A port this server needs is in use.'));
    } finally { await runner.stopAll(); }
  });
});

describe('loopback addresses are never scrubbed as secrets (xatra #18)', () => {
  it('keeps a server action\'s openUrl, and its port, when a secret holds 127.0.0.1', () => {
    const scrubber = new SecretScrubber();
    scrubber.add('127.0.0.1', 'localhost', '0.0.0.0', '[::1]', 'hunter2-is-a-secret');
    const url = 'http://127.0.0.1:8765/india.html';
    expect(scrubber.scrub(url)).toBe(url);
    expect(scrubber.scrubValue({ openUrls: [url, 'http://localhost:3000/'] })).toEqual({ openUrls: [url, 'http://localhost:3000/'] });
    expect(scrubber.scrub('password hunter2-is-a-secret')).toBe('password [redacted]');
    // What the scrubbed form did: no port, so nothing to free and no preview.
    expect(loopbackPort('http://[redacted]:8765/india.html')).toBeUndefined();
    expect(loopbackPort(url)).toBe(8765);
  });

  it('treats only addresses every machine shares as public', () => {
    for (const value of ['127.0.0.1', '127.0.1.1', 'localhost', 'LOCALHOST', '0.0.0.0', '::1', '[::1]', '::']) expect(publicAddress(value)).toBe(true);
    for (const value of ['10.0.0.5', '85.190.100.189', 'db.internal', 'localhost-secret-token', '127.0.0.1:5432']) expect(publicAddress(value)).toBe(false);
  });

  it('reads the ports of every loopback spelling', () => {
    expect(loopbackPorts(['http://localhost:4173/', 'http://127.0.0.1:4173/x', 'http://[::1]:5000/', 'http://0.0.0.0:8000',
      'https://example.com/', 'http://localhost/'])).toEqual([4173, 5000, 8000, 80]);
  });
});

describe('create_review_info warns about a server action with no port to free', () => {
  it('names each server action whose openUrls name no loopback address', () => {
    expect(serverActionWarnings([
      { kind: 'run', label: 'Preview', command: 'npm run dev', server: true },
      { kind: 'run', label: 'Public', command: 'serve', server: true, openUrls: ['https://p-1.tavyausercontent.com/'] },
      { kind: 'run', label: 'Good', command: 'serve', server: true, openUrls: ['http://localhost:4173/'] },
      { kind: 'run', label: 'Tests', command: 'npm test' },
    ])).toEqual([
      expect.stringMatching(/^"Preview" is a server but its openUrls name no http:\/\/localhost:<port>\/ address/),
      expect.stringMatching(/^"Public" is a server/),
    ]);
  });
});

const run = promisify(execFile);
const local = { exec: async (cmd: string, args: string[]) => {
  try {
    const { stdout, stderr } = await run(cmd, args);
    return { stdout, stderr, code: 0 };
  } catch (error: any) { return { stdout: error.stdout ?? '', stderr: error.stderr ?? '', code: error.code ?? 1 }; }
} };
const children: ChildProcess[] = [];
const rootPids: number[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const pid of rootPids.splice(0)) try { execFileSync('sudo', ['-n', 'kill', '-KILL', String(pid)], { stdio: 'ignore' }); } catch { /* gone */ }
});

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const SERVER = (port: number, ignoreTerm: boolean) => `${ignoreTerm ? "process.on('SIGTERM', () => {});" : ''}
    require('node:http').createServer((q, r) => r.end('stale')).listen(${port}, () => console.log('ready ' + process.pid));`;

async function listener(port: number, ignoreTerm = false): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['-e', SERVER(port, ignoreTerm)], { stdio: ['ignore', 'pipe', 'inherit'] });
  children.push(child);
  await new Promise((resolve) => child.stdout!.once('data', resolve));
  return child;
}

const exited = (child: ChildProcess) => new Promise<NodeJS.Signals | null>((resolve) => {
  if (child.exitCode !== null || child.signalCode !== null) resolve(child.signalCode);
  else child.once('exit', (_code, signal) => resolve(signal));
});

const bindable = async (port: number) => {
  const next = net.createServer();
  await new Promise<void>((resolve, reject) => { next.once('error', reject); next.listen(port, resolve); });
  await new Promise((resolve) => next.close(resolve));
};

const asUser = process.getuid?.() !== 0;
const passwordlessSudo = (() => { try { execFileSync('sudo', ['-n', 'true'], { stdio: 'ignore' }); return true; } catch { return false; } })();

describe.skipIf(process.platform !== 'linux')('reclaim-ports.sh against real processes', () => {
  it('frees a port held by a stale server (IPv6 dual-stack) and reports what it stopped', async () => {
    const port = await freePort();
    const stale = await listener(port);
    const result = await reclaimPorts(local, [port]);
    expect(result).toEqual({ stopped: [{ port, pid: stale.pid, command: expect.stringContaining('createServer') }], busy: [] });
    expect(await exited(stale)).toBe('SIGTERM');
    await bindable(port);
  });

  it('escalates to SIGKILL when the listener ignores SIGTERM, and leaves other ports alone', async () => {
    const [port, other] = [await freePort(), await freePort()];
    const stubborn = await listener(port, true);
    const bystander = await listener(other);
    expect((await reclaimPorts(local, [port])).stopped.map((entry) => entry.pid)).toEqual([stubborn.pid]);
    expect(await exited(stubborn)).toBe('SIGKILL');
    expect(bystander.exitCode).toBeNull();
    expect(bystander.signalCode).toBeNull();
    expect(await reclaimPorts(local, [await freePort()])).toEqual({ stopped: [], busy: [] });
  }, 20_000);

  it('never touches the world\'s own service ports', async () => {
    const exec = vi.fn(local.exec);
    expect(await reclaimPorts({ exec }, [22, 2222, 49983, 19222])).toEqual({ stopped: [], busy: [] });
    expect(exec).not.toHaveBeenCalled();
  });

  // xatra #18's third candidate: on a VM world the holder may be another user
  // (root). As the world's user, `ls /proc/<pid>/fd` of its process is refused,
  // so the port looked held by nobody and nothing was stopped.
  it.skipIf(!asUser || !passwordlessSudo)('stops a listener of another user (root) through sudo', async () => {
    const port = await freePort();
    const root = spawn('sudo', ['-n', process.execPath, '-e', SERVER(port, false)], { stdio: ['ignore', 'pipe', 'inherit'] });
    children.push(root);
    const pid = Number(/ready (\d+)/.exec(String(await new Promise((resolve) => root.stdout!.once('data', resolve))))![1]);
    rootPids.push(pid);
    // What the old script saw: the socket, but no process holding it.
    const script = fileURLToPath(new URL('../src/world/reclaim-ports.sh', import.meta.url));
    expect(execFileSync('sh', ['-c', `ls -l /proc/${pid}/fd 2>&1 | head -1`], { encoding: 'utf8' })).toMatch(/Permission denied/);
    const result = await reclaimPorts(local, [port]);
    expect(result.stopped).toEqual([{ port, pid, command: expect.stringContaining('createServer') }]);
    expect(result.busy).toEqual([]);
    await bindable(port);
    expect(fs.existsSync(script)).toBe(true);
  }, 20_000);
});

describe.skipIf(process.platform !== 'linux')('reclaim-ports.sh against a fake /proc', () => {
  const SCRIPT = fileURLToPath(new URL('../src/world/reclaim-ports.sh', import.meta.url));
  const tcpLine = (port: number, inode: number) =>
    `   0: 00000000:${port.toString(16).toUpperCase().padStart(4, '0')} 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0000000000000000 100 0 0 10 0\n`;
  const fakeProc = (port: number, holders: Array<{ pid: number; cmdline: string; readable: boolean }>) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-proc-'));
    fs.mkdirSync(path.join(root, 'net'));
    const header = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n';
    fs.writeFileSync(path.join(root, 'net/tcp'), header + tcpLine(port, 4242));
    fs.writeFileSync(path.join(root, 'net/tcp6'), header);
    // Init, as in every /proc (and `ls` heads each directory only when it lists several).
    fs.mkdirSync(path.join(root, '1', 'fd'), { recursive: true });
    for (const holder of holders) {
      const dir = path.join(root, String(holder.pid));
      fs.mkdirSync(path.join(dir, 'fd'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'cmdline'), holder.cmdline.split(' ').join('\0'));
      if (holder.readable) fs.symlinkSync('socket:[4242]', path.join(dir, 'fd', '3'));
    }
    return root;
  };
  const runScript = (proc: string, port: number) =>
    execFileSync('sh', [SCRIPT, String(port)], { encoding: 'utf8', env: { ...process.env, KARMAX_RECLAIM_PROC: proc } });

  it('reports a port whose holder it cannot see as busy, instead of nothing', () => {
    const proc = fakeProc(8765, [{ pid: 4321, cmdline: 'python3 -c serve', readable: false }]);
    expect(runScript(proc, 8765)).toBe('busy 8765 -\n');
  });

  it('reports a holder that outlives SIGTERM and SIGKILL as busy, with its command', async () => {
    // A real process to signal (it dies); the fake socket table still lists the port, as a refused kill would leave it.
    const sleeper = spawn('sleep', ['60']);
    children.push(sleeper);
    const proc = fakeProc(8765, [{ pid: sleeper.pid!, cmdline: 'python3 -c ThreadingHTTPServer', readable: true }]);
    expect(runScript(proc, 8765)).toBe(`8765 ${sleeper.pid} python3 -c ThreadingHTTPServer\nbusy 8765 ${sleeper.pid} python3 -c ThreadingHTTPServer\n`);
    expect(await exited(sleeper)).toBe('SIGTERM');
  }, 20_000);

  it('prints nothing for a port nobody listens on', () => {
    const proc = fakeProc(8765, []);
    expect(runScript(proc, 9999)).toBe('');
  });
});
