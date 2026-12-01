/** Runs ONLY in the task execution environment. Never import into the worker. */
import fs from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema, ListResourcesRequestSchema, ReadResourceRequestSchema,
  ListResourceTemplatesRequestSchema, ListPromptsRequestSchema, GetPromptRequestSchema,
  ToolListChangedNotificationSchema, ResourceListChangedNotificationSchema, PromptListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import crypto from 'node:crypto';
import path from 'node:path';
import { publicStreamFetch } from './http.js';
import { ELICITATION_CAPABILITY, ElicitingCalls, type AskResult } from './elicit-call.js';
import { sessionStream } from './session-stream.js';
import { speaksStateless } from './stateless.js';

/** Progress for the harness's call, when it asked for progress (its token). */
function progressTo(token: string | number | undefined, extra: { sendNotification: (n: any) => Promise<void> }) {
  if (token === undefined) return undefined;
  let progress = 0;
  return (message?: string) => { void extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: ++progress, ...(message ? { message } : {}) } }).catch(() => {}); };
}

/**
 * Hand a server's question to the host: a request file in the watched
 * directory, then the host's answer beside it, signed with the turn's key so
 * that nothing else in this computer can answer for the person.
 */
async function askHost(where: { dir: string; key: string; connectionId: string }, params: unknown, binding: { tool: string; args: unknown } | undefined,
  stop: AbortSignal): Promise<AskResult> {
  const id = crypto.randomBytes(12).toString('hex');
  const request = path.join(where.dir, `${id}.req.json`);
  fs.writeFileSync(`${request}.tmp`, JSON.stringify({ id, connectionId: where.connectionId, params, ...binding }), { mode: 0o600 });
  fs.renameSync(`${request}.tmp`, request);
  const answer = path.join(where.dir, `${id}.res.json`);
  const key = crypto.createPublicKey(where.key);
  // The host answers within its own wait (two minutes) plus its polling; past this, nobody will.
  let until = Date.now() + 5 * 60_000;
  let stopped = false;
  while (Date.now() < until) {
    // The call is over: the host stops waiting for the person (and says so, briefly).
    if (stop.aborted && !stopped) { stopped = true; fs.writeFileSync(path.join(where.dir, `${id}.cancel`), '', { mode: 0o600 }); until = Math.min(until, Date.now() + 30_000); }
    if (fs.existsSync(answer)) {
      let written: { payload?: unknown; signature?: unknown };
      // Still being written: read it again next time.
      try { written = JSON.parse(fs.readFileSync(answer, 'utf8')); } catch { await new Promise((resolve) => setTimeout(resolve, 250)); continue; }
      const { payload, signature } = written;
      fs.rmSync(answer, { force: true });
      if (typeof payload === 'string' && typeof signature === 'string' && crypto.verify(null, Buffer.from(payload), key, Buffer.from(signature, 'base64'))) {
        const value = JSON.parse(payload);
        if (value.id === id) return value.outcome as AskResult;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  fs.rmSync(request, { force: true });
  return stopped ? { waiting: { id, text: 'Not done yet: the server asked a person to confirm, and they have not answered. Do not repeat the call now; you will be told when they answer.' } }
    : { answer: { action: 'cancel' } };
}

function currentConfig() {
  const value = JSON.parse(fs.readFileSync(process.argv[2]!, 'utf8'));
  if (value.revoked || !Number.isFinite(value.leaseExpiresAt) || value.leaseExpiresAt < Date.now()) throw new Error('Connection lease ended');
  return value;
}
const config = currentConfig();
const authenticatedFetch: typeof fetch = (input, init) => {
  const request = new Request(input, init);
  if (new URL(request.url).origin !== new URL(config.transport.url).origin) throw new Error('MCP endpoint changed origin');
  const headers = new Headers(request.headers);
  for (const [name, value] of Object.entries(currentConfig().secrets ?? {})) headers.set(name, String(value));
  return publicStreamFetch(new Request(request, { headers }));
};
// A server may ask the person something (elicitation) only where tavya was given a way to ask them:
// the host watches `elicitation.dir` and answers there, signed (wiki features/mcp-elicitation).
const elicitation: { dir: string; key: string; connectionId: string } | undefined = config.elicitation;
const asks = elicitation ? new ElicitingCalls((params, binding, stop) => askHost(elicitation, params, binding, stop)) : undefined;
const client = new Client({ name: 'tavya-connection', version: '1' }, { capabilities: asks ? { ...ELICITATION_CAPABILITY } : {} });
asks?.install(client);
const stream = sessionStream(authenticatedFetch);
const cleanEnv = { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp',
  ...config.transport.env, ...config.secrets };
const transport = config.transport.type === 'stdio'
  ? new StdioClientTransport({ command: config.transport.command, args: config.transport.args.map((arg: string) => arg.replace(/\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}/g, (_: string, key: string) => { if (!(key in config.secrets)) throw new Error('Missing argument secret'); return config.secrets[key]; })), env: cleanEnv, stderr: 'ignore' })
  : config.transport.type === 'sse'
    ? new SSEClientTransport(new URL(config.transport.url), { fetch: authenticatedFetch, eventSourceInit: { fetch: authenticatedFetch } } as any)
    : new StreamableHTTPClientTransport(new URL(config.transport.url), { fetch: stream.fetch });
let inflight = 0;
async function bounded<T>(run: () => Promise<T>): Promise<T> {
  if (inflight >= 8) throw new Error('Connection is busy; retry shortly');
  inflight++;
  try {
    const value = await run();
    if (Buffer.byteLength(JSON.stringify(value)) > 2 * 1024 * 1024) throw new Error('MCP response exceeds 2 MiB');
    return value;
  } finally { inflight--; }
}
const startup = setTimeout(() => process.exit(1), 60_000);
try { await client.connect(transport); if (asks && config.transport.type === 'http') await stream.ready(); } catch { console.error('MCP connection failed. Check the connection settings and credentials.'); process.exit(1); }
clearTimeout(startup);
const caps = client.getServerCapabilities();
const server = new Server({ name: 'tavya-connection', version: '1' }, { capabilities: {
  ...(caps?.tools ? { tools: { listChanged: true } } : {}), ...(caps?.resources ? { resources: { listChanged: true } } : {}), ...(caps?.prompts ? { prompts: { listChanged: true } } : {}),
} });
// A server whose tools (resources, prompts) change says so; the harness re-reads them.
client.setNotificationHandler(ToolListChangedNotificationSchema, () => server.sendToolListChanged());
client.setNotificationHandler(ResourceListChangedNotificationSchema, () => server.sendResourceListChanged());
client.setNotificationHandler(PromptListChangedNotificationSchema, () => server.sendPromptListChanged());
if (caps?.tools) server.setRequestHandler(ListToolsRequestSchema, (r) => bounded(() => client.listTools(r.params)));
// The harness's cancellation reaches the server (notifications/cancelled), and progress extends the call.
// A server that speaks 2026-07-28 asks its questions as results of the call (stateless.ts), not in this session.
const stateless = asks && config.transport.type === 'http'
  && await speaksStateless({ fetch: authenticatedFetch, url: config.transport.url, capabilities: { ...ELICITATION_CAPABILITY } });
if (caps?.tools) server.setRequestHandler(CallToolRequestSchema, (r, extra) => bounded(() => asks
  ? stateless
    ? asks.callStateless({ fetch: authenticatedFetch, url: config.transport.url }, r.params, { signal: extra.signal, onProgress: progressTo(r.params._meta?.progressToken, extra) })
    : asks.call(client, r.params, { signal: extra.signal, onProgress: progressTo(r.params._meta?.progressToken, extra) })
  : client.callTool(r.params, undefined, { signal: extra.signal, timeout: 60_000, resetTimeoutOnProgress: true, maxTotalTimeout: 180_000, onprogress: () => {} })));
if (caps?.resources) server.setRequestHandler(ListResourcesRequestSchema, (r) => bounded(() => client.listResources(r.params)));
if (caps?.resources) server.setRequestHandler(ReadResourceRequestSchema, (r) => bounded(() => client.readResource(r.params)));
if (caps?.resources) server.setRequestHandler(ListResourceTemplatesRequestSchema, (r) => bounded(() => client.listResourceTemplates(r.params)));
if (caps?.prompts) server.setRequestHandler(ListPromptsRequestSchema, (r) => bounded(() => client.listPrompts(r.params)));
if (caps?.prompts) server.setRequestHandler(GetPromptRequestSchema, (r) => bounded(() => client.getPrompt(r.params)));
await server.connect(new StdioServerTransport());
let closing = false;
async function close() { if (closing) return; closing = true; await client.close().catch(() => {}); await server.close().catch(() => {}); process.exit(); }
process.stdin.on('end', close);
process.on('SIGTERM', close); process.on('SIGINT', close);

const leaseCheck = setInterval(() => { try { currentConfig(); } catch { void close(); } }, 2000);
leaseCheck.unref();
