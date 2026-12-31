import { workEnvironment, openCodeWorkEnvironment } from './work-environment.js';
import { currentTiming } from '../timing/index.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import {
  PROTOCOL_VERSION,
  RequestError,
  client,
  methods,
  ndJsonStream,
  type AgentCapabilities,
  type AuthMethod,
  type ContentBlock,
  type McpServer,
  type SessionConfigOption,
  type SessionUpdate,
  type ToolCall,
} from '@agentclientprotocol/sdk';
import type { AgentProfile } from '../domain/types.js';
import { platformMcpSpec, scrubbedEnv } from '../autonomy/config-homes.js';
import {
  acpHomeArgs,
  apiKeyEnv,
  credentialAliases,
  credentialProvider,
  isAcpProvider,
  keyProvider,
  modelProviderFromModel,
  openCodeConfigDir,
  type AcpProvider,
} from './provider-registry.js';
import { karmaxHome } from '../config/paths.js';
import { ensureAntigravityCli, localProviderCli } from './provider-cli.js';
import { markOpenCodeDependencies } from './opencode-dependencies.js';
import { ensureKimiLoginFresh, staleKimiTokens } from './kimi-logins.js';
import { fileSessions, harnessTools } from './acp-harnesses.js';
import { PLATFORM_MCP_TOOLS_ENV } from '../mcp/tool-filter.js';
import { antigravityTokenStale, ensureAntigravityLoginFresh } from './antigravity-logins.js';
import { withTimeout } from '../util/timeout.js';
import { briefed, messagesToDeliver } from './history.js';
import { acpPromptBlocks } from './images.js';
import { activityDetail, toolActivityDetail } from './activity.js';
import { sessionSaveNotice } from './session-notice.js';
import { createCustodyEnv, registerAgent, unregisterAgent, killAgent } from './custody.js';
import { PLATFORM_TOOL_SCHEMAS, SDK_CONTROL_TOOL_NAMES, turnToolHandlers } from './tools.js';
import { desktopActionTitle, forWorld, isDesktopTool } from './desktop-tool.js';
import { CONTROL_SERVER_NAME, CONTROL_SOCKET_ENV, CONTROL_TOKEN_ENV, CONTROL_TOOLS_ENV, controlMcpServerSpec, remoteControlBridge,
  startControlBridge, type ControlBridge, type RemoteControlBridge } from './control-bridge.js';
import { trackProcess } from '../util/processes.js';
import { isRemoteAgentWorld, remoteAgentEnv, spawnRemoteAgentProcess, turnAgent, type RemoteSpawnedProcess } from './remote-process.js';
import { exportRemoteAcpSession, multiplexAcpChannel, OPENCODE_ATTACHMENTS_PLUGIN, OPENCODE_STALL_GUARD_PLUGIN, prepareRemoteAcpTurn, remoteAcpSupported, type RemoteAcpTurn } from './remote-acp.js';
import { worldWorkingDirectory } from '../world/types.js';
import type { AdapterTurn, AgentAdapter, PlatformToolContext, TurnInput } from './types.js';
import type { World } from '../world/types.js';
import { runChatCompletionsTurn } from './computerless.js';
import { ClaudeAdapter } from './claude.js';
import { BRAND } from '../domain/brand.js';
import { handsOverMidTurn } from '../domain/participants.js';
import { KIMI_CODE_EFFORT, OPENCODE_REFUSED_EFFORT } from './effort.js';
import { ModelRequestStalled, ProviderOutage, ProviderStreamError, SandboxProviderFailure } from './limits.js';
import { AgentMadeNoProgress, lostResponsesMessage, ProviderKeepsFailing, withProviderTrace, type ProviderTrace } from './no-progress.js';
import { ensureOpenCodeLoginFresh, OPENCODE_SANDBOX_REFRESH_MARGIN_MS, openCodeRefresher, staleOpenCodeEntries } from './opencode-logins.js';

interface HarnessSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}

interface AcpTerminal {
  child: ChildProcess;
  custodyId: string;
  output: string;
  truncated: boolean;
  limit: number;
  exitStatus?: { exitCode?: number | null; signal?: string | null };
  exited: Promise<{ exitCode?: number | null; signal?: string | null }>;
}

/** Choose a non-interactive ACP auth method from the agent's advertised list. */
export function selectAcpAuthMethod(
  authMethods: AuthMethod[] | null | undefined,
  env: Record<string, string>,
  hasConfigHome: boolean,
): AuthMethod | undefined {
  if (!authMethods?.length) return undefined;
  const hasApiKey = Object.entries(env).some(([name, value]) => name.endsWith('_API_KEY') && !!value);
  const envReady = authMethods.find((method) =>
    (method as any).type === 'env_var'
    && ((method as any).vars ?? []).every((entry: any) => entry.optional || !!env[entry.name]),
  );
  if (envReady) return envReady;
  const byId = (pattern: RegExp) => authMethods.find((method) => pattern.test(method.id));
  if (hasApiKey) {
    const key = byId(/api[-_.]?key|xai\.api_key/i);
    if (key && (key as any).type !== 'terminal') return key;
  }
  if (hasConfigHome) {
    const cached = byId(/cached|session|oauth|token/i);
    if (cached && (cached as any).type !== 'terminal') return cached;
  }
  return authMethods.find((method) => (method as any).type !== 'terminal');
}

/**
 * How a turn authenticates to its harness: a method to call, none (undefined:
 * the harness needs no `authenticate`), or null: it cannot run unattended.
 * A login home's cached sign-in needs no call at all for Kimi Code and
 * Antigravity (calling Antigravity's `oauth-personal` would start a browser
 * sign-in; Kimi Code's only method is its terminal login); a Gemini API key
 * selects Antigravity's `gemini-api-key`, and Kimi Code's KIMI_MODEL_*
 * channel authenticates itself.
 */
export function acpAuthentication(provider: AcpProvider, authMethods: AuthMethod[] | null | undefined,
  env: Record<string, string>, hasConfigHome: boolean): AuthMethod | undefined | null {
  if (provider === 'kimi') return env.KIMI_MODEL_API_KEY || hasConfigHome ? undefined : null;
  if (provider === 'antigravity') {
    if (env.GEMINI_API_KEY) return authMethods?.find((method) => method.id === 'gemini-api-key');
    return hasConfigHome ? undefined : null;
  }
  if (!authMethods?.length) return undefined;
  return selectAcpAuthMethod(authMethods, env, hasConfigHome) ?? null;
}

/** Antigravity's own report of a failed model call, e.g. `⚠ agent executor
 * error: generating and executing: Error 429, Message: You exceeded your
 * current quota…` (agy 1.5.20): the error, without its prefix. */
export function antigravityExecutorError(text: string | undefined): string | undefined {
  const match = /^\s*⚠\s*(?:agent executor error|failed to construct executor):\s*([\s\S]+?)\s*$/.exec(text ?? '');
  return match?.[1];
}

/** The last `turn.ended` record of a Kimi Code session (`agents/main/wire.jsonl`). */
async function kimiLastTurnRecord(world: { exec: World['exec'] } | undefined, home: string | undefined, session: string | undefined): Promise<string | undefined> {
  if (!home || !session || !/^[A-Za-z0-9_-]{1,128}$/.test(session)) return undefined;
  if (world) {
    const read = await world.exec('sh', ['-c', `f=$(ls ${JSON.stringify(home)}/sessions/*/${session}/agents/main/wire.jsonl 2>/dev/null | head -n 1); `
      + `[ -n "$f" ] && tail -c 262144 "$f" | grep '"type":"turn.ended"' | tail -n 1`], { timeoutMs: 30_000 });
    return read.stdout.trim() || undefined;
  }
  let workspaces: string[] = [];
  try { workspaces = fs.readdirSync(path.join(home, 'sessions')); } catch { return undefined; }
  for (const workspace of workspaces) {
    const file = path.join(home, 'sessions', workspace, session, 'agents', 'main', 'wire.jsonl');
    if (!fs.existsSync(file)) continue;
    return fs.readFileSync(file, 'utf8').trim().split('\n').filter((line) => line.includes('"type":"turn.ended"')).at(-1);
  }
  return undefined;
}

/** A failed turn as Kimi Code records it: `{ type: 'turn.ended', reason:
 * 'failed', error: { code, message, details: { statusCode } } }`. */
export function kimiTurnError(record: string | undefined): string | undefined {
  try {
    const ended = JSON.parse(record ?? '') as { type?: string; reason?: string; error?: { code?: string; message?: string; details?: { statusCode?: number } } };
    if (ended.type !== 'turn.ended' || ended.reason !== 'failed') return undefined;
    const status = ended.error?.details?.statusCode;
    return `${ended.error?.message ?? 'the model call failed'} (${[ended.error?.code, status ? `HTTP ${status}` : undefined].filter(Boolean).join(', ') || 'Kimi Code'})`;
  } catch { return undefined; }
}

