import { boundedExec, IncompleteOutputError } from '../world/bounded-exec.js';
import { timed } from '../timing/index.js';
import { mapBatches } from '../util/async-batch.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import type { Provider } from '../domain/types.js';
import { worldWorkingDirectory, type World, type WorldPty, type WorldPtyTermination } from '../world/types.js';
import { fileURLToPath } from 'node:url';
import { CODEX_PACKAGE as PINNED_CODEX_PACKAGE, CodexHistoryError, codexHistoryMetadata, codexRolloutFilename, prepareCodexHistory,
  selectCodexHistoryCopy, validCodexSessionId, type CodexHistoryFile } from './codex-history.js';
import { codexConfigMcpServers } from './codex-config.js';
import { atomicPrivateWrite, localCodexCopies, publishLocalCodexHistory } from './codex-history-files.js';
import { publishRemoteCodexHistory, reconcileRemoteCodexLineage } from './codex-history-remote.js';
import { codexHistoryBase, codexSessionFiles } from './fork.js';
import { CHROME_DEVTOOLS_MCP_VERSION, PLAYWRIGHT_MCP_VERSION, PLAYWRIGHT_VERSION, KARMAX_TOKEN_FILE } from '../autonomy/config-homes.js';
import { DEFAULT_CDP_PORT } from '../autonomy/cdp-endpoint.js';
import { exposeRemoteNodeCommand, installRemoteNodeCommand, PINNED_REMOTE_NODE_VERSION, PINNED_REMOTE_NPM_VERSION } from './remote-node.js';
import { collectStartupProbe, StartupProtocolTrace } from './startup-diagnostics.js';
import { AGENT_INPUT_LOST, AgentChannelLost, AgentToolBlocked, AgentToolsUnavailable } from './limits.js';
import { BRAND } from '../domain/brand.js';
import { acpHomeEnv, isAcpProvider } from './provider-registry.js';
import { bearerRefresh } from './opencode-logins.js';
import { ANTIGRAVITY_BUILDS, ANTIGRAVITY_VERSION, KIMI_CODE_PACKAGE, OPENCODE_PACKAGE as PINNED_OPENCODE_PACKAGE } from './acp-packages.js';
import { isKimiCredential, kimiSandboxCredential } from './acp-harnesses.js';
import { antigravitySandboxCredential } from './antigravity-logins.js';
import { FREEHAND_REMOTE_ASSETS, FREEHAND_VERSION, freehandInstall, freehandRemoteDirectory } from './freehand-install.js';
import { ANTIGRAVITY_TOKEN_FILE } from './provider-registry.js';
import { HANDOVER_DIR } from '../autonomy/world-handover.js';

// CheckpointService already excludes this injection surface. Keep it under the
// world root only because every remote provider exposes that portable write API.
/** Where every agent home (and the memory guard) lives in a cloud world. */
export const REMOTE_ROOT = '.karmax-injection/agent';
const CODEX_PACKAGE = process.env.KARMAX_REMOTE_CODEX_PACKAGE ?? PINNED_CODEX_PACKAGE;
const opencodePackage = () => process.env.KARMAX_REMOTE_OPENCODE_PACKAGE ?? PINNED_OPENCODE_PACKAGE;
const kimiPackage = () => process.env.KARMAX_REMOTE_KIMI_PACKAGE ?? KIMI_CODE_PACKAGE;
const REMOTE_NODE_VERSION = process.env.KARMAX_REMOTE_NODE_VERSION ?? PINNED_REMOTE_NODE_VERSION;
const REMOTE_NPM_VERSION = process.env.KARMAX_REMOTE_NPM_VERSION ?? PINNED_REMOTE_NPM_VERSION;
const READY = '\u001eKARMAX_AGENT_READY\u001e';
const MEMORY_GUARD = `${REMOTE_ROOT}/memory-guard.sh`;

/** Ship the sandbox memory guard (src/agent/memory-guard.sh); every remote
 * agent start launches it if it is not already running. */
export async function installMemoryGuard(world: World): Promise<void> {
  await world.writeFile(MEMORY_GUARD, fs.readFileSync(fileURLToPath(new URL('./memory-guard.sh', import.meta.url)), 'utf8'));
}
/** Current Codex treats refresh-token *presence* as the ChatGPT login marker,
 * even with fresh ID/access tokens. Remote worlds receive this inert value so
 * the real rotating credential remains exclusively host-owned. */
export const CODEX_REMOTE_REFRESH_SENTINEL = 'karmax-host-managed-refresh';
/** The same withholding for an OpenCode login's OAuth entries (`auth.json`
 * `{ type: 'oauth', refresh, access, expires }`): the sandbox gets the access
 * token only, so it can never rotate and revoke the host's refresh token. */
export const OPENCODE_REMOTE_REFRESH_SENTINEL = 'karmax-host-managed-refresh';

/** A V2 provider world is the execution boundary: native agent subprocesses must
 * run there, not on the control-plane host against a virtual cwd. */
export function isRemoteAgentWorld(world: World): boolean {
  return world.handle.kind === 'container' || (world.handle.version === 2 && Boolean(world.handle.sealedProviderRef));
}

export interface RemoteAgentHome {
  absolute: string;
  relative: string;
  /** Optional sandbox-local modern Node bin directory for old provider images. */
  runtimeBin?: string;
  /** Browser entries rewritten to sandbox-local, pinned executables. */
  browserMcp?: Record<string, { command: string; args: string[]; env?: Record<string, string> }>;
  /** Codex lineage the sandbox holds byte for byte, by identity (host bytes, sandbox paths). */
  syncedHistory?: ReadonlyMap<string, CodexHistoryFile>;
  /** Every MCP server the seeded Codex config defines, when karmax can tell without asking Codex. */
  configuredMcpServers?: string[];
  /** Browser tools the login's config names that could not be made ready (a retry goes on without them). */
  unavailableTools?: string[];
  /** Why, for those whose own check could tell (AgentToolBlocked): the agent is told. */
  unavailableReasons?: Record<string, string>;
}

export interface SeedOptions {
  /** 'none': prepare no browser tools, whatever the login's config names. */
  browser?: 'none';
  onStartupStep?: (step: string) => Promise<void>;
  /** Go on without browser tools that cannot be made ready (a retry). */
  toolsOptional?: boolean;
  /** The agent this home is seeded for ({@link remoteAgentProcessFiles}): a
   * Codex bootstrap stops this agent's earlier writer, never another's. */
  agent?: string;
}

/** Seed the leased subscription credentials/config into this task's persistent
 * sandbox. Provider session/cache directories are deliberately left sandbox-
 * local. OAuth remains control-plane-owned: every turn replaces the sandbox
 * projection and withholds rotating refresh tokens, so parallel task worlds
 * cannot fork and revoke one shared login's token family.
 *
 * One sandbox command prepares the runtime, stops a previous writer and
 * measures the native history already there (LT-1, AD-12), while the host's
 * config files upload beside it. History the sandbox already holds byte for
 * byte is not sent again (AD-13). */
export async function seedRemoteAgentHome(world: World, provider: Provider, localHome: string,
  session?: string, options: SeedOptions = {}): Promise<RemoteAgentHome> {
  const { browser: browserOverride, onStartupStep, toolsOptional = false, agent } = options;
  if (!localHome) throw new Error(`${provider} subscription has no config home to seed`);
  const relative = remoteAgentHomeRelative(provider, localHome);
  const absolute = path.posix.join(world.handle.root, relative);
  await onStartupStep?.('prepare-runtime');
  const history = hostHistoryFiles(localHome, provider, session);
  const browser = browserOverride === 'none' ? undefined : configuredBrowser(localHome, provider);
  // Without a browser the Codex config is known now and uploads with the rest.
  const codexConfig = provider === 'codex' && !browser ? remoteCodexConfig(localHome) : undefined;
  const files = [...configFiles(localHome).filter(file => provider !== 'codex' || file.relative !== 'config.toml'),
    ...(codexConfig === undefined ? [] : [{ relative: 'config.toml', content: Buffer.from(codexConfig) }])];
  async function seed(file: { relative: string; content: Buffer }) {
    const target = `${relative}/${file.relative.split(path.sep).join('/')}`;
    if (!world.writeFileBuffer) throw new Error('remote world cannot receive subscription config files');
    const controlledAuth = isControlPlaneAuth(provider, file.relative);
    const content = controlledAuth ? remoteAuthProjection(provider, file.relative, file.content) : file.content;
    await world.writeFileBuffer(target, content);
  }
  const request = bootstrapRequest(world, provider, absolute, session, history, agent);
  // The bootstrap also stops a previous writer and protects the home, so
  // nothing below lands before either. One prewarmed for this very home,
  // session and history is used once; a failed one is rerun at once, and one
  // prewarmed for something else is not waited for: the runtime installation
  // it may still be running is locked in the sandbox, and it stops only a
  // writer launched before it was requested, never the agent this seed starts.
  const early = bootstraps.get(world);
  const reused = early?.key === request.key ? early!.bootstrap.catch(() => undefined) : undefined;
  const own = (async () => (await reused) ?? runBootstrap(world, request))();
  bootstraps.set(world, { bootstrap: own, ...(early?.browser ? { browser: early.browser } : {}) });
  const bootstrap = await timed('bootstrap.prepare', () => own);
  const home: RemoteAgentHome = { absolute, relative, runtimeBin: bootstrap.runtimeBin };
  const inventory = trustedInventory(world, provider, session, bootstrap.history);
  const synced = provider === 'codex' ? syncedCodexHistory(relative, history, inventory) : undefined;
  if (synced) home.syncedHistory = synced;
  await onStartupStep?.('prepare-config');
  await Promise.all([
    // Ordinary files have distinct paths and no live reader until startup.
    timed('bootstrap.seed-files', () => mapBatches(files, seed)),
    // A safety net, not a requirement: never fail a turn over it.
    installMemoryGuard(world).catch(() => undefined),
    provider !== 'codex'
      // A transcript the sandbox holds already, or has extended, stays as it is.
      ? timed('bootstrap.history', () => mapBatches(history.filter(file => {
        const copy = inventory?.find(candidate => candidate.file === file.relative.split(path.sep).join('/'));
        return !(copy && copy.size >= file.content.length && copy.prefix === sha256(file.content));
      }), seed))
      // Codex resolves rollout identity across the entire home, not by directory.
      // A cloud fork may already have a newer copy under sessions/forked while the
      // host cache still has an older dated copy. Never seed a second identity.
      // Rollout publication reconciles shared session identity: keep it serialized.
      : synced ? undefined : timed('bootstrap.history', async () => {
        // A rollout the sandbox holds already, or has extended, is not sent
        // again: the reconciliation below settles its aliases in place.
        for (const file of history.filter(file => !inventory?.some(copy => copy.id === codexFileIdentity(file.relative)
          && copy.size >= file.content.length && copy.prefix === sha256(file.content))))
          await publishRemoteCodexHistory(world, home, { file: file.relative, content: file.content }, codexFileIdentity(file.relative));
        // Retries may restore exclusively from the host after the source world has
        // been deleted. Repair prior duplicate copies here too, before Codex opens its
        // persistent index; live-world transfer is not guaranteed to run.
        if (session) await reconcileRemoteCodexSessionCopies(world, home, session);
      }),
  ]);
  await onStartupStep?.('prepare-browser');
  // A browser that cannot be made ready is a tool that did not start: the
  // turn is retried, and the retry goes on without it (AgentToolsUnavailable).
  // One whose own check names a cause no retry fixes is left out at once, saying why (AgentToolBlocked).
  let unavailableTools: string[] | undefined;
  let unavailableReasons: Record<string, string> | undefined;
  const browserMcp = browser ? await timed('bootstrap.browser', () => ensureRemoteBrowser(world, browser, bootstrap.runtimeBin)).catch((error) => {
    if (error instanceof AgentToolBlocked) unavailableReasons = { [browser]: error.reason };
    else if (!toolsOptional) throw new AgentToolsUnavailable([{ name: browser, status: 'failed' }], { cause: error });
    unavailableTools = [browser];
    return undefined;
  }) : undefined;
  const seededConfig = codexConfig ?? (provider === 'codex' ? remoteCodexConfig(localHome, browserMcp) : undefined);
  if (provider === 'codex' && codexConfig === undefined)
    await timed('bootstrap.config', () => world.writeFile(`${relative}/config.toml`, seededConfig!));
  // Codex reads MCP servers from this config and, when present, a system layer
  // karmax did not write; only then must Codex be asked for their names.
  const configuredMcpServers = seededConfig !== undefined && !bootstrap.systemCodexConfig ? codexConfigMcpServers(seededConfig) : undefined;
  return { ...home, ...(browserMcp ? { browserMcp } : {}), ...(configuredMcpServers ? { configuredMcpServers } : {}),
    ...(unavailableTools ? { unavailableTools } : {}), ...(unavailableReasons ? { unavailableReasons } : {}) };
}

/** Start the sandbox half of this turn's start-up while the caller prepares
 * its prompt (LT-1, LT-22): the runtime, the agent home when the turn runs on
 * a subscription (`localHome`), and the browser tools its MCP connections (or,
 * without a selection, the account's own config) name, including a first
 * turn's browser smoke test. The seed reuses the home half when provider,
 * home and session match; connection preparation reuses the rest. */
export function prewarmRemoteAgentHome(world: World, provider: Provider, localHome: string | undefined, session?: string,
  mcpConnections?: readonly string[], agent?: string): void {
  const runtimeWorld = world.withoutProjectEnvironment?.() ?? world;
  if (!isRemoteAgentWorld(runtimeWorld) || bootstraps.has(runtimeWorld)) return;
  const browser = mcpConnections ? mcpConnections.some((id) => id.startsWith('browser:')) : !!localHome && !!configuredBrowser(localHome, provider);
  // An ACP harness always has a sandbox home, with or without a login.
  const acp = isAcpProvider(provider);
  if (!localHome && !browser && !acp) return;
  try {
    const request: BootstrapRequest = acp
      ? acpBootstrapRequest(runtimeWorld, provider, path.posix.join(runtimeWorld.handle.root, remoteAcpHomeRelative(provider, localHome)), session)
      : localHome
      ? bootstrapRequest(runtimeWorld, provider, path.posix.join(runtimeWorld.handle.root, remoteAgentHomeRelative(provider, localHome)),
        session, hostHistoryFiles(localHome, provider, session), agent)
      : { key: '' };
    // The launcher's own check rides in the same probe (chrome-devtools only).
    const preflight = (mcpConnections ? mcpConnections.includes('browser:chrome-devtools') : !!localHome && configuredBrowser(localHome, provider) === 'chrome-devtools');
    const bootstrap = runBootstrap(runtimeWorld, { ...request, browser, ...(preflight ? { preflight } : {}) });
    bootstrap.catch(() => undefined);
    const entry: WorldBootstrap = { ...(localHome || acp ? { key: request.key } : {}), bootstrap };
    if (browser) {
      let shipped: (written: Promise<unknown>) => void = () => {};
      const launcherShipped = new Promise<unknown>((resolve) => { shipped = resolve; });
      entry.browser = bootstrap.then((prepared) => readyBrowser(runtimeWorld, prepared.runtimeBin, prepared.browser, shipped).catch((error) => {
        if (error && typeof error === 'object') browserFailures.add(error);
        throw error;
      }));
      entry.browser.catch(() => undefined);
      // A world without this release's launcher (a first turn, a deploy) could not be asked in the probe:
      // ask the launcher as soon as it is shipped, beside the browser's repair and prompt preparation.
      if (preflight) {
        entry.blocker = bootstrap.then(async (prepared) => {
          if (prepared.browser?.preflight) return prepared.browser.preflight.blocked;
          await launcherShipped;
          return browserBlocker(runtimeWorld, prepared.runtimeBin);
        });
        entry.blocker.catch(() => undefined);
      }
    }
    bootstraps.set(runtimeWorld, entry);
  } catch { /* the seed and connection preparation report whatever made this fail */ }
}

/** This turn's bootstrap of a world. World objects live for one activity, so
 * nothing here outlives the turn that measured it. */
interface WorldBootstrap {
  /** The home, session and history a prewarmed bootstrap measured, until a seed uses it. */
  key?: string;
  bootstrap: Promise<RemoteBootstrap>;
  browser?: Promise<BrowserTools>;
  /** Why chrome-devtools cannot start, when no retry would change it (the launcher's preflight), as the prewarm learned it. */
  blocker?: Promise<string | undefined>;
}
const bootstraps = new WeakMap<World, WorldBootstrap>();
/** Browser readiness a prewarm tried and failed: reported, not repeated. */
const browserFailures = new WeakSet<object>();

