import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentMadeNoProgress, NO_PROGRESS_MS, NO_PROGRESS_RESPONSES, lostResponsesMessage, noProgressGuard, providerFailureNote } from '../src/agent/no-progress.js';
import stallGuard from '../src/agent/opencode-stall-guard.mjs';

/**
 * Task #1337 (2026-12-09): an OpenCode agent on Gemini 4 Neon planned the same
 * create_sub_task call 741 times over 15 hours. Each response ended with
 * OpenRouter's `finish_reason: "error"` (MALFORMED_FUNCTION_CALL), which
 * OpenCode records as `unknown` and answers by asking again; nothing ran,
 * nothing was said, nothing failed, and two deploys restarted the turn, each
 * time from zero. These cover the guards that end such a turn and tell the
 * model: the generic one in the turn runner (every harness), and OpenCode's
 * plugin rule (its live half is in tests/opencode-stall.test.ts).
 */
const thought = (n: number) => ({ id: `r${n}`, kind: 'reasoning' as const, phase: 'completed' as const, title: 'Reasoning', detail: 'I will now call create_sub_task.' });
const tool = { id: 't', kind: 'tool' as const, phase: 'completed' as const, title: 'karmax_control_get_task' };
const MIN = 60_000;

describe('the no-progress rule', () => {
  it('fires only after enough responses in a row and enough time without progress', () => {
    const guard = noProgressGuard(undefined, 0);
    for (let n = 1; n < NO_PROGRESS_RESPONSES; n++) expect(guard.observe(thought(n), n * 10 * MIN).fired).toBeUndefined();
    // The count alone does not: one long thought a harness splits into blocks (Claude: 12 in 80 s).
    const quick = noProgressGuard(undefined, 0);
    for (let n = 1; n <= 20; n++) expect(quick.observe(thought(n), n * 4_000).fired).toBeUndefined();
    // Nor the time alone: one slow, legitimate thought.
    const slow = noProgressGuard(undefined, 0);
    expect(slow.observe(thought(1), 3 * NO_PROGRESS_MS).fired).toBeUndefined();
    // Both: the turn stops, saying what happened in plain words.
    const fired = guard.observe(thought(NO_PROGRESS_RESPONSES), NO_PROGRESS_RESPONSES * 10 * MIN).fired;
    expect(fired).toBeInstanceOf(AgentMadeNoProgress);
    expect(fired!.message).toBe('The agent made no progress for 100 minutes: 10 model responses in a row finished no tool call '
      + 'and said nothing, so tavya stopped its turn. Retry continues where it left off; if it happens again, choose another model.');
  });

  it('starts over on a finished tool call or a reply with words, not on a started call or a sub-agent', () => {
    const guard = noProgressGuard(undefined, 0);
    for (let n = 1; n < NO_PROGRESS_RESPONSES; n++) guard.observe(thought(n), n * MIN);
    expect(guard.observe({ ...tool, phase: 'started' }, 40 * MIN)).toEqual({});
    expect(guard.observe({ ...tool, bySubagent: true }, 40 * MIN)).toEqual({});
    expect(guard.observe({ id: 'm', kind: 'message', phase: 'completed', title: ' ' }, 40 * MIN)).toEqual({});
    expect(guard.state()).toEqual({ since: 0, responses: NO_PROGRESS_RESPONSES - 1 });
    // A failed call is progress too: the model got a result.
    expect(guard.observe({ ...tool, phase: 'failed' }, 41 * MIN)).toEqual({ save: true });
    expect(guard.state()).toBeUndefined();
    // Journaled from the third response in a row: think-act-think-act writes nothing.
    expect(guard.observe(thought(99), 100 * MIN)).toEqual({});
    expect(guard.state()).toEqual({ since: 41 * MIN, responses: 1 });
    expect(guard.observe({ ...tool, phase: 'completed' }, 101 * MIN)).toEqual({});
    guard.observe(thought(100), 102 * MIN); guard.observe(thought(101), 103 * MIN);
    expect(guard.observe(thought(102), 104 * MIN)).toEqual({ save: true });
  });

  it('goes on from a journaled count: a restarted attempt does not start over', () => {
    const guard = noProgressGuard({ since: 0, responses: NO_PROGRESS_RESPONSES - 1 }, 5 * 60 * MIN);
    expect(guard.observe(thought(1), 5 * 60 * MIN).fired).toBeInstanceOf(AgentMadeNoProgress);
  });

  it('keeps the provider failures counted since the last progress, and forgets them on progress', () => {
    const guard = noProgressGuard({ since: 0, responses: 5, failures: 2, failure: '502 Network connection lost.' }, 20 * MIN);
    expect(guard.state()).toEqual({ since: 0, responses: 5, failures: 2, failure: '502 Network connection lost.' });
    for (let n = 6; n < NO_PROGRESS_RESPONSES; n++) guard.observe(thought(n), 30 * MIN);
    expect(guard.observe(thought(10), 40 * MIN).fired!.message).toBe('The agent made no progress for 40 minutes: 10 model responses in a row '
      + 'finished no tool call and said nothing, while its model provider failed 2 times (502 Network connection lost), so tavya stopped its turn. '
      + 'Retry continues where it left off; if it happens again, choose another model.');
    const moved = noProgressGuard({ since: 0, responses: 5, failures: 2, failure: 'x' }, 20 * MIN);
    moved.observe(tool, 21 * MIN);
    for (let n = 1; n <= 3; n++) moved.observe(thought(n), 22 * MIN);
    expect(moved.state()).toEqual({ since: 21 * MIN, responses: 3 });
  });

  it('words the continuation after a provider failure from the count', () => {
    expect(providerFailureNote(undefined, 0)).toBeUndefined();
    expect(providerFailureNote({ since: 0, responses: 11, failures: 4 }, 35 * MIN)).toBe('Your last 11 responses, over 35 minutes '
      + 'and 4 provider failures, ran no tool and said nothing before the provider failed, so none of what you planned has happened. '
      + 'The provider may be failing on long responses: do not plan it all again in one response. Think less before you act, '
      + 'and take one small step per response: a short command, or a long file written in parts (create it with the first part, '
      + 'then add the rest).');
  });

  it('says what OpenCode\'s lost responses were', () => {
    expect(lostResponsesMessage({ responses: 4, finish: 'unknown' })).toBe('The model\'s last 4 responses were lost: its provider rejected '
      + 'each before any of it ran (finish reason "unknown": most often a tool call the model could not write validly), even after the '
      + 'agent was told, so tavya stopped its turn. Retry continues where it left off; if it happens again, choose another model.');
    expect(lostResponsesMessage({ responses: 4, finish: 'length', outputTokens: 64000 }))
      .toMatch(/^The model's last 4 responses were lost: each was cut off at the output limit \(64,000 tokens\) before it did anything/);
  });
});

describe('the turn runner\'s guard (every harness)', () => {
  afterEach(() => { vi.useRealTimers(); });

  /** An adapter whose model thinks a minute per response and never acts,
   * until its turn is stopped; `act` responses in, one tool call finishes. */
  function loopingAdapter(act?: number) {
    const seen = { aborted: false, responses: 0 };
    const adapter = {
      provider: 'mock',
      async runTurn(_input: any, ctx: any) {
        for (;;) {
          if (ctx.signal?.aborted) { seen.aborted = true; throw new Error('mock turn cancelled'); }
          vi.setSystemTime(Date.now() + 4 * MIN);
          seen.responses++;
          await ctx.emitActivity(seen.responses === act ? tool : thought(seen.responses));
          await new Promise((resolve) => setImmediate(resolve));
        }
      },
    };
    return { adapter, seen };
  }

  async function run(adapter: any, restored?: any) {
    const { runTurn } = await import('../src/agent/runtime.js');
    const saved: any[] = [];
    const error = await runTurn({ profile: { id: 'p', name: 'Agent', provider: 'mock', role: 'do' },
      world: { handle: { id: 'w', root: os.tmpdir(), branch: 'b', base: 'main' } }, messages: [], systemPrompt: '', role: 'do' } as any,
    { adapters: new Map([['mock', adapter]]) as any, journal: { restored, save: async (j) => { saved.push(j); } } })
      .then(() => undefined, (caught) => caught);
    return { error, saved };
  }

  it('stops the adapter and fails the turn with the plain message', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { adapter, seen } = loopingAdapter();
    const { error, saved } = await run(adapter);
    expect(error).toBeInstanceOf(AgentMadeNoProgress);
    expect(error.message).toMatch(/^The agent made no progress for 40 minutes: 10 model responses in a row/);
    // The adapter was told to stop, and the count was journaled as it went.
    expect(seen.aborted).toBe(true);
    expect(seen.responses).toBe(NO_PROGRESS_RESPONSES);
    expect(saved.at(-1).noProgress).toEqual({ since: expect.any(Number), responses: NO_PROGRESS_RESPONSES });
  });

  it('goes on counting in a retried attempt of the same turn', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { adapter, seen } = loopingAdapter();
    const { error } = await run(adapter, { noProgress: { since: Date.now() - 60 * MIN, responses: 8 } });
    expect(error).toBeInstanceOf(AgentMadeNoProgress);
    expect(seen.responses).toBe(2);
  });

  it('lets a turn that acts go on', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { adapter, seen } = loopingAdapter(NO_PROGRESS_RESPONSES - 1);
    const { error } = await run(adapter);
    expect(error).toBeInstanceOf(AgentMadeNoProgress);
    // The call it finished started the count again.
    expect(seen.responses).toBe(2 * NO_PROGRESS_RESPONSES - 1);
  });
});

