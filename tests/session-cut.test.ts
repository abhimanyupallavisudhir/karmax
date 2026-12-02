import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cutClaudeTranscript } from '../src/agent/claude-history.js';
import { SessionCutError, cutOpenCodeSession, lastSessionPoint } from '../src/agent/session-cut.js';
import { prepareCodexHistory } from '../src/agent/codex-history.js';

/**
 * Cutting a native session at a turn boundary ("Fork from here"). The records
 * are shaped as the pinned binaries write them (Claude Code 2.1.332, Codex
 * 0.171.0, OpenCode 1.18.35; captured 2026-12-01). In each, the first turn read
 * PELICAN through a tool and the second was told ZEBRA77.
 */
const jsonl = (rows: unknown[]) => Buffer.from(rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
const rows = (content: Buffer) => content.toString('utf8').trim().split('\n').map((line) => JSON.parse(line));

const CLAUDE = 'c1f8b32f-d1f2-400b-abb7-56285aa19d56';
const CLAUDE_NEXT = '86165402-4952-4d85-85fc-747665efbe06';
const claude = () => {
  const base = { sessionId: CLAUDE };
  return jsonl([
    { ...base, type: 'queue-operation', operation: 'enqueue', content: 'Read note.txt' },
    { ...base, type: 'user', uuid: 'u1', parentUuid: null, message: { role: 'user', content: 'Read note.txt' } },
    { ...base, type: 'attachment', uuid: 't1', parentUuid: 'u1', attachment: { type: 'environment' } },
    { ...base, type: 'assistant', uuid: 'x1', parentUuid: 't1', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} }] } },
    { ...base, type: 'user', uuid: 'r1', parentUuid: 'x1', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'PELICAN' }] } },
    { ...base, type: 'assistant', uuid: 'x2', parentUuid: 'r1', message: { content: [{ type: 'text', text: 'done.' }] } },
    // The agent spoke, then made its closing call: the turn's end is past its last text.
    { ...base, type: 'assistant', uuid: 'x3', parentUuid: 'x2', message: { content: [{ type: 'tool_use', id: 'toolu_2', name: 'open_pr', input: {} }] } },
    { ...base, type: 'user', uuid: 'r2', parentUuid: 'x3', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_2', content: 'ok' }] } },
    { type: 'last-prompt', sessionId: CLAUDE, lastPrompt: 'Read note.txt' },
    // The next prompt is queued before its own entry is written.
    { ...base, type: 'queue-operation', operation: 'enqueue', content: 'The later code word is ZEBRA77' },
    { ...base, type: 'queue-operation', operation: 'dequeue' },
    { ...base, type: 'user', uuid: 'u2', parentUuid: 'r2', message: { role: 'user', content: 'The later code word is ZEBRA77' } },
    { type: 'api-request-blob', content: 'ZEBRA77' },
    { ...base, type: 'assistant', uuid: 'x4', parentUuid: 'u2', message: { content: [{ type: 'text', text: 'ok.' }] } },
    { type: 'last-prompt', sessionId: CLAUDE, lastPrompt: 'The later code word is ZEBRA77' },
  ]);
};

