import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import { bootHarness, type Harness } from './helpers/harness.js';
import { ClaudeAdapter } from '../src/agent/claude.js';
import { isMessagesSession, messagesSessionFile } from '../src/agent/messages-session.js';
import { readMeter } from '../src/activities/long-running.js';

/**
 * Long-running mode on Claude's API-key rail (#1258, wiki features/long-running
 * § Claude on an API key): real Temporal, activities and the real Claude
 * adapter's Messages loop against a stub Anthropic endpoint. The rail keeps
 * its session (#1252), so it behaves as a login's does: an ordinary turn
 * resumes the session — no briefing, no "New session" marker, a meter keyed
 * to it, the prompt cached for an hour — and only the mode's own rules renew
 * it: past 120k tokens after an upkeep step in the old session, or as lost
 * when this host no longer holds it.
 */
describe('long-running mode on a Claude API key', () => {
  let h: Harness;
  let server: http.Server;
  const requests: any[] = [];
  /** The input size the stub reports for its next answers. */
  let reportedInput = 2_000;
  const env = { key: process.env.ANTHROPIC_API_KEY, base: process.env.KARMAX_ANTHROPIC_BASE_URL };

  const textOf = (content: unknown): string => typeof content === 'string' ? content
    : Array.isArray(content) ? content.map((block: any) => block?.type === 'text' ? block.text : '').join('\n') : '';
  const said = (body: any) => textOf(body.messages.at(-1)?.content);

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        const body = JSON.parse(raw || '{}');
        requests.push(body);
        const text = /about to be replaced/.test(said(body)) ? 'Saved.' : 'OK';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: `msg_${requests.length}`, type: 'message', role: 'assistant', model: body.model, stop_reason: 'end_turn',
          usage: { input_tokens: 10, cache_read_input_tokens: reportedInput - 10, output_tokens: 5 }, content: [{ type: 'text', text }] }));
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
  const replies = async (id: string) => (await view(id)).messages.filter((m: any) => m.role === 'agent').length;
  const renewals = async (id: string) => (await h.store.eventsOfType(id, 'session.renewed')).map((event: any) => event.payload);
  const markers = async (id: string) => (await h.store.eventsOfType(id, 'agent.activity')).filter((event: any) => event.payload.id === 'session-renewed');
  const ask = async (id: string, n: number, text: string) => {
    const before = requests.length;
    await h.client.workflow.getHandle(id).signal('followUp', { id: `f${n}`, role: 'user', ts: Date.now(), author: 'user:ann', authorLabel: 'Ann', text });
    await expect.poll(() => replies(id), { timeout: 60_000 }).toBe(n);
    return requests.slice(before);
  };

  it('resumes its session turn after turn, and renews it only by the mode\'s rules', async () => {
    const repo = await h.makeRepo('messages-long-running');
    const project = await h.store.createProject('API-key long-running', { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false });
    const token = (await h.tokens.mintPrincipal('user:a', ['*'], project.id)).token;
    const task = await h.api.createTask(token, { projectId: project.id, title: 'Keep going',
      prompt: 'Remember the word ALPHA, then reply OK.',
      params: { longRunning: true, 'agent:do': { provider: 'claude', model: 'claude-haiku-5-5' } } });
    await expect.poll(() => replies(task.id), { timeout: 60_000 }).toBe(1);
    const session = (await h.store.kvGet(`session:${task.id}:do`))!;
    expect(isMessagesSession(session)).toBe(true);
    expect(await readMeter(h.store, task.id, 'do')).toMatchObject({ session, contextTokens: 2_000, number: 1, turns: 1 });

    // Turn 2 resumes it: turn 1 is in the request, no briefing, no marker, an hour's cache.
    const second = await ask(task.id, 2, 'Also remember BRAVO. Reply OK.');
    expect(second).toHaveLength(1);
    expect(JSON.stringify(second[0].messages)).toContain('ALPHA');
    expect(JSON.stringify(second[0].messages)).not.toMatch(/this is fresh session|just switched/);
    expect(said(second[0])).toMatch(/Context: this session holds about 2k tokens/);
    expect(second[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect(await h.store.kvGet(`session:${task.id}:do`)).toBe(session);
    expect(await renewals(task.id)).toEqual([]);
    expect(await markers(task.id)).toEqual([]);
    expect(await readMeter(h.store, task.id, 'do')).toMatchObject({ session, number: 1, turns: 2 });

    // Turn 3 grows it past 120k (and past the adapter's own 150k bound, which
    // in this mode is the mode's to apply): the next turn renews it.
    reportedInput = 160_000;
    await ask(task.id, 3, 'Also remember CHARLIE. Reply OK.');
    expect(await readMeter(h.store, task.id, 'do')).toMatchObject({ session, contextTokens: 160_000, turns: 3 });
    reportedInput = 3_000;
    const fourth = await ask(task.id, 4, 'Which words? Reply OK.');
    // The upkeep step runs in the old session itself — all of it, not a text copy.
    expect(fourth).toHaveLength(2);
    expect(said(fourth[0])).toMatch(/this session is about to be replaced/);
    expect(JSON.stringify(fourth[0].messages)).toContain('CHARLIE');
    // Then a fresh session: the briefing first, without the old session's turns.
    expect(textOf(fourth[1].messages[0].content)).toMatch(/this is fresh session 2 of this long-running task — your last session had grown large/);
    expect(textOf(fourth[1].messages[0].content)).not.toMatch(/just switched/);
    expect(said(fourth[1])).toContain('Which words?');
    expect(await renewals(task.id)).toEqual([expect.objectContaining({ reason: 'size', number: 2, upkeep: true, previousTokens: 160_000 })]);
    expect(await markers(task.id)).toHaveLength(1);
    const renewed = (await h.store.kvGet(`session:${task.id}:do`))!;
    expect(isMessagesSession(renewed) && renewed !== session).toBe(true);
    expect(await readMeter(h.store, task.id, 'do')).toMatchObject({ session: renewed, number: 2, turns: 1 });

    // Turn 5 resumes the fresh one: no second renewal.
    const fifth = await ask(task.id, 5, 'Reply OK once more.');
    expect(fifth).toHaveLength(1);
    expect(JSON.stringify(fifth[0].messages)).toContain('Which words?');
    expect(await renewals(task.id)).toHaveLength(1);
    expect(await readMeter(h.store, task.id, 'do')).toMatchObject({ session: renewed, number: 2, turns: 2 });

    // A session this host no longer holds is lost: briefed, with no upkeep step.
    fs.rmSync(messagesSessionFile(renewed));
    const sixth = await ask(task.id, 6, 'Still there? Reply OK.');
    expect(sixth).toHaveLength(1);
    expect(textOf(sixth[0].messages[0].content)).toMatch(/this is fresh session 3 of this long-running task/);
    expect(await renewals(task.id)).toEqual([expect.anything(), expect.objectContaining({ reason: 'lost', number: 3, upkeep: false })]);
    await h.client.workflow.getHandle(task.id).cancel().catch(() => undefined);
  }, 300_000);
});
