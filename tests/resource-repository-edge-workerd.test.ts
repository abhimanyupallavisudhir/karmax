import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { EDGE_MARKER } from '../src/edge/markers.js';
import { bundleRepositoryEdge } from '../src/ops/repository-edge-deploy.js';
import { serveWorkerd, type WorkerdServer } from './helpers/workerd.js';

/**
 * The resource repositories' edge (src/edge/resource-repository-worker.ts) in
 * workerd, Cloudflare's own runtime, bundled as deployed, against a scripted
 * tavya and store that record exactly what reached them. What the Worker sends
 * on (a length or a chunked stream, the checksum, a redirect left alone) is
 * workerd's to decide, which Node cannot show. tests/resource-repository-edge.test.ts
 * runs restic through the same Worker in workerd against tavya's real
 * repository server.
 */

interface Seen { method: string; url: string; headers: http.IncomingHttpHeaders; body: Buffer }
const seen: Seen[] = [];
/** What the scripted tavya and store answer next, by step. */
let script: { intent: (seen: Seen) => { status: number; headers?: Record<string, string>; body?: string };
  store: { status: number; body?: string } } = { intent: () => ({ status: 202 }), store: { status: 200 } };

let tavya: http.Server;
let base = '';
let edge: WorkerdServer;
const BUILD = 'f'.repeat(64);

