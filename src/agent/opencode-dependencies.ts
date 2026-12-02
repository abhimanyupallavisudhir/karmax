import fs from 'node:fs';
import path from 'node:path';

/**
 * OpenCode's configuration directory, marked as already holding the package
 * OpenCode would otherwise npm-install into it before a turn can start.
 *
 * OpenCode (1.18) runs `npm install @opencode-ai/plugin` in each of its config
 * directories, and a session that loads any plugin waits for that install
 * before it answers its first request (Config.waitForDependencies). tavya
 * loads its own plugins on every turn (the attachment check, the work
 * environment), and a turn's home is often new, so every turn waited on the
 * npm registry: seconds at best, and on a busy CI runner or a slow registry a
 * turn that never started (CI #3411: OpenCode turns timed out at 120 s).
 *
 * tavya's plugins import nothing, so nothing needs installing. OpenCode skips
 * the install when the directory's `node_modules` exists and the root of its
 * `package-lock.json` lists every dependency it would add (Npm.install), so
 * that is what the mark is. Packages a lock already lists stay listed: a
 * plugin package a person added to a login's config still gets installed.
 */
export const OPENCODE_PLUGIN_PACKAGE = '@opencode-ai/plugin';

/** The lock with OpenCode's plugin package listed at its root, or undefined
 * when it already is. An unreadable lock is replaced. */
export function markedOpenCodeLock(existing?: Buffer | string): Buffer | undefined {
  let lock: any;
  try { lock = existing === undefined ? {} : JSON.parse(existing.toString()); } catch { lock = {}; }
  if (!lock || typeof lock !== 'object' || Array.isArray(lock)) lock = {};
  const root = lock.packages?.[''];
  if (root?.dependencies?.[OPENCODE_PLUGIN_PACKAGE]) return undefined;
  const packages = lock.packages && typeof lock.packages === 'object' ? lock.packages : {};
  const dependencies = { ...root?.dependencies, [OPENCODE_PLUGIN_PACKAGE]: '*' };
  return Buffer.from(JSON.stringify({ lockfileVersion: 3, ...lock, packages: { ...packages, '': { ...root, dependencies } } }, null, 2));
}

/** The files that mark a config directory, relative to it, given the
 * `package-lock.json` it is to hold: for a directory written file by file, as
 * a sandbox's is. */
export function openCodeDependencyMark(lock?: Buffer): Array<{ relative: string; content: Buffer }> {
  return [
    { relative: 'node_modules/.tavya', content: Buffer.alloc(0) },
    { relative: 'package-lock.json', content: markedOpenCodeLock(lock) ?? lock! },
  ];
}

/** Marks a config directory on this host. */
export function markOpenCodeDependencies(configDir: string): void {
  fs.mkdirSync(path.join(configDir, 'node_modules'), { recursive: true });
  const lockFile = path.join(configDir, 'package-lock.json');
  let existing: Buffer | undefined;
  try { existing = fs.readFileSync(lockFile); } catch { existing = undefined; }
  const marked = markedOpenCodeLock(existing);
  if (marked) fs.writeFileSync(lockFile, marked);
}
