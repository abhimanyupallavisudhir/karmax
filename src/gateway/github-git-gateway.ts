/**
 * Git in task worlds reaches GitHub through tavya (wiki features/github-gateway).
 *
 * A world's Git rewrites the GitHub URLs of the organization's accounts to
 * `<tavya>/git/github/<owner>/<name>.git` and answers the password prompt
 * with the task's own `KARMAX_TOKEN`. This proxy decides each request with
 * tavya's authorization (`decide`), then streams it to GitHub with a token for
 * that one repository that never leaves tavya's server. So a world holds no
 * GitHub credential at all, and a push is checked ref by ref: GitHub cannot
 * limit a token to some branches, tavya can.
 *
 * Only the smart HTTP protocol passes. Bodies are piped with backpressure and
 * never held: a push of several GB uses a few hundred KB of memory. Of a push,
 * only its ref-update commands (the pkt-lines before the pack, usually a few
 * hundred bytes) are read before it is forwarded.
 *
 * The host is protected by a cap on concurrent transfers (the rest queue),
 * a smaller cap per task (one task cannot take every turn), a refusal while
 * memory or disk is low, and a timeout that fires only when no byte has moved
 * for a while, never after a fixed total time.
 *
 * Refs are byte strings: a push's commands are decoded as latin1, so the name
 * a refusal checks is byte for byte the name GitHub applies (`displayRef`
 * shows one as UTF-8).
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import zlib from 'node:zlib';
import { IMPORT_HEADER } from '../world/github-gateway-config.js';
import type { Readable } from 'node:stream';

export const GITHUB_GIT_ROUTE = '/git/github/';

/** Said after a refusal to a copy import_task_branch made (it sends IMPORT_HEADER):
 * its file contents are read here, so the refusal is why one cannot be read. */
export const IMPORT_REFUSAL = 'This is a copy import_task_branch made, whose file contents are read through tavya with this task\'s own access. '
  + 'Run import_task_branch again: it rebuilds the copy with every file, through the source task\'s project.';

export type GitService = 'git-upload-pack' | 'git-receive-pack';
/** `ref` is the name's bytes as latin1 (see `displayRef`). */
export interface RefUpdate { ref: string; old: string; new: string }
export interface RefResult extends RefUpdate { result: 'ok' | 'refused' | 'failed' | 'unknown'; reason?: string }

/** What one finished request moved, for the task's events and the audit log. */
export interface TransferOutcome {
  service: GitService;
  /** Bytes the client sent (a push's pack) and received (a fetch's pack). */
  bytesIn: number;
  bytesOut: number;
  ms: number;
  status: number;
  /** A push's ref updates and what became of each. */
  refs?: RefResult[];
  error?: string;
}

export interface GatewayGrant {
  /** `owner/name`, as GitHub serves it. */
  slug: string;
  /** Whose transfers these are (a task), for the per-task cap. */
  holder?: string;
  /** The credential GitHub gets; none reads a public repository anonymously. */
  upstreamToken?: () => Promise<string>;
  /** tavya does not know the repository's default branch: before a push the
   * gateway reads it from GitHub's advertisement and hands it to `refusal`. */
  needsDefaultBranch?: boolean;
  /** Why the push may not update this ref; undefined when it may.
   * `defaultBranch` (bytes, as `ref`) is what GitHub advertised, when asked for. */
  refusal?(update: RefUpdate, context?: { defaultBranch?: string }): string | undefined;
  /** Called once a transfer (not an advertisement) has ended. */
  done?(outcome: TransferOutcome): void | Promise<void>;
}

export type GatewayDecision = { allow: GatewayGrant } | { refuse: { status: 401 | 403 | 404 | 503; message: string } };

export interface GithubGitGatewayOptions {
  decide(token: string, owner: string, name: string, service: GitService): Promise<GatewayDecision>;
  /** GitHub's Git host (tests serve their own). */
  upstream?: string;
  /** Transfers at once on this server; the rest wait their turn. */
  maxTransfers?: number;
  /** Transfers at once of one task (`GatewayGrant.holder`), so one task cannot take every turn. */
  maxTransfersPerTask?: number;
  /** Transfers of one task that may wait for a turn. */
  maxQueuedPerTask?: number;
  /** Transfers that may wait for a turn; beyond them a request is refused. */
  maxQueued?: number;
  /** How long a transfer may wait for its turn. */
  queueWaitMs?: number;
  /** How long a transfer may go without a byte moving either way. */
  stallMs?: number;
  /** Below these, new transfers are refused until the server recovers. */
  minFreeMemoryBytes?: number;
  minFreeDiskBytes?: number;
  /** The disk that must keep room (the server's data directory). */
  diskPath?: string;
  /** The server's free memory and disk now (tests pretend). */
  resources?(): { freeMemory: number; freeDisk: number };
}

