import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { fileSessions, kimiSandboxCredential, sandboxLoginFiles, sessionFiles, SESSION_FILES_FORMAT, validSessionFilesExport } from '../src/agent/acp-harnesses.js';
import { antigravitySandboxCredential, antigravityTokenStale } from '../src/agent/antigravity-logins.js';
import { ensureKimiLoginFresh, runKimiRenewal, staleKimiTokens } from '../src/agent/kimi-logins.js';
import { chatGptAccountId } from '../src/agent/opencode-logins.js';
import { antigravityBuild, ensureAntigravityCli } from '../src/agent/provider-cli.js';
import { antigravityInstall, isControlPlaneAuth, remoteAuthProjection, REMOTE_CLI_UNAVAILABLE } from '../src/agent/remote-process.js';
import { acpAuthentication, antigravityExecutorError, kimiTurnError } from '../src/agent/acp.js';
import { defaultLoginCommand, parseLoginPrompt } from '../src/autonomy/login.js';
import { ANTIGRAVITY_BUILDS, ANTIGRAVITY_VERSION } from '../src/agent/acp-packages.js';
import { ANTIGRAVITY_TOKEN_FILE } from '../src/agent/provider-registry.js';

const SCRIPT = fileURLToPath(new URL('../src/agent/acp-session-files.mjs', import.meta.url));
let dir: string;
afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });
const temp = () => (dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-plan-sign-ins-')));
const write = (file: string, content: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); };

describe('file sessions (Kimi Code, Antigravity)', () => {
  const run = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

  it('exports one session whole and imports it into a home that lacks it, never over one that has it', () => {
    const root = temp();
    const id = 'session_0f0e0d0c-1111-2222-3333-444455556666';
    const spec = JSON.stringify(sessionFiles('kimi', id));
    const from = path.join(root, 'from');
    write(path.join(from, 'sessions', 'wd_work_abc123', id, 'agents', 'main', 'wire.jsonl'), '{"type":"turn.prompt"}\n');
    write(path.join(from, 'sessions', 'wd_work_abc123', id, 'state.json'), '{}');
    write(path.join(from, 'sessions', 'wd_work_abc123', 'session_other', 'state.json'), 'not this one');
    write(path.join(from, 'credentials', 'kimi-code.json'), 'never exported');
    expect(run('export', from, id, spec, path.join(root, 'export.json')).status).toBe(0);
    const exported = fs.readFileSync(path.join(root, 'export.json'));
    expect(Object.keys(JSON.parse(exported.toString()).files)).toEqual([
      `sessions/wd_work_abc123/${id}/agents/main/wire.jsonl`, `sessions/wd_work_abc123/${id}/state.json`]);
    expect(validSessionFilesExport('kimi', exported, id)).toBe(true);
    expect(validSessionFilesExport('kimi', exported, 'session_other')).toBe(false);

    const to = path.join(root, 'to');
    expect(run('import', to, id, spec, path.join(root, 'export.json')).status).toBe(0);
    expect(fs.readFileSync(path.join(to, 'sessions', 'wd_work_abc123', id, 'agents', 'main', 'wire.jsonl'), 'utf8')).toBe('{"type":"turn.prompt"}\n');
    // A home that holds the session (newer, after an interrupted turn) keeps it.
    fs.writeFileSync(path.join(to, 'sessions', 'wd_work_abc123', id, 'state.json'), 'newer');
    expect(run('import', to, id, spec, path.join(root, 'export.json')).status).toBe(0);
    expect(fs.readFileSync(path.join(to, 'sessions', 'wd_work_abc123', id, 'state.json'), 'utf8')).toBe('newer');
    // Nothing of it: nothing to export.
    expect(run('export', path.join(root, 'empty'), id, spec, path.join(root, 'none.json')).status).toBe(3);
  });

  it('refuses a document that would write anywhere but that session', () => {
    const root = temp();
    const id = 'c97aa558-710d-49d6-b6ce-922125ff8468';
    const spec = sessionFiles('antigravity', id)!;
    for (const relative of ['../escape', 'gemini/antigravity-cli/antigravity-oauth-token', `gemini/antigravity-cli/brain/${id}/../../x`,
      `gemini/antigravity-cli/conversations/other.db`]) {
      const forged = Buffer.from(JSON.stringify({ format: SESSION_FILES_FORMAT, session: id, files: { [relative]: Buffer.from('x').toString('base64') } }));
      expect(validSessionFilesExport('antigravity', forged, id), relative).toBe(false);
      fs.writeFileSync(path.join(root, 'forged.json'), forged);
      expect(run('import', path.join(root, 'home'), id, JSON.stringify(spec), path.join(root, 'forged.json')).status, relative).not.toBe(0);
    }
    expect(fs.existsSync(path.join(root, 'escape'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'home', 'gemini', 'antigravity-cli', 'antigravity-oauth-token'))).toBe(false);
    const good = Buffer.from(JSON.stringify({ format: SESSION_FILES_FORMAT, session: id, files: {
      [`gemini/antigravity-cli/conversations/${id}.db`]: 'AA==', [`gemini/antigravity-cli/brain/${id}/.system_generated/logs/transcript.jsonl`]: 'AA==' } }));
    expect(validSessionFilesExport('antigravity', good, id)).toBe(true);
    expect(fileSessions('antigravity') && fileSessions('kimi') && !fileSessions('opencode')).toBe(true);
  });
});

