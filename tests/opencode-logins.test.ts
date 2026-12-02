import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureOpenCodeLoginFresh, staleOpenCodeEntries } from '../src/agent/opencode-logins.js';
import { ProviderFailure } from '../src/agent/limits.js';

/**
 * OpenCode subscription sign-ins renewed on the host (src/agent/opencode-logins.ts):
 * a cloud world receives access tokens only, so the host renews them before a
 * turn, with the token endpoint and public client the sign-in was issued to.
 */
const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true }); });
function login(auth: Record<string, unknown>) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-opencode-login-'));
  homes.push(home);
  fs.mkdirSync(path.join(home, 'data', 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(home, 'data', 'opencode', 'auth.json'), JSON.stringify(auth));
  return home;
}
const read = (home: string) => JSON.parse(fs.readFileSync(path.join(home, 'data', 'opencode', 'auth.json'), 'utf8'));

describe('OpenCode subscription sign-ins on the host', () => {
  it('renews a lapsing SuperGrok token at xAI with the sign-in\'s own client, keeping the rotated refresh token', async () => {
    const now = Date.now();
    const home = login({
      xai: { type: 'oauth', refresh: 'r0', access: 'a0', expires: now + 60_000 },
      'github-copilot': { type: 'oauth', refresh: 'gho', access: 'gho', expires: 0 },
      openrouter: { type: 'api', key: 'sk-or' },
    });
    const calls: Array<{ url: string; body: string }> = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: String(init.body) });
      return new Response(JSON.stringify({ access_token: 'a1', refresh_token: 'r1', expires_in: 3600 }), { status: 200 });
    }) as unknown as typeof fetch;
    expect(await ensureOpenCodeLoginFresh({ configHome: home, now, fetch: fetcher })).toEqual(['xai']);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://auth.x.ai/oauth2/token');
    expect(new URLSearchParams(calls[0]!.body).get('grant_type')).toBe('refresh_token');
    expect(new URLSearchParams(calls[0]!.body).get('refresh_token')).toBe('r0');
    expect(new URLSearchParams(calls[0]!.body).get('client_id')).toBe('b1a00492-073a-47ea-816f-4c329264a828');
    const auth = read(home);
    expect(auth.xai).toMatchObject({ type: 'oauth', access: 'a1', refresh: 'r1' });
    expect(auth.xai.expires).toBeGreaterThan(now + 50 * 60_000);
    // Copilot's token never lapses and an API key is no sign-in: untouched.
    expect(auth['github-copilot']).toEqual({ type: 'oauth', refresh: 'gho', access: 'gho', expires: 0 });
    expect(auth.openrouter).toEqual({ type: 'api', key: 'sk-or' });
  });

  it('leaves a token with time to live alone, and asks nothing of a vendor it cannot renew', async () => {
    const now = Date.now();
    const home = login({
      xai: { type: 'oauth', refresh: 'r0', access: 'a0', expires: now + 50 * 60_000 },
      gitlab: { type: 'oauth', refresh: 'g', access: 'g-access', expires: now - 1 },
    });
    expect(staleOpenCodeEntries(home, now)).toEqual(['gitlab']);
    const fetcher = (async () => { throw new Error('no request expected'); }) as unknown as typeof fetch;
    expect(await ensureOpenCodeLoginFresh({ configHome: home, now, fetch: fetcher })).toEqual([]);
    expect(read(home).xai.access).toBe('a0');
  });

  it('reads a refused renewal as a sign-in to redo, and a provider error as the provider\'s', async () => {
    const now = Date.now();
    const home = login({ xai: { type: 'oauth', refresh: 'spent', access: 'a0', expires: now - 1 } });
    const refused = (async () => new Response('{"error":"invalid_grant"}', { status: 400 })) as unknown as typeof fetch;
    const error = await ensureOpenCodeLoginFresh({ configHome: home, now, fetch: refused }).catch((e) => e);
    expect(error).toBeInstanceOf(ProviderFailure);
    expect(error.metadata).toMatchObject({ kind: 'credential', permanence: 'hard' });
    expect(error.message).toMatch(/sign in again in Settings → Agents/);
    const down = (async () => new Response('busy', { status: 503 })) as unknown as typeof fetch;
    const outage = await ensureOpenCodeLoginFresh({ configHome: home, now, fetch: down }).catch((e) => e);
    expect(outage).not.toBeInstanceOf(ProviderFailure);
    expect(outage.message).toMatch(/SuperGrok sign-in could not be renewed \(503\)/);
    expect(read(home).xai.refresh).toBe('spent');
  });
});

