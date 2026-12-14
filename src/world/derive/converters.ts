import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DeriveRefusal, DeriveUnavailable } from '../../domain/derivatives.js';

/**
 * The app's side of the converter host (converter-host.mjs): where it is,
 * starting it when this process runs it, and one request at a time over its
 * socket. Two shapes, one protocol:
 *
 * - **Its own container** (`KARMAX_DERIVE_SOCKET` + `KARMAX_DERIVE_DIR`; how
 *   tavya.io runs it: the `deriver` service of deploy/compose.hosted.yml): a
 *   host with no network, no secrets and no data; the app only connects,
 *   writes each job's input into the shared directory and reads its outputs.
 * - **Beside the app** (`KARMAX_DERIVE=local`, never on hosted: a laptop or a
 *   self-host with the converters installed): a child process, `nice`d,
 *   inside its own network and process namespaces (`unshare -rn --pid`:
 *   loopback only, and every converter ends with the host) when the
 *   kernel lets an unprivileged process make one; otherwise without (stated in
 *   the log), the converters' own bounds and ffmpeg's protocol list still
 *   applying.
 *
 * Neither (the default): no converters, so no thumbnails; Files shows each
 * kind's icon and the queued jobs wait for a server that has them.
 */

export interface ConverterTools { vips: boolean; pdf: boolean; office: boolean; video: boolean }
export interface ConversionResult { outputs: Record<string, string>; meta: Record<string, unknown>; bytesRead?: number }
export type ConversionOp = 'image' | 'heic' | 'pdf' | 'office' | 'video';

const HOST = path.join(path.dirname(fileURLToPath(import.meta.url)), 'converter-host.mjs');
/** A request's bound on this side: the host's own timeouts end every tool sooner. */
const REQUEST_TIMEOUT_MS = 6 * 60_000;

export interface ConvertersOptions {
  /** A host already running (its own container): its socket and the directory it shares with this process. */
  socket?: string;
  root?: string;
  /** Where a host started here keeps its socket and job directories (default: a directory under the system's tmp). */
  home?: string;
  concurrency?: number;
  log?: (line: string) => void;
  /** Tests only: what a host started here also gets in its environment (stand-in tools, a shorter job deadline). */
  hostEnv?: Record<string, string>;
}

export class Converters {
  readonly root: string;
  readonly socket: string;
  private child?: ChildProcess;
  private ready?: Promise<ConverterTools>;
  /** Whether a host started here runs without network (its own namespace). */
  isolated = false;

  constructor(private readonly options: ConvertersOptions = {}) {
    const home = options.home ?? path.join(os.tmpdir(), `karmax-derive-${process.getuid?.() ?? 'u'}`);
    this.root = options.root ?? path.join(home, 'jobs');
    this.socket = options.socket ?? path.join(home, 'host.sock');
  }

  /**
   * Converters from the environment: the deriver container's when
   * KARMAX_DERIVE_SOCKET and KARMAX_DERIVE_DIR name it, a host started here
   * with KARMAX_DERIVE=local (refused when `hosted`: converters never run
   * beside the app's secrets there), else none.
   */
  static fromEnv(env: NodeJS.ProcessEnv = process.env, options: Pick<ConvertersOptions, 'home' | 'log' | 'concurrency'> & { hosted?: boolean } = {}): Converters | undefined {
    const socket = env.KARMAX_DERIVE_SOCKET?.trim(), root = env.KARMAX_DERIVE_DIR?.trim();
    const { hosted, ...rest } = options;
    if (socket && root) return new Converters({ ...rest, socket, root });
    if (env.KARMAX_DERIVE?.trim() === 'local') {
      if (hosted) { options.log?.('KARMAX_DERIVE=local is ignored on a hosted installation: converters run only in the deriver container there'); return undefined; }
      return new Converters(rest);
    }
    return undefined;
  }

  /** Whether the host is one of its own (a container this process does not start). */
  get external(): boolean { return !!this.options.socket; }

  /** The host's tools, starting it here first when this process runs it. */
  start(): Promise<ConverterTools> {
    const ready = this.ready ??= (async () => {
      if (!this.options.socket) {
        fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
        await this.spawnHost().catch((error: unknown) => { throw new DeriveUnavailable(`the converter host did not start: ${error instanceof Error ? error.message : String(error)}`); });
      }
      return (await this.request({ op: 'ping' })).meta.tools as ConverterTools;
    })();
    // A host that is down is asked again next time, not remembered as down.
    ready.catch(() => { if (this.ready === ready) this.ready = undefined; });
    return ready;
  }

