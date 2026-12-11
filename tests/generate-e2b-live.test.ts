// generate's large media in a real E2B world (#1396): a 1080p clip (3–8 MB)
// and a PNG reference over ~1.4 MB never got through, because both rode inside
// JSON capped at 2 MiB each way. Here the tool runs as in a turn (the gateway
// reached with the turn's token, src/agent/platform-request.ts) against a
// stand-in for the gateway's generation routes (tests/generate.test.ts runs the
// real ones), and saves into a real sandbox: one clip that fits one piece, one
// that crosses two piece boundaries (assembled in the sandbox and moved into
// place), and a 5 MB PNG reference read from it. Needs KARMAX_RUN_LIVE=1 and
// E2B_API_KEY; one sandbox for about a minute, deleted at the end.
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { liveEnabled } from './helpers/live-gate.js';
import { E2BWorldProvider } from '../src/world/e2b.js';
import { platformToolHandlers } from '../src/agent/tools.js';
import { turnPlatformAccess } from '../src/agent/platform-request.js';
import type { World } from '../src/world/types.js';

const sha = (data: Buffer) => crypto.createHash('sha256').update(data).digest('hex');

describe.skipIf(!liveEnabled() || !process.env.E2B_API_KEY)('generate with large media in an E2B world', () => {
  const clips: Record<string, Buffer> = { 'gen-small': crypto.randomBytes(6 * 1024 * 1024 + 11), 'gen-large': crypto.randomBytes(40 * 1024 * 1024 + 3) };
  const received: Array<{ bytes: number; references: string[] }> = [];
  let gateway: http.Server, world: World;
  beforeAll(async () => {
    gateway = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        if (req.headers.authorization !== 'Bearer turn-token') { res.writeHead(401).end(); return; }
        const match = req.url!.match(/^\/api\/organizations\/org_live\/generations(?:\/([^/?]+)(\/content)?)?/);
        const json = (value: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
        if (match && req.method === 'POST') {
          const body = Buffer.concat(chunks);
          const request = JSON.parse(body.toString('utf8')) as { prompt: string; references?: Array<{ url: string }> };
          received.push({ bytes: body.length, references: (request.references ?? []).map((ref) => sha(Buffer.from(ref.url.split(',')[1]!, 'base64'))) });
          return json({ status: 'pending', jobId: request.prompt === 'large' ? 'gen-large' : 'gen-small', model: 'google/veo-3.1-fast', funding: 'credit' });
        }
        if (match?.[1] && !match[2]) return json({ status: 'completed', jobId: match[1], model: 'google/veo-3.1-fast', outputs: 1, costUsd: 0.9 });
        if (match?.[1] && match[2]) {
          const clip = clips[match[1]]!;
          res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(clip.length) });
          // As OpenRouter streams it: in pieces.
          for (let offset = 0; offset < clip.length; offset += 256 * 1024) res.write(clip.subarray(offset, offset + 256 * 1024));
          return res.end();
        }
        res.writeHead(404).end();
      });
    });
    await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', () => resolve()));
    process.env.KARMAX_GATEWAY_URL = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
    process.env.KARMAX_MEDIA_POLL_MS = '1';
    world = await new E2BWorldProvider(undefined, undefined, undefined, () => ({ provider: 'e2b', apiKey: process.env.E2B_API_KEY!, config: {} }))
      .create({ taskId: `generate-live-${Date.now()}`, base: 'main' });
    console.log('E2B sandbox', (await world.exec('bash', ['-lc', 'echo $E2B_SANDBOX_ID'])).stdout.trim());
  }, 5 * 60_000);
  afterAll(async () => {
    await world?.destroy().catch((error) => console.error('could not delete the sandbox', error));
    delete process.env.KARMAX_GATEWAY_URL; delete process.env.KARMAX_MEDIA_POLL_MS;
    await new Promise((resolve) => gateway?.close(resolve));
  }, 2 * 60_000);

  const generate = (args: Record<string, unknown>) => platformToolHandlers(world as any,
    { ...turnPlatformAccess({ token: 'turn-token' }), emit: () => {} } as any).generate!({ organization_id: 'org_live', kind: 'video', ...args });
  const remoteSha = async (file: string) => (await world.exec('sha256sum', ['--', file], { cwd: world.handle.root })).stdout.split(' ')[0];

  it('sends a 5 MB PNG reference from the sandbox and saves a 6 MiB clip into it byte-exact', async () => {
    const reference = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n'), crypto.randomBytes(5_000_000 - 8)]);
    await world.writeFileBuffer!('refs/board.png', reference);
    const started = Date.now();
    const result = JSON.parse(await generate({ prompt: 'small', path: 'clips/small', references: [{ path: 'refs/board.png', role: 'first_frame' }] }));
    console.log('6 MiB clip saved in', Date.now() - started, 'ms');
    expect(result).toMatchObject({ status: 'completed', saved: ['clips/small.mp4'] });
    expect(received[0]!.bytes).toBeGreaterThan(2 * 1024 * 1024);
    expect(received[0]!.references).toEqual([sha(reference)]);
    expect(await remoteSha('clips/small.mp4')).toBe(sha(clips['gen-small']!));
    expect((await world.readFileBuffer('clips/small.mp4')).equals(clips['gen-small']!)).toBe(true);
  }, 5 * 60_000);

  it('assembles a 40 MiB clip in the sandbox, replacing the old file only once it is whole', async () => {
    await world.writeFile('clips/large.mp4', 'the old clip');
    const started = Date.now();
    const result = JSON.parse(await generate({ prompt: 'large', path: 'clips/large.mp4' }));
    console.log('40 MiB clip saved in', Date.now() - started, 'ms');
    expect(result).toMatchObject({ status: 'completed', saved: ['clips/large.mp4'] });
    expect(await remoteSha('clips/large.mp4')).toBe(sha(clips['gen-large']!));
    const listed = await world.exec('bash', ['-lc', 'ls -A clips; ls -A .karmax-injection | grep -c resource-chunk || true'], { cwd: world.handle.root });
    expect(listed.stdout.trim().split('\n')).toEqual(['large.mp4', 'small.mp4', '0']);
  }, 10 * 60_000);
});
