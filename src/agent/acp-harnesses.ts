import fs from 'node:fs';
import path from 'node:path';
import type { Provider } from '../domain/types.js';
import { ANTIGRAVITY_TOKEN_FILE } from './provider-registry.js';
import type { ToolSchema } from './tools.js';

/**
 * What tavya needs to know of an ACP harness's home beyond its environment
 * (provider-registry.ts `acpHomeEnv`/`acpHomeArgs`): which files are one
 * session, and which files of a login a sandbox receives. OpenCode keeps its
 * sessions in SQLite and has documented `export`/`import` commands
 * (remote-acp.ts); Kimi Code and Antigravity keep each session as files of
 * its own, which is what a sandbox and the host exchange.
 *
 * Both layouts were checked against real sessions (2026-11-30): Kimi Code
 * 2.8.1's documented `sessions/<workspace>/<session>/` (data-locations page),
 * and Antigravity 1.5.20's `conversations/<id>.db`, `annotations/<id>.pbtxt`
 * and `brain/<id>/` under its Gemini directory. A copy of those files in a
 * fresh home resumes with the whole history (and forks, on Kimi Code); the
 * index files beside them are rebuilt by the CLI.
 */
export interface SessionFiles {
  /** Paths relative to the harness home: files or directories (walked
   * whole), each with at most one `*` segment. */
  paths: string[];
  /** Every file of the session, relative to the home, matches this. */
  pattern: string;
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whether a harness's sessions are files of its own (Kimi Code, Antigravity). */
export const fileSessions = (provider: Provider) => provider === 'kimi' || provider === 'antigravity' || provider === 'freehand';

/** The files of one session of a file-session harness. */
export function sessionFiles(provider: Provider, session: string): SessionFiles | undefined {
  const id = escapeRegExp(session);
  if (provider === 'kimi')
    return { paths: [`sessions/*/${session}`], pattern: `^sessions/w[dm]_[A-Za-z0-9._-]{1,200}/${id}/[^\\0]+$` };
  // Freehand (freehand.ts): a session is its directory; its lock is the
  // running process's, never carried to another home.
  if (provider === 'freehand')
    return { paths: [`sessions/${session}`], pattern: `^sessions/${id}/(?!\\.state/session\\.lock$)[^\\0]+$` };
  if (provider === 'antigravity') {
    const base = 'gemini/antigravity-cli';
    return {
      paths: [`${base}/conversations/${session}.db`, `${base}/conversations/${session}.db-wal`,
        `${base}/annotations/${session}.pbtxt`, `${base}/brain/${session}`],
      pattern: `^${escapeRegExp(base)}/(?:conversations/${id}\\.db(?:-wal)?|annotations/${id}\\.pbtxt|brain/${id}/[^\\0]+)$`,
    };
  }
  return undefined;
}

/** The export format of a file-session harness (written by acp-session-files.mjs). */
export const SESSION_FILES_FORMAT = 'karmax-acp-session-files/1';

/** A session export a sandbox produced, accepted only as the session it
 * claims to be and only with files of that session. */
export function validSessionFilesExport(provider: Provider, content: Buffer, session: string): boolean {
  const spec = sessionFiles(provider, session);
  if (!spec) return false;
  try {
    const parsed = JSON.parse(content.toString('utf8')) as { format?: unknown; session?: unknown; files?: unknown };
    if (parsed?.format !== SESSION_FILES_FORMAT || parsed.session !== session) return false;
    const files = parsed.files && typeof parsed.files === 'object' ? Object.entries(parsed.files as Record<string, unknown>) : [];
    const pattern = new RegExp(spec.pattern);
    return files.length > 0 && files.every(([relative, data]) =>
      typeof data === 'string' && pattern.test(relative) && !relative.split('/').includes('..'));
  } catch { return false; }
}

/**
 * The files of a login's home a sandbox receives, relative to the home
 * (credentials are then projected by `remoteAuthProjection`). Sessions,
 * logs and caches stay on the host.
 */
export function sandboxLoginFiles(provider: Provider, localHome: string): Array<{ relative: string; content: Buffer }> {
  const files: Array<{ relative: string; content: Buffer }> = [];
  const add = (relative: string) => {
    const file = path.join(localHome, relative);
    try { if (fs.lstatSync(file).isFile() && fs.statSync(file).size <= 1024 * 1024) files.push({ relative, content: fs.readFileSync(file) }); }
    catch { /* absent */ }
  };
  if (provider === 'kimi') {
    // The provisioned provider and models, the device identity Kimi Code
    // sends with each request, and the plan's OAuth token (MCP sign-ins under
    // credentials/mcp/ stay on the host).
    add('config.toml');
    add('device_id');
    let names: string[] = [];
    try { names = fs.readdirSync(path.join(localHome, 'credentials')); } catch { /* none */ }
    for (const name of names.filter((name) => name.endsWith('.json'))) add(`credentials/${name}`);
  } else if (provider === 'antigravity') {
    add(ANTIGRAVITY_TOKEN_FILE);
    add(path.join('config', 'antigravity', 'credential-user-scope'));
  }
  return files.map((file) => ({ ...file, relative: file.relative.split(path.sep).join('/') }));
}

/** A Kimi Code plan credential (`credentials/<name>.json`, its OAuth token). */
export const isKimiCredential = (relative: string) => /^credentials\/[^/]+\.json$/.test(relative.split(path.sep).join('/'));

/**
 * Kimi Code's OAuth token as a sandbox receives it: the access token alone,
 * marked never to expire. Kimi Code refreshes a token in the second half of
 * its life, and a refresh a sandbox cannot make would sign it out for the
 * rest of the turn; with `expires_at: 0` it uses the token until the server
 * refuses it, and the host renews it with Kimi Code itself before every turn
 * (kimi-logins.ts). Without a refresh token Kimi Code never calls its token
 * endpoint (`OAuthManager.doEnsureFresh`, 2.8.1).
 */
export function kimiSandboxCredential(content: Buffer): Buffer {
  try {
    const token = JSON.parse(content.toString('utf8'));
    if (!token || typeof token !== 'object') return content;
    return Buffer.from(JSON.stringify({ ...token, refresh_token: '', expires_at: 0 }));
  } catch { return content; }
}

/** Antigravity's share of its per-session tool budget, in bytes of tavya's own
 * declarations (`toolBytes`). Antigravity 1.5.20 caps the declarations it
 * sends a model (about 118 KB as it writes them: its own ~26 KB, then every
 * MCP server's, each tool with a `toolSummary` argument it adds) and, past the
 * cap, silently drops the largest tools, whichever server they come from. All
 * 78 of tavya's sandbox tools took 91 KB of it, so the model lost
 * `create_review_info` (CI, 2026-11-30, task #1098) and a task's own MCP server
 * (the browser) would cost it `pause`, `create_sub_task` or `open_pr`. This
 * keeps about 43 KB free for a task's servers (36 000 until evidence on asks,
 * #1629, added `attachments` to pause and escalate_to_human: 1.5 KB more, so
 * the essential tools still fit). */
export const ANTIGRAVITY_TOOL_BYTES = 37_500;

/** After the turn-local controls, the platform tools a harness with a small
 * budget gets first; `platform_request` reaches every other operation. */
const ESSENTIAL_PLATFORM_TOOLS = ['platform_request', 'notify', 'escalate_to_human', 'escalate', 'update_status', 'update_working_memory',
  'message_agent', 'find_task', 'get_task', 'list_tasks', 'read_memory', 'search_memory', 'my_authorization',
  'request_permission', 'list_connections', 'search_connection_tools', 'execute_connection_tool', 'request_connection'];

/** A tool's declaration as an MCP server lists it. */
export const toolBytes = (tool: ToolSchema) =>
  JSON.stringify({ name: tool.name, description: tool.description, inputSchema: tool.parameters }).length;

/** The tools a harness is offered: all of them, except where the harness caps
 * its tool declarations (Antigravity). There every turn-local control comes
 * first, then the essential platform tools, then the rest while they fit. */
export function harnessTools(provider: Provider, tools: ToolSchema[], controls: ReadonlySet<string>): ToolSchema[] {
  if (provider !== 'antigravity') return tools;
  const rank = (tool: ToolSchema) => controls.has(tool.name) ? -1
    : ESSENTIAL_PLATFORM_TOOLS.includes(tool.name) ? ESSENTIAL_PLATFORM_TOOLS.indexOf(tool.name) : ESSENTIAL_PLATFORM_TOOLS.length;
  const ordered = tools.map((tool, index) => ({ tool, index })).sort((a, b) => rank(a.tool) - rank(b.tool) || a.index - b.index);
  let used = 0;
  const chosen = new Set<ToolSchema>();
  for (const { tool } of ordered) {
    const bytes = toolBytes(tool);
    if (!controls.has(tool.name) && used + bytes > ANTIGRAVITY_TOOL_BYTES) continue;
    chosen.add(tool);
    used += bytes;
  }
  return tools.filter((tool) => chosen.has(tool));
}
