import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigHomeManager } from '../src/autonomy/config-homes.js';
import { claudeHomeHoldsSession } from '../src/agent/remote-process.js';
import { claudeCwdSlug } from '../src/agent/fork.js';
import { recordMeter } from '../src/activities/long-running.js';

/**
 * A Claude Code session is a transcript in the home of the login that made it
 * (#1281). tavya-error e3bd1d135d18dce3 (2026-12-09, task_mxglw5g8f596e6ce19):
 * a turn on one login stopped on a provider outage (`turn-stopped:`), the
 * workflow's wait ended in a turn leased another login, and that turn resumed
 * the stopped session there without carrying it: Claude Code answered "No
 * conversation found with session ID", and the task stopped for a person.
 *
 * Now a stopped turn records its login's home, so its continuation carries the
 * transcript like any other move between logins; and a turn never hands
 * Claude Code a session its login's home lacks: it starts a fresh one with the
 * conversation, and says so.
 */
describe('a Claude session on another login', () => {
  let root: string;
  let homes: ConfigHomeManager;
  let a: string, b: string;
  const transcript = (home: string, session: string) => path.join(home, 'projects', '-home-user-world', `${session}.jsonl`);

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-missing-'));
    vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(root, 'ambient-claude'));
    homes = new ConfigHomeManager(path.join(root, 'homes'));
    a = homes.ensure('claude', 'first');
    b = homes.ensure('claude', 'second');
    for (const [home, name] of [[a, 'first'], [b, 'second']] as const)
      fs.writeFileSync(path.join(home, 'karmax-oauth.json'), JSON.stringify({ token: `${name}-setup-token` }));
  });
  afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

  async function activities(fail: () => Error | undefined, agentFor?: (store: any, projectId: string) => Promise<Record<string, unknown>>) {
    const { makeCoreActivities } = await import('../src/activities/core.js');
    const { ProfileResolver } = await import('../src/agent/profiles.js');
    const { Store } = await import('../src/store/db.js');
    const { WorldRegistry } = await import('../src/world/registry.js');
    const store = await Store.create(':memory:');
    const project = await store.createProject('Film');
    const stored = await store.createTask({ projectId: project.id, title: 'Film', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'make the film' } as any });
    const taskId = stored.id;
    const agent = agentFor ? await agentFor(store, project.id) : {};
    const worldRoot = path.join(root, 'world');
    fs.mkdirSync(worldRoot, { recursive: true });
    const handle = { version: 2, kind: 'worktree', id: taskId, root: worldRoot, branch: `tavya/${taskId}`, base: 'main' };
    const world = {
      handle, async exec() { return { code: 0, stdout: '', stderr: '' }; },
      async writeFile() {}, async readFile() { return ''; }, async listFiles() { return []; }, async destroy() {},
    };
    const worlds = new WorldRegistry();
    worlds.register({ kind: 'worktree', async create() { throw new Error('unused'); }, async open() { return world; }, async destroy() {} } as any);
    const heard: { home: string; session?: string; held?: string; fork?: boolean; briefing?: string; texts: string[] }[] = [];
    // Claude Code as far as sessions go: a transcript in the leased login's home.
    const adapters = new Map([['claude', { provider: 'claude', runTurn: async (input: any, ctx: any) => {
      const home = input.resolvedAuth.configHome;
      // A fork's source is copied to where Claude Code looks for this world's sessions.
      const file = input.session && (input.fork ? path.join(home, 'projects', claudeCwdSlug(worldRoot), `${input.session}.jsonl`) : transcript(home, input.session));
      const held = file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
      heard.push({ home, ...(input.session ? { session: input.session } : {}), ...(held !== undefined ? { held } : {}), ...(input.fork ? { fork: true } : {}),
        ...(input.briefing !== undefined ? { briefing: input.briefing } : {}),
        texts: input.messages.slice(input.deliveredMessages ?? 0).map((m: any) => m.text) });
      if (input.session && held === undefined)
        throw new Error(`Claude Agent SDK turn failed (error_during_execution): No conversation found with session ID: ${input.session}`);
      const session = input.session ?? `0000000${heard.length}-2222-4333-8444-555555555555`;
      fs.mkdirSync(path.dirname(transcript(home, session)), { recursive: true });
      fs.appendFileSync(transcript(home, session), `{"turn":${heard.length}}\n`);
      await ctx.onSession?.(session);
      const error = fail();
      if (error) throw error;
      return { termination: { kind: 'success' }, session, output: 'done' };
    } }]]) as any;
    const core = makeCoreActivities({ store, worlds, adapters, configHomes: homes, profiles: new ProfileResolver(store, 'claude') });
    const task = { taskId, projectId: project.id, title: 'Film', prompt: 'make the film', project: {}, workflow: 'software-dev',
      agents: { do: { provider: 'claude', model: 'claude-opus-5-5', ...agent } } };
    const turn = (extra: Record<string, unknown>) => core.runAgentTurn({ taskId, role: 'do', worldHandle: handle, task, ...extra } as any);
    return { store, taskId, heard, turn, close: async () => { await new Promise((r) => setTimeout(r, 100)); await store.close(); } };
  }

  it('carries a stopped turn\'s session to the login its continuation is leased', async () => {
    // The production failure: a 503 from the model provider, after the agent had worked.
    let outage = true;
    const { store, taskId, heard, turn, close } = await activities(() =>
      outage ? Object.assign(new Error('503 Service Unavailable'), { status: 503 }) : undefined);
    const asked = { id: 'm0', role: 'user', text: 'make the film', ts: 0 };
    try {
      const error = await turn({ messages: [asked], accountConfigHome: a }).then(() => undefined, (caught) => caught);
      expect(error).toMatchObject({ details: [expect.objectContaining({ outage: 'provider' })] });
      const session = heard[0]!.session ?? '00000001-2222-4333-8444-555555555555';
      expect(fs.existsSync(transcript(a, session))).toBe(true);

      // The wait ends in a turn on the other login, from no session (the stopped
      // turn was the first): it continues the stopped one, carried there.
      outage = false;
      const said = { id: 'm1', role: 'user', text: 'any news?', ts: 1 };
      const result = await turn({ messages: [asked, said], accountConfigHome: b });
      expect(heard[1]).toMatchObject({ home: b, session, held: '{"turn":1}\n' });
      expect(heard[1]!.texts[0]).toMatch(/^\(This turn was interrupted mid-run because the model provider was unavailable/);
      expect(heard[1]!.texts[1]).toBe('any news?');
      expect(result.output).toBe('done');
      expect((await store.eventsOfType(taskId, 'session.carried')).map((e: any) => e.payload))
        .toEqual([expect.objectContaining({ session, carried: true })]);
      expect(await store.eventsOfType(taskId, 'session.missing')).toEqual([]);
    } finally { await close(); }
  });

  it('starts a fresh session with the whole conversation when the login\'s home lacks the one asked for', async () => {
    const { store, taskId, heard, turn, close } = await activities(() => undefined);
    const conversation = [
      { id: 'm0', role: 'user', text: 'make the film', ts: 0 },
      { id: 'm1', role: 'agent', text: 'Rendering.', ts: 1 },
      { id: 'm2', role: 'user', text: 'any news?', ts: 2 },
    ];
    const lost = 'fbfb33bb-2967-401b-bf9a-81818f070722';
    try {
      const result = await turn({ messages: conversation, session: lost, deliveredMessages: 2, accountConfigHome: b });
      expect(result.output).toBe('done');
      expect(heard).toHaveLength(1);
      expect(heard[0]!.session).toBeUndefined();
      expect(heard[0]!.texts).toEqual(['make the film', 'Rendering.', expect.stringMatching(/^any news\?/)]);
      expect((await store.eventsOfType(taskId, 'session.missing')).map((e: any) => e.payload))
        .toEqual([expect.objectContaining({ session: lost, role: 'do' })]);
      expect((await store.eventsOfType(taskId, 'agent.activity')).map((e: any) => e.payload))
        .toContainEqual(expect.objectContaining({ id: 'session-missing', kind: 'status' }));
    } finally { await close(); }
  });

  it('forks the session its source last finished when the one it is in has not reached this host', async () => {
    // tavya-error e3bd1d135d18dce3, 2026-12-27: the CEO (long-running) renewed
    // its session at 08:35 and was still in that turn when a task's Responder
    // forked it at 08:37. The new session was only in the CEO's computer, so the
    // fork replayed the CEO's 2199 messages as text: "Prompt is too long".
    const current = 'aaaaaaaa-1111-4111-8111-111111111111';
    const finished = 'bbbbbbbb-2222-4222-8222-222222222222';
    let source = '';
    const { store, taskId, heard, turn, close } = await activities(() => undefined, async (store, projectId) => {
      source = (await store.createTask({ projectId, title: 'CEO', workflow: 'software-dev', workflowVersion: '1.0.0',
        params: { prompt: 'run the firm', longRunning: true } as any })).id;
      await store.kvSet(`session:${source}:do`, current);
      await store.kvSet(`sessionmeta:${source}:do`, JSON.stringify({ home: a, provider: 'claude', model: 'claude-opus-5-5' }));
      await recordMeter(store, { taskId: source, speaker: 'do', session: finished, turnStartedAt: 1, now: 2 });
      fs.mkdirSync(path.dirname(transcript(a, finished)), { recursive: true });
      fs.writeFileSync(transcript(a, finished), '{"ceo":"turn 337"}\n');
      return { resumeFrom: { taskId: source, role: 'do' } };
    });
    try {
      const result = await turn({ messages: [{ id: 'm0', role: 'user', text: 'approve the design?', ts: 0 }], accountConfigHome: b });
      expect(result.output).toBe('done');
      expect(heard[0]).toMatchObject({ home: b, session: finished, fork: true, held: '{"ceo":"turn 337"}\n' });
      expect(heard[0]!.texts).toEqual([expect.stringMatching(/^approve the design\?\n\n\(You are now task #\d+, a fork of task #\d+/)]);
      expect((await store.eventsOfType(taskId, 'session.forked')).map((e: any) => e.payload))
        .toEqual([expect.objectContaining({ session: finished, native: true, finished: true })]);
    } finally { await close(); }
  });

  it('briefs the fork instead when the session its source last finished is one its own next turn would replace', async () => {
    // A long-running agent renews because its session grew too large: that
    // session is no more fit to fork whole than to continue (#1802).
    const current = 'aaaaaaaa-1111-4111-8111-111111111111';
    const finished = 'bbbbbbbb-2222-4222-8222-222222222222';
    const { store, taskId, heard, turn, close } = await activities(() => undefined, async (store, projectId) => {
      const source = (await store.createTask({ projectId, title: 'CEO', workflow: 'software-dev', workflowVersion: '1.0.0',
        params: { prompt: 'run the firm', longRunning: true } as any })).id;
      await store.kvSet(`session:${source}:do`, current);
      await store.kvSet(`sessionmeta:${source}:do`, JSON.stringify({ home: a, provider: 'claude', model: 'claude-opus-5-5' }));
      await recordMeter(store, { taskId: source, speaker: 'do', session: finished, context: { tokens: 150_000 } as any, turnStartedAt: 1, now: Date.now() });
      fs.mkdirSync(path.dirname(transcript(a, finished)), { recursive: true });
      fs.writeFileSync(transcript(a, finished), '{"ceo":"turn 337"}\n');
      return { resumeFrom: { taskId: source, role: 'do' } };
    });
    try {
      const result = await turn({ messages: [{ id: 'm0', role: 'user', text: 'approve the design?', ts: 0 }], accountConfigHome: b });
      expect(result.output).toBe('done');
      expect(heard[0]!.session).toBeUndefined();
      expect(heard[0]!.fork).toBeUndefined();
      expect(heard[0]!.briefing).toContain('run the firm');
      expect((await store.eventsOfType(taskId, 'session.forked')).map((e: any) => e.payload))
        .toEqual([expect.objectContaining({ native: false, briefed: 'size', finished: true, sourceTokens: 150_000 })]);
    } finally { await close(); }
  });

  it('asks a cloud world\'s own home for the login when the host lacks the transcript', async () => {
    const home = homes.ensure('claude', 'first');
    const session = '11111111-2222-4333-8444-555555555555';
    const calls: string[][] = [];
    const world = (answer: { code: number; stdout: string } | Error) => ({
      handle: { version: 2, kind: 'e2b', id: 't', root: '/home/user/karmax', sealedProviderRef: 'sealed' },
      async exec(cmd: string, args: string[]) { calls.push([cmd, ...args]); if (answer instanceof Error) throw answer; return { ...answer, stderr: '' }; },
    }) as any;
    expect(await claudeHomeHoldsSession(world({ code: 0, stdout: `/x/${session}.jsonl\n` }), home, session)).toBe(true);
    expect(calls[0]!.slice(0, 2)).toEqual(['find', expect.stringMatching(/^\/home\/user\/karmax\/.+\/claude\/[0-9a-f]{20}\/projects$/)]);
    expect(await claudeHomeHoldsSession(world({ code: 0, stdout: '' }), home, session)).toBe(false);
    expect(await claudeHomeHoldsSession(world({ code: 1, stdout: '' }), home, session)).toBe(false);
    // A sandbox that cannot answer: resume as before, never drop a session on a guess.
    expect(await claudeHomeHoldsSession(world(new Error('Sandbox is probably not running anymore')), home, session)).toBe(true);
    expect(await claudeHomeHoldsSession(world({ code: -1, stdout: '' }), home, session)).toBe(true);
    // The host's copy is enough: the sandbox is not asked.
    fs.mkdirSync(path.dirname(transcript(home, session)), { recursive: true });
    fs.writeFileSync(transcript(home, session), '{}\n');
    calls.length = 0;
    expect(await claudeHomeHoldsSession(world({ code: 0, stdout: '' }), home, session)).toBe(true);
    expect(calls).toEqual([]);
  });
});
