import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { PassThrough, Writable, type Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { Provider } from '../domain/types.js';
import type { World } from '../world/types.js';
import { mapBatches } from '../util/async-batch.js';
import { timed } from '../timing/index.js';
import { BRAND } from '../domain/brand.js';
import type { ControlFrame } from './control-bridge.js';
import type { ToolSchema } from './tools.js';
import { acpSessionDigestFile, installMemoryGuard, isControlPlaneAuth, prepareRemoteAcpHome, remoteAcpHomeRelative,
  remoteAuthProjection, validAcpSessionId, type RemoteAcpHome } from './remote-process.js';
import { fileSessions, sandboxLoginFiles, sessionFiles } from './acp-harnesses.js';
import { openStoredSessionCompressed, saveSession, SessionTooLarge, sessionLimitBytes, storedSession, storedSessionDigest,
  validSessionExport, type StoredSession } from './session-store.js';
import { readWorldStream, writeWorldStream } from '../world/stream-to-world.js';
import { SessionSaveFailure } from './session-notice.js';

export { SessionSaveFailure };
import { openCodeDependencyMark } from './opencode-dependencies.js';
import { FREEHAND_REMOTE_ASSETS, freehandAssets } from './freehand-install.js';

/**
 * ACP harnesses (OpenCode) in a cloud sandbox (E2B, Daytona) — SPEC §7.3, wiki
 * `features/remote-acp-agents`.
 *
 * Claude and Codex reach a sandbox through `remote-process.ts`: the CLI runs
 * there on the world's PTY, and every platform tool travels over the agent's
 * own protocol (SDK MCP over stream-json; Codex `dynamicTools`). An ACP agent
 * has no such channel: the only tools it accepts are MCP servers it spawns
 * itself. So the PTY carries a second stream:
 *
 *   · `acp-relay.mjs` runs the harness on pipes inside the sandbox and owns the
 *     turn's control socket there; its frames (`\x1eKXC {...}` lines) ride the
 *     same PTY as ACP, interleaved only at line boundaries.
 *   · `control-mcp.mjs`, the same dependency-free stdio MCP child local turns
 *     use, connects to that socket. The activity answers each frame with the
 *     handlers and token checks of `control-bridge.ts`.
 *
 * Nothing in the sandbox can reach the control plane or hold any authority
 * the agent does not already have; the bridge dies with the PTY.
 *
 * Session history: OpenCode keeps sessions in SQLite under its data home,
 * which lives in the world's `.karmax-injection/` (never checkpointed). After
 * every turn the session is exported (`opencode export`) to the host
 * (`$KARMAX_HOME/agent-sessions/<provider>/`, session-store.ts); a sandbox that lacks
 * it (a restored or new world, a fork into another world) imports it before
 * the harness starts, keeping its id (`opencode import`), so a retried turn,
 * a resumed task and a fork all continue the same native session. Kimi Code
 * and Antigravity have no such commands: their sessions are their own files,
 * exported and imported whole by `acp-session-files.mjs` (acp-harnesses.ts).
 */

/** ACP harnesses with a remote implementation: OpenCode, and Kimi Code and
 * Antigravity, whose sessions travel as files (acp-harnesses.ts). Grok Build
 * would need its package, home layout and session files here; it is not
 * admitted (`AGENT_PROVIDERS`), so it is not wired. */
export function remoteAcpSupported(provider: Provider): boolean {
  return provider === 'opencode' || provider === 'kimi' || provider === 'antigravity';
}

const REMOTE_TOOLS = '.karmax-injection/agent/acp';
/** tavya's OpenCode plugin (`opencode-attachments.mjs`): an attachment whose
 * bytes are not its type is dropped, with a note, before it reaches the model. */
export const OPENCODE_ATTACHMENTS_PLUGIN = new URL('./opencode-attachments.mjs', import.meta.url);
const relaySource = () => fs.readFileSync(fileURLToPath(new URL('./acp-relay.mjs', import.meta.url)));
const controlSource = () => fs.readFileSync(fileURLToPath(new URL('./control-mcp.mjs', import.meta.url)));
const sessionFilesSource = () => fs.readFileSync(fileURLToPath(new URL('./acp-session-files.mjs', import.meta.url)));
const SESSION_FILES_SCRIPT = `${REMOTE_TOOLS}/acp-session-files.mjs`;
/** Compresses, hashes and measures an export in one pass, and unpacks an import (session-store.ts). */
const sessionPackSource = () => fs.readFileSync(fileURLToPath(new URL('./acp-session-pack.mjs', import.meta.url)));
const SESSION_PACK_SCRIPT = `${REMOTE_TOOLS}/acp-session-pack.mjs`;
const attachmentsPluginSource = () => fs.readFileSync(fileURLToPath(OPENCODE_ATTACHMENTS_PLUGIN));
/** tavya's OpenCode plugin (`opencode-stall-guard.mjs`): a model request the
 * provider leaves silent through its retry ends the turn (task #1243). */
export const OPENCODE_STALL_GUARD_PLUGIN = new URL('./opencode-stall-guard.mjs', import.meta.url);
/** OpenCode's plugins in a sandbox, each with its source. */
const OPENCODE_PLUGINS = [
  { relative: `${REMOTE_TOOLS}/opencode-attachments.mjs`, source: attachmentsPluginSource },
  { relative: `${REMOTE_TOOLS}/opencode-stall-guard.mjs`, source: () => fs.readFileSync(fileURLToPath(OPENCODE_STALL_GUARD_PLUGIN)) },
];
const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** An export the sandbox produced, accepted only as the session it claims to
 * be: `opencode export` prints `{ info: { id }, messages: [...] }`; a
 * file-session harness's is its session's files (acp-harnesses.ts). For
 * content already in memory; a whole session is checked as it streams
 * (session-store.ts). */
export function validAcpExport(content: Buffer, session: string, provider: Provider = 'opencode'): boolean {
  return validSessionExport(provider, content, session);
}

/** The files of an OpenCode login home the sandbox receives: the credential
 * (refresh tokens withheld) and user configuration. Sessions, logs and caches
 * stay where they are; installed plugin modules are rebuilt by OpenCode. */
function openCodeConfigFiles(localHome: string): Array<{ relative: string; content: Buffer }> {
  const files: Array<{ relative: string; content: Buffer }> = [];
  const auth = path.join(localHome, 'data', 'opencode', 'auth.json');
  if (fs.existsSync(auth)) files.push({ relative: 'data/opencode/auth.json', content: fs.readFileSync(auth) });
  const walk = (dir: string, relative: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || ['node_modules', '.git', 'cache'].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = `${relative}/${entry.name}`;
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile() && fs.statSync(full).size <= 1024 * 1024) files.push({ relative: rel, content: fs.readFileSync(full) });
    }
  };
  walk(path.join(localHome, OPENCODE_CONFIG), OPENCODE_CONFIG);
  return files;
}