const envNumber = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

/** Git's largest pkt-line (LARGE_PACKET_MAX). */
const MAX_PKT_LINE = 65520;
/** The ref-update commands of a push are short; anything longer is not one. */
const MAX_COMMAND_BYTES = 4 * 1024 * 1024;
/** A refused push's body is read and dropped up to this, so Git sees the
 * refusal; a larger one is cut off (Git then shows only a broken connection). */
const MAX_DRAIN_BYTES = 256 * 1024 * 1024;
/** Of a push's answer, this much of the end is kept to read each ref's result. */
const RESULT_TAIL_BYTES = 64 * 1024;
const ZERO = '0000000000000000000000000000000000000000';

export class GatewayError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** A ref's bytes (as `RefUpdate.ref` holds them) shown as UTF-8. */
export const displayRef = (ref: string) => Buffer.from(ref, 'latin1').toString('utf8');
/** A name as `RefUpdate.ref` holds it: its UTF-8 bytes as latin1. */
export const refBytes = (name: string) => Buffer.from(name, 'utf8').toString('latin1');

interface Waiter { holder: string; grant: () => void; timer: NodeJS.Timeout }

export class GithubGitGateway {
  private active = 0;
  private activeBy = new Map<string, number>();
  private waiting: Waiter[] = [];
  private readonly upstream: URL;
  private readonly agent: http.Agent;

  constructor(private options: GithubGitGatewayOptions) {
    this.upstream = new URL(options.upstream ?? process.env.KARMAX_GITHUB_GIT_URL ?? 'https://github.com');
    this.agent = this.upstream.protocol === 'https:' ? new https.Agent({ keepAlive: true, maxSockets: 64 })
      : new http.Agent({ keepAlive: true, maxSockets: 64 });
  }

  private get maxTransfers() { return this.options.maxTransfers ?? envNumber('KARMAX_GIT_GATEWAY_TRANSFERS', 4); }
  private get maxPerTask() { return this.options.maxTransfersPerTask ?? envNumber('KARMAX_GIT_GATEWAY_TASK_TRANSFERS', 2); }
  private get maxQueuedPerTask() { return this.options.maxQueuedPerTask ?? envNumber('KARMAX_GIT_GATEWAY_TASK_QUEUE', 8); }
  private get maxQueued() { return this.options.maxQueued ?? envNumber('KARMAX_GIT_GATEWAY_QUEUE', 32); }
  private get queueWaitMs() { return this.options.queueWaitMs ?? envNumber('KARMAX_GIT_GATEWAY_QUEUE_WAIT_MS', 15 * 60_000); }
  private get stallMs() { return this.options.stallMs ?? envNumber('KARMAX_GIT_GATEWAY_STALL_MS', 15 * 60_000); }

  /** Transfers moving now and waiting for a turn (Installation → Service limits). */
  load(): { active: number; waiting: number; max: number; maxPerTask: number } {
    return { active: this.active, waiting: this.waiting.length, max: this.maxTransfers, maxPerTask: this.maxPerTask };
  }

