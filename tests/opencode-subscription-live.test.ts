import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AcpAdapter } from '../src/agent/acp.js';
import { prewarmRemoteAgentHome } from '../src/agent/remote-process.js';
import { DaytonaWorldProvider } from '../src/world/daytona.js';
import { E2BWorldProvider } from '../src/world/e2b.js';
import type { World } from '../src/world/types.js';
import { liveEnabled } from './helpers/live-gate.js';

/**
 * A subscription signed in through OpenCode (wiki features/remote-acp-agents §
 * Subscriptions), in real cloud worlds: the login's home as tavya keeps it,
 * renewed on this host, projected into the sandbox without its refresh token,
 * and a real turn on the plan that calls a control tool served here.
 *
 * Opt in with KARMAX_RUN_LIVE=1, E2B_API_KEY and/or DAYTONA_API_KEY, and one of:
 *  · KARMAX_LIVE_COPILOT_TOKEN — the GitHub token `opencode auth login` stores
 *    for GitHub Copilot (`refresh` of `github-copilot` in its auth.json). It
 *    never rotates, so a copy is safe to use. KARMAX_LIVE_COPILOT_MODEL picks
 *    the model (default github-copilot/gpt-5-mini).
 *  · KARMAX_LIVE_SUPERGROK_AUTH — the path of a SuperGrok test login's
 *    auth.json. Its refresh token is single-use: the test renews it and writes
 *    it back to that file, so never point it at a login anything else uses.
 *    KARMAX_LIVE_SUPERGROK_MODEL picks the model (default xai/grok-code-fast-1).
 * Each turn draws a little on the plan's allowance; each provider spends one
 * sandbox, deleted at the end.
 */
const subscriptions = [
  { name: 'GitHub Copilot', vendor: 'github-copilot', model: process.env.KARMAX_LIVE_COPILOT_MODEL ?? 'github-copilot/gpt-5-mini',
    auth: () => process.env.KARMAX_LIVE_COPILOT_TOKEN
      ? { 'github-copilot': { type: 'oauth', refresh: process.env.KARMAX_LIVE_COPILOT_TOKEN, access: process.env.KARMAX_LIVE_COPILOT_TOKEN, expires: 0 } }
      : undefined },
  { name: 'SuperGrok', vendor: 'xai', model: process.env.KARMAX_LIVE_SUPERGROK_MODEL ?? 'xai/grok-code-fast-1', source: process.env.KARMAX_LIVE_SUPERGROK_AUTH,
    auth: () => process.env.KARMAX_LIVE_SUPERGROK_AUTH ? JSON.parse(fs.readFileSync(process.env.KARMAX_LIVE_SUPERGROK_AUTH, 'utf8')) : undefined },
];
const providers = [
  { name: 'E2B', enabled: !!process.env.E2B_API_KEY, create: (taskId: string) => new E2BWorldProvider().create({ taskId, base: 'main' }) },
  { name: 'Daytona', enabled: !!process.env.DAYTONA_API_KEY, create: (taskId: string) => new DaytonaWorldProvider().create({ taskId, base: 'main',
    network: { unrestricted: true }, resources: { cpu: 2, memoryMb: 2048, gpu: 0 } }) },
];
const cases = subscriptions.flatMap((subscription) => providers.map((provider) => ({ ...provider, subscription, label: `${subscription.name} in ${provider.name}` })));

describe.each(cases)('$label', ({ name, enabled, create, subscription }) => {
  const live = liveEnabled() && enabled && !!subscription.auth();
  let world: World;
  let home: string;
  let previousHome: string | undefined;

  beforeAll(async () => {
    if (!live) return;
    previousHome = process.env.KARMAX_HOME;
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-live-subscription-'));
    process.env.KARMAX_HOME = home;
    world = await create(`live-${subscription.vendor}-${name.toLowerCase()}-${Date.now()}`);
  }, 600_000);

  afterAll(async () => {
    if (!live) return;
    await world?.destroy().catch(() => undefined);
    if (previousHome === undefined) delete process.env.KARMAX_HOME; else process.env.KARMAX_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  }, 300_000);

  it.skipIf(!live)('runs a turn on the plan in the sandbox and calls a control tool', async () => {
    const login = path.join(home, 'config-homes', `opencode-${subscription.vendor}`);
    const authFile = path.join(login, 'data', 'opencode', 'auth.json');
    fs.mkdirSync(path.dirname(authFile), { recursive: true });
    fs.writeFileSync(authFile, JSON.stringify(subscription.auth()), { mode: 0o600 });
    const marker = `LIVE-${subscription.vendor.toUpperCase()}-${Date.now().toString(36)}`;
    const reviews: any[] = [];
    const activities: any[] = [];
    prewarmRemoteAgentHome(world, 'opencode', login);
    try {
      const result = await new AcpAdapter('opencode').runTurn({
        profile: { id: 'live', name: 'Live', provider: 'opencode', model: subscription.model, role: 'do' },
        world,
        messages: [{ id: 'm', role: 'user', ts: Date.now(),
          text: `Call the tool karmax_control_create_review_info once, with caption "${marker}". Then reply with the single word DONE.` }],
        systemPrompt: 'You are a careful assistant. Follow the user exactly.',
        role: 'do',
        resolvedAuth: { configHome: login },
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
      // The sandbox's copy never holds a renewable SuperGrok token.
      const projected = JSON.parse(await world.readFile(`.karmax-injection/agent/opencode/${path.basename(path.dirname(
        (await world.exec('bash', ['-c', `ls -d ${world.handle.root}/.karmax-injection/agent/opencode/*/data`])).stdout.trim()))}/data/opencode/auth.json`));
      if (subscription.vendor === 'xai') expect(projected.xai.refresh).not.toBe(JSON.parse(fs.readFileSync(authFile, 'utf8')).xai.refresh);
    } finally {
      // A renewed SuperGrok token is the only one left: keep it for the next run.
      if (subscription.source) fs.writeFileSync(subscription.source, fs.readFileSync(authFile));
    }
  }, 900_000);
});
