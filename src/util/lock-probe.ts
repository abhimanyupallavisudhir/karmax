import fs from 'node:fs';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

/**
 * Is a file lock (flock) held by anyone, in any pid namespace? Asked of the
 * lock itself: try it without waiting and let it go at once.
 *
 * Not `/proc/locks`: outside the host's own pid namespace (every container) it
 * hides a lock whose taker is not a live process of the reader's namespace, and
 * every lock here is taken by a `flock` helper that exits at once
 * (src/util/file-lock.ts). Checked on Linux 6.1 and on tavya.io: an app
 * container's /proc/locks listed none of the world-access locks its own
 * processes held.
 *
 * Not a `flock` process per probe either: forking a process with a large heap
 * costs milliseconds of CPU (2026-10 load test: a third of the worker's core at
 * 96 tenants). One long-lived helper per process answers every probe over a
 * pipe instead (Python's fcntl.flock, in the app image and on every CI host);
 * without Python each probe forks `flock`, correct but dearer.
 *
 * `unknown`: no answer (the helper died or hung). Callers read it as "held",
 * the answer that never takes a live process's work.
 */
export type LockState = 'held' | 'free' | 'gone' | 'unknown';

const PROBE_TIMEOUT_MS = 5_000;

// Opens without creating, tries an exclusive lock without waiting, closes.
const HELPER = String.raw`
import os, sys, fcntl
for line in sys.stdin:
    rid, _, path = line.rstrip('\n').partition('\t')
    try:
        fd = os.open(path, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW)
    except FileNotFoundError:
        state = 'gone'
    except OSError:
        state = 'unknown'
    else:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            state = 'free'
        except BlockingIOError:
            state = 'held'
        except OSError:
            state = 'unknown'
        finally:
            os.close(fd)
    sys.stdout.write(rid + '\t' + state + '\n')
    sys.stdout.flush()
`;

interface Helper { child: ChildProcessWithoutNullStreams; pending: Map<number, { file: string; resolve: (state: LockState) => void }> }

let helper: Helper | undefined;
let noPython = false;
let nextId = 1;
const counts = { probes: 0, helperStarts: 0, forkedProbes: 0 };

/** How probes were answered so far (for measurement and tests). */
export function lockProbeStats(): Readonly<typeof counts> { return { ...counts }; }

function startHelper(): Helper | undefined {
  if (noPython) return undefined;
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(process.env.KARMAX_LOCK_PROBE_PYTHON ?? 'python3', ['-I', '-S', '-c', HELPER], { stdio: 'pipe' });
  } catch { withoutPython(); return undefined; }
  counts.helperStarts++;
  const started: Helper = { child, pending: new Map() };
  const fail = () => {
    if (helper === started) helper = undefined;
    // No Python here: the same probes, by `flock`. Otherwise no answer.
    for (const { file, resolve } of started.pending.values()) {
      if (noPython) void forkedProbe(file).then(resolve);
      else resolve('unknown');
    }
    started.pending.clear();
  };
  child.once('error', (error) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') withoutPython();
    fail();
  });
  child.once('exit', fail);
  child.stdin.on('error', fail);
  let buffer = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    buffer += chunk;
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const [id, state] = buffer.slice(0, end).split('\t');
      buffer = buffer.slice(end + 1);
      const resolve = started.pending.get(Number(id))?.resolve;
      started.pending.delete(Number(id));
      resolve?.(state === 'held' || state === 'free' || state === 'gone' ? state : 'unknown');
    }
    idle(started);
  });
  child.stderr.resume();
  idle(started);
  return started;
}

/** No Python here: every later probe forks `flock`. Said once, so a release missing it is seen. */
function withoutPython(): void {
  if (noPython) return;
  noPython = true;
  console.warn('[lock-probe] python3 not found: lock probes fork `flock` each (about 3 ms of CPU apiece instead of 0.1 ms)');
}

/** A helper with nothing pending keeps neither the event loop nor the process alive. */
function idle(h: Helper): void {
  const streams = [h.child.stdin, h.child.stdout, h.child.stderr] as unknown as Array<{ ref?: () => void; unref?: () => void }>;
  if (h.pending.size) { h.child.ref(); streams.forEach((s) => s.ref?.()); }
  else { h.child.unref(); streams.forEach((s) => s.unref?.()); }
}

/** Whether `file` is locked by anyone now. Never creates it. */
export function probeLock(file: string): Promise<LockState> {
  counts.probes++;
  if (file.includes('\n') || file.includes('\t')) return Promise.resolve('unknown');
  const h = helper ?? (helper = startHelper());
  if (!h) return forkedProbe(file);
  const id = nextId++;
  return new Promise<LockState>((resolve) => {
    const timer = setTimeout(() => {
      // Hung (a stuck filesystem): start afresh, and say nothing about the lock.
      h.child.kill('SIGKILL');
      resolve('unknown');
    }, PROBE_TIMEOUT_MS);
    timer.unref();
    h.pending.set(id, { file, resolve: (state) => { clearTimeout(timer); resolve(state); } });
    idle(h);
    h.child.stdin.write(`${id}\t${file}\n`);
  });
}

/** Without Python: open it here (never creating it) and let `flock` try the descriptor. */
function forkedProbe(file: string): Promise<LockState> {
  counts.forkedProbes++;
  let fd: number;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
  catch (error) { return Promise.resolve((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : 'unknown'); }
  return new Promise<LockState>((resolve) => {
    const child = spawn('flock', ['--exclusive', '--nonblock', '--conflict-exit-code', '73', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd], timeout: PROBE_TIMEOUT_MS, killSignal: 'SIGKILL',
    });
    const done = (state: LockState) => { try { fs.closeSync(fd); } catch { /* closed */ } resolve(state); };
    child.once('error', () => done('unknown'));
    child.once('close', (status) => done(status === 0 ? 'free' : status === 73 ? 'held' : 'unknown'));
  });
}

/** Tests only: stop the helper and forget what was learnt. */
export function resetLockProbeForTests(options: { python?: boolean } = {}): void {
  helper?.child.kill('SIGKILL');
  helper = undefined;
  noPython = options.python === false;
  counts.probes = counts.helperStarts = counts.forkedProbes = 0;
}
