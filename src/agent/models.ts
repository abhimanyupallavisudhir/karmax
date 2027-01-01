import { FREEHAND_VENDORS } from './freehand-install.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { client, methods, ndJsonStream, PROTOCOL_VERSION, type SessionConfigOption } from '@agentclientprotocol/sdk';
import { CodexAppServerClient } from './codex-app-server-client.js';
import { claudeCodeExecutableOption, ensureAntigravityCli, localProviderCli } from './provider-cli.js';
import { capturedToken, claudeAccessToken, scrubbedEnv } from '../autonomy/config-homes.js';
import { withTimeout } from '../util/timeout.js';
import type { Provider } from '../domain/types.js';
import { acpHomeArgs, type AcpProvider } from './provider-registry.js';
import { acpAuthentication } from './acp.js';
import { BRAND } from '../domain/brand.js';
import { EFFORTS, KIMI_CODE_EFFORT, openCodeEffortLevels } from './effort.js';
import { CODEX_FALLBACK_MODELS, listCodexModels } from './codex-models.js';

export { CODEX_FALLBACK_DEFAULT_MODEL, CODEX_FALLBACK_MODELS, listCodexModels, resolveCodexModel } from './codex-models.js';

export interface AvailableModel {
  id: string;
  displayName?: string;
  description?: string;
  /** The effort levels the model takes; `[]`: it has no effort setting;
   * absent: not known. */
  effort?: string[];
  isDefault?: boolean;
}

export type ModelCatalog = Record<Provider, AvailableModel[]>;

/** Stable Claude selections that remain valid even when the account-aware SDK
 * picker returns a partial list. `supportedModels()` is live metadata, but it is
 * not an exhaustive registry: gated and special-context models can be absent
 * even though Claude Code accepts their exact ids. Keep discovery additive so
 * a successful partial response cannot hide a known selectable model. */