/** The files of a turn's home the host seeds, relative to it: a login's (its
 * OpenCode config and sign-in), and OpenCode's config directory marked as
 * holding the package OpenCode would otherwise npm-install there before the
 * turn could start (opencode-dependencies.ts). */
function homeFiles(provider: Provider, localHome?: string): Array<{ relative: string; content: Buffer }> {
  if (provider !== 'opencode') return localHome ? sandboxLoginFiles(provider, localHome) : [];
  const config = localHome ? openCodeConfigFiles(localHome) : [];
  const lock = config.find((file) => file.relative === `${OPENCODE_CONFIG}/package-lock.json`);
  return [
    ...config.filter((file) => file !== lock),
    ...openCodeDependencyMark(lock?.content).map((file) => ({ relative: `${OPENCODE_CONFIG}/${file.relative}`, content: file.content })),
  ];
}
const OPENCODE_CONFIG = 'config/opencode';

export interface RemoteAcpTurn {
  home: RemoteAcpHome;
  /** Absolute sandbox paths. */
  relay: { script: string; socket: string };
  /** The control MCP child; `toolsFile` is the turn's tool list it answers
   * `tools/list` from (`CONTROL_TOOLS_ENV`), when the turn has control tools. */
  control: { command: string; args: string[]; toolsFile?: string };
  /** The system prompt, as a file OpenCode reads (`{file:…}` in its config):
   * an environment variable is capped at 128 KiB by Linux, and a prompt is
   * routinely larger. */
  promptFile: string;
  /** OpenCode plugins every turn loads, as sandbox `file://` URLs. */
  plugins: string[];
  /** Where the stall guard leaves its record (KARMAX_OPENCODE_STALL_FILE),
   * in the turn's private files. */
  stallFile: string;
  /** Where the stall guard counts the provider's failed requests
   * (KARMAX_OPENCODE_PROVIDER_FILE), in the turn's private files. */
  providerFile: string;
  /** Imports the session before the harness starts, when the sandbox lacks it. */
  prelude?: string;
  /** Removes the turn's private files. */
  cleanup(): Promise<void>;
}

