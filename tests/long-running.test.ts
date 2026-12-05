import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  IDLE_ROLL_CONTEXT_TOKENS, LONG_RUNNING_GUIDE, PROMPT_CACHE_TTL_MS, WRITE_NOTES_NOW, longRunningSwitchedText, ROLL_CONTEXT_TOKENS, ROLL_TURNS, briefingText, clipped, fromPerson, longRunningOn,
  meterText, NOTES_PRUNE_CHARS, notesSizeText, notesPageContent, pageBodyOf, recentExchanges, rolloverReason, SESSION_RENEWED_TITLES, upkeepText, type SessionMeter,
} from '../src/domain/long-running.js';
import { addUsage, planLongRunningTurn, recordMeter, statusText, readMeter, notesWrittenKey, sessionModeNote } from '../src/activities/long-running.js';
import { briefed, messagesToDeliver } from '../src/agent/history.js';
import { ClaudeStreamUsage } from '../src/agent/claude-stream-usage.js';
import { WikiConflict, buildWikiPromptContext, pageRevision, readWikiPage, renderWikiToc, listWiki, writeWikiPage, parseFrontmatter } from '../src/wiki/wiki.js';
import { Store } from '../src/store/db.js';
import type { Message } from '../src/domain/types.js';
import type { TodoRow } from '../src/domain/todos.js';

/**
 * Long-running mode (wiki features/long-running): the rules that decide when
 * a session is replaced, what a fresh one is handed, and the Notes page.
 */

const meter = (over: Partial<SessionMeter> = {}): SessionMeter => ({ session: 's1', contextTokens: 10_000, turnStartedAt: 0, endedAt: 1_000,
  startedAt: 0, turns: 1, number: 1, ...over });
const msg = (id: string, role: Message['role'], text: string, over: Partial<Message> = {}): Message => ({ id, role, text, ts: 1_796_000_000_000, ...over });

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const step of cleanup.reverse()) await step(); cleanup = []; });

describe('the mode', () => {
  it('is on for a permanent co-ordinator unless set, off for everything else', () => {
    expect(longRunningOn(undefined)).toBe(false);
    expect(longRunningOn({ prompt: 'x' })).toBe(false);
    expect(longRunningOn({ coordinator: { wakeHours: 24 } })).toBe(true);
    expect(longRunningOn({ coordinator: { wakeHours: 24 }, longRunning: false })).toBe(false);
    expect(longRunningOn({ longRunning: true })).toBe(true);
  });
});

describe('when a session is replaced (only ever at a turn boundary)', () => {
  const now = 10_000_000;
  it('keeps a small or recent session, and one it knows nothing of', () => {
    expect(rolloverReason(meter({ endedAt: now - 60_000 }), 's1', now)).toBeUndefined();
    expect(rolloverReason(meter({ contextTokens: IDLE_ROLL_CONTEXT_TOKENS + 1, endedAt: now - 60_000 }), 's1', now)).toBeUndefined();
    expect(rolloverReason(undefined, 's1', now)).toBeUndefined();
    expect(rolloverReason(meter({ contextTokens: 500_000 }), 'other-session', now)).toBeUndefined();
    expect(rolloverReason(meter({ contextTokens: 500_000 }), undefined, now)).toBeUndefined();
  });
  it('replaces a large one, a mid-size one idle past its cache, and a compacted one', () => {
    expect(rolloverReason(meter({ contextTokens: ROLL_CONTEXT_TOKENS, endedAt: now - 1_000 }), 's1', now)).toBe('size');
    expect(rolloverReason(meter({ contextTokens: IDLE_ROLL_CONTEXT_TOKENS, endedAt: now - PROMPT_CACHE_TTL_MS }), 's1', now)).toBe('idle');
    expect(rolloverReason(meter({ contextTokens: IDLE_ROLL_CONTEXT_TOKENS - 1, endedAt: now - PROMPT_CACHE_TTL_MS * 5 }), 's1', now)).toBeUndefined();
    expect(rolloverReason(meter({ contextTokens: 1_000, compacted: true }), 's1', now)).toBe('compacted');
  });
  it('counts turns for a harness that reports no size', () => {
    expect(rolloverReason(meter({ contextTokens: undefined, turns: ROLL_TURNS }), 's1', now)).toBe('size');
    expect(rolloverReason(meter({ contextTokens: undefined, turns: 3, endedAt: now - 60_000 }), 's1', now)).toBeUndefined();
  });
});