async function cutClaude(content: Buffer, opts: { through: string; exact?: boolean }): Promise<Buffer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-cut-'));
  try {
    const [source, file] = [path.join(dir, 'source.jsonl'), path.join(dir, 'cut', 'next.jsonl')];
    fs.writeFileSync(source, content);
    await cutClaudeTranscript(source, file, { session: CLAUDE, next: CLAUDE_NEXT, ...opts });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(source)).toEqual(content);
    return fs.readFileSync(file);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('Claude Code', () => {
  it('keeps everything through a recorded turn end, under a new id, and nothing after it', async () => {
    const cut = await cutClaude(claude(), { through: 'r2', exact: true });
    expect(cut.toString()).toContain('PELICAN');
    expect(cut.toString()).not.toContain('ZEBRA77');
    expect(cut.toString()).not.toContain(CLAUDE);
    expect(rows(cut).at(-1)).toMatchObject({ uuid: 'r2', sessionId: CLAUDE_NEXT });
  });

  it("finds the turn's end from something it said, stopping before the next prompt is queued", async () => {
    const cut = await cutClaude(claude(), { through: 'x2' });
    expect(rows(cut).at(-1).uuid).toBe('r2');
    expect(cut.toString()).not.toContain('ZEBRA77');
  });

  it('does not extend an exact point', async () => {
    expect(rows(await cutClaude(claude(), { through: 'x2', exact: true })).at(-1).uuid).toBe('x2');
  });

  it('refuses a point the session does not hold', async () => {
    await expect(cutClaude(claude(), { through: 'gone' })).rejects.toThrow(SessionCutError);
  });

  it("names the newest entry of the agent's own chain as its point", () => {
    const side = jsonl([{ type: 'assistant', uuid: 'side', isSidechain: true, sessionId: CLAUDE }, { type: 'cost-state' }]);
    expect(lastSessionPoint('claude', Buffer.concat([claude(), side]))).toBe('x4');
  });
});