/** The connection to the sandbox broke, by the error's structure alone: a
 * repair's message quotes the sandbox's output, which may name any error, and
 * a command that timed out may still be running there. */
function lostConnection(error: unknown): boolean {
  for (let current = error, depth = 0; current && typeof current === 'object' && depth < 4; current = (current as { cause?: unknown }).cause, depth++) {
    const { code, name } = current as { code?: unknown; name?: unknown };
    if (['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH', 'EAI_AGAIN'].includes(String(code))
      || name === 'SandboxNotFoundError') return true;
  }
  return false;
}

const workDirectory = (world: World) => path.posix.join(world.handle.root, '.karmax-injection/work-env');

/** The world's private work-environment directory, when this turn's
 * bootstrap (which also git-excludes it) has already made it (AD-12). */
export async function preparedRemoteWorkDirectory(world: World): Promise<string | undefined> {
  const runtimeWorld = world.withoutProjectEnvironment?.() ?? world;
  const prepared = await bootstraps.get(runtimeWorld)?.bootstrap.catch(() => undefined);
  return prepared?.workDirectory ? workDirectory(runtimeWorld) : undefined;
}

/** Every copy of a native history the sandbox holds, measured in place. */
export interface RemoteHistoryCopy {
  /** Relative to the agent home. */
  file: string;
  /** Codex rollout identity. */
  id?: string;
  size: number;
  sha256: string;
  /** Digest of the first bytes the host already holds of it, when this copy is at least that long. */
  prefix?: string;
}

interface RemoteBootstrap {
  runtimeBin: string;
  /** Undefined when the inventory did not run; callers then read whole files. */
  history?: RemoteHistoryCopy[];
  /** Codex also loads /etc/codex, which karmax did not write. */
  systemCodexConfig: boolean;
  /** The world's private work-environment directory exists (AD-12). */
  workDirectory: boolean;
  /** Undefined when the probe did not run; readyBrowser then probes step by step. */
  browser?: BrowserProbe;
  /** Digest of the ACP session export the sandbox last confirmed it holds. */
  acpSession?: string;
}

interface BootstrapRequest {
  key: string;
  /** The agent home: it is made private. */
  home?: string;
  /** Stop this agent's earlier writer in `home` first (Codex). */
  quiesce?: { agent: string };
  inventory?: HistoryInventoryRequest;
  systemCodexConfig?: boolean;
  /** Probe the browser tools' readiness (LT-22). */
  browser?: boolean;
  /** With it, the chrome-devtools launcher's preflight (BrowserProbe.preflight). */
  preflight?: boolean;
  /** Report which export of this ACP session the sandbox holds (remote-acp.ts). */
  acpSession?: { home: string; session: string };
  /** An npm package whose CLI the turn will run: fetched into npx's cache now,
   * beside prompt preparation, unless the template bakes that version. */
  warm?: { spec: string; bin: string; version: string };
  /** A CLI that is not an npm package (Antigravity): the shell that installs it. */
  install?: string;
}

interface HistoryInventoryRequest { home: string; provider: Provider; session: string; known: Record<string, number> }

function bootstrapRequest(world: World, provider: Provider, absolute: string, session: string | undefined,
  history: Array<{ relative: string; content: Buffer }>, agent?: string): BootstrapRequest {
  const known: Record<string, number> = {};
  for (const file of history) known[historyKey(provider, file.relative)] = file.content.length;
  return {
    key: JSON.stringify([world.handle.root, provider, absolute, session ?? null, known, agent ?? null]),
    home: absolute,
    ...(provider === 'codex' ? { systemCodexConfig: true, ...(agent ? { quiesce: { agent } } : {}) } : {}),
    ...(session ? { inventory: { home: absolute, provider, session, known } } : {}),
  };
}

const historyKey = (provider: Provider, relative: string) =>
  provider === 'codex' ? codexFileIdentity(relative) : relative.split(path.sep).join('/');

const codexFileIdentity = (file: string) => path.posix.basename(file.split(path.sep).join('/')).replace(/\.jsonl$/, '').match(/([0-9a-f-]{36})$/i)?.[1]
  ?? path.posix.basename(file.split(path.sep).join('/')).replace(/^rollout-/, '').replace(/\.jsonl$/, '');

const sha256 = (content: Buffer) => crypto.createHash('sha256').update(content).digest('hex');

/** The host lineage, when the sandbox holds exactly one identical copy of each
 * rollout in it and nothing else of that lineage: nothing needs publishing, and
 * the host bytes stand in for the sandbox's own. */
function syncedCodexHistory(relative: string, history: Array<{ relative: string; content: Buffer }>,
  copies?: RemoteHistoryCopy[]): Map<string, CodexHistoryFile> | undefined {
  if (!copies || !history.length) return undefined;
  const synced = new Map<string, CodexHistoryFile>();
  for (const file of history) {
    const id = codexFileIdentity(file.relative);
    const remote = copies.filter(copy => copy.id === id);
    if (remote.length !== 1 || remote[0]!.size !== file.content.length || remote[0]!.prefix !== sha256(file.content)) return undefined;
    synced.set(id, { file: `${relative}/${remote[0]!.file}`, content: file.content });
  }
  return copies.every(copy => copy.id && synced.has(copy.id)) ? synced : undefined;
}

/** Shell function: `identity PID` prints which process PID is, as
 * `<boot id>:<start tick>`. A pid alone names a process only within one boot:
 * a parked VM world (Hetzner) boots again on every wake and hands out the same
 * pids, so the pidfile the last boot wrote named the new launcher itself, which
 * stopped its own process group (pramana#90, exit 143). Exec keeps both parts,
 * so the agent the launcher becomes has the identity the launcher recorded. */
const PROCESS_IDENTITY = `identity() { s=$(cat "/proc/$1/stat" 2>/dev/null) || return 1; s=\${s##*) }; set -- $s; `
  + `[ -n "\${20:-}" ] && printf '%s:%s' "$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)" "\${20}"; }`;

/** Shell function: `stop_recorded PIDFILE` stops the process a launcher
 * recorded in PIDFILE, if that very process (boot and start time) still runs,
 * with its process group, and removes the record. */
const STOP_RECORDED = `stop_recorded() { [ -s "$1" ] || return 0; read -r old launched id < "$1"; case "$old" in ''|*[!0-9]*) ;; *) `
  + `if [ -n "\${id:-}" ] && [ "$(identity "$old")" = "$id" ]; then kill -TERM -- "-$old" 2>/dev/null || kill -TERM "$old" 2>/dev/null || true; `
  + `i=0; while kill -0 "$old" 2>/dev/null && [ "$i" -lt 50 ]; do sleep 0.1; i=$((i+1)); done; kill -KILL -- "-$old" 2>/dev/null || kill -KILL "$old" 2>/dev/null || true; fi;; esac; rm -f "$1"; }`;

/** Where an agent's process is recorded in its login's sandbox home, and its
 * stderr kept. Each launch stops what its agent's previous attempt left
 * running (a worker that died mid-turn), so that two writers never share one
 * session. Several agents of one login may work in one world at once: a
 * task's Do agent and its pull request's Reviewer, a Responder, an @-called
 * agent. One record per home let the Reviewer's launch stop the working Do
 * agent (exit 143, tavya-error a4e530f886122123), so each agent has its own.
 * `agent` is `<task id>:<participant>` (TurnInput.agent). */
export function remoteAgentProcessFiles(home: string, agent: string): { pidFile: string; stderr: string } {
  const id = agentRecordId(agent);
  return { pidFile: path.posix.join(home, `karmax-agent-${id}.pid`), stderr: path.posix.join(home, `agent-stderr-${id}.log`) };
}

/** The id an agent's process files carry (`karmax-agent-<id>.pid`,
 * `agent-stderr-<id>.log`) for `agent` = `<task id>:<participant>`. */
export function agentRecordId(agent: string): string {
  return crypto.createHash('sha256').update(agent).digest('hex').slice(0, 16);
}

/** This turn's agent, as {@link remoteAgentProcessFiles} names it: the
 * activity's `<task id>:<participant>`, else the task and role. */
export function turnAgent(input: { agent?: string; role: string; world: World }, ctx: { taskId?: string }): string {
  return input.agent ?? `${ctx.taskId ?? input.world.handle.id}:${input.role}`;
}

/** The one record per home that releases before {@link remoteAgentProcessFiles}
 * kept. No launcher writes it now, so a process it still names was started by
 * a worker that a deploy replaced: an orphan, whichever agent it was. */
export const LEGACY_PID_FILE = 'karmax-agent.pid';

/** The launcher's status when the agent's CLI still does not run after
 * {@link REMOTE_CLI_INSTALLS} fresh installs (sysexits' EX_UNAVAILABLE). */
export const REMOTE_CLI_UNAVAILABLE = 69;
const REMOTE_CLI_INSTALLS = 3;

/** The sandbox could not install a working agent CLI. Not the agent's fault
 * and usually transient (a dropped registry download), so the turn retries. */
export class RemoteAgentCliUnavailable extends Error {
  /** `cause`: what the install said, when it is not npm's (Freehand's pip). */
  constructor(readonly packageSpec: string, cause?: string) {
    super(cause ? `Could not start ${packageSpec} in the sandbox: ${cause}. Retry installs it again.`
      : `Could not start ${packageSpec} in the sandbox: it did not run after ${REMOTE_CLI_INSTALLS} fresh installs `
      + '(npm skips a native binary it fails to download). Retry installs it again.');
    this.name = 'RemoteAgentCliUnavailable';
  }
}

/** The sandbox could not install the agent's Node runtime (no Node 22.12+ and
 * its download failed): the machine's fault, not the agent's — most often a
 * sandbox whose network does not reach the registry. Retryable; a login
 * sandbox that fails this way is replaced (login-sandbox.ts `sandboxAtFault`),
 * and the restart counts as `failure:sandbox`. */
export class RemoteRuntimeUnavailable extends Error {
  constructor(detail: string) {
    super(`remote world needs Node 22.12+ and automatic runtime installation failed: ${detail}`);
    this.name = 'RemoteRuntimeUnavailable';
  }
}

// Exit statuses by which the bootstrap command names the step that failed.
const BOOTSTRAP_NODE = 64, BOOTSTRAP_EXPOSE = 65, BOOTSTRAP_QUIESCE = 66, BOOTSTRAP_PROTECT = 67, BOOTSTRAP_LOCKED = 68;
/** sandboxLock's status when another holder kept the lock past its wait. */
const LOCK_BUSY = 75;

/** Shell that holds an exclusive sandbox lock on descriptor 9 until the
 * enclosing (sub)shell ends: one installer at a time, including an abandoned
 * turn's still-running one. The kernel releases it with its holder, however
 * that ends. BusyBox flock has no -w, so `timeout` bounds the wait; without
 * flock the step runs unlocked, as before. */
function sandboxLock(file: string, seconds: number): string {
  const wait = Number(process.env.KARMAX_REMOTE_INSTALL_LOCK_SECONDS) || seconds;
  return [
    `exec 9>>${quote(file)} || exit 1`,
    'if command -v flock >/dev/null 2>&1; then',
    `  if command -v timeout >/dev/null 2>&1; then timeout ${wait} flock 9; else flock 9; fi`,
    `  case $? in 0) ;; 124|143) exit ${LOCK_BUSY};; *) exit 1;; esac`,
    'fi',
  ].join('\n');
}
const HISTORY_MARKER = 'KARMAX_HISTORY_INVENTORY ';
const BROWSER_MARKER = 'KARMAX_BROWSER_PROBE ';
const SYSTEM_CODEX_CONFIG = 'KARMAX_SYSTEM_CODEX_CONFIG';
const ACP_SESSION_MARKER = 'KARMAX_ACP_SESSION ';
const WORK_DIRECTORY_READY = 'KARMAX_WORK_DIRECTORY_READY';

async function runBootstrap(world: World, request: Omit<BootstrapRequest, 'key'>): Promise<RemoteBootstrap> {
  const issued = Date.now();
  const runtime = remoteNodeRuntime(world);
  const node = path.posix.join(runtime.bin, 'node');
  const command = [
    `( ${runtime.install} ) || { [ $? = ${LOCK_BUSY} ] && exit ${BOOTSTRAP_LOCKED}; exit ${BOOTSTRAP_NODE}; }`,
    // Login shells reset PATH in /etc/profile. Publish the whole paired toolchain
    // at the standard sandbox location, including on resumed worlds.
    `( ${runtime.expose} ) || exit ${BOOTSTRAP_EXPOSE}`,
    // A single-repo world's root is itself a checkout. Keep injected auth out of
    // `git add -A` without modifying the user's tracked .gitignore.
    "exclude=$(git rev-parse --git-path info/exclude 2>/dev/null) && mkdir -p \"$(dirname \"$exclude\")\" && { grep -qxF '.karmax-injection/' \"$exclude\" 2>/dev/null || printf '%s\\n' '.karmax-injection/' >> \"$exclude\"; } || true",
    ...(request.home && request.quiesce ? [`( ${quiesceCommand(request.home, request.quiesce.agent, issued)} ) || exit ${BOOTSTRAP_QUIESCE}`] : []),
    // Credentials land only inside private directories: upload creates files
    // and directories with the sandbox's default modes.
    ...(request.home ? [`( mkdir -p ${quote(request.home)} && find ${quote(request.home)} -type d -exec chmod 700 {} + && find ${quote(request.home)} -type f -exec chmod 600 {} + ) || exit ${BOOTSTRAP_PROTECT}`,
      // So do Claude's work environments. Only Claude uses them, and it makes
      // the directory itself when this could not: never fail a turn over it.
      `( mkdir -p ${quote(workDirectory(world))} && chmod 700 ${quote(workDirectory(world))} ) 2>/dev/null && printf '\\n%s\\n' ${WORK_DIRECTORY_READY}`] : []),
    ...(request.inventory ? [`${historyInventoryCommand(node, request.inventory)} || true`] : []),
    ...(request.browser ? [`${browserProbeCommand(world, node, request.preflight)} || true`] : []),
    ...(request.systemCodexConfig ? [`if [ -e '/etc/codex' ]; then printf '\\n%s\\n' ${SYSTEM_CODEX_CONFIG}; fi`] : []),
    ...(request.acpSession ? [`if [ -r ${quote(acpSessionDigestFile(request.acpSession.home, request.acpSession.session))} ]; then printf '\\n%s%s\\n' ${quote(ACP_SESSION_MARKER)} "$(head -c 64 ${quote(acpSessionDigestFile(request.acpSession.home, request.acpSession.session))})"; fi`] : []),
    // Never fails the bootstrap: the launcher resolves the package again and reports.
    ...(request.warm ? [`if ! ${quote(`/opt/karmax/bin/${request.warm.bin}`)} --version 2>/dev/null | grep -Fq -- ${quote(request.warm.version)}; then `
      + `( export PATH=${quote(runtime.bin)}:"$PATH"; npx ${NPX_INSTALL} --package=${quote(request.warm.spec)} -c true ) >/dev/null 2>&1 || true; fi`] : []),
    ...(request.install ? [`( ${request.install} ) >/dev/null 2>&1 || true`] : []),
    'exit 0',
  ].join('\n');
  const result = await world.exec('bash', ['-lc', command], { timeoutMs: 5 * 60_000 });
  const detail = result.stderr || result.stdout;
  if (result.code === BOOTSTRAP_NODE) throw new RemoteRuntimeUnavailable(detail);
  if (result.code === BOOTSTRAP_LOCKED)
    throw new Error('the managed runtime is still being installed by another turn in this sandbox; its lock stayed busy');
  if (result.code === BOOTSTRAP_EXPOSE)
    throw new Error(`could not make managed Node/npm the sandbox default (requires writable /usr/local/bin or passwordless sudo): ${detail}`);
  if (result.code === BOOTSTRAP_QUIESCE) throw new CodexHistoryError(`could not stop previous writer: ${detail}`);
  if (result.code === BOOTSTRAP_PROTECT) throw new Error(`could not protect remote subscription files: ${detail}`);
  // A killed command (137, 143) or a failing login profile is not a Node problem.
  if (result.code !== 0) throw new Error(`remote runtime bootstrap failed (status ${result.code}): ${detail}`);
  const lines = result.stdout.split('\n').map((line) => line.trim());
  return { runtimeBin: runtime.bin, systemCodexConfig: lines.includes(SYSTEM_CODEX_CONFIG), workDirectory: lines.includes(WORK_DIRECTORY_READY),
    ...(request.inventory ? { history: parseHistoryInventory(result.stdout) } : {}),
    ...(request.acpSession ? { acpSession: lines.find((line) => line.startsWith(ACP_SESSION_MARKER.trim()))?.slice(ACP_SESSION_MARKER.length).match(/^[0-9a-f]{64}$/)?.[0] } : {}),
    ...(request.browser ? { browser: parseBrowserProbe(result.stdout) } : {}) };
}