  /** `<owner>/<name>[.git]/(info/refs|git-upload-pack|git-receive-pack)`. */
  async handle(req: http.IncomingMessage, res: http.ServerResponse, rest: string): Promise<void> {
    try {
      const url = new URL(rest, 'http://localhost');
      const match = /^\/?([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/
        .exec(url.pathname);
      if (!match || match[2] === '.' || match[2] === '..') throw new GatewayError(404, 'not found');
      const [, owner, name, endpoint] = match as unknown as [string, string, string, string];
      const service = endpoint === 'info/refs' ? url.searchParams.get('service') : endpoint;
      if (service !== 'git-upload-pack' && service !== 'git-receive-pack') throw new GatewayError(403, 'only the smart HTTP protocol is served');
      const advertisement = endpoint === 'info/refs';
      if (advertisement !== (req.method === 'GET' || req.method === 'HEAD')) throw new GatewayError(405, 'method not allowed');
      const token = credentialOf(req);
      if (!token) {
        res.writeHead(401, { 'www-authenticate': 'Basic realm="tavya", charset="UTF-8"', 'content-type': 'text/plain' });
        return void res.end('Sign in: tavya takes the task\'s KARMAX_TOKEN as the password\n');
      }
      const decision = await this.options.decide(token, owner, name, service);
      if ('refuse' in decision) throw new GatewayError(decision.refuse.status, decision.refuse.message);
      const grant = decision.allow;
      // Checked here too: Git shows what an advertisement's refusal says, not a transfer's.
      if (advertisement) { this.roomOrRefuse(); return await this.advertise(req, res, grant, service); }
      await this.transfer(req, res, grant, service);
    } catch (error) {
      if (res.headersSent) return void res.destroy();
      const status = error instanceof GatewayError ? error.status : 502;
      if (!(error instanceof GatewayError)) console.error('[github-git]', error instanceof Error ? error.message : error);
      // Git shows a text/plain body line by line as `remote: …`.
      res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      const message = error instanceof GatewayError ? error.message : 'GitHub could not be reached; try again';
      res.end(`${message}\n${error instanceof GatewayError && status < 500 && req.headers[IMPORT_HEADER.toLowerCase()] ? `${IMPORT_REFUSAL}\n` : ''}`);
      req.resume();
    }
  }

  /** `info/refs`: what GitHub has, small and quick, outside the transfer cap. */
  private async advertise(req: http.IncomingMessage, res: http.ServerResponse, grant: GatewayGrant, service: GitService): Promise<void> {
    const upstream = await this.request(grant, 'GET', `info/refs?service=${service}`, req, service);
    const answer = await response(upstream.request, () => upstream.request.end());
    if (answer.statusCode !== 200) throw await upstreamRefusal(answer, grant);
    res.writeHead(200, passedHeaders(answer));
    await pipeOut(answer, res, () => undefined);
  }

  private async transfer(req: http.IncomingMessage, res: http.ServerResponse, grant: GatewayGrant, service: GitService): Promise<void> {
    const started = Date.now();
    const counted = { bytesIn: 0, bytesOut: 0 };
    let refs: RefResult[] | undefined;
    let error: string | undefined;
    const release = await this.turn(grant.holder ?? 'anonymous');
    try {
      this.roomOrRefuse();
      if (service === 'git-upload-pack') await this.fetch(req, res, grant, counted);
      else refs = await this.push(req, res, grant, counted);
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure);
      throw failure;
    } finally {
      release();
      // Before a large push Git sends an empty one to test its credentials: not a push.
      if (!refs || refs.length) await Promise.resolve(grant.done?.({ service, ...counted, ms: Date.now() - started, status: res.statusCode,
        ...(refs ? { refs } : {}), ...(error ? { error } : {}) })).catch((failure) =>
        console.error('[github-git] could not record a transfer:', failure instanceof Error ? failure.message : failure));
    }
  }

  private async fetch(req: http.IncomingMessage, res: http.ServerResponse, grant: GatewayGrant, counted: { bytesIn: number; bytesOut: number }) {
    const upstream = await this.request(grant, 'POST', 'git-upload-pack', req, 'git-upload-pack');
    const stall = this.stallGuard([req, upstream.request]);
    try {
      req.on('data', (chunk: Buffer) => { counted.bytesIn += chunk.length; stall.moved(); });
      const answer = await response(upstream.request, () => req.pipe(upstream.request));
      if (answer.statusCode !== 200) throw await upstreamRefusal(answer, grant);
      res.writeHead(200, passedHeaders(answer));
      await pipeOut(answer, res, (chunk) => { counted.bytesOut += chunk.length; stall.moved(); });
    } finally { stall.stop(); }
  }

  /** A push: its commands read and checked, then the whole body streamed on. */
  private async push(req: http.IncomingMessage, res: http.ServerResponse, grant: GatewayGrant,
    counted: { bytesIn: number; bytesOut: number }): Promise<RefResult[]> {
    const encoding = String(req.headers['content-encoding'] ?? '').toLowerCase();
    if (encoding && encoding !== 'gzip') throw new GatewayError(415, `a push encoded as ${encoding} is not taken`);
    // Git does not compress a push, but it may: then it is read and sent on uncompressed.
    const body: Readable = encoding === 'gzip' ? req.pipe(zlib.createGunzip()) : req;
    const { commands, head } = await readCommands(body);
    counted.bytesIn += head.length;
    const context = grant.needsDefaultBranch && commands.length ? { defaultBranch: await this.advertisedDefaultBranch(grant, req) } : {};
    const refusals = commands.map((command) => ({ command, reason: grant.refusal?.(command.update, context) }));
    if (refusals.some((each) => each.reason)) {
      const first = refusals.find((each) => each.reason)!.reason!;
      const results: RefResult[] = refusals.map(({ command, reason }) => ({ ...command.update, result: 'refused',
        reason: reason ?? 'not pushed: another ref of this push was refused' }));
      await refusePush(body, res, commands[0]?.capabilities ?? [], results, first, counted);
      return results;
    }
    const upstream = await this.request(grant, 'POST', 'git-receive-pack', req, 'git-receive-pack', { uncompressed: encoding === 'gzip' });
    const stall = this.stallGuard([req, upstream.request]);
    let tail = Buffer.alloc(0);
    try {
      const answer = await response(upstream.request, () => {
        upstream.request.write(head);
        body.on('data', (chunk: Buffer) => { counted.bytesIn += chunk.length; stall.moved(); });
        body.pipe(upstream.request);
      });
      if (answer.statusCode !== 200) throw await upstreamRefusal(answer, grant);
      res.writeHead(200, passedHeaders(answer));
      await pipeOut(answer, res, (chunk) => {
        counted.bytesOut += chunk.length;
        stall.moved();
        tail = Buffer.concat([tail, chunk]);
        if (tail.length > RESULT_TAIL_BYTES) tail = tail.subarray(tail.length - RESULT_TAIL_BYTES);
      });
    } finally { stall.stop(); }
    const reported = reportedResults(tail.toString('latin1'));
    return commands.map(({ update }) => {
      const result = reported.get(update.ref);
      return { ...update, result: result ? (result.ok ? 'ok' : 'failed') : 'unknown', ...(result?.reason ? { reason: result.reason } : {}) };
    });
  }

  /** The request to GitHub for one repository's endpoint, authorized as `grant` says. */
  private async request(grant: GatewayGrant, method: 'GET' | 'POST', endpoint: string, from: http.IncomingMessage, service: GitService,
    options: { uncompressed?: boolean; own?: boolean } = {}): Promise<{ request: http.ClientRequest }> {
    const target = new URL(`${this.upstream.pathname.replace(/\/$/, '')}/${grant.slug}.git/${endpoint}`, this.upstream);
    const headers: Record<string, string> = { 'user-agent': String(from.headers['user-agent'] ?? 'git/2 (tavya)') };
    // The gateway's own request (`own`) takes none of the client's: it reads protocol v0.
    if (!options.own) for (const name of ['accept', 'content-type', 'git-protocol', 'accept-encoding'])
      if (from.headers[name]) headers[name] = String(from.headers[name]);
    if (method === 'POST') {
      headers['content-type'] = `application/x-${service}-request`;
      if (from.headers['content-encoding'] && !options.uncompressed) headers['content-encoding'] = String(from.headers['content-encoding']);
      if (from.headers['content-length'] && !options.uncompressed) headers['content-length'] = String(from.headers['content-length']);
      else headers['transfer-encoding'] = 'chunked';
    }
    if (grant.upstreamToken) headers.authorization = `Basic ${Buffer.from(`x-access-token:${await grant.upstreamToken()}`).toString('base64')}`;
    const transport = target.protocol === 'https:' ? https : http;
    const request = transport.request(target, { method, headers, agent: this.agent });
    from.on('aborted', () => request.destroy(new Error('the client went away')));
    from.on('close', () => { if (!from.complete) request.destroy(new Error('the client went away')); });
    return { request };
  }

  /** The branch GitHub's HEAD names (`symref=HEAD:refs/heads/<branch>` in
   * upload-pack's v0 advertisement), as bytes; undefined when it names none
   * (an empty repository) or GitHub cannot be read: the caller then refuses. */
  private async advertisedDefaultBranch(grant: GatewayGrant, from: http.IncomingMessage): Promise<string | undefined> {
    try {
      const upstream = await this.request(grant, 'GET', 'info/refs?service=git-upload-pack', from, 'git-upload-pack', { own: true });
      const answer = await response(upstream.request, () => upstream.request.end());
      if (answer.statusCode !== 200) { answer.resume(); return undefined; }
      let text = '';
      for await (const chunk of answer as AsyncIterable<Buffer>) {
        text += chunk.toString('latin1');
        // The first ref line carries the capabilities; it ends with a newline.
        const first = /\0([^\n]*)\n/.exec(text);
        if (first || text.length > MAX_PKT_LINE * 2) {
          answer.destroy();
          const symref = first ? /(?:^| )symref=HEAD:refs\/heads\/([^\x00-\x20\x7f]+)/.exec(first[1]!) : null;
          return symref?.[1];
        }
      }
      return undefined;
    } catch { return undefined; }
  }

  /** Destroys every stream when no byte has moved for `stallMs`. */
  private stallGuard(streams: Array<{ destroy(error?: Error): unknown }>) {
    let last = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - last < this.stallMs) return;
      clearInterval(timer);
      const error = new GatewayError(504, `the transfer stalled: no data moved for ${Math.round(this.stallMs / 1000)} s`);
      for (const stream of streams) stream.destroy(error);
    }, Math.min(this.stallMs, 10_000));
    timer.unref();
    return { moved: () => { last = Date.now(); }, stop: () => clearInterval(timer) };
  }

  /** A turn among the server's transfers, at most `maxPerTask` of them the
   * holder's; resolves with its release. Waiters are served in order, skipping
   * those whose holder is at its cap. */
  private turn(holder: string): Promise<() => void> {
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.active--;
      const left = (this.activeBy.get(holder) ?? 1) - 1;
      if (left > 0) this.activeBy.set(holder, left); else this.activeBy.delete(holder);
      this.serveWaiting();
    };
    const take = () => { this.active++; this.activeBy.set(holder, (this.activeBy.get(holder) ?? 0) + 1); };
    if (this.active < this.maxTransfers && (this.activeBy.get(holder) ?? 0) < this.maxPerTask) { take(); return Promise.resolve(release); }
    if (this.waiting.length >= this.maxQueued)
      return Promise.reject(new GatewayError(503, `tavya's Git gateway is busy (${this.active} transfers, ${this.waiting.length} waiting); try again in a few minutes`));
    if (this.waiting.filter((each) => each.holder === holder).length >= this.maxQueuedPerTask)
      return Promise.reject(new GatewayError(503, `this task already has ${this.maxPerTask} Git transfers running and ${this.maxQueuedPerTask} waiting; try again when they finish`));
    return new Promise((resolve, reject) => {
      const entry: Waiter = {
        holder,
        grant: () => { take(); resolve(release); },
        timer: setTimeout(() => {
          this.waiting = this.waiting.filter((each) => each !== entry);
          reject(new GatewayError(503, `tavya's Git gateway stayed busy for ${Math.round(this.queueWaitMs / 60_000)} min; try again later`));
        }, this.queueWaitMs),
      };
      entry.timer.unref();
      this.waiting.push(entry);
    });
  }

  private serveWaiting(): void {
    while (this.active < this.maxTransfers) {
      const index = this.waiting.findIndex((each) => (this.activeBy.get(each.holder) ?? 0) < this.maxPerTask);
      if (index < 0) return;
      const [next] = this.waiting.splice(index, 1);
      clearTimeout(next!.timer);
      next!.grant();
    }
  }

  private roomOrRefuse(): void {
    const { freeMemory, freeDisk } = this.options.resources?.() ?? serverResources(this.options.diskPath);
    const memory = this.options.minFreeMemoryBytes ?? envNumber('KARMAX_GIT_GATEWAY_MIN_FREE_MEMORY', 256 * 1024 * 1024);
    const disk = this.options.minFreeDiskBytes ?? envNumber('KARMAX_GIT_GATEWAY_MIN_FREE_DISK', 1024 * 1024 * 1024);
    if (freeMemory < memory) throw new GatewayError(503, 'tavya\'s server is low on memory, so it takes no Git transfers now; try again in a few minutes');
    if (freeDisk < disk) throw new GatewayError(503, 'tavya\'s server is low on disk, so it takes no Git transfers now; try again later');
  }
}

