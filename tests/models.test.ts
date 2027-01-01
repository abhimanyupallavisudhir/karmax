import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { claudeApiModels, claudeModelCatalog, codexModelCatalog, codexModels, claudeModels, mergeModels, modelDiscoveryFailureReason, resolveCodexModel, CODEX_FALLBACK_MODELS } from '../src/agent/models.js';

describe('provider model discovery', () => {
  it('unions account-specific catalogs without duplicating model ids', () => {
    expect(mergeModels([
      [{ id: 'shared', displayName: 'Shared' }, { id: 'account-a' }],
      [{ id: 'shared', displayName: 'Duplicate' }, { id: 'account-b' }],
    ])).toEqual([
      { id: 'shared', displayName: 'Shared' },
      { id: 'account-a' },
      { id: 'account-b' },
    ]);
  });

  it('keeps Fable 5.1 in a successful but partial Claude SDK catalog', () => {
    const catalog = claudeModelCatalog([
      { id: 'default', displayName: 'Default (recommended)' },
      { id: 'sonnet', displayName: 'Sonnet' },
      { id: 'opus', displayName: 'Opus' },
      { id: 'haiku', displayName: 'Haiku' },
    ]);

    expect(catalog.find((model) => model.id === 'default')?.displayName).toBe('Default (recommended)');
    expect(catalog).toContainEqual({ id: 'claude-fable-5-1', displayName: 'Fable 5.1' });
  });

  it('keeps Opus 5.5 selectable when discovery is partial or unavailable', () => {
    for (const discovered of [[], [{ id: 'sonnet' }]]) {
      expect(claudeModelCatalog(discovered)).toContainEqual({ id: 'claude-opus-5-5', displayName: 'Opus 5.5' });
    }
  });

  // Claude Code 2.1.354: the new default Opus and Sonnet.
  it('keeps Opus 5.6 and Sonnet 5.6 selectable when discovery is partial or unavailable', () => {
    for (const discovered of [[], [{ id: 'sonnet' }]]) {
      expect(claudeModelCatalog(discovered)).toEqual(expect.arrayContaining([
        { id: 'claude-opus-5-6', displayName: 'Opus 5.6' },
        { id: 'claude-sonnet-5-6', displayName: 'Sonnet 5.6' },
      ]));
    }
  });

  // Claude Code 2.1.321: the new default Fable.
  it('keeps Fable 5.2 selectable when discovery is partial or unavailable', () => {
    for (const discovered of [[], [{ id: 'sonnet' }]]) {
      expect(claudeModelCatalog(discovered)).toContainEqual({ id: 'claude-fable-5-2', displayName: 'Fable 5.2' });
    }
  });

  // Claude Code 2.1.284 / 2.1.293: the new default Sonnet and Haiku.
  it('keeps Sonnet 5.5 and Haiku 5.5 selectable when discovery is partial or unavailable', () => {
    for (const discovered of [[], [{ id: 'sonnet' }]]) {
      expect(claudeModelCatalog(discovered)).toEqual(expect.arrayContaining([
        { id: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5' },
        { id: 'claude-haiku-5-5', displayName: 'Haiku 5.5' },
      ]));
    }
  });

  it('classifies model-discovery failures without logging provider secrets', () => {
    expect(modelDiscoveryFailureReason(new Error('Anthropic models API 401; bearer secret-value')))
      .toBe('provider returned 401');
    expect(modelDiscoveryFailureReason(new Error('request with secret-value exploded'))).toBe('Error');
  });

  it('discovers exact Claude models with a connected OAuth account', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-claude-models-'));
    try {
      fs.writeFileSync(path.join(home, '.credentials.json'), JSON.stringify({
        claudeAiOauth: { accessToken: 'oauth-token' },
      }));
      let request: { url: string; init?: RequestInit } | undefined;
      const models = await claudeApiModels(home, 1_000, async (url, init) => {
        request = { url: String(url), init };
        return new Response(JSON.stringify({ data: [
          { id: 'claude-opus-5', display_name: 'Claude Opus 5' },
          { id: 'claude-sonnet-5', display_name: 'Claude Sonnet 5' },
        ] }), { status: 200 });
      });
      expect(models).toEqual([
        { id: 'claude-opus-5', displayName: 'Claude Opus 5' },
        { id: 'claude-sonnet-5', displayName: 'Claude Sonnet 5' },
      ]);
      expect(request?.url).toContain('/v1/models?limit=1000');
      expect(new Headers(request?.init?.headers).get('authorization')).toBe('Bearer oauth-token');
      expect(new Headers(request?.init?.headers).get('x-api-key')).toBeNull();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('never lets model discovery mutate the connected Claude credential home', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-claude-model-home-'));
    const credential = JSON.stringify({
      claudeAiOauth: {
        accessToken: 'live-access-token',
        refreshToken: 'irreplaceable-refresh-token',
        expiresAt: Date.now() + 60_000,
      },
    });
    fs.writeFileSync(path.join(home, '.credentials.json'), credential, { mode: 0o600 });
    let probeHome: string | undefined;
    try {
      const models = await claudeModels(home, 1_000, {
        query: ({ options }: any) => {
          probeHome = options.env.CLAUDE_CONFIG_DIR;
          expect(probeHome).not.toBe(home);
          expect(options.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('live-access-token');
          // Reproduce Claude Code's invalid-refresh/logout behavior. The provider
          // may clear its probe credential, but must never touch karmax's source.
          fs.writeFileSync(path.join(probeHome!, '.credentials.json'), JSON.stringify({
            claudeAiOauth: { accessToken: '', refreshToken: '', expiresAt: 0 },
          }));
          return {
            supportedModels: async () => [{ value: 'sonnet', displayName: 'Sonnet' }],
            close() {},
          };
        },
        apiModels: async () => [],
      });

      expect(models).toEqual([{ id: 'sonnet', displayName: 'Sonnet' }]);
      expect(fs.readFileSync(path.join(home, '.credentials.json'), 'utf8')).toBe(credential);
      expect(probeHome && fs.existsSync(probeHome)).toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  // Production, 2027-01-01: Claude Code still wrote into the probe home as it
  // exited, so removing it met ENOTEMPTY; fs.rmSync's retries sleep the thread
  // (100 + 200 + … + 500 ms), and the gateway's event loop stood still 1.9–2.0 s
  // after every such discovery.
  const WRITE_FOR_600_MS = `
    const fs = require('node:fs');
    const end = Date.now() + 600;
    let i = 0;
    process.stdout.write('writing');
    while (Date.now() < end) { try { fs.writeFileSync(process.argv[1] + '/late-' + (i++ % 50), ''); } catch {} }`;
  it('removes the probe home without blocking the event loop while Claude Code still writes there', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-claude-model-home-'));
    fs.writeFileSync(path.join(home, '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'live-access-token', refreshToken: 'r', expiresAt: Date.now() + 60_000 },
    }), { mode: 0o600 });
    let probeHome: string | undefined;
    let writer: ReturnType<typeof spawn> | undefined;
    let longestGap = 0;
    let last = performance.now();
    const beat = setInterval(() => { const now = performance.now(); longestGap = Math.max(longestGap, now - last); last = now; }, 10);
    try {
      await claudeModels(home, 1_000, {
        query: ({ options }: any) => {
          probeHome = options.env.CLAUDE_CONFIG_DIR;
          return {
            supportedModels: async () => [{ value: 'sonnet', displayName: 'Sonnet' }],
            // Like Claude Code exiting: it keeps writing for a while after close.
            close() {
              writer = spawn(process.execPath, ['-e', WRITE_FOR_600_MS, probeHome!], { stdio: ['ignore', 'pipe', 'ignore'] });
              return new Promise((resolve) => writer!.stdout!.once('data', resolve));
            },
          };
        },
        apiModels: async () => [],
      });
      // A blocked loop shows as a gap only when the next beat runs.
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(longestGap).toBeLessThan(500);
      expect(fs.existsSync(probeHome!)).toBe(false);
      if (writer && writer.exitCode === null) await new Promise((resolve) => writer!.once('exit', resolve));
    } finally {
      clearInterval(beat);
      fs.rmSync(home, { recursive: true, force: true });
      if (probeHome) fs.rmSync(probeHome, { recursive: true, force: true });
    }
  });
});

it('offers current Codex models during discovery failures without replacing account metadata', () => {
  expect(codexModelCatalog([]).map(m => m.id)).toEqual(expect.arrayContaining(['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-terra']));
  expect(codexModelCatalog([]).find(m => m.isDefault)?.id).toBe('gpt-6.3-astra');
  const discovered = [{ id: 'account-model', isDefault: true, effort: ['high'] }];
  expect(codexModelCatalog(discovered)).toEqual(discovered);
});

// OpenAI refuses a ChatGPT login a model its catalog lacks (tavya-error 3cf7e3b3d723746a: gpt-5.5).
it("resolves a Codex turn's model against its login's catalog, within the organization's allowed models", () => {
  const login = [{ id: 'gpt-6.2-sol', isDefault: true }, { id: 'gpt-6.1-sol' }, { id: 'gpt-6-luna' }];
  expect(resolveCodexModel('gpt-6.1-sol', login)).toEqual({ model: 'gpt-6.1-sol' });
  expect(resolveCodexModel('gpt-5.5', login)).toEqual({ model: 'gpt-6.2-sol', replaced: 'gpt-5.5' });
  expect(resolveCodexModel(undefined, login)).toEqual({ model: 'gpt-6.2-sol' });
  // A retired model of a tier the login still has: the newest of that tier.
  const tiers = [{ id: 'gpt-6.2-sol', isDefault: true }, { id: 'gpt-6.2-astra' }, { id: 'gpt-6.1-sol' }, { id: 'gpt-6-luna' }, { id: 'gpt-5.6-luna' }];
  expect(resolveCodexModel('gpt-5.6-sol', tiers)).toEqual({ model: 'gpt-6.2-sol', replaced: 'gpt-5.6-sol' });
  expect(resolveCodexModel('gpt-5.4-luna', tiers)).toEqual({ model: 'gpt-6-luna', replaced: 'gpt-5.4-luna' });
  expect(resolveCodexModel('gpt-6.3-astra', tiers)).toEqual({ model: 'gpt-6.2-astra', replaced: 'gpt-6.3-astra' });
  // No tier, or a tier the login lacks: the login's default.
  expect(resolveCodexModel('gpt-5.4-mini', tiers)).toEqual({ model: 'gpt-6.2-sol', replaced: 'gpt-5.4-mini' });
  // The nearest the organization allows.
  expect(resolveCodexModel('gpt-5.6-sol', tiers, ['gpt-6.1-sol', 'gpt-6-luna'])).toEqual({ model: 'gpt-6.1-sol', replaced: 'gpt-5.6-sol' });
  // The login could not be asked: as asked.
  expect(resolveCodexModel('gpt-5.5', [])).toEqual({ model: 'gpt-5.5' });
  expect(resolveCodexModel(undefined, [])).toEqual({});
  // Never a model the organization does not allow.
  expect(resolveCodexModel('gpt-5.5', login, ['gpt-5.5', 'gpt-6-luna'])).toEqual({ model: 'gpt-6-luna', replaced: 'gpt-5.5' });
  expect(resolveCodexModel(undefined, login, ['gpt-6-luna'])).toEqual({ model: 'gpt-6-luna' });
  expect(() => resolveCodexModel('gpt-5.5', login, ['gpt-5.5'])).toThrow(/gpt-5.5 is not offered for this Codex login, and none of the models it offers \(gpt-6.2-sol, gpt-6.1-sol, gpt-6-luna\) is allowed by the organization/);
});

it('discovers GPT-6.3 Astra, GPT-6.2 Sol and Astra, GPT-6.1 Sol and Terra, Sol and Luna through the shipped Codex app-server without credentials', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-codex-catalog-'));
  try {
    const models = await codexModels(home);
    // Codex before 0.161 lacks GPT-6.1 Sol, and OpenAI then refuses it for a
    // ChatGPT login ("not supported when using Codex with a ChatGPT account").
    // GPT-6.1 Terra arrived in Codex 0.165; GPT-6.2 Sol and Astra in 0.171;
    // GPT-6.3 Astra (the default) in 0.177.3.
    expect(models.find(m => m.isDefault)?.id).toBe('gpt-6.3-astra');
    for (const id of ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-sol', 'gpt-6-luna']) {
      expect(models.find(m => m.id === id)?.effort).toEqual(expect.arrayContaining(['low', 'medium', 'high', 'xhigh', 'max']));
    }
    // The offline picker (server fallback and the console's presets) offers
    // only models the pinned Codex knows, with the same default.
    expect(models.map(m => m.id)).toEqual(expect.arrayContaining(CODEX_FALLBACK_MODELS.map(m => m.id)));
    expect(CODEX_FALLBACK_MODELS.find(m => m.isDefault)?.id).toBe(models.find(m => m.isDefault)?.id);
    const presets = /^\s*codex: (\[.*\]),$/m.exec(fs.readFileSync(path.join(__dirname, '../web/app.js'), 'utf8'))?.[1];
    expect(JSON.parse(presets!.replace(/'/g, '"'))).toEqual(CODEX_FALLBACK_MODELS.map(m => m.id));
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}, 15_000);
