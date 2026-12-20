/**
 * `tavya completion [bash|zsh|fish] [--install | --check]`: print a shell's
 * script, turn completion on for the shell in use (one line in its rc file,
 * written once; fish: its completions file), or say whether it is on and
 * working (wiki features/tavya-cli § Completion). Nothing writes a person's
 * rc file unless they ask with --install.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { configDir } from './config.js';
import { scriptFor, shellName } from './completion.js';
import { SHELLS } from './spec.js';
import { CliError, EXIT, type Output } from './util.js';
import { VERSION } from './version.js';

export interface ShellHost {
  platform: NodeJS.Platform;
  home: string;
  env: NodeJS.ProcessEnv;
  /** The program that started tavya (its parent process), if it can be told. */
  parent?: string;
}

export function realShellHost(): ShellHost {
  return { platform: process.platform, home: os.homedir(), env: process.env, parent: parentProgram() };
}

/** The parent process's program: the shell, when tavya was typed into one. */
function parentProgram(ppid = process.ppid): string | undefined {
  try {
    if (process.platform === 'linux') return fs.readFileSync(`/proc/${ppid}/comm`, 'utf8').trim();
    if (process.platform === 'darwin') return execFileSync('ps', ['-p', String(ppid), '-o', 'comm='], { encoding: 'utf8', timeout: 1000 }).trim();
  } catch { /* unknown */ }
  return undefined;
}

/** The shell in use: the one tavya was typed into, else the login shell ($SHELL). */
export function detectShell(host: ShellHost): { shell: string; from: 'parent' | 'SHELL' } | undefined {
  const parent = shellName(host.parent);
  if (parent) return { shell: parent, from: 'parent' };
  const login = shellName(host.env.SHELL);
  return login ? { shell: login, from: 'SHELL' } : undefined;
}

const tilde = (file: string, home: string) => file.startsWith(`${home}/`) ? `~/${file.slice(home.length + 1)}` : file;

/**
 * The file that turns completion on for a shell. bash on macOS reads the
 * first of ~/.bash_profile, ~/.bash_login, ~/.profile at a login shell (every
 * Terminal window is one), elsewhere ~/.bashrc; zsh ~/.zshrc (or $ZDOTDIR's);
 * fish loads ~/.config/fish/completions/tavya.fish by itself.
 */
export function rcFile(shell: string, host: ShellHost): string {
  if (shell === 'fish') return path.join(host.env.XDG_CONFIG_HOME || path.join(host.home, '.config'), 'fish', 'completions', 'tavya.fish');
  if (shell === 'zsh') return path.join(host.env.ZDOTDIR || host.home, '.zshrc');
  if (host.platform === 'darwin') {
    const login = ['.bash_profile', '.bash_login', '.profile'].map((name) => path.join(host.home, name)).find((file) => fs.existsSync(file));
    return login ?? path.join(host.home, '.bash_profile');
  }
  return path.join(host.home, '.bashrc');
}

/** The line an rc file gets (`eval`, not `source <(…)`: bash 3.2 on macOS sources nothing from a pipe). */
export function rcLine(shell: string): string {
  // ~/.profile is read by sh too: only bash runs it.
  return shell === 'bash' ? '[ -n "$BASH_VERSION" ] && command -v tavya >/dev/null && eval "$(tavya completion bash)"'
    : `command -v tavya >/dev/null && eval "$(tavya completion ${shell})"`;
}

const MARK = '# tavya shell completion (tavya completion --install)';
const enables = (shell: string) => new RegExp(`^[^#\\n]*tavya completion ${shell}\\b`, 'm');
/** 1.5.0 said `tavya completion bash >> ~/.bashrc`: the script itself, pasted. */
const pasted = (shell: string) => shell === 'bash' ? /complete -o default -F _tavya tavya/ : /^compdef _tavya tavya$/m;

export interface Installed { shell: string; file: string; on: boolean; current?: boolean; line?: number; pastedCopy?: boolean }

/** Whether a shell's rc file (fish: its completions file) turns tavya's completion on. */
export function installed(shell: string, host: ShellHost): Installed {
  const file = rcFile(shell, host);
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return { shell, file, on: false }; }
  if (shell === 'fish') return { shell, file, on: text.includes('__tavya_complete'), current: text === scriptFor('fish') };
  const match = enables(shell).exec(text);
  return { shell, file, on: Boolean(match), ...(match ? { line: text.slice(0, match.index).split('\n').length } : {}),
    ...(pasted(shell).test(text) ? { pastedCopy: true } : {}) };
}