function serverResources(diskPath = process.env.KARMAX_HOME || os.homedir()): { freeMemory: number; freeDisk: number } {
  let freeDisk = Number.POSITIVE_INFINITY;
  try { const stats = fs.statfsSync(diskPath); freeDisk = stats.bavail * stats.bsize; } catch {}
  return { freeMemory: os.freemem(), freeDisk };
}

/** A Basic password (Git sends the token as one) or a Bearer token. */
function credentialOf(req: http.IncomingMessage): string | undefined {
  const header = String(req.headers.authorization ?? '');
  if (/^bearer /i.test(header)) return header.slice(7).trim() || undefined;
  if (!/^basic /i.test(header)) return undefined;
  const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  return (colon >= 0 ? decoded.slice(colon + 1) : decoded).trim() || undefined;
}

function response(request: http.ClientRequest, send: () => void): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    request.once('response', resolve);
    request.once('error', reject);
    send();
  });
}

/** Stream GitHub's answer to the client, with backpressure. */
function pipeOut(from: http.IncomingMessage, to: http.ServerResponse, seen: (chunk: Buffer) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    from.on('data', seen);
    from.once('error', reject);
    to.once('close', () => { if (!to.writableFinished) { from.destroy(); reject(new Error('the client went away')); } });
    from.once('end', () => resolve());
    from.pipe(to);
  });
}