// Runs in the sandbox with the paired Node: find every copy of the session's
// history (and, for Codex, its lineage), and hash each where it lies.
const REMOTE_HISTORY_INVENTORY = String.raw`
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const [home, provider, session, knownJson] = process.argv.slice(1);
const known = JSON.parse(knownJson);
const found = [];
function walk(dir, depth) {
  let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory() && depth < 8) walk(file, depth + 1);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) found.push(file);
    if (found.length > 4096) throw new Error('too many history files');
  }
}
function measure(file, key) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size, whole = crypto.createHash('sha256');
    const limit = Number.isSafeInteger(known[key]) && known[key] <= size ? known[key] : -1;
    const prefix = limit >= 0 ? crypto.createHash('sha256') : undefined;
    const buffer = Buffer.alloc(1 << 20);
    let first = [], firstDone = false;
    for (let offset = 0; offset < size;) {
      const bytes = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
      if (!bytes) break;
      const chunk = buffer.subarray(0, bytes);
      if (prefix && offset < limit) prefix.update(chunk.subarray(0, Math.min(bytes, limit - offset)));
      if (!firstDone) { const end = chunk.indexOf(10); first.push(Buffer.from(end < 0 ? chunk : chunk.subarray(0, end))); firstDone = end >= 0 || offset + bytes > 2097152; }
      whole.update(chunk);
      offset += bytes;
    }
    let base;
    try { base = JSON.parse(Buffer.concat(first).toString('utf8'))?.payload?.history_base?.thread_id; } catch {}
    return { file: path.relative(home, file).split(path.sep).join('/'), size, sha256: whole.digest('hex'),
      ...(prefix ? { prefix: prefix.digest('hex') } : {}), ...(typeof base === 'string' ? { base } : {}) };
  } finally { fs.closeSync(fd); }
}
const copies = [];
if (provider === 'codex') {
  walk(path.join(home, 'sessions'), 0); walk(path.join(home, 'archived_sessions'), 0);
  const pending = [session], seen = new Set();
  while (pending.length) {
    const id = pending.pop();
    if (seen.has(id) || !/^[a-zA-Z0-9_-]{8,160}$/.test(id)) continue;
    seen.add(id);
    const mine = found.filter(file => path.basename(file).endsWith(id + '.jsonl')).map(file => ({ id, ...measure(file, id) }));
    copies.push(...mine);
    const largest = mine.sort((a, b) => b.size - a.size)[0];
    if (largest?.base) pending.push(largest.base);
  }
} else {
  walk(path.join(home, 'projects'), 0);
  for (const file of found) if (path.basename(file) === session + '.jsonl') copies.push(measure(file, path.relative(home, file).split(path.sep).join('/')));
}
process.stdout.write('\n${HISTORY_MARKER}' + JSON.stringify(copies.map(({ base, ...copy }) => copy)) + '\n');
`;

function historyInventoryCommand(node: string, request: HistoryInventoryRequest): string {
  return [node, '-e', REMOTE_HISTORY_INVENTORY, request.home, request.provider, request.session, JSON.stringify(request.known)]
    .map(quote).join(' ');
}

function parseHistoryInventory(stdout: string): RemoteHistoryCopy[] | undefined {
  const line = stdout.split('\n').reverse().find(candidate => candidate.startsWith(HISTORY_MARKER));
  if (!line) return undefined;
  let copies: unknown;
  try { copies = JSON.parse(line.slice(HISTORY_MARKER.length)); } catch { return undefined; }
  const hex = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
  if (!Array.isArray(copies) || !copies.every((copy: any) => copy && typeof copy.file === 'string'
    && !copy.file.split('/').some((segment: string) => !segment || segment === '.' || segment === '..')
    && Number.isSafeInteger(copy.size) && copy.size >= 0 && hex(copy.sha256) && (copy.prefix === undefined || hex(copy.prefix))
    && (copy.id === undefined || typeof copy.id === 'string'))) return undefined;
  return copies as RemoteHistoryCopy[];
}

/** The inventory, when every entry is one the host would have looked for
 * itself: this session's transcript in this working directory's project
 * (Claude), or a rollout whose file name carries the identity it claims
 * (Codex). The sandbox's own Node prints it, and the agent can replace that,
 * so an entry must never choose a host path; any other entry means the
 * sandbox cannot be measured and whole files are read instead. */
function trustedInventory(world: World, provider: Provider, session: string | undefined,
  copies?: RemoteHistoryCopy[]): RemoteHistoryCopy[] | undefined {
  if (!copies || !session) return undefined;
  const transcript = `projects/${claudeCwdSlug(worldWorkingDirectory(world.handle))}/${session}.jsonl`;
  return copies.every((copy) => provider === 'codex'
    ? typeof copy.id === 'string' && validCodexSessionId(copy.id) && codexRolloutIdentity(copy.file) === copy.id
    : copy.id === undefined && copy.file === transcript) ? copies : undefined;
}

/** Measure the sandbox's copies of a session's history against the host's. */
async function remoteHistoryInventory(world: World, home: RemoteAgentHome, provider: Provider, session: string,
  known: Record<string, number>): Promise<RemoteHistoryCopy[] | undefined> {
  try {
    const node = home.runtimeBin ? path.posix.join(home.runtimeBin, 'node') : 'node';
    const result = await world.exec('bash', ['-c', historyInventoryCommand(node, { home: home.absolute, provider, session, known })]);
    return result.code === 0 ? trustedInventory(world, provider, session, parseHistoryInventory(result.stdout)) : undefined;
  } catch { return undefined; }
}

/** A world can rotate between several subscription accounts. Keep each native
 * home isolated by the stable control-plane config-home identity so preserving
 * refreshed auth for account A can never cause a later lease for B to run as A. */
export function remoteAgentHomeRelative(provider: Provider, localHome: string): string {
  const identity = crypto.createHash('sha256').update(path.resolve(localHome)).digest('hex').slice(0, 20);
  return `${REMOTE_ROOT}/${provider}/${identity}`;
}

/** An ACP harness's sandbox home: one per login, like Claude's and Codex's,
 * and one shared home for API-key turns (a key is not a native credential). */
export function remoteAcpHomeRelative(provider: Provider, localHome?: string): string {
  return localHome ? remoteAgentHomeRelative(provider, localHome) : `${REMOTE_ROOT}/${provider}/api`;
}

/** An ACP session id, safe as one path segment and one shell word. */
export const validAcpSessionId = (session: string) => /^[A-Za-z0-9_-]{1,128}$/.test(session);

/** The sandbox's record of the session export it holds (its sha256), written
 * only after the host has stored that export. */
export function acpSessionDigestFile(home: string, session: string): string {
  if (!validAcpSessionId(session)) throw new Error('invalid ACP session id');
  return path.posix.join(home, 'karmax-sessions', `${session}.sha256`);
}

function acpBootstrapRequest(world: World, provider: Provider, absolute: string, session?: string): BootstrapRequest {
  const spec = remoteAgentCommand(provider, provider, []).args[1]!;
  return {
    key: JSON.stringify([world.handle.root, provider, absolute, session ?? null, 'acp']),
    home: absolute,
    ...(session && validAcpSessionId(session) ? { acpSession: { home: absolute, session } } : {}),
    // Freehand installs from the files the turn uploads (freehand.ts), in its launcher.
    ...(provider === 'antigravity' ? { install: antigravityInstall(world) }
      : provider === 'freehand' ? {}
      : { warm: { spec, bin: provider, version: spec.slice(spec.lastIndexOf('@') + 1) } }),
  };
}

/** Where a sandbox keeps the pinned Antigravity CLI: the injection surface,
 * which no checkpoint holds (a restored world fetches it again). */
const antigravityDirectory = (world: World) =>
  path.posix.join(world.handle.root, REMOTE_ROOT, 'tools', 'antigravity', ANTIGRAVITY_VERSION);

/**
 * Shell that leaves the pinned Antigravity CLI at "$bin": Google's build for
 * this machine, downloaded once and refused unless its sha512 is the one
 * Google's release manifest gave (acp-packages.ts). It is not on npm, so this
 * is its `npx`. Exit {@link REMOTE_CLI_UNAVAILABLE} when it cannot be had.
 */
export function antigravityInstall(world: World): string {
  const dir = antigravityDirectory(world);
  const builds = Object.entries(ANTIGRAVITY_BUILDS).filter(([name]) => name.startsWith('linux-'))
    .map(([name, build]) => `${name}) url=${quote(build.url)}; sum=${quote(build.sha512)};;`).join(' ');
  return [
    `dir=${quote(dir)}; bin="$dir/antigravity"`,
    'if [ ! -x "$bin" ]; then',
    'case "$(uname -m)" in x86_64|amd64) a=x64;; aarch64|arm64) a=arm64;; *) a=unknown;; esac',
    'if ldd /bin/ls 2>&1 | grep -q musl; then a="$a-musl"; fi',
    `case "linux-$a" in ${builds} *) echo 'Antigravity has no build for this machine' >&2; exit ${REMOTE_CLI_UNAVAILABLE};; esac`,
    'mkdir -p "$(dirname "$dir")" && tmp=$(mktemp -d "$dir.XXXXXX") || exit ' + REMOTE_CLI_UNAVAILABLE,
    'if command -v curl >/dev/null 2>&1; then curl -fsSL --retry 2 -o "$tmp/cli.tgz" "$url"; else wget -q -O "$tmp/cli.tgz" "$url"; fi'
      + ' && printf \'%s  %s\\n\' "$sum" "$tmp/cli.tgz" | sha512sum -c - >/dev/null 2>&1'
      + ' && tar -xzf "$tmp/cli.tgz" -C "$tmp" antigravity && rm -f "$tmp/cli.tgz" && chmod 755 "$tmp/antigravity"'
      + ` || { rm -rf "$tmp"; echo 'could not install the Antigravity CLI ${ANTIGRAVITY_VERSION}' >&2; exit ${REMOTE_CLI_UNAVAILABLE}; }`,
    // A turn beside this one may have installed it meanwhile: the same verified build.
    'if [ -e "$dir" ]; then rm -rf "$tmp"; else mv "$tmp" "$dir"; fi',
    'fi',
  ].join('\n');
}

export interface RemoteAcpHome {
  absolute: string;
  relative: string;
  runtimeBin: string;
  /** The world's private work-environment directory exists (AD-12). */
  workDirectory: boolean;
  /** Digest of the session export the sandbox holds, when it holds one. */
  sessionDigest?: string;
}

/** Bootstrap the sandbox for an ACP harness (runtime, private home, the
 * session it holds, its CLI fetched), reusing a prewarm for the same request. */
export async function prepareRemoteAcpHome(world: World, provider: Provider, relative: string, session?: string): Promise<RemoteAcpHome> {
  const absolute = path.posix.join(world.handle.root, relative);
  const request = acpBootstrapRequest(world, provider, absolute, session);
  const early = bootstraps.get(world);
  const reused = early?.key === request.key ? early!.bootstrap.catch(() => undefined) : undefined;
  const own = (async () => (await reused) ?? runBootstrap(world, request))();
  bootstraps.set(world, { bootstrap: own, ...(early?.browser ? { browser: early.browser } : {}) });
  const bootstrap = await timed('bootstrap.prepare', () => own);
  return { absolute, relative, runtimeBin: bootstrap.runtimeBin, workDirectory: bootstrap.workDirectory,
    ...(bootstrap.acpSession ? { sessionDigest: bootstrap.acpSession } : {}) };
}

/** The most one verified terminal read carries; longer reads are split. */
const HISTORY_READ_BYTES = 16 * 1024 * 1024;
/** The largest history file the host takes from a sandbox, and the most one
 * sync transfers (`KARMAX_REMOTE_HISTORY_MAX_BYTES`, default 512 MiB). Native
 * histories of long tasks reach 177 MiB on tavya.io (2026-09-30) and passed
 * 512 MiB by 2026-12-23; the host holds a whole history in memory when it
 * seeds or prepares one, so it keeps none larger. A larger one is the
 * sandbox's alone: the host keeps no copy of it, and no turn may fail for it
 * (tavya-error eb9924d765011385). */
const historyLimit = (): number => {
  const configured = Number(process.env.KARMAX_REMOTE_HISTORY_MAX_BYTES);
  return Number.isSafeInteger(configured) && configured > 0 ? configured : 512 * 1024 * 1024;
};
const HISTORY_FILE_COUNT = 64;
type HistoryBudget = { bytes: number; files: number };

/** A sandbox history larger than the host takes: nothing of it was kept. */
export class RemoteHistoryTooLarge extends Error {
  constructor(file: string, bytes: number, total = false) {
    const mib = (value: number) => `${Math.ceil(value / 1024 / 1024)} MiB`;
    super(total
      ? `remote history byte limit exceeded: the histories to copy pass the ${mib(historyLimit())} the host takes (at ${path.posix.basename(file)})`
      : `remote history byte limit exceeded: ${path.posix.basename(file)} is ${mib(bytes)}, more than the ${mib(historyLimit())} the host keeps`);
    this.name = 'RemoteHistoryTooLarge';
  }
}

const VERIFIED_READ_ATTEMPTS = 3;

/** A terminal can lose a command's final output while still reporting success
 * (node-pty discards unread bytes 200 ms after its child exits: AD-30), and a
 * truncated base64 stream still decodes. History built from such a read drops
 * the newest turns or breaks a child's recorded cutoff, so the sandbox reports
 * the length and digest of exactly what it printed; an incomplete read is
 * retried, never used. */
async function verifiedRemoteOutput(world: World, command: string, maxBytes: number, action: string): Promise<Buffer> {
  const script = [
    'set -o pipefail',
    'out=$(mktemp) || exit',
    `trap 'rm -f -- "$out"' EXIT`,
    `{ ${command}\n} > "$out" || exit`,
    `cat -- "$out" && printf '\\n%s %s\\n' "$(wc -c < "$out")" "$(sha256sum < "$out" | cut -d ' ' -f 1)"`,
  ].join('\n');
  for (let attempt = 1; ; attempt++) {
    let result;
    try { result = await boundedExec(world, script, { maxBytes: maxBytes + 128, timeoutMs: 60_000 }); }
    catch (error) {
      // The terminal ended before the end-of-output marker: an incomplete read.
      if (!(error instanceof IncompleteOutputError)) throw error;
      if (attempt >= VERIFIED_READ_ATTEMPTS) throw new Error(`could not ${action}: output was incomplete after ${attempt} reads`);
      continue;
    }
    if (result.code !== 0) throw new Error(`could not ${action}: ${result.stderr || result.stdout.slice(0, 512)}`);
    const printed = Buffer.from(result.stdout);
    const trailer = /\n *(\d+) ([0-9a-f]{64})\r?\n?$/.exec(result.stdout);
    const length = Number(trailer?.[1]);
    const end = trailer ? printed.length - Buffer.byteLength(trailer[0]) : -1;
    // Anything a login shell printed before the command precedes its output.
    const output = trailer && length <= end ? printed.subarray(end - length, end) : undefined;
    if (output && crypto.createHash('sha256').update(output).digest('hex') === trailer![2]) return output;
    if (attempt >= VERIFIED_READ_ATTEMPTS) throw new Error(`could not ${action}: output was incomplete after ${attempt} reads`);
  }
}

async function readRemoteHistory(world: World, file: string, budget: HistoryBudget): Promise<Buffer> {
  if (++budget.files > HISTORY_FILE_COUNT) throw new Error('remote history file count limit exceeded');
  const absolute = quote(path.posix.join(world.handle.root, file));
  // Refuse an oversized history before any of it crosses.
  const size = Number((await verifiedRemoteOutput(world, `wc -c < ${absolute}`, 1024, 'measure remote history')).toString().trim());
  if (!Number.isSafeInteger(size)) throw new Error(`could not measure remote history ${path.posix.basename(file)}`);
  if (size > historyLimit()) throw new RemoteHistoryTooLarge(file, size);
  if (budget.bytes + size > historyLimit()) throw new RemoteHistoryTooLarge(file, size, true);
  const chunks: Buffer[] = [];
  let read = 0;
  for (;;) {
    const chunk = await readRemoteChunk(world, file, read, HISTORY_READ_BYTES);
    chunks.push(chunk);
    read += chunk.length;
    budget.bytes += chunk.length;
    if (read > historyLimit()) throw new RemoteHistoryTooLarge(file, read);
    if (budget.bytes > historyLimit()) throw new RemoteHistoryTooLarge(file, read, true);
    if (chunk.length < HISTORY_READ_BYTES) return Buffer.concat(chunks);
  }
}

