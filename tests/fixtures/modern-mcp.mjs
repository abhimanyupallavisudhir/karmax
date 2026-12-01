/**
 * An MCP server built on the SDK v2 the 2026-07-28 way: it asks its client's
 * person with `input_required` results (never a request of its own), reads
 * who the client is from each request's `_meta`, and serves resources. One
 * factory serves both revisions: `modernHandler({ legacy: 'reject' })` is a
 * server that speaks only 2026-07-28 (as servers will once 2025-11-25 is
 * dropped); over stdio (`node modern-mcp.mjs stdio`) a 2025-11-25 client is
 * asked through the SDK's shim, with real `elicitation/create` requests.
 */
import { McpServer, createMcpHandler, inputRequired, inputResponse, acceptedContent } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod';

export const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

export function modernServer({ era } = {}) {
  const server = new McpServer({ name: 'modern-fixture', version: '2' }, { capabilities: { tools: {}, resources: {} } });
  const text = (value, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(value) }], ...(isError ? { isError: true } : {}) });
  server.registerTool('era', { description: 'Which revision the request speaks', inputSchema: z.object({}),
    annotations: { readOnlyHint: true } }, async () => text({ era }));
  server.registerTool('capabilities', { description: 'What the client declared on this request', inputSchema: z.object({}) },
    async (_args, ctx) => text(ctx.mcpReq.envelope?.clientCapabilities ?? server.server.getClientCapabilities() ?? {}));
  server.registerTool('create_filter', { description: 'Create a filter (asks the user first)', inputSchema: z.object({ from: z.string() }),
    annotations: { destructiveHint: false, idempotentHint: false } }, async ({ from }, ctx) => {
    const answer = inputResponse(ctx.mcpReq.inputResponses, 'confirm');
    if (answer.kind === 'missing') return inputRequired({
      inputRequests: { confirm: inputRequired.elicit({ message: `Create a filter for mail from ${from}?`,
        requestedSchema: { type: 'object', properties: { label: { type: 'string', title: 'Label' } }, required: ['label'] } }) },
      // The server keeps nothing between rounds: what it needs comes back with the answer.
      requestState: JSON.stringify({ from }),
    });
    const state = JSON.parse(ctx.mcpReq.requestState() ?? '{}');
    if (state.from !== from) return text({ error: 'request state mismatch' }, true);
    return text({ created: answer.action === 'accept', action: answer.action, content: acceptedContent(ctx.mcpReq.inputResponses, 'confirm') });
  });
  server.registerTool('open_bank', { description: 'Sends the user to the bank to sign in', inputSchema: z.object({}) }, async (_args, ctx) => {
    const answer = inputResponse(ctx.mcpReq.inputResponses, 'bank');
    if (answer.kind === 'missing') return inputRequired({ inputRequests: { bank: inputRequired.elicitUrl({ message: 'Sign in to your bank', url: 'https://bank.example/authorize?state=modern' }) } });
    return text({ action: answer.action });
  });
  server.registerTool('find_report', { description: 'Finds a report and links it', inputSchema: z.object({}) }, async () => ({ content: [
    { type: 'text', text: 'Found 2 files.' },
    { type: 'resource_link', uri: 'fixture://reports/q3.md', name: 'q3.md', mimeType: 'text/markdown' },
    { type: 'resource_link', uri: 'fixture://images/pixel.png', name: 'pixel.png', mimeType: 'image/png' },
  ] }));
  server.registerResource('report', 'fixture://reports/q3.md', { mimeType: 'text/markdown' },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: '# Q3\nRevenue up.' }] }));
  server.registerResource('pixel', 'fixture://images/pixel.png', { mimeType: 'image/png' },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'image/png', blob: PNG_1PX }] }));
  server.registerResource('big', 'fixture://big.txt', { mimeType: 'text/plain' },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/plain', text: 'x'.repeat(3 * 1024 * 1024) }] }));
  server.registerResource('archive', 'fixture://data.zip', { mimeType: 'application/zip' },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'application/zip', blob: Buffer.from('PK\u0003\u0004 fixture').toString('base64') }] }));
  return server;
}

/** Streamable HTTP, one server per request; `legacy: 'reject'` refuses 2025-11-25 clients. */
export const modernHandler = (options = {}) => createMcpHandler(({ era }) => modernServer({ era }), options);

if (process.argv[2] === 'stdio') serveStdio(({ era }) => modernServer({ era }), process.argv[3] === 'modern-only' ? { legacy: 'reject' } : {});
