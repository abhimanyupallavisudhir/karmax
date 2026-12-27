/**
 * How many time-limited asks (a one-time code, a phone prompt, a 3-D Secure
 * check) lapsed before a person answered (wiki features/time-limited-asks §
 * Measure; #1784): from scripts/time-limited-asks-export.sql's output.
 *
 *   npx tsx scripts/time-limited-asks-report.ts asks.json [--split <ISO date>]
 *
 * An ask counts when its question is time-limited by tavya's own rule
 * (askTimeLimit: a code field, a form's or the tool's expires_in_minutes) or,
 * for asks from before that rule, its words ask for a phone prompt or a 3-D
 * Secure check (10 minutes). It lapsed when the next message a person wrote in
 * that task came after its limit, or never. --split counts before and after a
 * date (a deploy). Prints counts only.
 */
import fs from 'node:fs';
import { askTimeLimit } from '../src/domain/message-forms.js';

interface Export { days: number; exportedAt: number; asks: Array<{ taskId: string; ts: number; tool: string; input: string }>; answers: Array<{ taskId: string; ts: number }> }

/** Asks from before the rule: a phone prompt, a code or a 3-D Secure check, said to lapse soon. */
const PHONE_ASK = /\b(?:on your phone|phone prompt|prompt (?:on|to) your|tap (?:\*\*)?yes|(?:\d|six)[- ]digit code|sms code|texted (?:you )?a code|3-?d ?secure|authenticator app)\b/i;
const LAPSES = /\b(?:expires?|expiring|expired|lapses?|in (?:a few|about \w+|\d+) minutes?|within (?:a few|\d+) minutes?|right away|as soon as)\b/i;
const PHONE_MINUTES = 10;

/** The ask's minutes, when it is time-limited; else undefined. */
export function limitOf(input: string): number | undefined {
  let args: Record<string, unknown> = {};
  try { args = JSON.parse(input) as Record<string, unknown>; } catch { /* a clipped input: its words still count */ }
  const message = typeof args.message === 'string' ? args.message : input;
  if (args.needs_input === false) return undefined;
  return askTimeLimit(message, args.expires_in_minutes) ?? (PHONE_ASK.test(message) && LAPSES.test(message) ? PHONE_MINUTES : undefined);
}

export function report(data: Export, split?: number) {
  const byTask = new Map<string, number[]>();
  for (const answer of data.answers) (byTask.get(answer.taskId) ?? byTask.set(answer.taskId, []).get(answer.taskId)!).push(answer.ts);
  const rows = data.asks.flatMap((ask) => {
    const minutes = limitOf(ask.input);
    if (!minutes) return [];
    const answeredAt = (byTask.get(ask.taskId) ?? []).find((ts) => ts > ask.ts);
    const lapsed = answeredAt === undefined ? data.exportedAt - ask.ts > minutes * 60_000 : answeredAt - ask.ts > minutes * 60_000;
    return [{ ...ask, minutes, answeredAt, lapsed }];
  });
  const count = (list: typeof rows) => ({ asks: list.length, tasks: new Set(list.map((row) => row.taskId)).size,
    lapsed: list.filter((row) => row.lapsed).length, unanswered: list.filter((row) => row.answeredAt === undefined).length,
    medianAnswerMinutes: median(list.flatMap((row) => row.answeredAt ? [(row.answeredAt - row.ts) / 60_000] : [])) });
  return split ? { before: count(rows.filter((row) => row.ts < split)), after: count(rows.filter((row) => row.ts >= split)) } : { all: count(rows) };
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return Math.round((sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2) * 10) / 10;
}

if (process.argv[1]?.endsWith('time-limited-asks-report.ts')) {
  const file = process.argv[2];
  if (!file) { console.error('usage: npx tsx scripts/time-limited-asks-report.ts asks.json [--split <ISO date>]'); process.exit(2); }
  const at = process.argv.indexOf('--split');
  const split = at > 0 ? Date.parse(process.argv[at + 1] ?? '') : undefined;
  const data = JSON.parse(fs.readFileSync(file, 'utf8')) as Export;
  console.log(JSON.stringify({ days: data.days, ...report(data, split) }, null, 2));
}