function appendTerminalOutput(terminal: AcpTerminal, chunk: Buffer): void {
  terminal.output += chunk.toString();
  const bytes = Buffer.from(terminal.output);
  if (bytes.length <= terminal.limit) return;
  let start = bytes.length - terminal.limit;
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  terminal.output = bytes.subarray(start).toString();
  terminal.truncated = true;
}

function openCodeModel(profile: AgentProfile): string | undefined {
  if (!profile.model) return undefined;
  const provider = credentialProvider(profile);
  const prefix = modelProviderFromModel(profile.model);
  if (!prefix) return `${provider}/${profile.model}`;
  // A standard provider/model id is already complete. When the prefix is custom
  // or ambiguous and core resolved a different API-key provider from Credentials,
  // preserve the full model id as the provider-specific model suffix.
  if (credentialAliases(provider).includes(prefix) || credentialAliases(prefix).includes(provider)) return profile.model;
  return profile.modelProvider ? `${provider}/${profile.model}` : profile.model;
}

/** How long OpenCode waits on a provider that sends nothing at all before it
 * drops the request and retries it: no response headers within
 * `headerTimeout`, no byte of the stream within `chunkTimeout` (OpenCode
 * 1.18's provider options, applied at its fetch). Any byte resets the wait, a
 * keep-alive or a thinking delta included, so a model thinking for an hour is
 * never cut off; only a provider that has gone silent is. Five minutes is
 * OpenCode's own default, stated here because the stall guard's message and
 * timing depend on it (opencode-stall-guard.mjs). Gemini and DeepSeek may hold
 * a long thought before their first byte, so their headers get ten minutes, as
 * OpenCode 2.4.4 gives them. `KARMAX_OPENCODE_SILENCE_MS` sets both (tests). */
export const OPENCODE_SILENCE_MS = 5 * 60_000;

const VENDOR_NAMES: Record<string, string> = {
  anthropic: 'Anthropic', openai: 'OpenAI', openrouter: 'OpenRouter', google: 'Google', deepseek: 'DeepSeek',
  xai: 'xAI', kimi: 'Moonshot', moonshotai: 'Moonshot', 'github-copilot': 'GitHub Copilot', mistral: 'Mistral', groq: 'Groq',
};
/** A model provider's name for a person, from OpenCode's id for it. */
function vendorName(provider: string): string {
  return VENDOR_NAMES[provider] ?? (provider ? `The model provider (${provider})` : 'The model provider');
}
export const OPENCODE_SLOW_HEADERS_MS = 10 * 60_000;

export function openCodeTimeouts(model: string | undefined, env: NodeJS.ProcessEnv = process.env): { headerTimeout: number; chunkTimeout: number } {
  const override = Number(env.KARMAX_OPENCODE_SILENCE_MS);
  if (Number.isFinite(override) && override > 0) return { headerTimeout: override, chunkTimeout: override };
  const slowHeaders = /gemini|deepseek/i.test(model ?? '');
  return { headerTimeout: slowHeaders ? OPENCODE_SLOW_HEADERS_MS : OPENCODE_SILENCE_MS, chunkTimeout: OPENCODE_SILENCE_MS };
}

function openCodeConfig(profile: AgentProfile, hasApiKey: boolean, systemPrompt: string,
  modelOptions?: Record<string, unknown>): Record<string, unknown> {
  const model = openCodeModel(profile);
  const provider = credentialProvider(profile);
  const timeouts = openCodeTimeouts(model);
  const config: Record<string, unknown> = {
    ...(model ? { model } : {}),
    // Karmax's world is the security boundary; provider-side prompts would park
    // an unattended Temporal activity with no user present to answer.
    permission: { '*': 'allow' },
    autoupdate: false,
    // No filesystem snapshots (pramana#231): they feed only OpenCode's own
    // undo and its per-message `summary.diffs`, which tavya never uses, and
    // they are most of what a long session weighs (150 of its 274 MB were
    // patches of generated files), besides a `git add` of the whole worktree
    // at every step. Tool diffs, ACP diff content, tokens and costs do not
    // depend on them. Wiki features/remote-acp-agents § Sessions.
    snapshot: false,
    // OpenCode's documented agent configuration gives Karmax's role prompt real
    // system-prompt semantics and enforces the same iteration budget exposed by
    // AgentProfile.maxTurns. Both stay process-local in CONFIG_CONTENT.
    agent: {
      build: {
        prompt: systemPrompt,
        ...(profile.maxTurns ? { steps: profile.maxTurns } : {}),
      },
    },
  };
  // Kimi Code membership keys use a coding-specific endpoint, not Moonshot's
  // pay-as-you-go endpoint. Defining it as a normal OpenCode provider preserves
  // OpenCode's real User-Agent and full harness behaviour.
  if (provider === 'kimi') {
    config.provider = {
      kimi: {
        npm: '@ai-sdk/openai-compatible',
        name: 'Kimi Code',
        options: {
          baseURL: process.env.KARMAX_KIMI_BASE_URL ?? 'https://api.kimi.com/coding/v1',
          apiKey: '{env:KIMI_API_KEY}',
          ...timeouts,
        },
        // Their effort levels too: OpenCode knows a model's levels only from
        // models.dev, which has no `kimi` provider, so without them every
        // effort tavya offered for K3 was dropped.
        models: Object.fromEntries(Object.entries({
          k3: 'Kimi K3',
          'kimi-for-coding': 'Kimi K2.7 Code',
          'kimi-for-coding-highspeed': 'Kimi K2.7 Code HighSpeed',
        }).map(([id, name]) => [id, {
          name,
          ...(KIMI_CODE_EFFORT[id]?.length
            ? { variants: Object.fromEntries(KIMI_CODE_EFFORT[id]!.map((effort) => [effort, { reasoningEffort: effort }])) }
            : {}),
        }])),
      },
    };
  } else if (hasApiKey) {
    // Explicit env interpolation avoids relying on each AI SDK package's
    // conventional variable name (Google alone has several). The secret remains
    // process-local and the provider implementation remains OpenCode's official one.
    // Options the key comes with (OpenRouter routing on tavya's included key)
    // apply to the model as OpenCode names it within its provider.
    // A level the pinned OpenCode would offer but cannot send is switched off,
    // so a stale choice runs at the model's default instead of failing the turn.
    const id = model?.startsWith(`${provider}/`) ? model.slice(provider.length + 1) : undefined;
    const refused = OPENCODE_REFUSED_EFFORT[provider] ?? [];
    const modelConfig = {
      ...(modelOptions ? { options: modelOptions } : {}),
      ...(refused.length ? { variants: Object.fromEntries(refused.map((effort) => [effort, { disabled: true }])) } : {}),
    };
    config.provider = {
      [provider]: {
        options: { apiKey: `{env:${apiKeyEnv(provider)}}`, ...timeouts },
        ...(id && Object.keys(modelConfig).length ? { models: { [id]: modelConfig } } : {}),
      },
    };
  } else {
    // A sign-in (Copilot, ChatGPT, SuperGrok): OpenCode's own provider, with tavya's waits.
    config.provider = { [provider]: { options: timeouts } };
  }
  return config;
}

/** The most output (thinking included) OpenCode lets one model call write;
 * OpenCode's own default is 32,000, and it never asks more than the model's
 * limit. At high effort Claude Haiku 5.5 thought past 32,000 tokens in 3 of 8
 * harder tasks of tavya's model evaluation (up to 57,498) and DeepSeek V4.1
 * Flash in 1 of 36 runs: the call stopped at the cap with nothing written. */
export const OPENCODE_OUTPUT_TOKEN_MAX = 64_000;

/** Above this, OpenCode reads the system prompt from a file (`{file:…}`): an
 * environment variable such as OPENCODE_CONFIG_CONTENT is capped at 128 KiB by
 * Linux (MAX_ARG_STRLEN), and the whole spawn fails with E2BIG past it. */
const INLINE_PROMPT_BYTES = 32 * 1024;

