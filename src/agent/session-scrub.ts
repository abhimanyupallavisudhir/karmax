/**
 * When a turn that could see the person's own screen ends, every screenshot of it is removed from the agent's session
 * (wiki features/person-computer-use § Screenshots; CEO, 2026-12-27): wherever the rail keeps it — Claude Code's and
 * Codex's homes (in the cloud computer, or on the host for a local world), tavya's Messages-API sessions, and the
 * host's copy of an exported OpenCode-family session. A later turn takes a new screenshot.
 *
 * The scrubber (src/domain/person-screen-scrub.mjs) replaces only images beside PERSON_SCREEN_MARK, so screenshots
 * of the task's own computer stay. Best effort: a failure is logged, never fails the turn.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { karmaxHome } from '../config/paths.js';
import type { World } from '../world/types.js';
import type { Provider } from '../domain/types.js';
import { PERSON_SCREEN_MARK, scrubPersonScreenshots } from '../domain/person-screen-scrub.mjs';
import { isRemoteAgentWorld, REMOTE_ROOT } from './remote-process.js';
import { readStoredSession, saveSessionContent, storedSession } from './session-store.js';

const SCRUBBER = fileURLToPath(new URL('../domain/person-screen-scrub.mjs', import.meta.url));
const IN_WORLD = `${REMOTE_ROOT}/person-screen-scrub.mjs`;
/** Files are looked at only if written this recently before the turn began (clocks of host and computer may differ). */
const SLACK_MS = 60 * 60_000;
const STORED_MAX = 1024 * 1024 * 1024;

export interface ScrubResult { files: number; replaced: number }

const run = promisify(execFile);

/**
 * A folder of the host, scrubbed by the same command a cloud computer runs, in a process of its own: the walk reads
 * every session file written since the turn began, whole, and in the app's own process that held its event loop
 * still for 1.3–1.5 s several times an hour on tavya.io (#1897).
 */
async function scrubOnHost(root: string, since: number): Promise<ScrubResult> {
  const { stdout } = await run(process.execPath, [SCRUBBER, root, String(since)], { timeout: 120_000, maxBuffer: 64 * 1024 });
  try { return JSON.parse(stdout) as ScrubResult; } catch { return { files: 0, replaced: 0 }; }
}

export async function scrubTurnSessions(args: { world?: World; configHome?: string; provider?: Provider; session?: string; since: number }): Promise<ScrubResult> {
  const since = Math.max(0, args.since - SLACK_MS);
  const total: ScrubResult = { files: 0, replaced: 0 };
  const add = (r: ScrubResult) => { total.files += r.files; total.replaced += r.replaced; };
  // In the task's cloud computer: every agent home there.
  if (args.world && isRemoteAgentWorld(args.world)) {
    await args.world.writeFile(IN_WORLD, fs.readFileSync(SCRUBBER, 'utf8'));
    const root = path.posix.join(args.world.handle.root, REMOTE_ROOT);
    const ran = await args.world.exec('node', [path.posix.join(args.world.handle.root, IN_WORLD), root, String(since)], { timeoutMs: 120_000 });
    if (ran.code !== 0) throw new Error(`the scrubber failed in the computer: ${(ran.stderr || ran.stdout).slice(0, 300)}`);
    try { add(JSON.parse(ran.stdout) as ScrubResult); } catch { /* it printed nothing: nothing replaced */ }
  }
  // On the host: a local world's agent home, and tavya's own Messages-API sessions.
  if (args.configHome && fs.existsSync(args.configHome)) add(await scrubOnHost(args.configHome, since));
  const messages = path.join(karmaxHome(), 'agent-sessions', 'claude-messages');
  if (fs.existsSync(messages)) add(await scrubOnHost(messages, since));
  // The host's copy of an exported session (OpenCode, Kimi, Antigravity, Freehand): saved again, scrubbed.
  const stored = args.provider && args.session ? storedSession(args.provider, args.session) : undefined;
  if (stored && stored.savedAt >= since && stored.bytes <= STORED_MAX) {
    const content = await readStoredSession(stored, STORED_MAX);
    if (content.includes(PERSON_SCREEN_MARK)) {
      const parsed = JSON.parse(content.toString('utf8'));
      const replaced = scrubPersonScreenshots(parsed);
      if (replaced) {
        await saveSessionContent(args.provider!, args.session!, Buffer.from(JSON.stringify(parsed)));
        add({ files: 1, replaced });
      }
    }
  }
  return total;
}
