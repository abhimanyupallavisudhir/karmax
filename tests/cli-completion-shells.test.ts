/**
 * Tab completion in the real shells — bash (and bash 3.2, as macOS has it,
 * when TAVYA_TEST_BASH32 names one), zsh (without compinit, and as an $fpath
 * file) and fish — through the bundled `tavya` on PATH, turned on with
 * `tavya completion --install` as a person would. Each shell missing here is
 * skipped and says so; with TAVYA_TEST_SHELLS=require (CI) it fails instead.
 * Also --install's choice of rc file, its idempotence, and --check.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pty from 'node-pty';
import { Credentials } from '../src/cli/config.js';
import { remember } from '../src/cli/completion-cache.js';
import { SCRIPTS } from '../src/cli/completion.js';
import { check, completionCommand, completionHint, detectShell, install, installed, rcFile, rcLine, type ShellHost } from '../src/cli/completion-install.js';
import { output } from '../src/cli/util.js';

const SERVER = 'https://tavya.example';
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-shells-'));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

const which = (program: string) => spawnSync('sh', ['-c', `command -v ${program}`], { encoding: 'utf8' }).stdout.trim() || undefined;
const required = process.env.TAVYA_TEST_SHELLS === 'require';
const SHELL_PATHS: Record<string, string | undefined> = { bash: which('bash'), zsh: which('zsh'), fish: which('fish'), bash32: process.env.TAVYA_TEST_BASH32 };

/** A test that runs only where the shell is (and fails without it under TAVYA_TEST_SHELLS=require). */
function withShell(shell: string, name: string, fn: (program: string) => Promise<void> | void, timeout = 60_000) {
  const program = SHELL_PATHS[shell];
  if (program || required) it(`${shell}: ${name}`, () => {
    if (!program) throw new Error(`${shell} is not installed (TAVYA_TEST_SHELLS=require)`);
    return fn(program);
  }, timeout);
  else it.skip(`${shell}: ${name} (${shell} is not installed here)`, () => undefined);
}

