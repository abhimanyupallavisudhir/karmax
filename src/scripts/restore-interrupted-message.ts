/**
 * Put back a message an agent showed people whose draft was lost before
 * drafts were kept (pramana#231, 2026-12-19: a retry's first publication
 * deleted the first try's whole answer). The text is read from the host's
 * copy of the OpenCode session (src/agent/session-store.ts), which keeps every
 * part the agent wrote, and kept exactly as Store.settleLiveOutput now keeps
 * such a draft: an interrupted message of the turn and attempt that said it,
 * at the time it was finished (Store.keepInterruptedText). Nothing is written
 * when that attempt completed or a message of it already holds the text.
 *
 *   npx tsx src/scripts/restore-interrupted-message.ts --task <id> --session <ses_…> --part <prt_…> --turn <turn id> --attempt <n> [--role do] [--participant <key>]
 *       dry run: prints the text found and what would be written (read-only)
 *   … --apply    writes it; idempotent (its step id is `interrupted:<part id>`)
 *
 * KARMAX_DATABASE_URL, else $KARMAX_HOME's SQLite; KARMAX_HOME for the session copy.
 * Prints JSON: the part found (its length, time, first and last words), and with
 * --apply the event's seq, or why nothing was written.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { paths } from '../config/paths.js';
import { hydrateEnvFile, loadSecretFiles } from '../config/deployment.js';
import { Store } from '../store/db.js';
import { openStoredSession, storedSession } from '../agent/session-store.js';
import { sessionTextPart } from '../agent/session-text-part.js';

const { values: args } = parseArgs({ options: {
  task: { type: 'string' }, session: { type: 'string' }, part: { type: 'string' }, turn: { type: 'string' }, attempt: { type: 'string' },
  role: { type: 'string', default: 'do' }, participant: { type: 'string' }, apply: { type: 'boolean', default: false },
} });
const missing = (['task', 'session', 'part', 'turn', 'attempt'] as const).filter((name) => !args[name]);
if (missing.length) { console.error(`missing --${missing.join(', --')}`); process.exit(2); }

hydrateEnvFile(process.env, (filename) => fs.readFileSync(filename, 'utf8'));
try { await loadSecretFiles(process.env, (filename) => fs.readFileSync(filename, 'utf8'), ['KARMAX_DATABASE_URL']); } catch { /* SQLite */ }

const stored = storedSession('opencode', args.session!);
if (!stored) { console.error(`no stored copy of session ${args.session}`); process.exit(1); }
const part = await sessionTextPart(openStoredSession(stored), args.part!);
if (!part) { console.error(`session ${args.session} has no text part ${args.part}`); process.exit(1); }
const words = (text: string, from: 'start' | 'end') => { const all = text.trim().split(/\s+/); return (from === 'start' ? all.slice(0, 12) : all.slice(-12)).join(' '); };
const report: Record<string, unknown> = { part: { id: part.id, messageID: part.messageID, chars: part.text.length,
  start: part.start && new Date(part.start).toISOString(), end: part.end && new Date(part.end).toISOString(),
  begins: words(part.text, 'start'), ends: words(part.text, 'end') } };

if (args.apply) {
  const store = await Store.create(process.env.KARMAX_DATABASE_URL ?? path.join(paths().state, 'karmax.db'));
  try {
    if (!(await store.getTask(args.task!))) throw new Error(`no task ${args.task}`);
    const seq = await store.keepInterruptedText(args.task!, {
      text: part.text, source: 'assistant', role: args.role, ...(args.participant ? { participant: args.participant } : {}),
      turnId: args.turn, attempt: Number(args.attempt),
    }, { id: `interrupted:${part.id}`, ts: part.end ?? part.start ?? Date.now() });
    report.written = seq === undefined ? { seq: null, why: 'already kept, or its attempt completed or holds the text' } : { seq };
  } finally { await store.close(); }
}
console.log(JSON.stringify(report, null, 2));