// What the workflow gets: `agent-stalled`, which stops the task for a person
// without a Resolve turn; Retry continues the stopped session, told why, with
// the count started afresh.
describe('a turn stopped for making no progress', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('stops for a person, and Retry continues its session with a fresh count', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { makeCoreActivities } = await import('../src/activities/core.js');
    const { ProfileResolver } = await import('../src/agent/profiles.js');
    const { Store } = await import('../src/store/db.js');
    const { WorldRegistry } = await import('../src/world/registry.js');
    const store = await Store.create(':memory:');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-no-progress-'));
    const handle = { version: 2, kind: 'worktree', id: 'looping-task', root, branch: 'tavya/looping-task', base: 'main' };
    const world = {
      handle, async exec() { return { code: 0, stdout: '', stderr: '' }; },
      async writeFile() {}, async readFile() { return ''; }, async listFiles() { return []; }, async destroy() {},
    };
    const worlds = new WorldRegistry();
    worlds.register({ kind: 'worktree', async create() { throw new Error('unused'); }, async open() { return world; }, async destroy() {} } as any);
    const heard: { session?: string; texts: string[] }[] = [];
    let loop = true;
    const adapters = new Map([['mock', { provider: 'mock', runTurn: async (input: any, ctx: any) => {
      heard.push({ session: input.session, texts: input.messages.slice(input.deliveredMessages ?? 0).map((m: any) => m.text) });
      await ctx.onSession?.('sess-looping');
      for (let n = 1; loop || n <= 3; n++) {
        if (ctx.signal?.aborted) throw new Error('mock turn cancelled');
        vi.setSystemTime(Date.now() + 5 * MIN);
        await ctx.emitActivity(thought(n));
        if (!loop && n === 3) break;
      }
      return { termination: { kind: 'success' }, session: 'sess-looping', output: 'Created the sub-task.' };
    } }]]) as any;
    const core = makeCoreActivities({ store, worlds, adapters, profiles: new ProfileResolver(store, 'mock') });
    const task = { taskId: 'looping-task', projectId: 'project', title: 'Video', prompt: 'make it', project: {}, workflow: 'software-dev' };
    const asked = { id: 'm0', role: 'user', text: 'make it', ts: 0 };
    try {
      const error = await core.runAgentTurn({ taskId: 'looping-task', role: 'do', worldHandle: handle, messages: [asked], task } as any)
        .then(() => undefined, (caught) => caught);
      expect(error).toMatchObject({ type: 'agent-stalled', nonRetryable: true });
      expect(error.message).toMatch(/^The agent made no progress for 50 minutes: 10 model responses in a row finished no tool call and said nothing, so tavya stopped its turn\./);

      // Retry: the same agent continues the stopped session, told why it was
      // stopped, and three more thoughts do not stop it again.
      loop = false;
      const result = await core.runAgentTurn({ taskId: 'looping-task', role: 'do', worldHandle: handle, messages: [asked], task } as any);
      expect(heard[1]!.session).toBe('sess-looping');
      expect(heard[1]!.texts).toHaveLength(1);
      expect(heard[1]!.texts[0]).toMatch(/^\(tavya stopped this turn: The agent made no progress for 50 minutes: .* so tavya stopped its turn\. A person chose to continue it\. Do not repeat what did not work: if a tool call kept failing, put any long text in a file first and make the call short\./);
      expect(heard[1]!.texts[0]).not.toMatch(/Retry continues/);
      expect(result.output).toBe('Created the sub-task.');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

// The count survives what restarted #1337 and pramana #227 without anyone
// noticing that nothing happened: a worker restart (each deploy resumed
// #1337's turn from zero) and a provider failure waited out and continued
// (pramana #227, 2026-12-05: every request thought ~15 minutes, then OpenRouter
// answered 502 "Network connection lost", and a retry that ran 10 minutes
// counted as the provider being back, so 64 turns did nothing for 17.8 hours).
describe('a turn restarted or continued', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  /** runAgentTurn as Temporal runs it: an activity context whose attempt the
   * test sets, and an adapter thinking three minutes per response, `then`
   * after five of them. */
  async function harness(then: () => Error, responses: (turn: number) => number = () => 5) {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { Context } = await import('@temporalio/activity');
    const { makeCoreActivities } = await import('../src/activities/core.js');
    const { ProfileResolver } = await import('../src/agent/profiles.js');
    const { Store } = await import('../src/store/db.js');
    const { WorldRegistry } = await import('../src/world/registry.js');
    const store = await Store.create(':memory:');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-no-progress-restart-'));
    const handle = { version: 2, kind: 'worktree', id: 'thinking-task', root, branch: 'tavya/thinking-task', base: 'main' };
    const world = {
      handle, async exec() { return { code: 0, stdout: '', stderr: '' }; },
      async writeFile() {}, async readFile() { return ''; }, async listFiles() { return []; }, async destroy() {},
    };
    const worlds = new WorldRegistry();
    worlds.register({ kind: 'worktree', async create() { throw new Error('unused'); }, async open() { return world; }, async destroy() {} } as any);
    const state = { n: 0, attempt: 1, details: undefined as unknown, heard: [] as string[][] };
    const adapters = new Map([['mock', { provider: 'mock', runTurn: async (input: any, ctx: any) => {
      state.heard.push(input.messages.slice(input.deliveredMessages ?? 0).map((m: any) => m.text));
      await ctx.onSession?.('sess-thinking');
      for (let i = 0, n = responses(state.heard.length - 1); i < n; i++) {
        if (ctx.signal?.aborted) throw new Error('mock turn cancelled');
        vi.setSystemTime(Date.now() + 3 * MIN);
        await ctx.emitActivity(thought(++state.n));
      }
      throw then();
    } }]]) as any;
    vi.spyOn(Context, 'current').mockImplementation(() => ({
      cancellationSignal: new AbortController().signal, heartbeat(value: unknown) { if (value !== undefined) state.details = value; },
      info: { attempt: state.attempt, heartbeatDetails: state.details, activityId: '1',
        workflowExecution: { workflowId: 'thinking-task', runId: 'run' }, currentAttemptScheduledTimestampMs: Date.now() },
    } as any));
    const core = makeCoreActivities({ store, worlds, adapters, profiles: new ProfileResolver(store, 'mock') });
    const task = { taskId: 'thinking-task', projectId: 'project', title: 'Index', prompt: 'index it', project: {}, workflow: 'software-dev' };
    const turn = (agentTurnId: string) => core.runAgentTurn({ taskId: 'thinking-task', role: 'do', worldHandle: handle, task, agentTurnId,
      messages: [{ id: 'm0', role: 'user', text: 'index it', ts: 0 }] } as any).then(() => undefined, (caught) => caught);
    const close = async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      await store.close();
      fs.rmSync(root, { recursive: true, force: true });
    };
    return { state, turn, close, store };
  }

  it('keeps counting in the retried attempt after a worker restart', async () => {
    const run = await harness(() => new Error('agent process terminated by signal SIGKILL'));
    try {
      expect(await run.turn('thinking-task:run#0')).toMatchObject({ type: 'agent-infra', nonRetryable: false });
      // Temporal retries the same turn: its second attempt counts on from five.
      run.state.attempt = 2;
      const stopped = await run.turn('thinking-task:run#0');
      expect(stopped).toMatchObject({ type: 'agent-stalled', nonRetryable: true });
      expect(stopped.message).toMatch(/^The agent made no progress for 30 minutes: 10 model responses in a row/);
      expect(run.state.n).toBe(10);
    } finally { await run.close(); }
  });

  it('keeps counting in a turn continued after its provider failed, so it stops for a person', async () => {
    const { ProviderStreamError } = await import('../src/agent/limits.js');
    const run = await harness(() => new ProviderStreamError('{"code":502,"message":"Network connection lost.","metadata":{"error_type":"provider_unavailable"}}'));
    try {
      expect(await run.turn('thinking-task:run#0')).toMatchObject({ type: 'agent-infra', details: [{ outage: 'provider' }] });
      // The workflow's wait passes; the turn it starts continues the stopped one, and its count.
      vi.setSystemTime(Date.now() + 5 * MIN);
      const stopped = await run.turn('thinking-task:run#1');
      expect(stopped).toMatchObject({ type: 'agent-stalled', nonRetryable: true });
      expect(stopped.message).toMatch(/^The agent made no progress for 35 minutes: 10 model responses in a row/);
      expect(run.state.n).toBe(10);
    } finally { await run.close(); }
  });

  // tavya-error 11c5deeebf770b26 (2026-12-16): an OpenCode agent on Gemini 4
  // Neon planned one large script for 35 minutes. OpenRouter dropped each
  // request (502 "Network connection lost") about 150 s into its thinking;
  // each continuation said only that the provider had been unavailable, so the
  // model planned the same step again, until the guard stopped it for a
  // person, whose message blamed a model that "said nothing".
  it('tells the continued model that its responses did nothing, and the stop names the provider failures', async () => {
    const { ProviderStreamError } = await import('../src/agent/limits.js');
    const run = await harness(() => new ProviderStreamError('{"code":502,"message":"Network connection lost.","metadata":{"error_type":"provider_unavailable"}}'));
    try {
      expect(await run.turn('thinking-task:run#0')).toMatchObject({ type: 'agent-infra', details: [{ outage: 'provider' }] });
      vi.setSystemTime(Date.now() + 5 * MIN);
      const stopped = await run.turn('thinking-task:run#1');
      // The continuation said what happened and what to do instead.
      const [note] = run.state.heard[1]!;
      expect(note).toMatch(/^\(This turn was interrupted mid-run because the model provider was unavailable \(.*Network connection lost.*\); tavya waited and is continuing it\./);
      expect(note).toContain('Your last 5 responses, over 20 minutes, ran no tool and said nothing before the provider failed, so none of what you planned has happened.');
      expect(note).toContain('take one small step per response');
      // The person reads that the provider failed, not only that the model was silent.
      expect(stopped).toMatchObject({ type: 'agent-stalled', nonRetryable: true });
      expect(stopped.message).toMatch(/^The agent made no progress for 35 minutes: 10 model responses in a row finished no tool call and said nothing, while its model provider failed 1 time \(.*Network connection lost.*\), so tavya stopped its turn\./);
    } finally { await run.close(); }
  });

  it('keeps the count through a continued turn its provider fails before any response', async () => {
    const { ProviderStreamError } = await import('../src/agent/limits.js');
    // The first continuation fails before the model answers at all.
    const run = await harness(() => new ProviderStreamError('{"code":502,"message":"Network connection lost.","metadata":{"error_type":"provider_unavailable"}}'),
      (turn) => (turn === 1 ? 0 : 5));
    try {
      expect(await run.turn('thinking-task:run#0')).toMatchObject({ details: [{ outage: 'provider' }] });
      vi.setSystemTime(Date.now() + 5 * MIN);
      expect(await run.turn('thinking-task:run#1')).toMatchObject({ details: [{ outage: 'provider' }] });
      vi.setSystemTime(Date.now() + 5 * MIN);
      // Its journal held the count all the same: the next continuation is told, and stops.
      const stopped = await run.turn('thinking-task:run#2');
      expect(run.state.heard[2]![0]).toContain('Your last 5 responses, over 25 minutes and 2 provider failures,');
      expect(stopped).toMatchObject({ type: 'agent-stalled' });
      expect(stopped.message).toMatch(/^The agent made no progress for 40 minutes: 10 model responses in a row .* failed 2 times/);
    } finally { await run.close(); }
  });

  it('says nothing more after an outage that came while the turn was moving', async () => {
    const { ProviderStreamError } = await import('../src/agent/limits.js');
    const run = await harness(() => new ProviderStreamError('{"code":502,"message":"Network connection lost.","metadata":{"error_type":"provider_unavailable"}}'));
    try {
      // Fewer than three responses since the last progress are not journaled: no note.
      run.state.n = 0;
      await run.store.kvSet('turn-stopped:thinking-task:do', JSON.stringify({ role: 'do', session: 'sess-thinking', baseSession: null,
        seen: 1, at: Date.now(), reason: 'provider', detail: '502 Network connection lost.' }));
      await run.turn('thinking-task:run#1');
      expect(run.state.heard[0]![0]).toMatch(/^\(This turn was interrupted mid-run because the model provider was unavailable/);
      expect(run.state.heard[0]![0]).not.toContain('Your last');
    } finally { await run.close(); }
  });
});

describe('OpenCode\'s lost responses (opencode-stall-guard.mjs)', () => {
  const user = { info: { id: 'u1', sessionID: 's', role: 'user', time: { created: 1 } }, parts: [{ type: 'text', text: 'Make the video.' }] };
  const lost = (n: number, finish = 'unknown', tokens = { output: 0, reasoning: 0 }) => ({
    info: { id: `a${n}`, sessionID: 's', role: 'assistant', finish, tokens, time: { created: 10 + n, completed: 11 + n },
      providerID: 'openrouter', modelID: 'google/gemini-4-neon', agent: 'build' },
    parts: [{ type: 'step-start' }, { type: 'reasoning', text: 'Calling create_sub_task now.' }, { type: 'step-finish', reason: finish }],
  });
  const acted = { ...lost(0, 'tool-calls'), parts: [{ type: 'tool', tool: 'bash', state: { status: 'completed' } }] };

  it('adds a note after them, keeping only the last, and says what to do instead', () => {
    const messages: any[] = [user, acted, lost(1), lost(2)];
    expect(stallGuard.noteLostResponses(messages, 5)).toBeUndefined();
    expect(messages.map((m) => m.info.id)).toEqual(['u1', 'a0', 'a2', 'a2-tavya-lost']);
    const note = messages.at(-1);
    expect(note.info).toMatchObject({ role: 'user', sessionID: 's', agent: 'build', model: { providerID: 'openrouter', modelID: 'google/gemini-4-neon' } });
    expect(note.parts[0]).toMatchObject({ type: 'text', synthetic: true, messageID: 'a2-tavya-lost' });
    expect(note.parts[0].text).toBe('(tavya: your last 2 responses ended before any of it ran: the model provider rejected what you were writing, '
      + 'with no error you could see (finish reason "unknown"). This is most often a tool call whose arguments were not valid: a key you '
      + 'cannot write (one holding a colon: write agent_do, not agent:do) or a very long text argument. Nothing from it ran: no tool was called. Do not repeat it as it was. Put long text (a brief, a prompt, '
      + 'a document) in a file first with your write tool, then make the call with short arguments that name the file: for '
      + 'create_sub_task, a short prompt that tells the sub-task to read it.)');
  });

  it('names the output limit for a response cut off at it', () => {
    const messages: any[] = [user, lost(1, 'length', { output: 0, reasoning: 64000 })];
    stallGuard.noteLostResponses(messages);
    expect(messages.at(-1).parts[0].text).toMatch(/^\(tavya: your last response was cut off at 64,000 output tokens, the most one response may write here \(thinking included\), before it did or said anything: nothing from it ran\. Think less before you act, and put long text in a file/);
  });

  it('notes them before what was sent since, and then does not stop the session', () => {
    const later = { info: { id: 'u2', sessionID: 's', role: 'user', time: { created: 99 } }, parts: [{ type: 'text', text: 'Go on.' }] };
    const messages: any[] = [user, ...Array.from({ length: 5 }, (_, n) => lost(n + 1)), later];
    expect(stallGuard.noteLostResponses(messages)).toBeUndefined();
    expect(messages.map((m) => m.info.id)).toEqual(['u1', 'a5', 'a5-tavya-lost', 'u2']);
    expect(messages[2].parts[0].text).toMatch(/^\(tavya: your last 5 responses ended before any of it ran/);
  });

  it('asks to stop the session once enough came in a row', () => {
    const messages: any[] = [user, ...Array.from({ length: stallGuard.LOST_RESPONSES_LIMIT }, (_, n) => lost(n + 1))];
    expect(stallGuard.noteLostResponses(messages, 9)).toEqual({ sessionID: 's', kind: 'lost', responses: 4, finish: 'unknown', outputTokens: 0, at: 9 });
  });

  it('leaves alone a conversation that ends in anything else', () => {
    for (const last of [acted, user, { ...lost(1), info: { ...lost(1).info, error: { name: 'APIError' } } }, lost(1, 'stop'),
      { ...lost(1), parts: [{ type: 'text', text: 'Done.' }] }]) {
      const messages: any[] = [user, last];
      expect(stallGuard.noteLostResponses(messages)).toBeUndefined();
      expect(messages).toHaveLength(2);
    }
  });
});