/** Export only this turn's conversation and physical Codex history dependencies.
 * Credentials are host-owned; a task world must never replace another session. */
export async function syncRemoteAgentHome(world: World, provider: Provider, remoteHome: RemoteAgentHome,
  localHome: string, session?: string): Promise<void> {
  if (!localHome || !session) return;
  try {
    if (await exportHistoryTails(world, provider, remoteHome, localHome, session, { bytes: 0, files: 0 })) return;
  } catch (error) {
    // A refused history publishes nothing either way, and one too large for
    // the host is no smaller read whole; anything else (a lost read, a shell
    // that printed too much) is retried by whole verified reads.
    if (error instanceof CodexHistoryError || error instanceof RemoteHistoryTooLarge) throw error;
  }
  const budget: HistoryBudget = { bytes: 0, files: 0 };
  const homePrefix = `${remoteHome.relative}/`;
  const files = [...await remoteHomeFiles(world, remoteHome.absolute)].filter(file => {
    if (!file.startsWith(homePrefix)) return false;
    const relative = file.slice(homePrefix.length);
    return !relative.split('/').some(segment => !segment || segment === '.' || segment === '..');
  });
  const pending = [session];
  const seen = new Set<string>();
  while (pending.length) {
    const current = pending.pop()!;
    if (seen.has(current)) throw new CodexHistoryError(`cyclic lineage for ${session}`);
    seen.add(current);
    const matches = files.filter(file => {
      const relative = file.slice(homePrefix.length);
      return provider === 'codex'
        ? !!codexRolloutIdentity(relative) && path.posix.basename(relative).endsWith(`${current}.jsonl`)
        : relative.startsWith('projects/') && path.posix.basename(relative) === `${current}.jsonl`;
    });
    const candidates = [];
    for (const file of matches) candidates.push({ file, content: await readRemoteHistory(world, file, budget) });
    if (!candidates.length) {
      if (current !== session) throw new CodexHistoryError(`missing ancestor ${current}`);
      continue;
    }
    if (provider === 'codex') {
      const kept = selectCodexHistoryCopy(candidates, current);
      publishLocalCodexHistory(localHome, { file: kept.file.slice(homePrefix.length), content: kept.content }, current);
      const base = codexHistoryBase(kept.content);
      if (base) pending.push(base);
    } else {
      for (const candidate of candidates) {
        const destination = path.resolve(localHome, candidate.file.slice(homePrefix.length));
        if (!destination.startsWith(path.resolve(localHome) + path.sep)) continue;
        if (fs.existsSync(destination)) {
          const local = fs.readFileSync(destination);
          if (local.subarray(0, candidate.content.length).equals(candidate.content)) continue;
          if (!candidate.content.subarray(0, local.length).equals(local))
            throw new Error(`divergent Claude history for ${current}`);
        }
        atomicPrivateWrite(destination, candidate.content);
      }
    }
  }
}

/** Export only what the sandbox appended to the host's copy (AD-12, AD-13).
 * One command measures every copy of the session's history in place; bytes
 * past a prefix the host already holds, proven by digest, are all that cross.
 * False when the sandbox could not be measured: the caller reads whole files. */
async function exportHistoryTails(world: World, provider: Provider, remoteHome: RemoteAgentHome,
  localHome: string, session: string, budget: HistoryBudget): Promise<boolean> {
  const local = new Map<string, Buffer | undefined>();
  if (provider !== 'codex')
    for (const file of hostHistoryFiles(localHome, provider, session)) local.set(file.relative.split(path.sep).join('/'), file.content);
  const hostCopy = (key: string) => {
    if (!local.has(key)) local.set(key, provider === 'codex' ? localCodexHistory(localHome, key) : undefined);
    return local.get(key);
  };
  const measure = (keys: string[]) => Object.fromEntries(keys.flatMap((key) => {
    const content = hostCopy(key);
    return content ? [[key, content.length]] : [];
  }));
  let known = measure(provider === 'codex' ? hostCodexLineage(localHome, session) : [...local.keys()]);
  let copies = await remoteHistoryInventory(world, remoteHome, provider, session, known);
  if (!copies) return false;
  // A new thread's ancestors are usually on the host already; measure them too.
  const unmeasured = provider === 'codex' ? [...new Set(copies.map((copy) => copy.id!))].filter((id) => !(id in known)) : [];
  if (Object.keys(measure(unmeasured)).length) {
    known = { ...known, ...measure(unmeasured) };
    copies = await remoteHistoryInventory(world, remoteHome, provider, session, known);
    if (!copies) return false;
  }
  const fetch = async (copy: RemoteHistoryCopy, host?: Buffer): Promise<Buffer> => {
    if (++budget.files > HISTORY_FILE_COUNT) throw new Error('remote history file count limit exceeded');
    const offset = host && copy.size > host.length && copy.prefix === sha256(host) ? host.length : 0;
    // Only the bytes the host lacks cross, so only they count against a sync.
    budget.bytes += copy.size - offset;
    if (copy.size > historyLimit()) throw new RemoteHistoryTooLarge(copy.file, copy.size);
    if (budget.bytes > historyLimit()) throw new RemoteHistoryTooLarge(copy.file, copy.size, true);
    const file = `${remoteHome.relative}/${copy.file}`;
    const tail = await readRemoteHistoryRange(world, file, offset, copy.size - offset);
    const content = offset ? Buffer.concat([host!, tail]) : tail;
    if (sha256(content) !== copy.sha256) throw new Error('could not read remote history: the sandbox copy changed while it was read');
    return content;
  };
  if (provider !== 'codex') {
    for (const copy of copies) {
      const destination = path.resolve(localHome, copy.file);
      if (!destination.startsWith(path.resolve(localHome) + path.sep)) continue;
      const host = hostCopy(copy.file);
      if (host && copy.size <= host.length && sha256(host.subarray(0, copy.size)) === copy.sha256) continue;
      if (host && !(copy.size > host.length && copy.prefix === sha256(host))) throw new Error(`divergent Claude history for ${session}`);
      atomicPrivateWrite(destination, await fetch(copy, host));
    }
    return true;
  }
  const pending = [session];
  const seen = new Set<string>();
  while (pending.length) {
    const id = pending.pop()!;
    if (seen.has(id)) throw new CodexHistoryError(`cyclic lineage for ${session}`);
    seen.add(id);
    const matches = copies.filter((copy) => copy.id === id);
    if (!matches.length) {
      if (id !== session) throw new CodexHistoryError(`missing ancestor ${id}`);
      continue;
    }
    const host = hostCopy(id);
    let content = host;
    if (matches.length !== 1 || !host || matches[0]!.size !== host.length || matches[0]!.sha256 !== sha256(host)) {
      // Only the longest copy crosses; every other must be a prefix of it, as
      // its digest proves (an alias Codex left is often the same bytes again).
      const [longest, ...others] = [...matches].sort((a, b) => b.size - a.size || a.file.localeCompare(b.file));
      const kept = { file: longest!.file, content: await fetch(longest!, host) };
      if (others.some((other) => sha256(kept.content.subarray(0, other.size)) !== other.sha256))
        throw new CodexHistoryError(`conflicting copies for ${id}: histories diverge; preserving both`);
      // A new host copy is named after its identity, never after the sandbox's path.
      let name: string;
      try { name = codexRolloutFilename(codexHistoryMetadata(kept.content).timestamp, id); }
      catch { name = codexRolloutFilename(undefined, id); }
      publishLocalCodexHistory(localHome, { file: path.posix.join('sessions/forked', name), content: kept.content }, id);
      content = kept.content;
    }
    const base = codexHistoryBase(content!);
    if (base) pending.push(base);
  }
  return true;
}

async function readRemoteHistoryRange(world: World, file: string, offset: number, length: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for (let read = 0; read < length;) {
    const want = Math.min(HISTORY_READ_BYTES, length - read);
    const chunk = await readRemoteChunk(world, file, offset + read, want);
    if (chunk.length !== want) throw new Error('could not read remote history: the sandbox copy changed while it was read');
    chunks.push(chunk);
    read += want;
  }
  return Buffer.concat(chunks);
}

/** Up to `length` (at most one read's worth) bytes of a sandbox file from `offset`. */
async function readRemoteChunk(world: World, file: string, offset: number, length: number): Promise<Buffer> {
  // The capture allows a full read's worth whatever `length` is: anything a
  // login shell prints before the output must not fail a short read. `head`
  // reads the file itself: as the pipe's reader it would stop early, and the
  // writer's SIGPIPE fails the read under pipefail.
  const encoded = await verifiedRemoteOutput(world,
    `head -c ${offset + length} -- ${quote(path.posix.join(world.handle.root, file))} | tail -c +${offset + 1} | base64 -w 0`,
    Math.ceil((HISTORY_READ_BYTES + 1) / 3) * 4, 'read remote history');
  return Buffer.from(encoded.toString('latin1'), 'base64');
}

function localCodexHistory(localHome: string, id: string): Buffer | undefined {
  if (!validCodexSessionId(id)) return undefined;
  const copies = localCodexCopies(localHome, id);
  return copies.length ? selectCodexHistoryCopy(copies, id).content : undefined;
}

function hostCodexLineage(localHome: string, session: string): string[] {
  try { return (codexSessionFiles({ session, forkHome: localHome }) ?? []).map(codexFileIdentity); } catch { return []; }
}

export function isControlPlaneAuth(provider: Provider, relative: string): boolean {
  const normalized = relative.split(path.sep).join('/');
  // The captured setup token is injected into every later turn of this login
  // (`CLAUDE_CODE_OAUTH_TOKEN`); a sandbox that could replace it would make
  // those turns authenticate as whoever it chose.
  if (normalized === KARMAX_TOKEN_FILE) return true;
  if (provider === 'opencode') return normalized === 'data/opencode/auth.json';
  if (provider === 'kimi') return isKimiCredential(normalized);
  if (provider === 'antigravity') return normalized === ANTIGRAVITY_TOKEN_FILE.split(path.sep).join('/');
  return provider === 'codex'
    ? normalized === 'auth.json'
    : provider === 'claude'
      && (normalized === '.credentials.json' || normalized === '.claude/.credentials.json');
}

/** Replace rotating refresh credentials with access-only sandbox projections.
 * Codex needs an inert presence marker or current app-server silently discards
 * its otherwise-valid access token. Claude's SDK has an explicit host refresh
 * callback, so its refresh token is removed completely. */
export function remoteAuthProjection(provider: Provider, relative: string, content: Buffer): Buffer {
  if (provider === 'kimi' && isControlPlaneAuth(provider, relative)) return kimiSandboxCredential(content);
  if (provider === 'antigravity' && isControlPlaneAuth(provider, relative)) return antigravitySandboxCredential(content);
  try {
    const parsed = JSON.parse(content.toString('utf8'));
    if (provider === 'codex' && isControlPlaneAuth(provider, relative)) {
      if (parsed?.tokens && typeof parsed.tokens === 'object') {
        parsed.tokens.refresh_token = CODEX_REMOTE_REFRESH_SENTINEL;
        delete parsed.tokens.refreshToken;
      }
      delete parsed.refresh_token;
      delete parsed.refreshToken;
    } else if (provider === 'opencode' && isControlPlaneAuth(provider, relative)) {
      // API-key and well-known entries carry no rotating secret; nor does an
      // entry whose `refresh` is the bearer credential itself (GitHub Copilot:
      // OpenCode calls Copilot with it, and nothing ever rotates it).
      for (const [vendor, entry] of Object.entries<Record<string, unknown> | null>(parsed && typeof parsed === 'object' ? parsed : {})) {
        if (!entry || typeof entry !== 'object' || entry.type !== 'oauth' || bearerRefresh(vendor, entry)) continue;
        entry.refresh = OPENCODE_REMOTE_REFRESH_SENTINEL;
        delete entry.refreshToken;
        delete entry.refresh_token;
      }
    } else if (provider === 'claude' && isControlPlaneAuth(provider, relative)) {
      for (const oauth of [parsed?.claudeAiOauth, parsed?.oauthAccount]) {
        if (!oauth || typeof oauth !== 'object') continue;
        delete oauth.refreshToken;
        delete oauth.refreshTokenExpiresAt;
        delete oauth.refresh_token;
        delete oauth.refresh_token_expires_at;
      }
    }
    return Buffer.from(JSON.stringify(parsed));
  } catch {
    // Preserve legacy/unrecognized auth shapes rather than corrupting them. A
    // current native auth.json is JSON and always follows the projection path.
    return content;
  }
}

/** Remote session export is a durability enhancement, not the provider turn's
 * terminal result. Return a diagnostic instead of throwing so a control-plane
 * timeout or a refused history (CodexHistoryError: nothing is published) during
 * cleanup cannot replace a verified successful turn (AD-11). */
