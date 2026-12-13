import { parentPort } from 'node:worker_threads';
import zlib from 'node:zlib';
import { Chunker } from './chunker.js';
import { encrypt, sha256, type CipherKey } from './crypto.js';

/**
 * A worker thread of the writer's pool (blob-workers.ts): the CPU work of
 * saving content, off the gateway's main thread. `chunk` feeds one file's
 * bytes to its own chunker (a session) and answers the chunks they complete,
 * each with its id; `seal` compresses (format 2) and encrypts one blob as
 * restic stores it in a pack.
 */

export type BlobWorkerRequest =
  | { op: 'chunk'; id: number; session: number; polynomial: string; data?: ArrayBuffer; end?: boolean; rest?: boolean }
  | { op: 'seal'; id: number; key: CipherKey; compress: boolean; data: ArrayBuffer }
  | { op: 'drop'; session: number };
export type BlobWorkerReply =
  | { id: number; chunks: Array<{ id: string; data: ArrayBuffer }>; rest?: ArrayBuffer }
  | { id: number; stored: ArrayBuffer }
  | { id: number; error: string };

const port = parentPort!;
const sessions = new Map<number, Chunker>();

/** A buffer of its own (transferable without taking a shared pool's bytes along). */
function own(data: Buffer): ArrayBuffer {
  if (data.byteOffset === 0 && data.byteLength === data.buffer.byteLength && data.buffer instanceof ArrayBuffer) return data.buffer;
  return new Uint8Array(data).buffer;
}

port.on('message', (request: BlobWorkerRequest) => {
  if (request.op === 'drop') { sessions.delete(request.session); return; }
  try {
    if (request.op === 'chunk') {
      let chunker = sessions.get(request.session);
      if (!chunker) sessions.set(request.session, chunker = new Chunker(request.polynomial));
      const chunks = request.data ? chunker.push(new Uint8Array(request.data)) : [];
      // `rest`: the bytes after the last cut, uncut (a part of a resumable upload ends there).
      const rest = request.rest ? own(chunker.rest()) : undefined;
      if (request.end) { if (!rest) chunks.push(...chunker.end()); sessions.delete(request.session); }
      const out = chunks.map((chunk) => ({ id: sha256(chunk), data: own(chunk) }));
      port.postMessage({ id: request.id, chunks: out, ...(rest ? { rest } : {}) } satisfies BlobWorkerReply,
        [...out.map((chunk) => chunk.data), ...(rest ? [rest] : [])]);
    } else {
      const plaintext = new Uint8Array(request.data);
      const stored = own(encrypt(request.key, request.compress ? zlib.zstdCompressSync(plaintext) : plaintext));
      port.postMessage({ id: request.id, stored } satisfies BlobWorkerReply, [stored]);
    }
  } catch (error) {
    if (request.op === 'chunk') sessions.delete(request.session);
    port.postMessage({ id: request.id, error: error instanceof Error ? error.message : String(error) } satisfies BlobWorkerReply);
  }
});