describe('what a sandbox receives of a plan login', () => {
  it('Kimi Code: its config and device, and the access token alone, never to be renewed there', () => {
    const home = temp();
    write(path.join(home, 'config.toml'), 'default_model = "kimi-code/kimi-for-coding"');
    write(path.join(home, 'device_id'), 'device');
    write(path.join(home, 'credentials', 'kimi-code.json'), JSON.stringify({ access_token: 'a', refresh_token: 'r', expires_at: 99, expires_in: 900 }));
    write(path.join(home, 'credentials', 'mcp', 'server-1.json'), '{"secret":"mcp"}');
    write(path.join(home, 'sessions', 'wd_x', 'session_1', 'state.json'), '{}');
    const files = sandboxLoginFiles('kimi', home);
    expect(files.map((file) => file.relative).sort()).toEqual(['config.toml', 'credentials/kimi-code.json', 'device_id']);
    const credential = files.find((file) => file.relative === 'credentials/kimi-code.json')!;
    expect(isControlPlaneAuth('kimi', credential.relative)).toBe(true);
    expect(JSON.parse(remoteAuthProjection('kimi', credential.relative, credential.content).toString()))
      .toEqual({ access_token: 'a', refresh_token: '', expires_at: 0, expires_in: 900 });
    expect(JSON.parse(kimiSandboxCredential(Buffer.from('{"access_token":"x"}')).toString())).toEqual({ access_token: 'x', refresh_token: '', expires_at: 0 });
  });

  it('Antigravity: the access token alone (its refresh token can reach Google Cloud)', () => {
    const home = temp();
    const stored = { token: { access_token: 'ya29.a', token_type: 'Bearer', refresh_token: '1//r', expiry: '2030-01-01T00:00:00Z' },
      auth_method: 'consumer', id_token_email: 'person@example.com' };
    write(path.join(home, ANTIGRAVITY_TOKEN_FILE), JSON.stringify(stored));
    const [file] = sandboxLoginFiles('antigravity', home);
    expect(file!.relative).toBe('gemini/antigravity-cli/antigravity-oauth-token');
    expect(isControlPlaneAuth('antigravity', file!.relative)).toBe(true);
    const projected = JSON.parse(remoteAuthProjection('antigravity', file!.relative, file!.content).toString());
    expect(projected).toEqual({ ...stored, token: { access_token: 'ya29.a', token_type: 'Bearer', expiry: '2030-01-01T00:00:00Z' } });
    expect(antigravitySandboxCredential(Buffer.from('not json')).toString()).toBe('not json');
  });
});

