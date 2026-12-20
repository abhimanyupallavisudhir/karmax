import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';

// Every test file runs in one process (vitest.config.ts: isolate: false), so a
// file that deletes its temporary directory with a store still open leaves the
// process holding the deleted database and its WAL until it exits. Nothing
// fails there: the space is only not freed, and every later file shares the
// process's open files. The disk guard's test then read three such WALs as the
// process's largest held files instead of its own (master, 2026-12-20, once a
// new file put store.test.ts before disk-guard.test.ts in one shard).
//
// So a file that leaves a deleted temporary file open fails, naming it. This
// file is the first setup file, so its afterAll runs after every other one
// (isolated-home's removal of KARMAX_HOME included): what is held then stays held.
const fdDir = '/proc/self/fd';
const tmp = fs.realpathSync(os.tmpdir());

/** "<fd> <target>" for each deleted temporary file this process holds open. */
function heldDeletedTemporaryFiles(): Set<string> {
  const held = new Set<string>();
  let fds: string[];
  try { fds = fs.readdirSync(fdDir); } catch { return held; } // no /proc: not Linux
  for (const fd of fds) {
    let target: string;
    try { target = fs.readlinkSync(path.join(fdDir, fd)); } catch { continue; } // closed meanwhile (the readdir's own)
    if (!target.endsWith(' (deleted)') || !target.startsWith(`${tmp}/`)) continue;
    // The process's liveness anchor is held for its whole life by design
    // (src/util/process-liveness.ts), in the home of whichever file first needed it.
    if (/\/state\/instances\/live\/[^/]+\.lock \(deleted\)$/.test(target)) continue;
    held.add(`${fd} ${target}`);
  }
  return held;
}

const before = heldDeletedTemporaryFiles();
afterAll(() => {
  const left = [...heldDeletedTemporaryFiles()].filter((entry) => !before.has(entry));
  if (left.length) throw new Error(`This file deleted temporary files it still holds open (close the store or file before removing its directory):\n${
    left.map((entry) => `  ${entry.slice(entry.indexOf(' ') + 1)}`).join('\n')}`);
});
