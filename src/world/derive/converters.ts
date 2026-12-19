import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { PassThrough, Transform } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { DeriveOutdated, DeriveRefusal, DeriveUnavailable } from '../../domain/derivatives.js';

/**
 * The app's side of the converter host (converter-host.mjs): where it is,
 * starting it when this process runs it, and one request at a time over its
 * socket. Two shapes, one protocol:
 *
 * - **Its own container** (`KARMAX_DERIVE_SOCKET`; how tavya.io runs it: the
 *   `deriver` service of deploy/compose.hosted.yml): a host with no network,
 *   no secrets and no data.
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
 *
 * **Bytes travel over sockets only.** The directory holding the host's socket
 * (`root`) is shared with it, and a host taken over by a hostile file can
 * rename or link anything there. So this process never opens a path in it as
 * a file or directory: per job it listens on a fresh socket there
 * (`src-<random>.sock`: a listen never follows or replaces what is at a path,
 * and its name is not known before the job) answering byte ranges of the one
 * file, and reads the outputs from the host's answer on the request's own
 * connection, framed by the lengths its first line declares — only `thumb`
 * and `preview`, each within its own limit and all within OUTPUTS_MAX, or the
 * file is refused. Unlinking the socket afterwards removes only that name.
 */

export interface ConverterTools { vips: boolean; pdf: boolean; office: boolean; video: boolean;
  /** pdftotext (a PDF's text layer) and tesseract (OCR): a host built before C5b has neither. */
  text?: boolean; ocr?: boolean;
  /** pdf-text tells how many pages have no text layer (`textless`); a host built before it does not say. */
  textPages?: boolean }
/** What a conversion sends back: only these, each at most its limit (text: 512 Ki characters of UTF-8, with room). */
export const OUTPUT_VARIANTS = { thumb: 16 * 2 ** 20, preview: 256 * 2 ** 20, text: 4 * 2 ** 20 } as const;
export type OutputVariant = keyof typeof OUTPUT_VARIANTS;
/** Everything one conversion may send back (the host refuses past it too). */
export const OUTPUTS_MAX = 256 * 2 ** 20;
export interface ConversionResult { outputs: Partial<Record<OutputVariant, Buffer>>; meta: Record<string, unknown>; bytesRead: number }
export type ConversionOp = 'image' | 'heic' | 'pdf' | 'office' | 'video' | 'pdf-text' | 'office-text' | 'ocr';
/** What each op may send back: a thumbnail op never text, an extractor never a picture. */
const OP_OUTPUTS: Record<ConversionOp, readonly OutputVariant[]> = {
  image: ['thumb', 'preview'], heic: ['thumb', 'preview'], pdf: ['thumb', 'preview'], office: ['thumb', 'preview'], video: ['thumb', 'preview'],
  'pdf-text': ['text'], 'office-text': ['text'], ocr: ['text'],
};
/** The file to convert, as the app reads it: from byte 0, and (when it can) any byte range alone. */
export interface ConversionSource {
  name: string;
  size: number;
  stream: Readable;
  range?: (start: number, end: number) => Promise<{ stream: Readable; stop: () => void }>;
}

const HOST = path.join(path.dirname(fileURLToPath(import.meta.url)), 'converter-host.mjs');
/** A request's bound on this side: the host's own timeouts end every tool sooner. OCR reads up to 4 minutes longer (the host's OCR_BUDGET_MS). */
const REQUEST_TIMEOUT_MS = 6 * 60_000;
const OCR_EXTRA_MS = 4 * 60_000;

export interface ConvertersOptions {
  /** A host already running (its own container): its socket, whose directory is the one shared with this process. */
  socket?: string;
  /** Where a host started here keeps its socket (`run/`) and its own job directories (`scratch/`; default: a directory under the system's tmp). */
  home?: string;
  /** How long a request may take, answer included (the host's own deadlines end every tool sooner). */
  requestTimeoutMs?: number;
  concurrency?: number;
  log?: (line: string) => void;
  /** Tests only: what a host started here also gets in its environment (stand-in tools, a shorter job deadline). */
  hostEnv?: Record<string, string>;
}

export class Converters {
  /** The directory shared with the host: sockets only. */
  readonly root: string;
  readonly socket: string;
  private readonly scratch: string;
  private child?: ChildProcess;
  private ready?: Promise<ConverterTools>;
  /** Whether a host started here runs without network (its own namespace). */
  isolated = false;

