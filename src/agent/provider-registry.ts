import type { AgentProfile, Provider } from '../domain/types.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Kimi Code and Antigravity are admitted behind their plans' Early-access
// flags (`HARNESS_FLAGS`): where a flag is off they are offered nowhere and run
// nothing; so is Freehand, behind `freehand-harness` (API keys only, no login).
// Grok Build stays a model/API-key namespace (docs/agent-providers.md).
export const AGENT_PROVIDERS: readonly Provider[] = ['claude', 'codex', 'opencode', 'kimi', 'antigravity', 'freehand', 'mock'];
export const LOGIN_PROVIDERS: readonly Provider[] = ['claude', 'codex', 'opencode', 'kimi', 'antigravity'];

export const MODEL_PROVIDERS = [
  'anthropic',
  'openai',
  'kimi',
  'moonshotai',
  'xai',
  'google',
  'openrouter',
  'groq',
  'mistral',
  'deepseek',
  // Alibaba Cloud's Coding Plan, OpenCode's own providers for its plan keys
  // (international and mainland China endpoints), behind `qwen-coding-plan`.
  'alibaba-coding-plan',
  'alibaba-coding-plan-cn',
] as const;

/**
 * Subscriptions a person signs in to through OpenCode (`opencode auth login`),
 * by the model vendor OpenCode files them under (the `vendor/` of their
 * models, the key in its auth.json). Each is the vendor's own login in the
 * unmodified OpenCode, which the vendor supports: GitHub Copilot through
 * GitHub's partnership with OpenCode (github.blog changelog 2026-01-16), SuperGrok and
 * X Premium through xAI's (x.ai/news/grok-opencode, 2026-05-21). Verdicts for
 * the rest (ChatGPT, Claude, Zen/Go, Kimi, Qwen, Google): docs/agent-providers.md.
 * `flag`: offered only where that Early-access flag is on.
 */
export const OPENCODE_SUBSCRIPTIONS: Readonly<Record<string, { label: string; slug: string; method: string; flag?: string }>> = {
  'github-copilot': { label: 'GitHub Copilot', slug: 'copilot', method: 'Login with GitHub Copilot' },
  xai: { label: 'SuperGrok', slug: 'supergrok', method: 'SuperGrok Subscription', flag: 'supergrok-login' },
  // OpenCode's own ChatGPT sign-in (it names itself `originator: opencode`);
  // device code, so it works from a server.
  openai: { label: 'ChatGPT', slug: 'chatgpt', method: 'ChatGPT Pro/Plus (headless)', flag: 'chatgpt-opencode-login' },
};

/** Harnesses that exist only where their Early-access flag is on: a plan's,
 * or Freehand's own rollout (`freehand-harness`). */
export const HARNESS_FLAGS: Readonly<Partial<Record<Provider, string>>> = { antigravity: 'antigravity-login', kimi: 'kimi-code-login', freehand: 'freehand-harness' };

/** Harnesses whose model names its vendor (`vendor/model`) and run on that
 * vendor's API key: OpenCode (and its logins), and Freehand (keys only). */
export const vendorModelHarness = (provider: Provider | string | undefined) => provider === 'opencode' || provider === 'freehand';
/** API keys that are a plan's (Kimi Code membership keys, Alibaba's Coding
 * Plan): usable only where that plan's flag is on. */
const KEY_FLAGS: Readonly<Record<string, string>> = {
  kimi: 'kimi-code-login', 'alibaba-coding-plan': 'qwen-coding-plan', 'alibaba-coding-plan-cn': 'qwen-coding-plan',
};

/** The Early-access flag a credential needs (feature-flags.ts): a plan login
 * or key tavya keeps off until the vendor allows a hosted platform to run it. */
export function planFlag(credential: { provider: string; kind: string; modelProvider?: string }): string | undefined {
  if (credential.kind === 'key') return Object.hasOwn(KEY_FLAGS, credential.provider) ? KEY_FLAGS[credential.provider] : undefined;
  if (credential.provider === 'opencode') return openCodeSubscription(credential.modelProvider)?.flag;
  return HARNESS_FLAGS[credential.provider as Provider];
}

/** The flag an agent needs whatever credential runs it: its harness's, or the
 * plan its OpenCode model's vendor is (`kimi/…`, `alibaba-coding-plan/…`). */
export function profilePlanFlag(profile: Pick<AgentProfile, 'provider' | 'model'>): string | undefined {
  if (profile.provider !== 'opencode') return HARNESS_FLAGS[profile.provider];
  const prefix = modelProviderFromModel(profile.model);
  return prefix && Object.hasOwn(KEY_FLAGS, prefix) ? KEY_FLAGS[prefix] : undefined;
}

/** Whether a credential may run anything in an organization with `features` on. */
export const planAllowed = (credential: { provider: string; kind: string; modelProvider?: string }, features: readonly string[]) => {
  const flag = planFlag(credential);
  return !flag || features.includes(flag);
};

/** The subscription OpenCode files under `vendor`, if tavya offers one. */
export function openCodeSubscription(vendor: string | undefined) {
  return vendor && Object.hasOwn(OPENCODE_SUBSCRIPTIONS, vendor) ? OPENCODE_SUBSCRIPTIONS[vendor] : undefined;
}