describe('what a fresh session is handed', () => {
  const conversation: Message[] = [
    msg('m0', 'user', 'Run the firm.'),
    msg('u1', 'user', 'Ann: old question', { author: 'user:ann', authorLabel: 'Ann' }),
    msg('a1', 'agent', 'old answer'),
    msg('n1', 'user', '(Check-in: it has been 24h)'),
    msg('u2', 'user', 'Ann: Start the rest?\n- Pick: A, B', { author: 'user:ann', authorLabel: 'Ann' }),
    msg('a2', 'agent', 'Started A and B.'),
    msg('u3', 'user', 'Ann: yes, do that', { author: 'user:ann', authorLabel: 'Ann' }),
  ];
  it('quotes the last exchanges with people word for word, not notices or the prompt', () => {
    const recent = recentExchanges(conversation, 6);
    expect(recent.map((m) => m.id)).toEqual(['u1', 'a1', 'u2', 'a2']);
    expect(fromPerson(conversation[3]!)).toBe(false);
    expect(fromPerson(conversation[1]!)).toBe(true);
    const text = briefingText({ status: '- [agent] Ship it (id ship)', messages: conversation, boundary: 6, number: 3, reason: 'idle' });
    expect(text).toMatch(/fresh session 3 .* idle past its cache/);
    expect(text).toContain('### Ann · 2026-');
    expect(text).toContain('Start the rest?\n- Pick: A, B');
    expect(text).not.toContain('Ann: Start the rest');
    expect(text).toContain('### You · ');
    expect(text).toContain('Started A and B.');
    expect(text).not.toContain('Check-in');
    expect(text).not.toContain('yes, do that'); // after the boundary: sent as itself
    expect(text).toContain('- [agent] Ship it (id ship)');
  });
  it('bounds a long message, pointing at the rest', () => {
    const long = 'x'.repeat(20_000);
    const out = clipped(long, 1_000, 'm:a9');
    expect(out.length).toBeLessThan(1_200);
    expect(out).toContain('read_history(around: "m:a9")');
  });
  it('is sent first, then only what the old session never held; indices stay the workflow\'s', () => {
    const input = { messages: conversation, deliveredMessages: 6, briefing: 'MEMORY' };
    expect(briefed(input).map((m) => m.text)).toEqual(['MEMORY', 'Ann: yes, do that']);
    expect(messagesToDeliver({ ...input, session: undefined } as any).map((m) => m.id)).toEqual(['briefing', 'u3']);
    // Resuming, a briefing is never sent.
    expect(messagesToDeliver({ ...input, session: 's1' } as any).map((m) => m.id)).toEqual(['u3']);
  });
  it('lists the open Status items in full, with their section and work status, and counts the finished ones', () => {
    const row = (over: Partial<TodoRow>): TodoRow => ({ id: 'x', title: 'x', section: 'work', owner: 'agent', done: false, createdBy: 'agent', createdAt: 1, updatedAt: 1, changedAt: 1, ...over });
    expect(statusText([row({ id: 'a', title: 'Ship it', body: 'via CI', status: 'working' }), row({ id: 'b', done: true, status: 'done' }),
      row({ id: 'c', deletedAt: 5 }), row({ id: 'd', title: 'Sign the release', status: 'blocked', note: 'waits on the Apple ID' }),
      row({ id: 'e', status: 'dropped', note: 'not needed' }), row({ id: 'f', section: 'you', owner: 'you', title: 'Approve the DNS change' }),
      row({ id: 'g', section: 'answers', title: 'Which region?', body: 'eu-west' })]))
      .toBe('- [needs you] Approve the DNS change (id f)\n- [answers] Which region? (id g)\n  eu-west\n- [work: working] Ship it (id a)\n  via CI\n'
        + '- [work: blocked] Sign the release — waits on the Apple ID (id d)\n2 done (update_status with no items lists them).');
  });
  it('asks the old session to write its Notes first, and says what the meter is', () => {
    expect(upkeepText('size', true)).toMatch(/no Notes yet: write them now with update_notes, as Long-running mode in your instructions says\. .*\(a wiki page\), move its content here/);
    expect(upkeepText('idle', false)).toMatch(/Bring your Notes up to date now/);
    expect(meterText(85_400, 12.345)).toBe('Context: this session holds about 85k tokens (a fresh session starts past 120k); this task has used about $12 of model tokens so far.');
    expect(meterText(undefined, undefined)).toBe('');
  });
  it('says when the Notes have grown past half their cap, and what to drop', () => {
    // ceo #2 (#1231): 33.5k → 42.5k characters in a day, two thirds of its
    // open threads finished, and never asked to prune.
    expect(NOTES_PRUNE_CHARS).toBe(32_000);
    expect(notesSizeText(42_500)).toBe('Your Notes are 42k of 64k characters: drop finished threads and their detail (search_history finds them).');
    expect(notesSizeText(NOTES_PRUNE_CHARS)).toMatch(/^Your Notes are 32k of 64k/);
    expect(notesSizeText(NOTES_PRUNE_CHARS - 1)).toBe('');
    expect(notesSizeText(undefined)).toBe('');
    // A fresh session hears it in its briefing's first paragraph.
    const brief = (notesChars?: number) => briefingText({ messages: [], boundary: 0, number: 2, reason: 'size', ...(notesChars !== undefined ? { notesChars } : {}) });
    expect(brief(42_500).split('\n')[0]).toMatch(/tool output\. Your Notes are 42k of 64k characters: drop finished threads and their detail \(search_history finds them\)\.\)$/);
    expect(brief(10_000)).not.toContain('Your Notes are');
    expect(brief()).not.toContain('Your Notes are');
  });
});