/** Seed one ACP turn's sandbox: runtime and home (bootstrap), login files,
 * the relay and control child, the system prompt and, when the sandbox lacks
 * it, the session the turn resumes or forks. */
export async function prepareRemoteAcpTurn(world: World, opts: { provider: Provider; localHome?: string; session?: string;
  systemPrompt: string; controlTools?: ToolSchema[]; onStartupStep?: (step: string) => Promise<void> | void;
  /** The home, relative to the world root, when not the login's or the shared API-key one (Freehand's, per agent). */
  home?: string }): Promise<RemoteAcpTurn> {
  if (!world.writeFileBuffer) throw new Error('remote world cannot receive agent files');
  const write = world.writeFileBuffer.bind(world);
  await opts.onStartupStep?.('prepare-runtime');
  const relative = opts.home ?? remoteAcpHomeRelative(opts.provider, opts.localHome);
  const home = await prepareRemoteAcpHome(world, opts.provider, relative, opts.session);
  await opts.onStartupStep?.('prepare-config');
  const turnRelative = `${relative}/karmax-turn/${crypto.randomUUID()}`;
  const promptFile = path.posix.join(world.handle.root, turnRelative, 'system-prompt.md');
  const relayRelative = `${REMOTE_TOOLS}/acp-relay.mjs`;
  const controlRelative = `${REMOTE_TOOLS}/control-mcp.mjs`;
  const plugins = opts.provider === 'opencode' ? OPENCODE_PLUGINS : [];
  const uploads: Array<{ relative: string; content: Buffer }> = [
    { relative: relayRelative, content: relaySource() },
    { relative: controlRelative, content: controlSource() },
    ...plugins.map((plugin) => ({ relative: plugin.relative, content: plugin.source() })),
    { relative: `${turnRelative}/system-prompt.md`, content: Buffer.from(opts.systemPrompt) },
    ...(opts.controlTools ? [{ relative: `${turnRelative}/control-tools.json`, content: Buffer.from(JSON.stringify(opts.controlTools)) }] : []),
    ...(fileSessions(opts.provider) ? [{ relative: SESSION_FILES_SCRIPT, content: sessionFilesSource() }] : []),
    { relative: SESSION_PACK_SCRIPT, content: sessionPackSource() },
    // What the launcher installs Freehand from (freehand-install.ts).
    ...(opts.provider === 'freehand' ? freehandAssets().map((asset) => ({ relative: `${FREEHAND_REMOTE_ASSETS}/${asset.name}`, content: asset.content })) : []),
    ...homeFiles(opts.provider, opts.localHome).map((file) => ({
      relative: `${relative}/${file.relative}`,
      content: isControlPlaneAuth(opts.provider, file.relative) ? remoteAuthProjection(opts.provider, file.relative, file.content) : file.content,
    })),
  ];
  // A session the sandbox does not hold as the host last stored it. Only the
  // copy's meta is read here (a copy from before it is hashed by streaming):
  // never its body, which can be hundreds of MB (pramana#231).
  let prelude: string | undefined;
  let imported: { relative: string; stored: StoredSession } | undefined;
  if (opts.session && validAcpSessionId(opts.session)) {
    const stored = storedSession(opts.provider, opts.session);
    if (stored && await storedSessionDigest(stored) !== home.sessionDigest) {
      const node = quote(path.posix.join(home.runtimeBin, 'node'));
      const compressed = path.posix.join(home.absolute, 'karmax-import', `${opts.session}.json.gz`);
      const importFile = path.posix.join(home.absolute, 'karmax-import', `${opts.session}.json`);
      imported = { relative: `${relative}/karmax-import/${opts.session}.json.gz`, stored };
      const unpack = `${node} ${quote(path.posix.join(world.handle.root, SESSION_PACK_SCRIPT))} unpack ${quote(compressed)} ${quote(importFile)}`;
      // A sandbox that still holds the session (newer than the host's copy,
      // after an interrupted turn) keeps it: an import never replaces it.
      const files = sessionFiles(opts.provider, opts.session);
      const load = files
        ? `${node} ${quote(path.posix.join(world.handle.root, SESSION_FILES_SCRIPT))} import ${quote(home.absolute)} ${quote(opts.session)} ${quote(JSON.stringify(files))} ${quote(importFile)}`
        : `{ "$bin" export ${quote(opts.session)} >/dev/null 2>&1 || "$bin" import ${quote(importFile)} >/dev/null; }`;
      prelude = `{ ${unpack} && ${load}; } || echo '${BRAND}: could not import the session' >&2; rm -f -- ${quote(importFile)} ${quote(compressed)}`;
    }
  }
  await Promise.all([
    timed('bootstrap.seed-files', () => mapBatches(uploads, (file) => write(file.relative, file.content))),
    ...(imported ? [timed('bootstrap.seed-session', () => writeWorldStream(world, imported!.relative, openStoredSessionCompressed(imported!.stored)))] : []),
    installMemoryGuard(world).catch(() => undefined),
  ]);
  const node = path.posix.join(home.runtimeBin, 'node');
  return {
    home,
    relay: {
      script: path.posix.join(world.handle.root, relayRelative),
      // Short and outside the world: a unix socket path is capped near 108 bytes.
      socket: `/tmp/kx-ctl-${crypto.randomBytes(8).toString('hex')}.sock`,
    },
    control: { command: node, args: [path.posix.join(world.handle.root, controlRelative)],
      ...(opts.controlTools ? { toolsFile: path.posix.join(world.handle.root, turnRelative, 'control-tools.json') } : {}) },
    promptFile,
    plugins: plugins.map((plugin) => `file://${path.posix.join(world.handle.root, plugin.relative)}`),
    stallFile: path.posix.join(world.handle.root, turnRelative, 'model-stall.json'),
    providerFile: path.posix.join(world.handle.root, turnRelative, 'model-provider.json'),
    ...(prelude ? { prelude } : {}),
    async cleanup() {
      await world.exec('rm', ['-rf', '--', path.posix.join(world.handle.root, turnRelative)]).catch(() => undefined);
    },
  };
}