describe('--install: the right file, once', () => {
  const host = (platform: NodeJS.Platform, env: NodeJS.ProcessEnv = {}, parent?: string): ShellHost => {
    const home = fs.mkdtempSync(path.join(temp, 'home-'));
    return { platform, home, env: { HOME: home, ...env }, ...(parent ? { parent } : {}) };
  };
  const out = () => output(false, { write: () => true } as any, { write: () => true } as any);

  it('bash: ~/.bashrc on Linux; on macOS the login file bash reads (never creating one that hides ~/.profile)', () => {
    const linux = host('linux');
    expect(rcFile('bash', linux)).toBe(path.join(linux.home, '.bashrc'));
    const mac = host('darwin');
    expect(rcFile('bash', mac)).toBe(path.join(mac.home, '.bash_profile'));
    fs.writeFileSync(path.join(mac.home, '.profile'), 'export X=1\n');
    expect(rcFile('bash', mac)).toBe(path.join(mac.home, '.profile'));
    fs.writeFileSync(path.join(mac.home, '.bash_profile'), '');
    expect(rcFile('bash', mac)).toBe(path.join(mac.home, '.bash_profile'));
  });

  it('zsh: ~/.zshrc or $ZDOTDIR’s; fish: its completions folder', () => {
    const a = host('darwin');
    expect(rcFile('zsh', a)).toBe(path.join(a.home, '.zshrc'));
    const b = host('linux', { ZDOTDIR: path.join(temp, 'zdot') });
    expect(rcFile('zsh', b)).toBe(path.join(temp, 'zdot', '.zshrc'));
    expect(rcFile('fish', a)).toBe(path.join(a.home, '.config', 'fish', 'completions', 'tavya.fish'));
    const c = host('linux', { XDG_CONFIG_HOME: path.join(temp, 'xdg') });
    expect(rcFile('fish', c)).toBe(path.join(temp, 'xdg', 'fish', 'completions', 'tavya.fish'));
  });

  it('adds one eval line at the end (after compinit), says so, and changes nothing the second time', () => {
    const h = host('linux');
    const zshrc = path.join(h.home, '.zshrc');
    fs.writeFileSync(zshrc, 'autoload -Uz compinit\ncompinit\nalias ll="ls -l"');
    const first = install('zsh', h);
    expect(first.changed).toBe(true);
    expect(first.message).toContain('Added to the end of ~/.zshrc:');
    expect(first.message).toContain('eval "$(tavya completion zsh)"');
    const text = fs.readFileSync(zshrc, 'utf8');
    expect(text).toBe(`autoload -Uz compinit\ncompinit\nalias ll="ls -l"\n\n# tavya shell completion (tavya completion --install)\n${rcLine('zsh')}\n`);
    const second = install('zsh', h);
    expect(second).toMatchObject({ changed: false, message: 'Already on: ~/.zshrc line 6 turns it on.' });
    expect(fs.readFileSync(zshrc, 'utf8')).toBe(text);
  });

  it('bash: eval (bash 3.2 sources nothing from `source <(…)`), guarded for sh reading ~/.profile; names an older pasted copy', () => {
    expect(rcLine('bash')).toBe('[ -n "$BASH_VERSION" ] && command -v tavya >/dev/null && eval "$(tavya completion bash)"');
    const h = host('linux');
    fs.writeFileSync(path.join(h.home, '.bashrc'), `# old\n${SCRIPTS.bash!.replace('complete -o nospace -F', 'complete -o default -F')}`);
    const done = install('bash', h);
    expect(done.message).toMatch(/also holds an older copy of tavya’s bash completion/);
    expect(installed('bash', h)).toMatchObject({ on: true, pastedCopy: true });
  });

  it('fish: writes the completions file, updates one from another version, leaves the same one alone', () => {
    const h = host('linux');
    expect(install('fish', h)).toMatchObject({ changed: true });
    expect(fs.readFileSync(rcFile('fish', h), 'utf8')).toBe(SCRIPTS.fish);
    expect(install('fish', h)).toMatchObject({ changed: false });
    fs.writeFileSync(rcFile('fish', h), 'function __tavya_complete\nend\n');
    expect(install('fish', h).message).toMatch(/^Updated/);
  });

  it('knows the shell it was typed into, else $SHELL; `tavya completion` alone says which and the line to add', () => {
    expect(detectShell(host('linux', { SHELL: '/bin/bash' }, 'zsh'))).toEqual({ shell: 'zsh', from: 'parent' });
    expect(detectShell(host('linux', { SHELL: '/usr/local/bin/fish' }, 'node'))).toEqual({ shell: 'fish', from: 'SHELL' });
    expect(detectShell(host('linux', {}, 'node'))).toBeUndefined();
    const h = host('darwin', { SHELL: '/bin/zsh' }, '-zsh');
    let said = '';
    const quiet = output(false, { write: (text: string) => { said += text; return true; } } as any, { write: () => true } as any);
    expect(completionCommand([], {}, quiet, h)).toBe(0);
    expect(said).toContain('zsh (the shell you ran this in). Turn completion on with:');
    expect(said).toContain(`which adds this line to ~/.zshrc:\n  ${rcLine('zsh')}`);
    expect(() => completionCommand([], {}, out(), host('linux', {}, 'node'))).toThrow(/cannot tell your shell/);
    expect(() => completionCommand(['tcsh'], {}, out(), h)).toThrow(/bash\|zsh\|fish/);
    let script = '';
    completionCommand(['zsh'], {}, out(), h, (text) => { script = text; });
    expect(script).toBe(SCRIPTS.zsh);
  });

  it('tells a new sign-in once how to turn it on, only while it is off', () => {
    const h = host('linux', { SHELL: '/bin/bash' }, 'bash');
    const dir = path.join(h.home, 'config');
    expect(completionHint(h, dir)).toBe('Tab completion (commands, flags, accounts, projects, tasks): tavya completion --install');
    expect(completionHint(h, dir)).toBeUndefined();
    const on = host('linux', { SHELL: '/bin/bash' }, 'bash');
    install('bash', on);
    expect(completionHint(on, path.join(on.home, 'config'))).toBeUndefined();
  });

  it('the scripts stay small and list no words (they ask `tavya __complete`)', () => {
    for (const [shell, script] of Object.entries(SCRIPTS)) {
      expect(script.split('\n').length, shell).toBeLessThan(45);
      expect(script, shell).toContain('tavya __complete');
      expect(script, shell).not.toMatch(/\bclone\b|\bsecrets\b/);
    }
    // bash 3.2: no compopt, no mapfile, no associative arrays, no ${x,,} / ${x^^}, no `source <(…)`.
    expect(SCRIPTS.bash).not.toMatch(/compopt|mapfile|readarray|declare -A|local -A|,,\}|\^\^\}|source <\(/);
  });
});