  private async spawnHost(): Promise<void> {
    fs.mkdirSync(path.dirname(this.socket), { recursive: true, mode: 0o700 });
    fs.rmSync(this.socket, { force: true });
    const node = [process.execPath, HOST, '--socket', this.socket, '--root', this.root, '--concurrency', String(this.options.concurrency ?? 2)];
    const niced = commandExists('nice') ? ['nice', '-n', '19', ...node] : node;
    // Its own network namespace: loopback only (ffmpeg's bridge to the app's range server needs it up). "$@" keeps every argument out of the shell's parsing.
    this.isolated = canIsolateNetwork();
    const argv = this.isolated ? ['unshare', ...UNSHARE, '--', '/bin/sh', '-c', 'ip link set lo up && exec "$@"', 'sh', ...niced] : niced;
    if (!this.isolated) this.options.log?.('converters run without a network namespace of their own here (unshare -rn is not allowed): ffmpeg is still limited to the file it is given');
    const child = spawn(argv[0]!, argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', KARMAX_DERIVE_PARENT: String(process.pid), ...this.options.hostEnv } });
    this.child = child;
    child.stderr?.on('data', (chunk: Buffer) => this.options.log?.(`converter host: ${chunk.toString().trim().slice(0, 500)}`));
    child.on('exit', () => { if (this.child === child) { this.child = undefined; this.ready = undefined; } });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the converter host did not start')), 15_000);
      child.stdout!.on('data', (chunk: Buffer) => { if (chunk.toString().includes('converter host ready')) { clearTimeout(timer); resolve(); } });
      child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`the converter host exited (${code})`)); });
    });
  }

  /** A fresh job directory under the shared root, and how to remove it. */
  async job(): Promise<{ name: string; dir: string; cleanup: () => void }> {
    const name = `job-${crypto.randomBytes(9).toString('hex')}`;
    const dir = path.join(this.root, name);
    if (!this.options.socket) await fs.promises.mkdir(this.root, { recursive: true, mode: 0o700 });
    await fs.promises.mkdir(dir, { mode: 0o700 });
    return { name, dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
  }

  /** Convert what a job directory holds. A refusal (the file cannot be converted) is a DeriveRefusal. */
  async convert(op: ConversionOp, job: { name: string }, request: { input?: string; name?: string } = {}): Promise<ConversionResult> {
    await this.start();
    const answer = await this.request({ op, dir: job.name, ...request });
    return { outputs: answer.outputs as Record<string, string>, meta: answer.meta as Record<string, unknown>,
      ...(typeof answer.bytesRead === 'number' ? { bytesRead: answer.bytesRead } : {}) };
  }

  private request(body: Record<string, unknown>): Promise<Record<string, unknown> & { meta: Record<string, unknown> }> {
    return new Promise((resolve, reject) => {
      const connection = net.connect(this.socket);
      let text = '';
      const timer = setTimeout(() => { connection.destroy(); reject(new Error('the converter host did not answer')); }, REQUEST_TIMEOUT_MS);
      connection.setEncoding('utf8');
      connection.on('connect', () => connection.write(`${JSON.stringify(body)}\n`));
      connection.on('data', (chunk) => { text += chunk; });
      let connected = false;
      connection.on('connect', () => { connected = true; });
      // No host at the socket (the container is down or restarting): unavailable, not this file's fault.
      connection.on('error', (error) => { clearTimeout(timer); reject(connected ? error : new DeriveUnavailable(`the converter host is not reachable (${(error as NodeJS.ErrnoException).code ?? error.message})`)); });
      connection.on('end', () => {
        clearTimeout(timer);
        try {
          const answer = JSON.parse(text) as { ok: boolean; refused?: boolean; error?: string; meta?: Record<string, unknown> } & Record<string, unknown>;
          if (answer.ok) resolve({ ...answer, meta: answer.meta ?? {} });
          else reject(answer.refused ? new DeriveRefusal(answer.error ?? 'the file could not be converted') : new Error(answer.error ?? 'conversion failed'));
        } catch { reject(new Error('the converter host gave no answer')); }
      });
    });
  }

  close(): void {
    this.child?.stdin?.end();
    this.child?.kill('SIGTERM');
    this.child = undefined;
    this.ready = undefined;
  }
}

function commandExists(name: string): boolean {
  return ['/usr/local/bin', '/usr/bin', '/bin'].some((dir) => fs.existsSync(path.join(dir, name)));
}

/**
 * A user namespace (no privileges needed), a network one with only loopback,
 * and a process one whose first process is the host: when it dies, the kernel
 * ends every converter it started.
 */
const UNSHARE = ['-rn', '--pid', '--fork', '--kill-child'];
let isolation: boolean | undefined;
/** Whether this process may make a network namespace of its own with loopback up (no privileges: a user namespace). */
export function canIsolateNetwork(): boolean {
  if (isolation !== undefined) return isolation;
  if (process.env.KARMAX_DERIVE_NETNS === '0' || !commandExists('unshare') || !commandExists('ip')) return isolation = false;
  const probe = spawnSync('unshare', [...UNSHARE, '--', '/bin/sh', '-c', 'ip link set lo up && exec true'], { timeout: 5_000, stdio: 'ignore' });
  return isolation = probe.status === 0;
}
