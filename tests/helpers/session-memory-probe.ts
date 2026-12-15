/**
 * Measures, in a process of its own, how much memory a session save or a
 * legacy copy's hash holds (tests/session-store.test.ts). A fresh process
 * with `--expose-gc` has a small heap, so a full collection before each
 * sample is cheap and the figure is memory still held, not garbage; the test
 * runner's own process is shared by every file on CI, where forced
 * collections were slow and its uncollected garbage was counted.
 *
 *   node --expose-gc --import tsx session-memory-probe.ts save|legacy <session> <bytes>
 *
 * KARMAX_HOME names where the copy goes. Prints one JSON line:
 * `{ growth, sha256, bytes, lastPoint? }`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { legacySessionFile, saveSession, storedSession, storedSessionDigest } from '../../src/agent/session-store.js';

const [mode, session, size] = process.argv.slice(2);
const bytes = Number(size);
const gc = (globalThis as { gc?: () => void }).gc;
if (!gc || !session || !(bytes > 0) || (mode !== 'save' && mode !== 'legacy')) {
  process.stderr.write('usage: node --expose-gc --import tsx session-memory-probe.ts save|legacy <session> <bytes>\n');
  process.exit(2);
}

/** An export like pramana#231's (patches, base64 attachments), generated as it streams. */
function largeExport(): { stream: AsyncIterable<Buffer>; done: () => { sha256: string; bytes: number } } {
  const hash = crypto.createHash('sha256');
  let total = 0;
  const emit = (text: string) => { const chunk = Buffer.from(text); hash.update(chunk); total += chunk.length; return chunk; };
  let sha256 = '';
  const stream = (async function* () {
    yield emit(`{"info":{"id":"${session}","title":"Bayesian chronology"},"messages":[`);
    const blob = crypto.randomBytes(384 * 1024).toString('base64');
    for (let i = 0; total < bytes; i++) {
      const message = { info: { id: `msg_${String(i).padStart(6, '0')}`, role: i % 10 ? 'assistant' : 'user',
        summary: { diffs: [{ file: 'x.json', patch: `@@ -1 +1 @@\n-${'a'.repeat(200_000)}\n+${'b'.repeat(200_000)}` }] } },
      parts: [{ id: `prt_${i}`, type: 'tool', tool: 'read', state: { attachments: [{ url: `data:image/png;base64,${blob}` }] } }] };
      yield emit(`${i ? ',' : ''}${JSON.stringify(message)}`);
    }
    yield emit(']}');
    sha256 = hash.digest('hex');
  })();
  return { stream, done: () => ({ sha256, bytes: total }) };
}

const live = () => { gc!(); const now = process.memoryUsage(); return now.heapUsed + now.arrayBuffers; };

async function measured<T>(work: () => Promise<T>): Promise<{ value: T; growth: number }> {
  const base = live();
  let peak = 0;
  const sample = () => { peak = Math.max(peak, live() - base); };
  const timer = setInterval(sample, 25);
  try { const value = await work(); sample(); return { value, growth: peak }; } finally { clearInterval(timer); }
}

const generated = largeExport();
if (mode === 'save') {
  const compressed = Readable.from(generated.stream).pipe(zlib.createGzip({ level: 1 }));
  const { value: stored, growth } = await measured(() => saveSession('opencode', session!, compressed, { compressed: true }));
  const made = generated.done();
  process.stdout.write(`${JSON.stringify({ growth, sha256: stored.sha256, bytes: stored.bytes, lastPoint: stored.lastPoint, made })}\n`);
} else {
  const file = legacySessionFile('opencode', session!);
  fs.mkdirSync(file.slice(0, file.lastIndexOf('/')), { recursive: true });
  await pipeline(Readable.from(generated.stream), fs.createWriteStream(file));
  const { value: sha256, growth } = await measured(() => storedSessionDigest(storedSession('opencode', session!)!));
  process.stdout.write(`${JSON.stringify({ growth, sha256, bytes: fs.statSync(file).size, made: generated.done() })}\n`);
}
