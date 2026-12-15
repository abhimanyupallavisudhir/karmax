import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import type { World } from '../../world/types.js';
import type { AgentMcpServer } from '../../contrib/manifests.js';
import { isRemoteAgentWorld, ensureRemoteNode, ensureRemoteBrowser } from '../../agent/remote-process.js';
import { mcpServerMap } from '../../autonomy/config-homes.js';
import { AgentToolBlocked, AgentToolsUnavailable } from '../../agent/limits.js';
import { BUILTIN_MCPS, McpConnections, validateMcpSelection, type McpConnection } from './store.js';
import type { AskResult } from './elicit-call.js';
import { connectionHeaders } from './oauth.js';
const quote = (s: string) => "'" + s.replace(/'/g, "'\"'\"'") + "'";
let bundle: Promise<string> | undefined;
async function runnerBundle() {
  bundle ??= build({ entryPoints: [fileURLToPath(new URL('./runner.ts', import.meta.url))], bundle: true,
    write: false, platform: 'node', format: 'esm', target: 'node22', banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" } })
    .then((result) => result.outputFiles![0]!.text).catch((e) => { bundle = undefined; throw e; });
  return bundle;
}
export async function prepareConnections(service: McpConnections | undefined, world: World, ids: string[], projectId: string, taskId: string, onCleanup: (cleanup: () => Promise<void>) => void,
  /** Told every credential value written into the world, before it is written. */
  onSecrets?: (values: string[]) => void,
  /** A browser that cannot be made ready fails the turn as `AgentToolsUnavailable`
   *  (retried as infrastructure), unless `toolsOptional`: then it is left out and named.
   *  One whose own check names a cause no retry fixes (AgentToolBlocked) is left out at once, with that `reason`. */
  tools: { toolsOptional?: boolean; onUnavailable?: (name: string, reason?: string) => void;
    /** A connection's server asks the person something (wiki features/mcp-elicitation): without this, servers are not told tavya can ask. */
    elicit?: (input: { connection: McpConnection; requestId: string; tool?: string; args?: unknown; params: unknown; signal: AbortSignal }) => Promise<AskResult> } = {}): Promise<AgentMcpServer[]> {
  validateMcpSelection(ids);
  const remote = isRemoteAgentWorld(world);
  if (process.env.KARMAX_DEPLOYMENT === 'hosted' && !remote) throw new Error('Hosted MCP connections require a remote execution environment');
  if (!ids.length) return [];
  if (!service && ids.some(id => !BUILTIN_MCPS.includes(id as any) && !id.startsWith('composio:'))) throw new Error('MCP connections require the credential vault');
  const selected = (await service?.selected(ids, projectId)) ?? [];
  const container = world.handle.kind === 'container';
  const root = container ? '/work' : world.handle.root;
  const bin = remote ? await ensureRemoteNode(world) : container ? '/usr/local/bin' : path.dirname(process.execPath);
  const node = remote || container ? path.posix.join(bin, 'node') : process.execPath;
  const out: AgentMcpServer[] = [];
  for (const browser of ['chrome-devtools', 'playwright'] as const) {
    if (!ids.includes(`browser:${browser}`)) continue;
    let servers: Awaited<ReturnType<typeof ensureRemoteBrowser>>;
    try { servers = remote ? await ensureRemoteBrowser(world, browser, bin) : mcpServerMap({ browser }); }
    catch (error) {
      if (error instanceof AgentToolBlocked) { tools.onUnavailable?.(browser, error.reason); continue; }
      if (!tools.toolsOptional) throw new AgentToolsUnavailable([{ name: browser, status: 'failed' }], { cause: error });
      tools.onUnavailable?.(browser);
      continue;
    }
    for (const [name, spec] of Object.entries(servers)) out.push({ name, ...spec });
  }
  if (!selected.length || !service) return out;
  await service.delivered(taskId, selected);
  await world.exec('bash', ['-lc', "exclude=$(git rev-parse --git-path info/exclude 2>/dev/null) && { grep -qxF '.karmax-injection/' \"$exclude\" 2>/dev/null || printf '%s\\n' '.karmax-injection/' >> \"$exclude\"; } || true"]);
  const relative = `.karmax-injection/mcp/${crypto.randomBytes(12).toString('hex')}`;
  const absolute = path.posix.join(root, relative);
  // Never store secrets in tracked files, account config homes or Temporal input.
  // Injection directories are omitted from checkpoint/resource publication.
  const mkdir = await world.exec('mkdir', ['-p', absolute]);
  if (mkdir.code !== 0) throw new Error('Could not prepare MCP connection directory');
  let timer: ReturnType<typeof setInterval> | undefined;
  let refreshing: Promise<void> | undefined;
  let watching = false;
  onCleanup(async () => {
    watching = false;
    clearInterval(timer); await refreshing;
    const result = await world.exec('rm', ['-rf', '--', absolute]);
    if (result.code !== 0) throw new Error('Could not remove temporary MCP credentials');
  });
  const projections: { connection: typeof selected[number]; file: string; transport: typeof selected[number]['transport'] }[] = [];
  const permissions = await world.exec('chmod', ['700', absolute]);
  if (permissions.code !== 0) throw new Error('Could not protect MCP directory');
  await world.writeFile(`${relative}/runner.mjs`, await runnerBundle());
  // Servers' questions: the runner writes them here; only the host's signature answers them.
  const asking = tools.elicit && (() => {
    const keys = crypto.generateKeyPairSync('ed25519');
    return { dir: path.posix.join(absolute, 'elicit'), relative: `${relative}/elicit`, key: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(), sign: keys.privateKey };
  })();
  if (asking) {
    const made = await world.exec('mkdir', ['-m', '700', '-p', asking.dir]);
    if (made.code !== 0) throw new Error('Could not prepare MCP connection directory');
  }
  const elicitationOf = (c: McpConnection) => asking ? { elicitation: { dir: asking.dir, key: asking.key, connectionId: c.id } } : {};
  for (const c of selected) {
    const secrets = await connectionHeaders(service, c, taskId);
    onSecrets?.(headerSecrets(secrets));
    const config = `${relative}/${c.id}.json`;
    let transport = c.transport;
    if (c.registry && transport.type === 'stdio' && transport.command === 'uvx') {
      const uvHome = path.posix.join(root, '.karmax-injection/mcp-python');
      const uv = await world.exec('bash', ['-lc', `test -x ${quote(uvHome + '/bin/uvx')} || { python3 -m venv ${quote(uvHome)} && ${quote(uvHome + '/bin/pip')} install --disable-pip-version-check uv==0.8.17; }`]);
      if (uv.code !== 0) throw new Error('Could not prepare Python MCP tools. The task environment needs Python 3 with venv support.');
      transport = { ...transport, command: path.posix.join(uvHome, 'bin/uvx') };
    }
    await world.writeFile(config, JSON.stringify({ transport, secrets, leaseExpiresAt: Date.now() + 120_000, ...elicitationOf(c) }));
    const protectedFile = await world.exec('chmod', ['600', path.posix.join(root, config)]);
    if (protectedFile.code !== 0) throw new Error('Could not protect MCP credentials');
    projections.push({ connection: c, file: config, transport });
    const args = [path.posix.join(absolute, 'runner.mjs'), path.posix.join(root, config)];
    if (container) {
      const containerId = world.handle.meta?.container;
      if (typeof containerId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(containerId)) throw new Error('Invalid task container');
      out.push({ name: c.id, command: 'docker', args: ['exec', '-i', '-w', '/work', containerId, node, ...args] });
    } else out.push({ name: c.id, command: node, args, env: { PATH: `${bin}:/usr/local/bin:/usr/bin:/bin` } });
  }
  // Refresh only access-token projections. Refresh tokens and OAuth clients
  // remain in the host vault. A lost host heartbeat expires the runner lease.
  if (projections.length) {
    const refresh = async () => {
      for (const { connection: c, file, transport } of projections) {
        let value: unknown = { revoked: true };
        try {
          const current = (await service.get(c.id, projectId));
          if (current.enabled && current.revision === c.revision) {
            const secrets = await connectionHeaders(service, current, taskId);
            onSecrets?.(headerSecrets(secrets));
            value = { transport, secrets, leaseExpiresAt: Date.now() + 120_000, ...elicitationOf(c) };
          }
        } catch { /* removed/revoked credentials close the connection */ }
        const temporary = file + '.next';
        await world.writeFile(temporary, JSON.stringify(value));
        const protectedFile = await world.exec('chmod', ['600', path.posix.join(root, temporary)]);
        if (protectedFile.code !== 0) throw new Error('Could not protect refreshed MCP credentials');
        const moved = await world.exec('mv', ['--', path.posix.join(root, temporary), path.posix.join(root, file)]);
        if (moved.code !== 0) throw new Error('Could not refresh MCP credentials');
      }
    };
    timer = setInterval(() => { if (!refreshing) refreshing = refresh().catch(() => {}).finally(() => { refreshing = undefined; }); }, 30_000);
    timer.unref();
  }
  if (asking && projections.length) {
    watching = true;
    void watchElicitations(world, asking, () => watching, async (request, signal) => {
      const connection = projections.find((p) => p.connection.id === request.connectionId)?.connection;
      // A question names one of this turn's connections, or nobody is asked.
      if (!connection) return { answer: { action: 'decline' } };
      return tools.elicit!({ connection, requestId: request.id, tool: typeof request.tool === 'string' ? request.tool : undefined, args: request.args, params: request.params, signal });
    });
  }
  return out;
}

/**
 * The host side of the runners' questions: a long poll in the world for
 * request files (one exec per ~20 s while idle), each answered — by the person,
 * through `answer` — with a file the runner checks against the turn's key.
 */
async function watchElicitations(world: World, asking: { dir: string; relative: string; sign: crypto.KeyObject }, live: () => boolean,
  answer: (request: { id: string; connectionId: string; tool?: unknown; args?: unknown; params: unknown }, signal: AbortSignal) => Promise<AskResult>) {
  // Up to 20 s: print every waiting request, and every call that ended while its question waits
  // (`<id>.cancel`), one JSON line each, and stop; or stop with nothing.
  const script = `cd ${quote(asking.dir)} 2>/dev/null || exit 3; for i in $(seq 1 80); do found=0; for f in *.req.json; do `
    + `[ -e "$f" ] || continue; mv -- "$f" "$f.taken" || continue; head -c 300000 -- "$f.taken"; printf '\\n'; rm -f -- "$f.taken"; found=1; done; `
    + `for f in *.cancel; do [ -e "$f" ] || continue; rm -f -- "$f"; printf '{"cancel":"%s"}\\n' "\${f%.cancel}"; found=1; done; `
    + `[ $found = 1 ] && exit 0; sleep 0.25; done`;
  const pending = new Map<string, AbortController>();
  let failures = 0;
  while (live()) {
    const result = await world.exec('bash', ['-c', script], { timeoutMs: 60_000 }).catch(() => ({ code: 1, stdout: '', stderr: '' }));
    if (!live() || result.code === 3) return;
    if (result.code !== 0) { if (++failures > 20) return; await new Promise((resolve) => setTimeout(resolve, 1000)); continue; }
    failures = 0;
    for (const line of result.stdout.split('\n').filter((l) => l.trim())) {
      let request: { id: string; connectionId: string; tool?: unknown; args?: unknown; params: unknown; cancel?: unknown };
      try { request = JSON.parse(line); } catch { continue; }
      if (typeof request?.cancel === 'string') { pending.get(request.cancel)?.abort(); continue; }
      if (typeof request?.id !== 'string' || !/^[a-f0-9]{24}$/.test(request.id)) continue;
      const stop = new AbortController();
      pending.set(request.id, stop);
      void answer(request, stop.signal).catch(() => ({ answer: { action: 'cancel' as const } })).then(async (outcome) => {
        pending.delete(request.id);
        const payload = JSON.stringify({ id: request.id, outcome });
        const signature = crypto.sign(null, Buffer.from(payload), asking.sign).toString('base64');
        await world.writeFile(`${asking.relative}/${request.id}.res.json`, JSON.stringify({ payload, signature })).catch(() => {});
      });
    }
  }
}
/** What a harness allows one MCP tool call: past the gateway's and the runner's own bounds. */
export const MCP_TOOL_TIMEOUT_SEC = 420;
/** A header value and the credential inside it (`Bearer <token>`). */
const headerSecrets = (headers: Record<string, string>) =>
  Object.values(headers).flatMap((value) => [value, String(value).replace(/^(?:Bearer|Basic|token)\s+/i, '')]);
/** Codex command overrides are arguments, never shell text. Names are generated
 * IDs or validated manifest names. Codex splits override keys on dots and
 * treats quote characters literally, unlike a TOML document parser. */
export function codexMcpFlags(servers: AgentMcpServer[] = [], explicit = false): string[] {
  const flags: string[] = [];
  // Codex Apps is an MCP outside mcp_servers: the Codex login's own ChatGPT
  // connectors (its Gmail, not the task's), which tavya cannot grant. Agents
  // reach people's accounts through request_connection instead.
  if (explicit) flags.push('-c', 'mcp_servers={}', '-c', 'features.apps=false');
  for (const s of servers) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(s.name)) throw new Error('Invalid MCP server name');
    const key = `mcp_servers.${s.name}`;
    flags.push('-c', `${key}.command=${JSON.stringify(s.command)}`, '-c', `${key}.args=${JSON.stringify(s.args ?? [])}`, '-c', `${key}.enabled=true`,
      // Codex gives up on a tool call after 60 s by default; a call may wait minutes for a person's answer (wiki features/mcp-elicitation).
      '-c', `${key}.tool_timeout_sec=${MCP_TOOL_TIMEOUT_SEC}`);
    if ((s as any).forwardEnv?.length) flags.push('-c', `${key}.env_vars=${JSON.stringify((s as any).forwardEnv)}`);
    for (const [k, v] of Object.entries(s.env ?? {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error('Invalid MCP environment name');
      flags.push('-c', `${key}.env.${k}=${JSON.stringify(v)}`);
    }
  }
  return flags;
}