describe('signing in to a subscription through OpenCode', () => {
  it('runs this host\'s pinned OpenCode and answers Copilot\'s deployment question with GitHub.com', async () => {
    const { defaultLoginCommand, LoginManager } = await import('../src/autonomy/login.js');
    const { ConfigHomeManager } = await import('../src/autonomy/config-homes.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-login-copilot-'));
    homes.push(dir);
    const configHomes = new ConfigHomeManager(dir);
    const spec = defaultLoginCommand('opencode', configHomes.ensure('opencode', 'work'),
      { modelProvider: 'github-copilot', authMethod: 'Login with GitHub Copilot' });
    expect(spec?.args).toEqual(['auth', 'login', '--provider', 'github-copilot', '--method', 'Login with GitHub Copilot']);
    // The binary package.json pins for this platform, not a global `opencode`.
    expect(spec?.cmd).toMatch(/opencode-linux-x64\/bin\/opencode$|^opencode$/);
    if (process.platform === 'linux' && process.arch === 'x64') expect(fs.existsSync(spec!.cmd)).toBe(true);
    // A stand-in for OpenCode 1.18.35's prompts: the URL only after the answer.
    const script = 'printf "Select GitHub deployment type\\n  GitHub.com (Public)\\n"; read -r -n 1 answer; '
      + '[ "$answer" = "$(printf \'\\r\')" ] && printf "Go to: https://github.com/login/device\\nEnter code: 1775-DF7D\\n"; sleep 1';
    const login = new LoginManager(configHomes, (provider, home, opts) => ({
      ...defaultLoginCommand(provider, home, opts)!, cmd: 'bash', args: ['-c', script],
    }));
    const result = await login.connect('opencode', 'work', { modelProvider: 'github-copilot', authMethod: 'Login with GitHub Copilot', urlTimeoutMs: 3000 });
    expect(result).toMatchObject({ status: 'awaiting_oauth', loginUrl: 'https://github.com/login/device', verificationCode: '1775-DF7D' });
  });

  it('names a subscription by what the person added, and its models\' missing account by that subscription', async () => {
    const { enumerateCredentials } = await import('../src/platform/credentials.js');
    const { credentialProvider, credentialServesProfile } = await import('../src/agent/provider-registry.js');
    const [copilot] = enumerateCredentials({ logins: [{ provider: 'opencode', account: 'work', path: '/h', loggedIn: true, modelProvider: 'github-copilot' }],
      ambient: {}, envKeys: {}, handles: [] });
    expect(copilot).toMatchObject({ label: 'copilot:work', provider: 'opencode', modelProvider: 'github-copilot' });
    const profile = { provider: 'opencode' as const, model: 'github-copilot/gpt-5.5' };
    expect(credentialProvider(profile)).toBe('github-copilot');
    expect(credentialServesProfile(profile, copilot!, [copilot!])).toBe(true);
    // A SuperGrok login does not serve a Copilot model, nor an xAI key.
    const supergrok = { provider: 'opencode', kind: 'login' as const, modelProvider: 'xai' };
    expect(credentialServesProfile(profile, supergrok, [supergrok])).toBe(false);
    expect(credentialServesProfile(profile, { provider: 'xai', kind: 'key' }, [])).toBe(false);
  });
});

describe('the OpenCode this host signs in with', () => {
  it('is the release remote worlds run, for every platform package.json pins', async () => {
    const { OPENCODE_VERSION } = await import('../src/agent/acp-packages.js');
    const pkg = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8'));
    const pins = Object.entries<string>(pkg.optionalDependencies ?? {}).filter(([name]) => name.startsWith('opencode-'));
    expect(pins.map(([name]) => name).sort()).toEqual(['opencode-darwin-arm64', 'opencode-darwin-x64', 'opencode-linux-arm64', 'opencode-linux-x64']);
    for (const [, version] of pins) expect(version).toBe(OPENCODE_VERSION);
  });

  // The labels `opencode auth login --method` selects by, and the token
  // endpoint and client the host renews SuperGrok with, are OpenCode's own:
  // a release that renames one fails here, not in a person's sign-in.
  it.skipIf(!(process.platform === 'linux' && process.arch === 'x64'))('still has every sign-in method and renewal tavya uses', async () => {
    const { localProviderCli } = await import('../src/agent/provider-cli.js');
    const { OPENCODE_SUBSCRIPTIONS } = await import('../src/agent/provider-registry.js');
    const binary = fs.readFileSync(localProviderCli('opencode')).toString('latin1');
    for (const { method } of Object.values(OPENCODE_SUBSCRIPTIONS)) expect(binary).toContain(`label:"${method}"`);
    expect(binary).toContain('"https://auth.x.ai/oauth2/token"');
    expect(binary).toContain('"b1a00492-073a-47ea-816f-4c329264a828"');
  });
});
