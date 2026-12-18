import type http from 'node:http';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { createPlatformMcpServer, httpOps } from './mcp.js';
import { BRAND } from '../domain/brand.js';

/**
 * tavya as a remote MCP server: `https://tavya.io/mcp` (Streamable HTTP,
 * stateless). It speaks MCP 2026-07-28 to a client that asks for it, and
 * 2025-11-25 (no session) to one that initializes. Clients add it with
 * `claude mcp add --transport http tavya https://tavya.io/mcp` and sign in with
 * OAuth (`oauth-routes.ts`), or send `Authorization: Bearer $TAVYA_TOKEN`.
 *
 * The tools are the platform MCP's own definitions, minus those bound to a
 * calling task. Every call goes through the gateway's `/api` with the caller's
 * own bearer, so a tool can do exactly what that person's (or token's)
 * capabilities allow there, checked by the same route bindings as the console.
 */
/** The tools `/mcp` offers: the platform's, minus those bound to a calling task.
 * What each tells a client (title, hints, result shape) is in mcp-tool-notes.ts:
 * directories of MCP servers (Claude's among them) require the hints of every
 * tool, and clients ask the person before a call accordingly. */
export const REMOTE_MCP_TOOL_NAMES = ['create_task', 'list_tasks', 'get_task', 'search_tasks', 'find_task', 'list_tags', 'tag_task', 'set_task_priority',
  'signal_task', 'stop_agent', 'message_agent', 'get_conversation', 'list_agents', 'fork_agent', 'list_events', 'attention_report', 'metrics_report', 'update_status', 'read_working_memory', 'update_working_memory', 'long_running', 'reorder_queue',
  'read_memory', 'search_memory', 'describe_platform', 'platform_request', 'list_connections', 'generate', 'verify_resource_revision', 'import_files',
  'list_world_providers', 'computer_route', 'connect_world_provider', 'test_world_provider', 'disconnect_world_provider', 'get_execution_policy', 'set_execution_policy',
  // Memory's tools by their names from before (src/domain/memory-tools.ts): listed last.
  'read_wiki', 'search_wiki', 'read_notes', 'update_notes'] as const;

export const REMOTE_MCP_TOOLS: ReadonlySet<string> = new Set(REMOTE_MCP_TOOL_NAMES);

const MAX_BODY_BYTES = 4 * 1024 * 1024;

let cachedServerCard: Promise<Record<string, unknown>> | undefined;

/** SEP-1649 static server card (`/.well-known/mcp/server-card.json`): lets MCP
 * directories and scanners discover tavya's remote tools and OAuth requirement
 * without failing on `/mcp`'s 401 challenge. Built once from the live server's
 * own `tools/list`, so it can never drift from `/mcp`. */
export function remoteMcpServerCard(): Promise<Record<string, unknown>> {
  return cachedServerCard ??= (async () => {
    const handler = createMcpHandler(() => createPlatformMcpServer({} as never, { tools: REMOTE_MCP_TOOLS, structured: true, name: BRAND }));
    try {
      const res = await handler.fetch(new Request('http://mcp.local/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      }));
      const raw = await res.text();
      const jsonLine = raw.trim().startsWith('{') ? raw : raw.split('\n').find((line) => line.startsWith('data: '))?.slice(6) ?? '{}';
      const parsed = JSON.parse(jsonLine) as { result?: { tools?: unknown[] } };
      return {
        serverInfo: { name: BRAND, version: '1.0.0' },
        authentication: { required: true, schemes: ['oauth2'] },
        tools: parsed.result?.tools ?? [],
        resources: [],
        prompts: [],
      };
    } finally {
      await handler.close();
    }
  })();
}

export async function serveRemoteMcp(req: http.IncomingMessage, res: http.ServerResponse, options: {
  /** The verified bearer the client sent. */
  bearer: string;
  /** Where this gateway answers its own `/api`. */
  apiBaseUrl: string;
  /** Headers that mark the loopback calls as this gateway's own. */
  internalHeaders: Record<string, string>;
}): Promise<void> {
  if (req.method !== 'POST') {
    // Stateless: no server-initiated stream and no session to delete.
    res.writeHead(405, { allow: 'POST', 'content-type': 'application/json' });
    return void res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null }));
  }
  let body: Buffer;
  try { body = await readBody(req); } catch (e) {
    res.writeHead(413, { 'content-type': 'application/json' });
    return void res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: e instanceof Error ? e.message : 'Parse error' }, id: null }));
  }
  const ops = httpOps(options.apiBaseUrl, options.bearer, options.internalHeaders);
  // One server per request, for whichever revision the request speaks.
  const handler = createMcpHandler(() => createPlatformMcpServer(ops, { tools: REMOTE_MCP_TOOLS, structured: true, name: BRAND }));
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  const aborted = new AbortController();
  res.once('close', () => { aborted.abort(); void handler.close(); });
  const response = await handler.fetch(new Request(`http://mcp.local${req.url ?? '/mcp'}`, { method: 'POST', headers, body, signal: aborted.signal }));
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (!response.body) return void res.end();
  try { for await (const chunk of response.body) res.write(chunk); } catch { /* the client went away */ }
  res.end();
}

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > MAX_BODY_BYTES) throw new Error('Request body too large');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}