function harnessSpec(input: TurnInput, systemPrompt = input.systemPrompt): HarnessSpec {
  const provider = input.profile.provider;
  if (!isAcpProvider(provider)) throw new Error(`ACP does not support harness "${provider}"`);
  // The same scrub as the Claude and Codex rails: the vault key, auth secret and
  // billing keys live in this process's environment and the harness (and every
  // shell it opens through `terminal.create`) must not inherit them.
  const env = scrubbedEnv({ provider, configHome: localAcpHome(input), extra: input.extraEnv });
  const credentialEnv = apiKeyEnv(keyProvider(input.profile));
  if (input.resolvedAuth?.apiKey && !credentialEnv) throw new Error('Unsupported model API-key provider');
  const ambientApiKey = input.resolvedAuth || !credentialEnv ? undefined : process.env[credentialEnv];
  for (const key of [
    'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'KIMI_API_KEY', 'MOONSHOT_API_KEY',
    'XAI_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'GROQ_API_KEY',
    'MISTRAL_API_KEY', 'DEEPSEEK_API_KEY', 'KIMI_MODEL_API_KEY',
  ]) delete env[key];
  if (input.resolvedAuth?.apiKey) env[credentialEnv] = input.resolvedAuth.apiKey;
  else if (ambientApiKey) env[credentialEnv] = ambientApiKey;

  if (provider === 'opencode') {
    env.OPENCODE_DISABLE_AUTOUPDATE = '1';
    env.OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX = String(OPENCODE_OUTPUT_TOKEN_MAX);
    // OpenCode offers its `websearch` tool only on its own Zen provider unless
    // this is set; without it an agent on any other vendor could only guess
    // URLs for webfetch (admin_docs #8: 16 of 18 fetches 404/403). Exa's
    // hosted search answers without a key, as Claude Code's and Codex's own
    // search need none of the person's.
    env.OPENCODE_ENABLE_EXA = '1';
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify(openCodeConfig(input.profile, !!env[credentialEnv], systemPrompt,
      input.resolvedAuth?.apiKey ? input.resolvedAuth.modelOptions : undefined));
    return { command: process.env.KARMAX_OPENCODE_CMD ?? 'opencode', args: ['acp'], env };
  }
  if (provider === 'kimi') {
    env.KIMI_CODE_NO_AUTO_UPDATE = '1';
    // Kimi Code intentionally ignores ordinary shell API-key variables. Its
    // documented KIMI_MODEL_* channel is the JIT, non-persistent credential
    // mechanism, so vault secrets never have to be written into config.toml.
    const key = input.resolvedAuth?.apiKey ?? ambientApiKey;
    if (key) {
      env.KIMI_MODEL_NAME = (input.profile.model ?? 'kimi-for-coding').replace(/^kimi\//, '');
      env.KIMI_MODEL_API_KEY = key;
      env.KIMI_MODEL_PROVIDER_TYPE = 'kimi';
      env.KIMI_MODEL_BASE_URL = process.env.KARMAX_KIMI_BASE_URL ?? 'https://api.kimi.com/coding/v1';
      if (input.profile.effort) env.KIMI_MODEL_THINKING_EFFORT = input.profile.effort;
      // Kimi Code offers WebSearch only with a search service configured.
      // `kimi login` writes one (`<base>/search`); a key turn gets the same
      // service, with the same key, by its documented env channel.
      env.KIMI_WEB_SEARCH_BASE_URL = `${env.KIMI_MODEL_BASE_URL.replace(/\/+$/, '')}/search`;
      env.KIMI_WEB_SEARCH_API_KEY = key;
    }
    return { command: process.env.KARMAX_KIMI_CMD ?? localProviderCli('kimi'), args: ['acp'], env };
  }
  if (provider === 'antigravity') {
    // The world is the boundary: no per-tool prompts (the client would allow
    // each anyway). Its home is placed by argument (acpHomeArgs): the caller
    // adds the home the harness runs in, here or in the sandbox.
    return { command: process.env.KARMAX_ANTIGRAVITY_CMD ?? localProviderCli('antigravity'), args: ['acp', '--dangerously-skip-permissions'], env };
  }
  return { command: process.env.KARMAX_GROK_CMD ?? 'grok', args: ['--no-auto-update', 'agent', 'stdio'], env };
}

/** The home a harness runs from on this host: the login's, or for an API-key
 * turn of a harness that has no other way to be told (Antigravity), a shared
 * one of tavya's own instead of this machine's user home. */
function localAcpHome(input: TurnInput): string | undefined {
  const login = input.resolvedAuth?.apiKey ? undefined : input.resolvedAuth?.configHome;
  if (login || input.profile.provider !== 'antigravity') return input.resolvedAuth?.configHome;
  return path.join(karmaxHome(), 'agent-homes', 'antigravity-api');
}

function executable(command: string, env: Record<string, string>): string {
  if (path.isAbsolute(command)) return command;
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    const candidate = path.join(dir, command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // keep looking
    }
  }
  return command;
}

/**
 * The MCP servers handed to the ACP agent at `session/new` / `resume` / `fork`:
 *
 *   · `karmax`         — the durable, gateway-backed platform MCP (task list,
 *                        wiki, vault, `platform_request`), authorized by the
 *                        turn's scoped `KARMAX_TOKEN`.
 *   · `karmax_control` — the TURN-LOCAL control tools (`confirm_decision`,
 *                        `resolve_decision`, `create_review_info`, …). An ACP
 *                        harness owns its own model loop and only accepts stdio
 *                        MCP servers it spawns itself, so these reach this
 *                        activity over the per-turn socket bridge. Without it an
 *                        OpenCode agent could not produce a Resolve/Confirm
 *                        verdict at all, even though prompt.ts advertises the
 *                        tools (see control-bridge.ts).
 *   · workflow-declared `agentMcp` servers.
 */
function mcpServers(input: TurnInput, control?: ControlBridge, remote?: { turn: RemoteAcpTurn; bridge?: RemoteControlBridge }): McpServer[] {
  if (remote) {
    // In a sandbox every command is a sandbox path. The durable platform tools
    // are not a separate gateway MCP there (the host's `karmax-mcp` cannot run
    // in it): like remote Claude and Codex, they travel with the turn-local
    // controls over the agent's own channel (remote-acp.ts).
    return [
      ...(remote.bridge ? [{
        name: CONTROL_SERVER_NAME,
        command: remote.turn.control.command,
        args: remote.turn.control.args,
        env: [{ name: CONTROL_SOCKET_ENV, value: remote.turn.relay.socket }, { name: CONTROL_TOKEN_ENV, value: remote.bridge.token },
          ...(remote.turn.control.toolsFile ? [{ name: CONTROL_TOOLS_ENV, value: remote.turn.control.toolsFile }] : [])],
      }] : []),
      ...(input.agentMcp ?? []).map((s) => ({ name: s.name, command: s.command, args: s.args ?? [],
        env: Object.entries(s.env ?? {}).map(([name, value]) => ({ name, value })) })),
    ];
  }
  const gateway = platformMcpSpec(process.env.KARMAX_GATEWAY_URL ?? 'http://127.0.0.1:4505');
  // A harness that caps its tool declarations gets the durable tools that fit
  // (the controls come through the bridge below).
  const schemas = forWorld(input.world, PLATFORM_TOOL_SCHEMAS, { personScreen: input.personScreen });
  const offered = harnessTools(input.profile.provider, schemas, SDK_CONTROL_TOOL_NAMES);
  if (offered.length < schemas.length) gateway.env = { ...gateway.env,
    [PLATFORM_MCP_TOOLS_ENV]: offered.filter((tool) => !SDK_CONTROL_TOOL_NAMES.has(tool.name)).map((tool) => tool.name).join(',') };
  const declared = [
    { name: 'karmax', ...gateway },
    ...(control ? [{ name: CONTROL_SERVER_NAME, ...controlMcpServerSpec(control) }] : []),
    ...(input.agentMcp ?? []).map((s) => ({ name: s.name, command: s.command, args: s.args ?? [], env: s.env })),
  ];
  return declared.map((s) => ({
    name: s.name,
    command: executable(s.command, process.env as Record<string, string>),
    args: s.args,
    env: Object.entries({ ...(s.env ?? {}), ...(s.name === 'karmax' ? input.extraEnv ?? {} : {}) })
      .map(([name, value]) => ({ name, value })),
  }));
}

function optionValues(option: SessionConfigOption): { value: string; name: string }[] {
  if (option.type !== 'select') return [];
  return option.options.flatMap((entry: any) =>
    Array.isArray(entry?.options) ? entry.options : [entry],
  );
}

/** OpenCode's ACP effort value for "no override": the model's own default. */
const DEFAULT_EFFORT_VALUE = 'default';

