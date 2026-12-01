import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import { constants as bufferConstants } from 'node:buffer';
import os from 'node:os';
import path from 'node:path';
import { recoverClaudeToolInputs } from '../src/agent/claude-history.js';
import { importWithPanagent, stableImportSessionId } from '../src/agent/panagent.js';
import { claudeCwdSlug } from '../src/agent/fork.js';
const codex = (input: unknown) => [
  { type: 'session_meta', payload: { id: '11111111-1111-4111-8111-111111111111', cwd: '/tmp/source' } },
  { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Remember BLUEBIRD.' }] } },
  { type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'call1', name: 'exec', input } },
  { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call1', output: 'BLUEBIRD' } },
].map(r => JSON.stringify(r)).join('\n') + '\n';
const records = (file: string) => fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
const call = (rs: any[]) => rs.flatMap(r => Array.isArray(r.message?.content) ? r.message.content : []).find(b => b.type === 'tool_use');

describe('Claude imported tool history', () => {
  it.each(["text(await tools.exec_command({cmd: 'pwd'}));", null, [1, 2], 0, false, { command: 'pwd' }])('imports Codex tool input %j', async input => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-import-'));
    try {
      const result = await importWithPanagent({ source: { data: Buffer.from(codex(input)) },
        provider: 'claude', forkHome: home, worldPath: '/tmp/world', mode: 'transcript', native: true });
      if (result.kind !== 'native') throw new Error('expected native');
      const rs = records(path.join(home, 'projects', claudeCwdSlug('/tmp/world'), `${result.sessionId}.jsonl`));
      expect(call(rs)).toMatchObject({ id: 'call1', input: input && typeof input === 'object' && !Array.isArray(input) ? input : { input } });
      expect(JSON.stringify(rs)).toContain('BLUEBIRD');
      expect(JSON.stringify(rs)).toContain('"tool_use_id":"call1"');
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
  // legibench3#18: every failed attempt converted the 44 MB Codex source again
  // under a new random id, leaving fifteen 19 MB copies in a shared login home.
  it('replaces its own copy when one task\'s import of a source is retried', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-import-retry-'));
    try {
      const sessionId = stableImportSessionId('task_a', 'do', 'claude', 'task:task_src:do:codex:source');
      expect(sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(stableImportSessionId('task_a', 'do', 'claude', 'task:task_src:do:codex:source')).toBe(sessionId);
      expect(stableImportSessionId('task_b', 'do', 'claude', 'task:task_src:do:codex:source')).not.toBe(sessionId);
      const options = { source: { data: Buffer.from(codex({ command: 'pwd' })) }, provider: 'claude' as const,
        forkHome: home, worldPath: '/tmp/world', mode: 'transcript' as const, native: true, sessionId };
      for (let attempt = 0; attempt < 3; attempt++)
        expect(await importWithPanagent(options)).toMatchObject({ kind: 'native', sessionId });
      expect(fs.readdirSync(path.join(home, 'projects', claudeCwdSlug('/tmp/world')))).toEqual([`${sessionId}.jsonl`]);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
  it.each([false, true])('recovers malformed history without changing its source (remote=%s)', async remote => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-recovery-'));
    const root = '/tmp/world';
    try {
      const result = await importWithPanagent({ source: { data: Buffer.from(codex('raw input')) },
        provider: 'claude', forkHome: home, worldPath: root, mode: 'transcript', native: true });
      if (result.kind !== 'native') throw new Error('expected native');
      const dir = path.join(home, 'projects', claudeCwdSlug(root));
      const file = path.join(dir, `${result.sessionId}.jsonl`);
      const rs = records(file);
      call(rs).input = 'raw input';
      rs[1].message.content.unshift({ type: 'thinking', thinking: 'Preserved native reasoning', signature: 'opaque-signature' });
      const broken = rs.map(r => JSON.stringify(r)).join('\n') + '\n';
      fs.writeFileSync(file, broken);
      const world: any = { handle: { root, ...(remote ? { version: 2, sealedProviderRef: 'test' } : {}) },
        exec: vi.fn(async () => ({ code: 0, stdout: '', stderr: '' })),
        readFileBuffer: vi.fn(async () => Buffer.from(broken.replaceAll('BLUEBIRD', 'REMOTE-LATEST'))) };
      const repaired = await recoverClaudeToolInputs({ configHome: home, session: result.sessionId, world });
      expect(repaired).toBeTruthy();
      expect(repaired).not.toBe(result.sessionId);
      expect(fs.readFileSync(file, 'utf8')).toBe(broken);
      const fixedFile = path.join(dir, `${repaired}.jsonl`);
      expect(call(records(fixedFile)).input).toEqual({ input: 'raw input' });
      const expected = JSON.parse(broken.replaceAll(result.sessionId, repaired!).split('\n')[1]!);
      expected.message.content.find((b: any) => b.type === 'tool_use').input = { input: 'raw input' };
      if (remote) expected.message.content = JSON.parse(JSON.stringify(expected.message.content).replaceAll('BLUEBIRD', 'REMOTE-LATEST'));
      expect(records(fixedFile)[1]).toEqual(expected);
      if (remote) {
        expect(world.readFileBuffer).toHaveBeenCalledOnce();
        expect(fs.readFileSync(fixedFile, 'utf8')).toContain('REMOTE-LATEST');
        world.exec.mockResolvedValue({ code: 1, stdout: '', stderr: '' });
      }
      expect(await recoverClaudeToolInputs({ configHome: home, session: repaired!, world })).toBeUndefined();
      expect(fs.statSync(fixedFile).mode & 0o077).toBe(0);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
  it('does not fall back to stale local history when the remote read fails', async () => {
    const world: any = { handle: { root: '/tmp/world', version: 2, sealedProviderRef: 'test' },
      exec: async () => ({ code: 0 }), readFileBuffer: async () => { throw new Error('remote transport failed'); } };
    await expect(recoverClaudeToolInputs({ session: '11111111-1111-4111-8111-111111111111',
      configHome: '/tmp/unused-claude-recovery-home', world })).rejects.toThrow('remote transport failed');
  });
  // tavya-error 41e73baa5a24ad6f (pramana, 2026-12-01): a Do agent's history in
  // its Hetzner VM passed 512 MiB, every resume decoded it as one string, and
  // "Cannot create a string longer than 0x1fffffe8 characters" failed each turn.
  describe('a history larger than the longest string', () => {
    const session = '22222222-2222-4222-8222-222222222222';
    const root = '/tmp/world';
    const line = (input: unknown, text = 'x'.repeat(4000)) => JSON.stringify({ type: 'assistant', sessionId: session,
      message: { role: 'assistant', content: [{ type: 'text', text }, { type: 'tool_use', id: 'toolu_1', name: 'Bash', input }] } }) + '\n';
    /** A remote world whose transcript is `base` repeated past `size`, then `tail`;
     * produced a chunk at a time, as an SSH or E2B read gives it. */
    const hugeWorld = (unit: Buffer, size: number, tail: Buffer) => {
      const repeats = unit.length ? Math.ceil(size / unit.length) : 0;
      const total = () => repeats * unit.length + tail.length;
      const reads: Array<{ start: number; end: number } | undefined> = [];
      const world: any = {
        handle: { root, version: 2, sealedProviderRef: 'test' },
        exec: vi.fn(async () => ({ code: 0, stdout: '', stderr: '' })),
        fileSize: vi.fn(async () => total()),
        readFileBuffer: vi.fn(async () => Buffer.concat([...Array.from({ length: repeats }, () => unit), tail])),
        readFileStream: vi.fn((_file: string, range?: { start: number; end: number }) => {
          reads.push(range);
          return (async function* () {
            const start = range?.start ?? 0;
            const end = range?.end ?? total() - 1;
            let offset = 0;
            for (let index = 0; index <= repeats && offset <= end; index++) {
              const chunk = index < repeats ? unit : tail;
              const from = Math.max(start - offset, 0);
              const to = Math.min(end - offset + 1, chunk.length);
              if (to > from) yield chunk.subarray(from, to);
              offset += chunk.length;
            }
          })();
        }),
      };
      return { world, reads, total };
    };
    const unit = Buffer.from(Array.from({ length: 256 }, () => line({ command: 'pwd' })).join(''));

    it('scans it a line at a time, and later only what was appended', async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-huge-'));
      try {
        const size = bufferConstants.MAX_STRING_LENGTH + 1024 * 1024;
        let { world, reads, total } = hugeWorld(unit, size, Buffer.alloc(0));
        expect(total()).toBeGreaterThan(bufferConstants.MAX_STRING_LENGTH);
        expect(await recoverClaudeToolInputs({ session, configHome: home, world })).toBeUndefined();
        expect(world.readFileBuffer).not.toHaveBeenCalled();
        expect(reads).toEqual([{ start: 0, end: total() - 1 }]);
        const scanned = total();
        // The next turn appended a broken record (as only an import could write):
        // it is the only part read again, and it is repaired.
        ({ world, reads, total } = hugeWorld(unit, size, Buffer.from(line('raw input', 'appended'))));
        const before = reads.length;
        world.readFileStream.mockImplementationOnce((file: string, range: any) => {
          reads.push(range);
          return (async function* () { yield Buffer.from('\n' + line('raw input', 'appended')); })();
        });
        // Only the tail is scanned; repairing then needs the whole copy, which
        // is too large for this test to write, so stop it at the first read.
        world.readFileStream.mockImplementationOnce(() => { throw new Error('whole copy read for repair'); });
        await expect(recoverClaudeToolInputs({ session, configHome: home, world })).rejects.toThrow('whole copy read for repair');
        expect(reads.slice(before, before + 1)).toEqual([{ start: scanned - 1, end: total() - 1 }]);
      } finally { fs.rmSync(home, { recursive: true, force: true }); }
    }, 120_000);

    it.each([
      ['a stream', true],
      ['a whole read', false],
    ])('repairs a broken tool input read through %s', async (_name, streamed) => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-stream-'));
      try {
        const broken = Buffer.from(line({ command: 'ls' }) + line('raw input', 'é'.repeat(70_000)) + line(undefined).trimEnd());
        const { world } = hugeWorld(Buffer.alloc(0), 0, broken);
        if (!streamed) { delete world.readFileStream; delete world.fileSize; world.readFileBuffer = vi.fn(async () => broken); }
        const repaired = await recoverClaudeToolInputs({ session, configHome: home, world });
        expect(repaired).toBeTruthy();
        const text = fs.readFileSync(path.join(home, 'projects', claudeCwdSlug(root), `${repaired}.jsonl`), 'utf8');
        expect(text.endsWith('\n')).toBe(false);
        const rs = text.split('\n').map(l => JSON.parse(l));
        expect(rs.map(r => r.sessionId)).toEqual([repaired, repaired, repaired]);
        expect(rs.map(r => call([r]).input)).toEqual([{ command: 'ls' }, { input: 'raw input' }, {}]);
        expect(rs[1].message.content[0].text).toBe('é'.repeat(70_000));
      } finally { fs.rmSync(home, { recursive: true, force: true }); }
    });

    it('scans again from the start when the remembered offset no longer ends a line', async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-marker-'));
      try {
        const clean = Buffer.from(line({ command: 'ls' }));
        expect(await recoverClaudeToolInputs({ session, configHome: home, world: hugeWorld(Buffer.alloc(0), 0, clean).world })).toBeUndefined();
        const marker = path.join(home, '.karmax-history-checked', `${session}.json`);
        expect(JSON.parse(fs.readFileSync(marker, 'utf8'))).toEqual({ bytes: clean.length });
        expect(fs.statSync(marker).mode & 0o077).toBe(0);
        // Another copy of the same length or longer, whose lines fall elsewhere.
        const other = Buffer.from(line('raw input', 'y') + line({ command: 'ls' }));
        expect(await recoverClaudeToolInputs({ session, configHome: home, world: hugeWorld(Buffer.alloc(0), 0, other).world })).toBeTruthy();
      } finally { fs.rmSync(home, { recursive: true, force: true }); }
    });
  });
});
