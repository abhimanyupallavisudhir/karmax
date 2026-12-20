import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';

const previous = process.env.KARMAX_HOME;
const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-vitest-'));
process.env.KARMAX_HOME = isolated;
// What the tavya CLI keeps for Tab (src/cli/completion-cache.ts) stays out of the real cache too.
const previousCompletion = process.env.TAVYA_COMPLETION_DIR;
process.env.TAVYA_COMPLETION_DIR = path.join(isolated, 'tavya-completion');

afterAll(() => {
  if (previous === undefined) delete process.env.KARMAX_HOME;
  else process.env.KARMAX_HOME = previous;
  if (previousCompletion === undefined) delete process.env.TAVYA_COMPLETION_DIR;
  else process.env.TAVYA_COMPLETION_DIR = previousCompletion;
  fs.rmSync(isolated, { recursive: true, force: true });
});