async function configureSession(
  ctx: any,
  sessionId: string,
  options: SessionConfigOption[] | null | undefined,
  profile: AgentProfile,
  note: (title: string) => void = () => {},
): Promise<void> {
  let current = options ?? [];
  const option = (category: string) => current.find((o) => o.category === category || o.id === category);
  const set = async (category: string, desired: string): Promise<boolean> => {
    const found = option(category);
    if (!found || found.type !== 'select') return false;
    const values = optionValues(found);
    const hit = values.find((v) => v.value === desired)
      ?? values.find((v) => v.value.endsWith(`/${desired}`))
      ?? values.find((v) => v.name.toLowerCase() === desired.toLowerCase());
    if (!hit) return false;
    if (hit.value === found.currentValue) return true;
    const response = await ctx.request(methods.agent.session.setConfigOption, {
      sessionId,
      configId: found.id,
      value: hit.value,
    });
    // A model brings its own effort levels: the options read before it was
    // chosen are the previous model's (a resumed session's, or the default's).
    // A harness may answer with only the options that changed (Antigravity).
    if (Array.isArray(response?.configOptions) && response.configOptions.length) {
      const updated = response.configOptions as SessionConfigOption[];
      current = [...updated, ...current.filter((old) => !updated.some((next) => next.id === old.id))];
    }
    return true;
  };
  if (profile.model) await set('model', profile.model);
  // OpenCode's ACP gives a new session the model's *first* level ("low",
  // even "none") unless one is chosen, so no effort means its "default": the
  // model's own, as the picker's "auto" promises.
  const effort = option('thought_level');
  if (!effort) {
    if (profile.effort) note(`${profile.model ?? 'This model'} has no effort setting; ${profile.effort} was not applied`);
    return;
  }
  if (profile.effort) {
    if (await set('thought_level', profile.effort)) return;
    note(`${profile.model ?? 'This model'} has no ${profile.effort} effort; it runs at its default`);
  }
  await set('thought_level', DEFAULT_EFFORT_VALUE);
}

function updateActivity(update: SessionUpdate, prior: Map<string, ToolCall>) {
  if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
    const old = prior.get(update.toolCallId);
    const tool = { ...(old ?? {}), ...update } as ToolCall;
    prior.set(update.toolCallId, tool);
    const status = tool.status ?? 'in_progress';
    const phase = status === 'failed' ? 'failed' : status === 'completed' ? 'completed' : status === 'pending' || !old ? 'started' : 'updated';
    const kind =
      tool.kind === 'execute' ? 'command'
      : ['read', 'edit', 'delete', 'move'].includes(tool.kind ?? '') ? 'file'
      : tool.kind === 'search' || tool.kind === 'fetch' ? 'search'
      : tool.kind === 'think' ? 'reasoning'
      : 'tool';
    // Credential-bearing tools publish no detail at all (see SECRET_TOOL_NAMES).
    const detail = toolActivityDetail(tool.name ?? tool.title, tool.rawOutput ?? tool.rawInput ?? tool.content);
    return {
      id: tool.toolCallId,
      kind,
      phase,
      title: isDesktopTool(tool.name ?? undefined) || isDesktopTool(tool.title ?? undefined) ? desktopActionTitle(tool.rawInput) : tool.title || tool.name || 'Tool call',
      ...(detail ? { detail } : {}),
    } as const;
  }
  if (update.sessionUpdate === 'plan' || update.sessionUpdate === 'plan_update') {
    return { id: (update as any).planId ?? 'acp-plan', kind: 'status', phase: 'updated', title: 'Updated plan', detail: activityDetail(update) } as const;
  }
  return undefined;
}

function textOf(block: ContentBlock): string {
  return block.type === 'text' ? block.text : '';
}

/** Renew a Kimi Code or Antigravity login's lapsing token before a remote
 * turn, with the vendor's own CLI, under the login's lease (kimi-logins.ts,
 * antigravity-logins.ts). The sandbox gets the access token only. */
async function renewHarnessLogin(provider: 'kimi' | 'antigravity', configHome: string, ctx: PlatformToolContext): Promise<void> {
  const name = provider === 'kimi' ? 'Kimi Code' : 'Antigravity';
  const id = `${provider}-credential-preflight`;
  let started = false;
  const onRefresh = () => {
    started = true;
    ctx.emitActivity({ id, kind: 'status', phase: 'started', title: `Renewing the ${name} sign-in` });
  };
  try {
    const renewed = provider === 'kimi' ? await ensureKimiLoginFresh({ configHome, onRefresh })
      : await ensureAntigravityLoginFresh({ configHome, onRefresh });
    if (renewed) ctx.emitActivity({ id, kind: 'status', phase: 'completed', title: `${name} sign-in renewed` });
  } catch (error) {
    if (started) ctx.emitActivity({ id, kind: 'status', phase: 'failed', title: `Could not renew the ${name} sign-in`,
      ...(activityDetail(error instanceof Error ? error.message : error) ? { detail: activityDetail(error instanceof Error ? error.message : error) } : {}) });
    throw error;
  }
}

/** A remote turn's sign-in that lapses within `marginMs` and that the host
 * renews: then a provider error mid-turn was the token running out. */
function loginLapsing(provider: AcpProvider, home: string, marginMs: number): boolean {
  if (provider === 'opencode') return staleOpenCodeEntries(home, Date.now(), marginMs).some((vendor) => !!openCodeRefresher(vendor));
  if (provider === 'kimi') return staleKimiTokens(home, Date.now(), marginMs).length > 0;
  if (provider === 'antigravity') return antigravityTokenStale(home, Date.now(), marginMs);
  return false;
}

/** Renew an OpenCode login's lapsing subscription tokens before a remote turn,
 * telling the conversation (as Codex's preflight does). A renewal that fails
 * fails the turn with the provider's answer: a revoked sign-in is a person's
 * to redo, a provider error is retried. */
async function renewOpenCodeLogin(configHome: string, ctx: PlatformToolContext): Promise<void> {
  let started = false;
  try {
    const renewed = await ensureOpenCodeLoginFresh({ configHome, onRefresh: () => {
      started = true;
      ctx.emitActivity({ id: 'opencode-credential-preflight', kind: 'status', phase: 'started', title: 'Renewing the subscription sign-in' });
    } });
    if (renewed.length) ctx.emitActivity({ id: 'opencode-credential-preflight', kind: 'status', phase: 'completed', title: 'Subscription sign-in renewed' });
  } catch (error) {
    if (started) ctx.emitActivity({ id: 'opencode-credential-preflight', kind: 'status', phase: 'failed', title: 'Could not renew the subscription sign-in',
      ...(activityDetail(error instanceof Error ? error.message : error) ? { detail: activityDetail(error instanceof Error ? error.message : error) } : {}) });
    throw error;
  }
}

const HISTORY_MARK = 'tavya/history';

/**
 * Marks every session update read before this turn's prompt was sent as
 * history, in the order the agent wrote it. The SDK resolves a request before
 * it runs the handlers of notifications queued ahead of its reply, so a flag
 * read in the handler misses part of a fork's replay (`_meta` survives the
 * SDK's validation).
 */
export function markHistory<S extends { readable: ReadableStream<unknown> }>(stream: S, prompted: () => boolean): S {
  const mark = (message: any) => {
    if (message?.method === 'session/update' && message.params && typeof message.params === 'object')
      message.params._meta = { ...message.params._meta, [HISTORY_MARK]: true };
  };
  return {
    ...stream,
    readable: stream.readable.pipeThrough(new TransformStream({
      transform(message, controller) {
        if (!prompted()) for (const one of Array.isArray(message) ? message : [message]) mark(one);
        controller.enqueue(message);
      },
    })),
  };
}

/**
 * Generic ACP adapter. OpenCode is currently admitted; dormant Kimi Code and
 * Grok Build branches remain replay/backward-compatible while registry
 * admission enforces Karmax's parity requirements.
 */
export class AcpAdapter implements AgentAdapter {
  readonly provider: AcpProvider;

  constructor(provider: AcpProvider) {
    this.provider = provider;
  }

  async runTurn(input: TurnInput, ctx: PlatformToolContext): Promise<AdapterTurn> {
    // A remote world is the execution boundary: the harness must run in the
    // sandbox (remote-acp.ts), never on this host against a sandbox path.
    // Kimi Code and Grok Build have no remote implementation and are not
    // admitted (AGENT_PROVIDERS); say so rather than hang on a host spawn.
    if (isRemoteAgentWorld(input.world) && !remoteAcpSupported(this.provider))
      throw new Error(
        `the ${this.provider} agent cannot run in a remote (cloud sandbox) world — it only runs where ${BRAND} itself runs. `
        + 'Choose a Claude, Codex or OpenCode agent for this task, or give the project a local worktree world.');
    const work = await openCodeWorkEnvironment(input, !!ctx.onSecretEnvChange);
    const unsubscribe = ctx.onSecretEnvChange?.(work.update);
    try { return await this.runAcpTurn(input, ctx, work.plugin); }
    finally { unsubscribe?.(); work.cleanup(); }
  }

  /** A task without a computer: OpenCode's model through its vendor's
   * OpenAI-compatible Chat Completions API (tavya's included model on
   * OpenRouter, or a key of the organization's own), or an Anthropic model
   * through the Messages API — host-side, with only tavya's own tools. */
  async runComputerlessTurn(input: TurnInput, ctx: PlatformToolContext): Promise<AdapterTurn> {
    if (credentialProvider(input.profile) === 'anthropic') {
      const model = modelProviderFromModel(input.profile.model) ? input.profile.model!.slice(input.profile.model!.indexOf('/') + 1) : input.profile.model;
      return new ClaudeAdapter().runComputerlessTurn({ ...input, profile: { ...input.profile, provider: 'claude', ...(model ? { model } : {}) } }, ctx);
    }
    return runChatCompletionsTurn(input, ctx);
  }

