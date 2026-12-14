import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FreehandAdapter } from '../src/agent/freehand.js';
import { validAcpExport } from '../src/agent/remote-acp.js';
import { readSessionCopy } from './helpers/session-copies.js';
import { prepareConnections } from '../src/mcp/connections/runtime.js';
import { E2BWorldProvider } from '../src/world/e2b.js';
import { DaytonaWorldProvider } from '../src/world/daytona.js';
import type { World } from '../src/world/types.js';
import { liveEnabled } from './helpers/live-gate.js';
import { apiKeyEnv } from '../src/agent/provider-registry.js';

/**
 * Freehand (freehand.ts) for real, on this machine and in cloud worlds: the
 * pinned Freehand installed by tavya (never by the agent), tavya's tools
 * reached from its one bash tool through `freehand mcp call` (a review, a
 * connected app's tool), the session kept on the host and continued after
 * the world lost it, a native fork, the session's size (AdapterTurn.context),
 * and in a cloud world an MCP server of the agent's Tools (the browser) with
 * the task's environment.
 *
 * Opt in with KARMAX_RUN_LIVE=1 and the model vendor's key (ANTHROPIC_API_KEY
 * for the default Claude Haiku 5.5; KARMAX_LIVE_FREEHAND_MODEL=openai/gpt-6.2-astra
 * with OPENAI_API_KEY); E2B_API_KEY and/or DAYTONA_API_KEY add cloud worlds.
 * About 0.10 USD of Haiku per world.
 */
const model = process.env.KARMAX_LIVE_FREEHAND_MODEL ?? 'anthropic/claude-haiku-5-5';
const modelKey = process.env[apiKeyEnv(model.split('/')[0]!)];
const worlds = [
  { name: 'local', enabled: true, create: async (taskId: string): Promise<World> => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `karmax-${taskId}-`));
    execFileSync('bash', ['-c', 'git init -q && git config user.email t@t && git config user.name t'], { cwd: root });
    return { handle: { id: taskId, root, kind: 'worktree' }, destroy: async () => fs.rmSync(root, { recursive: true, force: true }) } as unknown as World;
  } },
  { name: 'E2B', enabled: !!process.env.E2B_API_KEY, create: (taskId: string) => new E2BWorldProvider().create({ taskId, base: 'main' }) },
  { name: 'Daytona', enabled: !!process.env.DAYTONA_API_KEY, create: (taskId: string) => new DaytonaWorldProvider().create({ taskId, base: 'main',
    network: { unrestricted: true }, resources: { cpu: 2, memoryMb: 2048, gpu: 0 } }) },
];

