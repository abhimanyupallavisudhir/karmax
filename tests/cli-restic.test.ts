import { afterEach, beforeEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseStatus, restic, resticCacheDir, type ResticItem, type ResticStatus } from '../src/cli/restic.js';

// A stand-in restic that records its arguments and speaks restic's JSON.
let dir: string;
const saved = { restic: process.env.TAVYA_RESTIC, cache: process.env.TAVYA_CACHE_DIR };
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-restic-'));
  const script = path.join(dir, 'restic');
  fs.writeFileSync(script, `#!/bin/sh
printf '%s\\n' "$@" > "${dir}/args"
echo '{"message_type":"status","percent_done":0.5,"total_files":4,"files_restored":1,"files_skipped":1,"total_bytes":1000,"bytes_restored":300,"bytes_skipped":200}'
echo '{"message_type":"verbose_status","action":"unchanged","item":"/a","size":1}'
echo '{"message_type":"verbose_status","action":"restored","item":"/b","size":2}'
echo '{"message_type":"summary","total_files":4}'
`, { mode: 0o755 });
  process.env.TAVYA_RESTIC = script;
  process.env.TAVYA_CACHE_DIR = path.join(dir, 'cache');
});
afterEach(() => {
  for (const [key, value] of [['TAVYA_RESTIC', saved.restic], ['TAVYA_CACHE_DIR', saved.cache]] as const)
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  fs.rmSync(dir, { recursive: true, force: true });
});
const args = () => fs.readFileSync(path.join(dir, 'args'), 'utf8').trim().split('\n');

it('keeps restic\'s cache between runs instead of reading every directory from the server each time', async () => {
  await restic(['restore', 'abc', '--target', 'x'], {});
  expect(args()).not.toContain('--no-cache');
  expect(args().slice(0, 3)).toEqual(['--cache-dir', resticCacheDir(), '--cleanup-cache']);
  expect(resticCacheDir()).toBe(path.join(dir, 'cache', 'restic-cache'));
  expect(args()).not.toContain('-vv');
});

it('reports restored and skipped files and bytes alike, and each file it touched only when asked', async () => {
  const statuses: ResticStatus[] = []; const items: ResticItem[] = [];
  const run = await restic(['restore', 'abc'], {}, { progress: (status) => statuses.push(status), onItem: (item) => items.push(item) });
  expect(args()).toContain('-vv');
  expect(statuses).toEqual([{ percent: 0.5, bytesDone: 500, totalBytes: 1000, filesDone: 2, totalFiles: 4 }]);
  // Unchanged files are not worth a line.
  expect(items).toEqual([{ message_type: 'verbose_status', action: 'restored', item: '/b', size: 2 }]);
  expect(run.stdout).toContain('"summary"');
  expect(run.stdout).not.toContain('verbose_status');
});

it('reads a backup\'s status as well', () => {
  expect(parseStatus({ percent_done: 0.25, total_files: 8, files_done: 2, total_bytes: 400, bytes_done: 100 }))
    .toEqual({ percent: 0.25, bytesDone: 100, totalBytes: 400, filesDone: 2, totalFiles: 8 });
});