export async function syncRemoteAgentHomeBestEffort(world: World, provider: Provider,
  remoteHome: RemoteAgentHome, localHome: string, session?: string): Promise<Error | undefined> {
  try {
    await syncRemoteAgentHome(world, provider, remoteHome, localHome, session);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

/** Minimal environment passed across the trust boundary. Authentication lives in
 * the seeded home; only explicit turn-scoped values and provider tuning cross.
 * `forward` is the caller-vouched allowlist of project secret/service names. */
export function remoteAgentEnv(provider: Provider, home: string, source: Record<string, string | undefined>,
  forward: readonly string[] = []): Record<string, string> {
  const homeEnv: Record<string, string> = isAcpProvider(provider)
    ? Object.fromEntries(Object.entries(acpHomeEnv(provider, home)).map(([key, value]) => [key, value.split(path.sep).join('/')]))
    : provider === 'claude' ? { CLAUDE_CONFIG_DIR: home } : provider === 'freehand' ? { FREEHAND_HOME: home } : { CODEX_HOME: home };
  const out: Record<string, string> = { ...homeEnv };
  for (const key of new Set([
    'KARMAX_TOKEN', 'KARMAX_GATEWAY_URL', 'CLAUDE_CODE_OAUTH_TOKEN',
    // Agent SDK ↔ Claude Code protocol negotiation. Dropping ENTRYPOINT makes
    // the CLI reject stream-json input unless --print; the remaining flags are
    // SDK feature handshakes and must cross a custom-spawn boundary unchanged.
    'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_AGENT_SDK_VERSION',
    'CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING', 'CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH',
    'CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH', 'CLAUDE_CODE_QUESTION_PREVIEW_FORMAT',
    'CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS',
    'ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
    // OpenCode's turn configuration (system prompt by `{file:}` reference).
    // Where tavya's stall guard leaves its record (opencode-stall-guard.mjs).
    ...(provider === 'opencode' ? ['OPENCODE_CONFIG_CONTENT', 'OPENCODE_DISABLE_AUTOUPDATE', 'OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX', 'OPENCODE_ENABLE_EXA',
      'KARMAX_OPENCODE_STALL_FILE'] : []),
    // Kimi Code's documented turn-scoped model channel (an API-key turn) and
    // endpoints; Antigravity's Gemini endpoint.
    ...(provider === 'kimi' ? ['KIMI_CODE_NO_AUTO_UPDATE', 'KIMI_MODEL_NAME', 'KIMI_MODEL_API_KEY', 'KIMI_MODEL_PROVIDER_TYPE',
      'KIMI_MODEL_BASE_URL', 'KIMI_MODEL_THINKING_EFFORT', 'KIMI_WEB_SEARCH_BASE_URL', 'KIMI_WEB_SEARCH_API_KEY',
      'KIMI_CODE_BASE_URL', 'KIMI_CODE_OAUTH_HOST'] : []),
    ...(provider === 'antigravity' ? ['GOOGLE_GEMINI_BASE_URL'] : []),
    ...forward.filter((name) => /^[A-Z_][A-Z0-9_]*$/.test(name)),
  ])) {
    if (key in homeEnv) continue;
    const value = source[key];
    if (value) out[key] = value;
  }
  return out;
}

/** Translate the host SDK's bundled executable into the matching published CLI
 * package. npx caches it in the sandbox after the first turn. */
/** How tavya's own `npx` calls install a pinned tool: never prompting, and
 * never waiting on the registry's audit or funding endpoints. */
export const NPX_INSTALL = '--yes --no-audit --no-fund';

export function remoteAgentCommand(provider: Provider, command: string, args: string[]): { command: string; args: string[] } {
  if (provider === 'claude') {
    const sdkArgs = path.basename(command).startsWith('node') && /(?:^|\/)cli\.js$/.test(args[0] ?? '') ? args.slice(1) : args;
    // The SDK's embedded native binary infers print mode from its entrypoint.
    // The separately published npm CLI still validates stream-json arguments at
    // startup in some sandbox PTYs; make the SDK's intended mode explicit.
    const forwarded = sdkArgs.includes('--print') || sdkArgs.includes('-p') ? sdkArgs : ['--print', ...sdkArgs];
    // The Agent SDK and its embedded Claude Code binary are one tested protocol
    // unit. Resolve the package's declared CLI version instead of maintaining a
    // second hand-written pin that can silently drift on dependency upgrades.
    const packageSpec = process.env.KARMAX_REMOTE_CLAUDE_PACKAGE
      ?? `@anthropic-ai/claude-code@${installedClaudeCodeVersion()}`;
    return { command: 'npx', args: ['--yes', packageSpec, ...forwarded] };
  }
  if (provider === 'opencode') return { command: 'npx', args: ['--yes', opencodePackage(), ...args] };
  if (provider === 'kimi') return { command: 'npx', args: ['--yes', kimiPackage(), ...args] };
  // Not on npm: installed from Google's release (`antigravityInstall`).
  if (provider === 'antigravity') return { command: 'release', args: ['--release', `antigravity@${ANTIGRAVITY_VERSION}`, ...args] };
  // A Python package: installed from PyPI with tavya's pins (freehand.ts `freehandInstall`).
  if (provider === 'freehand') return { command: 'release', args: ['--release', `freehand@${FREEHAND_VERSION}`, ...args] };
  if (provider !== 'codex') throw new Error(`the ${provider} agent has no remote (cloud sandbox) package`);
  return { command: 'npx', args: ['--yes', CODEX_PACKAGE, ...args] };
}

/** The npm packages a login sandbox's CLIs run from (exactly what
 * remoteAgentCommand starts), for a template that holds them already. */
export function loginCliPackages(): string[] {
  return [process.env.KARMAX_REMOTE_CLAUDE_PACKAGE ?? `@anthropic-ai/claude-code@${installedClaudeCodeVersion()}`, CODEX_PACKAGE];
}

/** Version of Claude Code explicitly paired with the installed Agent SDK. */
export function installedClaudeCodeVersion(): string {
  const require = createRequire(import.meta.url);
  let directory = path.dirname(require.resolve('@anthropic-ai/claude-agent-sdk'));
  for (;;) {
    const packageFile = path.join(directory, 'package.json');
    try {
      const metadata = JSON.parse(fs.readFileSync(packageFile, 'utf8'));
      if (metadata.name === '@anthropic-ai/claude-agent-sdk' && typeof metadata.claudeCodeVersion === 'string')
        return metadata.claudeCodeVersion;
    } catch { /* keep walking to the package root */ }
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  throw new Error('installed Claude Agent SDK does not declare claudeCodeVersion; set KARMAX_REMOTE_CLAUDE_PACKAGE explicitly');
}

/** ChildProcess-shaped bridge backed by the provider's bidirectional PTY. This is
 * the process abstraction both the Claude Agent SDK custom-spawn hook and Codex
 * app-server need. stderr is redirected away from the JSON protocol stream. */
export function spawnRemoteAgentProcess(opts: {
  world: World;
  provider: Provider;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  signal?: AbortSignal;
  /** The agent's home in the sandbox, for its pidfile and logs. Claude and
   * Codex name it in their environment already. */
  home?: string;
  /** Who this process is: `<task id>:<participant>` ({@link remoteAgentProcessFiles}).
   * The launcher stops this agent's earlier process and records itself. Without
   * it (a one-off command such as `codex mcp list`) it does neither. */
  agent?: string;
  /** ACP harnesses run under the relay (`acp-relay.mjs`), which also serves
   * the turn's control socket over this PTY. Absolute sandbox paths. */
  relay?: { script: string; socket: string };
  /** Shell run once the CLI is resolved (as "$bin"), before it is started. */
  prelude?: string;
  /** Concurrent agents: `[agent-ns, spec]` (src/world/agent-namespace.ts). The
   * launcher execs through it, so the agent keeps this pid in its own mount
   * namespace; a helper that is gone (or fails) runs the agent as before. */
  wrapper?: string[];
}): RemoteSpawnedProcess {
  const executable = remoteAgentCommand(opts.provider, opts.command, opts.args);
  const home = opts.home ?? opts.env[opts.provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR']!;
  const spawnId = crypto.randomUUID();
  const recorded = opts.agent ? remoteAgentProcessFiles(home, opts.agent) : undefined;
  const stderr = recorded?.stderr ?? path.posix.join(home, `agent-stderr-${spawnId}.log`);
  const startupTrace = path.posix.join(home, `startup-${spawnId}.log`);
  // Separate per-spawn journal: a retry cannot overwrite the failed launch's
  // milestones. All labels are constants; no arguments or environments enter it.
  const trace = (phase: string) => `printf '{"phase":"${phase}","pid":%s,"at":%s}\\n' "$$" "$(date +%s)" >> ${quote(startupTrace)}`;
  const bakedExecutable = `/opt/karmax/bin/${opts.provider}`;
  const packageSpec = executable.args[1] ?? '';
  const forwardedArgs = executable.args.slice(2);
  const expectedVersion = packageSpec.slice(packageSpec.lastIndexOf('@') + 1);
  // A user may keep an older E2B/Daytona template after upgrading Karmax. Only
  // use its baked CLI when it is the version paired with this control-plane
  // adapter; otherwise npx installs the matching package into the sandbox cache.
  const bakedMatches = `[ -x ${quote(bakedExecutable)} ] && ${quote(bakedExecutable)} --version 2>/dev/null | grep -Fq -- ${quote(expectedVersion)}`;
  // `command` is a shell expression (the resolved "$bin"); args are quoted.
  const invocation = (command: string, args: string[]) => {
    if (opts.relay) return ['node', opts.relay.script, opts.relay.socket].map(quote).concat(command, args.map(quote)).join(' ');
    if (opts.provider !== 'claude') return [command, ...args.map(quote)].join(' ');
    // World transports are PTYs, but Claude's stream-json/print mode requires
    // non-interactive stdin. This foreground relay gives the CLI a real pipe,
    // forwards termination, and leaves its stdout/stderr on the provider PTY.
    const relay = [
      "const { spawn } = require('node:child_process')",
      `const trace = (phase, pid = process.pid, extra = {}) => { try { require('node:fs').appendFileSync(${JSON.stringify(startupTrace)}, JSON.stringify({ phase, pid, at: Math.floor(Date.now()/1000), ...extra }) + '\\n') } catch {} }`,
      "trace('relay-started'); let received = false",
      "const child = spawn(process.argv[1], process.argv.slice(2), { env: process.env, stdio: ['pipe', 'inherit', 'inherit'] })",
      "child.on('spawn', () => trace('child-spawned', child.pid))",
      "process.stdin.on('data', (data) => { if (!received) { received = true; trace('stdin-received') } const end = data.indexOf(4); if (end < 0) child.stdin.write(data); else { if (end) child.stdin.write(data.subarray(0, end)); trace('stdin-ended'); child.stdin.end(); } })",
      "process.stdin.on('end', () => child.stdin.end())",
      "for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal))",
      "child.on('error', (error) => { trace('child-error', process.pid, { code: error.code }); console.error(error); process.exitCode = 1 })",
      // Re-raising with the forwarding handlers installed only forwarded the
      // signal to the dead child again, and the relay outlived the CLI.
      "child.on('exit', (code, signal) => { trace('child-exited', child.pid, { exitCode: code }); if (!signal) process.exit(code ?? 1); for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.removeAllListeners(name); process.kill(process.pid, signal) })",
    ].join('; ');
    return [...['node', '-e', relay].map(quote), command, ...args.map(quote)].join(' ');
  };
  // Resolve the paired CLI through npx's cache, then exec it directly: running
  // it *under* npx kept a ~150 MB npm process alive for the whole session.
  // No audit: a pinned CLI gains nothing from it, and when the registry's
  // audit endpoint hangs, npx hangs with it (CI #2262–#2264, 2026-10-22).
  const resolved = `npx ${NPX_INSTALL} --package=${quote(packageSpec)} -c ${quote(`command -v ${opts.provider}`)}`;
  // Claude Code, Codex and OpenCode ship their native binary as an optional
  // dependency, and npm still exits 0 when it fails to download one: npx's
  // cache then holds a CLI that only says "native binary not installed", and
  // every later turn and Retry reused it (task 701, whose resize gave it a
  // fresh sandbox). Run the CLI once before trusting it; reinstall a broken one.
  const runnable = `tries=0; while :; do bin=$(${resolved}) || exit 127; `
    + `"$bin" --version </dev/null >/dev/null 2>&1 && break; tries=$((tries+1)); install="\${bin%/node_modules/.bin/*}"; `
    + `case "$install" in */_npx/*) if [ "$tries" -lt ${REMOTE_CLI_INSTALLS} ]; then ${trace('cli-reinstall')}; rm -rf -- "$install"; continue; fi;; esac; `
    + `printf '%s does not run (%s --version failed)\\n' ${quote(packageSpec)} "$bin" >&2; exit ${REMOTE_CLI_UNAVAILABLE}; done`;
  const installed = (install: string) =>
    `${install}\n"$bin" --version </dev/null >/dev/null 2>&1 || { printf '%s does not run\\n' ${quote(packageSpec)} >&2; exit ${REMOTE_CLI_UNAVAILABLE}; }`;
  const resolve = opts.provider === 'antigravity' ? installed(antigravityInstall(opts.world))
    : opts.provider === 'freehand' ? installed(freehandInstall(freehandRemoteDirectory(opts.world),
      path.posix.join(opts.world.handle.root, FREEHAND_REMOTE_ASSETS), REMOTE_CLI_UNAVAILABLE))
    : runnable;
  const selectedCommand = `${trace('cli-version-check')}; if ${bakedMatches}; then bin=${quote(bakedExecutable)}; else ${trace('cli-resolve')}; ${resolve}; fi; `
    // Later commands of this turn (an ACP session export) run the same CLI.
    + `printf '%s' "$bin" > ${quote(path.posix.join(home, 'karmax-agent-bin'))}; `
    + (opts.prelude ? `${trace('cli-prelude')}; ${opts.prelude}; ` : '')
    + `${trace('cli-exec')}; ${opts.relay ? `KARMAX_RELAY_TRACE=${quote(startupTrace)} ` : ''}exec ${invocation('"$bin"', forwardedArgs)}`;
  const commandLine = `sh -c ${quote(selectedCommand)}`;
  // Raw mode is required for the line-oriented JSON protocols: canonical PTYs
  // truncate single lines around MAX_CANON (~4 KiB). The sandbox-local pidfile
  // also lets a Temporal retry reap an agent left behind by a worker crash
  // before starting a second writer in the same world. Keep the app-server in
  // the PTY foreground: `setsid` detaches its controlling terminal, after which
  // the real E2B process stays alive but never receives JSON-RPC input.
  const shell = [
    'stty raw -echo',
    `(umask 077; ${trace('shell-started')})`,
    ...(recorded ? [
      PROCESS_IDENTITY,
      STOP_RECORDED,
      trace('previous-process-check'),
      // Only the very process this agent's previous launcher recorded: a record
      // without an identity (from an older release) or from another boot names
      // no process. Another agent's record is never read.
      `stop_recorded ${quote(recorded.pidFile)}; stop_recorded ${quote(path.posix.join(home, LEGACY_PID_FILE))}`,
      // With the host's launch time: a bootstrap requested before it never stops it.
      `printf '%s %s %s\\n' "$$" ${Date.now()} "$(identity $$)" > ${quote(recorded.pidFile)}`,
      trace('previous-process-stopped'),
    ] : []),
    // The seed uploads config and credentials with the sandbox's default modes
    // into a home the bootstrap made private: close them too before the agent runs.
    `chmod -R go= -- ${quote(home)} 2>/dev/null`,
    `guard=${quote(path.posix.join(opts.world.handle.root, MEMORY_GUARD))}; [ -f "$guard" ] && sh "$guard" start >/dev/null 2>&1`,
    // Assemble the sentinel at runtime so no echo of the launcher can open the
    // protocol gate before `exec agent` and let the shell consume the JSON
    // initialize line. The newline also forces prompt delivery through provider
    // PTY streams that coalesce partial output.
    trace('protocol-ready'),
    "printf '\\036KARMAX_AGENT_%s\\036\\n' READY",
    ...(opts.wrapper?.length ? [
      // A set-user-ID helper drops these from its environment: pass them on.
      `set --; for v in ${SETUID_DROPPED_ENV.join(' ')}; do val=$(printenv "$v") && set -- "$@" "$v=$val"; done`,
      `[ -u ${quote(opts.wrapper[0]!)} ] && [ -r ${quote(opts.wrapper[1] ?? '/')} ] && exec ${opts.wrapper.map(quote).join(' ')} -- env "$@" ${commandLine} 2>${quote(stderr)}`,
    ] : []),
    `exec ${commandLine} 2>${quote(stderr)}`,
  ].join('; ');
  // Never type the launcher itself. Providers type the PTY command into an
  // interactive shell, and one whose terminal is still canonical (Daytona's zsh
  // before its line editor starts) keeps only 4095 bytes of a line: the ~9 KiB
  // Claude launcher lost its closing quote and the shell waited forever (tasks
  // 361/362). Upload it through the file API and type a line of a few dozen bytes.
  const launcher = path.posix.join(home, `launch-${crypto.randomUUID()}.sh`);
  const relative = path.posix.relative(opts.world.handle.root, launcher);
  if (relative.startsWith('..') || path.posix.isAbsolute(relative))
    throw new Error(`remote agent home ${home} is outside the world root`);
  return new RemoteSpawnedProcess(opts.world, `exec sh ${quote(launcher)}`, opts.cwd, opts.env, opts.signal,
    stderr, startupTrace, { path: relative, script: `rm -f -- "$0"; ${shell}\n` }, packageSpec);
}

/** Variables glibc removes from a set-user-ID program's environment. */
const SETUID_DROPPED_ENV = ['TMPDIR', 'LD_LIBRARY_PATH', 'LD_PRELOAD', 'TZDIR', 'LOCPATH', 'NLSPATH', 'GCONV_PATH', 'HOSTALIASES',
  'LOCALDOMAIN', 'RES_OPTIONS', 'RESOLV_HOST_CONF', 'MALLOC_ARENA_MAX', 'GLIBC_TUNABLES'];

export class RemoteSpawnedProcess extends EventEmitter {
  readonly stdin: Writable;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = undefined;
  killed = false;
  exitCode: number | null = null;
  /** Set when the provider stream ended without the process exiting. The
   * ChildProcess contract has no such state, so adapters must check it. */
  lost?: Error;
  /** Set when the launcher could install no working CLI ({@link REMOTE_CLI_UNAVAILABLE}). */
  unavailable?: RemoteAgentCliUnavailable;
  private pty?: WorldPty;
  private ready: Promise<WorldPty>;
  private protocolGate: Promise<void>;
  private openProtocolGate!: () => void;
  private preamble = '';
  private protocolReady = false;
  private finished = false;
  private finishing = false;
  private startup = true;
  private startedAt = Date.now();
  private openedAt?: number;
  private readyAt?: number;
  private readBytes = 0;
  private writesStarted = 0;
  private writesCompleted = 0;
  private sent = new StartupProtocolTrace();
  private received = new StartupProtocolTrace();

  constructor(private world: World, command: string, cwd: string, env: Record<string, string>, signal?: AbortSignal,
    private stderrFile?: string, private startupTraceFile?: string, launcher?: { path: string; script: string },
    private packageSpec?: string) {
    super();
    this.protocolGate = new Promise<void>((resolve) => { this.openProtocolGate = resolve; });
    const open = () => world.openPty({ command, cwd, env, cols: 200, rows: 40 });
    this.ready = (launcher ? world.writeFile(launcher.path, launcher.script).then(open) : open()).then((pty) => {
      this.pty = pty;
      this.openedAt = Date.now();
      pty.onData((chunk) => this.onData(chunk));
      pty.onExit((code, termination) => this.finish(code, termination));
      return pty;
    }).catch((error) => {
      const failure = error instanceof Error ? error : new Error(String(error));
      queueMicrotask(() => this.emit('error', failure));
      this.finish(-1);
      return {
        onData: () => () => {}, onExit: () => () => {},
        write: async () => { throw failure; }, resize: async () => {}, close: async () => {},
      } satisfies WorldPty;
    });
    // The SDK may write initialize before the provider opens the PTY or before
    // its login shell reaches `exec agent`. Gate every byte on READY; otherwise
    // the shell can consume JSON as its next command.
    // A write the world could not deliver is a lost connection, never a
    // dropped byte. Handed to the stream as its error, it destroyed the
    // stream for good and silently: every later byte (a tool's answer, a
    // follow-up) vanished, the agent waited for ever for an answer it was
    // never sent, and the SDK, unable to write the next message, aborted
    // itself (tavya-error a4e530f886122123: 5 h, then "aborted by user").
    this.stdin = new Writable({
      write: (chunk, _encoding, done) => {
        if (this.startup) { this.writesStarted++; this.sent.read(Buffer.from(chunk).toString()); }
        Promise.all([this.ready, this.protocolGate]).then(([pty]) => pty.write(Buffer.from(chunk).toString()))
          .then(() => { if (this.startup) this.writesCompleted++; done(); }, (error) => { this.inputLost(error); done(); });
      },
      final: (done) => {
        Promise.all([this.ready, this.protocolGate]).then(([pty]) => pty.write('\x04'))
          .then(() => done(), (error) => { this.inputLost(error); done(); });
      },
    });
    // ChildProcess stdin streams own an error listener internally; our
    // ChildProcess-shaped stream must do the same. Claude's SDK observes the
    // authoritative process exit but does not subscribe to stdin errors, so an
    // E2B write racing a fast CLI exit would otherwise crash Node as an
    // unhandled Writable error before the adapter can report stderr.
    this.stdin.on('error', () => {});
    const abort = () => { this.kill('SIGTERM'); };
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  }

  /** Clear the bounded protocol buffers as soon as the SDK yields. */
  startupComplete(): void { this.startup = false; this.sent.clear(); this.received.clear(); }

  async startupDiagnostics(): Promise<Record<string, unknown>> {
    const transport = { elapsedMs: Date.now() - this.startedAt, ptyOpened: this.openedAt !== undefined,
      ptyOpenMs: this.openedAt === undefined ? undefined : this.openedAt - this.startedAt,
      protocolReady: this.protocolReady, readyMs: this.readyAt === undefined ? undefined : this.readyAt - this.startedAt,
      readBytes: this.readBytes, writesStarted: this.writesStarted, writesCompleted: this.writesCompleted,
      exited: this.finishing, exitCode: this.exitCode, connectionLost: !!this.lost,
      sentFrames: this.sent.snapshot(), receivedFrames: this.received.snapshot() };
    const sandbox = this.startupTraceFile && this.stderrFile
      ? await collectStartupProbe(this.world, this.startupTraceFile, this.stderrFile) : { status: 'unavailable' };
    return { transport, sandbox };
  }

  async stop(): Promise<void> {
    this.killed = true;
    const pty = await this.ready;
    await pty.close();
    if (this.finished) return;
    await new Promise<void>((resolve, reject) => {
      const done = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => {
        this.off('exit', done);
        reject(new Error('remote agent exit was not confirmed; refusing to synchronize a live history'));
      }, 15_000);
      this.once('exit', done);
    });
  }

  /** Input the agent did not get: it may be waiting for it, and the protocol
   * has lost a frame, so the agent is stopped and reported lost. The turn's
   * retry resumes its session and tells it (AgentChannelLost is agent-infra). */
  private inputLost(error: unknown): void {
    if (this.finishing || this.killed) return;
    const reason = error instanceof Error ? error.message : String(error);
    this.lost = new AgentChannelLost(
      `lost the connection to the agent in the sandbox; input to it could not be delivered (${reason})`, AGENT_INPUT_LOST);
    this.killed = true;
    void this.ready.then((pty) => pty.close()).catch(() => undefined);
    // Its exit is reported at once: the stopped process may never say so.
    void this.finish(null, { signal: 'SIGHUP' });
  }

  kill(_signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (this.killed) return false;
    this.killed = true;
    void this.ready.then(async (pty) => (await pty.close())).catch(() => undefined);
    return true;
  }

  private async finish(code: number | null, termination?: WorldPtyTermination | NodeJS.Signals | null): Promise<void> {
    if (this.finishing) return;
    this.finishing = true;
    this.exitCode = code;
    // Tolerate providers that forward Node's exit(code, signal) verbatim.
    const ending: WorldPtyTermination | undefined = typeof termination === 'string' ? { signal: termination }
      : termination && typeof termination === 'object' ? termination : undefined;
    if (ending && 'lost' in ending) this.lost = new Error(
      `lost the connection to the agent in the sandbox; it may still be running there (${ending.lost.message})`,
      { cause: ending.lost });
    // A world that names neither a code nor a signal for a process we did not
    // stop does not know how it ended either.
    else if (code === null && !(ending && 'signal' in ending) && !this.killed) this.lost = new Error(
      'lost the connection to the agent in the sandbox; it may still be running there (the process ended without an exit status)');
    // A child process always ends with a code or a signal, and the Agent SDK
    // relies on it: after an exit with neither it waits for an `exit` event
    // that has already been emitted, so its stream never ended and no abort
    // could end it (pramana#137, 2026-11-09: a turn "working" for six hours
    // after its machine was stopped). A lost connection is a hangup.
    const signal = ending && 'signal' in ending ? ending.signal : this.lost ? 'SIGHUP' : code === null ? 'SIGKILL' : null;
    // Only the launcher exits so before the agent has said anything.
    if (code === REMOTE_CLI_UNAVAILABLE && this.startup && !this.received.snapshot().length && this.packageSpec)
      this.unavailable = new RemoteAgentCliUnavailable(this.packageSpec);
    this.openProtocolGate();
    // The protocol owns PTY stdout; native stderr is redirected to a file.
    // Recover a bounded tail before close so startup failures retain their cause.
    if (this.stderrFile) {
      try {
        const result = await boundedExec(this.world, `tail -c 8192 -- ${quote(this.stderrFile)}`,
          { maxBytes: 8192, overflow: 'tail', timeoutMs: 5000 });
        if (result.code === 0 && result.stdout) this.stderr.write(result.stdout);
      } catch { /* diagnostics must not replace the process failure */ }
    }
    this.finished = true;
    this.stdout.end();
    this.stderr.end();
    this.emit('exit', code, signal);
    this.emit('close', code, signal);
  }

  private writeProtocol(chunk: string): void {
    if (this.stdout.readableLength + this.stdout.writableLength + Buffer.byteLength(chunk) > 8 * 1024 * 1024) {
      this.kill();
      void this.finish(null, { lost: new Error('agent output buffer limit exceeded') });
      return;
    }
    if (this.startup) this.received.read(chunk);
    this.stdout.write(chunk);
  }

  private onData(chunk: string): void {
    if (this.finishing || this.killed) return;
    if (this.startup) this.readBytes += Buffer.byteLength(chunk);
    if (this.protocolReady) { this.writeProtocol(chunk); return; }
    this.preamble += chunk;
    const marker = this.preamble.indexOf(READY);
    if (marker < 0) {
      // Bound shell banners/prompts while waiting for the marker.
      if (this.preamble.length > 16_384) this.preamble = this.preamble.slice(-READY.length);
      return;
    }
    this.protocolReady = true;
    this.readyAt = Date.now();
    this.openProtocolGate();
    const rest = this.preamble.slice(marker + READY.length);
    this.preamble = '';
    if (rest) this.writeProtocol(rest);
  }
}

function configFiles(root: string): Array<{ relative: string; content: Buffer }> {
  const files: Array<{ relative: string; content: Buffer }> = [];
  const walk = (dir: string, relative = '') => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = path.join(relative, entry.name);
      const full = path.join(dir, entry.name);
      const segments = rel.split(path.sep).map((segment) => segment.toLowerCase());
      const top = segments[0]!;
      // Native homes contain large, live provider state that is neither required
      // to authenticate nor safe to snapshot file-by-file (SQLite + WAL pairs).
      // Codex currently names these logs_2.sqlite/state_5.sqlite and stores tens
      // of MiB in shell_snapshots and nested plugin caches. Uploading them made a
      // real E2B filesystem request time out. Durable config, skills, rules,
      // commands, hooks, and plugin manifests continue through this walk; the one
      // requested session is materialized separately below.
      if (top === KARMAX_TOKEN_FILE || /^karmax-work-.*\.config\.toml$/.test(top) || top.startsWith('.karmax-history') || top.startsWith('.karmax-login') || ['projects', 'sessions', 'archived_sessions', 'logs', 'log', 'debug', 'tmp', '.tmp', 'cache', 'telemetry', 'shell_snapshots'].includes(top)
        || segments.some((segment) => ['cache', '.remote-plugin-install-staging'].includes(segment))
        || /^(?:logs?|state|goals|memories)(?:[_-].*)?\.sqlite(?:-(?:wal|shm))?$/.test(entry.name.toLowerCase())
        || ['history.jsonl', 'models_cache.json'].includes(entry.name.toLowerCase())) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile()) files.push({ relative: rel, content: fs.readFileSync(full) });
    }
  };
  walk(root);
  return files;
}

