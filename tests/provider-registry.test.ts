import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  acpHomeEnv,
  apiKeyEnv,
  canonicalModelProvider,
  credentialAliases,
  credentialMatchesProfile,
  credentialProvider,
  acpHomeArgs,
  hasAcpHomeLogin,
  isAgentProvider,
  isLoginProvider,
  keyProvider,
  modelProviderFromModel,
  planAllowed,
  planFlag,
  profilePlanFlag,
} from '../src/agent/provider-registry.js';
import { FEATURE_FLAGS, flagTermsTip } from '../src/config/feature-flags.js';

describe('agent/model provider separation', () => {
  it('never maps arbitrary model prefixes to host infrastructure keys', () => {
    expect(apiKeyEnv('e2b')).toBe('');
    expect(apiKeyEnv('daytona')).toBe('');
    expect(apiKeyEnv('stripe')).toBe('');
    expect(apiKeyEnv('openai')).toBe('OPENAI_API_KEY');
    expect(apiKeyEnv('opencode')).toBe('');
  });
  it('admits OpenCode, Kimi Code and Antigravity (the last two behind their plans’ switches) but not Grok Build', () => {
    expect(isAgentProvider('opencode')).toBe(true);
    expect(isLoginProvider('opencode')).toBe(true);
    for (const harness of ['kimi', 'antigravity']) {
      expect(isAgentProvider(harness)).toBe(true);
      expect(isLoginProvider(harness)).toBe(true);
    }
    expect(isAgentProvider('grok')).toBe(false);
  });

  it('infers OpenCode credentials only from canonical provider/model ids', () => {
    expect(credentialProvider({ provider: 'opencode', model: 'kimi/k3' })).toBe('kimi');
    expect(modelProviderFromModel('google/gemini-2.5-pro')).toBe('google');
    expect(modelProviderFromModel('gemini-2.5-pro')).toBeUndefined();
    expect(credentialProvider({ provider: 'opencode', model: 'gemini-2.5-pro' })).toBe('opencode');
    expect(credentialProvider({ provider: 'kimi', model: 'k3' })).toBe('kimi');
  });

  it('keeps legacy harness key namespaces compatible with model-vendor names', () => {
    expect(credentialAliases('anthropic')).toEqual(['claude', 'anthropic']);
    expect(credentialAliases('openai')).toEqual(['codex', 'openai']);
    expect(credentialAliases('xai')).toEqual(['grok', 'xai']);
    expect(canonicalModelProvider('claude')).toBe('anthropic');
    expect(canonicalModelProvider('codex')).toBe('openai');
    expect(canonicalModelProvider('xai')).toBe('xai');
  });

  it('accepts model-vendor keys but only harness-native subscription homes', () => {
    const profile = { provider: 'opencode' as const, model: 'kimi/k3' };
    expect(credentialMatchesProfile(profile, { provider: 'kimi', kind: 'key' })).toBe(true);
    expect(credentialMatchesProfile(profile, { provider: 'opencode', kind: 'ambient' })).toBe(true);
    expect(credentialMatchesProfile(profile, { provider: 'kimi', kind: 'login' })).toBe(false);
  });
});

describe('official ACP config homes', () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('places Antigravity’s home by argument, with file token storage instead of an OS keyring', () => {
    expect(acpHomeEnv('antigravity', '/h')).toEqual({
      XDG_CONFIG_HOME: '/h/config', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', AGY_CLI_DISABLE_AUTO_UPDATE: '1',
    });
    expect(acpHomeArgs('antigravity', '/h')).toEqual(['--gemini-dir', '/h/gemini']);
    expect(acpHomeArgs('kimi', '/h')).toEqual([]);
  });

  it('maps each harness to its documented startup home', () => {
    expect(acpHomeEnv('opencode', '/h')).toEqual({
      XDG_DATA_HOME: '/h/data',
      XDG_CONFIG_HOME: '/h/config',
      OPENCODE_CONFIG_DIR: '/h/config/opencode',
    });
    expect(acpHomeEnv('kimi', '/h')).toEqual({ KIMI_CODE_HOME: '/h' });
    expect(acpHomeEnv('grok', '/h')).toEqual({ GROK_HOME: '/h' });
  });

  it('recognizes Kimi’s credentials directory without depending on a token filename', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-kimi-home-'));
    fs.mkdirSync(path.join(dir, 'credentials'));
    expect(hasAcpHomeLogin('kimi', dir)).toBe(false);
    fs.writeFileSync(path.join(dir, 'credentials', 'kimi-code.json'), '{}');
    expect(hasAcpHomeLogin('kimi', dir)).toBe(true);
  });
});