beforeAll(async () => {
  tavya = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const entry = { method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks) };
    seen.push(entry);
    if (req.url!.startsWith('/store/')) { res.writeHead(script.store.status).end(script.store.body ?? ''); return; }
    if (req.url!.endsWith('/config') && req.method === 'GET') { res.writeHead(303, { location: 'https://store.example/config?sig=1' }).end(); return; }
    const step = req.headers['x-tavya-edge'];
    if (step === 'intent') {
      const answer = script.intent(entry);
      res.writeHead(answer.status, answer.headers ?? {}).end(answer.body ?? '');
      return;
    }
    if (step === 'stored') { res.writeHead(200).end('recorded'); return; }
    res.writeHead(201).end('relayed');
  });
  await new Promise<void>((resolve) => tavya.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(tavya.address() as AddressInfo).port}`;
  edge = await serveWorkerd({ modules: [{ name: 'worker.js', esModule: await bundleRepositoryEdge() }], bindings: { ORIGIN: `${base}/`, BUILD } });
}, 60_000);
afterAll(() => { edge?.close(); tavya?.closeAllConnections(); tavya?.close(); });
beforeEach(() => {
  seen.length = 0;
  script = { intent: () => ({ status: 202, headers: { 'x-tavya-upload-url': `${base}/store/pack?X-Amz-Signature=abc` } }), store: { status: 200 } };
});

const REPO = '/resource-repositories/resource_a@storage-managed-b';
const sha256 = (data: Buffer) => crypto.createHash('sha256').update(data).digest('hex');

/** A raw HTTP/1.1 request to the Worker: a fixed length or, with `chunked`, none. */
function request(method: string, path: string, options: { body?: Buffer; chunked?: boolean; headers?: Record<string, string> } = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const port = Number(new URL(edge.url).port);
    const req = http.request({ host: '127.0.0.1', port, path, method, agent: false, headers: { authorization: 'Basic dGF2eWE6Z3JhbnQ=',
      ...(options.body && !options.chunked ? { 'content-length': String(options.body.length) } : {}), ...options.headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    // Written before end(), Node sends the body chunked; given to end() alone, it adds the length.
    if (options.body && options.chunked) { req.write(options.body); req.end(); } else req.end(options.body);
  });
}

it('answers / with its marker and the build it was deployed as', async () => {
  const answer = await request('GET', '/');
  expect(answer.body).toBe(`${EDGE_MARKER}\nbuild ${BUILD}\n`);
  expect((await request('GET', '/elsewhere')).status).toBe(404);
});

it('streams an upload to its presigned URL with its length and checksum, not chunked, then tells tavya', async () => {
  const body = crypto.randomBytes(3 * 1024 * 1024 + 5);
  const name = sha256(body);
  const answer = await request('POST', `${REPO}/data/${name}`, { body });
  expect(answer).toMatchObject({ status: 200, body: 'recorded' });
  expect(seen.map((entry) => `${entry.method} ${entry.url.split('?')[0]} ${entry.headers['x-tavya-edge'] ?? ''}`.trim()))
    .toEqual([`POST ${REPO}/data/${name} intent`, 'PUT /store/pack', `POST ${REPO}/data/${name} stored`]);
  const [intent, put, stored] = seen;
  // tavya decides on the grant and the announced length, and never receives the bytes.
  expect(intent!.headers).toMatchObject({ authorization: 'Basic dGF2eWE6Z3JhbnQ=', 'x-tavya-length': String(body.length) });
  expect(intent!.body.length).toBe(0);
  expect(stored!.body.length).toBe(0);
  // A store's presigned PUT needs a Content-Length, not a chunked stream (workerd keeps an incoming body's
  // known length today; FixedLengthStream in the Worker keeps it if that changes).
  expect(put!.headers['content-length']).toBe(String(body.length));
  expect(put!.headers['transfer-encoding']).toBeUndefined();
  expect(put!.headers['x-amz-checksum-sha256']).toBe(Buffer.from(name, 'hex').toString('base64'));
  expect(put!.url).toBe('/store/pack?X-Amz-Signature=abc');
  expect(sha256(put!.body)).toBe(name);
});

it('refuses an upload without a length before asking tavya', async () => {
  const body = crypto.randomBytes(1000);
  const answer = await request('POST', `${REPO}/data/${sha256(body)}`, { body, chunked: true });
  expect(answer.status).toBe(411);
  expect(seen).toEqual([]);
});

it('says when the store refuses content that does not match its name, and when the store fails', async () => {
  const body = crypto.randomBytes(1000);
  script.store = { status: 400, body: '<Error><Code>BadDigest</Code></Error>' };
  expect(await request('POST', `${REPO}/data/${'0'.repeat(64)}`, { body })).toMatchObject({ status: 400, body: 'file content does not match its name' });
  script.store = { status: 503 };
  expect(await request('POST', `${REPO}/data/${sha256(body)}`, { body })).toMatchObject({ status: 502 });
  // Neither was reported to tavya as stored.
  expect(seen.filter((entry) => entry.headers['x-tavya-edge'] === 'stored')).toEqual([]);
});

it('passes tavya\'s refusal back, and an upload to tavya itself when its store cannot verify checksums', async () => {
  const body = crypto.randomBytes(1000);
  script.intent = () => ({ status: 507, body: 'over quota' });
  expect(await request('POST', `${REPO}/data/${sha256(body)}`, { body })).toMatchObject({ status: 507, body: 'over quota' });
  expect(seen.map((entry) => entry.url.split('?')[0])).toEqual([`${REPO}/data/${sha256(body)}`]);
  seen.length = 0;
  script.intent = () => ({ status: 409 });
  expect(await request('POST', `${REPO}/data/${sha256(body)}`, { body })).toMatchObject({ status: 201, body: 'relayed' });
  const relayed = seen.find((entry) => !entry.headers['x-tavya-edge'])!;
  expect(relayed.body.equals(body)).toBe(true);
  expect(relayed.headers['content-length']).toBe('1000');
});

it('leaves tavya\'s redirects (reads from the store) for restic to follow', async () => {
  const answer = await request('GET', `${REPO}/config`);
  expect(answer.status).toBe(303);
  expect(answer.headers.location).toBe('https://store.example/config?sig=1');
  expect(seen.map((entry) => `${entry.method} ${entry.url}`)).toEqual([`GET ${REPO}/config`]);
  expect(seen[0]!.headers.authorization).toBe('Basic dGF2eWE6Z3JhbnQ=');
});
