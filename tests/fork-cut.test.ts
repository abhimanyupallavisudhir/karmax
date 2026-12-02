import { describe, expect, it } from 'vitest';
import type { Message } from '../src/domain/types.js';
import { forkCut } from '../src/domain/forks.js';

/** Where "Fork from here" cuts a conversation (src/domain/forks.ts forkCut):
 * the one rule the session, transcript, attachments, files and fork history share. */
const at = (ts: number) => 1_800_000_000_000 + ts;
const user = (id: string, ts: number, extra: Partial<Message> = {}): Message => ({ id, role: 'user', text: id, ts: at(ts), ...extra });
const agent = (id: string, ts: number, extra: Partial<Message> = {}): Message =>
  ({ id, role: 'agent', text: id, ts: at(ts), sourceActivity: { turnId: `t-${id}`, id: `native-${id}`, attempt: 1 }, ...extra });
const ids = (messages: Message[]) => messages.map((message) => message.id);

describe('forkCut', () => {
  const talk = [user('m0', 0), agent('a1', 1), user('u2', 2), agent('a3', 3), user('u4', 4)];

  it("ends an agent message's fork with the turn that produced it", () => {
    const cut = forkCut(talk, 'a3', 'do')!;
    expect(ids(cut.kept)).toEqual(['m0', 'a1', 'u2', 'a3']);
    expect(cut).toMatchObject({ last: { id: 'a3' }, skipped: [] });
    expect(cut.resend).toBeUndefined();
  });

  it("ends a person's message's fork before it, to be sent again", () => {
    const cut = forkCut(talk, 'u2', 'do')!;
    expect(ids(cut.kept)).toEqual(['m0', 'a1']);
    expect(cut).toMatchObject({ last: { id: 'a1' }, resend: { id: 'u2' }, skipped: [] });
  });

  it('starts over before the first message', () => {
    const cut = forkCut(talk, 'm0', 'do')!;
    expect(cut).toMatchObject({ kept: [], resend: { id: 'm0' }, skipped: [] });
    expect(cut.last).toBeUndefined();
  });

  it('goes back to the last turn end when the agent read the message with others, and says which it skips', () => {
    const cut = forkCut([user('m0', 0), agent('a1', 1), user('u2', 2), user('u3', 3), agent('a4', 4)], 'u3', 'do')!;
    expect(ids(cut.kept)).toEqual(['m0', 'a1']);
    expect(cut).toMatchObject({ last: { id: 'a1' }, resend: { id: 'u3' } });
    expect(ids(cut.skipped)).toEqual(['u2']);
  });

  it("cuts another agent's session at its own turns, and the shared thread as it had read it", () => {
    const shared = [user('m0', 0), agent('a1', 1), user('u2', 2, { to: ['agent:agent-1'] }),
      agent('r3', 3, { author: 'agent-1' }), user('u4', 4), agent('a5', 5), user('u6', 6)];
    expect(ids(forkCut(shared, 'r3', 'agent-1')!.kept)).toEqual(['m0', 'a1', 'u2', 'r3']);
    // The main agent has read neither u2 nor r3 at the end of its own turn.
    expect(forkCut(shared, 'u4', 'do')).toMatchObject({ last: { id: 'a1' }, resend: { id: 'u4' } });
    expect(ids(forkCut(shared, 'u4', 'do')!.skipped)).toEqual(['u2', 'r3']);
    // Not its message: the caller forks the agent that said it.
    expect(forkCut(shared, 'r3', 'do')).toBeUndefined();
  });

  it('knows no message that is not there', () => {
    expect(forkCut(talk, 'gone', 'do')).toBeUndefined();
  });
});
