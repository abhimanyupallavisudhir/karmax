// A large upload arriving on a person's computer (#1815, src/relay/transfers.mjs): tavya's browser there streams each
// staged chunk from tavya into a private folder, checks it, and goes on by itself after a drop; the page then gets the
// file by its path. Against a real HTTP server that plays tavya (and its store's short-lived addresses), drops
// connections mid-chunk, damages a chunk, goes away and comes back.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DISK_RESERVE_BYTES, Transfers, announced, keptName } from '../src/relay/transfers.mjs';

const CHUNK = 1024 * 1024;
const sha = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');

let dir: string;
let server: http.Server;
let base = '';
let content: Buffer;
let served: string[];
/** How the next requests misbehave: each entry is used once, in order. */
let faults: Array<'drop' | 'damage' | 'down' | '404'>;
let transfers: Transfers | undefined;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-transfers-'));
  content = crypto.randomBytes(3 * CHUNK + 777);
  served = [];
  faults = [];
  server = http.createServer((req, res) => {
    const url = new URL(req.url!, base);
    // tavya: the relay's own sign-in, then the store's short-lived address for the chunk.
    const chunk = /^\/api\/user\/browser\/uploads\/(pbu_1)\/chunks\/(\d+)$/.exec(url.pathname);
    if (chunk) {
      if (req.headers.authorization !== 'Bearer relay-token') { res.writeHead(401).end('{"error":"sign in"}'); return; }
      const fault = faults[0] === '404' || faults[0] === 'down' ? faults.shift() : undefined;
      if (fault === '404') { res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"No such upload (it may have expired)"}'); return; }
      if (fault === 'down') { req.socket.destroy(); return; }
      res.writeHead(307, { location: `/store/${chunk[2]}?signature=x` }).end();
      return;
    }
    const stored = /^\/store\/(\d+)$/.exec(url.pathname);
    if (stored) {
      // The store's address carries no sign-in of tavya's.
      if (req.headers.authorization) { res.writeHead(400).end('two kinds of authorization'); return; }
      const index = Number(stored[1]);
      served.push(`chunk ${index}`);
      let bytes = content.subarray(index * CHUNK, (index + 1) * CHUNK);
      const fault = faults[0] === 'drop' || faults[0] === 'damage' ? faults.shift() : undefined;
      res.writeHead(200, { 'content-length': String(bytes.length) });
      if (fault === 'drop') { res.write(bytes.subarray(0, 1000)); setTimeout(() => req.socket.destroy(), 20); return; }
      if (fault === 'damage') { bytes = Buffer.from(bytes); bytes[10]! ^= 1; }
      res.end(bytes);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterEach(async () => {
  await transfers?.stop();
  transfers = undefined;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

const file = (over: Record<string, unknown> = {}) => ({ upload: 'pbu_1', name: 'tavya-1.3.2-x64.appx', size: content.length, sha256: sha(content), chunkBytes: CHUNK,
  chunks: Array.from({ length: Math.ceil(content.length / CHUNK) }, (_, n) => sha(content.subarray(n * CHUNK, (n + 1) * CHUNK))), ...over });
const make = (over: Partial<ConstructorParameters<typeof Transfers>[0]> = {}) => {
  const events: Array<Record<string, any>> = [];
  const received: Array<Record<string, unknown>> = [];
  transfers = new Transfers({ dir: path.join(dir, 'uploads'), server: base, token: async () => 'relay-token', onEvent: (event) => events.push({ ...event }),
    onReceived: (said) => received.push(said), retryMaxMs: 50, answerWithinMs: 5000, ...over });
  return { transfers, events, received };
};

describe('receiving a large file', () => {
  it('arrives whole in a private folder under its own name, checked chunk by chunk and as a whole; the page gets its path', async () => {
    const { transfers, events, received } = make();
    const answer = await transfers.receive([file()], { taskId: 'task_1' });
    expect(answer).toEqual({ files: [{ sha256: sha(content), name: 'tavya-1.3.2-x64.appx', state: 'ready', received: content.length, size: content.length }] });
    expect(served).toEqual(['chunk 0', 'chunk 1', 'chunk 2', 'chunk 3']);
    const where = await transfers.path(file(), { tabId: 7 });
    expect(path.basename(where)).toBe('tavya-1.3.2-x64.appx');
    expect(sha(fs.readFileSync(where))).toBe(sha(content));
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.join(dir, 'uploads')).mode & 0o777).toBe(0o700);
      expect(fs.statSync(where).mode & 0o777).toBe(0o600);
    }
    expect(received).toEqual([{ upload: 'pbu_1', sha256: sha(content), name: 'tavya-1.3.2-x64.appx', size: content.length, tasks: ['task_1'] }]);
    expect(events.at(-1)).toMatchObject({ type: 'transfer', state: 'ready', received: content.length });
    expect(events.filter((event) => event.state === 'receiving').map((event) => event.received)).toEqual([0, CHUNK, 2 * CHUNK, 3 * CHUNK, content.length]);
    // Asked again (the agent repeats its call): it is there already, nothing is fetched again.
    expect((await transfers.receive([file()])).files[0]!.state).toBe('ready');
    expect(served).toHaveLength(4);
  });

  it('goes on by itself after drops mid-chunk and while tavya is out of reach, refetching only the chunk under way; a damaged chunk is fetched again', async () => {
    faults = ['drop', 'down', 'down', 'damage', 'drop'];
    const { transfers } = make();
    const answer = await transfers.receive([file()]);
    expect(answer.files[0]).toMatchObject({ state: 'ready' });
    expect(sha(fs.readFileSync(await transfers.path(file())))).toBe(sha(content));
    // Chunk 0: dropped, then (tavya down twice) damaged, then dropped, then whole: no other chunk was fetched twice.
    expect(served).toEqual(['chunk 0', 'chunk 0', 'chunk 0', 'chunk 0', 'chunk 1', 'chunk 2', 'chunk 3']);
  });

  it('answers within its time with how far it got, and goes on; asked again, it waits on the same transfer', async () => {
    faults = ['down', 'down', 'down', 'down', 'down', 'down'];
    const { transfers } = make({ answerWithinMs: 30, retryMaxMs: 40 });
    const first = await transfers.receive([file()]);
    expect(first.files[0]).toMatchObject({ state: 'receiving', received: 0, size: content.length });
    await expect(transfers.path(file())).rejects.toMatchObject({ extra: { code: 'not_received' } });
    // The network is back (nudge): it tries at once instead of waiting out its backoff.
    faults = [];
    transfers.nudge();
    for (let i = 0; i < 100 && (await transfers.receive([file()])).files[0]!.state !== 'ready'; i++) await new Promise((r) => setTimeout(r, 20));
    expect((await transfers.receive([file()])).files[0]!.state).toBe('ready');
  });

  it('stops for good when tavya says the upload is gone, says why, and tries again when asked again', async () => {
    faults = ['404'];
    const { transfers } = make();
    expect((await transfers.receive([file()])).files[0]).toMatchObject({ state: 'failed', error: 'No such upload (it may have expired)' });
    expect((await transfers.receive([file()])).files[0]).toMatchObject({ state: 'ready' });
  });

  it('refuses a file the disk cannot take with room to spare, and a chunk list that does not add up', async () => {
    const { transfers } = make({ freeBytes: async () => DISK_RESERVE_BYTES + content.length - 1 });
    expect((await transfers.receive([file()])).files[0]).toMatchObject({ state: 'failed', error: expect.stringMatching(/not enough free disk on the person’s computer/) });
    expect(served).toEqual([]);
    await expect(transfers.receive([file({ chunks: [] })])).rejects.toThrow(/malformed \(its chunks do not add up to its size\)/);
    expect(announced(file({ sha256: 'nope' }))).toEqual({ error: 'no SHA-256' });
    expect(keptName('../../.bashrc')).toBe('_.._.bashrc');
  });

  it('a file whose chunks all match but whose whole does not is refused, not given to a page', async () => {
    const { transfers } = make();
    const answer = await transfers.receive([file({ sha256: 'f'.repeat(64) })]);
    expect(answer.files[0]).toMatchObject({ state: 'failed', error: expect.stringMatching(/not as it was sent/) });
    expect(fs.readdirSync(path.join(dir, 'uploads'))).toEqual([]);
  });
});

describe('what it keeps', () => {
  it('a file goes once the last tab it was given to closes; one never given, a day after its last use; everything when the relay stops or starts', async () => {
    const { transfers } = make();
    await transfers.receive([file()]);
    const where = await transfers.path(file(), { tabId: 1 });
    await transfers.path(file(), { tabId: 2 });
    expect(transfers.busy()).toBe(true);
    transfers.released(1);
    expect(fs.existsSync(where)).toBe(true);
    transfers.released(2);
    await new Promise((r) => setTimeout(r, 50));
    expect(fs.existsSync(where)).toBe(false);
    expect(transfers.busy()).toBe(false);

    const other = crypto.randomBytes(1000);
    const small = { upload: 'pbu_1', name: 'b.bin', size: 1000, sha256: sha(other), chunkBytes: CHUNK, chunks: [sha(other)] };
    content = other;
    await transfers.receive([small]);
    const kept = await transfers.path(small);
    await transfers.sweep(Date.now() + 23 * 3600_000);
    expect(fs.existsSync(kept)).toBe(true);
    await transfers.sweep(Date.now() + 25 * 3600_000);
    expect(fs.existsSync(kept)).toBe(false);

    await transfers.receive([small]);
    fs.writeFileSync(path.join(dir, 'uploads', 'leftover.part'), 'x');
    await transfers.clear();
    expect(fs.existsSync(path.join(dir, 'uploads'))).toBe(false);
  });
});
