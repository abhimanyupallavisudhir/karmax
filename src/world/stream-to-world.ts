import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { transferResourceChunk } from './resource-transfer.js';
import { worldRelativePath, type World } from './types.js';

/** Bytes held in memory at once while streaming into a world. */
const PIECE_BYTES = 16 * 1024 * 1024;

/**
 * Save a stream of bytes as a file in a world: natively where the world has
 * a way (one on this host's disk), else holding at most one 16 MiB piece in
 * memory. A file that fits one piece is written in one transfer (on
 * E2B that keeps its fallback to a signed URL); a larger one is assembled
 * beside the target and moved into place once whole, so a failed download
 * never leaves a truncated file where the old one was (nor does one shorter
 * than `expectedBytes`).
 */
export async function writeWorldStream(world: World, relPath: string, chunks: AsyncIterable<Uint8Array>,
  options: { pieceBytes?: number; expectedBytes?: number; signal?: AbortSignal } = {}): Promise<number> {
  if (world.writeFileStream) return world.writeFileStream(relPath, chunks, options);
  const target = worldRelativePath(relPath);
  if (target === '.') throw new Error('path is a directory');
  if (!world.writeFileBuffer) throw new Error('this world cannot store binary files');
  const pieceBytes = options.pieceBytes ?? PIECE_BYTES;
  const partial = path.posix.join(path.posix.dirname(target), `.${path.posix.basename(target)}.${crypto.randomBytes(6).toString('hex')}.part`);
  const pending: Buffer[] = [];
  let held = 0, written = 0;
  const flush = async () => {
    const piece = Buffer.concat(pending, held);
    pending.length = 0; held = 0;
    written += piece.length;
    await transferResourceChunk(world, partial, piece, written - piece.length, { signal: options.signal });
  };
  try {
    for await (const chunk of chunks) {
      options.signal?.throwIfAborted();
      pending.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      held += chunk.byteLength;
      if (held >= pieceBytes) await flush();
    }
    const total = written + held;
    if (options.expectedBytes !== undefined && total !== options.expectedBytes) throw new Error(`received ${total} of ${options.expectedBytes} bytes`);
    if (!written) {
      await world.writeFileBuffer(target, Buffer.concat(pending, held));
      return held;
    }
    if (held) await flush();
    const moved = await world.exec('mv', ['-f', '--', partial, target], { cwd: world.handle.root });
    if (moved.code !== 0) throw new Error(moved.stderr.trim() || `could not save ${target}`);
    return written;
  } catch (error) {
    if (written) await world.exec('rm', ['-f', '--', partial], { cwd: world.handle.root }).catch(() => undefined);
    throw error;
  }
}

/** writeFileStream for a world on this host's disk: through a file beside the target, renamed into place once whole. */
export async function writeLocalFileStream(file: string, chunks: AsyncIterable<Uint8Array>, options: { expectedBytes?: number } = {},
  modes: { directory?: number; file?: number } = {}): Promise<number> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true, ...(modes.directory ? { mode: modes.directory } : {}) });
  const partial = path.join(path.dirname(file), `.${path.basename(file)}.${crypto.randomBytes(6).toString('hex')}.part`);
  let total = 0;
  try {
    await pipeline(chunks, async function* (source: AsyncIterable<Uint8Array>) {
      for await (const chunk of source) { total += chunk.byteLength; yield chunk; }
    }, fs.createWriteStream(partial, { flags: 'wx', ...(modes.file ? { mode: modes.file } : {}) }));
    if (options.expectedBytes !== undefined && total !== options.expectedBytes) throw new Error(`received ${total} of ${options.expectedBytes} bytes`);
    await fs.promises.rename(partial, file);
    return total;
  } catch (error) {
    await fs.promises.rm(partial, { force: true });
    throw error;
  }
}

/**
 * A world's file as a stream, holding at most one 16 MiB piece in memory: the
 * world's own stream where it has one, else (Daytona) piece by piece, each
 * copied beside the file with `dd` and read whole.
 */
export async function* readWorldStream(world: World, relPath: string, options: { pieceBytes?: number; size?: number } = {}): AsyncGenerator<Buffer> {
  if (world.readFileStream) { yield* world.readFileStream(relPath); return; }
  const pieceBytes = options.pieceBytes ?? PIECE_BYTES;
  const target = worldRelativePath(relPath);
  let size = options.size;
  if (size === undefined) {
    const stat = await world.exec('stat', ['-L', '-c', '%s', '--', target], { cwd: world.handle.root });
    size = Number(stat.stdout.trim());
    if (stat.code !== 0 || !Number.isSafeInteger(size)) throw new Error(stat.stderr.trim() || `cannot read ${target}`);
  }
  if (size <= pieceBytes) { yield await world.readFileBuffer(target); return; }
  const piece = path.posix.join(path.posix.dirname(target), `.${path.posix.basename(target)}.${crypto.randomBytes(6).toString('hex')}.piece`);
  try {
    for (let offset = 0; offset < size; offset += pieceBytes) {
      const copied = await world.exec('dd', [`if=${target}`, `of=${piece}`, 'iflag=skip_bytes,count_bytes', `skip=${offset}`,
        `count=${Math.min(pieceBytes, size - offset)}`, 'status=none'], { cwd: world.handle.root });
      if (copied.code !== 0) throw new Error(copied.stderr.trim() || `cannot read ${target}`);
      yield await world.readFileBuffer(piece);
    }
  } finally {
    await world.exec('rm', ['-f', '--', piece], { cwd: world.handle.root }).catch(() => undefined);
  }
}