describe('the session size harnesses report', () => {
  it('is the main loop\'s latest request, cache included; sub-agents and compaction counted apart', () => {
    const meterOf = new ClaudeStreamUsage();
    const start = (id: string, usage: object, parent?: string) => ({ type: 'stream_event', parent_tool_use_id: parent ?? null,
      event: { type: 'message_start', message: { id, model: 'claude-opus-5-5', usage } } });
    meterOf.observe(start('r1', { input_tokens: 10, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 2_000, output_tokens: 1 }));
    meterOf.observe(start('r2', { input_tokens: 5, cache_read_input_tokens: 900_000, cache_creation_input_tokens: 0, output_tokens: 1 }, 'tool-1'));
    expect(meterOf.context()).toEqual({ tokens: 52_010 });
    meterOf.observe({ type: 'system', subtype: 'compact_boundary' });
    expect(meterOf.context()).toEqual({ tokens: 52_010, compacted: true });
  });
  it('adds the upkeep step\'s usage to the turn\'s', () => {
    expect(addUsage({ inputTokens: 1, outputTokens: 2, cacheReadTokens: 3 }, { inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 5 }))
      .toEqual({ inputTokens: 11, outputTokens: 22, cacheReadTokens: 33, cacheWriteTokens: 5 });
    expect(addUsage(undefined, { inputTokens: 1, outputTokens: 1 })).toEqual({ inputTokens: 1, outputTokens: 1 });
  });
});

