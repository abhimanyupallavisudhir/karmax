/**
 * A stand-in for Google's Workspace MCP servers (gmailmcp.googleapis.com), as
 * developers.google.com/workspace/guides/mcp-elicitation describes them: MCP
 * 2026-07-28, stateless (no session), `server/discover`; a write that needs
 * the person answers `input_required` with an `approval_choice` form and a
 * `requestState` bound to the call's arguments, and runs only when retried
 * with that state and an Allow; without the capability declared in `_meta`
 * it refuses (-32021). Served on loopback; `https://gmail.example` reaches it.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { vi } from 'vitest';
import * as network from '../../src/mcp/connections/http.js';

export const GOOGLE_URL = 'https://gmail.example/mcp/v1';

export async function startFakeGoogle() {
  const seen: Array<{ method: string; headers: http.IncomingHttpHeaders; params: any }> = [];
  const created: unknown[] = [];
  const sign = (value: string) => crypto.createHmac('sha256', 'server-secret').update(value).digest('hex');
  const server = http.createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    const message = JSON.parse(text);
    seen.push({ method: message.method, headers: req.headers, params: message.params });
    const reply = (result: unknown, sse = false) => {
      const body = JSON.stringify({ jsonrpc: '2.0', id: message.id, ...(result && typeof result === 'object' && 'error' in (result as any) ? result as any : { result }) });
      if (sse) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(`event: message\ndata: ${body}\n\n`); }
      else { res.writeHead(200, { 'content-type': 'application/json' }); res.end(body); }
    };
    if (message.method === 'initialize') return reply({ protocolVersion: '2025-11-25', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'StatelessServer', version: 'ESF' } });
    if (message.method === 'server/discover') return reply({ supportedVersions: ['2025-11-25', '2026-07-28'], capabilities: { tools: { listChanged: false } }, resultType: 'complete', ttlMs: 0, cacheScope: 'public' });
    if (message.method !== 'tools/call') return reply({ error: { code: -32601, message: 'Method not supported' } });
    const { name, arguments: args, requestState, inputResponses, _meta } = message.params ?? {};
    const stateless = req.headers['mcp-protocol-version'] === '2026-07-28';
    if (stateless && (req.headers['mcp-method'] !== 'tools/call' || req.headers['mcp-name'] !== name))
      return reply({ error: { code: -32020, message: 'Header mismatch' } });
    // A session client (2025-11-25) declared its capabilities once, to a server that keeps no session.
    if (!stateless || !_meta?.['io.modelcontextprotocol/clientCapabilities']?.elicitation?.form)
      return reply({ error: { code: -32021, message: 'This action requires user confirmation, which this client does not support.', data: { requiredCapabilities: { elicitation: { form: {} } } } } });
    const binding = JSON.stringify([name, args]);
    const choice = inputResponses?.approval_choice;
    if (!requestState || !choice) {
      const state = JSON.stringify({ elicitationId: crypto.randomUUID(), requestBinding: sign(binding) });
      return reply({ resultType: 'input_required', requestState: state, inputRequests: { approval_choice: { method: 'elicitation/create', params: { mode: 'form',
        message: `**Create filter** for mail from \`${args?.criteria?.from}\` → label ${args?.action?.addLabel}`,
        requestedSchema: { type: 'object', required: ['approval_choice'], properties: { approval_choice: { type: 'string', title: 'Allow Gmail to create this filter?',
          enum: ['ALLOW_ONCE', 'ALLOW_TOOL_ALWAYS', 'DENY_ONCE'], enumNames: ['Allow once', 'Always allow this tool', 'Deny'] } } } } } } }, true);
    }
    if (JSON.parse(requestState).requestBinding !== sign(binding)) return reply({ error: { code: -32602, message: 'Request binding mismatch' } });
    if (choice.action !== 'accept' || choice.content?.approval_choice === 'DENY_ONCE')
      return reply({ resultType: 'complete', isError: true, content: [{ type: 'text', text: 'Action canceled. The user declined the confirmation request.' }] }, true);
    created.push(args);
    return reply({ resultType: 'complete', content: [{ type: 'text', text: JSON.stringify({ id: `filter-${created.length}`, criteria: args.criteria }) }] }, true);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  vi.spyOn(network, 'publicStreamFetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== 'https://gmail.example') throw new Error(`Unexpected request ${request.url}`);
    return fetch(origin + url.pathname, { method: request.method, headers: request.headers, body: await request.text(), signal: request.signal });
  });
  return { seen, created, close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); } };
}
