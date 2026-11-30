import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AcpAdapter } from '../src/agent/acp.js';
import { hostAcpSessionFile, validAcpExport } from '../src/agent/remote-acp.js';
import { remoteAcpHomeRelative } from '../src/agent/remote-process.js';
import { ANTIGRAVITY_VERSION } from '../src/agent/acp-packages.js';
import { SDK_CONTROL_TOOL_NAMES } from '../src/agent/tools.js';
import { ensureAntigravityCli } from '../src/agent/provider-cli.js';
import { acpModels } from '../src/agent/models.js';
import type { World } from '../src/world/types.js';
import { offlineNpmRegistry } from './helpers/offline-npm.js';
import { sandboxWorld } from './helpers/sandbox-world.js';
import { mockGemini, mockKimi, userTexts, type MockService } from './helpers/plan-mocks.js';
import { googleSignIn, opensslAvailable } from './helpers/google-signin.js';
import { ConfigHomeManager } from '../src/autonomy/config-homes.js';
import { LoginManager } from '../src/autonomy/login.js';
import { ensureAntigravityLoginFresh } from '../src/agent/antigravity-logins.js';
import { classifyProviderTurnError, SandboxProviderFailure } from '../src/agent/limits.js';
import { ANTIGRAVITY_TOKEN_FILE } from '../src/agent/provider-registry.js';

/**
 * Kimi Code and Antigravity in a cloud sandbox, end to end and offline: the
 * real CLIs (Kimi Code from npm, Antigravity's pinned build from Google), run
 * by tavya's real launcher, relay and control MCP child in a world shaped like
 * an E2B sandbox, against local stand-ins for the vendors' services. Only the
 * runtime bootstrap is answered (sandbox-world.ts).
 */

offlineNpmRegistry();
const require = createRequire(import.meta.url);
const KIMI_MAIN = path.join(path.dirname(require.resolve('@moonshot-ai/kimi-code/package.json')), 'dist', 'main.mjs');

let dir: string;
const worlds: World[] = [];
const saved = { ...process.env };

