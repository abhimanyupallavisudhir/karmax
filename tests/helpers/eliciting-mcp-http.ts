/**
 * The eliciting MCP fixture (tests/fixtures/eliciting-mcp.mjs) over real
 * Streamable HTTP on loopback, one session per client, and the public-network
 * guard routed to it for `https://mail.example`. Elicitation needs sessions:
 * the client's answer is its own POST, which must reach the same server.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { vi } from 'vitest';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import * as network from '../../src/mcp/connections/http.js';
// @ts-expect-error a plain .mjs fixture
import { elicitingServer } from '../fixtures/eliciting-mcp.mjs';

export const ELICITING_URL = 'https://mail.example/mcp';

export async function startElicitingServer(options: { quickTimeoutMs?: number; /** Open a session's GET stream this late, as a busy server does. */ streamDelayMs?: number } = {}) {
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const server = http.createServer(async (req, res) => {
    const id = req.headers['mcp-session-id'];
    let transport = typeof id === 'string' ? sessions.get(id) : undefined;
    if (!transport) {
      transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => crypto.randomUUID(),
        onsessioninitialized: (sid) => { sessions.set(sid, transport!); } });
      await elicitingServer(options).connect(transport);
    }
    if (req.method === 'GET' && options.streamDelayMs) await new Promise((resolve) => setTimeout(resolve, options.streamDelayMs));
    await transport.handleRequest(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  vi.spyOn(network, 'publicStreamFetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== 'https://mail.example') throw new Error(`Unexpected request ${request.url}`);
    const body = ['GET', 'HEAD'].includes(request.method) ? undefined : await request.arrayBuffer();
    return fetch(origin + url.pathname + url.search, { method: request.method, headers: request.headers, body, signal: request.signal });
  });
  return {
    sessions,
    async close() {
      for (const transport of sessions.values()) await transport.close().catch(() => {});
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
