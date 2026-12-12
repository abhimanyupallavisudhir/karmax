// Saving a stream into a world in bounded pieces (src/world/stream-to-world.ts):
// how generate saves a clip larger than any JSON answer (#1396).
import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { MemoryWorldProvider } from '../src/world/memory.js';
import { NoneWorldProvider } from '../src/world/none.js';
import { writeWorldStream } from '../src/world/stream-to-world.js';
import type { World } from '../src/world/types.js';

async function* pieces(data: Buffer, size: number, failAfter?: number) {
  for (let offset = 0; offset < data.length; offset += size) {
    if (failAfter !== undefined && offset >= failAfter) throw new Error('connection reset');
    yield data.subarray(offset, offset + size);
  }
}

/** The same world without its native stream: as a remote world saves, in pieces through its file API and commands. */
const piecewise = (world: World): World => { const view = Object.create(world) as World; view.writeFileStream = undefined; return view; };

describe.each([['on this host\'s disk', (world: World) => world], ['in pieces, as a remote world', piecewise]])('writeWorldStream %s', (_, as) => {
  it('saves a file larger than one piece byte-exact, in a directory it makes, leaving nothing beside it', async () => {
    const world = as(await new MemoryWorldProvider().create({ taskId: 'stream-large', base: 'main' }));
    const data = crypto.randomBytes(10_000 + 17);
    expect(await writeWorldStream(world, 'out/deep/clip.mp4', pieces(data, 999), { pieceBytes: 4096, expectedBytes: data.length })).toBe(data.length);
    expect((await world.readFileBuffer('out/deep/clip.mp4')).equals(data)).toBe(true);
    expect((await world.exec('ls', ['-A', 'out/deep'], { cwd: world.handle.root })).stdout.trim()).toBe('clip.mp4');
  });

  it('keeps the file it would replace when the stream breaks or comes up short', async () => {
    const world = as(await new MemoryWorldProvider().create({ taskId: 'stream-broken', base: 'main' }));
    await world.writeFile('clip.mp4', 'the old clip');
    const data = crypto.randomBytes(20_000);
    await expect(writeWorldStream(world, 'clip.mp4', pieces(data, 1000, 12_000), { pieceBytes: 4096 })).rejects.toThrow('connection reset');
    await expect(writeWorldStream(world, 'clip.mp4', pieces(data, 1000), { pieceBytes: 4096, expectedBytes: data.length + 1 }))
      .rejects.toThrow(`received ${data.length} of ${data.length + 1} bytes`);
    await expect(writeWorldStream(world, 'clip.mp4', pieces(data.subarray(0, 100), 100), { expectedBytes: 101 })).rejects.toThrow('received 100 of 101');
    expect(await world.readFile('clip.mp4')).toBe('the old clip');
    expect((await world.exec('ls', ['-A'], { cwd: world.handle.root })).stdout.split('\n').filter((name) => name.endsWith('.part'))).toEqual([]);
  });

  it('stays inside the world', async () => {
    const world = as(await new MemoryWorldProvider().create({ taskId: 'stream-escape', base: 'main' }));
    await expect(writeWorldStream(world, '../outside.mp4', pieces(Buffer.from('x'), 1))).rejects.toThrow('path escapes world');
    await expect(writeWorldStream(world, '/etc/x', pieces(Buffer.from('x'), 1))).rejects.toThrow('path must be relative');
  });
});

describe('writeWorldStream in pieces', () => {
  it('writes a file of one piece in one transfer', async () => {
    const world = piecewise(await new MemoryWorldProvider().create({ taskId: 'stream-small', base: 'main' }));
    const writes: string[] = [];
    const write = world.writeFileBuffer!.bind(world);
    world.writeFileBuffer = async (relPath, content) => { writes.push(relPath); await write(relPath, content); };
    const data = crypto.randomBytes(3000);
    await writeWorldStream(world, 'a.png', pieces(data, 1000), { pieceBytes: 4096 });
    expect(writes).toEqual(['a.png']);
    expect((await world.readFileBuffer('a.png')).equals(data)).toBe(true);
  });
});

describe('writeWorldStream without a computer', () => {
  it('saves a file larger than any piece, readable only by tavya, with no commands to run', async () => {
    const world = await new NoneWorldProvider().create({ taskId: `stream-none-${Date.now()}`, base: 'main' });
    try {
      const data = crypto.randomBytes(20 * 1024 * 1024 + 1);
      expect(await writeWorldStream(world, 'out/clip.mp4', pieces(data, 1024 * 1024), { expectedBytes: data.length })).toBe(data.length);
      expect((await world.readFileBuffer('out/clip.mp4')).equals(data)).toBe(true);
      expect(fs.statSync(path.join(world.handle.root, 'out/clip.mp4')).mode & 0o777).toBe(0o600);
    } finally { await world.destroy(); }
  });
});