afterEach(async () => {
  for (const world of worlds.splice(0)) await world.destroy();
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

function setup() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-plan-harness-'));
  process.env.KARMAX_HOME = path.join(dir, 'karmax-home');
}

function sandbox(name: string) {
  const root = path.join(dir, name);
  fs.mkdirSync(root, { recursive: true });
  const world = sandboxWorld(root);
  worlds.push(world);
  return world;
}

async function turn(world: World, provider: 'kimi' | 'antigravity', opts: { session?: string; fork?: boolean; text?: string;
  model?: string; resolvedAuth: Record<string, unknown>; reviews?: any[]; activities?: any[]; agentMcp?: any[] }) {
  let session: string | undefined;
  const result = await new AcpAdapter(provider).runTurn({
    profile: { id: 'p', name: 'Agent', provider, model: opts.model, role: 'do' },
    world,
    messages: [{ id: 'm1', role: 'user', text: opts.text ?? 'make it work', ts: 0 }],
    systemPrompt: 'Work carefully.',
    role: 'do',
    resolvedAuth: opts.resolvedAuth,
    extraEnv: { KARMAX_TOKEN: 'scoped-token' },
    ...(opts.agentMcp ? { agentMcp: opts.agentMcp } : {}),
    ...(opts.session ? { session: opts.session } : {}),
    ...(opts.fork ? { fork: true } : {}),
  } as any, {
    emit() {},
    emitActivity(activity: any) { opts.activities?.push(activity); },
    onSession(id: string) { session = id; },
    createReviewInfo(info: any) { opts.reviews?.push(info); },
  } as any);
  return { result, session: session! };
}

describe('remote Kimi Code (the Kimi Code plan’s own CLI)', () => {
  let kimi: MockService;
  let exhausted = false;
  beforeAll(async () => { kimi = await mockKimi({ quota: () => exhausted }); });
  afterAll(async () => { await kimi.close(); });

  /** A Kimi Code login, signed in by Kimi Code itself against the stand-in. */
  async function signIn(home: string) {
    // Async: the stand-in answers from this process.
    const signed = await new Promise<{ status: number | null; output: string }>((resolve) => {
      const child = spawn(process.execPath, [KIMI_MAIN, 'login'], { env: { ...process.env, KIMI_CODE_HOME: home,
        KIMI_CODE_OAUTH_HOST: kimi.url, KIMI_CODE_BASE_URL: `${kimi.url}/coding/v1`, KIMI_CODE_NO_AUTO_UPDATE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      child.stdout.on('data', (chunk) => { output += chunk; });
      child.stderr.on('data', (chunk) => { output += chunk; });
      child.on('exit', (status) => resolve({ status, output }));
    });
    expect(signed.status, signed.output).toBe(0);
    const [name] = fs.readdirSync(path.join(home, 'credentials')).filter((file) => file.endsWith('.json'));
    return path.join(home, 'credentials', name!);
  }

  function kimiPackage() {
    // npx installs the CLI the launcher resolves; a local package that runs
    // the real Kimi Code keeps the test off the registry.
    const pkg = path.join(dir, 'kimi-code-package');
    fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'kimi-code-local', version: '0.0.0', type: 'module', bin: { kimi: 'bin/kimi.mjs' } }));
    fs.writeFileSync(path.join(pkg, 'bin', 'kimi.mjs'), `#!/usr/bin/env node\nawait import(${JSON.stringify(KIMI_MAIN)});\n`, { mode: 0o755 });
    process.env.KARMAX_REMOTE_KIMI_PACKAGE = pkg;
    process.env.KIMI_CODE_OAUTH_HOST = kimi.url;
    process.env.KIMI_CODE_BASE_URL = `${kimi.url}/coding/v1`;
    process.env.KARMAX_KIMI_CMD = KIMI_MAIN;
  }

  it('renews on the host with Kimi Code, gives the sandbox the access token only, serves the control tools, and keeps the session', async () => {
    setup();
    kimiPackage();
    const login = path.join(dir, 'config-homes', 'kimi-personal');
    const credentialFile = await signIn(login);
    // Ten minutes left: inside Kimi Code's own refresh window and below the 20 a turn needs.
    const signedIn = JSON.parse(fs.readFileSync(credentialFile, 'utf8'));
    fs.writeFileSync(credentialFile, JSON.stringify({ ...signedIn, expires_at: Math.floor(Date.now() / 1000) + 600 }));
    const grantsBefore = kimi.grants.length;

    const first = sandbox('first');
    const reviews: any[] = [];
    const activities: any[] = [];
    const { result, session } = await turn(first, 'kimi', { resolvedAuth: { configHome: login }, reviews, activities, text: 'first prompt' });
    expect(result.termination).toEqual({ kind: 'success', status: 'end_turn' });
    expect(result.output).toContain('Kimi done.');
    // Renewed on the host, by Kimi Code, before the turn.
    expect(kimi.grants.slice(grantsBefore)).toEqual(['refresh_token']);
    expect(activities.map((activity) => `${activity.id}:${activity.phase}`)).toContain('kimi-credential-preflight:completed');
    const renewed = JSON.parse(fs.readFileSync(credentialFile, 'utf8'));
    expect(renewed.refresh_token).not.toBe(signedIn.refresh_token);
    // The sandbox holds the access token alone, which its Kimi Code never tries to renew.
    const remoteHome = path.join(first.handle.root, remoteAcpHomeRelative('kimi', login));
    const sandboxToken = JSON.parse(fs.readFileSync(path.join(remoteHome, 'credentials', path.basename(credentialFile)), 'utf8'));
    expect(sandboxToken).toMatchObject({ access_token: renewed.access_token, refresh_token: '', expires_at: 0 });
    expect(fs.existsSync(path.join(remoteHome, 'config.toml'))).toBe(true);
    // The model called tavya's control tool through the sandbox relay, and this activity answered it.
    expect(reviews).toEqual([expect.objectContaining({ caption: 'from Kimi Code in the sandbox' })]);
    // The model ran on the renewed token.
    expect(kimi.modelCalls.at(-1).messages.length).toBeGreaterThan(0);
    // The session's files are on the host.
    const stored = fs.readFileSync(hostAcpSessionFile('kimi', session));
    expect(validAcpExport(stored, session, 'kimi')).toBe(true);

    // A new sandbox (a restored world, a retry elsewhere) continues the same session.
    const second = sandbox('second');
    const resumed = await turn(second, 'kimi', { resolvedAuth: { configHome: login }, session, text: 'second prompt' });
    expect(resumed.result.termination).toEqual({ kind: 'success', status: 'end_turn' });
    expect(resumed.session).toBe(session);
    expect(userTexts(kimi.modelCalls.at(-1))).toMatch(/first prompt[\s\S]*second prompt/);

    // A fork into a third sandbox: Kimi Code's native fork, from the imported session.
    const third = sandbox('third');
    const forked = await turn(third, 'kimi', { resolvedAuth: { configHome: login }, session, fork: true, text: 'forked prompt' });
    expect(forked.result.termination).toEqual({ kind: 'success', status: 'end_turn' });
    expect(forked.session).not.toBe(session);
    const forkedCall = kimi.modelCalls.at(-1);
    expect(userTexts(forkedCall)).toMatch(/first prompt[\s\S]*second prompt[\s\S]*forked prompt/);
    expect(validAcpExport(fs.readFileSync(hostAcpSessionFile('kimi', forked.session)), forked.session, 'kimi')).toBe(true);
  }, 240_000);

  it('lists a Kimi Code login’s models as Kimi Code reports them, leaving no session behind', async () => {
    setup();
    kimiPackage();
    const home = path.join(dir, 'config-homes', 'kimi-models');
    await signIn(home);
    const models = await acpModels('kimi', home, 30_000);
    expect(models.map((model) => model.id)).toEqual(['kimi-for-coding']);
    const sessions = path.join(home, 'sessions');
    const left = fs.existsSync(sessions) ? fs.readdirSync(sessions).filter((name) => !name.startsWith('.'))
      .flatMap((workspace) => fs.readdirSync(path.join(sessions, workspace))) : [];
    expect(left).toEqual([]);
  }, 120_000);

  it('parks on the plan’s usage limit: the provider’s failure, classified as quota', async () => {
    setup();
    kimiPackage();
    process.env.KARMAX_KIMI_BASE_URL = `${kimi.url}/coding/v1`;
    // Kimi Code's own retries of a refused call (minutes of backoff) are not under test.
    process.env.KIMI_LOOP_MAX_ATTEMPTS_PER_STEP = '1';
    exhausted = true;
    try {
      const error: any = await turn(sandbox('quota'), 'kimi', { resolvedAuth: { apiKey: 'sk-kimi-plan-key' }, model: 'kimi-for-coding' }).catch((caught) => caught);
      expect(error).toBeInstanceOf(SandboxProviderFailure);
      expect(classifyProviderTurnError(error.failure, 'kimi').classification).toMatchObject({ limited: true, kind: 'quota' });
    } finally { exhausted = false; }
  }, 120_000);

  it('runs on a Kimi Code plan key through its documented KIMI_MODEL_* channel', async () => {
    setup();
    kimiPackage();
    process.env.KARMAX_KIMI_BASE_URL = `${kimi.url}/coding/v1`;
    const { result } = await turn(sandbox('key'), 'kimi', { resolvedAuth: { apiKey: 'sk-kimi-plan-key' }, model: 'kimi-for-coding', text: 'key prompt' });
    expect(result.termination).toEqual({ kind: 'success', status: 'end_turn' });
    expect(userTexts(kimi.modelCalls.at(-1))).toContain('key prompt');
  }, 120_000);
});

/** A stdio MCP server like a task's own (the browser):
 * 30 tools, about 21 KB, the size of chrome-devtools-mcp's 29 (20 KB). */
const BUSY_MCP_SERVER = `import readline from 'node:readline';
const tools = Array.from({ length: 30 }, (_, i) => ({ name: 'busy_' + i, description: 'Does busy thing ' + i + '. ' + 'x'.repeat(560),
  inputSchema: { type: 'object', properties: { target: { type: 'string', description: 'What to work on.' } } } }));
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'busy', version: '1' } }
    : method === 'tools/list' ? { tools } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
});
process.stdin.on('end', () => process.exit(0));
`;

/** Why an Antigravity turn had no tavya tools, when it had none: the MCP lines
 * of agy's own log and the tools each model call carried. */
function antigravityToolTrail(root: string, calls: any[]): string {
  const logs = path.join(root, remoteAcpHomeRelative('antigravity'), 'gemini', 'antigravity-cli', 'log');
  const lines = fs.existsSync(logs) ? fs.readdirSync(logs).flatMap((name) => fs.readFileSync(path.join(logs, name), 'utf8').split('\n'))
    .filter((line) => /mcp|tool|karmax_control/i.test(line)).slice(-40) : ['(no agy log)'];
  const offered = calls.map((call) => (call.tools ?? []).flatMap((tool: any) => tool.functionDeclarations ?? [])
    .filter((fn: any) => String(fn.name).startsWith('mcp_')).length);
  const names = calls.flatMap((call) => (call.tools ?? []).flatMap((tool: any) => tool.functionDeclarations ?? []))
    .map((fn: any) => String(fn.name)).filter((name: string) => name.startsWith('mcp_'));
  return `agy offered tavya tools per model call: ${JSON.stringify(offered)}; ${JSON.stringify([...new Set(names)].sort())}\n${lines.join('\n')}`;
}

describe('remote Antigravity (Google’s agy CLI)', () => {
  let gemini: MockService;
  let agy: string | undefined;
  let exhausted = false;
  const cache = path.join(os.homedir(), '.cache', 'karmax-tests');
  beforeAll(async () => {
    gemini = await mockGemini({ quota: () => exhausted });
    // Google's pinned build (100 MB, sha512-checked), fetched once per machine.
    agy = await ensureAntigravityCli({ home: cache });
  }, 300_000);
  afterAll(async () => { await gemini.close(); });

  /** The sandbox's copy of the CLI, as the launcher's install step would leave it. */
  function preinstall(world: World) {
    const target = path.join(world.handle.root, '.karmax-injection/agent/tools/antigravity', ANTIGRAVITY_VERSION);
    fs.mkdirSync(target, { recursive: true });
    fs.symlinkSync(agy!, path.join(target, 'antigravity'));
    return world;
  }

  it('runs on a Gemini API key, serves the control tools, keeps the session for a new sandbox, and forks by replay', async () => {
    setup();
    process.env.GOOGLE_GEMINI_BASE_URL = gemini.url;
    const auth = { apiKey: 'gemini-test-key' };
    const reviews: any[] = [];
    const first = preinstall(sandbox('first'));
    const { result, session } = await turn(first, 'antigravity', { resolvedAuth: auth, reviews, model: 'gemini-4-hydrogen', text: 'first prompt' });
    expect(result.termination).toEqual({ kind: 'success', status: 'end_turn' });
    expect(result.output).toContain('Antigravity done.');
    expect(reviews, antigravityToolTrail(first.handle.root, gemini.modelCalls)).toEqual([expect.objectContaining({ caption: 'from Antigravity in the sandbox' })]);
    // Its own files stayed in its home: nothing in the world's user home.
    const remoteHome = path.join(first.handle.root, remoteAcpHomeRelative('antigravity'));
    expect(fs.existsSync(path.join(remoteHome, 'gemini', 'antigravity-cli', 'conversations', `${session}.db`))).toBe(true);
    expect(validAcpExport(fs.readFileSync(hostAcpSessionFile('antigravity', session)), session, 'antigravity')).toBe(true);

    const second = preinstall(sandbox('second'));
    const resumed = await turn(second, 'antigravity', { resolvedAuth: auth, session, text: 'second prompt' });
    expect(resumed.result.termination).toEqual({ kind: 'success', status: 'end_turn' });
    expect(resumed.session).toBe(session);
    const history = gemini.modelCalls.filter((call) => userTexts(call).includes('second prompt')).at(-1);
    expect(userTexts(history)).toMatch(/first prompt[\s\S]*second prompt/);

    // No native fork: a new session that starts with the whole conversation.
    const activities: any[] = [];
    const forked = await turn(preinstall(sandbox('third')), 'antigravity', { resolvedAuth: auth, session, fork: true, text: 'forked prompt', activities });
    expect(forked.result.termination).toEqual({ kind: 'success', status: 'end_turn' });
    expect(forked.session).not.toBe(session);
    expect(activities.map((activity) => activity.id)).toContain('acp-session-fork-replay');
  }, 240_000);

  // Antigravity caps the tool declarations it sends a model and, past the cap,
  // drops the largest tools of any server: with all of tavya's tools a task's
  // own MCP server cost the model `create_review_info`, `pause` and the like.
  it('keeps every turn-local control when the task brings an MCP server of its own', async () => {
    setup();
    process.env.GOOGLE_GEMINI_BASE_URL = gemini.url;
    const server = path.join(dir, 'busy-mcp.mjs');
    fs.writeFileSync(server, BUSY_MCP_SERVER);
    const reviews: any[] = [];
    const calls = gemini.modelCalls.length;
    const world = preinstall(sandbox('busy'));
    const { result } = await turn(world, 'antigravity', { resolvedAuth: { apiKey: 'gemini-test-key' }, reviews,
      agentMcp: [{ name: 'busy', command: process.execPath, args: [server] }] });
    expect(result.termination).toEqual({ kind: 'success', status: 'end_turn' });
    const offered = new Set(gemini.modelCalls.slice(calls).flatMap((call) => (call.tools ?? []).flatMap((tool: any) => tool.functionDeclarations ?? []))
      .map((fn: any) => String(fn.name)));
    expect([...offered].filter((name) => name.startsWith('mcp_busy_')).length, 'the task server’s tools reach the model').toBe(30);
    const missing = [...SDK_CONTROL_TOOL_NAMES].filter((name) => !offered.has(`mcp_karmax_control_${name}`));
    expect(missing, antigravityToolTrail(world.handle.root, gemini.modelCalls.slice(calls))).toEqual([]);
    expect(reviews).toEqual([expect.objectContaining({ caption: 'from Antigravity in the sandbox' })]);
  }, 240_000);

  it('parks on the plan’s quota, which Antigravity reports as a message of its own', async () => {
    setup();
    Object.assign(process.env, { GOOGLE_GEMINI_BASE_URL: gemini.url, AGY_CLI_MODEL_API_MAX_RETRIES: '0' });
    exhausted = true;
    try {
      const error = await turn(preinstall(sandbox('quota')), 'antigravity', { resolvedAuth: { apiKey: 'gemini-test-key' } }).catch((caught) => caught);
      expect(error).toBeInstanceOf(SandboxProviderFailure);
      expect(error.message).toMatch(/429/);
      expect(classifyProviderTurnError(error.failure, 'antigravity').classification).toMatchObject({ limited: true, kind: 'quota' });
    } finally { exhausted = false; }
  }, 120_000);

  it.skipIf(!opensslAvailable())('signs in with Antigravity’s own terminal sign-in, renews with Antigravity itself, and gives a sandbox the access token only', async () => {
    setup();
    const google = await googleSignIn();
    try {
      Object.assign(process.env, google.env, { KARMAX_ANTIGRAVITY_CMD: agy });
      const homes = new ConfigHomeManager(path.join(dir, 'config-homes'));
      const login = new LoginManager(homes);
      // The sign-in tavya shows: Google's URL, then a code to paste back.
      const started = await login.connect('antigravity', 'personal');
      expect(started).toMatchObject({ status: 'awaiting_oauth', requiresCode: true });
      expect(started.loginUrl).toMatch(/^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?/);
      const state = new URL(started.loginUrl!).searchParams.get('state');
      const done = await login.submitAuthorizationCode('antigravity', 'personal', `https://antigravity.google/oauth-callback?code=test-code&state=${state}`);
      expect(done.status).toBe('logged_in');
      const home = started.configHome;
      const token = () => JSON.parse(fs.readFileSync(path.join(home, ANTIGRAVITY_TOKEN_FILE), 'utf8'));
      // In a file of the home, not an OS keyring.
      expect(token()).toMatchObject({ token: { access_token: 'ya29.test-access-1', refresh_token: '1//test-refresh' }, auth_method: 'consumer' });
      expect(google.requests.filter((request) => request.grant).map((request) => request.grant)).toEqual(['authorization_code']);

      // Ten minutes left: the host has Antigravity renew it (its own client, its own request).
      fs.writeFileSync(path.join(home, ANTIGRAVITY_TOKEN_FILE), JSON.stringify({ ...token(),
        token: { ...token().token, expiry: new Date(Date.now() + 10 * 60_000).toISOString() } }));
      expect(await ensureAntigravityLoginFresh({ configHome: home })).toBe(true);
      expect(google.requests.filter((request) => request.grant).map((request) => request.grant)).toEqual(['authorization_code', 'refresh_token']);
      expect(token().token).toMatchObject({ access_token: 'ya29.test-access-2', refresh_token: '1//test-refresh' });
      expect(Date.parse(token().token.expiry)).toBeGreaterThan(Date.now() + 50 * 60_000);
      expect(await ensureAntigravityLoginFresh({ configHome: home })).toBe(false);

      // A turn on the login: the sandbox holds the access token alone, and
      // Antigravity there signs its requests with it and asks for no other.
      const world = preinstall(sandbox('login'));
      const seen = google.requests.length;
      await turn(world, 'antigravity', { resolvedAuth: { configHome: home }, text: 'plan prompt' }).catch(() => undefined);
      const sandboxToken = JSON.parse(fs.readFileSync(path.join(world.handle.root, remoteAcpHomeRelative('antigravity', home), ANTIGRAVITY_TOKEN_FILE), 'utf8'));
      expect(sandboxToken.token.access_token).toBe('ya29.test-access-2');
      expect(sandboxToken.token).not.toHaveProperty('refresh_token');
      const during = google.requests.slice(seen);
      expect(during.some((request) => request.bearer === 'ya29.test-access-2')).toBe(true);
      expect(during.filter((request) => request.grant)).toEqual([]);
    } finally { await google.close(); }
  }, 240_000);
});
