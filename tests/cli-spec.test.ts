import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { COMMANDS, GLOBAL_FLAGS, commandFlags, commandWord, descendants, findCommand, parseOptions, type CommandSpec } from '../src/cli/spec.js';

/**
 * The command spec (src/cli/spec.ts) is what the CLI parses with and what Tab
 * completes from, so it must name everything the code handles. These read the
 * code itself: a new command, subcommand or flag fails here until the spec
 * (and the help) has it.
 */
const root = path.join(__dirname, '..');
const read = (file: string) => fs.readFileSync(path.join(root, 'src/cli', file), 'utf8');
const help = execFileSync(process.execPath, [path.join(root, 'bin', 'tavya.js'), '--help'], { encoding: 'utf8' });

/** A function's body: from its declaration to the next top-level declaration. */
function body(source: string, name: string): string {
  const start = source.search(new RegExp(`^(export )?(async )?function ${name.replace('$', '\\$')}\\(`, 'm'));
  if (start < 0) throw new Error(`no function ${name}`);
  const rest = source.slice(start + 1);
  const end = rest.search(/^(export |async |function |const |interface |class )/m);
  return end < 0 ? rest : rest.slice(0, end);
}

/** The words a handler takes as its subcommands: `case '…'`, `action === '…'`, `['…'].includes(action)`, `new Set([...])`. */
function handledWords(code: string, variable = 'action|sub'): Set<string> {
  const words = new Set<string>();
  for (const match of code.matchAll(/case '([a-z0-9-]+)':/g)) words.add(match[1]!);
  for (const match of code.matchAll(new RegExp(`\\b(?:${variable}) === '([a-z0-9-]+)'`, 'g'))) words.add(match[1]!);
  for (const match of code.matchAll(new RegExp(`\\[([^\\]]+)\\]\\.includes\\((?:${variable})\\)`, 'g')))
    for (const word of match[1]!.matchAll(/'([a-z0-9-]+)'/g)) words.add(word[1]!);
  for (const match of code.matchAll(/const actions = new Set\(\[([^\]]+)\]\)/g)) for (const word of match[1]!.matchAll(/'([a-z0-9-]+)'/g)) words.add(word[1]!);
  return words;
}