/** The one requested session: Codex's physical lineage or Claude's transcript copies. */
/** Whether the host's config home holds `session`'s transcript, so a new
 * sandbox can be seeded with it (a login sandbox: src/agent/login-sandbox.ts). */
export function hostHoldsSession(root: string, provider: Provider, session: string): boolean {
  try { return hostHistoryFiles(root, provider, session).length > 0; } catch { return false; }
}

/**
 * Whether Claude Code can resume `session` on the login whose host home is
 * `configHome`: the host holds its transcript (the turn's harness reads it, or
 * a sandbox is seeded with it), or, in a cloud world, the sandbox's home for
 * that login does (an attempt cut off before its history came back to the
 * host). A sandbox that cannot be asked counts as holding it: the turn then
 * resumes, or fails on the sandbox, as it would have.
 */
export async function claudeHomeHoldsSession(world: World, configHome: string, session: string): Promise<boolean> {
  if (hostHoldsSession(configHome, 'claude', session)) return true;
  if (!isRemoteAgentWorld(world)) return false;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(session)) return true;
  const projects = path.posix.join(world.handle.root, remoteAgentHomeRelative('claude', configHome), 'projects');
  try {
    const found = await world.exec('find', [projects, '-maxdepth', '2', '-name', `${session}.jsonl`, '-print', '-quit']);
    // find: 0 searched, 1 the directory is not there (no session was ever made in it).
    if (found.code !== 0 && found.code !== 1) return true;
    return found.stdout.trim().length > 0;
  } catch { return true; }
}

/**
 * Carry a Claude Code session to another login: copy its transcript from the
 * config home of the login that made it (`from`) into the one that will resume
 * it (`to`), at the same path (the world's working directory names it), so
 * `--resume` finds it there and a sandbox is seeded with it. Nothing in a
 * transcript is the login's own: Opus thinking blocks are bound to the model
 * and the conversation, and where a model binds them to the account (Sonnet
 * and Haiku 5.5, Fable 5.2) the API drops another account's blocks and the
 * request goes on with the text, tool calls and results. A session is
 * append-only and `from` holds its last turn, so its copy replaces any other
 * at `to`, except one that extends it (an earlier attempt of this very turn
 * ran there), as a retry on the same login would resume that. False: `from`
 * holds no such transcript.
 */
export function carryClaudeSession(from: string, to: string, session: string): boolean {
  if (path.resolve(from) === path.resolve(to)) return hostHoldsSession(to, 'claude', session);
  let files: Array<{ relative: string; content: Buffer }>;
  try { files = hostHistoryFiles(from, 'claude', session); } catch { return false; }
  if (!files.length) return false;
  const root = path.resolve(to);
  for (const file of files) {
    const destination = path.resolve(root, file.relative);
    if (!destination.startsWith(root + path.sep)) continue;
    let held: Buffer | undefined;
    try { held = fs.readFileSync(destination); } catch { held = undefined; }
    if (held && held.length >= file.content.length && held.subarray(0, file.content.length).equals(file.content)) continue;
    atomicPrivateWrite(destination, file.content);
  }
  return true;
}

function hostHistoryFiles(root: string, provider: Provider, session?: string): Array<{ relative: string; content: Buffer }> {
  const files: Array<{ relative: string; content: Buffer }> = [];
  if (session && provider === 'codex') {
    const lineage = codexSessionFiles({ session, forkHome: root });
    if (lineage) for (const file of lineage)
      files.push({ relative: path.relative(root, file), content: fs.readFileSync(file) });
  } else if (session) {
    const sessionRoot = path.join(root, 'projects');
    const stack = [sessionRoot];
    while (stack.length) {
      const dir = stack.pop()!;
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile() && entry.name.endsWith('.jsonl')
          && (provider === 'claude' ? entry.name === `${session}.jsonl` : entry.name.includes(session))) {
          const relative = path.relative(root, full);
          if (!files.some((file) => file.relative === relative)) files.push({ relative, content: fs.readFileSync(full) });
        }
      }
    }
  }
  return files;
}

/** Rollout filenames retain their UUID even when moved between active, archived,
 * and imported directories. Legacy non-UUID fixtures use their whole filename. */
function codexRolloutIdentity(file: string): string | undefined {
  if (!/^(sessions|archived_sessions)\//.test(file) || !file.endsWith('.jsonl')) return undefined;
  const name = path.posix.basename(file);
  return name.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i)?.[1] ?? name;
}

/** Every file under a sandbox directory, relative to the world root. A lost
 * tail would silently drop exactly the newest paths, so the listing is verified. */
async function remoteFiles(world: World, absolute: string, action: string): Promise<string[]> {
  const listed = (await verifiedRemoteOutput(world,
    `if [ -d ${quote(absolute)} ]; then find ${quote(absolute)} -type f -print; fi`, 1024 * 1024, action)).toString('utf8');
  const root = world.handle.root.replace(/\/+$/, '');
  return listed.split('\n').map((file) => file.trim()).filter(Boolean).map((file) =>
    file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file);
}

async function remoteHomeFiles(world: World, absolute: string): Promise<Set<string>> {
  const files = await remoteFiles(world, absolute, 'inspect remote subscription home');
  if (files.length > 4096) throw new Error('remote history listing count limit exceeded');
  return new Set(files);
}

/** The conversion an earlier attempt placed in this world for an imported
 * session (panagent into Codex or Claude), if any: a retry continues it rather
 * than converting again (#643). Copies of one session must agree. */
export async function readRemoteImport(world: World, provider: 'claude' | 'codex', localHome: string,
  session: string): Promise<Buffer | undefined> {
  if (!validCodexSessionId(session)) return undefined;
  const relative = remoteAgentHomeRelative(provider, localHome);
  const roots = (provider === 'codex' ? ['sessions', 'archived_sessions'] : ['projects']).map((dir) => `${relative}/${dir}/`);
  const files = [...await remoteHomeFiles(world, path.posix.join(world.handle.root, relative))]
    .filter((file) => roots.some((root) => file.startsWith(root)) && path.posix.basename(file).endsWith(`${session}.jsonl`));
  if (!files.length) return undefined;
  const budget: HistoryBudget = { bytes: 0, files: 0 };
  const copies = [];
  for (const file of files) copies.push({ file, content: await readRemoteHistory(world, file, budget) });
  return selectCodexHistoryCopy(copies, session).content;
}

/** Repair stale aliases left by earlier seeding, including on host-only retries,
 * in the sandbox itself (reconcileRemoteCodexLineage): no history byte crosses. */
export async function reconcileRemoteCodexSessionCopies(world: World, home: RemoteAgentHome,
  session: string): Promise<void> {
  await reconcileRemoteCodexLineage(world, home, session);
}

/** Prepare tools on a new rollout identity; never rewrite source bytes. */
export async function ensureRemoteCodexSessionTools(world: World, home: RemoteAgentHome,
  session: string, dynamicTools: unknown[]): Promise<string | undefined> {
  if (!world.writeFileBuffer) return undefined;
  const budget: HistoryBudget = { bytes: 0, files: 0 };
  let files: string[] | undefined;
  const snapshot = await prepareCodexHistory(session, async (id) => {
    // A rollout the seed proved identical is read from the host (AD-13).
    const synced = home.syncedHistory?.get(id);
    if (synced) return synced;
    files ??= [...await remoteHomeFiles(world, home.absolute)]
      .filter((file) => file.startsWith(`${home.relative}/sessions/`) || file.startsWith(`${home.relative}/archived_sessions/`));
    const candidates = [];
    for (const file of files.filter((candidate) => path.posix.basename(candidate).endsWith(`${id}.jsonl`)))
      candidates.push({ file, content: await readRemoteHistory(world, file, budget) });
    return selectCodexHistoryCopy(candidates, id);
  }, { dynamicTools });
  if (!snapshot) return session;
  await publishRemoteCodexHistory(world, home, { file: snapshot.filename, content: snapshot.content }, snapshot.session);
  const { content: _, ...manifest } = snapshot;
  await world.writeFileBuffer(`${home.relative}/.karmax-history-recovery/${session}/${snapshot.session}.json`,
    Buffer.from(JSON.stringify({ original: session, ...manifest })));
  return snapshot.session;
}