describe('the turn\'s plan and meter', () => {
  async function store() {
    const s = await Store.create(':memory:');
    cleanup.push(() => s.close());
    return s;
  }
  const conversation = [msg('m0', 'user', 'go'), msg('a1', 'agent', 'done'), msg('u2', 'user', 'next', { author: 'user:ann' })];

  it('resumes a session under the thresholds, with the meter for the agent', async () => {
    const s = await store();
    await recordMeter(s, { taskId: 't', speaker: 'do', session: 's1', context: { tokens: 50_000 }, turnStartedAt: 1, now: Date.now() });
    const plan = await planLongRunningTurn(s, { taskId: 't', speaker: 'do', params: { longRunning: true }, messages: conversation, session: 's1',
      deliveredMessages: 2, now: Date.now(), notesEmpty: false });
    expect(plan).toEqual({ boundary: 2, number: 1, meter: expect.stringMatching(/^Context: this session holds about 50k tokens/) });
    expect(await planLongRunningTurn(s, { taskId: 't', speaker: 'do', params: {}, messages: conversation, session: 's1', now: Date.now(), notesEmpty: false })).toBeUndefined();
    // Notes past half their cap: a line of its own (also for a harness that shows its own context meter).
    const large = await planLongRunningTurn(s, { taskId: 't', speaker: 'do', params: { longRunning: true }, messages: conversation, session: 's1',
      deliveredMessages: 2, now: Date.now(), notesEmpty: false, notesChars: 42_500 });
    expect(large?.notes).toBe(notesSizeText(42_500));
    expect(await planLongRunningTurn(s, { taskId: 't', speaker: 'do', params: { longRunning: true }, messages: conversation, session: 's1',
      deliveredMessages: 2, now: Date.now(), notesEmpty: false, notesChars: 20_000 })).not.toHaveProperty('notes');
  });

  it('replaces a large session after an upkeep step, skipped when its last turn wrote the Notes', async () => {
    const s = await store();
    const started = Date.now() - 5_000;
    await recordMeter(s, { taskId: 't', speaker: 'do', session: 's1', context: { tokens: 130_000 }, turnStartedAt: started, now: Date.now() });
    const args = { taskId: 't', speaker: 'do', params: { coordinator: { wakeHours: 24 } }, messages: conversation, session: 's1', deliveredMessages: 2, now: Date.now() };
    const first = await planLongRunningTurn(s, { ...args, notesEmpty: true });
    expect(first).toMatchObject({ reason: 'size', boundary: 2, number: 2, upkeep: expect.stringMatching(/no Notes yet/) });
    await s.kvSet(notesWrittenKey('t'), String(started + 1));
    expect((await planLongRunningTurn(s, { ...args, notesEmpty: false }))?.upkeep).toBeUndefined();
    // The meter then counts a new session.
    await recordMeter(s, { taskId: 't', speaker: 'do', session: 's2', previous: await readMeter(s, 't', 'do'), context: { tokens: 20_000 },
      turnStartedAt: Date.now(), now: Date.now(), renewed: true });
    expect(await readMeter(s, 't', 'do')).toMatchObject({ session: 's2', number: 2, turns: 1, contextTokens: 20_000 });
  });

  it('briefs a turn that starts with no session but a history (a login switch), from after its last answer', async () => {
    const s = await store();
    const plan = await planLongRunningTurn(s, { taskId: 't', speaker: 'do', params: { longRunning: true }, messages: conversation,
      now: Date.now(), notesEmpty: false });
    expect(plan).toMatchObject({ reason: 'switched', boundary: 2, number: 1 });
    expect(plan?.upkeep).toBeUndefined();
    // A session it had and lost (another Claude login took the turn: sessions
    // are login-bound) is said as such, never as a switch to the mode, and
    // starts the next fresh session (ceo #2, 3–4 Dec: two logins in turn).
    await recordMeter(s, { taskId: 't', speaker: 'do', session: 's1', context: { tokens: 90_000 }, turnStartedAt: 1, now: Date.now() });
    const lost = await planLongRunningTurn(s, { taskId: 't', speaker: 'do', params: { longRunning: true }, messages: conversation,
      now: Date.now(), notesEmpty: false });
    expect(lost).toMatchObject({ reason: 'lost', boundary: 2, number: 2 });
    expect(lost?.upkeep).toBeUndefined();
    expect(briefingText({ messages: conversation, boundary: 2, number: 2, reason: 'lost' })).toMatch(/your last session could not be resumed/);
    expect(SESSION_RENEWED_TITLES.lost).toBe('New session — the last one could not be resumed');
    // A first turn has nothing to brief.
    expect(await planLongRunningTurn(s, { taskId: 't', speaker: 'do', params: { longRunning: true }, messages: [conversation[0]!],
      now: Date.now(), notesEmpty: true })).toBeUndefined();
  });
});