  constructor(private readonly options: ConvertersOptions = {}) {
    const home = options.home ?? path.join(os.tmpdir(), `karmax-derive-${process.getuid?.() ?? 'u'}`);
    this.socket = options.socket ?? path.join(home, 'run', 'host.sock');
    this.root = path.dirname(this.socket);
    this.scratch = path.join(home, 'scratch');
  }

  /**
   * Converters from the environment: the deriver container's when
   * KARMAX_DERIVE_SOCKET names its socket, a host started here
   * with KARMAX_DERIVE=local (refused when `hosted`: converters never run
   * beside the app's secrets there), else none.
   */
  static fromEnv(env: NodeJS.ProcessEnv = process.env, options: Pick<ConvertersOptions, 'home' | 'log' | 'concurrency'> & { hosted?: boolean } = {}): Converters | undefined {
    const socket = env.KARMAX_DERIVE_SOCKET?.trim();
    const { hosted, ...rest } = options;
    if (socket) return new Converters({ ...rest, socket });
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
        await this.spawnHost().catch((error: unknown) => { throw new DeriveUnavailable(`the converter host did not start: ${error instanceof Error ? error.message : String(error)}`); });
      }
      return (await this.request({ op: 'ping' })).meta.tools as ConverterTools;
    })();
    // A host that is down is asked again next time, not remembered as down.
    ready.catch(() => { if (this.ready === ready) this.ready = undefined; });
    return ready;
  }

  private async spawnHost(): Promise<void> {
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    fs.rmSync(this.socket, { force: true });
    const node = [process.execPath, HOST, '--socket', this.socket, '--scratch', this.scratch, '--concurrency', String(this.options.concurrency ?? 2)];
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

  /**
   * Convert one file: its bytes are offered on a fresh source socket in the
   * shared directory for the length of the request, and the outputs come back
   * on the request's connection. A refusal (the file cannot be converted, or
   * what it makes is too large) is a DeriveRefusal; a host that answers out of
   * protocol fails the job like any error (retried, then given up).
   */
  async convert(op: ConversionOp, file: ConversionSource, options: { signal?: AbortSignal } = {}): Promise<ConversionResult> {
    file = held(file);
    await this.start();
    let bytesRead = 0;
    const source = await serveSource(this.root, file, op === 'video', (bytes) => { bytesRead += bytes; });
    try {
      const answer = await this.request({ op, source: source.name, name: file.name, size: file.size }, OP_OUTPUTS[op],
        (this.options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS) + (op === 'ocr' ? OCR_EXTRA_MS : 0), options.signal);
      return { outputs: answer.outputs, meta: answer.meta, bytesRead };
    } finally { await source.close(); }
  }

  /**
   * One request on its own connection. `signal` (this server stopping) hangs
   * up: the host ends the job's tools, and the job is unavailable here, not
   * the file's fault (it runs again, no attempt counted).
   */
  private request(body: Record<string, unknown>, allowed: readonly OutputVariant[] = [], timeoutMs = this.options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS,
    signal?: AbortSignal): Promise<{ meta: Record<string, unknown>; outputs: Partial<Record<OutputVariant, Buffer>> }> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(new DeriveUnavailable('stopped')); return; }
      const connection = net.connect(this.socket);
      const reader = new AnswerReader(allowed);
      let connected = false, settled = false;
      const settle = (error: Error | undefined, value?: { meta: Record<string, unknown>; outputs: Partial<Record<OutputVariant, Buffer>> }) => {
        if (settled) return;
        settled = true; clearTimeout(timer); connection.destroy(); signal?.removeEventListener('abort', stop);
        if (error) reject(error); else resolve(value!);
      };
      const timer = setTimeout(() => settle(new Error('the converter host did not answer in time')), timeoutMs);
      const stop = () => settle(new DeriveUnavailable('stopped'));
      signal?.addEventListener('abort', stop);
      connection.on('connect', () => { connected = true; connection.write(`${JSON.stringify(body)}\n`); });
      connection.on('data', (chunk: Buffer) => { try { reader.push(chunk); } catch (error) { settle(error as Error); } });
      // No host at the socket (the container is down or restarting): unavailable, not this file's fault.
      connection.on('error', (error) => settle(connected ? error : new DeriveUnavailable(`the converter host is not reachable (${(error as NodeJS.ErrnoException).code ?? error.message})`)));
      connection.on('end', () => { try { settle(undefined, reader.end()); } catch (error) { settle(error as Error); } });
    });
  }

  /** Ask a host of its own (a container) for its tools again at the next start(): it may have been updated since. */
  forget(): void { if (this.options.socket) this.ready = undefined; }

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