/** Provider prefix from OpenCode's canonical `provider/model` model id. */
export function modelProviderFromModel(model: string | undefined): string | undefined {
  const slash = model?.indexOf('/') ?? -1;
  if (slash <= 0) return undefined;
  return model!.slice(0, slash).trim() || undefined;
}

/** Whose API key a harness runs on: Antigravity's is Google's (Gemini API key). */
export function keyProvider(profile: Pick<AgentProfile, 'provider' | 'modelProvider' | 'model'>): string {
  return profile.provider === 'antigravity' && !profile.modelProvider?.trim() ? 'google' : credentialProvider(profile);
}

/** Credential-pool namespace for a profile, distinct from its coding harness. */
export function credentialProvider(profile: Pick<AgentProfile, 'provider' | 'modelProvider' | 'model'>): string {
  if (profile.modelProvider?.trim()) return profile.modelProvider.trim();
  if (vendorModelHarness(profile.provider)) {
    const prefix = modelProviderFromModel(profile.model);
    if (prefix) return prefix;
  }
  return profile.provider;
}

/** Backward-compatible credential namespaces that represent the same API vendor. */
export function credentialAliases(provider: string): string[] {
  if (provider === 'claude' || provider === 'anthropic') return ['claude', 'anthropic'];
  if (provider === 'codex' || provider === 'openai') return ['codex', 'openai'];
  if (provider === 'grok' || provider === 'xai') return ['grok', 'xai'];
  return [provider];
}

/** Canonical model-provider id expected by a general-model harness. */
export function canonicalModelProvider(provider: string): string {
  if (provider === 'claude') return 'anthropic';
  if (provider === 'codex') return 'openai';
  if (provider === 'grok') return 'xai';
  return provider;
}

/** Subscription homes belong to a harness; API keys belong to a model vendor. */
export function credentialMatchesProfile(
  profile: Pick<AgentProfile, 'provider' | 'modelProvider' | 'model'>,
  credential: { provider: string; kind: 'login' | 'ambient' | 'key' },
): boolean {
  return credential.kind === 'key'
    ? credentialAliases(keyProvider(profile)).includes(credential.provider)
    : credential.provider === profile.provider;
}

/** Whether `credential` may run a turn of `profile`: the account coordinator's
 * filter. `all` is every credential the organization has, enabled or not: an
 * OpenCode model's `provider/` prefix narrows its API keys only when some
 * vendor by that name is known. */
export function credentialServesProfile(
  profile: Pick<AgentProfile, 'provider' | 'modelProvider' | 'model'>,
  credential: { provider: string; kind: 'login' | 'ambient' | 'key'; modelProvider?: string },
  all: ReadonlyArray<{ provider: string; kind: 'login' | 'ambient' | 'key' }>,
): boolean {
  // Freehand runs on its model's vendor's key only (no login, no ambient sign-in).
  if (profile.provider === 'freehand') return credential.kind === 'key' && credentialAliases(credentialProvider(profile)).includes(credential.provider);
  if (profile.provider !== 'opencode') return credentialMatchesProfile(profile, credential);
  const prefix = modelProviderFromModel(profile.model);
  const recognized = !!prefix && ((MODEL_PROVIDERS as readonly string[]).includes(prefix) || !!openCodeSubscription(prefix)
    || all.some((candidate) => candidate.kind === 'key' && credentialAliases(prefix).includes(candidate.provider)));
  // An OpenCode subscription is harness-native and may carry credentials for
  // several model vendors. API keys are narrowed only when the model has a
  // recognizable `provider/model` prefix; otherwise the general order decides.
  if (credential.kind !== 'key') {
    if (credential.provider !== 'opencode') return false;
    if (!credential.modelProvider) return recognized;
    return !recognized || credentialAliases(prefix!).includes(credential.modelProvider);
  }
  return !recognized || credentialAliases(prefix!).includes(credential.provider);
}

export function isAgentProvider(value: unknown): value is Provider {
  return typeof value === 'string' && (AGENT_PROVIDERS as readonly string[]).includes(value)
    && (value !== 'mock' || mockAgentEnabled());
}

/** The mock agent is a test fixture: a turn on it does no work and says so in
 * one line. It exists only where the operator forces it with
 * `KARMAX_AGENT_PROVIDER=mock` (the test suite, demos); anywhere else it can be
 * neither chosen nor run. tavya.io once seeded it as every role's default
 * because the host had no credentials at first boot, and a new organization's
 * task "ran" on it, shown in the console as "claude · default model". */
export function mockAgentEnabled(): boolean {
  return process.env.KARMAX_AGENT_PROVIDER === 'mock';
}

/** Refuse a turn on an agent this installation cannot run, before any work
 * starts, with what to do about it. */
export function assertRunnableProvider(profile: Pick<AgentProfile, 'provider'>): void {
  if (profile.provider === 'mock' && !mockAgentEnabled()) {
    throw new Error('This agent has no model: it names the mock agent, a test fixture that does no work. '
      + 'Choose a model for it (for example claude:claude-opus-5-5) in the task\'s Parameters, then retry.');
  }
}

