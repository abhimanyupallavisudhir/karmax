import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { bootHarness, type Harness } from './helpers/harness.js';
import { ClaudeAdapter } from '../src/agent/claude.js';
import { isMessagesSession, messagesSessionFile } from '../src/agent/messages-session.js';
import fs from 'node:fs';

/**
 * #1252 end to end: real Temporal, activities, worktree worlds and the real
 * Claude adapter on an API key (the Messages API loop) against a stub
 * Anthropic endpoint that answers by what each request holds. Turn 2 must see
 * turn 1's tool call and result; a fork at turn 1's reply (the `fork-claude`
 * canary) knows ALPHA, said before its cut, and not BRAVO, said after.
 */
describe('Claude on an API key keeps its conversation across turns and forks', () => {
  let h: Harness;
  let server: http.Server;
  const requests: any[] = [];
  const env = { key: process.env.ANTHROPIC_API_KEY, base: process.env.KARMAX_ANTHROPIC_BASE_URL };

  const textOf = (content: unknown): string => typeof content === 'string' ? content
    : Array.isArray(content) ? content.map((block: any) => block?.type === 'text' ? block.text : '').join('\n') : '';
  /** The message of the canary's former long-step scenario (until #1790): 200 lines, ~19 KB, two emoji a line. */
  const LONG = Array.from({ length: 200 }, (_, i) => `${String(i + 1).padStart(4, '0')} 😀 canary m000001 lorem ipsum dolor sit amet consectetur adipiscing elit sed do 🚀🧪`).join('\n');
  /** The model: a tool call for ALPHA, then OK; OK for BRAVO; the words it can see when asked. */
  function answer(body: any) {
    const last = body.messages.at(-1);
    const said = textOf(last.content);
    const earlier = JSON.stringify(body.messages.slice(0, -1));
    const content = /LONGSTEP/.test(said) ? [{ type: 'text', text: LONG }]
      : (Array.isArray(last.content) && last.content.some((b: any) => b?.tool_use_id === 'toolu_alpha'))
      ? [{ type: 'text', text: 'OK' }]
      : /List every word/.test(said)
        ? [{ type: 'text', text: ['ALPHA', 'BRAVO'].filter((word) => earlier.includes(`word ${word}`)).join(' ') || 'NONE' }]
        : /word ALPHA/.test(said)
          ? [{ type: 'thinking', thinking: '', signature: 'sig-alpha' },
            { type: 'tool_use', id: 'toolu_alpha', name: 'not_a_real_tool', input: { note: 'ALPHA' } }]
          : [{ type: 'text', text: 'OK' }];
    return { id: `msg_${requests.length}`, type: 'message', role: 'assistant', model: body.model,
      stop_reason: content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn',
      usage: { input_tokens: 50, cache_read_input_tokens: 0, output_tokens: 5 }, content };
  }

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        const body = JSON.parse(raw || '{}');
        requests.push(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(answer(body)));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test';
    process.env.KARMAX_ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    h = await bootHarness('claude', new ClaudeAdapter());
  }, 60_000);
  afterAll(async () => {
    await h?.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (env.key === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = env.key;
    if (env.base === undefined) delete process.env.KARMAX_ANTHROPIC_BASE_URL; else process.env.KARMAX_ANTHROPIC_BASE_URL = env.base;
  });

  const view = (id: string) => h.client.workflow.getHandle(id).query<any>('view');
  const agentSaid = (current: any) => current.messages.filter((m: any) => m.role === 'agent');

  it('resumes turn 1 natively in turn 2, and a fork at turn 1 knows only what came before it', async () => {
    const repo = await h.makeRepo('messages-session');
    const project = await h.store.createProject('Messages sessions', { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false });
    const token = (await h.tokens.mintPrincipal('user:a', ['*'], project.id)).token;
    const task = await h.api.createTask(token, { projectId: project.id, title: 'Two turns',
      prompt: 'Remember the word ALPHA. Note it with a tool, then reply OK.',
      params: { 'agent:do': { provider: 'claude', model: 'claude-haiku-5-5' } } });
    await expect.poll(async () => agentSaid(await view(task.id)).length, { timeout: 60_000 }).toBe(1);
    const firstReply = agentSaid(await view(task.id))[0];
    const session = await h.store.kvGet(`session:${task.id}:do`);
    expect(isMessagesSession(session ?? undefined)).toBe(true);

    const before = requests.length;
    await h.client.workflow.getHandle(task.id).signal('followUp', { id: 'f1', role: 'user', ts: Date.now(),
      text: 'Also remember the word BRAVO. Reply OK.' });
    await expect.poll(async () => agentSaid(await view(task.id)).length, { timeout: 60_000 }).toBe(2);
    // Turn 2 continued turn 1's conversation: its tool call, its result and its thinking are there.
    const second = requests.slice(before).find((body) => /word BRAVO/.test(JSON.stringify(body.messages.at(-1))))!;
    const blocks = second.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : []));
    expect(blocks.find((b: any) => b.type === 'tool_use')).toMatchObject({ id: 'toolu_alpha', name: 'not_a_real_tool' });
    expect(blocks.find((b: any) => b.type === 'tool_result')).toMatchObject({ tool_use_id: 'toolu_alpha', is_error: true });
    expect(await h.store.kvGet(`session:${task.id}:do`)).toBe(session);

    // Fork from here, at turn 1's reply.
    const sourceFile = fs.readFileSync(messagesSessionFile(session!), 'utf8');
    const fork = await h.api.forkTaskAgent(token, { taskId: task.id, role: 'do', at: firstReply.id,
      title: 'Fork at turn 1', message: 'List every word I asked you to remember, separated by spaces, and nothing else.' });
    await expect.poll(async () => agentSaid(await view(fork.id)).at(-1)?.text, { timeout: 90_000 }).toBe('ALPHA');
    const forkSession = await h.store.kvGet(`session:${fork.id}:do`);
    expect(isMessagesSession(forkSession ?? undefined)).toBe(true);
    expect(forkSession).not.toBe(session);
    // Natively: its request held turn 1's tool call, and nothing of turn 2.
    const forked = requests.find((body) => /List every word/.test(JSON.stringify(body.messages.at(-1))))!;
    expect(JSON.stringify(forked.messages)).toContain('toolu_alpha');
    expect(JSON.stringify(forked.messages)).not.toContain('BRAVO');
    expect((await h.store.eventsOfType(fork.id, 'session.forked')).map((e) => e.payload)).toContainEqual(expect.objectContaining({ native: true }));
    // The source's session is its own still.
    expect(fs.readFileSync(messagesSessionFile(session!), 'utf8')).toBe(sourceFile);
    await h.client.workflow.getHandle(fork.id).cancel().catch(() => undefined);
    await h.client.workflow.getHandle(task.id).cancel().catch(() => undefined);
  }, 240_000);

  // The staging canary's long-step (#1105), at no model cost: a 19 KB message dense with emoji is kept whole as
  // one message, and no step holds half an emoji. On PostgreSQL the step store is tests/agent-steps.test.ts's.
  it('keeps a 19 KB emoji message whole, with no half emoji in its steps', async () => {
    const repo = await h.makeRepo('messages-long');
    const project = await h.store.createProject('Messages long', { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false });
    const token = (await h.tokens.mintPrincipal('user:a', ['*'], project.id)).token;
    const task = await h.api.createTask(token, { projectId: project.id, title: 'Long step', prompt: 'LONGSTEP: reply with the 200 lines.',
      params: { 'agent:do': { provider: 'claude', model: 'claude-haiku-5-5' } } });
    await expect.poll(async () => agentSaid(await view(task.id)).length, { timeout: 60_000 }).toBe(1);
    expect(agentSaid(await view(task.id))[0].text).toBe(LONG);
    const steps = (await h.store.eventsOfType(task.id, 'agent.activity')).filter((e: any) => e.payload?.kind === 'message');
    expect(steps.length).toBeGreaterThan(0);
    const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
    for (const step of steps) expect(lone.test(JSON.stringify((step as any).payload)), 'a step holds half an emoji').toBe(false);
    await h.client.workflow.getHandle(task.id).cancel().catch(() => undefined);
  }, 120_000);
});