/** Turn completion on for a shell: idempotent; says what it did. */
export function install(shell: string, host: ShellHost): { file: string; changed: boolean; message: string } {
  const before = installed(shell, host);
  const shown = tilde(before.file, host.home);
  const reload = shell === 'fish' ? 'It works in new fish windows (and this one, at the next Tab).'
    : `Open a new terminal, or run: source ${shown}`;
  fs.mkdirSync(path.dirname(before.file), { recursive: true });
  if (shell === 'fish') {
    if (before.current) return { file: before.file, changed: false, message: `Already on: ${shown} is tavya’s fish completion.` };
    fs.writeFileSync(before.file, scriptFor('fish')!);
    return { file: before.file, changed: true, message: `${before.on ? 'Updated' : 'Wrote'} ${shown}. ${reload}` };
  }
  if (before.on) return { file: before.file, changed: false, message: `Already on: ${shown} line ${before.line} turns it on.` };
  let text = '';
  try { text = fs.readFileSync(before.file, 'utf8'); } catch { /* a new file */ }
  const block = `${text && !text.endsWith('\n') ? '\n' : ''}${text ? '\n' : ''}${MARK}\n${rcLine(shell)}\n`;
  fs.appendFileSync(before.file, block);
  const notes = [`Added to the end of ${shown}:`, `  ${rcLine(shell)}`, reload];
  if (before.pastedCopy) notes.push(`${shown} also holds an older copy of tavya’s ${shell} completion (from \`tavya completion ${shell} >> …\`); the new line comes after it and replaces it, so you may delete the old copy.`);
  return { file: before.file, changed: true, message: notes.join('\n') };
}

/** An executable `tavya` on PATH: what the shell scripts run. */
export function tavyaOnPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const dir of (env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    const file = path.join(dir, process.platform === 'win32' ? 'tavya.cmd' : 'tavya');
    try { fs.accessSync(file, fs.constants.X_OK); if (fs.statSync(file).isFile()) return file; } catch { /* next */ }
  }
  return undefined;
}

interface Check { name: string; ok: boolean | null; detail: string; fix?: string }