// Hosted deployments force cloud worlds, and the task form offers every
// admitted agent in every project. So admission itself is the gate: an agent
// that cannot run in an E2B/Daytona world is never offered (task #515's
// OpenCode failed at its first turn on tavya.io before remote-acp.ts).
describe('agent admission', () => {
  it('admits only agents that also run in a cloud world', async () => {
    const { AGENT_PROVIDERS, isAcpProvider } = await import('../src/agent/provider-registry.js');
    const { remoteAcpSupported } = await import('../src/agent/remote-acp.js');
    for (const provider of AGENT_PROVIDERS)
      if (isAcpProvider(provider)) expect(remoteAcpSupported(provider), provider).toBe(true);
    expect(remoteAcpSupported('grok')).toBe(false);
  });
});

// Plans tavya built but keeps off until a vendor allows hosted use (owner
// decision 2026-11-30): one switch each, and what each switch governs.
describe('plan switches', () => {
  it('ships every plan switch off, with a one-line quote of the vendor’s terms', () => {
    for (const flag of ['supergrok-login', 'chatgpt-opencode-login', 'antigravity-login', 'kimi-code-login', 'qwen-coding-plan']) {
      expect(FEATURE_FLAGS[flag]?.stage, flag).toBe('off');
      const tip = flagTermsTip(FEATURE_FLAGS[flag]!)!;
      expect(tip, flag).toMatch(/“.+”/);
      expect(tip, flag).toMatch(/operator's decision\.$/);
      expect(tip.includes('\n'), flag).toBe(false);
      expect(FEATURE_FLAGS[flag]!.terms!.url, flag).toMatch(/^https:\/\//);
    }
  });

  it('names the switch each plan login and key needs, and nothing else', () => {
    expect(planFlag({ provider: 'antigravity', kind: 'login' })).toBe('antigravity-login');
    expect(planFlag({ provider: 'kimi', kind: 'login' })).toBe('kimi-code-login');
    expect(planFlag({ provider: 'opencode', kind: 'login', modelProvider: 'openai' })).toBe('chatgpt-opencode-login');
    expect(planFlag({ provider: 'opencode', kind: 'login', modelProvider: 'xai' })).toBe('supergrok-login');
    expect(planFlag({ provider: 'opencode', kind: 'login', modelProvider: 'github-copilot' })).toBeUndefined();
    // Kimi Code membership keys and Alibaba's Coding Plan keys are the plans themselves.
    expect(planFlag({ provider: 'kimi', kind: 'key' })).toBe('kimi-code-login');
    expect(planFlag({ provider: 'alibaba-coding-plan', kind: 'key' })).toBe('qwen-coding-plan');
    expect(planFlag({ provider: 'alibaba-coding-plan-cn', kind: 'key' })).toBe('qwen-coding-plan');
    // Pay-as-you-go keys stay as they are: an OpenAI or xAI key is not a plan.
    for (const provider of ['openai', 'xai', 'google', 'moonshotai', 'anthropic']) expect(planFlag({ provider, kind: 'key' })).toBeUndefined();
    for (const provider of ['claude', 'codex']) expect(planFlag({ provider, kind: 'login' })).toBeUndefined();
    expect(planAllowed({ provider: 'kimi', kind: 'login' }, [])).toBe(false);
    expect(planAllowed({ provider: 'kimi', kind: 'login' }, ['kimi-code-login'])).toBe(true);
    expect(planAllowed({ provider: 'openai', kind: 'key' }, [])).toBe(true);
  });

  it('names the switch an agent needs whatever runs it: its harness, or its OpenCode model’s plan', () => {
    expect(profilePlanFlag({ provider: 'antigravity', model: 'gemini-4-hydrogen' })).toBe('antigravity-login');
    expect(profilePlanFlag({ provider: 'kimi' })).toBe('kimi-code-login');
    expect(profilePlanFlag({ provider: 'opencode', model: 'kimi/kimi-for-coding' })).toBe('kimi-code-login');
    expect(profilePlanFlag({ provider: 'opencode', model: 'alibaba-coding-plan/qwen3-coder-next' })).toBe('qwen-coding-plan');
    // A model a pay-as-you-go key can also run is governed by its credential, not its name.
    expect(profilePlanFlag({ provider: 'opencode', model: 'openai/gpt-5.5' })).toBeUndefined();
    expect(profilePlanFlag({ provider: 'opencode', model: 'xai/grok-4' })).toBeUndefined();
    expect(profilePlanFlag({ provider: 'claude', model: 'claude-opus-5-5' })).toBeUndefined();
  });

  it('runs Antigravity on a Gemini API key', () => {
    expect(keyProvider({ provider: 'antigravity', model: 'gemini-4-carbon' })).toBe('google');
    expect(apiKeyEnv(keyProvider({ provider: 'antigravity' }))).toBe('GEMINI_API_KEY');
    expect(credentialMatchesProfile({ provider: 'antigravity' }, { provider: 'google', kind: 'key' })).toBe(true);
    expect(credentialMatchesProfile({ provider: 'antigravity' }, { provider: 'antigravity', kind: 'login' })).toBe(true);
    expect(credentialMatchesProfile({ provider: 'antigravity' }, { provider: 'openai', kind: 'key' })).toBe(false);
    expect(apiKeyEnv('alibaba-coding-plan')).toBe('ALIBABA_CODING_PLAN_API_KEY');
  });
});
