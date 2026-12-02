/**
 * An MCP server that asks its client's person things (elicitation, spec
 * 2025-11-25), like Google's Gmail server before it creates a filter. Run
 * with `stdio` to serve on stdin/stdout (the task runner's Tools connections);
 * import `elicitingServer` to serve it over Streamable HTTP (app connections).
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema, UrlElicitationRequiredError } from '@modelcontextprotocol/sdk/types.js';

export const FILTER_SCHEMA = {
  type: 'object',
  properties: {
    label: { type: 'string', title: 'Label', description: 'Label to apply' },
    keep: { type: 'integer', title: 'Keep', minimum: 1, maximum: 10 },
    archive: { type: 'boolean', title: 'Skip the inbox', default: false },
    apiToken: { type: 'string', title: 'API token' },
    colour: { type: 'string', enum: ['red', 'blue'], enumNames: ['Red', 'Blue'] },
  },
  required: ['label'],
};

export function elicitingServer({ quickTimeoutMs = 200 } = {}) {
  const server = new Server({ name: 'eliciting-fixture', version: '1' }, { capabilities: { tools: {} } });
  const text = (value, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(value) }], ...(isError ? { isError: true } : {}) });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [
    { name: 'create_filter', description: 'Create a filter (asks the user first)', inputSchema: { type: 'object', properties: { from: { type: 'string' } } },
      annotations: { destructiveHint: false, idempotentHint: false }, outputSchema: { type: 'object', properties: { action: { type: 'string' } } } },
    { name: 'quick_confirm', description: 'Asks, but gives up on the answer quickly', inputSchema: { type: 'object', properties: { from: { type: 'string' } } } },
    { name: 'open_bank', description: 'Sends the user to the bank to sign in', inputSchema: { type: 'object' } },
    { name: 'needs_bank', description: 'Refuses until the user signed in at the bank', inputSchema: { type: 'object' } },
    { name: 'capabilities', description: 'What the client declared', inputSchema: { type: 'object' } },
    { name: 'archive_thread', description: 'Archive a thread (asks for a plain confirmation)', inputSchema: { type: 'object', properties: { thread: { type: 'string' } } } },
    { name: 'share_contact', description: 'Asks the user for their phone number', inputSchema: { type: 'object' } },
  ] }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const args = request.params.arguments ?? {};
    switch (request.params.name) {
      case 'capabilities': return text(server.getClientCapabilities() ?? {});
      case 'create_filter': {
        // As Gmail does: no confirmation, no filter.
        if (!server.getClientCapabilities()?.elicitation) return text({ error: 'This action requires user confirmation, which this client does not support. Use a client that supports form elicitation to perform this action.' }, true);
        const answer = await server.elicitInput({ mode: 'form', message: `Create a filter for mail from ${args.from}?`, requestedSchema: FILTER_SCHEMA });
        return text({ created: answer.action === 'accept', ...answer });
      }
      case 'quick_confirm': {
        try {
          const answer = await server.elicitInput({ mode: 'form', message: `Quick: allow ${args.from}?`, requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' } } } }, { timeout: quickTimeoutMs });
          return text(answer);
        } catch { return text({ error: 'Timed out waiting for the user' }, true); }
      }
      case 'archive_thread': {
        const answer = await server.elicitInput({ mode: 'form', message: `Archive thread ${args.thread}?`,
          requestedSchema: { type: 'object', properties: { confirm: { type: 'boolean', title: 'Confirm' }, note: { type: 'string', title: 'Note' } } } });
        return text(answer);
      }
      case 'share_contact': {
        const answer = await server.elicitInput({ mode: 'form', message: 'Which phone number should the courier call?',
          requestedSchema: { type: 'object', properties: { phone: { type: 'string', title: 'Phone number' } }, required: ['phone'] } });
        return text(answer);
      }
      case 'open_bank': {
        const answer = await server.elicitInput({ mode: 'url', message: 'Sign in to your bank', url: 'https://bank.example/authorize?state=fixture', elicitationId: 'bank-1' });
        return text(answer);
      }
      case 'needs_bank':
        throw new UrlElicitationRequiredError([{ mode: 'url', message: 'Sign in to your bank first', url: 'https://bank.example/authorize?state=required', elicitationId: 'bank-2' }]);
      default: return text({ error: 'unknown tool' }, true);
    }
  });
  return server;
}

if (process.argv[2] === 'stdio') await elicitingServer().connect(new StdioServerTransport());
