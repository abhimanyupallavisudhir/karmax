/** Runs ONLY in the task execution environment. Never import into the worker. */
import fs from 'node:fs';
import { Client, StreamableHTTPClientTransport, SSEClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Server, type ServerContext } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import crypto from 'node:crypto';
import path from 'node:path';
import { publicStreamFetch } from './http.js';
import { ELICITATION_CAPABILITY, ElicitingCalls, type AskResult } from './elicit-call.js';
import { sessionStream } from './session-stream.js';
import { INPUT_ROUNDS, negotiation } from './protocol.js';

/** Progress for the harness's call, when it asked for progress (its token). */
function progressTo(token: string | number | undefined, ctx: ServerContext) {
  if (token === undefined) return undefined;
  let progress = 0;
  return (message?: string) => { void ctx.mcpReq.notify({ method: 'notifications/progress', params: { progressToken: token, progress: ++progress, ...(message ? { message } : {}) } }).catch(() => {}); };
}
const progressToken = (params: { _meta?: { progressToken?: string | number } }, ctx: ServerContext) =>
  (ctx.mcpReq._meta as { progressToken?: string | number } | undefined)?.progressToken ?? params._meta?.progressToken;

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
// The harness re-reads a list when the server says it changed (2025-11-25: a notification; 2026-07-28: its listen stream).
const relays = new Set<Server>();
const changed = (send: (server: Server) => Promise<void>) => ({ autoRefresh: false, debounceMs: 0,
  onChanged: () => { for (const relay of relays) void send(relay).catch(() => {}); } });
const client = new Client({ name: 'tavya-connection', version: '1' }, { capabilities: asks ? { ...ELICITATION_CAPABILITY } : {},
  versionNegotiation: negotiation(config.transport.type, 30_000), inputRequired: { maxRounds: INPUT_ROUNDS }, listMaxPages: 10,
  listChanged: { tools: changed((s) => s.sendToolListChanged()), resources: changed((s) => s.sendResourceListChanged()), prompts: changed((s) => s.sendPromptListChanged()) } });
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
try {
  await client.connect(transport);
  if (asks && config.transport.type === 'http' && client.getProtocolEra() === 'legacy') await stream.ready();
} catch { console.error('MCP connection failed. Check the connection settings and credentials.'); process.exit(1); }
clearTimeout(startup);
const caps = client.getServerCapabilities();
/** The harness's side: the same server for either revision the harness speaks (serveStdio pins one per connection). */
function relay() {
  const server = new Server({ name: 'tavya-connection', version: '1' }, { capabilities: {
    ...(caps?.tools ? { tools: { listChanged: true } } : {}), ...(caps?.resources ? { resources: { listChanged: true } } : {}), ...(caps?.prompts ? { prompts: { listChanged: true } } : {}),
  } });
  relays.add(server);
  server.onclose = () => { relays.delete(server); };
  if (caps?.tools) server.setRequestHandler('tools/list', (r) => bounded(() => client.listTools(r.params)));
  // The harness's cancellation reaches the server, and progress extends the call.
  // The person is asked for either revision's questions (elicit-call.ts).
  if (caps?.tools) server.setRequestHandler('tools/call', (r, ctx) => bounded(() => asks
    ? asks.call(client, r.params, { signal: ctx.mcpReq.signal, onProgress: progressTo(progressToken(r.params, ctx), ctx) })
    : client.callTool(r.params, { signal: ctx.mcpReq.signal, timeout: 60_000, resetTimeoutOnProgress: true, maxTotalTimeout: 180_000, onprogress: () => {} })));
  if (caps?.resources) server.setRequestHandler('resources/list', (r) => bounded(() => client.listResources(r.params)));
  if (caps?.resources) server.setRequestHandler('resources/read', (r) => bounded(() => client.readResource(r.params)));
  if (caps?.resources) server.setRequestHandler('resources/templates/list', (r) => bounded(() => client.listResourceTemplates(r.params)));
  if (caps?.prompts) server.setRequestHandler('prompts/list', (r) => bounded(() => client.listPrompts(r.params)));
  if (caps?.prompts) server.setRequestHandler('prompts/get', (r) => bounded(() => client.getPrompt(r.params)));
  return server;
}
const served = serveStdio(relay);
let closing = false;
async function close() { if (closing) return; closing = true; await client.close().catch(() => {}); await served.close().catch(() => {}); process.exit(); }
process.stdin.on('end', close);
process.on('SIGTERM', close); process.on('SIGINT', close);

const leaseCheck = setInterval(() => { try { currentConfig(); } catch { void close(); } }, 2000);
leaseCheck.unref();