function passedHeaders(answer: http.IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = { 'cache-control': 'no-cache' };
  for (const name of ['content-type', 'content-encoding', 'expires', 'pragma', 'cache-control'])
    if (answer.headers[name]) headers[name] = String(answer.headers[name]);
  return headers;
}

/** GitHub refused: said in tavya's words (never its WWW-Authenticate, which would make Git prompt). */
async function upstreamRefusal(answer: http.IncomingMessage, grant: GatewayGrant): Promise<GatewayError> {
  let text = '';
  for await (const chunk of answer as AsyncIterable<Buffer>) { if (text.length < 2000) text += chunk.toString('utf8'); }
  const said = text.trim().split('\n')[0]?.slice(0, 300);
  if (!grant.upstreamToken && (answer.statusCode === 401 || answer.statusCode === 403 || answer.statusCode === 404))
    return new GatewayError(404, `${grant.slug} is private or does not exist, and tavya's GitHub App does not reach it`);
  if (answer.statusCode === 404) return new GatewayError(404, `GitHub has no ${grant.slug} that tavya's GitHub App can see`);
  if (answer.statusCode === 401 || answer.statusCode === 403)
    return new GatewayError(403, `GitHub refused tavya's GitHub App for ${grant.slug}${said ? `: ${said}` : ''}`);
  return new GatewayError(502, `GitHub answered ${answer.statusCode}${said ? `: ${said}` : ''}`);
}

