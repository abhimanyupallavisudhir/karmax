import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { agentMailIngestKey } from '../src/autonomy/agent-mail.js';
import { AGENT_MAIL_MAX_BYTES, MAIL_FROM_HEADER, MAIL_SIGNATURE_HEADER, MAIL_TO_HEADER, verifyMail } from '../src/edge/agent-mail-signature.js';
import { bundleMailEdge } from '../src/ops/agent-mail-edge-deploy.js';
import { serveWorkerd, type WorkerdServer } from './helpers/workerd.js';

/**
 * Agent mail's Email Worker (src/edge/agent-mail-worker.ts) in workerd,
 * Cloudflare's own runtime, bundled as deployed. Email Routing's trigger is
 * Cloudflare's and workerd cannot raise it, so a harness module inside workerd
 * hands the Worker's `email` handler the message Email Routing would (envelope,
 * raw stream, size, setReject). Everything the Worker does with it runs in
 * workerd: reading the raw stream, signing with Web Crypto, posting to tavya.
 * tavya (here a Node server) checks the signature with Node's crypto, as the
 * real ingest route does, so the two runtimes must agree on every byte.
 */

const DOMAIN = 'mail.tavyausercontent.test';
const KEY = agentMailIngestKey({ KARMAX_AUTH_SECRET: 'm'.repeat(48) });
const HARNESS = `
import worker from './worker.js';
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/email') return new Response('harness');
    let rejected = null;
    const message = { from: url.searchParams.get('from'), to: url.searchParams.get('to'),
      rawSize: Number(url.searchParams.get('size') ?? request.headers.get('content-length')),
      raw: request.body, setReject(reason) { rejected = reason; } };
    try {
      await worker.email(message, env);
      return Response.json({ rejected });
    } catch (error) {
      return Response.json({ rejected, error: String(error && error.message || error) });
    }
  },
};`;

interface Delivery { headers: http.IncomingHttpHeaders; body: Buffer; at: number }
const deliveries: Delivery[] = [];
let ingestStatus = 202;
let tavya: http.Server;
let edge: WorkerdServer;

beforeAll(async () => {
  tavya = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    deliveries.push({ headers: req.headers, body: Buffer.concat(chunks), at: Date.now() });
    res.writeHead(req.url === '/api/agent-mail/ingest' ? ingestStatus : 404).end();
  });
  await new Promise<void>((resolve) => tavya.listen(0, '127.0.0.1', resolve));
  const ingest = `http://127.0.0.1:${(tavya.address() as AddressInfo).port}/api/agent-mail/ingest`;
  edge = await serveWorkerd({ modules: [{ name: 'harness.js', esModule: HARNESS }, { name: 'worker.js', esModule: await bundleMailEdge() }],
    bindings: { INGEST_URL: ingest, MAIL_DOMAIN: DOMAIN, INGEST_SECRET: KEY } });
}, 60_000);
afterAll(() => { edge?.close(); tavya?.closeAllConnections(); tavya?.close(); });
beforeEach(() => { deliveries.length = 0; ingestStatus = 202; });

/** Email Routing hands the Worker one message. */
async function receive(to: string, raw: Buffer, options: { from?: string; size?: number } = {}): Promise<{ rejected: string | null; error?: string }> {
  const query = new URLSearchParams({ from: options.from ?? 'Bounce+1@GitHub.test', to, ...(options.size !== undefined ? { size: String(options.size) } : {}) });
  const response = await fetch(`${edge.url}/email?${query}`, { method: 'POST', body: new Uint8Array(raw) });
  return response.json() as Promise<{ rejected: string | null; error?: string }>;
}

function mime(bytes: number): Buffer {
  const head = Buffer.from(`From: GitHub <noreply@github.test>\r\nTo: agent-abc@${DOMAIN}\r\nSubject: =?UTF-8?B?w5xiZXJwcsO8ZnVuZw==?=\r\n`
    + 'Content-Type: application/octet-stream\r\nContent-Transfer-Encoding: binary\r\n\r\n', 'latin1');
  return Buffer.concat([head, crypto.randomBytes(Math.max(0, bytes - head.length))]);
}

it('posts the raw message unchanged to tavya, signed so that Node verifies what workerd signed', async () => {
  const raw = mime(300 * 1024); // binary bytes, not only ASCII
  const before = Date.now();
  expect(await receive(`Agent-ABC@${DOMAIN.toUpperCase()}`, raw)).toEqual({ rejected: null });
  expect(deliveries).toHaveLength(1);
  const [delivery] = deliveries;
  expect(delivery!.body.equals(raw)).toBe(true);
  expect(delivery!.headers['content-type']).toBe('message/rfc822');
  expect(delivery!.headers[MAIL_TO_HEADER]).toBe(`agent-abc@${DOMAIN}`);
  expect(delivery!.headers[MAIL_FROM_HEADER]).toBe('bounce+1@github.test');
  const signature = String(delivery!.headers[MAIL_SIGNATURE_HEADER]);
  expect(Number(/^t=(\d+),/.exec(signature)?.[1]) * 1000).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000);
  expect(await verifyMail(KEY, signature, `agent-abc@${DOMAIN}`, 'bounce+1@github.test', new Uint8Array(delivery!.body))).toBe(true);
  // Altered in any part, it no longer verifies.
  expect(await verifyMail(KEY, signature, `agent-abd@${DOMAIN}`, 'bounce+1@github.test', new Uint8Array(delivery!.body))).toBe(false);
  expect(await verifyMail(`${KEY}x`, signature, `agent-abc@${DOMAIN}`, 'bounce+1@github.test', new Uint8Array(delivery!.body))).toBe(false);
});

it('rejects mail for any other domain, and mail larger than tavya takes, without posting it', async () => {
  expect(await receive('agent-abc@elsewhere.test', mime(1000))).toEqual({ rejected: 'No such mailbox here' });
  expect(await receive(`agent-abc@x${DOMAIN}`, mime(1000))).toEqual({ rejected: 'No such mailbox here' });
  expect(await receive(`agent-abc@${DOMAIN}`, mime(1000), { size: AGENT_MAIL_MAX_BYTES + 1 })).toEqual({ rejected: 'Message too large' });
  // A message larger than its stated size is caught once read.
  expect(await receive(`agent-abc@${DOMAIN}`, mime(AGENT_MAIL_MAX_BYTES + 1), { size: 1000 })).toEqual({ rejected: 'Message too large' });
  expect(deliveries).toEqual([]);
});

it('bounces what tavya refuses as too large, and leaves a message tavya cannot take now unaccepted', async () => {
  ingestStatus = 413;
  expect(await receive(`agent-abc@${DOMAIN}`, mime(1000))).toEqual({ rejected: 'Message too large' });
  ingestStatus = 503;
  // Thrown: Email Routing does not accept the message, so the sender retries rather than losing it.
  expect(await receive(`agent-abc@${DOMAIN}`, mime(1000))).toEqual({ rejected: null, error: 'tavya did not take the message (503)' });
  expect(deliveries).toHaveLength(2);
});
