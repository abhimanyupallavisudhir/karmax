import fs from 'node:fs';
import zlib from 'node:zlib';
import type { Provider } from '../../src/domain/types.js';
import { storedSession } from '../../src/agent/session-store.js';

/** The host's copy of a session, whole (tests' sessions are small). */
export function readSessionCopy(provider: Provider, session: string): Buffer | undefined {
  const stored = storedSession(provider, session);
  if (!stored) return undefined;
  const raw = fs.readFileSync(stored.file);
  return stored.gzip ? zlib.gunzipSync(raw) : raw;
}