/** Export a session from the sandbox and keep it on the host. Runs after the
 * harness has stopped. Never throws: like `syncRemoteAgentHomeBestEffort`, a
 * lost export must not replace a verified turn result (AD-11); it is reported.
 *
 * The sandbox compresses, hashes and measures the export in one pass
 * (`acp-session-pack.mjs`); the host streams the compressed file to its disk
 * and checks it there (session-store.ts), holding none of it in memory. An
 * export the host already holds (same sha256) is not sent again. */
export async function exportRemoteAcpSession(world: World, provider: Provider, home: RemoteAcpHome, session: string,
  opts: { cwd: string; env: Record<string, string> }): Promise<SessionSaveFailure | undefined> {
  const relative = `${home.relative}/karmax-export/${session}.json.gz`;
  const absolute = path.posix.join(world.handle.root, relative);
  try {
    if (!validAcpSessionId(session)) throw new Error('invalid ACP session id');
    const node = quote(path.posix.join(home.runtimeBin, 'node'));
    const pack = `${node} ${quote(path.posix.join(world.handle.root, SESSION_PACK_SCRIPT))} pack ${quote(absolute)} ${sessionLimitBytes()}`;
    const files = sessionFiles(provider, session);
    const plain = `${absolute.slice(0, -'.gz'.length)}`;
    const script = [
      'set -eo pipefail',
      `mkdir -p ${quote(path.posix.dirname(absolute))}`,
      ...(files ? [
        `${node} ${quote(path.posix.join(world.handle.root, SESSION_FILES_SCRIPT))} export ${quote(home.absolute)} ${quote(session)} ${quote(JSON.stringify(files))} ${quote(plain)}`,
        `${pack} < ${quote(plain)}; rm -f -- ${quote(plain)}`,
      ] : [
        `bin=$(cat ${quote(path.posix.join(home.absolute, 'karmax-agent-bin'))})`,
        // To a file, not a pipe: a CLI that exits right after writing loses
        // what a pipe had not yet taken (a file write is synchronous).
        `"$bin" export ${quote(session)} > ${quote(plain)} 2>/dev/null`,
        `${pack} < ${quote(plain)}; rm -f -- ${quote(plain)}`,
      ]),
    ].join('\n');
    const exported = await world.exec('bash', ['-c', script], { cwd: opts.cwd, env: opts.env, timeoutMs: 15 * 60_000 });
    if (exported.code !== 0) throw new Error(`could not export the ${provider} session: ${(exported.stderr || exported.stdout).slice(-400)}`);
    let packed: { sha256?: string; bytes?: number; gzBytes?: number; over?: boolean };
    try { packed = JSON.parse(exported.stdout.trim().split('\n').pop() ?? ''); } catch { packed = {}; }
    if (packed.over && Number.isSafeInteger(packed.bytes))
      throw new SessionTooLarge(packed.bytes!, sessionLimitBytes());
    if (!/^[0-9a-f]{64}$/.test(packed.sha256 ?? '') || !Number.isSafeInteger(packed.bytes) || !Number.isSafeInteger(packed.gzBytes))
      throw new Error(`the ${provider} session export did not say what it holds`);
    // Unchanged since the host's copy: nothing to send.
    if (storedSession(provider, session)?.sha256 !== packed.sha256)
      await saveSession(provider, session, readWorldStream(world, relative, { size: packed.gzBytes }),
        { compressed: true, expect: { sha256: packed.sha256!, bytes: packed.bytes! } });
    // Only now does the sandbox claim to hold what the host holds.
    const digest = acpSessionDigestFile(home.absolute, session);
    await world.exec('bash', ['-c', `mkdir -p ${quote(path.posix.dirname(digest))} && printf '%s' ${quote(packed.sha256!)} > ${quote(digest)}`]);
    return undefined;
  } catch (error) {
    return SessionSaveFailure.from(error, provider, session);
  } finally {
    await world.exec('rm', ['-f', '--', absolute, `${absolute}.tmp`, absolute.slice(0, -'.gz'.length)]).catch(() => undefined);
  }
}

