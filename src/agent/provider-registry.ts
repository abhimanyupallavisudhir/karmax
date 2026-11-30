import type { AgentProfile, Provider } from '../domain/types.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Kimi and xAI remain model/API-key namespaces, but their native coding
// harnesses are not admitted until their ACP servers meet the parity bar.
export const AGENT_PROVIDERS: readonly Provider[] = ['claude', 'codex', 'opencode', 'mock'];
export const LOGIN_PROVIDERS: readonly Provider[] = ['claude', 'codex', 'opencode'];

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
 * `onePerson`: sold to individuals only, by this name, so never a team plan
 * (`loginPlan`); without it, whoever adds one is asked whose plan it is.
 */
export const OPENCODE_SUBSCRIPTIONS: Readonly<Record<string, { label: string; slug: string; method: string; flag?: string; onePerson?: string }>> = {
  'github-copilot': { label: 'GitHub Copilot', slug: 'copilot', method: 'Login with GitHub Copilot' },
  xai: { label: 'SuperGrok', slug: 'supergrok', method: 'SuperGrok Subscription', flag: 'supergrok-login', onePerson: 'supergrok' },
};

/** Harness logins sold to individuals only, by the plan's name: never a team
 * plan, as `onePerson` is for a subscription signed in to through OpenCode.
 * (Claude's and Codex's sign-ins say which plan they are: `loginPlan`.) */
export const ONE_PERSON_LOGINS: Readonly<Record<string, string>> = {};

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

/** Credential-pool namespace for a profile, distinct from its coding harness. */
export function credentialProvider(profile: Pick<AgentProfile, 'provider' | 'modelProvider' | 'model'>): string {
  if (profile.modelProvider?.trim()) return profile.modelProvider.trim();
  if (profile.provider === 'opencode') {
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
    ? credentialAliases(credentialProvider(profile)).includes(credential.provider)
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

export type AcpProvider = Extract<Provider, 'opencode' | 'kimi' | 'grok'>;
const ACP_PROVIDERS: readonly AcpProvider[] = ['opencode', 'kimi', 'grok'];

export function isAcpProvider(provider: unknown): provider is AcpProvider {
  return typeof provider === 'string' && (ACP_PROVIDERS as readonly string[]).includes(provider);
}

/** Official, account-scoped home for each ACP harness. */
export function acpHomeEnv(provider: AcpProvider, home: string): Record<string, string> {
  switch (provider) {
    case 'opencode':
      return {
        XDG_DATA_HOME: path.join(home, 'data'),
        XDG_CONFIG_HOME: path.join(home, 'config'),
        OPENCODE_CONFIG_DIR: path.join(home, 'config', 'opencode'),
      };
    case 'kimi':
      return { KIMI_CODE_HOME: home };
    case 'grok':
      return { GROK_HOME: home };
  }
}

export function acpNativeCredentialFiles(provider: AcpProvider): string[] {
  switch (provider) {
    case 'opencode':
      return [path.join('data', 'opencode', 'auth.json')];
    case 'kimi':
      return ['credentials'];
    case 'grok':
      return ['auth.json'];
  }
}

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
    default:
      // A model prefix is user input, not authority to read arbitrary host keys.
      return '';
  }
}
