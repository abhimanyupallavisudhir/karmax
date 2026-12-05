import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import type { AddressInfo } from 'node:net';
import { ClaudeAdapter } from '../src/agent/claude.js';
import type { PlatformToolContext, TurnInput } from '../src/agent/types.js';
import type { Message } from '../src/domain/types.js';
import { MESSAGES_SESSION_MAX_TOKENS, MessagesSession, cutMessagesSession, isMessagesSession, lastMessagesPoint,
  messagesSessionFile, toolCallDigest } from '../src/agent/messages-session.js';
import { SessionCutError } from '../src/agent/session-cut.js';
import { currentSessionPoint, materializeForkAt } from '../src/agent/fork-at.js';

/**
 * #1252: a Claude agent on an API key (the Messages API loop) keeps its whole
 * conversation between turns — its tool calls and their results, its thinking
 * with signatures — as Claude Code, Codex and OpenCode do. Before, every turn
 * rebuilt the conversation from the task's text, and the agent read its own
 * "the resize is applied" with no evidence it had done anything, redid it and
 * paused again. Cheap file: a stub Anthropic endpoint, no Temporal.
 */

/** A stub Messages endpoint: each request takes the next scripted reply. */
function stubAnthropic() {
  const seen: any[] = [];
  let replies: Array<{ json: any; status?: number }> = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push(JSON.parse(body || '{}'));
      const reply = replies.shift();
      if (!reply) { res.writeHead(500); res.end('{"error":"no scripted reply"}'); return; }
      res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.json));
    });
  });
  return {
    seen,
    script(next: typeof replies) { replies = next; seen.length = 0; },
    async listen() {
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

const reply = (id: string, stop_reason: string, content: any[], input_tokens = 100) =>
  ({ json: { id, type: 'message', role: 'assistant', model: 'claude-haiku-5-5', stop_reason,
    usage: { input_tokens, cache_read_input_tokens: 0, output_tokens: 10 }, content } });

function context(activities: any[] = []): PlatformToolContext {
  return {
    openPr: () => {}, signalCompletion: () => {}, createReviewInfo: () => {}, createSubTask: () => {},
    addCheckout: async () => ({ name: '', root: '', branch: '' }), respondToSubTask: () => {},
    raiseToParent: () => {}, waitForSubtasks: () => {}, saveSkill: () => {}, resolveDecision: () => {},
    confirmDecision: () => {}, requestSpend: async () => ({ status: 'denied' as const }),
    requestWait: () => {}, jobStarted: () => {},
    emit: () => {}, emitActivity: (activity) => { activities.push(activity); },
  };
}

const message = (id: string, role: Message['role'], text: string): Message => ({ id, role, text, ts: 0 });

const turnInput = (messages: Message[], extra: Partial<TurnInput> = {}): TurnInput => ({
  profile: { id: 'p', name: 'p', provider: 'claude', model: 'claude-haiku-5-5', role: 'do', capabilities: [] },
  world: { handle: { id: 'w', root: os.tmpdir() } } as any,
  messages, role: 'do', systemPrompt: 'You are the agent.', resolvedAuth: { apiKey: 'sk-ant-test' }, ...extra,
});

const toolUse = { type: 'tool_use', id: 'toolu_marker', name: 'not_a_real_tool', input: { path: 'marker.txt' } };
const thinking = { type: 'thinking', thinking: '', signature: 'sig-turn-1' };

describe('Messages API sessions (#1252)', () => {
  const api = stubAnthropic();
  beforeAll(async () => { process.env.KARMAX_ANTHROPIC_BASE_URL = await api.listen(); });
  afterAll(async () => { delete process.env.KARMAX_ANTHROPIC_BASE_URL; await api.close(); });

  /** Turn 1: a tool call, its result, then an answer. Returns the turn and its messages. */
  async function firstTurn() {
    api.script([
      reply('msg_a', 'tool_use', [thinking, { type: 'text', text: 'Writing the marker.' }, toolUse]),
      reply('msg_b', 'end_turn', [{ type: 'text', text: 'The marker is written.' }]),
    ]);
    const messages = [message('m1', 'user', 'Write marker.txt, then pause.')];
    const turn = await new ClaudeAdapter().runTurn(turnInput(messages), context());
    return { turn, messages: [...messages, message('a1', 'agent', turn.output)] };
  }

  it("turn 2's request holds turn 1's tool_use and tool_result, and only the new message after them", async () => {
    const first = await firstTurn();
    expect(isMessagesSession(first.turn.session)).toBe(true);

    api.script([reply('msg_c', 'end_turn', [{ type: 'text', text: 'Resumed; the marker is there.' }])]);
    const messages = [...first.messages, message('m2', 'user', 'You are back. Is the marker there?')];
    const second = await new ClaudeAdapter().runTurn(turnInput(messages, { session: first.turn.session, deliveredMessages: 2 }), context());

    const sent = api.seen[0].messages;
    const blocks = sent.flatMap((m: any) => (Array.isArray(m.content) ? m.content : []));
    expect(blocks).toContainEqual(toolUse);
    expect(blocks.find((b: any) => b.type === 'tool_result')).toMatchObject({ tool_use_id: 'toolu_marker' });
    // Its thinking comes back verbatim, signature and all (the system prompt did not change).
    expect(blocks).toContainEqual(thinking);
    expect(sent.map((m: any) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user']);
    expect(sent.at(-1).content).toBe('You are back. Is the marker there?');
    // The agent's own reply is in the session once, as it was written, not replayed as text.
    expect(JSON.stringify(sent).split('The marker is written.').length - 1).toBe(1);
    expect(second.session).toBe(first.turn.session);
    expect(second.context?.tokens).toBeGreaterThan(0);
  });

  it('drops earlier thinking (never the tool calls) when the system prompt changed', async () => {
    const first = await firstTurn();
    api.script([reply('msg_c', 'end_turn', [{ type: 'text', text: 'ok' }])]);
    await new ClaudeAdapter().runTurn(turnInput([...first.messages, message('m2', 'user', 'next')],
      { session: first.turn.session, deliveredMessages: 2, systemPrompt: 'You are the agent. (Notes changed.)' }), context());
    const blocks = api.seen[0].messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : []));
    expect(blocks.some((b: any) => b.type === 'thinking')).toBe(false);
    expect(blocks).toContainEqual(toolUse);
  });

  it('strips thinking and retries once when the API refuses a signature anyway', async () => {
    const first = await firstTurn();
    api.script([
      { status: 400, json: { type: 'error', error: { type: 'invalid_request_error',
        message: 'messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation.' } } },
      reply('msg_c', 'end_turn', [{ type: 'text', text: 'ok' }]),
    ]);
    const turn = await new ClaudeAdapter().runTurn(turnInput([...first.messages, message('m2', 'user', 'next')],
      { session: first.turn.session, deliveredMessages: 2 }), context());
    expect(turn.output).toBe('ok');
    expect(api.seen).toHaveLength(2);
    expect(JSON.stringify(api.seen[0].messages)).toContain('sig-turn-1');
    expect(JSON.stringify(api.seen[1].messages)).not.toContain('sig-turn-1');
    expect(JSON.stringify(api.seen[1].messages)).toContain('toolu_marker');
  });

  it('a fork copies the session under a new id and never writes to the source', async () => {
    const first = await firstTurn();
    const source = fs.readFileSync(messagesSessionFile(first.turn.session!), 'utf8');
    api.script([reply('msg_f', 'end_turn', [{ type: 'text', text: 'forked' }])]);
    const fork = await new ClaudeAdapter().runTurn(turnInput([message('f1', 'user', 'You are a fork. Go on.')],
      { session: first.turn.session, fork: true }), context());
    expect(isMessagesSession(fork.session)).toBe(true);
    expect(fork.session).not.toBe(first.turn.session);
    expect(fs.readFileSync(messagesSessionFile(first.turn.session!), 'utf8')).toBe(source);
    expect(JSON.stringify(api.seen[0].messages)).toContain('toolu_marker');
    expect(api.seen[0].messages.at(-1).content).toBe('You are a fork. Go on.');
  });

  it('Fork from here: a cut keeps the session through that turn and nothing later, under its own id', async () => {
    const first = await firstTurn();
    const point = lastMessagesPoint(first.turn.session!)!;
    expect(point).toBeTruthy();
    api.script([reply('msg_c', 'end_turn', [{ type: 'text', text: 'The word is BRAVO.' }])]);
    await new ClaudeAdapter().runTurn(turnInput([...first.messages, message('m2', 'user', 'Remember BRAVO.')],
      { session: first.turn.session, deliveredMessages: 2 }), context());

    const cut = cutMessagesSession(first.turn.session!, point, 'task_fork:do');
    expect(cut).not.toBe(first.turn.session);
    expect(cutMessagesSession(first.turn.session!, point, 'task_fork:do')).toBe(cut); // a retry makes the same copy
    const kept = MessagesSession.open(cut)!;
    expect(JSON.stringify(kept.messages)).toContain('toolu_marker');
    expect(JSON.stringify(kept.messages)).toContain('The marker is written.');
    expect(JSON.stringify(kept.messages)).not.toContain('BRAVO');
    expect(() => cutMessagesSession(first.turn.session!, 'no-such-point', 'x')).toThrow(SessionCutError);
  });

  it("Fork from here through fork-at: the turn's recorded point cuts it, only for a fork on an API key", async () => {
    const first = await firstTurn();
    const point = currentSessionPoint('claude', first.turn.session!, undefined, 'message-1');
    expect(point).toBe(lastMessagesPoint(first.turn.session!));
    const base = { provider: 'claude' as const, last: { id: 'a1', role: 'agent' as const, text: 'x', ts: 0, sourceActivity: { turnId: 't1', id: 'message-1', attempt: 1 } },
      end: { provider: 'claude' as const, session: first.turn.session!, point: point!, endedAt: 0 },
      forkHome: os.tmpdir(), worldPath: os.tmpdir(), remote: true, seed: 'task_f:do' };
    const made = await materializeForkAt({ ...base, messagesApi: true });
    expect('session' in made && isMessagesSession(made.session) && made.session !== first.turn.session).toBe(true);
    // A fork on a Claude login cannot take it: it starts from the text, and says why.
    expect(await materializeForkAt({ ...base, messagesApi: false })).toEqual({ reason: expect.stringContaining('API key') });
  });

  it('a session found nowhere replays the conversation as text, as before', async () => {
    api.script([reply('msg_x', 'end_turn', [{ type: 'text', text: 'ok' }])]);
    const messages = [message('m1', 'user', 'first'), message('a1', 'agent', 'did it'), message('m2', 'user', 'second')];
    const turn = await new ClaudeAdapter().runTurn(turnInput(messages,
      { session: 'messages-00000000000000000000000000000000', deliveredMessages: 2 }), context());
    expect(api.seen[0].messages).toEqual([
      { role: 'user', content: 'first' }, { role: 'assistant', content: 'did it' }, { role: 'user', content: 'second' }]);
    expect(isMessagesSession(turn.session)).toBe(true);
  });

  it('a long-running fresh session starts from its briefing, then what the old session never read', async () => {
    api.script([reply('msg_x', 'end_turn', [{ type: 'text', text: 'ok' }])]);
    const messages = [message('m1', 'user', 'old'), message('a1', 'agent', 'old reply'), message('m2', 'user', 'new')];
    await new ClaudeAdapter().runTurn(turnInput(messages, { deliveredMessages: 2, briefing: 'BRIEFING: your notes say…' }), context());
    expect(JSON.stringify(api.seen[0].messages)).toContain('BRIEFING');
    expect(JSON.stringify(api.seen[0].messages)).not.toContain('old reply');
    expect(JSON.stringify(api.seen[0].messages)).toContain('new');
  });

  it('a session grown past the bound starts fresh from the text, with a digest of its tool calls', async () => {
    const first = await firstTurn();
    // Its last reply measured the conversation past the bound.
    const big = MessagesSession.open(first.turn.session!)!;
    big.append({ role: 'user', content: 'filler' });
    big.append({ role: 'assistant', content: [{ type: 'text', text: 'big' }] }, MESSAGES_SESSION_MAX_TOKENS + 1);
    big.endTurn();
    api.script([reply('msg_c', 'end_turn', [{ type: 'text', text: 'ok' }])]);
    const activities: any[] = [];
    const turn = await new ClaudeAdapter().runTurn(turnInput([...first.messages, message('m2', 'user', 'next')],
      { session: first.turn.session, deliveredMessages: 2 }), context(activities));
    expect(turn.session).not.toBe(first.turn.session);
    const sent = JSON.stringify(api.seen[0].messages);
    expect(sent).not.toContain('"tool_use"');
    expect(sent).toContain('not_a_real_tool');
    expect(sent).toContain('marker.txt');
    // Its text stays; the note and the new message are the one user turn that ends it.
    expect(sent).toContain('The marker is written.');
    expect(api.seen[0].messages.at(-1).content.at(-1)).toEqual({ type: 'text', text: 'next' });
    expect(api.seen[0].messages.map((m: any) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user']);
    expect(activities.some((a) => a.id === 'messages-session-renewed')).toBe(true);
  });

  it('in long-running mode the session is resumed whole past the bound (the mode renews it), its prompt cached for an hour', async () => {
    const first = await firstTurn();
    const big = MessagesSession.open(first.turn.session!)!;
    big.append({ role: 'user', content: 'filler' });
    big.append({ role: 'assistant', content: [{ type: 'text', text: 'big' }] }, MESSAGES_SESSION_MAX_TOKENS + 1);
    big.endTurn();
    api.script([reply('msg_c', 'end_turn', [{ type: 'text', text: 'Saved.' }])]);
    const activities: any[] = [];
    const turn = await new ClaudeAdapter().runTurn({ ...turnInput([...first.messages, message('m2', 'user', 'upkeep')],
      { session: first.turn.session, deliveredMessages: 2 }), longRunning: true }, context(activities));
    expect(turn.session).toBe(first.turn.session);
    expect(JSON.stringify(api.seen[0].messages)).toContain('"tool_use"');
    expect(api.seen[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect(activities.some((a) => a.id === 'messages-session-renewed')).toBe(false);
  });

  it('a session interrupted between a tool call and its result is resumed with that call marked unfinished', async () => {
    const session = MessagesSession.create();
    session.append({ role: 'user', content: 'go' });
    session.append({ role: 'assistant', content: [toolUse] }, 120);
    api.script([reply('msg_r', 'end_turn', [{ type: 'text', text: 'checked' }])]);
    await new ClaudeAdapter().runTurn(turnInput([message('r', 'user', '(This turn was interrupted mid-run.)')],
      { session: session.id, deliveredMessages: 0 }), context());
    const sent = api.seen[0].messages;
    expect(sent.at(-1).role).toBe('user');
    expect(sent.at(-1).content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'toolu_marker', is_error: true });
    expect(sent.at(-1).content.at(-1)).toEqual({ type: 'text', text: '(This turn was interrupted mid-run.)' });
  });

  it('the digest lists tool calls, newest kept, failures marked', () => {
    const digest = toolCallDigest([
      { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 'platform_request', input: { method: 'PATCH', body: { diskGb: 14 } } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'ok' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'b', name: 'pause', input: { minutes: 3 } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b', is_error: true, content: 'no' }] },
    ])!;
    expect(digest).toContain('platform_request({"method":"PATCH","body":{"diskGb":14}})');
    expect(digest).toContain('pause({"minutes":3}) ✗ failed');
  });
});