describe('Notes as a wiki page', () => {
  function wiki() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-wiki-'));
    cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
  }
  it('is labelled for its task, never default, keeping labels a person added', () => {
    const content = notesPageContent({ task: 1219, title: 'Long "running" mode', body: '# Plan\n- ship', labels: ['task-1219', 'default', 'design'] });
    const fm = parseFrontmatter(content);
    expect(fm.labels).toEqual(['task-1219', 'design']);
    expect(fm.name).toBe('Notes — #1219 Long running mode');
    expect(pageBodyOf(content)).toBe('# Plan\n- ship');
  });
  it('a write naming a revision replaces only that version', () => {
    const root = wiki();
    expect(() => writeWikiPage(root, 'tasks/7/notes', 'v1', 'memory', { baseRevision: 'abc' })).toThrow(WikiConflict);
    const first = writeWikiPage(root, 'tasks/7/notes', 'v1', 'memory', { baseRevision: '' });
    expect(first.revision).toBe(pageRevision('v1'));
    writeWikiPage(root, 'tasks/7/notes', 'v2', 'memory', { baseRevision: first.revision });
    expect(() => writeWikiPage(root, 'tasks/7/notes', 'v3', 'memory', { baseRevision: first.revision })).toThrow(/changed since you read it/);
    expect(readWikiPage(root, 'tasks/7/notes')?.content).toBe('v2');
    // Without one, as before.
    writeWikiPage(root, 'tasks/7/notes', 'v4');
    expect(readWikiPage(root, 'tasks/7/notes')?.content).toBe('v4');
  });
  it('folds tasks/ in the agents\' table of contents', () => {
    const root = wiki();
    writeWikiPage(root, 'guides/deploy', '---\nname: Deploy\n---\nx');
    for (const n of [1, 2, 3]) writeWikiPage(root, `tasks/${n}/notes`, notesPageContent({ task: n, body: 'n' }), 'memory');
    const toc = renderWikiToc(listWiki(root), { scope: 'project', id: 'p1' });
    expect(toc).toContain('[Deploy](guides/deploy)');
    expect(toc).toContain('- tasks/ — 3 pages of individual tasks');
    expect(toc).toContain('read_wiki(scope: "project", id: "p1", path: "tasks")');
    expect(toc).not.toContain('tasks/1/notes');
    expect(toc).not.toContain('Notes — #');
  });
  it('rides in a long-running task\'s inlined pages as given, and the label inlines every page of the task', () => {
    const contentDir = wiki();
    const root = path.join(contentDir, 'wiki', 'project', 'p1');
    writeWikiPage(root, 'tasks/9/notes', notesPageContent({ task: 9, body: 'CURRENT NOTES' }), 'memory');
    writeWikiPage(root, 'tasks/9/design', '---\nname: Design\nlabels: [task-9]\n---\nDESIGN BODY', 'memory');
    const pinned = buildWikiPromptContext({ contentDir, projectId: 'p1', builtinInstructions: '', contextTokens: [],
      pinnedProjectPages: [{ path: 'tasks/9/notes', body: 'PINNED NOTES' }] });
    expect(pinned).toContain('PINNED NOTES');
    expect(pinned).not.toContain('CURRENT NOTES');
    expect(pinned).toContain('- tasks/ — 1 page of individual tasks');
    const tagged = buildWikiPromptContext({ contentDir, projectId: 'p1', builtinInstructions: '', contextTokens: ['[[proj:tag:task-9]]'] });
    expect(tagged).toContain('CURRENT NOTES');
    expect(tagged).toContain('DESIGN BODY');
  });
});

