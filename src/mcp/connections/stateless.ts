/**
 * MCP 2026-07-28 for one tool call, over Streamable HTTP (wiki
 * features/mcp-elicitation): no session and no `initialize` — every request
 * carries its protocol version, client identity and capabilities in `_meta`,
 * and a server that needs the person answers `resultType: "input_required"`
 * with `inputRequests` (Multi Round-Trip Requests); the client asks, then
 * retries the same call with `inputResponses` and the server's `requestState`
 * echoed unchanged. Google's Workspace servers confirm writes this way.
 *
 * Imports only the SDK's types: the task's runner bundles it. The caller's
 * `fetch` carries credentials and the network guard.
 */
import { McpError } from '@modelcontextprotocol/sdk/types.js';

export const STATELESS_VERSION = '2026-07-28';
const CLIENT_INFO = { name: 'tavya', version: '1' };

export interface StatelessOptions {
  fetch: typeof fetch;
  url: string;
  /** What tavya can do for this call's server (only what reaches a person end to end). */
  capabilities: Record<string, unknown>;
  signal?: AbortSignal;
  onProgress?: (message?: string) => void;
}

let ids = 0;

/** One JSON-RPC request in 2026-07-28 form; resolves to its result (progress on the way to `onProgress`). */
export async function statelessRequest(method: string, params: Record<string, unknown>, options: StatelessOptions): Promise<Record<string, any>> {
  const id = `tavya-${Date.now().toString(36)}-${++ids}`;
  const progressToken = options.onProgress ? id : undefined;
  const body = { jsonrpc: '2.0', id, method, params: { ...params, _meta: {
    ...(params._meta as Record<string, unknown> | undefined),
    'io.modelcontextprotocol/protocolVersion': STATELESS_VERSION,
    'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
    'io.modelcontextprotocol/clientCapabilities': options.capabilities,
    ...(progressToken ? { progressToken } : {}),
  } } };
  const response = await options.fetch(options.url, { method: 'POST', signal: options.signal, body: JSON.stringify(body), headers: {
    'content-type': 'application/json', accept: 'application/json, text/event-stream',
    'mcp-protocol-version': STATELESS_VERSION, 'mcp-method': method,
    ...(method === 'tools/call' && typeof params.name === 'string' ? { 'mcp-name': params.name } : {}) } });
  const type = response.headers.get('content-type') ?? '';
  const messages: any[] = [];
  if (type.includes('text/event-stream') && response.body) {
    // Each event's `data:` lines are one JSON-RPC message; progress comes before the answer.
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffered = '';
    for (;;) {
      const { done, value } = await reader.read();
      buffered += value ?? '';
      let end: number;
      while ((end = buffered.search(/\r?\n\r?\n/)) >= 0) {
        const event = buffered.slice(0, end); buffered = buffered.slice(end).replace(/^\r?\n\r?\n/, '');
        const data = event.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, '')).join('\n');
        if (!data) continue;
        let message: any;
        try { message = JSON.parse(data); } catch { continue; }
        if (message?.method === 'notifications/progress' && message.params?.progressToken === progressToken) options.onProgress?.(message.params?.message);
        else messages.push(message);
        if (message?.id === id) { await reader.cancel().catch(() => {}); return answer(message); }
      }
      if (done) break;
    }
  } else if (type.includes('json')) {
    const message = await response.json().catch(() => undefined);
    if (message) return answer(message);
  }
  if (!response.ok) throw Object.assign(new Error(`MCP server answered HTTP ${response.status}`), { status: response.status });
  throw new Error('The MCP server sent no answer');
}

function answer(message: any): Record<string, any> {
  if (message?.error) throw new McpError(Number(message.error.code) || -32603, String(message.error.message ?? 'MCP error'), message.error.data);
  if (!message?.result || typeof message.result !== 'object') throw new Error('The MCP server sent no result');
  return message.result;
}

/** Whether a server speaks 2026-07-28 (its `server/discover` lists it). Any failure: no. */
export async function speaksStateless(options: Omit<StatelessOptions, 'onProgress'>): Promise<boolean> {
  try {
    const result = await statelessRequest('server/discover', {}, options);
    return Array.isArray(result.supportedVersions) && result.supportedVersions.includes(STATELESS_VERSION);
  } catch { return false; }
}
