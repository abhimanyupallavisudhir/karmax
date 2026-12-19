import { describe, expect, it } from 'vitest';
import { sessionTextPart } from '../src/agent/session-text-part.js';

/**
 * pramana#231: the only full copy of a message whose draft was lost is the
 * host's OpenCode session export, 320 MB of JSON. Its text part is found as
 * the export streams, never parsed whole.
 */
const ANSWER = 'That is a much sharper critique — "i.i.d." noise {is} artificial.\n\n| Kingdom | c. BCE |\n|---|---|\n| Kosala | 900 |\n\n*(Meanwhile … ~40 minutes.)*';
function exported(filler: number) {
  const session = {
    info: { id: 'ses_x' },
    messages: [
      { info: { id: 'msg_1' }, parts: [{ type: 'text', text: 'x'.repeat(filler), id: 'prt_early', sessionID: 'ses_x', messageID: 'msg_1' }] },
      { info: { id: 'msg_2' }, parts: [
        { type: 'reasoning', text: 'thinking {"type": "text"} about it', metadata: { google: { format: 'google-gemini-v1' } }, id: 'prt_think', messageID: 'msg_2' },
        { type: 'text', text: ANSWER, time: { start: 1797656088763, end: 1797656121005 }, id: 'prt_answer', sessionID: 'ses_x', messageID: 'msg_2' },
        { reason: 'stop', type: 'step-finish', id: 'prt_finish', messageID: 'msg_2' },
      ] },
    ],
  };
  return Buffer.from(JSON.stringify(session, null, 2), 'utf8');
}
async function* chunks(buffer: Buffer, size: number) { for (let at = 0; at < buffer.length; at += size) yield buffer.subarray(at, at + size); }

describe('sessionTextPart', () => {
  it('finds a text part by id however the stream is cut, multi-byte characters too', async () => {
    const source = exported(200_000);
    for (const size of [7, 1024, 65_536, source.length]) {
      expect(await sessionTextPart(chunks(source, size), 'prt_answer')).toEqual({ id: 'prt_answer', messageID: 'msg_2', text: ANSWER,
        start: 1797656088763, end: 1797656121005 });
    }
  });

  it('finds nothing for a part that is not text, or not there', async () => {
    expect(await sessionTextPart(chunks(exported(10), 4096), 'prt_think')).toBeUndefined();
    expect(await sessionTextPart(chunks(exported(10), 4096), 'prt_missing')).toBeUndefined();
    await expect(sessionTextPart(chunks(exported(10), 4096), 'prt_x"; drop')).rejects.toThrow(/not an OpenCode part id/);
  });

  it('reads a large export without holding it', async () => {
    // 40 MB before the part: the window it keeps is bounded.
    const source = exported(40 * 1024 * 1024);
    expect((await sessionTextPart(chunks(source, 65_536), 'prt_answer'))?.text).toBe(ANSWER);
  });
});