/** Whether a fresh interactive shell has tavya's completion registered (null: could not tell). */
function newShellRegisters(shell: string, host: ShellHost): { ok: boolean | null; detail: string } {
  const program = shell;
  const args = shell === 'fish' ? ['-c', 'complete -C "tavya completio"']
    : shell === 'zsh' ? ['-ic', 'print -r -- "${_comps[tavya]-}"']
      : [host.platform === 'darwin' ? '-lic' : '-ic', 'complete -p tavya 2>/dev/null'];
  const run = spawnSync(program, args, { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'], env: { ...host.env, TERM: 'dumb' } });
  if (run.error) return { ok: null, detail: (run.error as NodeJS.ErrnoException).code === 'ENOENT' ? `${shell} is not installed here` : `could not start ${shell}: ${run.error.message}` };
  if (run.status === null) return { ok: null, detail: `a new ${shell} did not answer within 10 s` };
  const said = run.stdout ?? '';
  const ok = shell === 'fish' ? /^completion\b/m.test(said) : shell === 'zsh' ? said.trim() === '_tavya' : /-F _tavya tavya/.test(said);
  return { ok, detail: ok ? `a new ${shell} has it` : `a new ${shell} does not have it` };
}

/** `tavya completion --check`: is it on, is the `tavya` the shell runs this one, and does Tab answer quickly. */
export function check(shell: string, host: ShellHost): { ok: boolean; checks: Check[] } {
  const checks: Check[] = [];
  const state = installed(shell, host);
  const shown = tilde(state.file, host.home);
  checks.push(state.on
    ? { name: 'installed', ok: true, detail: shell === 'fish' ? `${shown}${state.current ? '' : ' (from another tavya version; --install updates it)'}` : `${shown} line ${state.line}` }
    : { name: 'installed', ok: false, detail: `${shown} does not turn it on`, fix: 'tavya completion --install' });
  const found = tavyaOnPath(host.env);
  let version: string | undefined;
  if (found) {
    const run = spawnSync(found, ['--version'], { encoding: 'utf8', timeout: 10_000, env: host.env });
    version = run.stdout?.trim();
  }
  checks.push(!found ? { name: 'path', ok: false, detail: 'no `tavya` on PATH: the shell runs `tavya __complete` on each Tab', fix: 'put tavya on your PATH' }
    : { name: 'path', ok: version === VERSION, detail: `${found} is ${version || 'not runnable'}${version === VERSION ? '' : ` (this is ${VERSION})`}`,
      ...(version === VERSION ? {} : { fix: 'Tab uses the tavya on PATH: update or reinstall it' }) });
  if (found) {
    const started = process.hrtime.bigint();
    const run = spawnSync(found, ['__complete', shell === 'bash' ? 'bash' : shell, ...(shell === 'bash' ? ['tavya task l'] : ['task', 'l'])],
      { encoding: 'utf8', timeout: 10_000, env: { ...host.env, TAVYA_COMPLETION_REFRESH: '0' } });
    const ms = Number((process.hrtime.bigint() - started) / 1_000_000n);
    const ok = /^list\b/m.test(run.stdout ?? '');
    checks.push({ name: 'answers', ok, detail: ok ? `Tab answers in ${ms} ms (tavya task l → list)` : '`tavya __complete` gave no answer (an older tavya?)' });
  }
  if (state.on) {
    const fresh = newShellRegisters(shell, host);
    checks.push({ name: 'new-shell', ...fresh, ...(fresh.ok === false ? { fix: `something later in ${shown} may undo it; run \`${shell === 'fish' ? 'complete -c tavya' : shell === 'zsh' ? 'echo $_comps[tavya]' : 'complete -p tavya'}\` in a new terminal` } : {}) });
  }
  return { ok: checks.every((entry) => entry.ok !== false), checks };
}

/** The shell a command means: the one named, else the one in use; none: a usage error naming them. */
function chooseShell(named: string | undefined, host: ShellHost): { shell: string; detected?: 'parent' | 'SHELL' } {
  if (named) {
    if (!(SHELLS as readonly string[]).includes(named)) throw new CliError(`usage: tavya completion bash|zsh|fish [--install|--check] (not "${named}")`, EXIT.usage);
    return { shell: named };
  }
  const found = detectShell(host);
  if (!found) throw new CliError('cannot tell your shell; name it: tavya completion bash|zsh|fish [--install|--check]', EXIT.usage);
  return { shell: found.shell, detected: found.from };
}

export function completionCommand(args: string[], flags: Record<string, any>, out: Output, host: ShellHost = realShellHost(),
  write: (text: string) => void = (text) => process.stdout.write(text)): number {
  const named = args[0];
  if (flags.install && flags.check) throw new CliError('--install or --check, not both', EXIT.usage);
  if (flags.install) {
    const { shell } = chooseShell(named, host);
    const done = install(shell, host);
    out.result({ shell, file: done.file, changed: done.changed }, done.message);
    return 0;
  }
  if (flags.check) {
    const { shell, detected } = chooseShell(named, host);
    const result = check(shell, host);
    const mark = (ok: boolean | null) => ok === true ? '✓' : ok === false ? '✗' : '?';
    out.result({ shell, ok: result.ok, checks: result.checks }, [`${shell}${detected ? ` (${detected === 'parent' ? 'the shell you ran this in' : 'your login shell, $SHELL'})` : ''}:`,
      ...result.checks.map((entry) => `${mark(entry.ok)} ${entry.detail}${entry.fix ? `\n    → ${entry.fix}` : ''}`)].join('\n'));
    return result.ok ? 0 : 1;
  }
  if (named) {
    const script = scriptFor(named);
    if (!script) throw new CliError(`usage: tavya completion bash|zsh|fish (not "${named}")`, EXIT.usage);
    write(script);
    return 0;
  }
  const { shell, detected } = chooseShell(undefined, host);
  const state = installed(shell, host);
  const shown = tilde(state.file, host.home);
  const why = detected === 'parent' ? 'the shell you ran this in' : 'your login shell ($SHELL)';
  const text = state.on ? `${shell} (${why}): completion is on (${shown}). \`tavya completion --check\` tests it.`
    : [`${shell} (${why}). Turn completion on with:`, '  tavya completion --install',
      shell === 'fish' ? `which writes ${shown}; or: tavya completion fish > ${shown}` : `which adds this line to ${shown}:\n  ${rcLine(shell)}`,
      `\`tavya completion ${shell}\` prints the script itself.`].join('\n');
  out.result({ shell, detected, file: state.file, installed: state.on, line: shell === 'fish' ? null : rcLine(shell) }, text);
  return 0;
}

/**
 * One line for `tavya login`'s success, the first time only, when completion
 * is not on for the shell in use: how to turn it on. undefined otherwise.
 */
export function completionHint(host: ShellHost = realShellHost(), dir = configDir()): string | undefined {
  const marker = path.join(dir, 'completion-hint');
  try {
    if (fs.existsSync(marker)) return undefined;
    const found = detectShell(host);
    if (!found || installed(found.shell, host).on) return undefined;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(marker, `${new Date().toISOString()}\n`);
    return 'Tab completion (commands, flags, accounts, projects, tasks): tavya completion --install';
  } catch { return undefined; }
}
