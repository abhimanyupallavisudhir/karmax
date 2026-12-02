import { timed, toolFailed } from '../../timing/index.js';
import crypto from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { spawn } from 'node:child_process';
import { Client, SdkError, SdkErrorCode, parseJSONRPCMessage, serializeMessage, type Transport } from '@modelcontextprotocol/client';
import { CLIENT_INFO, UNCHECKED_SCHEMAS } from './protocol.js';
import { AgentToolsUnavailable } from '../../agent/limits.js';
import type { AgentMcpServer } from '../../contrib/manifests.js';
import type { World } from '../../world/types.js';
import { RemoteSpawnedProcess, isRemoteAgentWorld } from '../../agent/remote-process.js';
import { createCustodyEnv, registerAgent, releaseAgent } from '../../agent/custody.js';
import path from 'node:path';
const quote = (s: string) => `'${s.replace(/'/g, `'"'"'`)}'`;

/** The shared host only parses bounded MCP data. Custom executables are spawned
 * inside World; self-hosted local worlds retain their existing execution model. */
export async function connectWorldMcp(world: World, server: AgentMcpServer, signal?: AbortSignal) {
  if (process.env.KARMAX_DEPLOYMENT === 'hosted' && !isRemoteAgentWorld(world)) throw new Error('Hosted MCP requires a remote world');
  const env = { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp', ...server.env };
  // A local server is the turn's own process, as a CLI agent is: its custody
  // marker is how a fill finds the browser it launched (task-browser.ts), and
  // how its descendants are reaped with it.
  const custody = isRemoteAgentWorld(world) ? undefined : createCustodyEnv(env);
  const child = isRemoteAgentWorld(world)
    ? new RemoteSpawnedProcess(world, `stty raw -echo; printf '\\036KARMAX_AGENT_READY\\036'; exec ${[server.command, ...(server.args ?? [])].map(quote).join(' ')} 2>/dev/null`, world.handle.root, server.env ?? {}, signal)
    : spawn(server.command, server.args ?? [], { cwd: world.handle.root, env: custody!.env, stdio: ['pipe', 'pipe', 'ignore'] });
  if (custody && child.pid) {
    const pid = child.pid;
    registerAgent({ pid, cmd: path.basename(server.command), provider: 'mcp', taskId: world.handle.id, role: server.name,
      owner: process.pid, custodyId: custody.custodyId, startedAt: Date.now() });
    child.once('close', () => { void releaseAgent(pid, custody.custodyId); });
  }
  let buffered = ''; let bufferedBytes = 0; const decoder = new StringDecoder('utf8');
  let closed = false, stopping = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  child.once('close', () => { closed = true; clearTimeout(killTimer); signal?.removeEventListener('abort', abort); });
  const stop = () => {
    if (closed || stopping) return;
    stopping = true; buffered = ''; bufferedBytes = 0;
    child.kill();
    if (!(child instanceof RemoteSpawnedProcess))
      killTimer = setTimeout(() => { if (!closed) child.kill('SIGKILL'); }, 1000).unref();
  };
  // `pid` and `stderr` mark a process's stdio (the SDK's test): a server silent to `server/discover` is then a 2025-11-25 one, not down.
  const transport: Transport & { pid?: number; stderr: null } = {
    pid: child.pid, stderr: null,
    async start() {
      child.on('error', (e) => transport.onerror?.(e));
      child.on('close', () => transport.onclose?.());
      child.stdin?.on('error', (error) => { stop(); transport.onerror?.(error); });
      child.stdout?.on('error', (error) => { stop(); transport.onerror?.(error); });
      child.stdout!.on('data', (chunk: Buffer) => {
        if (stopping) return;
        const decoded = decoder.write(chunk); buffered += decoded; bufferedBytes += Buffer.byteLength(decoded);
        try {
          let end: number;
          while ((end = buffered.indexOf('\n')) >= 0) {
            const line = buffered.slice(0, end); const bytes = Buffer.byteLength(line);
            if (bytes > 2 * 1024 * 1024) throw new Error('MCP response exceeds 2 MiB');
            buffered = buffered.slice(end + 1); bufferedBytes -= bytes + 1;
            if (line.trim()) transport.onmessage?.(parseJSONRPCMessage(JSON.parse(line)));
          }
          if (bufferedBytes > 2 * 1024 * 1024) throw new Error('MCP response exceeds 2 MiB');
        } catch { stop(); transport.onerror?.(new Error('Invalid or oversized MCP response')); }

      });
    },
    async send(message) { const data = serializeMessage(message); if (Buffer.byteLength(data) > 2 * 1024 * 1024) throw new Error('MCP request exceeds 2 MiB'); child.stdin!.write(data); },
    async close() { signal?.removeEventListener('abort', abort); stop(); },
  };
  const abort = () => { void transport.close(); };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  // The sandbox relay validates server-provided output schemas. Never compile
  // arbitrary JSON Schema/regular expressions in Tavya's shared process.
  // A world's servers are local processes (the connection runner, browsers): 2026-07-28 where they
  // answer `server/discover`, else 2025-11-25 at once (a refusal) or after 5 s of silence.
  const client = new Client({ ...CLIENT_INFO }, { capabilities: {}, jsonSchemaValidator: UNCHECKED_SCHEMAS, listMaxPages: 10,
    versionNegotiation: { mode: 'auto', probe: { timeoutMs: 5_000 } } });
  try { await client.connect(transport, { timeout: 60_000 }); return client; }
  catch { await transport.close(); throw new Error(`MCP connection ${server.name} could not start. Check its settings and credentials.`); }
}
/** The agent's MCP tools on the API path. A server that will not start fails
 * the turn as `AgentToolsUnavailable` (retried as infrastructure), unless
 * `optional` (the retry): then the turn goes on without it, named in `unavailable`. */
export async function apiMcpTools(world: World, servers: AgentMcpServer[] = [], signal?: AbortSignal, optional = false) {
  const clients: Client[] = []; const tools: { name: string; description: string; parameters: any }[] = [];
  const handlers: Record<string, (input: any) => Promise<any>> = {};
  const unavailable: string[] = [];
  let catalogBytes = 0;
  const close = async () => { await Promise.allSettled(clients.map((c) => c.close())); };
  try {
    for (const server of servers) {
      let client: Client;
      try { client = await timed('tool.connection.start', () => connectWorldMcp(world, server, signal)); }
      catch (error) {
        if (signal?.aborted) throw error;
        unavailable.push(server.name);
        continue;
      }
      clients.push(client);
      const capabilities = client.getServerCapabilities();
      const protocolTool = (operation: string, description: string, properties: Record<string, unknown>, required: string[], run: (args: any) => Promise<any>) => {
        const name = `mcp_${crypto.createHash('sha256').update(server.name + '\0protocol:' + operation).digest('hex').slice(0, 24)}`;
        tools.push({ name, description: `${server.name}: ${description}`, parameters: { type: 'object', properties, required } });
        handlers[name] = args => timed('tool.execution.native', () => run(args), { operation: name }, toolFailed);
      };
      if (capabilities?.resources) {
        protocolTool('resources/list', 'List resources', { cursor: { type: 'string' } }, [], (args) => client.listResources(args));
        protocolTool('resources/templates/list', 'List resource templates', { cursor: { type: 'string' } }, [], (args) => client.listResourceTemplates(args));
        protocolTool('resources/read', 'Read a resource by URI', { uri: { type: 'string' } }, ['uri'], (args) => client.readResource(args));
      }
      if (capabilities?.prompts) {
        protocolTool('prompts/list', 'List prompts', { cursor: { type: 'string' } }, [], (args) => client.listPrompts(args));
        protocolTool('prompts/get', 'Get a prompt', { name: { type: 'string' }, arguments: { type: 'object', additionalProperties: { type: 'string' } } }, ['name'], (args) => client.getPrompt(args));
      }
      if (tools.length > 200) throw new Error('Too many MCP tools; select fewer connections');
      if (!capabilities?.tools) continue;
      // The SDK walks the pages (at most `listMaxPages`; a page repeating the one before ends it).
      const page = await timed('tool.discovery.native', () => client.listTools()).catch((error) => {
        throw SdkError.isInstance(error) && error.code === SdkErrorCode.ListPaginationExceeded ? new Error('MCP tool catalog has too many pages') : error;
      });
      catalogBytes += Buffer.byteLength(JSON.stringify(page));
      if (catalogBytes > 1024 * 1024) throw new Error('Selected MCP tool descriptions exceed 1 MiB; select fewer connections');
      for (const tool of page.tools) {
        if (tools.length >= 200) throw new Error('Selected MCP connections expose more than 200 tools; select fewer connections');
        const name = `mcp_${crypto.createHash('sha256').update(server.name + '\0' + tool.name).digest('hex').slice(0, 24)}`;
        if (handlers[name]) throw new Error('MCP server returned duplicate tool names');
        tools.push({ name, description: `${server.name}: ${tool.name}\n${tool.description ?? ''}`.slice(0, 8000), parameters: tool.inputSchema });
        // A connection's runner bounds the server's work itself, and may wait minutes for a person (wiki features/mcp-elicitation).
        handlers[name] = (args) => timed('tool.execution.native', () => client.callTool({ name: tool.name, arguments: args },
          { timeout: 60_000, resetTimeoutOnProgress: true, maxTotalTimeout: 420_000, onprogress: () => {}, ...(signal ? { signal } : {}) }), { operation: name }, toolFailed);
      }
    }
    if (unavailable.length && !optional)
      throw new AgentToolsUnavailable(unavailable.map((name) => ({ name, status: 'failed' })));
    return { tools, handlers, close, unavailable };
  } catch (e) { await close(); throw e; }
}