/** A host's answer that breaks the protocol (an unknown output, a length it does not keep): the job fails, nothing of it is kept. */
class OutOfProtocol extends Error {
  constructor(what: string) { super(`the converter host answered out of protocol: ${what}`); }
}

/**
 * Reads a host's answer as it arrives: a JSON line (at most 64 KiB) and then
 * exactly the bytes it declares for each output, in order — refusing as soon
 * as a declared or sent length passes its limit, and anything past the last.
 */
class AnswerReader {
  /** The outputs this request's op may send. */
  constructor(private readonly allowed: readonly OutputVariant[]) {}
  private head = Buffer.alloc(0);
  private header?: { meta: Record<string, unknown>; outputs: Array<{ variant: OutputVariant; bytes: number }> };
  private failure?: Error;
  private readonly parts: Buffer[][] = [];
  private index = 0;
  private filled = 0;

  push(chunk: Buffer): void {
    if (this.failure) throw this.failure;
    if (!this.header) {
      this.head = Buffer.concat([this.head, chunk]);
      const newline = this.head.indexOf(0x0a);
      if (newline < 0) { if (this.head.length > 65_536) throw new OutOfProtocol('no answer line'); return; }
      const line = this.head.subarray(0, newline).toString('utf8');
      const rest = this.head.subarray(newline + 1);
      this.head = Buffer.alloc(0);
      this.header = this.parse(line);
      if (rest.length) this.body(rest);
      return;
    }
    this.body(chunk);
  }

  private parse(line: string): AnswerReader['header'] {
    let answer: { ok?: unknown; refused?: unknown; unknown?: unknown; error?: unknown; meta?: unknown; outputs?: unknown };
    try { answer = JSON.parse(line); } catch { throw new OutOfProtocol('not JSON'); }
    if (answer?.ok !== true) {
      const error = typeof answer?.error === 'string' ? answer.error.slice(0, 500) : 'conversion failed';
      // A host older than this app (C4's says only "unknown op …"): its jobs wait for the host to be updated.
      if (answer?.unknown === true || error.startsWith('unknown op ')) throw this.failure = new DeriveOutdated(error);
      throw this.failure = answer?.refused === true ? new DeriveRefusal(error) : new Error(error);
    }
    if (!Array.isArray(answer.outputs)) throw new OutOfProtocol('no list of outputs');
    const outputs: Array<{ variant: OutputVariant; bytes: number }> = [];
    let total = 0;
    for (const output of answer.outputs as Array<{ variant?: unknown; bytes?: unknown }>) {
      const variant = output?.variant, bytes = output?.bytes;
      if (typeof variant !== 'string' || !Object.hasOwn(OUTPUT_VARIANTS, variant) || !this.allowed.includes(variant as OutputVariant)
        || outputs.some((seen) => seen.variant === variant))
        throw new OutOfProtocol(`an output named ${JSON.stringify(String(variant)).slice(0, 80)}`);
      if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) throw new OutOfProtocol('an output without a length');
      total += bytes;
      if (bytes > OUTPUT_VARIANTS[variant as OutputVariant] || total > OUTPUTS_MAX) throw this.failure = new DeriveRefusal('its preview would be too large');
      outputs.push({ variant: variant as OutputVariant, bytes });
    }
    this.parts.push(...outputs.map(() => []));
    const meta = answer.meta && typeof answer.meta === 'object' && !Array.isArray(answer.meta) ? answer.meta as Record<string, unknown> : {};
    return { meta, outputs };
  }

  private body(chunk: Buffer): void {
    const outputs = this.header!.outputs;
    let at = 0;
    while (at < chunk.length) {
      const output = outputs[this.index];
      if (!output) throw this.failure = new OutOfProtocol('more bytes than it declared');
      const take = Math.min(output.bytes - this.filled, chunk.length - at);
      this.parts[this.index]!.push(chunk.subarray(at, at + take));
      this.filled += take; at += take;
      if (this.filled === output.bytes) { this.index++; this.filled = 0; }
    }
  }

  /** The answer, once the host closed the connection: every declared byte, nothing more. */
  end(): { meta: Record<string, unknown>; outputs: Partial<Record<OutputVariant, Buffer>> } {
    if (this.failure) throw this.failure;
    if (!this.header) throw new OutOfProtocol('no answer');
    // Outputs of no bytes are complete already.
    while (this.header.outputs[this.index]?.bytes === 0 && this.filled === 0) this.index++;
    if (this.index < this.header.outputs.length) throw new OutOfProtocol('fewer bytes than it declared');
    const outputs: Partial<Record<OutputVariant, Buffer>> = {};
    this.header.outputs.forEach((output, index) => { outputs[output.variant] = Buffer.concat(this.parts[index]!); });
    return { meta: this.header.meta, outputs };
  }
}

