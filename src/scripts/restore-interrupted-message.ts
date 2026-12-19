/**
 * Put back a message an agent showed people whose draft was lost before
 * drafts were kept (pramana#231, 2026-12-19: a retry's first publication
 * deleted the first try's whole answer). The text is read from the host's
 * copy of the OpenCode session (src/agent/session-store.ts), which keeps every
 * part the agent wrote, and kept exactly as Store.settleLiveOutput now keeps
 * such a draft: an interrupted message of the turn and attempt that said it,
 * at the time it was finished (Store.keepInterruptedText). Nothing is written
 * when that attempt completed, or a message of it (an interrupted one too)
 * already holds the text, so running it again writes nothing.
 *
 *   npx tsx src/scripts/restore-interrupted-message.ts --task <id> --session <ses_…> --part <prt_…> --turn <turn id> --attempt <n> [--role do] [--participant <key>]
 *       dry run: the text found and whether --apply would write it (the database opened read-only)
 *   … --apply    writes it
 *
 * KARMAX_DATABASE_URL (or its secret file), else $KARMAX_HOME's SQLite, which
 * must exist; KARMAX_HOME for the session copy. Prints JSON: the part found
 * (its length, time, first and last words), what would be (or was) written.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { paths } from '../config/paths.js';
import { hydrateEnvFile, loadSecretFiles } from '../config/deployment.js';
import { Store } from '../store/db.js';
import { isPostgresTarget, openSqlDatabase } from '../store/sql.js';
import { openStoredSession, storedSession } from '../agent/session-store.js';
import { sessionTextPart } from '../agent/session-text-part.js';
import type { LiveDraft } from '../domain/live-output.js';

function fail(why: string, code = 2): never { console.error(why); process.exit(code); }

const { values: args } = parseArgs({ options: {
  task: { type: 'string' }, session: { type: 'string' }, part: { type: 'string' }, turn: { type: 'string' }, attempt: { type: 'string' },
  role: { type: 'string', default: 'do' }, participant: { type: 'string' }, apply: { type: 'boolean', default: false },
} });
const missing = (['task', 'session', 'part', 'turn', 'attempt'] as const).filter((name) => !args[name]);
if (missing.length) fail(`missing --${missing.join(', --')}`);
if (!/^[1-9]\d*$/.test(args.attempt!)) fail(`--attempt must be a whole number from 1: ${args.attempt}`);
const attempt = Number(args.attempt);

// The database as the app finds it: a secret that cannot be read stops here,
// never falls through to a SQLite file of its own.
hydrateEnvFile(process.env, (filename) => fs.readFileSync(filename, 'utf8'));
await loadSecretFiles(process.env, (filename) => fs.readFileSync(filename, 'utf8'), ['KARMAX_DATABASE_URL']);
let target = process.env.KARMAX_DATABASE_URL ?? path.join(paths().state, 'karmax.db');
if (!isPostgresTarget(target) && !fs.existsSync(target))
  fail(`no database at ${target}: set KARMAX_DATABASE_URL (or KARMAX_DATABASE_URL_FILE), or KARMAX_HOME to the installation's`);

const stored = storedSession('opencode', args.session!);
if (!stored) fail(`no stored copy of session ${args.session}`, 1);
const part = await sessionTextPart(openStoredSession(stored), args.part!);
if (!part) fail(`session ${args.session} has no text part ${args.part}`, 1);
const words = (text: string, from: 'start' | 'end') => { const all = text.trim().split(/\s+/); return (from === 'start' ? all.slice(0, 12) : all.slice(-12)).join(' '); };
const report: Record<string, unknown> = { part: { id: part.id, messageID: part.messageID, chars: part.text.length,
  start: part.start && new Date(part.start).toISOString(), end: part.end && new Date(part.end).toISOString(),
  begins: words(part.text, 'start'), ends: words(part.text, 'end') } };
const draft: LiveDraft = { text: part.text, source: 'assistant', role: args.role, ...(args.participant ? { participant: args.participant } : {}),
  turnId: args.turn, attempt };
const ts = part.end ?? part.start ?? Date.now();

if (args.apply) {
  const store = await Store.create(target);
  try {
    if (!(await store.getTask(args.task!))) fail(`no task ${args.task}`, 1);
    const seq = await store.keepInterruptedText(args.task!, draft, ts);
    report.written = seq === undefined ? { seq: null, why: 'its attempt completed, or a message of it holds the text already' } : { seq };
  } finally { await store.close(); }
} else {
  // Read-only: no migrations (Store.create writes), and PostgreSQL refuses any write.
  if (isPostgresTarget(target)) {
    const url = new URL(target);
    const options = url.searchParams.get('options');
    url.searchParams.set('options', `${options ? `${options} ` : ''}-c default_transaction_read_only=on`);
    target = url.href;
  }
  const store = new Store(target);
  store.db = openSqlDatabase(target, { readOnly: true });
  try {
    if (!(await store.getTask(args.task!))) fail(`no task ${args.task}`, 1);
    const preview = await store.interruptedTextPreview(args.task!, draft);
    report.apply = preview.message
      ? { writes: true, message: { id: preview.message.id, at: new Date(ts).toISOString(), turnId: args.turn, attempt, interrupted: true, chars: part.text.length } }
      : { writes: false, why: 'its attempt completed, or a message of it holds the text already' };
    if (preview.stepsPending) report.note = 'the task has steps not counted yet: --apply counts them first, which may change this answer';
  } finally { await store.db.close(); }
}
console.log(JSON.stringify(report, null, 2));
