import { describe, expect, it } from 'vitest';
import { CHARS_PER_TOKEN, DEFAULT_WINDOW_TOKENS, MAX_HANDED_CHARS, contextBudget, familyWindowTokens } from '../src/domain/context-budget.js';
import { HANDED_MAX_CHARS, HANDED_TAIL_CHARS, REFUSED_TAIL_CHARS, boundHanded, clampBriefing, conversationDigest, handedBriefingText,
  rollContextTokens, rolloverReason, ROLL_CONTEXT_TOKENS, type SessionMeter } from '../src/domain/long-running.js';
import { isImageRefusal, isUnsendableSession } from '../src/agent/limits.js';
import { ClaudeStreamUsage } from '../src/agent/claude-stream-usage.js';
import { modelWindowTokens, resetModelPrices } from '../src/agent/model-prices.js';
import type { Message } from '../src/domain/types.js';

/**
 * A conversation never outgrows the model (wiki features/long-running § A
 * conversation never outgrows the model; #1899): what a starting session is
 * handed is derived from the model's window, bounded by construction whatever
 * the Status card or conversation hold, and every provider's "too large" is
 * recognised so the turn renews instead of stopping for a person.
 */
const msg = (id: string, role: Message['role'], text: string, extra: Partial<Message> = {}): Message => ({ id, role, text, ts: Date.UTC(2026, 11, 31, 12, Number(id.replace(/\D/g, '')) % 60), ...extra });
const long = (pairs: number, size: number): Message[] => [
  msg('m0', 'user', 'Build the site.'),
  ...Array.from({ length: pairs }, (_, i) => [
    msg(`u${i}`, 'user', `Ann: note ${i}\n${'n'.repeat(size)}`, { author: 'user:ann', authorLabel: 'Ann' }),
    msg(`a${i}`, 'agent', `done ${i}\n${'d'.repeat(size)}`),
  ]).flat(),
];

describe("the budget follows the model's window", () => {
  it('a 200k model keeps the bounds tavya used before (#1898); smaller windows get proportionally less', () => {
    const claude = contextBudget(200_000);
    expect(claude.handedMax).toBe(HANDED_MAX_CHARS);
    expect(claude.handedTail).toBe(HANDED_TAIL_CHARS);
    expect(claude.refusedTails[0]).toBe(REFUSED_TAIL_CHARS);
    // A larger window does not make a larger first message wise.
    expect(contextBudget(1_000_000).handedMax).toBe(MAX_HANDED_CHARS);
    const small = contextBudget(32_000);
    expect(small.handedMax).toBe(32_000 * CHARS_PER_TOKEN * 0.4);
    expect(small.handedMax / CHARS_PER_TOKEN).toBeLessThan(32_000 / 2);
    expect(small.renewAtTokens).toBe(30_400);
    // Each refusal hands less; the last is little more than the newest message.
    for (const budget of [claude, small, contextBudget(8_000)]) {
      const tails = budget.refusedTails;
      expect(tails.length).toBe(3);
      expect(tails[0]!).toBeLessThan(budget.handedTail);
      expect(tails[1]!).toBeLessThan(tails[0]!);
      expect(tails[2]!).toBeLessThanOrEqual(2_000);
    }
    expect(contextBudget(undefined).windowTokens).toBe(DEFAULT_WINDOW_TOKENS);
    expect(contextBudget(0).windowTokens).toBe(DEFAULT_WINDOW_TOKENS);
  });

  it("knows a model's window from its family when the catalogue cannot say, and never waits on the network", () => {
    resetModelPrices();
    const previous = process.env.KARMAX_OPENROUTER_API_URL;
    process.env.KARMAX_OPENROUTER_API_URL = 'http://127.0.0.1:9/never';
    try {
      expect(familyWindowTokens('claude-opus-5-5')).toBe(200_000);
      expect(modelWindowTokens('claude-opus-5-5[1m]')).toBe(1_000_000);
      expect(modelWindowTokens('openrouter/google/gemini-3-pro')).toBe(1_000_000);
      expect(modelWindowTokens('gpt-6.2-sol')).toBe(272_000);
      expect(modelWindowTokens('some-lab/unknown-7b')).toBe(DEFAULT_WINDOW_TOKENS);
      expect(modelWindowTokens(undefined)).toBe(DEFAULT_WINDOW_TOKENS);
    } finally {
      if (previous === undefined) delete process.env.KARMAX_OPENROUTER_API_URL; else process.env.KARMAX_OPENROUTER_API_URL = previous;
      resetModelPrices();
    }
  });

  it('long-running mode rolls a small-window session at three fifths of its window, a large one at 120k', () => {
    expect(rollContextTokens(undefined)).toBe(ROLL_CONTEXT_TOKENS);
    expect(rollContextTokens(1_000_000)).toBe(ROLL_CONTEXT_TOKENS);
    expect(rollContextTokens(128_000)).toBe(76_800);
    const meter = (tokens: number, window?: number): SessionMeter => ({ session: 's', contextTokens: tokens, turnStartedAt: 0, endedAt: Date.now(),
      startedAt: 0, turns: 3, number: 1, ...(window ? { window } : {}) });
    expect(rolloverReason(meter(80_000), 's', Date.now())).toBeUndefined();
    expect(rolloverReason(meter(80_000), 's', Date.now(), 128_000)).toBe('size');
    // The harness's own report of the window wins over the catalogue's.
    expect(rolloverReason(meter(80_000, 128_000), 's', Date.now(), 1_000_000)).toBe('size');
  });
});