interface Command { update: RefUpdate; capabilities: string[] }

/** Read a push's pkt-lines up to its flush: the ref updates. Returns them and
 * every byte read, which are sent on before the rest of the body. */
async function readCommands(body: Readable): Promise<{ commands: Command[]; head: Buffer }> {
  let buffered = Buffer.alloc(0);
  let offset = 0;
  const commands: Command[] = [];
  const parse = (): boolean => {
    while (buffered.length - offset >= 4) {
      const length = pktLength(buffered, offset);
      if (length === 0) { offset += 4; return true; }
      if (buffered.length - offset < length) return false;
      // Bytes, not UTF-8: the ref checked is the ref GitHub applies.
      const line = buffered.subarray(offset + 4, offset + length).toString('latin1').replace(/\n$/, '');
      offset += length;
      if (line.startsWith('shallow ')) continue;
      if (line.startsWith('push-cert')) throw new GatewayError(400, 'signed pushes are not taken through tavya');
      const [text, caps] = line.split('\0');
      // Git refuses control characters and spaces in ref names (check-ref-format).
      const match = /^([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) (refs\/[^\x00-\x20\x7f]+)$/.exec(text ?? '');
      if (!match) throw new GatewayError(400, 'not a Git push');
      commands.push({ update: { old: match[1]!, new: match[2]!, ref: match[3]! }, capabilities: caps ? caps.trim().split(/\s+/) : [] });
    }
    return false;
  };
  return new Promise((resolve, reject) => {
    const done = (error?: Error) => {
      body.off('data', onData); body.off('end', onEnd); body.off('error', onError);
      if (error) return reject(error);
      body.pause();
      // What came after the flush (the pack) goes back to be read with the rest.
      if (offset < buffered.length) body.unshift(buffered.subarray(offset));
      resolve({ commands, head: buffered.subarray(0, offset) });
    };
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      try {
        if (parse()) return done();
        if (buffered.length > MAX_COMMAND_BYTES) done(new GatewayError(413, 'a push names too many refs'));
      } catch (error) { done(error as Error); }
    };
    const onEnd = () => done(commands.length || offset ? undefined : new GatewayError(400, 'not a Git push'));
    const onError = (error: Error) => done(error);
    body.on('data', onData); body.on('end', onEnd); body.on('error', onError);
  });
}