/** The PTY carries two streams (see the header): ACP lines, and control
 * frames that start with 0x1E. Both directions are line-buffered so a frame
 * never splits an ACP message. */
export function multiplexAcpChannel(process: { stdin: Writable; stdout: Readable }, onControl: (frame: ControlFrame) => void) {
  const FRAME = '\x1eKXC ';
  const stdout = new PassThrough();
  let pending = '';
  process.stdout.on('data', (chunk: Buffer | string) => {
    pending += chunk.toString();
    let index: number;
    while ((index = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, index + 1);
      pending = pending.slice(index + 1);
      if (line.startsWith(FRAME)) {
        let frame: ControlFrame | undefined;
        try { frame = JSON.parse(line.slice(FRAME.length)); } catch { /* a malformed frame is dropped */ }
        if (frame) onControl(frame);
      } else stdout.write(line);
    }
  });
  process.stdout.on('end', () => { if (pending && !pending.startsWith(FRAME)) stdout.write(pending); pending = ''; stdout.end(); });
  process.stdout.on('error', (error) => stdout.destroy(error));
  let unsent = '';
  const stdin = new Writable({
    write(chunk, _encoding, done) {
      unsent += Buffer.from(chunk).toString();
      const end = unsent.lastIndexOf('\n');
      if (end < 0) { done(); return; }
      const lines = unsent.slice(0, end + 1);
      unsent = unsent.slice(end + 1);
      process.stdin.write(lines, (error) => done(error ?? undefined));
    },
    final(done) {
      const rest = unsent;
      unsent = '';
      if (rest) process.stdin.write(rest);
      process.stdin.end(() => done());
    },
  });
  stdin.on('error', () => {});
  return {
    stdin,
    stdout,
    /** Written between whole ACP lines: anything partial waits in `unsent`. */
    sendControl(frame: ControlFrame) {
      try { process.stdin.write(`${FRAME}${JSON.stringify(frame)}\n`); } catch { /* the PTY closed */ }
    },
  };
}