/** Every flag a piece of code reads: `flags.x`, `flags?.x`, `flags['x-y']`. */
function flagsRead(code: string): Set<string> {
  const names = new Set<string>();
  for (const match of code.matchAll(/\bflags\??\.([a-zA-Z]+)\b/g)) names.add(match[1]!);
  for (const match of code.matchAll(/\bflags\??\.?\[['"]([a-z-]+)['"]\]/g)) names.add(match[1]!);
  return names;
}

const words = (command: CommandSpec) => [command.name, ...(command.aliases ?? [])];
const node = (...names: string[]): CommandSpec => {
  let at: CommandSpec | undefined = findCommand(names[0]);
  for (const name of names.slice(1)) at = findCommand(name, at?.commands ?? []);
  if (!at) throw new Error(`no ${names.join(' ')} in the spec`);
  return at;
};

/** Each handler with subcommands, and its place in the spec. */
const HANDLERS: Array<{ file: string; fn: string; spec: string[]; variable?: string }> = [
  { file: 'commands/tasks.ts', fn: 'task', spec: ['task'] },
  { file: 'commands/tasks.ts', fn: 'todo', spec: ['task', 'status'] },
  { file: 'commands/tasks.ts', fn: 'bookmark', spec: ['bookmark'] },
  { file: 'commands/auth.ts', fn: 'token', spec: ['token'] },
  { file: 'commands/env.ts', fn: 'secrets', spec: ['secrets'] },
  { file: 'commands/personal.ts', fn: 'personal', spec: ['personal'] },
  { file: 'commands/personal.ts', fn: 'personalApps', spec: ['personal', 'apps'] },
  { file: 'commands/personal.ts', fn: 'cards', spec: ['personal', 'cards'] },
  { file: 'commands/personal.ts', fn: 'managers', spec: ['personal', 'managers'] },
  { file: 'commands/relay.ts', fn: 'relay', spec: ['relay'] },
];

/** Which command each file's flag reads belong to (main.ts is read case by case). */
const FLAG_READERS: Array<{ files: string[]; spec: string[] }> = [
  { files: ['commands/tasks.ts'], spec: ['task'] },
  { files: ['commands/auth.ts'], spec: ['token'] },
  { files: ['commands/env.ts'], spec: ['secrets'] },
  { files: ['commands/personal.ts'], spec: ['personal'] },
  { files: ['commands/relay.ts', 'relay-service.ts'], spec: ['relay'] },
  { files: ['commands/import.ts'], spec: ['import'] },
  { files: ['commands/events.ts'], spec: ['emit'] },
  { files: ['commands/track.ts'], spec: ['untrack'] },
];

describe('the command spec covers the CLI (drift)', () => {
  const main = read('main.ts');
  const dispatch = body(main, 'dispatch');

  it('names every command main dispatches, and dispatches every command it names', () => {
    const dispatched = new Set([...dispatch.matchAll(/case '([a-z0-9-]+)':/g)].map((match) => match[1]!));
    const spec = new Set(COMMANDS.filter((command) => !['help', '__complete', '__refresh-completion'].includes(command.name)).flatMap(words));
    expect([...dispatched].filter((word) => !spec.has(word)), 'dispatched, not in the spec').toEqual([]);
    expect([...spec].filter((word) => !dispatched.has(word)), 'in the spec, not dispatched').toEqual([]);
  });

  it('runs the commands it names outside dispatch: help, __complete and __refresh-completion', () => {
    const tavya = (args: string[], env: NodeJS.ProcessEnv = {}) =>
      spawnSync(process.execPath, [path.join(root, 'bin', 'tavya.js'), ...args], { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 20_000 });
    const helped = tavya(['help']);
    expect(helped.status).toBe(0);
    expect(helped.stdout).toBe(help);
    // Answered before any parsing: flags on the line are words to complete, never refused.
    const completed = tavya(['__complete', 'zsh', 'task', '--no-such-flag', 'l']);
    expect(completed.status).toBe(0);
    expect(completed.stdout.split('\n')).toEqual(expect.arrayContaining(['list\tOpen tasks', 'logs\tIts events', ':none']));
    // With no account it has nothing to refresh: it ends at once, silently.
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-refresh-'));
    try {
      const refreshed = tavya(['__refresh-completion', 'https://tavya.test', 'user_none', 'projects'], { TAVYA_CONFIG_DIR: empty, TAVYA_COMPLETION_DIR: empty });
      expect([refreshed.status, refreshed.stdout, refreshed.stderr]).toEqual([0, '', '']);
    } finally { fs.rmSync(empty, { recursive: true, force: true }); }
  });

  for (const handler of HANDLERS) {
    it(`names every subcommand of ${handler.spec.join(' ')} (${handler.file} ${handler.fn})`, () => {
      const handled = handledWords(body(read(handler.file), handler.fn), handler.variable);
      const spec = node(...handler.spec);
      const named = new Set((spec.commands ?? []).flatMap(words));
      expect([...handled].filter((word) => !named.has(word)), 'handled, not in the spec').toEqual([]);
      expect([...named].filter((word) => !handled.has(word)), 'in the spec, not handled').toEqual([]);
    });
  }

  it('declares every flag main reads, for the command that reads it', () => {
    const cases = dispatch.split(/\n {4}case /).slice(1);
    const wrong: string[] = [];
    for (const piece of cases) {
      const command = piece.match(/^'([a-z0-9-]+)'/)![1]!;
      const known = commandFlags(findCommand(command));
      for (const name of flagsRead(piece)) if (!known.has(name)) wrong.push(`${command} --${name}`);
    }
    // Before dispatch: flags every command takes.
    const before = main.slice(main.indexOf('export async function main('), main.indexOf('function usage('));
    for (const name of flagsRead(before)) if (!GLOBAL_FLAGS.some((flag) => flag.name === name) && !['names'].includes(name)) wrong.push(`(every command) --${name}`);
    expect(wrong).toEqual([]);
  });

  for (const reader of FLAG_READERS) {
    it(`declares every flag ${reader.files.join(', ')} reads under ${reader.spec.join(' ')}`, () => {
      const known = commandFlags(node(...reader.spec));
      // tasks.ts also serves `tavya todo` and `bookmark`, whose flags are their own.
      const also = reader.spec[0] === 'task' ? [commandFlags(node('todo')), commandFlags(node('bookmark')), commandFlags(node('projects'))] : [];
      const missing = reader.files.flatMap((file) => [...flagsRead(read(file))]).filter((name) => !known.has(name) && !also.some((flags) => flags.has(name)));
      expect([...new Set(missing)]).toEqual([]);
    });
  }

  it('gives every command consistent options (one meaning per flag in a command)', () => {
    for (const command of COMMANDS) expect(() => parseOptions(command)).not.toThrow();
  });

  it('refuses a flag of another command, naming the command', () => {
    const run = spawnSync(process.execPath, [path.join(root, 'bin', 'tavya.js'), 'pull', '--title', 'x'], { encoding: 'utf8' });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('tavya pull takes no --title');
  });

  it('finds the command word past flags and their values', () => {
    expect(commandWord(['--account', 'nisada', 'task', 'list'])).toBe('task');
    expect(commandWord(['--json', '-q', 'whoami'])).toBe('whoami');
    expect(commandWord(['-d', '{}', 'emit', 'x'])).toBe('emit');
    expect(commandWord(['--url=https://x', 'pull'])).toBe('pull');
    expect(commandWord(['--version'])).toBeUndefined();
  });
});

describe('the help and the spec agree', () => {
  const helpFlags = new Set([...help.matchAll(/(?<![\w-])--([a-z][a-z-]*)/g)].map((match) => match[1]!));
  const everyFlag = [...GLOBAL_FLAGS, ...COMMANDS.flatMap(descendants).flatMap((command) => command.flags ?? [])];

  it('documents every command, subcommand and flag it offers', () => {
    const missing: string[] = [];
    for (const command of COMMANDS.filter((entry) => !entry.hidden)) {
      if (!new RegExp(`^ {2}${command.name}\\b`, 'm').test(help)) missing.push(command.name);
      for (const inner of descendants(command).slice(1).filter((entry) => !entry.hidden))
        if (!new RegExp(`\\b${inner.name}\\b`).test(help)) missing.push(`${command.name} … ${inner.name}`);
    }
    for (const flag of everyFlag.filter((entry) => !entry.hidden)) {
      const documented = helpFlags.has(flag.name) || (flag.negatable && helpFlags.has(`no-${flag.name}`))
        || (flag.short && new RegExp(`\\[-${flag.short}\\]|-${flag.short} `).test(help));
      if (!documented) missing.push(`--${flag.name}`);
    }
    expect([...new Set(missing)]).toEqual([]);
  });

  it('names no flag the spec lacks', () => {
    const known = new Set(everyFlag.flatMap((flag) => [flag.name, `no-${flag.name}`]));
    expect([...helpFlags].filter((name) => !known.has(name))).toEqual([]);
  });

  it('starts no help line with a command the spec lacks', () => {
    const leading = [...help.matchAll(/^ {2}([a-z][a-z-]+)\b/gm)].map((match) => match[1]!);
    expect([...new Set(leading)].filter((word) => !findCommand(word))).toEqual([]);
  });
});
