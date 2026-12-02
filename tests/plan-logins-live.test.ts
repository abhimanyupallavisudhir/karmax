import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AcpAdapter } from '../src/agent/acp.js';
import { prewarmRemoteAgentHome } from '../src/agent/remote-process.js';
import { ANTIGRAVITY_VERSION, KIMI_CODE_VERSION } from '../src/agent/acp-packages.js';
import { DaytonaWorldProvider } from '../src/world/daytona.js';
import { E2BWorldProvider } from '../src/world/e2b.js';
import type { Provider } from '../src/domain/types.js';
import type { World } from '../src/world/types.js';
import { liveEnabled } from './helpers/live-gate.js';

/**
 * The plans built behind the operator's switches (docs/agent-providers.md §
 * Plan sign-ins behind switches), each in real cloud worlds: a real turn on
 * the plan that calls a control tool served by this process. The switches
 * govern the gateway and credential selection, not the adapter, so these run
 * whatever they are set to.
 *
 * Opt in with KARMAX_RUN_LIVE=1, E2B_API_KEY and/or DAYTONA_API_KEY, and any of:
 *  · KARMAX_LIVE_ANTIGRAVITY_HOME — a directory holding a test Antigravity
 *    sign-in made with file token storage (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1
 *    agy acp --login --gemini-dir <dir>/gemini`); a Google AI Pro/Ultra or free
 *    account. And/or GEMINI_API_KEY for its key path.
 *    KARMAX_LIVE_ANTIGRAVITY_MODEL picks the model (default gemini-3.8-flash).
 *  · KARMAX_LIVE_KIMI_HOME — a KIMI_CODE_HOME holding a test Kimi Code plan
 *    sign-in (`KIMI_CODE_HOME=<dir> kimi login`). Its refresh token is
 *    single-use: the test renews it and writes it back, so never point it at a
 *    login anything else uses. And/or KARMAX_LIVE_KIMI_KEY, a Kimi Code plan key.
 *  · KARMAX_LIVE_CHATGPT_OPENCODE_AUTH — the auth.json of a test ChatGPT login
 *    made with `opencode auth login --provider openai --method "ChatGPT
 *    Pro/Plus (headless)"`; single-use refresh token, written back likewise.
 *    KARMAX_LIVE_CHATGPT_MODEL picks the model (default openai/gpt-5.5).
 *  · KARMAX_LIVE_QWEN_CODING_PLAN_KEY — an Alibaba Cloud Coding Plan key
 *    (sk-sp-…); KARMAX_LIVE_QWEN_CODING_PLAN_CN=1 for a mainland China plan.
 *    KARMAX_LIVE_QWEN_MODEL picks the model (default qwen3-coder-next).
 * Each turn draws a little on the plan; each case spends one sandbox, deleted
 * at the end.
 */
interface Plan {
  name: string;
  provider: Provider;
  model?: string;
  /** Files of the login's home, relative to it; written back after the turn when `source` is given. */
  home?: () => { files: Record<string, Buffer>; source?: string } | undefined;
  apiKey?: string;
}

function homeFiles(source: string | undefined, keep: (relative: string) => boolean) {
  if (!source || !fs.existsSync(source)) return undefined;
  const files: Record<string, Buffer> = {};
  const walk = (relative: string) => {
    const full = path.join(source, relative);
    if (fs.lstatSync(full).isDirectory()) { for (const name of fs.readdirSync(full)) walk(path.join(relative, name)); return; }
    if (keep(relative)) files[relative] = fs.readFileSync(full);
  };
  walk('');
  return { files, source };
}

