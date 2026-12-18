import './helpers/isolated-home.js';
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { currentSessionPoint, materializeForkAt, type TurnEnd } from '../src/agent/fork-at.js';
import { validAcpExport } from '../src/agent/remote-acp.js';
import { legacySessionFile, saveSessionContent } from '../src/agent/session-store.js';
import { readSessionCopy } from './helpers/session-copies.js';
import { hostHoldsSession } from '../src/agent/remote-process.js';
import type { Message, Provider } from '../src/domain/types.js';

/** A cut session is placed where a cloud turn takes a session from (the host's
 * home of the login it runs on, or the host's OpenCode exports), from whichever
 * login the source ran on; the source's own history never changes. */
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const home = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fork-at-place-')); dirs.push(dir); return dir; };
const jsonl = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
const UUID = '01a2336e-3098-78a0-9060-1df55adeffa0';
const OPENCODE = 'ses_dcc91351fffeWzlDOanDWgwLm5';

/** One session of two turns, as its harness keeps it on the host. */
const SESSIONS = {
  claude: { session: UUID, end: 'x1', said: 'x1', newest: 'x2', write: (dir: string) => path.join(dir, 'projects', '-elsewhere', `${UUID}.jsonl`),
    content: jsonl([
      { type: 'user', uuid: 'u1', sessionId: UUID, message: { content: 'Begin.' } },
      { type: 'assistant', uuid: 'x1', parentUuid: 'u1', sessionId: UUID, message: { content: [{ type: 'text', text: 'KEPT' }] } },
      { type: 'queue-operation', operation: 'enqueue', sessionId: UUID, content: 'LATER' },
      { type: 'user', uuid: 'u2', parentUuid: 'x1', sessionId: UUID, message: { content: 'LATER' } },
      { type: 'assistant', uuid: 'x2', parentUuid: 'u2', sessionId: UUID, message: { content: [] } }]) },
  codex: { session: UUID, end: 'turn-1', said: 'msg_1', newest: 'turn-2',
    write: (dir: string) => path.join(dir, 'sessions', '2026', '12', '01', `rollout-2026-12-01T21-06-29-${UUID}.jsonl`),
    content: jsonl([
      { type: 'session_meta', payload: { id: UUID, timestamp: '2026-12-01T21:06:29.000Z', history_mode: 'paginated' } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
      { type: 'response_item', payload: { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'KEPT' }] } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-2' } },
      { type: 'response_item', payload: { type: 'message', id: 'msg_2', role: 'user', content: [{ type: 'input_text', text: 'LATER' }] } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-2' } }].map((row, ordinal) => ({ ordinal, ...row }))) },
  opencode: { session: OPENCODE, end: 'msg_2336edd11001AAAAAAAAAAAAAA', said: 'msg_2336edd11001AAAAAAAAAAAAAA', newest: 'msg_2336ee570001BBBBBBBBBBBBBB',
    write: () => legacySessionFile('opencode', OPENCODE),
    content: JSON.stringify({ info: { id: OPENCODE, time: { created: 1 } }, messages: [
      { info: { id: 'msg_2336edd11001AAAAAAAAAAAAAA', role: 'assistant', sessionID: OPENCODE, time: { created: 2 } }, parts: [{ id: 'prt_2336edd11001AAAAAAAAAAAAAA', text: 'KEPT' }] },
      { info: { id: 'msg_2336ee570001BBBBBBBBBBBBBB', role: 'user', sessionID: OPENCODE, time: { created: 3 } }, parts: [{ id: 'prt_2336ee570001BBBBBBBBBBBBBB', text: 'LATER' }] }] }) },
} as const;
type Name = keyof typeof SESSIONS;

function source(provider: Name) {
  const kept = SESSIONS[provider];
  const srcHome = home();
  const file = kept.write(srcHome);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, kept.content);
  return { ...kept, file, srcHome };
}
const last = (said: string): Message => ({ id: 'a1', role: 'agent', text: 'KEPT', ts: 1, sourceActivity: { turnId: 't1', id: said, attempt: 1 } });
const place = (provider: Provider, from: { session: string; srcHome: string; said: string }, more: object = {}) => {
  const forkHome = home();
  return materializeForkAt({ provider, last: last(from.said), session: from.session, srcHome: from.srcHome, forkHome,
    worldPath: '/home/user/world', remote: true, seed: 'task_1:do', ...more }).then((made) => ({ made, forkHome }));
};

describe.each(Object.keys(SESSIONS) as Name[])('%s', (provider) => {
  it('is placed, cut, where a cloud turn on another login takes it from', async () => {
    const from = source(provider);
    const end: TurnEnd = { provider, session: from.session, home: from.srcHome, point: from.end, endedAt: 1 };
    for (const more of [{ end }, {}]) { // with the turn's record, and for a turn from before they were kept
      const { made, forkHome } = await place(provider, from, more);
      if (!('session' in made)) throw new Error(made.reason);
      expect(made.session).not.toBe(from.session);
      let text: string;
      if (provider === 'opencode') {
        const stored = readSessionCopy('opencode', made.session)!;
        expect(validAcpExport(stored, made.session)).toBe(true);
        text = stored.toString();
      } else {
        expect(hostHoldsSession(forkHome, provider, made.session)).toBe(true);
        expect(hostHoldsSession(forkHome, provider, from.session)).toBe(false);
        text = (fs.readdirSync(forkHome, { recursive: true }) as string[]).filter((file) => file.endsWith('.jsonl'))
          .map((file) => fs.readFileSync(path.join(forkHome, file), 'utf8')).join();
      }
      expect(text).toContain('KEPT');
      expect(text).not.toContain('LATER');
      expect((await place(provider, from, more)).made).toEqual(made); // a retry makes the same one
    }
    expect(fs.readFileSync(from.file, 'utf8')).toBe(from.content);
  });

  it('never stands in for a turn it does not hold', async () => {
    const from = source(provider);
    const { made, forkHome } = await place(provider, { ...from, said: 'not-there' });
    expect(made).toEqual({ reason: expect.stringMatching(/does not hold/) });
    expect((fs.readdirSync(forkHome, { recursive: true }) as string[]).filter((file) => file.endsWith('.jsonl'))).toEqual([]);
    expect((await place(provider, { ...from, session: '99999999-9999-4999-8999-999999999999' })).made).toEqual({ reason: 'its history is not kept' });
  });

  it("is where a turn ended only once the host's copy holds that turn", async () => {
    const from = source(provider);
    if (provider === 'opencode') {
      // A copy from before metas is never read for this (it is the whole
      // session, read at every turn's end): no point until its next save.
      expect(currentSessionPoint(provider, from.session, from.srcHome, from.said)).toBeUndefined();
      await saveSessionContent('opencode', from.session, Buffer.from(from.content));
    }
    expect(currentSessionPoint(provider, from.session, from.srcHome, from.said)).toBe(from.newest);
    expect(currentSessionPoint(provider, from.session, from.srcHome, 'said-in-a-turn-not-saved-yet')).toBeUndefined();
  });
});

it("says an agent's sessions cannot be cut", async () => {
  expect((await place('kimi', { session: UUID, srcHome: home(), said: 'x' })).made).toEqual({ reason: 'its history is not kept' });
});