export function isLoginProvider(value: unknown): value is Provider {
  return typeof value === 'string' && (LOGIN_PROVIDERS as readonly string[]).includes(value);
}

export type AcpProvider = Extract<Provider, 'opencode' | 'kimi' | 'grok' | 'antigravity'>;
const ACP_PROVIDERS: readonly AcpProvider[] = ['opencode', 'kimi', 'grok', 'antigravity'];

export function isAcpProvider(provider: unknown): provider is AcpProvider {
  return typeof provider === 'string' && (ACP_PROVIDERS as readonly string[]).includes(provider);
}

/** Official, account-scoped home for each ACP harness. */
/** OpenCode's configuration directory in a turn's home (OPENCODE_CONFIG_DIR). */
export function openCodeConfigDir(home: string): string {
  return path.join(home, 'config', 'opencode');
}

export function acpHomeEnv(provider: AcpProvider, home: string): Record<string, string> {
  switch (provider) {
    case 'opencode':
      return {
        XDG_DATA_HOME: path.join(home, 'data'),
        XDG_CONFIG_HOME: path.join(home, 'config'),
        OPENCODE_CONFIG_DIR: openCodeConfigDir(home),
      };
    case 'kimi':
      return { KIMI_CODE_HOME: home };
    case 'grok':
      return { GROK_HOME: home };
    case 'antigravity':
      // Its own files go where `--gemini-dir` says (acpHomeArgs); its config
      // directory (`antigravity/credential-user-scope`) follows XDG. Its
      // sign-in lives in the OS keyring unless file storage is forced, and
      // there is no keyring on a server or in a sandbox.
      return {
        XDG_CONFIG_HOME: path.join(home, 'config'),
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
        AGY_CLI_DISABLE_AUTO_UPDATE: '1',
      };
  }
}

/** Arguments that place a harness's home, for one that has no environment
 * variable for it. Antigravity takes them after its subcommand (`agy acp …`). */
export function acpHomeArgs(provider: AcpProvider, home: string): string[] {
  return provider === 'antigravity' ? ['--gemini-dir', path.join(home, 'gemini')] : [];
}

export function acpNativeCredentialFiles(provider: AcpProvider): string[] {
  switch (provider) {
    case 'opencode':
      return [path.join('data', 'opencode', 'auth.json')];
    case 'kimi':
      return ['credentials'];
    case 'grok':
      return ['auth.json'];
    case 'antigravity':
      return [ANTIGRAVITY_TOKEN_FILE];
  }
}

/** Where Antigravity keeps its sign-in when file storage is forced (agy 1.5.20). */
export const ANTIGRAVITY_TOKEN_FILE = path.join('gemini', 'antigravity-cli', 'antigravity-oauth-token');

/** Does an ACP harness home contain a native subscription credential? */
export function hasAcpHomeLogin(provider: AcpProvider, home: string): boolean {
  if (provider === 'kimi') {
    const dir = path.join(home, 'credentials');
    try {
      return fs.readdirSync(dir).some((name) => name.endsWith('.json'));
    } catch {
      return false;
    }
  }
  return acpNativeCredentialFiles(provider).some((file) => fs.existsSync(path.join(home, file)));
}

export function hasAcpAmbientLogin(provider: AcpProvider): boolean {
  // This machine's own Antigravity sign-in is in its keyring: never offered.
  if (provider === 'antigravity') return false;
  const home =
    provider === 'opencode'
      ? path.join(process.env.XDG_DATA_HOME ?? path.join(os.homedir(), '.local', 'share'), 'opencode')
      : provider === 'kimi'
        ? process.env.KIMI_CODE_HOME ?? path.join(os.homedir(), '.kimi-code')
        : process.env.GROK_HOME ?? path.join(os.homedir(), '.grok');
  if (provider === 'opencode') return fs.existsSync(path.join(home, 'auth.json'));
  return hasAcpHomeLogin(provider, home);
}

/** Environment variable expected by a model provider when a broker key is used. */
export function apiKeyEnv(provider: string): string {
  switch (provider) {
    case 'claude':
    case 'anthropic':
      return 'ANTHROPIC_API_KEY';
    case 'codex':
    case 'openai':
      return 'OPENAI_API_KEY';
    case 'kimi':
      return 'KIMI_API_KEY';
    case 'moonshotai':
      return 'MOONSHOT_API_KEY';
    case 'xai':
    case 'grok':
      return 'XAI_API_KEY';
    case 'google':
      return 'GEMINI_API_KEY';
    case 'openrouter':
      return 'OPENROUTER_API_KEY';
    case 'groq':
      return 'GROQ_API_KEY';
    case 'mistral':
      return 'MISTRAL_API_KEY';
    case 'deepseek':
      return 'DEEPSEEK_API_KEY';
    case 'alibaba-coding-plan':
    case 'alibaba-coding-plan-cn':
      return 'ALIBABA_CODING_PLAN_API_KEY';
    default:
      // A model prefix is user input, not authority to read arbitrary host keys.
      return '';
  }
}