const chatGpt = process.env.KARMAX_LIVE_CHATGPT_OPENCODE_AUTH;
const qwenProvider = process.env.KARMAX_LIVE_QWEN_CODING_PLAN_CN === '1' ? 'alibaba-coding-plan-cn' : 'alibaba-coding-plan';
const plans: Plan[] = [
  { name: 'Antigravity sign-in', provider: 'antigravity', model: process.env.KARMAX_LIVE_ANTIGRAVITY_MODEL ?? 'gemini-3.8-flash',
    home: () => homeFiles(process.env.KARMAX_LIVE_ANTIGRAVITY_HOME, (relative) =>
      relative === path.join('gemini', 'antigravity-cli', 'antigravity-oauth-token') || relative.startsWith(path.join('config', 'antigravity'))) },
  { name: 'Antigravity key', provider: 'antigravity', model: process.env.KARMAX_LIVE_ANTIGRAVITY_MODEL ?? 'gemini-3.8-flash', apiKey: process.env.GEMINI_API_KEY },
  { name: 'Kimi Code sign-in', provider: 'kimi',
    home: () => homeFiles(process.env.KARMAX_LIVE_KIMI_HOME, (relative) =>
      relative === 'config.toml' || relative === 'device_id' || /^credentials\/[^/]+\.json$/.test(relative.split(path.sep).join('/'))) },
  { name: 'Kimi Code key', provider: 'kimi', model: 'kimi-for-coding', apiKey: process.env.KARMAX_LIVE_KIMI_KEY },
  { name: 'ChatGPT through OpenCode', provider: 'opencode', model: process.env.KARMAX_LIVE_CHATGPT_MODEL ?? 'openai/gpt-5.5',
    home: () => chatGpt && fs.existsSync(chatGpt) ? { files: { [path.join('data', 'opencode', 'auth.json')]: fs.readFileSync(chatGpt) } } : undefined },
  { name: 'Qwen Coding Plan', provider: 'opencode', model: `${qwenProvider}/${process.env.KARMAX_LIVE_QWEN_MODEL ?? 'qwen3-coder-next'}`,
    apiKey: process.env.KARMAX_LIVE_QWEN_CODING_PLAN_KEY },
];
const providers = [
  { name: 'E2B', enabled: !!process.env.E2B_API_KEY, create: (taskId: string) => new E2BWorldProvider().create({ taskId, base: 'main' }) },
  { name: 'Daytona', enabled: !!process.env.DAYTONA_API_KEY, create: (taskId: string) => new DaytonaWorldProvider().create({ taskId, base: 'main',
    network: { unrestricted: true }, resources: { cpu: 2, memoryMb: 2048, gpu: 0 } }) },
];
const cases = plans.flatMap((plan) => providers.map((provider) => ({ ...provider, plan, label: `${plan.name} in ${provider.name}` })));

describe.each(cases)('$label', ({ name, enabled, create, plan }) => {
  const credential = plan.apiKey ? { apiKey: plan.apiKey } : plan.home?.();
  const live = liveEnabled() && enabled && !!credential;
  let world: World;
  let home: string;
  let previousHome: string | undefined;

  beforeAll(async () => {
    if (!live) return;
    previousHome = process.env.KARMAX_HOME;
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-live-plan-'));
    process.env.KARMAX_HOME = home;
    world = await create(`live-${plan.provider}-${name.toLowerCase()}-${Date.now()}`);
  }, 600_000);

  afterAll(async () => {
    if (!live) return;
    await world?.destroy().catch(() => undefined);
    if (previousHome === undefined) delete process.env.KARMAX_HOME; else process.env.KARMAX_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  }, 300_000);

  it.skipIf(!live)('runs a turn on the plan in the sandbox and calls a control tool', async () => {
    const login = path.join(home, 'config-homes', `${plan.provider}-live`);
    const files = credential && 'files' in credential ? credential.files : {};
    for (const [relative, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(login, relative)), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(login, relative), content, { mode: 0o600 });
    }
    const resolvedAuth = credential && 'apiKey' in credential ? { apiKey: credential.apiKey } : { configHome: login };
    const marker = `LIVE-${plan.provider.toUpperCase()}-${Date.now().toString(36)}`;
    const reviews: any[] = [];
    const activities: any[] = [];
    prewarmRemoteAgentHome(world, plan.provider, 'configHome' in resolvedAuth ? login : undefined);
    try {
      const result = await new AcpAdapter(plan.provider as 'opencode' | 'kimi' | 'antigravity').runTurn({
        profile: { id: 'live', name: 'Live', provider: plan.provider, ...(plan.model ? { model: plan.model } : {}), role: 'do' },
        world,
        messages: [{ id: 'm', role: 'user', ts: Date.now(),
          text: `Call the create_review_info tool of the karmax_control MCP server once, with caption "${marker}". Then reply with the single word DONE.` }],
        systemPrompt: 'You are a careful assistant. Follow the user exactly.',
        role: 'do',
        resolvedAuth,
        extraEnv: { KARMAX_TOKEN: 'live-test-token' },
      } as any, {
        emit() {},
        emitActivity(activity: any) { activities.push(activity); },
        onSession() {},
        heartbeat() {},
        createReviewInfo(info: any) { reviews.push(info); },
      } as any);
      if (!reviews.length) console.log(JSON.stringify({ output: result.output, activities: activities.slice(-20) }, null, 1));
      expect(result.termination).toEqual({ kind: 'success', status: 'end_turn' });
      expect(reviews.map((review) => review.caption)).toContain(marker);
    } finally {
      // A renewed single-use token is the only one left: keep it for the next run.
      const source = credential && 'source' in credential ? credential.source : undefined;
      if (source) for (const relative of Object.keys(files))
        if (fs.existsSync(path.join(login, relative))) fs.copyFileSync(path.join(login, relative), path.join(source, relative));
      if (plan.name === 'ChatGPT through OpenCode' && chatGpt) fs.copyFileSync(path.join(login, 'data', 'opencode', 'auth.json'), chatGpt);
    }
  }, 900_000);
});