describe.each(worlds)('Freehand in a live $name world', ({ name, enabled, create }) => {
  const live = liveEnabled() && enabled && !!modelKey;
  const remote = name !== 'local';
  let world: World;
  let home: string;
  let previousHome: string | undefined;
  let session: string;
  const marker = `FH-${name.toUpperCase()}-${Date.now().toString(36)}`;

  async function turn(text: string, opts: { session?: string; fork?: boolean; agent?: string; agentMcp?: any[];
    secretEnv?: Record<string, string>; reviews?: any[]; requests?: any[]; activities?: any[] } = {}) {
    let started: string | undefined;
    const result = await new FreehandAdapter().runTurn({
      profile: { id: 'live', name: 'Live', provider: 'freehand', model, effort: 'low', role: 'do' },
      world,
      messages: [{ id: 'm', role: 'user', text, ts: Date.now() }],
      systemPrompt: 'You are a careful assistant working for tavya. Follow the user exactly.',
      role: 'do',
      agent: opts.agent ?? `${world.handle.id}:do`,
      resolvedAuth: { apiKey: modelKey },
      extraEnv: { KARMAX_TOKEN: 'live-test-token' },
      ...(opts.session ? { session: opts.session } : {}),
      ...(opts.fork ? { fork: true } : {}),
      ...(opts.agentMcp ? { agentMcp: opts.agentMcp } : {}),
      ...(opts.secretEnv ? { secretEnv: opts.secretEnv } : {}),
    } as any, {
      taskId: world.handle.id, role: 'do',
      emit() {},
      emitActivity(activity: any) { opts.activities?.push(activity); },
      onSession(id: string) { started = id; },
      heartbeat() {},
      reportUsage() {},
      createReviewInfo(info: any) { opts.reviews?.push(info); },
      // A connected app's tool goes through tavya's API, as for every harness.
      async platformRequest(method: string, route: string, body: unknown) {
        opts.requests?.push({ method, route, body });
        return route.endsWith('/execute') ? { successful: true, data: { id: 'filter-1' } } : {};
      },
    } as any);
    return { result, session: started ?? result.session! };
  }

  beforeAll(async () => {
    if (!live) return;
    previousHome = process.env.KARMAX_HOME;
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-live-freehand-'));
    process.env.KARMAX_HOME = home;
    world = await create(`live-freehand-${name.toLowerCase()}-${Date.now()}`);
  }, 600_000);

  afterAll(async () => {
    if (!live) return;
    await world?.destroy().catch(() => undefined);
    if (previousHome === undefined) delete process.env.KARMAX_HOME; else process.env.KARMAX_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  }, 300_000);

  it.skipIf(!live)('calls tavya’s tools from bash (a review, a connected app) and reports reply, usage and context', async () => {
    const reviews: any[] = [];
    const requests: any[] = [];
    const activities: any[] = [];
    const { result, session: id } = await turn('Do exactly this, using tavya\'s tools: '
      + `1) call create_review_info once with caption "${marker}". `
      + '2) call execute_connection_tool once with connection_id "conn_live", tool "GMAIL_CREATE_FILTER" and arguments {"from": "news@example.com"}. '
      + 'Then reply with the single word DONE.', { reviews, requests, activities });
    session = id;
    if (!reviews.length) console.log(JSON.stringify(activities.slice(-30), null, 1));
    expect(result.termination.kind).toBe('success');
    expect(reviews.map((review) => review.caption)).toContain(marker);
    expect(requests.filter((request) => request.route === '/api/connections/conn_live/execute')).toHaveLength(1);
    expect(requests.find((request) => request.route.endsWith('/execute'))?.body).toMatchObject({ tool: 'GMAIL_CREATE_FILTER' });
    expect(result.output).toMatch(/DONE/);
    expect(result.usage?.outputTokens).toBeGreaterThan(0);
    expect(result.context?.tokens).toBeGreaterThan(1000);
    expect(activities.some((activity) => activity.title === 'karmax_control · create_review_info')).toBe(true);
    expect(validAcpExport(readSessionCopy('freehand', session)!, session, 'freehand')).toBe(true);
  }, 900_000);

  it.skipIf(!live)('continues the same session after the world lost it', async () => {
    expect(session).toBeTruthy();
    // A world restored from a checkpoint has no `.karmax-injection/`; a local home lost its session.
    const sessions = remote ? `${world.handle.root}/.karmax-injection/agent/freehand`
      : path.join(home, 'agent-homes', 'freehand', '*', 'sessions');
    if (remote) expect((await world.exec('bash', ['-c', `rm -rf ${sessions}`])).code).toBe(0);
    else execFileSync('bash', ['-c', `rm -rf ${sessions}`]);
    const { result, session: resumed } = await turn('What exact caption did you give the review a moment ago? Reply with only that text, no tools.', { session });
    expect(resumed).toBe(session);
    expect(result.output).toContain(marker);
  }, 900_000);

  it.skipIf(!live)('forks the session natively into another agent', async () => {
    const { result, session: forked } = await turn('Which caption did you give the review earlier? Reply with only that text, no tools.',
      { session, fork: true, agent: `${world.handle.id}-fork:do` });
    expect(forked).not.toBe(session);
    expect(result.output).toContain(marker);
  }, 900_000);

  it.skipIf(!live || !remote)('gives the agent its Tools’ MCP servers (the browser) and the work environment', async () => {
    const cleanups: Array<() => Promise<void>> = [];
    try {
      const agentMcp = await prepareConnections(undefined, world, ['browser:chrome-devtools'], 'live-project', 'live-task',
        (cleanup) => cleanups.push(cleanup));
      const title = `KX${Date.now().toString(36)}`;
      const secret = `work-${Date.now().toString(36)}`;
      const { result } = await turn('Do two things, then answer. 1) In bash run exactly: echo "$KX_LIVE_WORK" '
        + `2) With the chrome-devtools MCP server's new_page tool, open data:text/html,<title>${title}</title>hello and read the page title. `
        + 'Answer with one line: the echoed text, a space, then the page title.', { agentMcp, secretEnv: { KX_LIVE_WORK: secret } });
      expect(result.output).toContain(secret);
      expect(result.output).toContain(title);
    } finally { for (const cleanup of cleanups) await cleanup().catch(() => undefined); }
  }, 900_000);
});
