import process from 'node:process';
import readline from 'node:readline/promises';
import { modeFor, Progress, type ProgressStream } from './progress.js';

export { bytes } from './progress.js';

/** A failure the user can act on. `code` is the process exit code:
 * 1 failed, 2 usage, 3 not signed in, 4 conflict, 5 not found. */
export class CliError extends Error {
  constructor(message: string, readonly code = 1) { super(message); }
}

export const EXIT = { failed: 1, usage: 2, auth: 3, conflict: 4, notFound: 5 } as const;

export interface Output {
  json: boolean;
  /** --quiet: no progress or notes, and commands whose result is a report (pull, push, clone) print none. */
  quiet: boolean;
  /** Progress phases and notes for people, on stderr: live on a terminal, plain lines elsewhere, off with --quiet or --json. */
  progress: Progress;
  /** Notes for people; silent with --json or --quiet. */
  info(message: string): void;
  warn(message: string): void;
  /** The command's result: JSON with --json, else `text`. */
  result(value: unknown, text?: string): void;
}

export function output(json: boolean, stdout: NodeJS.WritableStream & { isTTY?: boolean } = process.stdout,
  stderr: ProgressStream = process.stderr, options: { quiet?: boolean; verbose?: boolean } = {}): Output {
  const progress = new Progress({ stream: stderr, mode: modeFor(stderr, { json, ...(options.quiet ? { quiet: true } : {}) }),
    verbose: Boolean(options.verbose) });
  return {
    json,
    quiet: Boolean(options.quiet),
    progress,
    info: (message) => { if (!json && !options.quiet) progress.print(message); },
    warn: (message) => { progress.print(`warning: ${message}`); },
    result: (value, text) => {
      progress.close();
      if (json) stdout.write(`${JSON.stringify(value, null, 2)}\n`);
      else if (text !== undefined) stdout.write(text.endsWith('\n') || !text ? text : `${text}\n`);
    },
  };
}

export function interactive(): boolean {
  return Boolean(process.stdin.isTTY && process.stderr.isTTY) && process.env.CI !== 'true';
}

/** Ask yes/no on a terminal; elsewhere the answer is `fallback`. */
export async function confirm(question: string, fallback = false): Promise<boolean> {
  if (!interactive()) return fallback;
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try { return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim()); }
  finally { rl.close(); }
}

export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

/** Choose one of several on a terminal (1-based answer); undefined elsewhere or for no answer. */
export async function choose(question: string, options: string[]): Promise<number | undefined> {
  if (!interactive()) return undefined;
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = (await rl.question(`${question}\n${options.map((option, i) => `  ${i + 1}) ${option}`).join('\n')}\nNumber: `)).trim();
    const n = Number(answer);
    return Number.isInteger(n) && n >= 1 && n <= options.length ? n - 1 : undefined;
  } finally { rl.close(); }
}

/** Columns a string takes on a terminal: combining marks take none, wide (East Asian) characters two. */
export function displayWidth(text: string): number {
  let width = 0;
  for (const char of text.normalize('NFC')) {
    if (/\p{M}|\u200b|\u200d/u.test(char)) continue;
    width += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]|[\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/u.test(char) ? 2 : 1;
  }
  return width;
}

export function table(rows: string[][]): string {
  if (!rows.length) return '';
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => displayWidth(row[column] ?? ''))));
  const pad = (cell: string, width: number) => cell + ' '.repeat(Math.max(0, width - displayWidth(cell)));
  return rows.map((row) => row.map((cell, column) => column === row.length - 1 ? cell : pad(cell, widths[column]!)).join('  ').trimEnd()).join('\n');
}

export function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}
