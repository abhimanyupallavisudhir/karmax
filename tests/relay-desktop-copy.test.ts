import fs from 'node:fs';
import { expect, it } from 'vitest';

/**
 * The desktop app ships the relay inside itself (wiki features/browsing-relay:
 * nothing to install separately), from its own folder — the packaged app
 * holds only desktop/. Its copy must be the repository's tunnel, byte for byte:
 * the CLI, the gateway and the task's computer speak exactly that protocol.
 * After changing src/relay/tunnel.mjs: cp src/relay/tunnel.mjs desktop/src/relay/tunnel.mjs
 */
it('desktop/src/relay/tunnel.mjs is src/relay/tunnel.mjs', () => {
  expect(fs.readFileSync('desktop/src/relay/tunnel.mjs', 'utf8')).toBe(fs.readFileSync('src/relay/tunnel.mjs', 'utf8'));
});