describe('in the real shells', () => {
  const home = path.join(temp, 'home');
  const bin = path.join(temp, 'bin');
  const work = path.join(temp, 'work');
  let env: NodeJS.ProcessEnv;

  beforeAll(async () => {
    for (const dir of [home, bin, work, path.join(work, 'sub dir')]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(work, 'notes file.md'), '');
    const bundle = path.join(temp, 'tavya.mjs');
    execFileSync(process.execPath, ['-e', `require('esbuild').buildSync({ entryPoints: ['src/cli/bin.ts'], bundle: true, platform: 'node', format: 'esm',
      target: 'node22', outfile: ${JSON.stringify(bundle)}, banner: { js: '#!/usr/bin/env node' }, logLevel: 'error' })`], { cwd: path.join(__dirname, '..') });
    fs.chmodSync(bundle, 0o755);
    fs.symlinkSync(bundle, path.join(bin, 'tavya'));
    const config = path.join(temp, 'config');
    const cache = path.join(temp, 'cache');
    const store = new Credentials(config, { keychain: false });
    await store.save(SERVER, { id: 'user_ada', name: 'Ada Lovelace', email: 'ada@example.test' }, { accessToken: 'a' }, { activate: true });
    await store.save(SERVER, { id: 'user_nisada', name: 'Niṣāda Hermaphroditarchaṃśa', email: 'nisada@example.test' }, { accessToken: 'n' }, { activate: false });
    await store.setDefault(SERVER);
    remember(SERVER, 'user_ada', '/api/organizations', [{ id: 'org_acme', name: 'Acme', slug: 'acme' }], cache);
    remember(SERVER, 'user_ada', '/api/projects', [{ id: 'proj_web', name: 'Web', organizationId: 'org_acme' }], cache);
    remember(SERVER, 'user_ada', '/api/projects/proj_web/tasks', [{ id: 't7', num: 7, title: 'Fix the login' }, { id: 't12', num: 12, title: 'Dark mode' }], cache);
    remember(SERVER, 'user_nisada', '/api/organizations', [{ id: 'org_n', name: 'Nisada', slug: 'nisada' }], cache);
    remember(SERVER, 'user_nisada', '/api/projects', [{ id: 'proj_lab', name: 'Lab', organizationId: 'org_n' }], cache);
    const { TAVYA_ACCOUNT: _account, TAVYA_URL: _url, KARMAX_GATEWAY_URL: _gateway, TAVYA_TOKEN: _token, KARMAX_TOKEN: _karmax, ...rest } = process.env;
    env = { ...rest, HOME: home, ZDOTDIR: home, XDG_CONFIG_HOME: path.join(home, '.config'), PATH: `${bin}:${process.env.PATH}`, TERM: 'xterm',
      TAVYA_CONFIG_DIR: config, TAVYA_COMPLETION_DIR: cache, TAVYA_COMPLETION_REFRESH: '0', TAVYA_NO_UPDATE_CHECK: '1', LANG: 'C.UTF-8' };
    // Ubuntu's /etc/zsh/zshrc runs compinit (without -i) unless this is set: plain zsh, as on macOS, runs none.
    fs.writeFileSync(path.join(home, '.zshenv'), 'skip_global_compinit=1\n');
    for (const shell of ['bash', 'zsh', 'fish']) {
      const run = spawnSync(path.join(bin, 'tavya'), ['completion', '--install', shell], { encoding: 'utf8', env });
      expect(run.status, run.stderr).toBe(0);
    }
  }, 60_000);

  /** _tavya run as bash's programmable completion runs it, in an interactive bash that read ~/.bashrc. */
  const bashComplete = (program: string, line: string) => {
    const driver = `COMP_LINE=${JSON.stringify(line)}; COMP_POINT=\${#COMP_LINE}; COMP_WORDS=($COMP_LINE); COMP_CWORD=$(( \${#COMP_WORDS[@]} - 1 ))
case "$COMP_LINE" in *" ") COMP_CWORD=\${#COMP_WORDS[@]} ;; esac
complete -p tavya >/dev/null || exit 3
_tavya; for r in "\${COMPREPLY[@]}"; do printf '[%s]\\n' "$r"; done`;
    const run = spawnSync(program, ['-ic', driver], { encoding: 'utf8', env, cwd: work, timeout: 20_000 });
    expect(run.status, run.stderr).toBe(0);
    return run.stdout.trim().split('\n').filter(Boolean);
  };

  for (const shell of ['bash', 'bash32']) {
    withShell(shell, 'commands, subcommands, flags, values, accounts, tasks and files', (program) => {
      if (shell === 'bash32') expect(spawnSync(program, ['--version'], { encoding: 'utf8' }).stdout).toMatch(/version 3\.2/);
      expect(bashComplete(program, 'tavya comple')).toEqual(['[completion ]']);
      expect(bashComplete(program, 'tavya task li')).toEqual(['[list ]']);
      expect(bashComplete(program, 'tavya task l')).toEqual(['[list  (Open tasks)]', '[logs  (Its events)]']);
      expect(bashComplete(program, 'tavya env --format=j')).toEqual(['[json ]']);
      expect(bashComplete(program, 'tavya pull --no-s')).toEqual(['[--no-secrets ]']);
      expect(bashComplete(program, 'tavya use ni')).toEqual(['[nisada ]']);
      expect(bashComplete(program, 'tavya task show --project acme/web 1')).toEqual(['[12 ]']);
      expect(bashComplete(program, 'tavya clone ')).toEqual(['[acme/web ]']);
      expect(bashComplete(program, 'tavya --account nisada clone ')).toEqual(['[nisada/lab ]']);
      expect(bashComplete(program, 'tavya add not')).toEqual(['[notes\\ file.md ]']);
      expect(bashComplete(program, 'tavya import su')).toEqual(['[sub\\ dir/]']);
      // Free text: nothing at all, not file names.
      expect(bashComplete(program, 'tavya login --name no')).toEqual([]);
    });
  }

  /** Type into an interactive shell on a terminal, and read the screen until `want` shows (or time runs out). */
  async function typed(program: string, args: string[], keys: string, want: RegExp): Promise<string> {
    const term = pty.spawn(program, args, { cols: 160, rows: 40, cwd: work, env: env as Record<string, string> });
    let screen = '';
    term.onData((data) => { screen += data; });
    const plain = () => screen.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b[()][A-Z0-9]|\x1b[=>]|\x1b\][^\x07]*\x07|\r/g, '');
    const until = async (pattern: RegExp, ms: number) => {
      for (const end = Date.now() + ms; Date.now() < end && !pattern.test(plain());) await new Promise((resolve) => setTimeout(resolve, 50));
    };
    try {
      await until(/[>$%] ?$/m, 5000);
      term.write(keys);
      await until(want, 8000);
      return plain();
    } finally { term.kill(); }
  }

  withShell('bash', 'Tab on a real terminal (readline)', async (program) => {
    const screen = await typed(program, ['-i'], 'tavya task sta\t', /tavya task status $/m);
    expect(screen).toMatch(/tavya task status $/m);
  });

  withShell('zsh', 'turned on without compinit (plain macOS zsh): commands, values with descriptions, accounts', async (program) => {
    expect(fs.readFileSync(path.join(home, '.zshrc'), 'utf8')).not.toMatch(/^[^#]*compinit/m);
    expect(await typed(program, ['-i'], 'tavya comple\t', /tavya completion $/m)).toMatch(/tavya completion $/m);
    const tasks = await typed(program, ['-i'], 'tavya task show --project acme/web \t', /Dark mode/);
    expect(tasks).toMatch(/12\s+--\s+Dark mode/);
    expect(tasks).toMatch(/7\s+--\s+Fix the login/);
    expect(await typed(program, ['-i'], 'tavya use ni\t', /tavya use nisada $/m)).toMatch(/tavya use nisada $/m);
    expect(await typed(program, ['-i'], 'tavya env --format \t', /dotenv/)).toMatch(/dotenv\s+json\s+shell/);
    expect(await typed(program, ['-i'], 'tavya import su\t', /sub\\ dir\//)).toMatch(/tavya import sub\\ dir\//);
    expect(await typed(program, ['-i'], 'tavya add --data=not\t', /file\.md $/m)).toMatch(/tavya add --data=notes\\ file\.md $/m);
  });

  withShell('zsh', 'as a file _tavya in $fpath (with compinit)', async (program) => {
    const fpath = path.join(temp, 'zfunc');
    fs.mkdirSync(fpath, { recursive: true });
    fs.writeFileSync(path.join(fpath, '_tavya'), SCRIPTS.zsh!);
    const zdot = path.join(temp, 'zdot-fpath');
    fs.mkdirSync(zdot, { recursive: true });
    fs.writeFileSync(path.join(zdot, '.zshenv'), 'skip_global_compinit=1\n');
    fs.writeFileSync(path.join(zdot, '.zshrc'), `PROMPT='> '\nfpath=(${fpath} $fpath)\nautoload -Uz compinit && compinit -i -d ${zdot}/.zcompdump\n`);
    const saved = env.ZDOTDIR;
    env.ZDOTDIR = zdot;
    try {
      expect(await typed(program, ['-i'], 'tavya task l\t', /logs\s+--\s+Its events/)).toMatch(/list\s+--\s+Open tasks/);
    } finally { env.ZDOTDIR = saved; }
  });

  const fish = (program: string, line: string) => spawnSync(program, ['-c', `complete -C ${JSON.stringify(line)}`], { encoding: 'utf8', env, cwd: work, timeout: 20_000 })
    .stdout.trim().split('\n').filter(Boolean);

  withShell('fish', 'its completions file: subcommands with descriptions, values, accounts, tasks, files', (program) => {
    expect(fish(program, 'tavya task l')).toEqual(['list\tOpen tasks', 'logs\tIts events']);
    expect(fish(program, 'tavya env --format ')).toEqual(['dotenv', 'json', 'shell']);
    expect(fish(program, 'tavya use ni')).toEqual([expect.stringMatching(/^nisada\tNiṣāda/)]);
    // fish sorts them itself.
    expect(fish(program, 'tavya task show --project acme/web ')).toEqual(['7\tFix the login', '12\tDark mode']);
    expect(fish(program, 'tavya add notes')).toEqual([expect.stringMatching(/^notes file\.md/)]);
    expect(fish(program, 'tavya add --data=notes')).toEqual([expect.stringMatching(/^--data=notes file\.md/)]);
    expect(fish(program, 'tavya login --name ')).toEqual([]);
  });

  withShell('fish', 'Tab on a real terminal', async (program) => {
    expect(await typed(program, ['-i'], 'tavya comple\t', /tavya completion $/m)).toMatch(/tavya completion $/m);
  });

  for (const shell of ['bash', 'zsh', 'fish']) {
    withShell(shell, '--check: installed, the tavya on PATH, Tab answers, a new shell has it', () => {
      const run = spawnSync(path.join(bin, 'tavya'), ['completion', '--check', shell, '--json'], { encoding: 'utf8', env, cwd: work, timeout: 60_000 });
      const report = JSON.parse(run.stdout) as { ok: boolean; checks: Array<{ name: string; ok: boolean | null; detail: string }> };
      expect(report.checks.map((entry) => [entry.name, entry.ok])).toEqual([['installed', true], ['path', true], ['answers', true], ['new-shell', true]]);
      expect(report.ok).toBe(true);
      expect(run.status).toBe(0);
    });
  }

  it('--check says what is wrong when completion is off', () => {
    const bare = fs.mkdtempSync(path.join(temp, 'bare-'));
    const result = check('zsh', { platform: 'linux', home: bare, env: { ...env, HOME: bare, ZDOTDIR: bare } });
    expect(result.ok).toBe(false);
    expect(result.checks[0]).toMatchObject({ name: 'installed', ok: false, fix: 'tavya completion --install' });
  });
});
