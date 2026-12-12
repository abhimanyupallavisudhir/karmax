import crypto from 'node:crypto';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signArtifactEdgeToken, type ArtifactEdgeClaims } from '../src/edge/artifact-edge-token.js';
import { ARTIFACT_EDGE_MARKER } from '../src/edge/markers.js';
import { startArtifactEdge, type ArtifactEdgeServer } from './helpers/artifact-edge-workerd.js';

/**
 * The artifact edge Worker in workerd, Cloudflare's own runtime, over a real
 * HTTP/1.1 connection: what a browser receives, not what a Response object in
 * Node holds. Node keeps a Content-Length header on a streamed body; workerd
 * sends a body of unknown length chunked and drops it, so the Node tests
 * (tests/artifact-edge.test.ts) passed while tavya.io's edge answered every
 * whole PDF without a length, and pdf.js, which needs that length to read in
 * ranges, downloaded 43 MB before page 1 (task #1319, 2026-12-08).
 * tests/pdf-ranges-workerd.browser.test.ts shows pdf.js then reading ranges.
 */

const KEY = Buffer.from(crypto.randomBytes(32)).toString('base64url');
const FILE = crypto.randomBytes(512 * 1024 + 17);
const SHA = crypto.createHash('sha256').update(FILE).digest('hex');
const ORIGIN = 'https://tavya.example';
const OBJECT = 'artifacts/o/p/t/review-1/u';
const BUILD = 'b'.repeat(64);

let edge: ArtifactEdgeServer;
let port = 0;
beforeAll(async () => {
  edge = await startArtifactEdge({ objects: { [OBJECT]: FILE }, key: KEY, origin: `${ORIGIN}/`, build: BUILD });
  port = Number(new URL(edge.url).port);
}, 60_000);
afterAll(() => edge?.close());

interface Answer { status: number; headers: http.IncomingHttpHeaders; body: Buffer; aborted: boolean }

/** One HTTP/1.1 request, read to its end or to the connection's failure. */
function get(pathname: string, headers: Record<string, string> = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port, path: pathname, agent: false, headers: { origin: ORIGIN, ...headers } }, (response) => {
      const chunks: Buffer[] = [];
      let aborted = false;
      const done = () => resolve({ status: response.statusCode!, headers: response.headers, body: Buffer.concat(chunks), aborted });
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('aborted', () => { aborted = true; });
      response.on('error', () => { aborted = true; });
      response.on('close', done);
    });
    request.on('error', reject);
  });
}

const claims = (overrides: Partial<ArtifactEdgeClaims> = {}): ArtifactEdgeClaims => ({ key: OBJECT, bytes: FILE.length, sha256: SHA,
  type: 'application/pdf', disposition: 'inline', csp: "sandbox; default-src 'none'", name: 'paper.pdf',
  expiresAt: Date.now() + 3_600_000, ...overrides });
const url = async (overrides?: Partial<ArtifactEdgeClaims>) => `/${await signArtifactEdgeToken(claims(overrides), KEY)}/paper.pdf`;

describe('the artifact edge Worker in workerd', () => {
  it('sends a whole file with its length, not chunked, so pdf.js can read it in ranges', async () => {
    const whole = await get(await url());
    expect(whole.status).toBe(200);
    expect(whole.headers['transfer-encoding']).toBeUndefined();
    expect(whole.headers['content-length']).toBe(String(FILE.length));
    // What pdf.js reads cross-origin before it asks for a range.
    expect(whole.headers['accept-ranges']).toBe('bytes');
    expect(whole.headers['access-control-expose-headers']?.split(/,\s*/)).toEqual(expect.arrayContaining(['accept-ranges', 'content-length', 'content-range']));
    expect(whole.headers['access-control-allow-origin']).toBe(ORIGIN);
    expect(whole.aborted).toBe(false);
    expect(whole.body.equals(FILE)).toBe(true);
  });

  it('answers a range with 206 and its length', async () => {
    const tail = await get(await url(), { range: 'bytes=-1024' });
    expect(tail.status).toBe(206);
    expect(tail.headers['content-range']).toBe(`bytes ${FILE.length - 1024}-${FILE.length - 1}/${FILE.length}`);
    expect(tail.headers['content-length']).toBe('1024');
    expect(tail.headers['transfer-encoding']).toBeUndefined();
    expect(tail.body.equals(FILE.subarray(FILE.length - 1024))).toBe(true);
  });

  it('still fails a whole file whose bytes do not hash to the signed SHA-256, before its last chunk', async () => {
    const wrong = await get(await url({ sha256: '0'.repeat(64) }));
    expect(wrong.status).toBe(200);
    expect(wrong.headers['content-length']).toBe(String(FILE.length));
    expect(wrong.aborted).toBe(true);
    expect(wrong.body.length).toBeLessThan(FILE.length);
    expect(FILE.subarray(0, wrong.body.length).equals(wrong.body)).toBe(true);
  });
});

it('answers / with its marker and the build it was deployed as, which a deploy compares', async () => {
  const answer = await get('/');
  expect(answer.status).toBe(200);
  expect(answer.body.toString()).toBe(`${ARTIFACT_EDGE_MARKER}\nbuild ${BUILD}\n`);
});