describe('what the guide says (paid on every turn of every long-running task)', () => {
  it('says what a fresh session sees, that any turn may be the last, and what Notes keep and leave out', () => {
    const guide = LONG_RUNNING_GUIDE;
    expect(guide).toMatch(/with no warning when it is lost/);
    expect(guide).toMatch(/sees only your role and task prompt, your Notes, the Status card, the last few exchanges with people and the new messages/);
    expect(guide).toMatch(/search_history and read_history find it only if you know to look/);
    expect(guide).toMatch(/before ending every turn that changed anything/);
    for (const kept of ['standing instructions and preferences people gave in conversation (who, when)', 'promises you made to people',
      'ids, accounts, paths, how to check things', 'why it waits']) expect(guide).toContain(kept);
    expect(guide).toMatch(/Leave out finished work's detail and what the repo, the wiki or the Status card holds/);
    expect(guide).toMatch(/at most 64k characters/);
    // Short: it is in the system prompt of every turn.
    expect(guide.length).toBeLessThan(1_400);
  });
});

describe('a session that began outside the mode hears how it works, once', () => {
  const at = (session: string, turnStartedAt: number) => meter({ session, turnStartedAt });
  const base = { pinned: false, toldAt: 0, inheritsConversation: false, notesEmpty: false };
  it('switched on by someone else: the guide on its next turn, with "write them now" while Notes are empty', () => {
    expect(sessionModeNote({ ...base, session: 's1', meter: at('s1', 100) })).toBe(longRunningSwitchedText(false));
    const empty = sessionModeNote({ ...base, session: 's1', meter: at('s1', 100), notesEmpty: true })!;
    expect(empty).toContain(LONG_RUNNING_GUIDE.trim());
    expect(empty).toMatch(/now in long-running mode/);
    expect(empty.endsWith(WRITE_NOTES_NOW)).toBe(true);
  });
  it('not when its agent switched it on during that session\'s last turn (long_running\'s answer said it), nor once pinned', () => {
    expect(sessionModeNote({ ...base, session: 's1', meter: at('s1', 100), toldAt: 150 })).toBeUndefined();
    // Told in an older session, or before this one's last turn: this one never read it.
    expect(sessionModeNote({ ...base, session: 's2', meter: at('s2', 100), toldAt: 50 })).toBe(longRunningSwitchedText(false));
    expect(sessionModeNote({ ...base, session: 's1', meter: at('s1', 100), pinned: true, notesEmpty: true })).toBeUndefined();
  });
  it('a fork with its source\'s native session (same harness): the guide, and to write Notes from the conversation it inherited', () => {
    expect(sessionModeNote({ ...base, session: 'source-session', inheritsConversation: true, notesEmpty: true }))
      .toBe(longRunningSwitchedText(true));
    // Its source's Notes were copied: the guide alone.
    expect(sessionModeNote({ ...base, session: 'source-session', inheritsConversation: true })).toBe(longRunningSwitchedText(false));
  });
  it('a fork whose conversation arrives as text in a fresh session (another harness, a converted or replayed transcript): write Notes from it', () => {
    // Its system prompt has the guide; its Notes are what will keep the conversation.
    expect(sessionModeNote({ ...base, inheritsConversation: true, notesEmpty: true })).toBe(WRITE_NOTES_NOW);
    expect(sessionModeNote({ ...base, inheritsConversation: true })).toBeUndefined();
    // An ordinary fresh session: nothing.
    expect(sessionModeNote({ ...base, notesEmpty: true })).toBeUndefined();
  });
});