/**
 * No plan account needed: each new harness's CLI installs and starts in a real
 * sandbox exactly as a turn launches it (the bootstrap, Antigravity's verified
 * download from Google, Kimi Code through npx's cache, the relay, ACP
 * `initialize`), and stops where it asks for a sign-in. With an empty login home
 * both answer `session/new` with "Authentication required" (agy 1.5.20, kimi
 * 2.8.1). A failure to fetch or run the CLI fails this instead (e.g. Daytona's
 * Tier 1–2 network not reaching storage.googleapis.com).
 */
describe.each(providers)('the new harnesses start in $name up to their sign-in', ({ name, enabled, create }) => {
  const live = liveEnabled() && enabled;
  it.skipIf(!live).each(['antigravity', 'kimi'] as const)('%s', async (harness) => {
    const previousHome = process.env.KARMAX_HOME;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-live-cli-'));
    process.env.KARMAX_HOME = home;
    const login = path.join(home, 'config-homes', `${harness}-empty`);
    fs.mkdirSync(login, { recursive: true, mode: 0o700 });
    const activities: any[] = [];
    let world: World | undefined;
    const started = Date.now();
    try {
      world = await create(`live-cli-${harness}-${name.toLowerCase()}-${Date.now()}`);
      const failure = await new AcpAdapter(harness).runTurn({
        profile: { id: 'live', name: 'Live', provider: harness, role: 'do' },
        world,
        messages: [{ id: 'm', role: 'user', ts: Date.now(), text: 'Reply with DONE.' }],
        systemPrompt: 'You are a careful assistant.',
        role: 'do',
        resolvedAuth: { configHome: login },
        extraEnv: { KARMAX_TOKEN: 'live-test-token' },
      } as any, {
        emit() {}, emitActivity(activity: any) { activities.push(activity); }, onSession() {}, heartbeat() {}, createReviewInfo() {},
      } as any).then(() => undefined, (error: unknown) => error as Error);
      // The CLI the launcher resolved, run once more: the pinned version, in this sandbox.
      const version = await world.exec('sh', ['-c', `for f in ${path.posix.join(world.handle.root, '.karmax-injection', 'agent', harness)}/*/karmax-agent-bin; `
        + 'do "$(cat "$f")" --version; done'], {});
      console.log(JSON.stringify({ provider: name, harness, seconds: Math.round((Date.now() - started) / 1000),
        error: failure?.message?.slice(0, 600), version: version.stdout?.trim(), activities: activities.slice(-8).map((a) => a.title) }, null, 1));
      expect(failure?.message).toMatch(/Authentication required|interactive login/i);
      expect(failure?.message).not.toMatch(/could not install|does not run|no build for this machine/i);
      expect(version.stdout).toContain(harness === 'antigravity' ? ANTIGRAVITY_VERSION : KIMI_CODE_VERSION);
    } finally {
      await world?.destroy().catch(() => undefined);
      if (previousHome === undefined) delete process.env.KARMAX_HOME; else process.env.KARMAX_HOME = previousHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 900_000);
});