  private async runAcpTurn(input: TurnInput, ctx: PlatformToolContext, workPlugin?: string): Promise<AdapterTurn> {
    const remote = isRemoteAgentWorld(input.world);
    const runtimeWorld = input.world.withoutProjectEnvironment?.() ?? input.world;
    // The world's working directory is the session's, as for remote Claude and
    // Codex; a local harness keeps the world root it has always used.
    const cwd = remote ? worldWorkingDirectory(runtimeWorld.handle) : input.world.handle.root;
    const handlers = turnToolHandlers(input.world, ctx, () => workEnvironment(input));
    let remoteTurn: RemoteAcpTurn | undefined;
    let remoteBridge: RemoteControlBridge | undefined;
    let remoteProcess: RemoteSpawnedProcess | undefined;
    let remoteEnv: Record<string, string> | undefined;
    let control: ControlBridge | undefined;
    let promptDirectory: string | undefined;
    let stallDirectory: string | undefined;
    const release = async () => {
      (await control?.close());
      remoteBridge?.close();
      if (promptDirectory) fs.rmSync(promptDirectory, { recursive: true, force: true });
      if (stallDirectory) fs.rmSync(stallDirectory, { recursive: true, force: true });
      await remoteTurn?.cleanup();
    };
    let spec: HarnessSpec;
    try {
      let systemPrompt = input.systemPrompt;
      if (remote) {
        // A login's home seeds the sandbox; an API-key turn uses the shared one.
        const localHome = input.resolvedAuth?.apiKey ? undefined : input.resolvedAuth?.configHome;
        // The sandbox gets the login's access tokens only: renew any about to
        // lapse here, under the login's lease (opencode-logins.ts).
        if (localHome && this.provider === 'opencode') await renewOpenCodeLogin(localHome, ctx);
        if (localHome && (this.provider === 'kimi' || this.provider === 'antigravity')) await renewHarnessLogin(this.provider, localHome, ctx);
        // Turn-local controls, served for exactly this turn and torn down in
        // `finally` below — they must never outlive the activity whose result
        // they mutate (control-bridge.ts). In a sandbox they also carry the
        // durable platform tools, as remote Claude and Codex do. Their list
        // goes with the turn's files, so the harness sees them at once.
        remoteBridge = remoteControlBridge(handlers, harnessTools(this.provider, forWorld(input.world, PLATFORM_TOOL_SCHEMAS, { personScreen: input.personScreen }), SDK_CONTROL_TOOL_NAMES));
        remoteTurn = await prepareRemoteAcpTurn(runtimeWorld, { provider: this.provider, localHome, session: input.session,
          systemPrompt: input.systemPrompt, ...(remoteBridge ? { controlTools: remoteBridge.tools } : {}) });
        systemPrompt = `{file:${remoteTurn.promptFile}}`;
      } else if (this.provider === 'opencode' && Buffer.byteLength(input.systemPrompt) > INLINE_PROMPT_BYTES) {
        promptDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-acp-prompt-'));
        fs.chmodSync(promptDirectory, 0o700);
        const file = path.join(promptDirectory, 'system-prompt.md');
        fs.writeFileSync(file, input.systemPrompt, { mode: 0o600 });
        systemPrompt = `{file:${file}}`;
      }
      spec = harnessSpec(input, systemPrompt);
      // A harness whose home is an argument runs from the sandbox's home there.
      const home = remote ? remoteTurn!.home.absolute : localAcpHome(input);
      if (home) spec.args.push(...acpHomeArgs(this.provider, home));
      if (!remote && this.provider === 'antigravity' && !process.env.KARMAX_ANTIGRAVITY_CMD) spec.command = await ensureAntigravityCli();
      if (this.provider === 'opencode') {
        // A sandbox's home is marked with the turn's files (prepareRemoteAcpTurn).
        if (!remote && home) markOpenCodeDependencies(openCodeConfigDir(home));
        const plugins = [...(remoteTurn ? remoteTurn.plugins : [OPENCODE_ATTACHMENTS_PLUGIN.href, OPENCODE_STALL_GUARD_PLUGIN.href]),
          ...(workPlugin ? [workPlugin] : [])];
        const config = JSON.parse(spec.env.OPENCODE_CONFIG_CONTENT!);
        config.plugin = [...(config.plugin ?? []), ...plugins];
        spec.env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config);
        if (!remoteTurn) {
          stallDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-acp-stall-'));
          fs.chmodSync(stallDirectory, 0o700);
        }
        spec.env.KARMAX_OPENCODE_STALL_FILE = remoteTurn ? remoteTurn.stallFile : path.join(stallDirectory!, 'model-stall.json');
        spec.env.KARMAX_OPENCODE_PROVIDER_FILE = remoteTurn ? remoteTurn.providerFile : path.join(stallDirectory!, 'model-provider.json');
        if (input.stuckContext && input.stuckContext > 0) spec.env.KARMAX_OPENCODE_STUCK_CONTEXT = String(Math.round(input.stuckContext));
      }
      // Turn-local controls for a local harness (a sandbox's are made above).
      if (!remote) control = await startControlBridge(handlers);
    } catch (error) {
      await release();
      throw error;
    }
    const startupEnd = (await (await currentTiming())?.start('process.acp-startup'));
    let child: ChildProcess | RemoteSpawnedProcess;
    let io: { stdin: Writable; stdout: Readable };
    let custody: ReturnType<typeof createCustodyEnv> | undefined;
    if (remote) {
      const credentialEnv = apiKeyEnv(keyProvider(input.profile));
      remoteEnv = remoteAgentEnv(this.provider, remoteTurn!.home.absolute, {
        ...spec.env,
        KARMAX_GATEWAY_URL: process.env.KARMAX_PUBLIC_URL ?? process.env.KARMAX_GATEWAY_URL,
      }, credentialEnv ? [credentialEnv] : []);
      remoteEnv.PATH = `${remoteTurn!.home.runtimeBin}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;
      remoteProcess = spawnRemoteAgentProcess({ world: runtimeWorld, provider: this.provider, agent: turnAgent(input, ctx), command: this.provider,
        args: spec.args, cwd, env: remoteEnv, home: remoteTurn!.home.absolute, relay: remoteTurn!.relay,
        ...(remoteTurn!.prelude ? { prelude: remoteTurn!.prelude } : {}), ...(input.launchWrapper ? { wrapper: input.launchWrapper } : {}), signal: ctx.signal });
      remoteProcess.on('error', () => {});
      const channel = multiplexAcpChannel(remoteProcess, (frame) => remoteBridge?.serve(frame, (reply) => channel.sendControl(reply)));
      child = remoteProcess;
      io = channel;
    } else {
      custody = createCustodyEnv(spec.env);
      spec.env = custody.env as Record<string, string>;
      const local = spawn(spec.command, spec.args, {
        cwd,
        env: spec.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: true,
      });
      child = local;
      io = { stdin: local.stdin!, stdout: local.stdout! };
      local.on('error', () => {});
      if (local.pid) {
        registerAgent({ pid: local.pid, cmd: path.basename(spec.command), provider: this.provider, taskId: input.world.handle.id, role: input.role, owner: process.pid, custodyId: custody.custodyId, startedAt: Date.now() });
        local.once('exit', trackProcess({
          pid: local.pid,
          kind: 'agent',
          label: `${this.provider} agent (${input.role})`,
          taskId: input.world.handle.id,
          startedAt: Date.now(),
          kill: (signal) => void killAgent(local.pid, signal === 'SIGKILL' ? 0 : 2500, custody!.custodyId),
        }));
      }
    }
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer | string) => { stderr = `${stderr}${chunk}`.slice(-4000); });
    const stopChild = async () => {
      if (remoteProcess) { await remoteProcess.stop().catch(() => undefined); return; }
      const pid = (child as ChildProcess).pid;
      if (pid) await killAgent(pid, 2500, custody?.custodyId);
    };

    let sessionId: string | undefined;
    // One turn streams many messages. The live text is the current message's
    // own: a tool call or a new message id ends it as a timeline item, and a
    // thought is recorded once, whole, not per chunk (#396 review item 6).
    const messages: string[] = [];
    let message: { id?: string; text: string } | undefined;
    let thought: { id: string; text: string } | undefined;
    let items = 0;
    const endMessage = () => {
      if (message?.text) {
        messages.push(message.text);
        ctx.emitActivity({ id: message.id ?? `acp-message-${++items}`, kind: 'message', phase: 'completed', title: message.text });
      }
      message = undefined;
    };
    const endThought = () => {
      if (thought?.text) ctx.emitActivity({ id: thought.id, kind: 'reasoning', phase: 'completed', title: 'Reasoning', detail: thought.text });
      thought = undefined;
    };
    /** The OpenCode guard's count of the requests its provider failed in this
     * turn (opencode-stall-guard.mjs providerTrace), else undefined. */
    const providerTrace = async (): Promise<ProviderTrace | undefined> => {
      const file = this.provider === 'opencode' ? spec.env.KARMAX_OPENCODE_PROVIDER_FILE : undefined;
      if (!file || !sessionId) return undefined;
      try {
        const text = remote ? (await runtimeWorld.exec('cat', ['--', file], { timeoutMs: 30_000 })).stdout : fs.readFileSync(file, 'utf8');
        const record = JSON.parse(text) as Partial<ProviderTrace> & { sessionID?: string };
        if (record.sessionID !== sessionId) return undefined;
        return { drops: Number(record.drops) || 0, dropsSinceStep: Number(record.dropsSinceStep) || 0,
          finished: Number(record.finished) || 0, context: Number(record.context) || 0,
          ...(typeof record.error === 'string' && record.error ? { error: record.error } : {}) };
      } catch { return undefined; }
    };
    // A thought followed by another thought, with no tool call or words
    // between, is how a request the provider failed looks over ACP: OpenCode
    // retries it and the model thinks again (so-arena#6). Such a thought is
    // shown as dropped, which the no-progress guard does not count as an empty
    // response; a response that ended with nothing is still counted.
    let dropsSeen = 0;
    const endThoughtBeforeThought = () => {
      const ended = thought;
      thought = undefined;
      if (!ended?.text) return;
      if (this.provider !== 'opencode') {
        ctx.emitActivity({ id: ended.id, kind: 'reasoning', phase: 'completed', title: 'Reasoning', detail: ended.text });
        return;
      }
      void providerTrace().then((trace) => {
        const dropped = !!trace && trace.drops > dropsSeen;
        if (trace) dropsSeen = Math.max(dropsSeen, trace.drops);
        ctx.emitActivity(dropped
          ? { id: ended.id, kind: 'reasoning', phase: 'failed', title: 'Dropped by the provider', detail: ended.text }
          : { id: ended.id, kind: 'reasoning', phase: 'completed', title: 'Reasoning', detail: ended.text });
      });
    };
    const finalText = () => { endThought(); endMessage(); return messages.join('\n\n'); };
    /** The OpenCode guard's record of this session (opencode-stall-guard.mjs), as
     * the turn's failure: a request left silent, or responses lost before
     * anything ran (task #1337); undefined when it left none. */
    const modelRequestStalled = async (): Promise<ModelRequestStalled | AgentMadeNoProgress | ProviderKeepsFailing | undefined> => {
      const file = this.provider === 'opencode' ? spec.env.KARMAX_OPENCODE_STALL_FILE : undefined;
      if (!file || !sessionId) return undefined;
      let record: { sessionID?: unknown; message?: unknown; kind?: unknown; responses?: unknown; finish?: unknown; outputTokens?: unknown; at?: unknown } | undefined;
      try {
        const text = remote ? (await runtimeWorld.exec('cat', ['--', file], { timeoutMs: 30_000 })).stdout : fs.readFileSync(file, 'utf8');
        record = JSON.parse(text);
      } catch { return undefined; }
      if (record?.sessionID !== sessionId) return undefined;
      if (record.kind === 'stuck') {
        const stuck = record as { drops?: unknown; context?: unknown; error?: unknown };
        return new ProviderKeepsFailing(vendorName(credentialProvider(input.profile)), { drops: Number(stuck.drops) || 0, finished: 0,
          context: Number(stuck.context) || 0, ...(typeof stuck.error === 'string' && stuck.error ? { error: stuck.error } : {}) });
      }
      if (record.kind === 'lost')
        return new AgentMadeNoProgress(Number(record.responses) || 0, 0, lostResponsesMessage(record));
      const message = typeof record.message === 'string' ? record.message : '';
      const waited = Number(/after (\d+)\s*ms/i.exec(message)?.[1]) || openCodeTimeouts(openCodeModel(input.profile)).chunkTimeout;
      return new ModelRequestStalled(vendorName(credentialProvider(input.profile)), waited, message || undefined);
    };
    let delivered = input.messages.length;
    // The session's size, when the agent reports it (long-running mode).
    const sessionContext: import('./types.js').SessionContext = {};
    let prompting = false; // this turn's prompt was sent
    let replayAll = false; // the stored session could not be continued (see `continued`)
    let steered = false; // a mid-turn follow-up cancelled this prompt to hand it to the next turn
    let clientContext: any;
    const tools = new Map<string, ToolCall>();
    const terminals = new Map<string, AcpTerminal>();
    let terminalSeq = 0;
    const app = client({ name: BRAND })
      .onRequest(methods.client.session.requestPermission, ({ params }) => {
        const allow = params.options.find((o) => o.kind === 'allow_always')
          ?? params.options.find((o) => o.kind === 'allow_once');
        return allow
          ? { outcome: { outcome: 'selected' as const, optionId: allow.optionId } }
          : { outcome: { outcome: 'cancelled' as const } };
      })
      .onRequest(methods.client.fs.readTextFile, async ({ params }) => {
        const source = await fs.promises.readFile(params.path, 'utf8');
        if (!params.line && !params.limit) return { content: source };
        const start = Math.max(0, (params.line ?? 1) - 1);
        return { content: source.split('\n').slice(start, params.limit ? start + params.limit : undefined).join('\n') };
      })
      .onRequest(methods.client.fs.writeTextFile, async ({ params }) => {
        await fs.promises.mkdir(path.dirname(params.path), { recursive: true });
        await fs.promises.writeFile(params.path, params.content, 'utf8');
        return {};
      })
      .onRequest(methods.client.terminal.create, ({ params }) => {
        const terminalId = `karmax-terminal-${++terminalSeq}`;
        const env = {
          ...spec.env,
          ...workEnvironment(input),
          ...Object.fromEntries((params.env ?? []).map((entry) => [entry.name, entry.value])),
        };
        const terminalCustody = createCustodyEnv(env);
        const command = spawn(params.command, params.args ?? [], {
          cwd: params.cwd ?? input.world.handle.root,
          env: terminalCustody.env,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          detached: true,
        });
        let resolveExit!: (status: { exitCode?: number | null; signal?: string | null }) => void;
        const exited = new Promise<{ exitCode?: number | null; signal?: string | null }>((resolve) => { resolveExit = resolve; });
        const terminal: AcpTerminal = {
          child: command,
          custodyId: terminalCustody.custodyId,
          output: '',
          truncated: false,
          limit: Math.min(1024 * 1024, Math.max(1, params.outputByteLimit ?? 1024 * 1024)),
          exited,
        };
        terminals.set(terminalId, terminal);
        command.stdout?.on('data', (chunk: Buffer) => appendTerminalOutput(terminal, chunk));
        command.stderr?.on('data', (chunk: Buffer) => appendTerminalOutput(terminal, chunk));
        command.once('error', (error) => appendTerminalOutput(terminal, Buffer.from(`${error.message}\n`)));
        command.once('close', (code, signal) => {
          terminal.exitStatus = { exitCode: code, signal };
          resolveExit(terminal.exitStatus);
          if (command.pid) {
            unregisterAgent(command.pid);
          }
        });
        if (command.pid) {
          registerAgent({ pid: command.pid, cmd: path.basename(params.command), provider: `${this.provider}-terminal`, taskId: input.world.handle.id, role: input.role, owner: process.pid, custodyId: terminalCustody.custodyId, startedAt: Date.now() });
          command.once('exit', trackProcess({
            pid: command.pid,
            kind: 'terminal',
            label: `${this.provider} terminal`,
            taskId: input.world.handle.id,
            startedAt: Date.now(),
            kill: (signal) => void killAgent(command.pid, signal === 'SIGKILL' ? 0 : 2500, terminalCustody.custodyId),
          }));
        }
        return { terminalId };
      })
      .onRequest(methods.client.terminal.output, ({ params }) => {
        const terminal = terminals.get(params.terminalId);
        if (!terminal) throw new Error(`unknown ACP terminal ${params.terminalId}`);
        return { output: terminal.output, truncated: terminal.truncated, exitStatus: terminal.exitStatus };
      })
      .onRequest(methods.client.terminal.waitForExit, async ({ params }) => {
        const terminal = terminals.get(params.terminalId);
        if (!terminal) throw new Error(`unknown ACP terminal ${params.terminalId}`);
        return terminal.exitStatus ?? await terminal.exited;
      })
      .onRequest(methods.client.terminal.kill, async ({ params }) => {
        const terminal = terminals.get(params.terminalId);
        if (!terminal) throw new Error(`unknown ACP terminal ${params.terminalId}`);
        if (terminal.child.pid) await killAgent(terminal.child.pid, 2500, terminal.custodyId);
        return {};
      })
      .onRequest(methods.client.terminal.release, async ({ params }) => {
        const terminal = terminals.get(params.terminalId);
        if (!terminal) return {};
        if (terminal.child.pid) await killAgent(terminal.child.pid, 2500, terminal.custodyId);
        terminals.delete(params.terminalId);
        return {};
      })
      .onNotification(methods.client.session.update, async ({ params }) => {
        // What came before the prompt is history: OpenCode replays a forked
        // (or loaded) conversation, steps and all, before it names the session.
        // It is marked as it is read (`markHistory`): the SDK may run this
        // handler after the reply that ended the replay, once `prompting` is set.
        if (params._meta?.[HISTORY_MARK] || (sessionId && params.sessionId !== sessionId)) return;
        (await (await currentTiming())?.markOnce('provider.first-event'));
        const update = params.update;
        if (update.sessionUpdate === 'agent_thought_chunk') {
          const id = update.messageId ?? thought?.id ?? `acp-reasoning-${++items}`;
          if (thought && thought.id !== id) endThoughtBeforeThought();
          thought ??= { id, text: '' };
          thought.text += textOf(update.content);
          return;
        }
        // ACP's usage update (when the agent sends one): the context in use now.
        if ((update as { sessionUpdate?: string }).sessionUpdate === 'usage_update') {
          const used = Number((update as { used?: unknown }).used);
          if (Number.isFinite(used) && used > 0) sessionContext.tokens = used;
          const size = Number((update as { size?: unknown }).size);
          if (Number.isFinite(size) && size > 0) sessionContext.window = size;
          return;
        }
        endThought();
        if (update.sessionUpdate === 'tool_call') endMessage();
        if (update.sessionUpdate === 'agent_message_chunk') {
          if (message && update.messageId && message.id !== update.messageId) endMessage();
          message ??= { text: '' };
          message.id ??= update.messageId ?? undefined;
          // Chunks are deltas; the task renders each emit as the whole live
          // message, so publish the growing text (LT-5).
          message.text += textOf(update.content);
          ctx.emit(message.text, 'assistant');
        }
        const activity = updateActivity(update, tools);
        if (activity) ctx.emitActivity(activity);
      });

    const abort = () => {
      if (sessionId && clientContext) void clientContext.notify(methods.agent.session.cancel, { sessionId }).catch(() => undefined);
      if (remoteProcess) remoteProcess.kill();
      else if ((child as ChildProcess).pid) void killAgent((child as ChildProcess).pid, 2500, custody?.custodyId);
    };
    if (ctx.signal?.aborted) abort();
    ctx.signal?.addEventListener('abort', abort, { once: true });
    const heartbeat = ctx.heartbeat ? setInterval(() => { try { ctx.heartbeat!(); } catch { /* cancellation arrives through signal */ } }, 10_000) : undefined;

    try {
      if (!io.stdin || !io.stdout) throw new Error(`${this.provider} ACP process has no stdio`);
      const stream = markHistory(ndJsonStream(
        Writable.toWeb(io.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(io.stdout) as ReadableStream<Uint8Array>,
      ), () => prompting);
      const response = await app.connectWith(stream, async (agent) => {
        clientContext = agent;
        const init = await agent.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          // In a sandbox the agent's own tools already run where its files are;
          // client fs/terminal requests would run on this host instead.
          clientCapabilities: remote
            ? { fs: { readTextFile: false, writeTextFile: false }, terminal: false }
            : { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
          clientInfo: { name: BRAND, version: '1.0.0' },
        });
        (await startupEnd?.());
        if (init.protocolVersion !== PROTOCOL_VERSION) {
          throw new Error(`${this.provider} ACP protocol ${init.protocolVersion} is incompatible with ${PROTOCOL_VERSION}`);
        }
        const capabilities = init.agentCapabilities ?? {} as AgentCapabilities;
        if (this.provider === 'opencode' || this.provider === 'kimi' || this.provider === 'antigravity') {
          // Antigravity has no session/fork: a fork of one of its sessions
          // starts a new session given the whole conversation (below).
          const missing = [
            !capabilities.sessionCapabilities?.fork && this.provider !== 'antigravity' ? 'session/fork' : undefined,
            !(capabilities.sessionCapabilities?.resume || capabilities.loadSession) ? 'session resume/load' : undefined,
            !capabilities.promptCapabilities?.image ? 'image prompts' : undefined,
          ].filter(Boolean);
          if (missing.length) {
            throw new Error(
              `${this.provider} ACP is below ${BRAND}'s parity requirement (missing ${missing.join(', ')}); update it`,
            );
          }
        }
        // ACP advertises the methods an agent *can* use; their presence does not
        // mean every session must authenticate. Kimi's documented KIMI_MODEL_*
        // provider is self-authenticating, while its sole ACP auth method is the
        // unrelated Kimi Code OAuth login. Calling that method here would reject a
        // valid API-key-only session.
        const auth = acpAuthentication(this.provider, init.authMethods, spec.env,
          !!input.resolvedAuth?.configHome && !input.resolvedAuth?.apiKey);
        if (auth === null) throw new Error(`${this.provider} ACP agent requires an interactive login; connect the account first`);
        if (auth) await agent.request(methods.agent.authenticate, { methodId: auth.id });
        const servers = mcpServers(input, control, remote ? { turn: remoteTurn!, ...(remoteBridge ? { bridge: remoteBridge } : {}) } : undefined);
        let configOptions: SessionConfigOption[] | null | undefined;
        // The agent refused to continue a stored session — a world that holds
        // neither it nor its export (a fork across worlds from a session the
        // host never saw, a corrupted store). Losing the turn to that would
        // repeat on every retry; a new session given the whole conversation
        // continues the work, as a non-native fork does.
        const continued = async <T,>(request: () => Promise<T>): Promise<T | undefined> => {
          try { return await request(); } catch (error) {
            if (!remote || ctx.signal?.aborted) throw error;
            ctx.emitActivity({ id: 'acp-session-recovery', kind: 'status', phase: 'completed',
              title: 'Continuing in a new session with the conversation so far',
              ...(activityDetail(error instanceof Error ? error.message : error) ? { detail: activityDetail(error instanceof Error ? error.message : error) } : {}) });
            replayAll = true;
            return undefined;
          }
        };
        if (input.session && input.fork && !capabilities.sessionCapabilities?.fork && this.provider === 'antigravity') {
          // No native fork (agy 1.5.20 forks only from its own terminal UI):
          // the fork is a new session that starts with the whole conversation.
          ctx.emitActivity({ id: 'acp-session-fork-replay', kind: 'status', phase: 'completed',
            title: 'Starting a new session with the conversation so far' });
          replayAll = true;
        } else if (input.session && input.fork) {
          if (!capabilities.sessionCapabilities?.fork) throw new Error(`${this.provider} ACP agent does not support native session fork`);
          const forked = await continued(() => agent.request(methods.agent.session.fork, {
            sessionId: input.session!,
            cwd,
            mcpServers: servers,
          }));
          sessionId = forked?.sessionId;
          configOptions = forked?.configOptions;
        } else if (input.session) {
          if (capabilities.sessionCapabilities?.resume) {
            const resumed = await continued(() => agent.request(methods.agent.session.resume, {
              sessionId: input.session!,
              cwd,
              mcpServers: servers,
            }));
            sessionId = resumed ? input.session : undefined;
            configOptions = resumed?.configOptions;
          } else if (capabilities.loadSession) {
            const loaded = await continued(() => agent.request(methods.agent.session.load, {
              sessionId: input.session!,
              cwd,
              mcpServers: servers,
            }));
            sessionId = loaded ? input.session : undefined;
            configOptions = loaded?.configOptions;
          } else {
            throw new Error(`${this.provider} ACP agent cannot resume sessions`);
          }
        }
        if (!sessionId) {
          const created = await agent.request(methods.agent.session.new, {
            cwd,
            mcpServers: servers,
          });
          sessionId = created.sessionId;
          configOptions = created.configOptions;
        }
        ctx.onSession?.(sessionId);
        await configureSession(agent, sessionId, configOptions, input.profile, (title) =>
          ctx.emitActivity({ id: 'acp-effort', kind: 'status', phase: 'completed', title }));

        const delta = (replayAll ? (input.briefing !== undefined ? briefed(input) : input.messages) : messagesToDeliver(input)).filter((m) => m.role !== 'system');
        // One prompt; each message's images right after its own text.
        const instructed = (!input.session || input.fork || replayAll) && this.provider !== 'opencode';
        const promptBlocks: ContentBlock[] = acpPromptBlocks(delta, instructed
          ? { before: `<${BRAND}_instructions>\n${input.systemPrompt}\n</${BRAND}_instructions>`, empty: 'Begin the task.' }
          : { empty: 'Continue.' });
        if (promptBlocks.some((block) => block.type === 'image') && !capabilities.promptCapabilities?.image) {
          throw new Error(`${this.provider} ACP agent does not advertise image prompt support`);
        }
        // Cancel-to-boundary steering (SPEC §7.1). ACP v1 has no in-turn steer, so
        // while the turn runs we watch for a queued follow-up; on a new one we send
        // session/cancel (the agent then returns stopReason 'cancelled') and return
        // cleanly. `delivered` is left unchanged, so the workflow loops back to Do
        // and delivers the follow-up on the next turn. Only a follow-up that calls
        // this agent ends its turn — the rule by which the workflow starts its next
        // one (callsAgent): a quiet notice ("Agent 0 stopped working") never does,
        // or the turn would end with no next turn to carry on (so-arena#6).
        const followPoll = ctx.pullFollowUps
          ? setInterval(() => void (async () => {
              if (steered) return;
              try {
                if ((await ctx.pullFollowUps!(delivered)).some((m) => handsOverMidTurn(m, ctx.participant))) {
                  steered = true;
                  if (sessionId) void agent.notify(methods.agent.session.cancel, { sessionId }).catch(() => undefined);
                }
              } catch { /* a failed poll must not break the turn */ }
            })(), 1200)
          : undefined;
        let result;
        const roundEnd = (await (await currentTiming())?.start('provider.acp-roundtrip.opaque'));
        prompting = true;
        try {
          result = await agent.request(methods.agent.session.prompt, {
            sessionId,
            prompt: promptBlocks,
          }, { cancellationSignal: ctx.signal });
        } catch (error) {
          // The agent's own error answer to the prompt carries the model
          // provider's failure (a quota, a revoked key): tag it as the provider's,
          // so it parks on its reset like a Claude or Codex limit instead of
          // failing the task (live 2026-10-08: an exhausted Anthropic workspace).
          if (error instanceof RequestError && !ctx.signal?.aborted) throw new ProviderStreamError(error.message);
          throw error;
        } finally {
          (await roundEnd?.(ctx.signal?.aborted || result?.stopReason === 'cancelled' ? 'cancelled' : result?.stopReason === 'end_turn' ? 'ok' : 'failed'));
          if (followPoll) clearInterval(followPoll);
          // A harness that keeps its session as files of its own writes them
          // as it goes: closing the session lets it finish before it is
          // stopped, so the export is the whole turn (Kimi Code 2.8.1 lost a
          // turn's ending to a stop otherwise).
          if (capabilities.sessionCapabilities?.close && fileSessions(this.provider) && !ctx.signal?.aborted)
            await withTimeout(agent.request(methods.agent.session.close, { sessionId }), 15_000).catch(() => undefined);
        }
        // The SDK dispatches notifications independently from request responses.
        // Let already-buffered updates ahead of the terminal response finish their
        // handlers before connectWith closes the stream.
        await new Promise<void>((resolve) => setImmediate(resolve));
        return result;
      });
      if (ctx.signal?.aborted) throw new Error(`${this.provider} ACP turn cancelled`);
      // tavya's stall guard stopped a request the provider never answered: a
      // cancelled prompt, or one that ends with nothing said.
      if (!steered && (response.stopReason !== 'end_turn' || !finalText())) {
        const stalled = await modelRequestStalled();
        if (stalled) throw stalled;
      }
      if (response.stopReason === 'cancelled') {
        if (steered) {
          (await (await currentTiming())?.mark('provider.interrupted', { operation: 'followup-steering' }));
          // Cancelled to hand a mid-turn follow-up to the next turn — a clean
          // boundary, not a failure. `delivered` is unchanged, so the workflow
          // loops back to Do and delivers the follow-up (software-dev §5.6).
          return { termination: { kind: 'success', status: 'end_turn' }, session: sessionId, output: finalText(), delivered };
        }
        throw new Error(`${this.provider} ACP turn cancelled`);
      }
      if (response.stopReason === 'max_tokens' || response.stopReason === 'max_turn_requests') {
        // The model produced valid work but hit an output/turn-count boundary.
        // Treat it as an interruption that resumes the session on retry (parity
        // with the Claude SDK's max_output_tokens handling), not a hard failure
        // that escalates to a human.
        throw new Error(`turn interrupted before completion: ${this.provider} reached ${response.stopReason}`);
      }
      if (response.stopReason !== 'end_turn') {
        throw new Error(`${this.provider} ACP turn did not complete successfully (${response.stopReason})`);
      }
      // Antigravity (1.5.20) ends a turn whose model call failed — a quota, a
      // refused sign-in — as if it had finished, saying so only in a last
      // message of its own form. That is the provider's failure: tag it so a
      // quota parks the task on its reset instead of passing for work done.
      const output = finalText();
      const executorError = this.provider === 'antigravity' ? antigravityExecutorError(messages.at(-1))
        // Kimi Code (2.8.1) answers a turn whose model call failed with a plain
        // end_turn and no text over ACP; its own session record says why.
        : this.provider === 'kimi' ? kimiTurnError(await kimiLastTurnRecord(remote ? runtimeWorld : undefined,
          remote ? remoteTurn!.home.absolute : spec.env.KIMI_CODE_HOME, sessionId).catch(() => undefined))
        : undefined;
      if (executorError) throw new ProviderStreamError(executorError);
      return {
        termination: { kind: 'success', status: response.stopReason },
        session: sessionId,
        output,
        delivered,
        ...(sessionContext.tokens || sessionContext.window ? { context: sessionContext } : {}),
      };
    } catch (error) {
      // A dropped sandbox stream is the cause, not the closed ACP connection
      // it produced; the retry resumes the session (task 348).
      if (remoteProcess?.lost) throw remoteProcess.lost;
      if (remoteProcess?.unavailable) throw remoteProcess.unavailable;
      // What the provider did to this turn's requests rides on what it throws:
      // the activity tells a provider that keeps failing at one size apart.
      const trace = this.provider === 'opencode' && !ctx.signal?.aborted ? await providerTrace() : undefined;
      if (error instanceof ModelRequestStalled || error instanceof AgentMadeNoProgress) throw withProviderTrace(error, trace);
      const stalled = ctx.signal?.aborted ? undefined : await modelRequestStalled();
      if (stalled) throw withProviderTrace(stalled, trace);
      const detail = stderr.trim();
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof ProviderStreamError) {
        // The sandbox's subscription token lapsed mid-turn (it holds no refresh
        // token): not the login's fault, so retry; the retry's preflight renews
        // it on the host and the session continues (opencode-logins.ts).
        const loginHome = remote && !input.resolvedAuth?.apiKey ? input.resolvedAuth?.configHome : undefined;
        if (loginHome && loginLapsing(this.provider, loginHome, OPENCODE_SANDBOX_REFRESH_MARGIN_MS))
          throw withProviderTrace(new ProviderOutage(`${this.provider} ACP turn stopped: its subscription sign-in lapsed during the turn (${message}); `
            + `${BRAND} renews it and continues`, { cause: error }), trace);
        const failure = new ProviderStreamError(`${this.provider} ACP turn failed: ${message}`);
        // A sandbox controls the bytes of that answer: it may end this turn,
        // but only a host-side check may change a shared credential (AD-7).
        throw withProviderTrace(remote ? new SandboxProviderFailure(failure) : failure, trace);
      }
      throw withProviderTrace(new Error(`${this.provider} ACP turn failed: ${message}${detail ? `: ${detail.slice(-800)}` : ''}`, { cause: error }), trace);
    } finally {
      (await control?.close());
      remoteBridge?.close();
      ctx.signal?.removeEventListener('abort', abort);
      try { io.stdin?.end(); } catch { /* closed */ }
      for (const terminal of terminals.values()) {
        if (terminal.child.pid) await killAgent(terminal.child.pid, 2500, terminal.custodyId);
      }
      terminals.clear();
      await stopChild();
      // Keep the session where a retry, a later turn or a fork in another
      // world can continue it — whatever this turn's outcome (remote-acp.ts).
      if (remoteTurn && sessionId && !remoteProcess?.lost) {
        const failure = await exportRemoteAcpSession(runtimeWorld, this.provider, remoteTurn.home, sessionId, { cwd, env: remoteEnv! });
        if (failure) ctx.emitActivity({ id: 'acp-session-export', kind: 'status', ...sessionSaveNotice(failure) });
      }
      await release();
      // Only now: stopping a sandbox agent and exporting its session can take
      // longer than the activity's heartbeat timeout.
      if (heartbeat) clearInterval(heartbeat);
    }
  }
}
