/** An OpenCode config home for a test turn against a real OpenCode binary. */
import fs from 'node:fs';
import path from 'node:path';

/**
 * Writes `<home>/config/opencode/opencode.json` and marks the directory's
 * dependencies installed. OpenCode npm-installs @opencode-ai/plugin (~60 MB)
 * into a config directory it has not seen and answers only once that is done:
 * on a CI runner's cold npm cache that took over 120 s a turn (2026-12-01). It
 * skips the install when node_modules exists and the lockfile lists the
 * package. Test turns load only tavya's own plugin, which imports nothing, so
 * they need neither npm nor the network.
 */
export function openCodeTestHome(home: string, config: Record<string, unknown>): string {
  const dir = path.join(home, 'config', 'opencode');
  fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'opencode.json'), JSON.stringify(config));
  fs.writeFileSync(path.join(dir, 'package-lock.json'),
    JSON.stringify({ lockfileVersion: 3, packages: { '': { dependencies: { '@opencode-ai/plugin': '*' } } } }));
  return home;
}
