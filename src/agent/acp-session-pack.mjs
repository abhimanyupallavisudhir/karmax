#!/usr/bin/env node
// A session export on its way between a sandbox and the host (session-store.ts),
// in one pass and never whole in memory. Runs in a cloud sandbox with no
// dependencies, and in tavya's own tests.
//
//   pack <out.gz> <limit>   stdin → <out.gz> (gzip level 1); prints {"sha256","bytes","gzBytes"}.
//                           Over <limit> bytes, nothing is kept and it prints {"over":true,"bytes":N},
//                           N being the whole export's size (stdin is still read to its end).
//   unpack <in.gz> <out>    <in.gz> → <out>, whole or not at all.
import fs from 'node:fs';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';

const [command, first, second] = process.argv.slice(2);

async function pack(out, limit) {
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  let over = false;
  const temporary = `${out}.tmp`;
  const gzip = zlib.createGzip({ level: 1 });
  const file = fs.createWriteStream(temporary, { mode: 0o600 });
  const written = pipeline(gzip, file);
  written.catch(() => undefined);
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (over) continue;
    if (bytes > limit) { over = true; gzip.destroy(); continue; }
    hash.update(chunk);
    if (!gzip.write(chunk)) await new Promise((resolve) => gzip.once('drain', resolve));
  }
  if (over) {
    await written.catch(() => undefined);
    fs.rmSync(temporary, { force: true });
    fs.rmSync(out, { force: true });
    process.stdout.write(`${JSON.stringify({ over: true, bytes })}\n`);
    return;
  }
  gzip.end();
  await written;
  if (!bytes) { fs.rmSync(temporary, { force: true }); throw new Error('the export is empty'); }
  fs.renameSync(temporary, out);
  process.stdout.write(`${JSON.stringify({ sha256: hash.digest('hex'), bytes, gzBytes: fs.statSync(out).size })}\n`);
}

async function unpack(source, out) {
  const temporary = `${out}.tmp`;
  await pipeline(fs.createReadStream(source), zlib.createGunzip(), new Transform({ transform(chunk, _e, done) { done(null, chunk); } }),
    fs.createWriteStream(temporary, { mode: 0o600 }));
  fs.renameSync(temporary, out);
}

try {
  if (command === 'pack' && first && Number(second) > 0) await pack(first, Number(second));
  else if (command === 'unpack' && first && second) await unpack(first, second);
  else { process.stderr.write('usage: acp-session-pack.mjs pack <out.gz> <limit> | unpack <in.gz> <out>\n'); process.exit(2); }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