export const CLAUDE_MODEL_PRESETS: AvailableModel[] = [
  { id: 'default' },
  { id: 'opus[1m]' },
  { id: 'claude-opus-5-6', displayName: 'Opus 5.6' },
  { id: 'claude-opus-5-5', displayName: 'Opus 5.5' },
  { id: 'claude-fable-5-2', displayName: 'Fable 5.2' },
  { id: 'claude-fable-5-1', displayName: 'Fable 5.1' },
  { id: 'claude-sonnet-5-6', displayName: 'Sonnet 5.6' },
  { id: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5' },
  { id: 'claude-haiku-5-5', displayName: 'Haiku 5.5' },
  { id: 'sonnet' },
  { id: 'haiku' },
];

export function claudeModelCatalog(discovered: AvailableModel[]): AvailableModel[] {
  return mergeModels([discovered, CLAUDE_MODEL_PRESETS]);
}

/** Preserve the account's native picker, with current models available offline. */
export function codexModelCatalog(discovered: AvailableModel[]): AvailableModel[] {
  return discovered.length ? discovered : CODEX_FALLBACK_MODELS.map((model) => ({ ...model }));
}

/** A credential-safe reason for provider-discovery logs. Provider exceptions can
 * contain response bodies, paths, or auth headers, none of which belong in logs. */
export function modelDiscoveryFailureReason(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (/timed out/i.test(message)) return 'timed out';
  const status = message.match(/\b(?:API |returned |status[=: ]+)([45]\d\d)\b/i)?.[1];
  if (status) return `provider returned ${status}`;
  if (/no available models/i.test(message)) return 'provider returned no models';
  if (/no model list/i.test(message)) return 'provider returned an invalid catalog';
  return error instanceof Error && error.name ? error.name : 'unknown error';
}

interface ClaudeModelDiscoveryDeps {
  query?: (input: any) => {
    supportedModels(): Promise<Array<{
      value: string;
      displayName?: string;
      description?: string;
      supportedEffortLevels?: string[];
    }>>;
    close(): (void) | Promise<void>;
  };
  apiModels?: typeof claudeApiModels;
}

/** Ask Anthropic's account-aware models endpoint for exact model ids. Claude
 * Code's SDK picker is deliberately a short alias list (`opus[1m]`, `sonnet`,
 * etc.), so supportedModels() alone can omit a newly available exact model even
 * while the connected account can already run it. */
export async function claudeApiModels(
  configHome?: string,
  timeoutMs = 10_000,
  request: typeof fetch = fetch,
): Promise<AvailableModel[]> {
  const oauthToken = configHome
    ? claudeAccessToken(configHome) ?? capturedToken(configHome)
    : undefined;
  const apiKey = configHome ? undefined : process.env.ANTHROPIC_API_KEY;
  if (!oauthToken && !apiKey) return [];

  const baseUrl = process.env.KARMAX_ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com';
  const response = await request(`${baseUrl.replace(/\/+$/, '')}/v1/models?limit=1000`, {
    method: 'GET',
    headers: {
      ...(oauthToken ? { authorization: `Bearer ${oauthToken}`, 'anthropic-beta': 'oauth-2025-04-20' } : {}),
      ...(apiKey ? { 'x-api-key': apiKey } : {}),
      'anthropic-version': '2023-06-01',
      'user-agent': `${BRAND}-model-picker/1.0`,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`Anthropic models API ${response.status}`);
  const body = await response.json() as { data?: Array<{ id?: unknown; display_name?: unknown }> };
  if (!Array.isArray(body.data)) throw new Error('Anthropic models API returned no model list');
  return body.data.flatMap((model) => {
    if (typeof model.id !== 'string' || !model.id) return [];
    return [{
      id: model.id,
      ...(typeof model.display_name === 'string' && model.display_name ? { displayName: model.display_name } : {}),
    }];
  });
}

/** Ask both Claude Code and Anthropic for the models available to this login. No
 * model turn is made: the SDK streaming input stays idle while initialization
 * metadata is read, then the exact REST catalog fills in models omitted by the
 * CLI's alias-oriented picker.
 *
 * Claude Code may refresh or clear its credential file during initialization.
 * Model discovery is read-only, so run it in a throwaway config home carrying
 * only the current access token. Copying the refresh token would still be unsafe:
 * a successful refresh can rotate it and strand the canonical home with the old
 * value even if the copy is later discarded. */
export async function claudeModels(
  configHome?: string,
  timeoutMs = 10_000,
  deps: ClaudeModelDiscoveryDeps = {},
): Promise<AvailableModel[]> {
  const query = deps.query ?? (await import('@anthropic-ai/claude-agent-sdk')).query;
  async function* idleInput(): AsyncGenerator<never, void, unknown> {
    await new Promise<void>(() => undefined);
  }
  let sdkModels: AvailableModel[] = [];
  let sdkError: unknown;
  const oauthToken = configHome
    ? claudeAccessToken(configHome) ?? capturedToken(configHome)
    : undefined;
  const apiKey = configHome ? undefined : process.env.ANTHROPIC_API_KEY;
  if (oauthToken || apiKey) {
    const probeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-claude-models-'));
    fs.chmodSync(probeHome, 0o700);
    const env = scrubbedEnv({
      provider: 'claude',
      configHome: probeHome,
      extra: {
        ...(oauthToken ? { CLAUDE_CODE_OAUTH_TOKEN: oauthToken } : {}),
        ...(apiKey ? { ANTHROPIC_API_KEY: apiKey } : {}),
      },
    });
    let session: ReturnType<NonNullable<ClaudeModelDiscoveryDeps['query']>> | undefined;
    try {
      session = query({ prompt: idleInput(), options: { cwd: process.cwd(), env, ...claudeCodeExecutableOption() } });
      const models = await withTimeout(session.supportedModels(), timeoutMs);
      sdkModels = models.map((m) => ({
        id: m.value,
        displayName: m.displayName,
        description: m.description,
        ...(m.supportedEffortLevels?.length ? { effort: [...m.supportedEffortLevels] } : {}),
        ...(m.value === 'default' ? { isDefault: true } : {}),
      }));
    } catch (error) {
      sdkError = error;
    } finally {
      try { (await session?.close()); } finally {
        // Claude Code may still be writing there as it exits (ENOTEMPTY): retried,
        // and a scratch directory left in the temp dir never fails the model list.
        // Asynchronously: fs.rmSync sleeps the thread between its retries, and the
        // gateway's event loop stood still 1.9–2.0 s after such a discovery (#1897).
        await fs.promises.rm(probeHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
          .catch((error) => console.warn(`[models] could not remove ${probeHome}: ${error instanceof Error ? error.message : String(error)}`));
      }
    }
  }

  let apiModels: AvailableModel[] = [];
  let apiError: unknown;
  try {
    apiModels = await (deps.apiModels ?? claudeApiModels)(configHome, timeoutMs);
  } catch (error) {
    apiError = error;
  }
  const defaults = sdkModels.filter((model) => model.isDefault);
  const aliases = sdkModels.filter((model) => !model.isDefault);
  const merged = mergeModels([defaults, apiModels, aliases]);
  if (merged.length) return merged;
  throw sdkError ?? apiError ?? new Error('Claude returned no available models');
}

/** Ask Codex app-server for its native model picker. This is account-aware and is
 * more useful than the OpenAI REST /models endpoint, which is a broad API catalog. */
export async function codexModels(configHome?: string, timeoutMs = 10_000): Promise<AvailableModel[]> {
  const cmd = process.env.KARMAX_CODEX_EXEC_CMD ?? localProviderCli('codex');
  const env = configHome
    ? scrubbedEnv({ provider: 'codex', configHome })
    : { ...(process.env as Record<string, string>) };
  const child = spawn(cmd, ['app-server'], { env, stdio: ['pipe', 'pipe', 'ignore'] });
  const client = new CodexAppServerClient(child.stdin!, child.stdout!);
  child.once('error', () => client.close());
  child.once('close', () => client.close());
  try {
    await withTimeout(client.request('initialize', {
      clientInfo: { name: `${BRAND}-model-picker`, title: BRAND, version: '1.0.0' },
      capabilities: null,
    }), timeoutMs);
    client.notify('initialized');

    return await listCodexModels(client, { timeoutMs });
  } finally {
    client.close();
    if (!child.killed) child.kill();
  }
}

/** OpenCode's documented, model-agnostic catalog (`opencode models --verbose`),
 * each model with the effort levels ("variants") this OpenCode offers for it:
 * for a subscription they come from the vendor (Copilot's /models). */
export async function opencodeModels(configHome?: string, timeoutMs = 10_000): Promise<AvailableModel[]> {
  const cmd = process.env.KARMAX_OPENCODE_CMD ?? localProviderCli('opencode');
  const env = configHome
    ? scrubbedEnv({ provider: 'opencode', configHome })
    : { ...(process.env as Record<string, string>) };
  const child = spawn(cmd, ['models', '--verbose'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
  let output = '';
  child.stdout?.on('data', (chunk) => { output += chunk; });
  await withTimeout(new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error(`opencode models exited ${code}`)));
  }), timeoutMs).catch((error) => {
    if (!child.killed) child.kill();
    throw error;
  });
  return parseOpenCodeModels(output);
}

/** `opencode models --verbose` prints each model's id on a line of its own,
 * then the model as indented JSON closed by a `}` at the start of a line. */
export function parseOpenCodeModels(output: string): AvailableModel[] {
  const lines = output.split(/\r?\n/);
  const models = new Map<string, AvailableModel>();
  for (let i = 0; i < lines.length; i++) {
    const id = lines[i]!.trim();
    if (!/^[^\s/{}"]+\/[^\s]+$/.test(id)) continue;
    let effort: string[] | undefined;
    if (lines[i + 1] === '{') {
      const end = lines.indexOf('}', i + 1);
      if (end > i) {
        try {
          const variants = JSON.parse(lines.slice(i + 1, end + 1).join('\n'))?.variants;
          if (variants && typeof variants === 'object') effort = EFFORTS.filter((level) => Object.hasOwn(variants, level));
        } catch { /* not this OpenCode's JSON: the id alone */ }
        i = end;
      }
    }
    if (!models.has(id)) models.set(id, { id, ...(effort ? { effort } : {}) });
  }
  return [...models.values()];
}

/** OpenCode's own catalog source: every provider and model `opencode models`
 * would list, for whichever providers it has a credential for. */
const MODELS_DEV_URL = 'https://models.dev/api.json';
const MODELS_DEV_TTL_MS = 6 * 60 * 60_000;
// Per fetcher, so a caller that brings its own (a test, a proxy) never reads a
// catalog another one cached.
let modelsDev: { at: number; catalog: Record<string, any>; fetcher: typeof fetch } | undefined;

/** Karmax defines Kimi Code as its own OpenCode provider (acp.ts openCodeConfig). */
export const KIMI_CODE_MODELS: AvailableModel[] = (['kimi-for-coding', 'k3'] as const)
  .map((id) => ({ id: `kimi/${id}`, effort: [...KIMI_CODE_EFFORT[id]!] }));

let modelsDevLoad: { fetcher: typeof fetch; promise: Promise<Record<string, any> | undefined> } | undefined;
/** models.dev's catalog, read at most every six hours; one read at a time,
 * whose result is kept even when a caller stopped waiting for it after
 * `timeoutMs` (a page that names a model must not wait on models.dev). */
async function modelsDevCatalog(options: { fetch?: typeof fetch; timeoutMs?: number; now?: number } = {}): Promise<Record<string, any> | undefined> {
  const fetcher = options.fetch ?? fetch;
  const now = options.now ?? Date.now();
  if (modelsDev?.fetcher === fetcher && now - modelsDev.at < MODELS_DEV_TTL_MS) return modelsDev.catalog;
  if (modelsDevLoad?.fetcher !== fetcher) {
    const promise = withTimeout(fetcher(process.env.KARMAX_MODELS_DEV_URL ?? MODELS_DEV_URL), 10_000)
      .then(async (response) => {
        if (!response.ok) return undefined;
        const catalog = await response.json() as Record<string, any>;
        modelsDev = { at: now, catalog, fetcher };
        return catalog;
      })
      .catch(() => undefined) // offline: the vendors' models are simply not listed
      .finally(() => { if (modelsDevLoad?.promise === promise) modelsDevLoad = undefined; });
    modelsDevLoad = { fetcher, promise };
  }
  return withTimeout(modelsDevLoad.promise, options.timeoutMs ?? 10_000).catch(() => undefined);
}

/** Tests: forget the models.dev catalog. */
export function resetModelsDevCatalog(): void { modelsDev = undefined; modelsDevLoad = undefined; }

/** One OpenCode model (`<vendor>/<model>`, e.g.
 * `openrouter/deepseek/deepseek-v4.1-flash-1017`) as the catalog lists it, with
 * its name: whether or not {@link openCodeKeyModels}' cut keeps it. */
export async function openCodeKeyModel(model: string, options: { fetch?: typeof fetch; timeoutMs?: number } = {}): Promise<AvailableModel | undefined> {
  const slash = model.indexOf('/');
  if (slash <= 0) return undefined;
  const vendor = model.slice(0, slash), id = model.slice(slash + 1);
  const entry = (await modelsDevCatalog(options))?.[vendor]?.models?.[id];
  if (!entry || typeof entry !== 'object') return undefined;
  const effort = openCodeEffortLevels(entry, vendor);
  return { id: model, ...(typeof entry.name === 'string' && entry.name ? { displayName: entry.name } : {}), ...(effort ? { effort } : {}) };
}

/**
 * The OpenCode models an organization's API keys can run, by vendor (task
 * #515: the picker offered `google/gemini-3.6-pro` to an organization with
 * only an OpenRouter key — a model that does not exist, for a key it did not
 * have — and the task waited for a credential forever). Read from models.dev,
 * the catalog OpenCode itself uses, so this needs no `opencode` binary on the
 * control plane: a hosted one runs OpenCode only in sandboxes. Tool-calling
 * text models only, newest first: 25 per vendor, and 8 per lab a router such
 * as OpenRouter serves. Empty when the catalog cannot be read.
 */
export async function openCodeKeyModels(vendors: readonly string[], options: {
  fetch?: typeof fetch; timeoutMs?: number; perVendor?: number; perRoutedCreator?: number; now?: number;
} = {}): Promise<AvailableModel[]> {
  if (!vendors.length) return [];
  const now = options.now ?? Date.now();
  const fetcher = options.fetch ?? fetch;
  const catalog = vendors.some((vendor) => vendor !== 'kimi') ? await modelsDevCatalog({ fetch: fetcher, now, ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}) }) : undefined;
  const out: AvailableModel[] = [];
  for (const vendor of vendors) {
    if (vendor === 'kimi') { out.push(...KIMI_CODE_MODELS); continue; }
    const models = catalog?.[vendor]?.models;
    if (!models || typeof models !== 'object') continue;
    // A router (OpenRouter) lists every lab's models as `creator/model`: the
    // newest of the whole list are mostly previews of small labs, so it is cut
    // per creator, the way a vendor's own list is cut. `~creator/…-latest` are
    // moving aliases of models listed anyway.
    const kept = new Map<string, number>();
    out.push(...Object.values(models as Record<string, any>)
      .filter((model) => model && typeof model.id === 'string' && model.tool_call === true && model.status !== 'deprecated'
        && !model.id.startsWith('~') && (!Array.isArray(model.modalities?.output) || model.modalities.output.includes('text')))
      .sort((a, b) => String(b.release_date ?? '').localeCompare(String(a.release_date ?? '')))
      .filter((model) => {
        const slash = model.id.indexOf('/');
        const creator = slash > 0 ? model.id.slice(0, slash) : '';
        const count = kept.get(creator) ?? 0;
        if (count >= (creator ? options.perRoutedCreator ?? 8 : options.perVendor ?? 25)) return false;
        kept.set(creator, count + 1);
        return true;
      })
      .map((model) => {
        const effort = openCodeEffortLevels(model, vendor);
        return { id: `${vendor}/${model.id}`, ...(typeof model.name === 'string' ? { displayName: model.name } : {}), ...(effort ? { effort } : {}) };
      }));
  }
  return out;
}

/** What an organization's OpenCode logins can run. A subscription signed in
 * through OpenCode (GitHub Copilot, SuperGrok) lists its vendor's models as
 * `opencode models` reports them for that login (Copilot: the models the
 * person's plan enables), else that vendor's catalog; a login without a known
 * vendor (an old one) lists everything it reports. */
export async function openCodeLoginModels(credentials: ReadonlyArray<{ provider: string; kind: string; configHome?: string; modelProvider?: string }>,
  options: { fetch?: typeof fetch } = {}): Promise<AvailableModel[]> {
  return mergeModels(await Promise.all(credentials
    .filter((credential) => credential.provider === 'opencode' && credential.kind !== 'key')
    .map(async (login) => {
      const listed = await opencodeModels(login.configHome).catch(() => []);
      const vendor = login.modelProvider;
      if (!vendor) return listed;
      const own = listed.filter((model) => model.id.startsWith(`${vendor}/`));
      return own.length ? own : await openCodeKeyModels([vendor], options).catch(() => []);
    })));
}

/** Ask an ACP harness for its negotiated model picker, scoped to one login
 * home (or, without one, the API key in this process's environment). The
 * session it opens for that is deleted where the harness can (Kimi Code), or
 * closed (Antigravity), and lives in a scratch directory either way. */
export async function acpModels(
  provider: Extract<AcpProvider, 'kimi' | 'grok' | 'antigravity'>,
  configHome?: string,
  timeoutMs = 10_000,
): Promise<AvailableModel[]> {
  const env = configHome
    ? scrubbedEnv({ provider, configHome })
    : { ...(process.env as Record<string, string>) };
  const command = provider === 'kimi'
    ? process.env.KARMAX_KIMI_CMD ?? localProviderCli('kimi')
    : provider === 'antigravity'
      ? await ensureAntigravityCli()
      : process.env.KARMAX_GROK_CMD ?? 'grok';
  const args = provider === 'grok' ? ['--no-auto-update', 'agent', 'stdio']
    : ['acp', ...(configHome ? acpHomeArgs(provider, configHome) : [])];
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-acp-models-'));
  const child = spawn(command, args, { env, cwd: scratch, stdio: ['pipe', 'pipe', 'ignore'] });
  const app = client({ name: `${BRAND}-model-picker` })
    .onRequest(methods.client.session.requestPermission, () => ({ outcome: { outcome: 'cancelled' as const } }))
    .onRequest(methods.client.fs.readTextFile, () => ({ content: '' }))
    .onRequest(methods.client.fs.writeTextFile, () => ({}));
  try {
    if (!child.stdin || !child.stdout) return [];
    const stream = ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );
    return await withTimeout(app.connectWith(stream, async (agent) => {
      const init = await agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
        clientInfo: { name: `${BRAND}-model-picker`, version: '1.0.0' },
      });
      if (init.protocolVersion !== PROTOCOL_VERSION) return [];
      const auth = acpAuthentication(provider, init.authMethods, env, !!configHome);
      if (auth === null) return [];
      if (auth) await agent.request(methods.agent.authenticate, { methodId: auth.id });
      const created = await agent.request(methods.agent.session.new, { cwd: scratch, mcpServers: [] });
      const sessions = (init.agentCapabilities?.sessionCapabilities ?? {}) as Record<string, unknown>;
      const done = sessions.delete ? agent.request(methods.agent.session.delete, { sessionId: created.sessionId })
        : sessions.close ? agent.request(methods.agent.session.close, { sessionId: created.sessionId }) : undefined;
      await Promise.resolve(done).catch(() => undefined);
      const options = created.configOptions ?? [];
      const modelOption = options.find((o) => o.category === 'model' || o.id === 'model');
      const effortOption = options.find((o) => o.category === 'thought_level' || o.id === 'thought_level');
      const values = (option: SessionConfigOption | undefined): { value: string; name: string; description?: string }[] => {
        if (!option || option.type !== 'select') return [];
        return option.options.flatMap((entry: any) => Array.isArray(entry?.options) ? entry.options : [entry]);
      };
      const effort = values(effortOption).map((entry) => entry.value);
      return values(modelOption).map((entry) => ({
        // Kimi Code names its models `<provider>/<model>`; the harness's own
        // model field takes the bare id (configureSession matches either).
        id: provider === 'kimi' ? entry.value.slice(entry.value.lastIndexOf('/') + 1) : entry.value,
        displayName: entry.name,
        ...(entry.description ? { description: entry.description } : {}),
        ...(effort.length ? { effort } : {}),
        ...(entry.value === (modelOption as any)?.currentValue ? { isDefault: true } : {}),
      }));
    }), timeoutMs);
  } finally {
    try { child.stdin?.end(); } catch { /* closed */ }
    if (!child.killed) child.kill();
    // The killed agent may still be writing there: retried, asynchronously (as
    // for Claude's probe home above), and never in place of the model list.
    await fs.promises.rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
}

