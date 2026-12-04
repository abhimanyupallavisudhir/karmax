import fs from 'node:fs';
import path from 'node:path';
import { afterAll, expect, vi } from 'vitest';

// Every test file runs in one process with one module graph (vitest.config.ts:
// isolate: false), so whatever a file leaves behind reaches every later file.
// CI shards order files by measured duration, so such a leak stays hidden until
// a new file reshuffles the shards (it did, twice).

// vi.mock only reaches modules evaluated after it: a file that mocks a module an
// earlier file already loaded silently tests the real one, and the file after
// it inherits modules bound to its mock. Such a file starts on a fresh graph and
// leaves a fresh one behind, with its mocks unregistered. That is done again
// when the next file starts, because a file whose tests are all skipped (a live
// test without its environment) runs no afterAll hook: its mock stayed
// registered and replaced the module in the next file that loaded it
// (ready-image-live's projectWikiRemoteReady → true broke hosted-git's cloud
// wiki whenever the shards put one after the other, #1252).
const LEFT_MOCKED = Symbol.for('karmax.test.mocked');
const unmock = (specifiers: readonly string[]) => {
  for (const specifier of specifiers) vi.doUnmock(specifier);
  vi.resetModules();
};
const leftMocked = (globalThis as Record<symbol, unknown>)[LEFT_MOCKED] as string[] | undefined;
if (leftMocked?.length) unmock(leftMocked);
const testPath = expect.getState().testPath;
const testSource = testPath ? fs.readFileSync(testPath, 'utf8') : '';
const mocked = testPath && /\bvi\.(?:mock|doMock)\(/.test(testSource)
  ? [...testSource.matchAll(/\bvi\.(?:mock|doMock)\(\s*(['"`])([^'"`]+)\1/g)].map((match) => {
    const specifier = match[2]!;
    if (!specifier.startsWith('.')) return specifier;
    // Registered under the file it resolves to: a TypeScript source behind a `.js` specifier.
    const file = path.resolve(path.dirname(testPath), specifier);
    const source = file.replace(/\.js$/, '.ts');
    return source !== file && fs.existsSync(source) ? source : file;
  }) : undefined;
(globalThis as Record<symbol, unknown>)[LEFT_MOCKED] = mocked;
if (mocked) {
  vi.resetModules();
  afterAll(() => { unmock(mocked); (globalThis as Record<symbol, unknown>)[LEFT_MOCKED] = undefined; });
}

// Environment variables and globals (assigned directly or stubbed) return to
// what this file started with. The file's own afterAll hooks run first.
// vi.stubEnv writes through a proxy whose deletes reach the process.env object
// Vitest started with, so a file that replaces it (`process.env = {...}`) would
// leave every later vi.unstubAllEnvs() unable to remove a stub (CI #1650:
// git-transfer's size limit outlived its test). Put that object back first.
const originalEnvironment: NodeJS.ProcessEnv = ((globalThis as Record<symbol, unknown>)[Symbol.for('karmax.test.processEnv')] ??= process.env) as NodeJS.ProcessEnv;
const environment = { ...process.env };
afterAll(() => {
  if (process.env !== originalEnvironment) process.env = originalEnvironment;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key];
  Object.assign(process.env, environment);
});

// The process's server for repositories tavya hosts is one registration
// (registerHostedGit), holding the store of whoever made it. A file that leaves
// it behind hands the next file a closed store: writing an organization wiki
// then fails with "database handle is closed" (execution-services before
// autonomous-project-http, once ten shards put them together). Imported here,
// at the end, so a file that reset its modules clears its own graph's copy.
afterAll(async () => { (await import('../../src/world/hosted-git.js')).registerHostedGit(undefined); });