/** A pkt-line's length, parsed as Git does: exactly four hex digits; 0 is a
 * flush, 1–3 are not lines a push sends, nor is anything over LARGE_PACKET_MAX. */
export function pktLength(buffer: Buffer, offset = 0): number {
  const text = buffer.toString('latin1', offset, offset + 4);
  if (!/^[0-9a-fA-F]{4}$/.test(text)) throw new GatewayError(400, 'not a Git push: a bad pkt-line length');
  const length = Number.parseInt(text, 16);
  if ((length > 0 && length < 4) || length > MAX_PKT_LINE) throw new GatewayError(400, 'not a Git push: a bad pkt-line length');
  return length;
}

const pkt = (payload: Buffer | string): Buffer => {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  return Buffer.concat([Buffer.from((data.length + 4).toString(16).padStart(4, '0'), 'latin1'), data]);
};

/** Answer a refused push as receive-pack would, so Git prints each ref's
 * reason (`! [remote rejected] main -> main (…)`) and tavya's message. The
 * body is read and dropped first: Git sends it all before it reads an answer. */
async function refusePush(body: Readable, res: http.ServerResponse, capabilities: string[], results: RefResult[], message: string,
  counted: { bytesIn: number }): Promise<void> {
  let dropped = 0;
  await new Promise<void>((resolve) => {
    const finish = () => { body.off('data', onData); resolve(); };
    const onData = (chunk: Buffer) => {
      dropped += chunk.length;
      counted.bytesIn += chunk.length;
      if (dropped > MAX_DRAIN_BYTES) { body.destroy(); finish(); }
    };
    body.on('data', onData);
    body.once('end', finish);
    body.once('error', finish);
    body.once('close', finish);
    body.resume();
  });
  const report = Buffer.concat([pkt('unpack ok\n'),
    ...results.map((result) => pkt(Buffer.concat([Buffer.from(`ng ${result.ref} `, 'latin1'),
      Buffer.from(`${(result.reason ?? 'refused').replace(/\s+/g, ' ').slice(0, 900)}\n`, 'utf8')]))), Buffer.from('0000')]);
  const sideband = capabilities.includes('side-band-64k') || capabilities.includes('side-band');
  const reports = capabilities.includes('report-status') || capabilities.includes('report-status-v2');
  const lines = `tavya: ${message}`.match(/.{1,900}/g) ?? [];
  const answer = sideband
    ? Buffer.concat([
      ...lines.map((line) => pkt(Buffer.concat([Buffer.from([2]), Buffer.from(`${line}\n`, 'utf8')]))),
      ...(reports ? [pkt(Buffer.concat([Buffer.from([1]), report]))] : []),
      Buffer.from('0000')])
    : reports ? report : Buffer.from('0000');
  if (res.destroyed) return;
  res.writeHead(200, { 'content-type': 'application/x-git-receive-pack-result', 'cache-control': 'no-cache' });
  res.end(answer);
}

/** Each ref's result in the end of a push's answer (report-status, possibly inside side-band). */
export function reportedResults(text: string): Map<string, { ok: boolean; reason?: string }> {
  const results = new Map<string, { ok: boolean; reason?: string }>();
  for (const match of text.matchAll(/(?:^|[\x00-\x1f]|[0-9a-f]{4})(ok|ng) (refs\/[^\s\x00]+)(?: ([^\n\x00]*))?\n/g))
    results.set(match[2]!, { ok: match[1] === 'ok', ...(match[3] ? { reason: match[3] } : {}) });
  return results;
}

export { ZERO as ZERO_OBJECT_ID };