describe('what a starting session reads is bounded by construction', () => {
  it("a briefing of any size — a co-ordinator's 122k Status card, a huge working memory — is held to its room, sections and all", () => {
    const status = Array.from({ length: 2_000 }, (_, i) => `- [working] thread ${i}: ${'x'.repeat(50)}`).join('\n');
    const briefing = `(tavya: you are a fork of task #42's Agent.)\n\n## Its working memory\n${'w'.repeat(64_000)}\n\n## Its Status card\n${status}\n\n## Its last exchanges\n${'e'.repeat(24_000)}`;
    expect(briefing.length).toBeGreaterThan(200_000);
    for (const max of [160_000, 40_000, 10_000, 2_000]) {
      const clamped = clampBriefing(briefing, max);
      expect(clamped.length).toBeLessThanOrEqual(max + 400);
      expect(clamped).toMatch(/^\(tavya: you are a fork/);
      for (const heading of ['## Its working memory', '## Its Status card', '## Its last exchanges']) expect(clamped).toContain(heading);
    }
    expect(clampBriefing('short', 100)).toBe('short');
  });

  it('the handed briefing holds the Status card, outline and exchanges to its max, and the whole first message stays within the budget', () => {
    const messages = long(600, 3_000); // 3.6M characters
    const status = 'card line\n'.repeat(15_000); // 150k
    for (const window of [1_000_000, 200_000, 128_000, 32_000]) {
      const budget = contextBudget(window);
      const bound = boundHanded(messages, 0, { max: budget.handedMax, tail: budget.handedTail })!;
      const text = handedBriefingText({ messages, from: 0, bound, reason: 'too-large', status, max: budget.handedMax - budget.handedTail });
      const handed = text.length + messages.slice(bound.tailStart).reduce((sum, m) => sum + m.text.length, 0);
      expect(handed).toBeLessThanOrEqual(budget.handedMax + 1_000);
      expect(text).toContain('Status card');
      expect(text).toContain('update_status with no items reads the whole card');
    }
  });

  it('an outline names each left-out message by id and first words, newest kept when they do not all fit', () => {
    const messages = long(50, 500).slice(1);
    const digest = conversationDigest(messages, 4_000);
    const lines = digest.split('\n');
    expect(digest.length).toBeLessThanOrEqual(4_000);
    expect(lines[0]).toMatch(/^\(\d+ earlier messages not listed: search_history finds them\.\)$/);
    expect(lines.at(-1)).toMatch(/^- 2026-12-31 12:\d\d UTC · You \[m:a49\]: done 49 d+…$/);
    expect(digest).toContain('Ann [m:u49]: note 49');
    expect(conversationDigest(messages.slice(0, 2), 4_000).split('\n')).toHaveLength(2);
    expect(conversationDigest([], 4_000)).toBe('');
  });
});

describe("every provider's word for too large is recognised (so the turn renews instead of stopping)", () => {
  it.each([
    ['Anthropic', 'Claude provider invalid_request: Prompt is too long'],
    ['Anthropic, numbers', 'prompt is too long: 210000 tokens > 200000 maximum'],
    ['Anthropic, output room', 'input length and `max_tokens` exceed context limit: 190000 + 32000 > 200000, decrease input length or `max_tokens` and try again'],
    ['Claude Code compaction', 'Error during compaction: Error: Conversation too long. Press esc twice to go up a few messages and try again.'],
    ['OpenAI', "Your input exceeds the context window of this model. Please adjust your input and try again."],
    ['OpenAI code', 'context_length_exceeded'],
    ['OpenRouter', "This endpoint's maximum context length is 131072 tokens. However, you requested about 140000 tokens"],
    ['Codex', "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying."],
    ['Gemini', 'The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).'],
    ['xAI', "This model's maximum prompt length is 131072 but the request contains 150000 tokens."],
    ['Kimi', 'Invalid request: Your request exceeded model token limit: 262144'],
    ['Groq', 'Please reduce the length of the messages or completion.'],
    ['OpenCode images', 'Internal error: {"code":413,"message":"Downloaded image content cannot exceed 30MB"}'],
  ])('%s', (_provider, text) => {
    expect(isUnsendableSession(text)).toBe(true);
  });
  it('never a rate limit or an ordinary failure', () => {
    for (const text of ['Rate limit reached for gpt-6 on tokens per min (TPM): Limit 30000', 'Too many tokens, please wait before trying again.',
      'Claude usage limit reached', 'Network connection lost.', 'Request too slow'])
      expect(isUnsendableSession(text)).toBe(false);
  });
  it('tells a refusal over pictures apart: they go on as files', () => {
    expect(isImageRefusal('Internal error: {"code":413,"message":"Downloaded image content cannot exceed 30MB"}')).toBe(true);
    expect(isImageRefusal('too many images in the request')).toBe(true);
    expect(isImageRefusal('Prompt is too long')).toBe(false);
  });
});

describe('harnesses report the model window', () => {
  it("Claude Code's result names it in modelUsage", () => {
    const meter = new ClaudeStreamUsage();
    meter.observe({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'r1', model: 'claude-opus-5-5', usage: { input_tokens: 10, cache_read_input_tokens: 90_000 } } } });
    meter.observe({ type: 'result', modelUsage: { 'claude-haiku-5-5': { contextWindow: 200_000 }, 'claude-opus-5-5': { contextWindow: 1_000_000 } } });
    expect(meter.context()).toEqual({ tokens: 90_010, window: 1_000_000 });
  });
});