/** Copy a native session and its physical history dependencies between worlds.
 * The source remains untouched; unrelated conversations are never copied. */
export async function materializeRemoteSession(source: World, destination: World,
  provider: Provider, session: string, destinationLocalHome: string, agent?: string): Promise<boolean> {
  if (!destination.writeFileBuffer) return false;
  const budget: HistoryBudget = { bytes: 0, files: 0 };
  const prefix = `${REMOTE_ROOT}/${provider}/`;
  let files: string[];
  try {
    const sourceDirectory = path.posix.join(source.handle.root, prefix);
    files = (await remoteFiles(source, sourceDirectory, 'list remote sessions')).filter((file) => file.startsWith(prefix));
  }
  catch { return false; }
  const sourceFile = files.find((file) => provider === 'claude'
    ? file.includes('/projects/') && path.posix.basename(file) === `${session}.jsonl`
    : (file.includes('/sessions/') || file.includes('/archived_sessions/')) && path.posix.basename(file).endsWith(`${session}.jsonl`));
  if (!sourceFile) return false;
  try {
    const pending: { file: string; content: Buffer }[] = [];
    let file: string | undefined = sourceFile;
    const seen = new Set<string>();
    // Stay within the selected source account home while resolving ancestors.
    const sourceHome = sourceFile.split(/\/(?:sessions|archived_sessions)\//)[0];
    while (file) {
      if (seen.has(file)) throw new CodexHistoryError(`cyclic lineage for ${session}`);
      seen.add(file);
      let content: Buffer;
      if (provider === 'codex') {
        const id = path.posix.basename(file).match(/([0-9a-f-]{36})\.jsonl$/i)?.[1]
          ?? path.posix.basename(file).replace(/^rollout-/, '').replace(/\.jsonl$/, '');
        const candidates = [];
        for (const candidate of files.filter((candidate) =>
          (candidate.startsWith(`${sourceHome}/sessions/`) || candidate.startsWith(`${sourceHome}/archived_sessions/`))
          && path.posix.basename(candidate).endsWith(`${id}.jsonl`)))
          candidates.push({ file: candidate, content: await readRemoteHistory(source, candidate, budget) });
        const kept = selectCodexHistoryCopy(candidates, id);
        file = kept.file; content = kept.content;
      } else content = await readRemoteHistory(source, file, budget);
      pending.push({ file, content });
      const base = provider === 'codex' ? codexHistoryBase(content) : undefined;
      if (!base) break;
      file = files.find((candidate) =>
        (candidate.startsWith(`${sourceHome}/sessions/`) || candidate.startsWith(`${sourceHome}/archived_sessions/`))
        && path.posix.basename(candidate).endsWith(`${base}.jsonl`));
      if (!file) throw new CodexHistoryError(`missing ancestor ${base}`);
    }
    const destinationPrefix = `${remoteAgentHomeRelative(provider, destinationLocalHome)}/`;
    const runtimeBin = provider === 'codex' ? await ensureRemoteNode(destination) : undefined;
    if (provider === 'codex' && agent) await quiesceRemoteCodexHome(destination, path.posix.join(destination.handle.root, destinationPrefix), agent);
    for (const entry of pending.reverse()) {
      if (provider === 'codex') {
        const id = path.posix.basename(entry.file).match(/([0-9a-f-]{36})\.jsonl$/i)?.[1]
          ?? path.posix.basename(entry.file).replace(/^rollout-/, '').replace(/\.jsonl$/, '');
        await publishRemoteCodexHistory(destination, { relative: destinationPrefix.slice(0, -1),
          absolute: path.posix.join(destination.handle.root, destinationPrefix), runtimeBin }, entry, id);
      } else {
        const file = `${destinationPrefix}projects/${claudeCwdSlug(destination.handle.root)}/${session}.jsonl`;
        await destination.writeFileBuffer(file, entry.content);
        const chmod = await destination.exec('chmod', ['600', path.posix.join(destination.handle.root, file)]);
        if (chmod.code !== 0) return false;
      }
    }
    return true;
  } catch (error) {
    if (error instanceof CodexHistoryError) throw error;
    return false;
  }
}

/** Reap an interrupted attempt before any history publication, not merely
 * before starting its replacement: this agent's, never another's. */
async function quiesceRemoteCodexHome(world: World, absolute: string, agent: string): Promise<void> {
  const result = await world.exec('bash', ['-lc', quiesceCommand(absolute, agent, Date.now())]);
  if (result.code !== 0) throw new CodexHistoryError(`could not stop previous writer: ${result.stderr || result.stdout}`);
}

/** Stop this agent's previous writer in the home (and an orphan of a release
 * before per-agent records), if the host launched it before it asked for this
 * command (`issued`, host milliseconds, as the launcher records its own
 * launch). A provider may run a command whose stream it already dropped long
 * after: that late command must never stop a newer turn's agent. */
function quiesceCommand(absolute: string, agent: string, issued: number): string {
  const files = [remoteAgentProcessFiles(absolute, agent).pidFile, path.posix.join(absolute, LEGACY_PID_FILE)];
  return `${PROCESS_IDENTITY}
for pidfile in ${files.map(quote).join(' ')}; do
  [ -s "$pidfile" ] || continue
  read -r old launched id < "$pidfile" || [ -n "$old" ]; case "$old" in ''|*[!0-9]*) exit 1;; esac
  case "$launched" in ''|*[!0-9]*) ;; *) [ "$launched" -ge ${issued} ] && continue;; esac
  if [ -n "\${id:-}" ] && [ "$(identity "$old")" = "$id" ]; then
    kill -TERM -- "-$old" 2>/dev/null || kill -TERM "$old" 2>/dev/null || true
    i=0; while kill -0 "$old" 2>/dev/null && [ "$i" -lt 50 ]; do sleep 0.1; i=$((i+1)); done
    if kill -0 "$old" 2>/dev/null; then kill -KILL -- "-$old" 2>/dev/null || kill -KILL "$old" 2>/dev/null || true; fi
    i=0; while kill -0 "$old" 2>/dev/null && [ "$i" -lt 50 ]; do sleep 0.1; i=$((i+1)); done
    if kill -0 "$old" 2>/dev/null; then echo 'previous Codex writer did not stop' >&2; exit 1; fi
  fi
  rm -f "$pidfile"
done`;
}

function claudeCwdSlug(worldPath: string): string { return worldPath.replace(/[^a-zA-Z0-9]/g, '-'); }

/** Browser MCPs execute in the sandbox, while Karmax platform tools cross the
 * existing app-server stdio channel and execute on the trusted host. Remove the
 * old host-specific Karmax MCP table and preserve every other user entry. */
function remoteCodexConfig(localHome: string, browserMcp?: RemoteAgentHome['browserMcp']): string {
  let config = '';
  // Host settings are authoritative on every turn, like the skills seeded above.
  try { config = fs.readFileSync(path.join(localHome, 'config.toml'), 'utf8'); } catch { /* new home */ }
  config = removeTomlTable(removeTomlTable(removeTomlTable(config,
    'mcp_servers.karmax'), 'mcp_servers.chrome-devtools'), 'mcp_servers.playwright').trimEnd();
  for (const [name, server] of Object.entries(browserMcp ?? {})) {
    config += `\n\n[mcp_servers.${name}]\ncommand = ${JSON.stringify(server.command)}\nargs = ${JSON.stringify(server.args)}\n`;
    if (server.env && Object.keys(server.env).length) {
      config += `\n[mcp_servers.${name}.env]\n${Object.entries(server.env).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join('\n')}\n`;
    }
  }
  return config;
}

type BrowserKind = 'chrome-devtools' | 'playwright';

function configuredBrowser(home: string, provider: Provider): BrowserKind | undefined {
  try {
    if (provider === 'claude') {
      const value = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'))?.mcpServers;
      if (value?.['chrome-devtools']) return 'chrome-devtools';
      if (value?.playwright) return 'playwright';
      return undefined;
    }
    const value = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
    if (/^\s*\[mcp_servers\.chrome-devtools]\s*$/m.test(value)) return 'chrome-devtools';
    if (/^\s*\[mcp_servers\.playwright]\s*$/m.test(value)) return 'playwright';
  } catch { /* a home without MCP configuration needs no browser bootstrap */ }
  return undefined;
}

/** Browser tools ready in a world: what the readiness marker records. */
interface BrowserTools { chromium: string; bin: string; cache: string }

/** What the bootstrap found of the browser tools, in one pass (LT-22). */
interface BrowserProbe {
  /** The marker, when its versions are current and every executable it names is there. */
  ready?: BrowserTools;
  /** A template's baked browser tools are present. */
  baked: boolean;
  /** Digest of the CDP launcher the world holds, if any. */
  launcher?: string;
  /** The launcher's own check (KARMAX_CDP_PREFLIGHT), run when asked and the world holds this
   * release's launcher: `blocked` says why its browser cannot start, if no retry would change it. */
  preflight?: { blocked?: string };
}

const BROWSER_ROOT = `${REMOTE_ROOT}/tools/browser-${PLAYWRIGHT_VERSION}`;
const BROWSER_MARKER_FILE = `${BROWSER_ROOT}/ready.json`;
const CDP_LAUNCHER = `${REMOTE_ROOT}/chrome-cdp-launcher.mjs`;
const BROWSER_VERSIONS = { playwright: PLAYWRIGHT_VERSION, chromeMcp: CHROME_DEVTOOLS_MCP_VERSION, playwrightMcp: PLAYWRIGHT_MCP_VERSION };
const cdpLauncherSource = () => fs.readFileSync(fileURLToPath(new URL('../autonomy/chrome-cdp-launcher.mjs', import.meta.url)), 'utf8');
/** The module the launcher imports to redact filled secrets, beside it. */
const BROWSER_SECRETS = `${REMOTE_ROOT}/browser-secrets.mjs`;
const browserSecretsSource = () => fs.readFileSync(fileURLToPath(new URL('../autonomy/browser-secrets.mjs', import.meta.url)), 'utf8');
/** The page side of upload_file the launcher answers pickers and drop zones with (#1786), beside it: `.mjs`, so Node reads it as a module there. */
const PAGE_FILES = `${REMOTE_ROOT}/page-files.mjs`;
const pageFilesSource = () => fs.readFileSync(fileURLToPath(new URL('../../browser-extension/lib/page-files.js', import.meta.url)), 'utf8');
/** The task computer's half of browsing through a person's computer (wiki
 * features/browsing-relay): the proxy the agent's browser goes through and the
 * tunnel module it shares with the relay, shipped beside the launcher. */
export const RELAY_DIR = `${REMOTE_ROOT}/relay`;
export const RELAY_SESSION_FILE = `${RELAY_DIR}/session.json`;
const RELAY_FILES = ['tunnel.mjs', 'world-proxy.mjs'] as const;
const relaySource = (name: string) => fs.readFileSync(fileURLToPath(new URL(`../relay/${name}`, import.meta.url)), 'utf8');

// Runs in the sandbox with the paired Node: the readiness marker, the
// executables it names, the baked alternative and the launcher's digest.
const REMOTE_BROWSER_PROBE = String.raw`
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const [marker, launcher, versionsJson, preflightJson, ...shipped] = process.argv.slice(1);
const versions = JSON.parse(versionsJson);
const executable = (file) => { try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; } };
let ready;
try {
  const cached = JSON.parse(fs.readFileSync(marker, 'utf8'));
  if (Object.entries(versions).every(([key, value]) => cached[key] === value)
    && ['chromium', 'bin', 'cache'].every((key) => typeof cached[key] === 'string')
    && [cached.chromium, path.join(cached.bin, 'playwright-mcp'), path.join(cached.bin, 'chrome-devtools-mcp')].every(executable))
    ready = { chromium: cached.chromium, bin: cached.bin, cache: cached.cache };
} catch {}
const baked = !ready && executable('/opt/karmax/bin/playwright-mcp') && executable('/opt/karmax/bin/chrome-devtools-mcp')
  && fs.existsSync('/opt/karmax/smoke.mjs');
let digest;
try { const hash = crypto.createHash('sha256'); for (const file of [launcher, ...shipped]) hash.update(fs.readFileSync(file)).update('\0'); digest = hash.digest('hex'); } catch {}
// Only this release's launcher is asked (an older one would start its browser): it reads, starts nothing.
const ask = JSON.parse(preflightJson);
let preflight;
if (ask && digest === ask.digest) try {
  const out = require('node:child_process').execFileSync(process.execPath, [launcher], { timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, ...ask.env } }).toString();
  const answer = JSON.parse(out.trim().split('\n').pop());
  preflight = typeof answer?.blocked?.message === 'string' ? { blocked: answer.blocked.message } : {};
} catch {}
process.stdout.write('\n${BROWSER_MARKER}' + JSON.stringify({ ...(ready ? { ready } : {}), baked, ...(digest ? { launcher: digest } : {}),
  ...(preflight ? { preflight } : {}) }) + '\n');
`;

function browserProbeCommand(world: World, node: string, preflight = false): string {
  return [node, '-e', REMOTE_BROWSER_PROBE, path.posix.join(world.handle.root, BROWSER_MARKER_FILE),
    path.posix.join(world.handle.root, CDP_LAUNCHER), JSON.stringify(BROWSER_VERSIONS),
    JSON.stringify(preflight ? { digest: launcherUnitDigest(), env: preflightEnv(world) } : null),
    ...RELAY_FILES.map((name) => path.posix.join(world.handle.root, RELAY_DIR, name)), path.posix.join(world.handle.root, BROWSER_SECRETS),
    path.posix.join(world.handle.root, PAGE_FILES)].map(quote).join(' ');
}

function parseBrowserProbe(stdout: string): BrowserProbe | undefined {
  const line = stdout.split('\n').reverse().find((candidate) => candidate.startsWith(BROWSER_MARKER));
  let probe: any;
  try { probe = JSON.parse(line!.slice(BROWSER_MARKER.length)); } catch { return undefined; }
  const ready = probe?.ready;
  if (typeof probe?.baked !== 'boolean' || (probe.launcher !== undefined && typeof probe.launcher !== 'string')
    || (ready !== undefined && !['chromium', 'bin', 'cache'].every((key) => typeof ready?.[key] === 'string'))) return undefined;
  const blocked = probe.preflight?.blocked;
  return { baked: probe.baked, ...(ready ? { ready: { chromium: ready.chromium, bin: ready.bin, cache: ready.cache } } : {}),
    ...(probe.launcher ? { launcher: probe.launcher } : {}),
    ...(probe.preflight && typeof probe.preflight === 'object' ? { preflight: typeof blocked === 'string' ? { blocked: boundedReason(blocked) } : {} } : {}) };
}

/** A reason the sandbox wrote: one bounded line, for the agent and its conversation. */
const boundedReason = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 300);

/** Digest of the launcher, the relay files it starts and the module it imports, as this release ships them (and the probe measures them). */
let unitDigest: string | undefined;
function launcherUnitDigest(): string {
  if (unitDigest) return unitDigest;
  const hash = crypto.createHash('sha256');
  for (const text of [cdpLauncherSource(), ...RELAY_FILES.map(relaySource), browserSecretsSource(), pageFilesSource()]) hash.update(Buffer.from(text)).update('\0');
  return unitDigest = hash.digest('hex');
}
const browserProfile = (world: World) => path.posix.join(world.handle.root, REMOTE_ROOT, 'browser-profile');
/** What the launcher's preflight reads: the port, the profile and the owner record its browser keeps (KEEP_ALIVE),
 * as browserServers gives them, so tavya's own browser from an earlier turn is its own, never a blocker. */
const preflightEnv = (world: World): Record<string, string> => ({ KARMAX_CDP_PREFLIGHT: '1', KARMAX_CDP_PORT: String(DEFAULT_CDP_PORT),
  KARMAX_CDP_KEEP_ALIVE: '1', KARMAX_CDP_USER_DATA_DIR: browserProfile(world) });

/** The browser MCP servers for this world, rewritten to sandbox-local, pinned
 * executables. Readiness is established once per turn (LT-22): by the
 * bootstrap prewarmed beside prompt preparation when there is one, including
 * a first turn's smoke test, otherwise by one probe here. */
