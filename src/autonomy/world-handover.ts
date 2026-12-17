import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { World } from '../world/types.js';
import { ensureWorldExcluded } from '../world/secret-exclude.js';
import type { SealedEnvelope, PublicJwk } from '../../browser-extension/lib/seal.js';
import type { SavedSession, RestoreResult } from '../../browser-extension/lib/session.js';

/**
 * The task computer's half of a sign-in handover (wiki features/browser-extension
 * § Sign-in handover): `session-handover.mjs` and the files it imports, shipped
 * into the world's `.karmax-injection/handover/` (out of Git and checkpoints)
 * and run there with `world.exec`. A sealed sign-in is opened only by that
 * process, with the key it keeps beside itself; what comes back is counts.
 */
export const HANDOVER_DIR = '.karmax-injection/handover';
const source = (relative: string) => fs.readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
/** In the world as `.mjs`: no package.json there says these are modules. */
const FILES: Record<string, string> = {
  'session-handover.mjs': './session-handover.mjs',
  'cdp-fill.mjs': './cdp-fill.mjs',
  'relay-route.mjs': './relay-route.mjs',
  'session.mjs': '../../browser-extension/lib/session.js',
  'seal.mjs': '../../browser-extension/lib/seal.js',
};
let shipped: Record<string, string> | undefined;
const files = () => shipped ??= Object.fromEntries(Object.entries(FILES).map(([name, from]) => [name, source(from)]));

export class HandoverHelperError extends Error {
  constructor(message: string, readonly code: string) { super(message); }
}

async function run(world: World, args: string[], input: unknown, timeoutMs = 60_000): Promise<any> {
  await ensureWorldExcluded(world, '.karmax-injection').catch(() => undefined);
  await Promise.all(Object.entries(files()).map(([name, text]) => world.writeFile(`${HANDOVER_DIR}/${name}`, text)));
  const result = await world.exec('node', [`${HANDOVER_DIR}/session-handover.mjs`, ...args], {
    cwd: world.handle.root, input: input === undefined ? '' : JSON.stringify(input), timeoutMs });
  const line = result.stdout.split('\n').map((l) => l.trim()).filter(Boolean).at(-1) ?? '';
  let parsed: any;
  try { parsed = JSON.parse(line); } catch { /* below */ }
  if (!parsed || typeof parsed !== 'object')
    throw new HandoverHelperError(`the task's computer did not answer (${result.stderr.trim().split('\n').at(-1) || `exit ${result.code}`})`, 'failed');
  if (result.code !== 0 || parsed.error) throw new HandoverHelperError(String(parsed.error ?? `exit ${result.code}`), String(parsed.code ?? 'failed'));
  return parsed;
}

/** The task computer's public key for sealed sign-ins (made there on first use). */
export async function handoverKey(world: World, taskId: string): Promise<{ kid: string; publicKey: PublicJwk }> {
  const answer = await run(world, ['key', taskId], undefined, 30_000);
  if (typeof answer.kid !== 'string' || !answer.publicKey) throw new HandoverHelperError('the task’s computer returned no key', 'failed');
  return { kid: answer.kid, publicKey: answer.publicKey };
}

export type WorldRestore = ({ status: 'restored' } & RestoreResult & { capturedAt?: number; rejected?: string;
  route?: { routed: boolean; relay?: string; note?: string } }) | { status: 'expired' };

/** Restore a handed-over sign-in into the task's browser, from inside its computer. */
export async function restoreInWorld(world: World, input: { taskId: string; site: string; domains: string[]; cdpUrl: string;
  route?: boolean; envelope?: SealedEnvelope; session?: SavedSession }): Promise<WorldRestore> {
  return run(world, ['restore'], input, 90_000);
}

/** Sign the task's browser out of these sites now, or as soon as it next starts. */
export async function signOutInWorld(world: World, input: { domains: string[]; cdpUrl: string }): Promise<{ cleared: number; pending: boolean }> {
  return run(world, ['clear'], input, 60_000);
}