const CODEX = '01a2336e-3098-78a0-9060-1df55adeffa0';
const codexRows = () => [
  { type: 'session_meta', payload: { id: CODEX, timestamp: '2026-12-01T21:06:29.000Z', history_mode: 'paginated' } },
  { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
  { type: 'turn_context', payload: { turn_id: 'turn-1' } },
  { type: 'response_item', payload: { type: 'function_call_output', id: 'fco_1', output: 'PELICAN' } },
  { type: 'response_item', payload: { type: 'message', role: 'assistant', id: 'msg_done', content: [{ type: 'output_text', text: 'done.' }] } },
  { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
  { type: 'event_msg', payload: { type: 'thread_settings_applied' } },
  { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-2' } },
  { type: 'response_item', payload: { type: 'message', role: 'user', id: 'msg_user', content: [{ type: 'input_text', text: 'ZEBRA77' }] } },
  { type: 'response_item', payload: { type: 'message', role: 'assistant', id: 'msg_ok', content: [] } },
  { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-2' } },
];
const codex = (list: unknown[] = codexRows()) => jsonl(list.map((row, ordinal) => ({ ordinal, ...(row as object) })));
const cutCodex = (through: string, content = codex()) => prepareCodexHistory(CODEX,
  async () => ({ file: `rollout-2026-12-01T21-06-29-${CODEX}.jsonl`, content }), { through });

describe('Codex', () => {
  it.each([['turn-1'], ['msg_done']])('keeps the whole turn %s names, under a new identity', async (through) => {
    const cut = (await cutCodex(through))!;
    const kept = rows(cut.content);
    expect(cut.session).not.toBe(CODEX);
    expect(kept[0].payload.id).toBe(cut.session);
    expect(kept.at(-1).payload).toEqual({ type: 'task_complete', turn_id: 'turn-1' });
    expect(kept.map((row) => row.ordinal)).toEqual(kept.map((_, i) => i));
    expect(cut.content.toString()).toContain('PELICAN');
    expect(cut.content.toString()).not.toContain('ZEBRA77');
    // A retry makes the same copy; another point makes another one.
    expect((await cutCodex(through))!.session).toBe(cut.session);
    expect((await cutCodex('turn-2'))!.session).not.toBe(cut.session);
  });

  it('ends a turn that was killed before it could finish where the next begins', async () => {
    const killed = codexRows().filter((row) => !(row.payload.type === 'task_complete' && (row.payload as any).turn_id === 'turn-1'));
    const cut = (await cutCodex('turn-1', codex(killed)))!;
    expect(cut.content.toString()).toContain('msg_done');
    expect(cut.content.toString()).not.toContain('turn-2');
  });

  it('refuses a point the rollout does not hold, and names its newest turn', async () => {
    await expect(cutCodex('gone')).rejects.toThrow(/does not hold/);
    expect(lastSessionPoint('codex', codex())).toBe('turn-2');
  });
});

const openCode = () => {
  const session = 'ses_dcc91351fffeWzlDOanDWgwLm5';
  const message = (id: string, role: string, created: number, parts: object[], parentID?: string) => ({
    info: { id, role, sessionID: session, time: { created }, ...(parentID ? { parentID } : {}) },
    parts: parts.map((part, i) => ({ id: `prt_${id.slice(4)}${i}`, sessionID: session, messageID: id, ...part })) });
  return { info: { id: session, title: 'note', time: { created: 1, updated: 9 }, revert: { messageID: 'msg_2336ee570001user2' },
    share: { url: 'https://example.com' }, summary: { files: 1 } }, messages: [
    message('msg_2336ecb04001user1', 'user', 1, [{ type: 'text', text: 'Read note.txt' }]),
    message('msg_2336ecd6a001step1', 'assistant', 2, [{ type: 'tool', callID: 'call_1',
      // Pruned from the model's view after the cut: at the cut it was still there.
      state: { status: 'completed', output: 'PELICAN', time: { start: 2, end: 2, compacted: 8 } } }], 'msg_2336ecb04001user1'),
    message('msg_2336edd11001done1', 'assistant', 3, [{ type: 'text', text: 'done' }], 'msg_2336ecb04001user1'),
    message('msg_2336ee570001user2', 'user', 7, [{ type: 'text', text: 'ZEBRA77' }]),
    message('msg_2336ee7f1001done2', 'assistant', 8, [{ type: 'text', text: 'ok' }], 'msg_2336ee570001user2'),
  ] };
};

describe('OpenCode', () => {
  const content = () => Buffer.from(JSON.stringify(openCode()));

  it('keeps the messages through the turn, every id new but still in order, and their links intact', () => {
    const cut = cutOpenCodeSession(content(), { through: 'msg_2336edd11001done1', exact: true, seed: 'fork' });
    const out = JSON.parse(cut.content.toString());
    expect(out.info.id).toBe(cut.session);
    expect(cut.session).toMatch(/^ses_/);
    expect(out.messages).toHaveLength(3);
    expect(cut.content.toString()).toContain('PELICAN');
    expect(cut.content.toString()).not.toContain('ZEBRA77');
    for (const message of openCode().messages) {
      expect(cut.content.toString()).not.toContain(message.info.id);
      for (const part of message.parts) expect(cut.content.toString()).not.toContain(part.id);
    }
    const ids = out.messages.map((message: any) => message.info.id);
    expect([...ids].sort()).toEqual(ids);
    expect(out.messages[2].info.parentID).toBe(ids[0]);
    for (const message of out.messages) for (const part of message.parts)
      expect([part.messageID, part.sessionID]).toEqual([message.info.id, cut.session]);
    // A retry makes the same copy; another fork makes another one.
    expect(cutOpenCodeSession(content(), { through: 'msg_2336edd11001done1', exact: true, seed: 'fork' }).session).toBe(cut.session);
    expect(cutOpenCodeSession(content(), { through: 'msg_2336edd11001done1', exact: true, seed: 'other' }).session).not.toBe(cut.session);
  });

  it('undoes what happened to the kept part after the cut', () => {
    const out = JSON.parse(cutOpenCodeSession(content(), { through: 'msg_2336edd11001done1', exact: true, seed: 'fork' }).content.toString());
    expect(out.messages[1].parts[0].state.time).toEqual({ start: 2, end: 2 });
    for (const key of ['revert', 'share', 'summary']) expect(out.info).not.toHaveProperty(key);
  });

  it("extends something the turn said to the turn's end", () => {
    const out = JSON.parse(cutOpenCodeSession(content(), { through: 'msg_2336ecd6a001step1', seed: 'fork' }).content.toString());
    expect(out.messages).toHaveLength(3);
  });

  it('refuses a point the session does not hold, and names its newest message', () => {
    expect(() => cutOpenCodeSession(content(), { through: 'gone', seed: 'fork' })).toThrow(SessionCutError);
    expect(lastSessionPoint('opencode', content())).toBe('msg_2336ee7f1001done2');
  });
});