export async function ensureRemoteBrowser(world: World, browser: BrowserKind, runtimeBin?: string): Promise<NonNullable<RemoteAgentHome['browserMcp']>> {
  const entry = bootstraps.get(world.withoutProjectEnvironment?.() ?? world);
  const bin = runtimeBin ?? (await entry?.bootstrap.catch(() => undefined))?.runtimeBin;
  // A prewarmed repair that failed is this turn's failure; only a lost
  // connection, or a bootstrap that never reached the browser, is tried again.
  let tools = await entry?.browser?.catch((error) => {
    if (browserFailures.has(error) && !lostConnection(error)) throw error;
    return undefined;
  });
  const prewarmed = !!tools;
  let probe: BrowserProbe | undefined;
  if (!tools) {
    const ready = timed('bootstrap.browser.ready', async () => {
      probe = parseBrowserProbe((await world.exec('bash', ['-c',
        browserProbeCommand(world, bin ? path.posix.join(bin, 'node') : 'node', browser === 'chrome-devtools')])).stdout);
      return readyBrowser(world, bin, probe);
    });
    if (entry) entry.browser = ready;
    tools = await ready;
  }
  const servers = browserServers(world, browser, tools, bin);
  if (browser === 'chrome-devtools') {
    // The probe asked the launcher when the world held this release's; else (it was just shipped) ask it now.
    const reason = prewarmed && entry?.blocker ? await entry.blocker.catch(() => undefined)
      : probe?.preflight ? probe.preflight.blocked : await browserBlocker(world, bin);
    if (reason) throw new AgentToolBlocked(browser, reason);
  }
  return servers;
}

/**
 * The launcher's own check (KARMAX_CDP_PREFLIGHT, chrome-cdp-launcher.mjs
 * `blocker`): why its browser cannot start, when no retry would change that
 * (another process holds its port or profile), else undefined. Reads only. A
 * check that cannot run says nothing: the launcher then fails as it did, and
 * the turn is retried once without it (AgentToolsUnavailable).
 */
async function browserBlocker(world: World, runtimeBin: string | undefined): Promise<string | undefined> {
  const result = await world.exec(runtimeBin ? path.posix.join(runtimeBin, 'node') : 'node', [path.posix.join(world.handle.root, CDP_LAUNCHER)],
    { env: preflightEnv(world), timeoutMs: 20_000 }).catch(() => undefined);
  const line = result?.stdout.split('\n').reverse().find((candidate) => candidate.startsWith('{'));
  try {
    const message = JSON.parse(line ?? '')?.blocked?.message;
    return typeof message === 'string' && message.trim() ? boundedReason(message) : undefined;
  } catch { return undefined; }
}

/** Provider templates are the fast path; this sandbox-local installation is the
 * compatibility path for stock/custom environments. The launch smoke test is
 * the actual guarantee: a world is never handed to an agent with a configured
 * browser MCP that cannot start its browser. The marker and the CDP launcher
 * are written only when the probe found them missing or different. */
async function readyBrowser(world: World, runtimeBin: string | undefined, probe?: BrowserProbe,
  /** Told when this release's launcher is in place, before the browser's repair ends (its preflight may run then). */
  onLauncher?: (written: Promise<unknown>) => void): Promise<BrowserTools> {
  // The launcher and the relay files it starts are one unit: any of them changed or missing writes them all.
  const launcherWrite = probe?.launcher === launcherUnitDigest() ? undefined
    : Promise.all([world.writeFile(CDP_LAUNCHER, cdpLauncherSource()), ...RELAY_FILES.map((name) => world.writeFile(`${RELAY_DIR}/${name}`, relaySource(name))),
      world.writeFile(BROWSER_SECRETS, browserSecretsSource()), world.writeFile(PAGE_FILES, pageFilesSource())]);
  launcherWrite?.catch(() => undefined);
  onLauncher?.(launcherWrite ?? Promise.resolve());
  const tools = probe?.ready ?? await repairBrowser(world, runtimeBin, probe);
  if (!probe?.ready) await world.writeFile(BROWSER_MARKER_FILE, JSON.stringify({ ...tools, ...BROWSER_VERSIONS }));
  await launcherWrite;
  return tools;
}

async function repairBrowser(world: World, runtimeBin: string | undefined, probe?: BrowserProbe): Promise<BrowserTools> {
  const absolute = path.posix.join(world.handle.root, BROWSER_ROOT);
  const bin = path.posix.join(absolute, 'node_modules/.bin');
  const browserCache = path.posix.join(absolute, 'browsers');
  let chromium = '';
  let resolvedBin = bin;
  let resolvedCache = browserCache;
  const nodeCommand = runtimeBin ? path.posix.join(runtimeBin, 'node') : 'node';
  const pathEnv = runtimeBin ? `${runtimeBin}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin` : undefined;
  const bakedRoot = '/opt/karmax/browser';
  const bakedCache = '/opt/karmax/browsers';
  // One repair at a time per sandbox, including an abandoned turn's still-running
  // one. A step waits only for what is left of the repair's nine minutes, so a
  // late lock never runs its step into the ten-minute command timeout.
  const started = Date.now();
  const locked = () => sandboxLock(path.posix.join(absolute, '.install.lock'), Math.max(1, 540 - Math.floor((Date.now() - started) / 1000)));
  const busy = () => new Error('remote browser tools are still being installed by another turn in this sandbox; its lock stayed busy');
  const baked = probe ? { code: probe.baked ? 0 : 1 }
    : await world.exec('bash', ['-lc', 'test -x /opt/karmax/bin/playwright-mcp && test -x /opt/karmax/bin/chrome-devtools-mcp && test -f /opt/karmax/smoke.mjs']);
  if (baked.code === 0) {
    const executable = await world.exec(nodeCommand, ['-e', "process.stdout.write(require('playwright').chromium.executablePath())"], {
      env: { NODE_PATH: path.posix.join(bakedRoot, 'node_modules'), PLAYWRIGHT_BROWSERS_PATH: bakedCache,
        ...(pathEnv ? { PATH: pathEnv } : {}) }, timeoutMs: 30_000,
    });
    const smoke = await world.exec(nodeCommand, ['/opt/karmax/smoke.mjs'], {
      env: { PLAYWRIGHT_BROWSERS_PATH: bakedCache, ...(pathEnv ? { PATH: pathEnv } : {}) }, timeoutMs: 60_000 });
    if (executable.code === 0 && executable.stdout.trim() && smoke.code === 0) {
      chromium = executable.stdout.trim();
      resolvedBin = '/opt/karmax/bin';
      resolvedCache = bakedCache;
    }
  }
  if (!chromium) {
    const packages = [
      `playwright@${PLAYWRIGHT_VERSION}`,
      `@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}`,
      `chrome-devtools-mcp@${CHROME_DEVTOOLS_MCP_VERSION}`,
    ];
    const install = await timed('bootstrap.browser.install', () => world.exec('bash', ['-lc', [
      `mkdir -p ${quote(absolute)} ${quote(browserCache)} || exit 1`,
      locked(),
      [...(runtimeBin ? [`export PATH=${quote(pathEnv!)}\${PATH:+:$PATH}`] : []),
        `npm install --prefix ${quote(absolute)} --no-audit --no-fund --omit=dev ${packages.map(quote).join(' ')}`,
        `PLAYWRIGHT_BROWSERS_PATH=${quote(browserCache)} ${quote(path.posix.join(bin, 'playwright'))} install chromium`,
      ].join(' && '),
    ].join('\n')], { timeoutMs: 10 * 60_000 }));
    if (install.code === LOCK_BUSY) throw busy();
    if (install.code !== 0) throw new Error(`remote browser installation failed: ${install.stderr || install.stdout}`);
    const executable = await world.exec(nodeCommand, ['-e', "process.stdout.write(require('playwright').chromium.executablePath())"], {
      cwd: absolute, env: { NODE_PATH: path.posix.join(absolute, 'node_modules'), PLAYWRIGHT_BROWSERS_PATH: browserCache,
        ...(pathEnv ? { PATH: pathEnv } : {}) }, timeoutMs: 30_000,
    });
    if (executable.code !== 0 || !executable.stdout.trim()) throw new Error(`could not locate remote Chromium: ${executable.stderr}`);
    chromium = executable.stdout.trim();
    const smoke = await world.exec(nodeCommand, ['-e', "require('playwright').chromium.launch({headless:true,args:['--no-sandbox']}).then(async b=>{await b.close()}).catch(e=>{console.error(e);process.exit(1)})"], {
      cwd: absolute, env: { NODE_PATH: path.posix.join(absolute, 'node_modules'), PLAYWRIGHT_BROWSERS_PATH: browserCache,
        ...(pathEnv ? { PATH: pathEnv } : {}) }, timeoutMs: 60_000,
    });
    if (smoke.code !== 0) {
      // Stock provider environments frequently have a package manager and
      // passwordless sudo even when browser libraries are absent. Repair that
      // case once; custom locked-down images still fail with an actionable
      // template/image error instead of handing the agent a broken MCP.
      // Under the same lock: two install-deps would contend for dpkg's.
      const dependencyInstall = await world.exec('bash', ['-lc', [
        locked(),
        ...(runtimeBin ? [`export PATH=${quote(pathEnv!)}\${PATH:+:$PATH}`] : []),
        `installer=${quote(path.posix.join(bin, 'playwright'))}`,
        'if [ "$(id -u)" = 0 ]; then "$installer" install-deps chromium',
        'elif command -v sudo >/dev/null 2>&1; then sudo -n "$installer" install-deps chromium',
        'else exit 126',
        'fi',
      ].join('\n')], { env: { PLAYWRIGHT_BROWSERS_PATH: browserCache,
        ...(pathEnv ? { PATH: pathEnv } : {}) }, timeoutMs: 10 * 60_000 });
      if (dependencyInstall.code === LOCK_BUSY) throw busy();
      const repaired = dependencyInstall.code === 0
        ? await world.exec(nodeCommand, ['-e', "require('playwright').chromium.launch({headless:true,args:['--no-sandbox']}).then(async b=>{await b.close()}).catch(e=>{console.error(e);process.exit(1)})"], {
            cwd: absolute, env: { NODE_PATH: path.posix.join(absolute, 'node_modules'), PLAYWRIGHT_BROWSERS_PATH: browserCache,
              ...(pathEnv ? { PATH: pathEnv } : {}) }, timeoutMs: 60_000,
          })
        : dependencyInstall;
      if (repaired.code !== 0) throw new Error(`remote Chromium readiness probe failed; select a ${BRAND} browser template/image or permit Playwright OS-dependency installation: ${repaired.stderr || repaired.stdout || smoke.stderr || smoke.stdout}`);
    }
  }
  return { chromium, bin: resolvedBin, cache: resolvedCache };
}

function browserServers(world: World, browser: BrowserKind, tools: BrowserTools,
  runtimeBin?: string): NonNullable<RemoteAgentHome['browserMcp']> {
  const nodeCommand = runtimeBin ? path.posix.join(runtimeBin, 'node') : 'node';
  const pathEnv = runtimeBin ? `${runtimeBin}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin` : undefined;
  const env = { PLAYWRIGHT_BROWSERS_PATH: tools.cache, ...(pathEnv ? { PATH: pathEnv } : {}) };
  if (browser === 'playwright')
    return { playwright: { command: path.posix.join(tools.bin, 'playwright-mcp'), args: ['--headless', '--no-sandbox', '--isolated'], env } };
  // Run chrome-devtools-mcp through karmax's launcher so the sandbox browser
  // exposes a loopback DevTools port (wiki plans/PLAN-passwords §5B, cloud path): the
  // launcher opens Chromium with --remote-debugging-port and attaches the baked
  // chrome-devtools-mcp bin via --browserUrl. That in-world port is what the
  // gateway's remote fill (world-fill.ts, over world.exec) types into. The
  // launcher also sets vm.overcommit_memory=1 first (KARMAX_CDP_SET_OVERCOMMIT):
  // the default ~512MB E2B sandbox ships overcommit=0, under which Chrome's V8
  // renderer cannot reserve its virtual CodeRange and dies, hanging all
  // page-level CDP (see findings/e2b-headless-chrome-overcommit.md). It
  // self-falls-back to pipe mode if the browser can't open, so tools never
  // regress. readyBrowser ships the dep-free launcher into the world.
  return { 'chrome-devtools': {
    command: nodeCommand,
    args: [path.posix.join(world.handle.root, CDP_LAUNCHER)],
    env: {
      ...env,
      KARMAX_CDP_MCP_BIN: path.posix.join(tools.bin, 'chrome-devtools-mcp'),
      KARMAX_CDP_MCP_VERSION: CHROME_DEVTOOLS_MCP_VERSION,
      KARMAX_CDP_CHROME: tools.chromium,
      KARMAX_CDP_PORT: String(DEFAULT_CDP_PORT),
      KARMAX_CDP_NO_SANDBOX: '1',
      KARMAX_CDP_SET_OVERCOMMIT: '1',
      // A human approval ends the provider/MCP turn, not the browser session.
      // The task-isolated world owns this process and its private profile.
      KARMAX_CDP_KEEP_ALIVE: '1',
      KARMAX_CDP_USER_DATA_DIR: browserProfile(world),
      // Browsing through the task's person's computer (wiki features/browsing-relay).
      KARMAX_RELAY_PROXY: path.posix.join(world.handle.root, RELAY_DIR, 'world-proxy.mjs'),
      KARMAX_RELAY_SESSION: path.posix.join(world.handle.root, RELAY_SESSION_FILE),
      // Sign-ins a person handed over and took back (wiki features/browser-extension § Sign-in handover).
      KARMAX_HANDOVER_DIR: path.posix.join(world.handle.root, HANDOVER_DIR),
      // On a desktop world the agent's browser is the one on screen, so a
      // person can sign in for it through the desktop view (then save_session
      // keeps the sign-in). E2B Desktop and Daytona Computer Use draw on :0.
      ...(world.handle.meta?.environmentFlavor === 'desktop' ? { KARMAX_CDP_HEADFUL: '1', DISPLAY: ':0' } : {}),
    },
  } };
}

/** Bring stock provider images up to the minimum runtime required by the pinned
 * Codex/Claude and browser MCP packages. The runtime is installed from npm into
 * the world injection surface, so users do not need to rebuild their selected
 * E2B template merely because its system Node is stale. Reuse the paired runtime
 * on later turns even if task commands replace system Node/npm. */
export async function ensureRemoteNode(world: World): Promise<string> {
  // This turn's bootstrap, prewarmed or seeded, already installed it.
  const prepared = await bootstraps.get(world.withoutProjectEnvironment?.() ?? world)?.bootstrap.catch(() => undefined);
  return prepared?.runtimeBin ?? (await timed('bootstrap.node', () => runBootstrap(world, {}))).runtimeBin;
}

function remoteNodeRuntime(world: World): { bin: string; install: string; expose: string } {
  const acceptable = "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=12)?0:1)";
  // Task commands can replace system Node with an npx-cache symlink. Its
  // version still passes while npm's inferred prefix is unusable (task 201).
  // Keep the paired, pinned runtime stable across every turn.
  const root = path.posix.join(world.handle.root, `${REMOTE_ROOT}/tools/node-${REMOTE_NODE_VERSION}`);
  const bin = path.posix.join(root, 'bin');
  const node = path.posix.join(bin, 'node');
  return { bin, expose: exposeRemoteNodeCommand(bin), install: [
    `mkdir -p ${quote(bin)} || exit 1`,
    // Two npm installs into one prefix corrupt it. The bootstrap's own
    // timeout is five minutes; leave the installation one of them.
    sandboxLock(path.posix.join(root, '.install.lock'), 240),
    [installRemoteNodeCommand(root, REMOTE_NODE_VERSION, REMOTE_NPM_VERSION),
    `ln -sfn ../node_modules/node/bin/node ${quote(node)}`,
    `ln -sfn ../node_modules/npm/bin/npm-cli.js ${quote(path.posix.join(bin, 'npm'))}`,
    `ln -sfn ../node_modules/npm/bin/npx-cli.js ${quote(path.posix.join(bin, 'npx'))}`,
    `${quote(node)} -e ${quote(acceptable)}`].join(' && '),
  ].join('\n') };
}

function removeTomlTable(source: string, owned: string): string {
  let remove = false;
  return source.split(/(?<=\n)/).filter((line) => {
    const header = line.match(/^\s*\[([^\]]+)]\s*(?:#.*)?(?:\r?\n)?$/);
    if (header) {
      const table = header[1]!.trim();
      remove = table === owned || table.startsWith(`${owned}.`);
    }
    return !remove;
  }).join('');
}

function quote(value: string): string { return `'${value.replace(/'/g, `'\\''`)}'`; }