/**
 * A file whose bytes are held from now on, not from when the host asks for
 * them: the output of a child process nobody reads is thrown away when it
 * exits (a Git blob's `git cat-file`). Backpressure still bounds what is held.
 * A file read by ranges is read when asked.
 */
export function held<T extends Pick<ConversionSource, 'stream' | 'range'>>(file: T): T {
  if (file.range || (file.stream as { [HELD]?: true })[HELD]) return file;
  const stream = file.stream.pipe(new PassThrough());
  file.stream.on('error', (error) => stream.destroy(error));
  stream.on('close', () => file.stream.destroy());
  (stream as { [HELD]?: true })[HELD] = true;
  return { ...file, stream };
}
const HELD = Symbol('held');

/**
 * The one file of a job, on a fresh socket in the shared directory: an HTTP
 * server answering byte ranges (what ffmpeg reads a video by) and a whole
 * GET. A file read natively serves each range from only the blobs covering
 * it; one without ranges (a Git blob) is served whole once, or — a video,
 * which is read by ranges — kept first in a temporary file of this
 * process's own (never the shared directory), at most 2 GiB.
 */
async function serveSource(root: string, file: ConversionSource, ranges: boolean, counted: (bytes: number) => void): Promise<{ name: string; close: () => Promise<void> }> {
  let local: string | undefined;
  if (ranges && !file.range) {
    local = path.join(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'karmax-derive-source-')), 'bytes');
    try { await writeBounded(file.stream, local, 2 * 2 ** 30); }
    catch (error) { fs.rmSync(path.dirname(local), { recursive: true, force: true }); throw error; }
  }
  const size = file.size;
  let streamed = false;
  const whole = !local && !file.range ? file.stream : undefined;
  const open = new Set<http.ServerResponse>();
  const server = http.createServer((req, res) => {
    open.add(res);
    res.on('close', () => open.delete(res));
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
    let start = 0, end = size - 1;
    if (match && (match[1] || match[2])) {
      if (match[1]) { start = Number(match[1]); end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1; }
      else { start = Math.max(0, size - Number(match[2])); }
    }
    if (start > end || start >= size) { res.writeHead(416, { 'content-range': `bytes */${size}` }).end(); return; }
    // Without ranges, the stream from byte 0 serves one whole GET.
    if (whole && (start !== 0 || end !== size - 1 || streamed)) { res.writeHead(416, { 'content-range': `bytes */${size}` }).end(); return; }
    res.writeHead(match ? 206 : 200, { 'accept-ranges': 'bytes', 'content-length': String(end - start + 1), 'content-type': 'application/octet-stream',
      ...(match ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}) });
    if (req.method === 'HEAD') { res.end(); return; }
    void (async () => {
      let part: { stream: Readable; stop: () => void };
      if (local) part = { stream: fs.createReadStream(local, { start, end }), stop: () => {} };
      else if (whole) { streamed = true; part = { stream: whole, stop: () => whole.destroy() }; }
      else part = await file.range!(start, end);
      part.stream.on('data', (chunk: Buffer) => counted(chunk.length));
      res.on('close', () => part.stop());
      await pipeline(part.stream, res).catch(() => part.stop());
    })().catch(() => res.destroy());
  });
  const name = `src-${crypto.randomBytes(12).toString('hex')}.sock`;
  const at = path.join(root, name);
  // A listen makes the socket or fails (something is at that name already): it never follows or replaces a path.
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(at, () => resolve()); });
  return { name, close: () => new Promise((resolve) => {
    for (const res of open) res.destroy();
    server.closeAllConnections();
    server.close(() => {
      // Only the name: an unlink removes a link, never what it points to.
      try { fs.unlinkSync(at); } catch { /* gone (closing unlinks it) or not ours to remove */ }
      if (local) fs.rmSync(path.dirname(local), { recursive: true, force: true });
      whole?.destroy();
      resolve();
    });
  }) };
}

/** Write a stream to a file, refusing past `max` bytes; returns the bytes written. */
async function writeBounded(stream: Readable, target: string, max: number): Promise<number> {
  let written = 0;
  await pipeline(stream, new Transform({ transform(chunk: Buffer, _encoding, done) {
    written += chunk.length;
    if (written > max) done(new DeriveRefusal('too large to preview'));
    else done(null, chunk);
  } }), fs.createWriteStream(target, { mode: 0o600 }));
  return written;
}