describe('renewing plan sign-ins on the host', () => {
  it('Kimi Code: due when a renewable token lapses within the margin', async () => {
    const home = temp();
    const now = Date.now();
    write(path.join(home, 'credentials', 'kimi-code.json'), JSON.stringify({ access_token: 'a', refresh_token: 'r', expires_at: Math.floor(now / 1000) + 600, expires_in: 3600 }));
    expect(staleKimiTokens(home, now)).toEqual(['kimi-code.json']);
    expect(staleKimiTokens(home, now, 5 * 60_000)).toEqual([]);
    const renewed: string[] = [];
    expect(await ensureKimiLoginFresh({ configHome: home, now, renew: async (at) => { renewed.push(at); } })).toBe(true);
    expect(renewed).toEqual([home]);
    // A projected (sandbox) token can never be renewed here.
    write(path.join(home, 'credentials', 'kimi-code.json'), JSON.stringify({ access_token: 'a', refresh_token: '', expires_at: 0 }));
    expect(staleKimiTokens(home, now)).toEqual([]);
  });

  it('Kimi Code: a sign-in Kimi refuses is a person’s to redo, not a retry', async () => {
    const home = temp();
    const fake = path.join(home, 'kimi');
    fs.writeFileSync(fake, '#!/bin/sh\necho "If the browser did not open, paste the URL above and enter code: ABCD-EFGH"\nsleep 30\n', { mode: 0o755 });
    process.env.KARMAX_KIMI_CMD = fake;
    try {
      await expect(runKimiRenewal(home, { timeoutMs: 10_000 })).rejects.toThrow(/Kimi Code refused the saved sign-in; sign in again/);
    } finally { delete process.env.KARMAX_KIMI_CMD; }
  });

  it('Antigravity: due when its access token lapses within the margin and a refresh token is kept', () => {
    const home = temp();
    const now = Date.now();
    const token = (expiry: number, refresh = '1//r') => write(path.join(home, ANTIGRAVITY_TOKEN_FILE),
      JSON.stringify({ token: { access_token: 'a', refresh_token: refresh, expiry: new Date(expiry).toISOString() }, auth_method: 'consumer' }));
    token(now + 10 * 60_000);
    expect(antigravityTokenStale(home, now)).toBe(true);
    token(now + 50 * 60_000);
    expect(antigravityTokenStale(home, now)).toBe(false);
    token(now + 60_000, '');
    expect(antigravityTokenStale(home, now)).toBe(false);
  });

  it('ChatGPT through OpenCode keeps the account its token names', () => {
    const jwt = (claims: object) => `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.y`;
    expect(chatGptAccountId(jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-1' } }))).toBe('acct-1');
    expect(chatGptAccountId(undefined, jwt({ chatgpt_account_id: 'acct-2' }))).toBe('acct-2');
    expect(chatGptAccountId('not-a-jwt')).toBeUndefined();
  });
});

describe('the Antigravity CLI is installed only as Google published it', () => {
  it('pins one build per platform with a sha512 from Google’s release manifest', () => {
    expect(ANTIGRAVITY_VERSION).toBe('1.5.20');
    for (const [name, build] of Object.entries(ANTIGRAVITY_BUILDS)) {
      expect(build.url, name).toMatch(new RegExp(`^https://storage\\.googleapis\\.com/antigravity-public/antigravity-cli/${ANTIGRAVITY_VERSION}-\\d+/`));
      expect(build.sha512, name).toMatch(/^[0-9a-f]{128}$/);
    }
    expect(antigravityBuild('linux', 'x64', false)?.name).toBe('linux-x64');
    expect(antigravityBuild('linux', 'arm64', true)?.name).toBe('linux-arm64-musl');
    expect(antigravityBuild('win32', 'x64', false)).toBeUndefined();
  });

  it('refuses a download whose checksum is not the published one, on the host', async () => {
    const home = temp();
    const fetcher = (async () => new Response('not the release')) as unknown as typeof fetch;
    await expect(ensureAntigravityCli({ home, fetch: fetcher })).rejects.toThrow(/does not match its published checksum/);
    expect(fs.existsSync(path.join(home, 'tools', 'antigravity', ANTIGRAVITY_VERSION))).toBe(false);
  });

  it('refuses one in a sandbox too, and installs nothing', () => {
    const root = temp();
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    // A download that is not the release.
    fs.writeFileSync(path.join(bin, 'curl'), '#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && { shift; echo tampered > "$1"; }; shift; done\n', { mode: 0o755 });
    const script = `${antigravityInstall({ handle: { root } } as any)}\necho "$bin"`;
    const result = spawnSync('sh', ['-c', script], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
    expect(result.status).toBe(REMOTE_CLI_UNAVAILABLE);
    expect(result.stderr).toMatch(/could not install the Antigravity CLI/);
    expect(fs.readdirSync(path.join(root, '.karmax-injection/agent/tools/antigravity'))).toEqual([]);
    // A copy already there (or baked into the template) is used as it is.
    const installed = path.join(root, '.karmax-injection/agent/tools/antigravity', ANTIGRAVITY_VERSION, 'antigravity');
    write(installed, '#!/bin/sh\necho 1.5.20\n');
    fs.chmodSync(installed, 0o755);
    const again = spawnSync('sh', ['-c', script], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
    expect(again.status).toBe(0);
    expect(again.stdout.trim()).toBe(installed);
  });
});

describe('signing in to the plans', () => {
  it('runs each vendor’s own sign-in, in the login’s home', () => {
    const home = '/homes/kimi-personal';
    expect(defaultLoginCommand('kimi', home, {})).toMatchObject({ args: ['login'], env: expect.objectContaining({ KIMI_CODE_HOME: home }) });
    const agy = defaultLoginCommand('antigravity', '/homes/antigravity-personal', {})!;
    expect(agy.args).toEqual(['acp', '--login', '--gemini-dir', '/homes/antigravity-personal/gemini']);
    expect(agy.env).toMatchObject({ AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', XDG_CONFIG_HOME: '/homes/antigravity-personal/config' });
    expect(defaultLoginCommand('opencode', '/h', { modelProvider: 'openai', authMethod: 'ChatGPT Pro/Plus (headless)' })!.args)
      .toEqual(['auth', 'login', '--provider', 'openai', '--method', 'ChatGPT Pro/Plus (headless)']);
  });

  it('reads both prompts: Kimi’s device code, Antigravity’s code to paste back', () => {
    expect(parseLoginPrompt('Opening browser for Kimi device login: https://www.kimi.com/code/authorize_device?user_code=ABCD-EFGH\n'
      + 'If the browser did not open, paste the URL above and enter code: ABCD-EFGH\nCode expires in 600s.'))
      .toEqual({ loginUrl: 'https://www.kimi.com/code/authorize_device?user_code=ABCD-EFGH', verificationCode: 'ABCD-EFGH' });
    expect(parseLoginPrompt('Open this link in a browser to log in with Google:\n\n  https://accounts.google.com/o/oauth2/auth?client_id=x&state=y\n\n'
      + 'Then paste the authorization code, or the full URL of the page you land on, and press Enter:'))
      .toEqual({ loginUrl: 'https://accounts.google.com/o/oauth2/auth?client_id=x&state=y', requiresCode: true });
  });

  it('authenticates a turn without any interactive step', () => {
    const methods = [{ id: 'oauth-personal', name: 'Google' }, { id: 'gemini-api-key', name: 'Key' }] as any;
    // A login's cached sign-in: no authenticate call (oauth-personal would open a browser sign-in).
    expect(acpAuthentication('antigravity', methods, {}, true)).toBeUndefined();
    expect(acpAuthentication('antigravity', methods, { GEMINI_API_KEY: 'k' }, false)?.id).toBe('gemini-api-key');
    expect(acpAuthentication('antigravity', methods, {}, false)).toBeNull();
    const kimi = [{ id: 'login', name: 'Login', type: 'terminal' }] as any;
    expect(acpAuthentication('kimi', kimi, {}, true)).toBeUndefined();
    expect(acpAuthentication('kimi', kimi, { KIMI_MODEL_API_KEY: 'k' }, false)).toBeUndefined();
    expect(acpAuthentication('kimi', kimi, {}, false)).toBeNull();
    expect(acpAuthentication('opencode', [], {}, false)).toBeUndefined();
  });
});

describe('a failed model call the harness reports as a finished turn', () => {
  it('Antigravity: its own last message', () => {
    expect(antigravityExecutorError('\n⚠ agent executor error: generating and executing: Error 429, Message: You exceeded your current quota, Status: RESOURCE_EXHAUSTED\n'))
      .toBe('generating and executing: Error 429, Message: You exceeded your current quota, Status: RESOURCE_EXHAUSTED');
    expect(antigravityExecutorError('⚠ failed to construct executor: plan model not specified')).toBe('plan model not specified');
    expect(antigravityExecutorError('Done. ⚠ agent executor error: mentioned in passing')).toBeUndefined();
    expect(antigravityExecutorError(undefined)).toBeUndefined();
  });

  it('Kimi Code: its session record of the turn', () => {
    expect(kimiTurnError(JSON.stringify({ type: 'turn.ended', turnId: 0, reason: 'failed', error: { code: 'provider.rate_limit',
      message: "You've reached your usage limit for this billing cycle.", details: { statusCode: 429 } } })))
      .toBe("You've reached your usage limit for this billing cycle. (provider.rate_limit, HTTP 429)");
    expect(kimiTurnError(JSON.stringify({ type: 'turn.ended', turnId: 1, reason: 'completed' }))).toBeUndefined();
    expect(kimiTurnError('not json')).toBeUndefined();
  });
});