/** Antigravity's models, for an organization with no Antigravity login to ask
 * (agy 1.5.20's model ids; each takes its thinking level as the effort). */
export const ANTIGRAVITY_MODELS: AvailableModel[] = [
  { id: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', effort: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon', effort: ['low', 'medium', 'high'] },
  { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', effort: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', effort: ['low', 'medium', 'high'] },
];
/** The Kimi Code harness's models, before a Kimi Code login lists its own. */
export const KIMI_HARNESS_MODELS: AvailableModel[] = [
  { id: 'kimi-for-coding', displayName: 'Kimi for coding' },
];

export function mergeModels(groups: AvailableModel[][]): AvailableModel[] {
  const byId = new Map<string, AvailableModel>();
  for (const group of groups) {
    for (const model of group) {
      if (!model.id || byId.has(model.id)) continue;
      byId.set(model.id, model);
    }
  }
  return [...byId.values()];
}

/** Freehand's models (wiki features/freehand-harness): OpenCode's API-key
 * models of the vendors Freehand speaks to, named alike so one model reads the
 * same in both harnesses; with no such key, a few real ones to show what a key
 * would unlock (a task on one waits for it). */
export function freehandModelCatalog(keyModels: AvailableModel[]): AvailableModel[] {
  const runs = (model: AvailableModel) => Object.hasOwn(FREEHAND_VENDORS, model.id.slice(0, Math.max(0, model.id.indexOf('/'))));
  const listed = keyModels.filter(runs);
  return listed.length ? listed : [
    { id: 'anthropic/claude-opus-5-5', displayName: 'Claude Opus 5.5' },
    { id: 'openai/gpt-6.2-astra', displayName: 'GPT-6.2 Astra' },
    { id: 'openrouter/google/gemini-4-neon', displayName: 'Gemini 4 Neon (OpenRouter)' },
  ];
}

