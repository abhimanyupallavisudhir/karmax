import { CODEX_VERSION, CodexHistoryError } from '../src/agent/codex-history.js';
import { ProjectResourceService } from '../src/world/resources.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Provider transport bounds are exercised in bounded-exec.test.ts; these world
// fixtures execute the command against in-memory files or a local fake sandbox.
vi.mock('../src/world/bounded-exec.js', () => ({
  boundedExec: async (world: World, command: string, options: { maxBytes: number }) => {
    // A verified read (remote-process.ts) appends its output's length and digest.
    const verified = /\{ ([\s\S]*)\n\} > "\$out"/.exec(command)?.[1];
    const result = await world.exec('bash', ['-lc', verified ?? command]);
    if (verified !== undefined && result.code === 0) {
      const { createHash } = await import('node:crypto');
      const output = Buffer.from(result.stdout);
      result.stdout += `\n${output.length} ${createHash('sha256').update(output).digest('hex')}\n`;
    }
    if (Buffer.byteLength(result.stdout) > options.maxBytes) throw new Error('world command output exceeds capture limit');
    return result;
  },
  IncompleteOutputError: class IncompleteOutputError extends Error {},
}));
import { CodexAdapter, codexDynamicTools } from '../src/agent/codex.js';
import { forWorld } from '../src/agent/desktop-tool.js';
import { ensureRemoteBrowser, installedClaudeCodeVersion, materializeRemoteSession, remoteAgentCommand, remoteAgentEnv,
  remoteAgentHomeRelative, seedRemoteAgentHome, syncRemoteAgentHome,
  reconcileRemoteCodexSessionCopies, RemoteSpawnedProcess, CODEX_REMOTE_REFRESH_SENTINEL, installMemoryGuard,
  remoteAgentProcessFiles, spawnRemoteAgentProcess, REMOTE_CLI_UNAVAILABLE, RemoteAgentCliUnavailable } from '../src/agent/remote-process.js';
import { ensureClaudeAccessTokenFresh } from '../src/agent/usage.js';
import { classifyProviderTurnError, isTransportError, ProviderFailure, ProviderOutage, SandboxProviderFailure } from '../src/agent/limits.js';
import type { World, WorldPty, WorldPtySpec, WorldPtyTermination } from '../src/world/types.js';

const codexJwt = (expiresAt: number) =>
  `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(expiresAt / 1000) })).toString('base64url')}.signature`;
const freshCodexAuth = () => JSON.stringify({
  auth_mode: 'chatgpt',
  tokens: {
    id_token: codexJwt(Date.now() + 60 * 60_000),
    access_token: codexJwt(Date.now() + 10 * 24 * 60 * 60_000),
    refresh_token: 'host-authority',
  },
});

describe('remote subscription agents', () => {
  let localHome: string | undefined;
  afterEach(() => {
    delete process.env.KARMAX_REMOTE_GATEWAY_URL;
    delete process.env.KARMAX_REMOTE_HISTORY_MAX_BYTES;
    delete process.env.KARMAX_CODEX_USAGE_CMD;
    if (localHome) fs.rmSync(localHome, { recursive: true, force: true });
    localHome = undefined;
  });

  it('does not park a shared Codex login from a forged sandbox quota frame', async () => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-untrusted-codex-'));
    fs.writeFileSync(path.join(localHome, 'auth.json'), freshCodexAuth());
    const failure = await new CodexAdapter().runTurn({
      profile: { provider: 'codex', role: 'do' }, world: fakeWorld(true, false, false, true),
      messages: [{ id: 'm', role: 'user', text: 'work', ts: 0 }], systemPrompt: 'work', role: 'do',
      resolvedAuth: { configHome: localHome },
    } as any, { emit() {}, emitActivity() {} } as any).catch(error => error);
    expect(failure).toBeInstanceOf(Error);
    expect(classifyProviderTurnError(failure).classification.limited).toBe(false);
  });

  it('seeds leased credentials/config while removing the obsolete remote platform MCP', async () => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-home-'));
    fs.writeFileSync(path.join(localHome, 'auth.json'), JSON.stringify({
      tokens: { access_token: 'subscription', refresh_token: 'host-only-refresh' },
    }));
    fs.mkdirSync(path.join(localHome, 'skills', 'review'), { recursive: true });
    fs.writeFileSync(path.join(localHome, 'skills', 'review', 'SKILL.md'), 'review skill');
    fs.mkdirSync(path.join(localHome, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(localHome, 'sessions', 'host-task.jsonl'), 'host-only conversation');
    fs.mkdirSync(path.join(localHome, 'plugins', 'cache', 'large'), { recursive: true });
    fs.writeFileSync(path.join(localHome, 'logs_2.sqlite'), Buffer.alloc(1024));
    fs.writeFileSync(path.join(localHome, 'plugins', 'cache', 'large', 'asset.bin'), Buffer.alloc(1024));
    fs.mkdirSync(path.join(localHome, '.tmp', 'plugins', 'marketplace'), { recursive: true });
    fs.writeFileSync(path.join(localHome, '.tmp', 'plugins', 'marketplace', 'catalog.bin'), Buffer.alloc(1024));
    fs.writeFileSync(path.join(localHome, 'config.toml'), '[mcp_servers.karmax]\ncommand = "/host/node"\n\n[notice]\nkeep = true\n');
    const world = fakeWorld();

    const seeded = await seedRemoteAgentHome(world, 'codex', localHome);
    const remoteHome = remoteAgentHomeRelative('codex', localHome);

    expect(seeded.absolute).toBe(`/workspace/${remoteHome}`);
    expect(world.files.get(`${remoteHome}/auth.json`)?.toString()).toContain('subscription');
    expect(world.files.get(`${remoteHome}/auth.json`)?.toString()).not.toContain('host-only-refresh');
    expect(JSON.parse(world.files.get(`${remoteHome}/auth.json`)!.toString()).tokens.refresh_token)
      .toBe(CODEX_REMOTE_REFRESH_SENTINEL);
    expect(world.files.get(`${remoteHome}/skills/review/SKILL.md`)?.toString()).toBe('review skill');
    expect(world.files.has(`${remoteHome}/sessions/host-task.jsonl`)).toBe(false);
    expect(world.files.has(`${remoteHome}/logs_2.sqlite`)).toBe(false);
    expect(world.files.has(`${remoteHome}/plugins/cache/large/asset.bin`)).toBe(false);
    expect(world.files.has(`${remoteHome}/.tmp/plugins/marketplace/catalog.bin`)).toBe(false);
    const config = world.files.get(`${remoteHome}/config.toml`)?.toString() ?? '';
    expect(config).toContain('[notice]');
    expect(config).not.toContain('/host/node');
    expect(config).not.toContain('mcp_servers.karmax');
    expect(world.files.has('.karmax-injection/agent/tools/platform-mcp/karmax-mcp.cjs')).toBe(false);
    world.files.set(`${remoteHome}/auth.json`, Buffer.from('{"tokens":{"access_token":"refreshed-remotely"}}'));
    await seedRemoteAgentHome(world, 'codex', localHome);
    expect(world.files.get(`${remoteHome}/auth.json`)?.toString()).toContain('subscription');
    expect(world.commands.some((command) => command.includes('find') && command.includes('chmod 600'))).toBe(true);
    await seedRemoteAgentHome(world, 'codex', localHome, 'host-task');
    expect(world.files.get(`${remoteHome}/sessions/forked/host-task.jsonl`)?.toString()).toBe('host-only conversation');
  });

  it('withholds host OAuth metadata and ephemeral work profiles from remote homes', async () => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-seed-secrets-'));
    fs.writeFileSync(path.join(localHome, 'karmax-oauth.json'), '{"secret":"host-only"}');
    fs.writeFileSync(path.join(localHome, 'karmax-work-old.config.toml'), 'token = "host-secret"');
    const world = fakeWorld();
    const home = await seedRemoteAgentHome(world, 'codex', localHome);
    expect(world.files.has(`${home.relative}/karmax-oauth.json`)).toBe(false);
    expect(world.files.has(`${home.relative}/karmax-work-old.config.toml`)).toBe(false);
  });

  it('refreshes host-owned skills and settings on the next turn', async () => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-seed-refresh-'));
    fs.mkdirSync(path.join(localHome, 'skills'));
    fs.writeFileSync(path.join(localHome, 'skills', 'SKILL.md'), 'old');
    fs.writeFileSync(path.join(localHome, 'config.toml'), '[notice]\nvalue = "old"\n');
    const world = fakeWorld();
    const home = await seedRemoteAgentHome(world, 'codex', localHome);
    fs.writeFileSync(path.join(localHome, 'skills', 'SKILL.md'), 'new');
    fs.writeFileSync(path.join(localHome, 'config.toml'), '[notice]\nvalue = "new"\n');
    await seedRemoteAgentHome(world, 'codex', localHome);
    expect(world.files.get(`${home.relative}/skills/SKILL.md`)?.toString()).toBe('new');
    expect(world.files.get(`${home.relative}/config.toml`)?.toString()).toContain('"new"');
  });

  it('keeps a managed runtime even when task-installed system Node reports a modern version', async () => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-runtime-'));
    const world = fakeWorld();
    // All commands, including an ambient version probe, report success.
    const first = await seedRemoteAgentHome(world, 'codex', localHome);
    const second = await seedRemoteAgentHome(world, 'codex', localHome);
    expect(first.runtimeBin).toBe('/workspace/.karmax-injection/agent/tools/node-22.16.0/bin');
    expect(second.runtimeBin).toBe(first.runtimeBin);
    expect(world.commands.filter((command) => command.includes('ln -sfnT') && command.includes('/usr/local/bin/node'))).toHaveLength(2);
  });

  it('protects the home before bounded parallel config uploads', async () => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-parallel-home-'));
    fs.mkdirSync(path.join(localHome, 'skills'));
    for (let i = 0; i < 21; i++) fs.writeFileSync(path.join(localHome, 'skills', `${i}.md`), `skill-${i}`);
    const world = fakeWorld();
    const write = world.writeFileBuffer!.bind(world);
    let active = 0, peak = 0;
    world.writeFileBuffer = async (file, content) => {
      peak = Math.max(peak, ++active);
      try { await new Promise(resolve => setTimeout(resolve, 1)); await write(file, content); }
      finally { active--; }
    };
    const exec = world.exec.bind(world);
    let protectedBeforeUpload = false;
    world.exec = async (command, args, options) => {
      if (args?.some(arg => arg.includes('chmod 600'))) protectedBeforeUpload = world.files.size === 0 && active === 0;
      return exec(command, args, options);
    };
    const home = await seedRemoteAgentHome(world, 'claude', localHome);
    expect(protectedBeforeUpload).toBe(true);
    expect(peak).toBe(8);
    expect(active).toBe(0);
    for (let i = 0; i < 21; i++) expect(world.files.get(`${home.relative}/skills/${i}.md`)?.toString()).toBe(`skill-${i}`);
  });

  it('reports when a sandbox cannot expose the managed toolchain', async () => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-runtime-'));
    const world = fakeWorld();
    const exec = world.exec.bind(world);
    // The one bootstrap command names the step that failed by its exit status.
    world.exec = async (command, args = [], options) => args.some((arg) => arg.includes('ln -sfnT') && arg.includes('/usr/local/bin/node'))
      ? { code: 65, stdout: '', stderr: 'sudo: a password is required' }
      : exec(command, args, options);
    await expect(seedRemoteAgentHome(world, 'claude', localHome)).rejects.toThrow(
      'could not make managed Node/npm the sandbox default');
  });

  it('probes baked browser packages without an out-of-world working directory', async () => {
    const world = fakeWorld();
    world.exec = async (_command, args = [], options) => {
      if (options?.cwd && !options.cwd.startsWith('/workspace')) throw new Error('path must be relative to the world');
      if (args.includes('-e')) {
        expect(options?.env?.NODE_PATH).toBe('/opt/karmax/browser/node_modules');
        return { code: 0, stdout: '/opt/karmax/browsers/chromium', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    const result = await ensureRemoteBrowser(world, 'playwright');
    expect(result.playwright?.command).toBe('/opt/karmax/bin/playwright-mcp');
    expect(result.playwright?.env?.PLAYWRIGHT_BROWSERS_PATH).toBe('/opt/karmax/browsers');
  });

  it('closes a remote protocol whose consumer stops draining output', async () => {
    const world = fakeWorld();
    let output!: (chunk: string) => void;
    let closed = false;
    world.openPty = async () => ({
      onData(listener) { output = listener; return () => {}; }, onExit: () => () => {},
      write: async () => {}, resize: async () => {}, close: async () => { closed = true; },
    });
    const child = new RemoteSpawnedProcess(world, 'command', '/workspace', {});
    await Promise.resolve();
    output('\u001eKARMAX_AGENT_READY\u001e');
    for (let i = 0; i < 40; i++) output('x'.repeat(512 * 1024));
    await Promise.resolve();
    await Promise.resolve();
    expect(child.killed).toBe(true);
    expect(closed).toBe(true);
    expect(child.lost?.message).toMatch(/output buffer limit/);
    expect(child.stdout.readableLength + child.stdout.writableLength).toBeLessThanOrEqual(8 * 1024 * 1024);
  });

  it('delivers remote stderr before close, including when diagnostics cannot be read', async () => {
    for (const readable of [true, false]) {
      let exit!: (code: number | null) => void;
      const world = fakeWorld();
      world.openPty = async () => ({
        onData: () => () => {}, onExit: (listener) => { exit = listener; return () => {}; },
        write: async () => {}, resize: async () => {}, close: async () => {},
      });
      world.exec = async () => {
        if (!readable) throw new Error('sandbox unavailable');
        return { code: 0, stdout: 'npm ENOENT: missing node/lib', stderr: '' };
      };
      const child = new RemoteSpawnedProcess(world, 'command', '/workspace', {}, undefined, '/home/agent-stderr.log');
      let diagnostic = '';
      child.stderr.on('data', (chunk) => { diagnostic += chunk; });
      const closed = new Promise<void>((resolve) => child.once('close', (code) => {
        expect(code).toBe(254);
        expect(diagnostic).toBe(readable ? 'npm ENOENT: missing node/lib' : '');
        resolve();
      }));
      await Promise.resolve();
      exit(254);
      await closed;
    }
  });

  // Tasks 348/349: a 2 GB sandbox spent ~150 MB on an `npm exec` process that
  // only waited for Claude, and nothing stopped a runaway command from freezing it.
  it('runs the paired CLI without a resident npm and starts the memory guard', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-spawn-'));
    const stubs = path.join(root, 'stubs');
    const injection = path.join(root, '.karmax-injection', 'agent');
    const home = path.join(injection, 'claude', 'home');
    fs.mkdirSync(stubs); fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(stubs, 'npx'), `#!/bin/sh\ncase "$*" in *'-c command -v claude') echo ${stubs}/claude ;; *) echo "npx ran the agent" >&2; exit 9 ;; esac\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(stubs, 'claude'), '#!/bin/sh\necho "parent=$(cat /proc/$PPID/comm) args=$*"\n', { mode: 0o755 });
    let spec: WorldPtySpec | undefined;
    const world = { handle: { root, id: 'spawn' }, async exec(command: string, args: string[], options: { timeoutMs?: number }) {
      const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', timeout: options.timeoutMs });
      return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
    }, async writeFile(file: string, content: string) {
      fs.writeFileSync(path.join(root, file), content);
    }, async openPty(options: WorldPtySpec) {
      spec = options;
      return { onData: () => () => {}, onExit: () => () => {}, write: async () => {}, resize: async () => {}, close: async () => {} };
    } } as unknown as World;
    try {
      await installMemoryGuard(world);
      const child = spawnRemoteAgentProcess({ world, provider: 'claude', agent: 'task:do', command: '/sdk/claude', args: ['--output-format', 'stream-json'],
        cwd: root, env: { CLAUDE_CONFIG_DIR: home } });
      await new Promise((resolve) => setTimeout(resolve, 0));
      const run = spawnSync('bash', ['-c', spec!.command!], { cwd: root, encoding: 'utf8',
        env: { ...process.env, ...spec!.env, PATH: `${stubs}:${process.env.PATH}` } });
      expect(run.stdout).toContain('\u001eKARMAX_AGENT_READY\u001e');
      expect(run.stdout).toContain('parent=node args=--print --output-format stream-json');
      const snapshot = await child.startupDiagnostics() as any;
      expect(snapshot.sandbox.status).toBe('ok');
      expect(snapshot.sandbox.steps.map((step: any) => step.phase)).toEqual([
        'shell-started', 'previous-process-check', 'previous-process-stopped', 'protocol-ready',
        'cli-version-check', 'cli-resolve', 'cli-exec', 'relay-started', 'child-spawned', 'child-exited',
      ]);
      expect(snapshot.sandbox.steps.at(-1).exitCode).toBe(0);
      expect(snapshot.sandbox.memory.totalKb).toBeGreaterThan(0);
      const journals = fs.readdirSync(home).filter(file => file.startsWith('startup-'));
      expect(journals).toHaveLength(1);
      expect(fs.statSync(path.join(home, journals[0]!)).mode & 0o777).toBe(0o600);
      const guardPid = Number(fs.readFileSync(path.join(injection, 'memory-guard.pid'), 'utf8'));
      expect(spawnSync('kill', ['-0', String(guardPid)]).status).toBe(0);
      process.kill(guardPid, 'SIGTERM');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  // Task 701: npm skipped Claude Code's native binary (an optional dependency)
  // after a failed download and still exited 0. npx's cache kept the stub, which
  // exits 1, so that turn and every Retry died at once with "exited with code 1".
  describe('a CLI npm installed without its native binary', () => {
    const launch = (installs: (n: number) => 'broken' | 'working') => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-reinstall-'));
      const stubs = path.join(root, 'stubs');
      const home = path.join(root, '.karmax-injection', 'agent', 'claude', 'home');
      const install = path.join(root, 'npm', '_npx', '4e8841d163654a8d');
      fs.mkdirSync(stubs); fs.mkdirSync(home, { recursive: true });
      const count = path.join(root, 'installs');
      const cli = { broken: 'echo "Error: claude native binary not installed." >&2; exit 1',
        working: 'case "$1" in --version) echo "2.1.356 (Claude Code)" ;; *) echo "agent args=$*" ;; esac' };
      fs.writeFileSync(path.join(stubs, 'npx'), [
        '#!/bin/sh',
        `n=$(( $(cat ${count} 2>/dev/null || echo 0) + 1 )); echo $n > ${count}`,
        `if [ ! -x ${install}/node_modules/.bin/claude ]; then mkdir -p ${install}/node_modules/.bin`,
        `  case $n in ${[1, 2, 3, 4].map(n => `${n}) printf '#!/bin/sh\\n%s\\n' '${cli[installs(n)]}' ;;`).join(' ')} esac > ${install}/node_modules/.bin/claude`,
        `  chmod +x ${install}/node_modules/.bin/claude; fi`,
        `echo ${install}/node_modules/.bin/claude`,
      ].join('\n'), { mode: 0o755 });
      let spec: WorldPtySpec | undefined;
      const world = { handle: { root, id: 'reinstall' }, async exec(command: string, args: string[], options: { timeoutMs?: number }) {
        const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', timeout: options?.timeoutMs });
        return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
      }, async writeFile(file: string, content: string) {
        fs.writeFileSync(path.join(root, file), content);
      }, async openPty(options: WorldPtySpec) {
        spec = options;
        return { onData: () => () => {}, onExit: () => () => {}, write: async () => {}, resize: async () => {}, close: async () => {} };
      } } as unknown as World;
      return { root, home, world, count, run: async () => {
        const child = spawnRemoteAgentProcess({ world, provider: 'claude', agent: 'task:do', command: '/sdk/claude', args: ['--output-format', 'stream-json'],
          cwd: root, env: { CLAUDE_CONFIG_DIR: home } });
        await new Promise((resolve) => setTimeout(resolve, 0));
        const run = spawnSync('bash', ['-c', spec!.command!], { cwd: root, encoding: 'utf8',
          env: { ...process.env, ...spec!.env, PATH: `${stubs}:${process.env.PATH}` } });
        const steps = ((await child.startupDiagnostics() as any).sandbox.steps as any[]).map(step => step.phase);
        return { run, steps, stderr: fs.readFileSync(remoteAgentProcessFiles(home, 'task:do').stderr, 'utf8'), installs: Number(fs.readFileSync(count, 'utf8')) };
      } };
    };

    it('reinstalls it and starts the agent', async () => {
      const { root, run } = launch(n => n === 1 ? 'broken' : 'working');
      try {
        const { run: result, steps, stderr, installs } = await run();
        expect(result.status).toBe(0);
        expect(result.stdout).toContain('agent args=--print --output-format stream-json');
        expect(installs).toBe(2);
        expect(steps).toEqual(expect.arrayContaining(['cli-resolve', 'cli-reinstall', 'cli-exec']));
        expect(stderr).not.toContain('does not run');
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });

    it('gives up after three installs with a status the host recognizes', async () => {
      const { root, run } = launch(() => 'broken');
      try {
        const { run: result, steps, stderr, installs } = await run();
        expect(result.status).toBe(REMOTE_CLI_UNAVAILABLE);
        expect(installs).toBe(3);
        expect(steps.filter(step => step === 'cli-reinstall')).toHaveLength(2);
        expect(steps).not.toContain('cli-exec');
        expect(stderr).toMatch(/^@anthropic-ai\/claude-code@[\d.]+ does not run \(.*\/claude --version failed\)$/m);
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });

    it('reports that status as an uninstallable CLI, any other early exit as the agent\'s own', async () => {
      const ending = async (code: number) => {
        let exit!: (code: number | null) => void;
        const world = fakeWorld();
        world.openPty = async () => ({ onData: () => () => {}, onExit: (listener) => { exit = listener; return () => {}; },
          write: async () => {}, resize: async () => {}, close: async () => {} });
        world.exec = async () => ({ code: 0, stdout: '', stderr: '' });
        const child = new RemoteSpawnedProcess(world, 'command', '/workspace', {}, undefined, '/home/agent-stderr.log',
          undefined, undefined, '@anthropic-ai/claude-code@2.1.356');
        const exited = new Promise((resolve) => child.once('exit', resolve));
        await Promise.resolve();
        exit(code);
        await exited;
        return child.unavailable;
      };
      const unavailable = await ending(REMOTE_CLI_UNAVAILABLE);
      expect(unavailable).toBeInstanceOf(RemoteAgentCliUnavailable);
      expect(unavailable?.message).toBe('Could not start @anthropic-ai/claude-code@2.1.356 in the sandbox: it did not run after 3 fresh installs '
        + '(npm skips a native binary it fails to download). Retry installs it again.');
      expect(await ending(1)).toBeUndefined();
    });
  });

  // Tasks 361/362: Daytona types the launcher into an interactive shell whose
  // terminal is still in canonical mode, where the kernel keeps only 4095 bytes
  // of a line. The ~9 KiB Claude launcher lost its tail, the shell waited for a
  // closing quote, and the agent never started. Drive a real kernel PTY.
  it.skipIf(spawnSync('script', ['--version']).status !== 0)('starts the agent through a canonical-mode PTY that truncates long lines', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-canonical-'));
    const stubs = path.join(root, 'stubs');
    const home = path.join(root, '.karmax-injection', 'agent', 'claude', 'home');
    fs.mkdirSync(stubs); fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(stubs, 'npx'), `#!/bin/sh\necho ${stubs}/claude\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(stubs, 'claude'), '#!/bin/sh\nread line; echo "agent received $line"\n', { mode: 0o755 });
    let typed = '';
    const world = { handle: { root, id: 'canonical' },
      async exec(command: string, args: string[]) {
        const result = spawnSync(command, args, { cwd: root, encoding: 'utf8' });
        return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
      },
      async writeFile(file: string, content: string) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), content);
      },
      async openPty(spec: WorldPtySpec): Promise<WorldPty> {
        // A plain `sh` has no line editor, so the terminal stays canonical.
        const terminal = spawn('script', ['-qefc', 'sh', '/dev/null'], { cwd: root,
          env: { ...process.env, ...spec.env, PATH: `${stubs}:${process.env.PATH}` } });
        typed = spec.command ?? '';
        terminal.stdin.write(`${typed}\n`);
        return {
          onData: (listener) => { const read = (data: Buffer) => listener(data.toString()); terminal.stdout.on('data', read); return () => terminal.stdout.off('data', read); },
          onExit: (listener) => { terminal.once('exit', (code) => listener(code)); return () => {}; },
          write: async (data) => { terminal.stdin.write(data); },
          resize: async () => {},
          close: async () => { terminal.kill('SIGKILL'); },
        };
      } } as unknown as World;
    try {
      const child = spawnRemoteAgentProcess({ world, provider: 'claude', command: '/sdk/claude',
        args: ['--output-format', 'stream-json'], cwd: root, env: { CLAUDE_CONFIG_DIR: home } });
      let output = '';
      child.stdout.on('data', (data) => { output += data; });
      child.stdin.write('{"type":"control_request"}\n');
      const exited = new Promise((resolve) => child.once('exit', resolve));
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 15_000))]);
      expect(output).toContain('agent received {"type":"control_request"}');
      expect(Buffer.byteLength(typed)).toBeLessThan(1024);
      await child.stop().catch(() => undefined);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }, 30_000);

  it('reports a signal as a signal and a lost sandbox stream as a transport failure, never as exit -1', async () => {
    const ending = async (termination: WorldPtyTermination) => {
      let exit!: (code: number | null, termination?: WorldPtyTermination) => void;
      const world = fakeWorld();
      world.openPty = async () => ({
        onData: () => () => {}, onExit: (listener) => { exit = listener; return () => {}; },
        write: async () => {}, resize: async () => {}, close: async () => {},
      });
      world.exec = async () => ({ code: 0, stdout: '', stderr: '' });
      const child = new RemoteSpawnedProcess(world, 'command', '/workspace', {}, undefined, '/home/agent-stderr.log');
      const exited = new Promise<unknown[]>((resolve) => child.once('exit', (...args) => resolve(args)));
      await Promise.resolve();
      exit(null, termination);
      return { args: await exited, lost: child.lost };
    };
    expect(await ending({ signal: 'SIGKILL' })).toEqual({ args: [null, 'SIGKILL'], lost: undefined });
    const cause = new Error('[unavailable] upstream connect error or disconnect/reset before headers');
    const { args, lost } = await ending({ lost: cause });
    // Never neither: the Agent SDK waits for ever on an exit without a code or a signal.
    expect(args).toEqual([null, 'SIGHUP']);
    expect(lost?.message).toBe(`lost the connection to the agent in the sandbox; it may still be running there (${cause.message})`);
    expect(lost?.cause).toBe(cause);
    expect(isTransportError(lost)).toBe(true);
  });

  it('keeps Claude refresh authority on the control plane across parallel worlds', async () => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-claude-auth-'));
    const credential = {
      claudeAiOauth: {
        accessToken: 'shared-access', refreshToken: 'single-use-refresh',
        expiresAt: Date.now() + 60_000, refreshTokenExpiresAt: Date.now() + 86_400_000,
      },
    };
    fs.writeFileSync(path.join(localHome, '.credentials.json'), JSON.stringify(credential));
    const first = fakeWorld();
    const second = fakeWorld();

    const [a, b] = await Promise.all([
      seedRemoteAgentHome(first, 'claude', localHome),
      seedRemoteAgentHome(second, 'claude', localHome),
    ]);
    for (const [world, home] of [[first, a], [second, b]] as const) {
      const projected = JSON.parse(world.files.get(`${home.relative}/.credentials.json`)!.toString());
      expect(projected.claudeAiOauth.accessToken).toBe('shared-access');
      expect(projected.claudeAiOauth.refreshToken).toBeUndefined();
      expect(projected.claudeAiOauth.refreshTokenExpiresAt).toBeUndefined();
    }

    // A stale task-local credential can never replace the canonical login later.
    first.files.set(`${a.relative}/.credentials.json`, Buffer.from(JSON.stringify({
      claudeAiOauth: { accessToken: 'task-local', refreshToken: 'task-local-refresh', expiresAt: Date.now() + 120_000 },
    })));
    await syncRemoteAgentHome(first, 'claude', a, localHome);
    expect(fs.readFileSync(path.join(localHome, '.credentials.json'), 'utf8')).toBe(JSON.stringify(credential));
  });

  it('refreshes the canonical Claude login before projecting it without refresh authority', async () => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-claude-preflight-'));
    fs.writeFileSync(path.join(localHome, '.credentials.json'), JSON.stringify({ claudeAiOauth: {
      accessToken: 'expired-access', refreshToken: 'canonical-refresh', expiresAt: Date.now() - 1,
    } }));
    await ensureClaudeAccessTokenFresh({
      configHome: localHome,
      minValidityMs: 60_000,
      run: async () => {
        fs.writeFileSync(path.join(localHome!, '.credentials.json'), JSON.stringify({ claudeAiOauth: {
          accessToken: 'fresh-access', refreshToken: 'rotated-canonical-refresh',
          expiresAt: Date.now() + 3_600_000,
        } }));
        return '';
      },
    });

    const world = fakeWorld();
    const seeded = await seedRemoteAgentHome(world, 'claude', localHome);
    const projected = JSON.parse(world.files.get(`${seeded.relative}/.credentials.json`)!.toString());
    expect(projected.claudeAiOauth.accessToken).toBe('fresh-access');
    expect(projected.claudeAiOauth.refreshToken).toBeUndefined();
  });

  it('passes only the remote home and explicit turn-scoped environment', () => {
    expect(remoteAgentEnv('claude', '/workspace/.karmax-injection/agent/claude', {
      PATH: '/host/bin', HOME: '/host/home', OPENAI_API_KEY: 'wrong-account',
      CLAUDE_CODE_OAUTH_TOKEN: 'subscription', KARMAX_TOKEN: 'turn-token',
      CLAUDE_CODE_ENTRYPOINT: 'sdk-ts', CLAUDE_AGENT_SDK_VERSION: '0.3.220',
    })).toEqual({
      CLAUDE_CONFIG_DIR: '/workspace/.karmax-injection/agent/claude',
      CLAUDE_CODE_OAUTH_TOKEN: 'subscription', KARMAX_TOKEN: 'turn-token',
      CLAUDE_CODE_ENTRYPOINT: 'sdk-ts', CLAUDE_AGENT_SDK_VERSION: '0.3.220',
    });
    expect(remoteAgentEnv('claude', '/workspace/.karmax-injection/agent/claude', {
      KARMAX_TOKEN: 'turn-token', DATABASE_URL: 'postgres://task-db',
      HOST_ONLY: 'must-not-cross', CLAUDE_CONFIG_DIR: '/host/escape',
    }, ['DATABASE_URL', 'CLAUDE_CONFIG_DIR'])).toEqual({
      CLAUDE_CONFIG_DIR: '/workspace/.karmax-injection/agent/claude',
      KARMAX_TOKEN: 'turn-token',
      DATABASE_URL: 'postgres://task-db',
    });
    // The remote CLI pin is *derived* from the installed Agent SDK's declared
    // `claudeCodeVersion` (see remote-process.ts) precisely so that no second,
    // hand-written version exists to drift. Assert that invariant rather than a
    // literal: a literal here would reintroduce the very pin the source avoids,
    // and would fail on every legitimate SDK bump.
    const pinned = installedClaudeCodeVersion();
    expect(pinned).toMatch(/^\d+\.\d+\.\d+/);
    expect(remoteAgentCommand('claude', '/usr/bin/node', ['/host/sdk/cli.js', '--resume', 's']).args)
      .toEqual(expect.arrayContaining([`@anthropic-ai/claude-code@${pinned}`, '--print', '--resume', 's']));
    expect(remoteAgentCommand('codex', 'codex', ['app-server']).args)
      .toEqual(expect.arrayContaining([`@openai/codex@${CODEX_VERSION}`, 'app-server']));
  });

  it('exports only the current Claude session and never replaces newer or divergent history', async () => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-session-export-'));
    const world = fakeWorld();
    const home = await seedRemoteAgentHome(world, 'claude', localHome);
    const current = 'projects/world/current-session.jsonl';
    const other = 'projects/world/other-session.jsonl';
    world.files.set(`${home.relative}/${current}`, Buffer.from('first\n'));
    world.files.set(`${home.relative}/${other}`, Buffer.from('foreign\n'));
    await syncRemoteAgentHome(world, 'claude', home, localHome, 'current-session');
    expect(fs.existsSync(path.join(localHome, other))).toBe(false);
    expect(fs.readFileSync(path.join(localHome, current), 'utf8')).toBe('first\n');
    fs.writeFileSync(path.join(localHome, current), 'first\nnewer\n');
    await syncRemoteAgentHome(world, 'claude', home, localHome, 'current-session');
    expect(fs.readFileSync(path.join(localHome, current), 'utf8')).toBe('first\nnewer\n');
    world.files.set(`${home.relative}/${current}`, Buffer.from('forged\n'));
    await expect(syncRemoteAgentHome(world, 'claude', home, localHome, 'current-session')).rejects.toThrow('divergent');
    expect(fs.readFileSync(path.join(localHome, current), 'utf8')).toBe('first\nnewer\n');
  });

  it('rejects oversized histories before publishing any remote bytes', async () => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-history-bound-'));
    const world = fakeWorld();
    const home = await seedRemoteAgentHome(world, 'claude', localHome);
    const file = `${home.relative}/projects/world/current-session.jsonl`;
    world.files.set(file, Buffer.alloc(16 * 1024 * 1024 + 1, 'x'));
    await expect(syncRemoteAgentHome(world, 'claude', home, localHome, 'current-session'))
      .rejects.toThrow(/history.*limit/i);
    expect(fs.existsSync(path.join(localHome, 'projects'))).toBe(false);
  });

  it('bounds aggregate history exports across duplicate sandbox paths', async () => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-history-bound-'));
    const world = fakeWorld();
    const home = await seedRemoteAgentHome(world, 'claude', localHome);
    for (let i = 0; i < 65; i++)
      world.files.set(`${home.relative}/projects/world-${i}/current-session.jsonl`, Buffer.from('x'));
    await expect(syncRemoteAgentHome(world, 'claude', home, localHome, 'current-session'))
      .rejects.toThrow(/history.*limit/i);
  });

  it('does not export native histories before the adapter has a current session', async () => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-session-export-'));
    const world = fakeWorld();
    const home = await seedRemoteAgentHome(world, 'claude', localHome);
    world.files.set(`${home.relative}/projects/world/other-session.jsonl`, Buffer.from('foreign\n'));
    await syncRemoteAgentHome(world, 'claude', home, localHome);
    expect(fs.existsSync(path.join(localHome, 'projects'))).toBe(false);
  });

  it('isolates accounts and exports native sessions without importing task-local OAuth state', async () => {
    const first = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-account-a-'));
    const second = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-account-b-'));
    localHome = first;
    fs.writeFileSync(path.join(first, 'auth.json'), '{"account":"a-old"}');
    fs.writeFileSync(path.join(second, 'auth.json'), '{"account":"b"}');
    const world = fakeWorld();
    const a = await seedRemoteAgentHome(world, 'codex', first);
    const b = await seedRemoteAgentHome(world, 'codex', second);
    expect(a.relative).not.toBe(b.relative);
    expect(world.files.get(`${a.relative}/auth.json`)?.toString()).toContain('a-old');
    expect(world.files.get(`${b.relative}/auth.json`)?.toString()).toContain('"b"');
    world.files.set(`${a.relative}/auth.json`, Buffer.from('{"account":"a-refreshed"}'));
    world.files.set(`${a.relative}/sessions/2026/session-a.jsonl`, Buffer.from('durable native session'));
    await syncRemoteAgentHome(world, 'codex', a, first, 'session-a');
    expect(fs.readFileSync(path.join(first, 'auth.json'), 'utf8')).toContain('a-old');
    expect(fs.readFileSync(path.join(first, 'sessions/forked/session-a.jsonl'), 'utf8')).toBe('durable native session');
    fs.rmSync(second, { recursive: true, force: true });
  });

  it('keeps the control plane authoritative even when remote OAuth metadata looks newer', async () => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-reauth-'));
    const localAuth = {
      auth_mode: 'chatgpt', last_refresh: '2026-08-19T22:00:00.000Z',
      tokens: { access_token: 'fresh-control-plane', refresh_token: 'fresh-refresh' },
    };
    fs.writeFileSync(path.join(localHome, 'auth.json'), JSON.stringify(localAuth));
    const world = fakeWorld();
    const home = await seedRemoteAgentHome(world, 'codex', localHome);
    world.files.set(`${home.relative}/auth.json`, Buffer.from(JSON.stringify({
      auth_mode: 'chatgpt', last_refresh: '2026-08-20T22:00:00.000Z',
      tokens: { access_token: 'expired-remote', refresh_token: 'expired-refresh' },
    })));

    await seedRemoteAgentHome(world, 'codex', localHome);
    expect(world.files.get(`${home.relative}/auth.json`)?.toString()).toContain('fresh-control-plane');

    // A late cleanup from any world must not become refresh authority.
    world.files.set(`${home.relative}/auth.json`, Buffer.from(JSON.stringify({
      auth_mode: 'chatgpt', last_refresh: '2026-08-21T22:00:00.000Z',
      tokens: { access_token: 'expired-remote', refresh_token: 'expired-refresh' },
    })));
    await syncRemoteAgentHome(world, 'codex', home, localHome);
    expect(fs.readFileSync(path.join(localHome, 'auth.json'), 'utf8')).toContain('fresh-control-plane');
  });

  it('rewrites a selected browser MCP to the probed sandbox-local headless runtime', async () => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-browser-'));
    fs.writeFileSync(path.join(localHome, '.claude.json'), JSON.stringify({ mcpServers: {
      'chrome-devtools': { command: 'npx', args: ['-y', 'chrome-devtools-mcp'] },
    } }));
    const world = fakeWorld(false, true);
    const seeded = await seedRemoteAgentHome(world, 'claude', localHome);
    // chrome-devtools runs through karmax's launcher so the sandbox browser
    // exposes a loopback CDP port the gateway's remote fill types into (§5B); the
    // launcher sets vm.overcommit_memory=1 first so Chrome's V8 renderer can run
    // in the memory-constrained sandbox (findings/e2b-headless-chrome-overcommit).
    expect(seeded.browserMcp?.['chrome-devtools']).toMatchObject({
      command: `${seeded.runtimeBin}/node`,
      args: ['/workspace/.karmax-injection/agent/chrome-cdp-launcher.mjs'],
      env: {
        PLAYWRIGHT_BROWSERS_PATH: '/opt/karmax/browsers',
        KARMAX_CDP_MCP_BIN: '/opt/karmax/bin/chrome-devtools-mcp',
        KARMAX_CDP_CHROME: '/opt/karmax/browsers/chromium',
        KARMAX_CDP_NO_SANDBOX: '1',
        KARMAX_CDP_SET_OVERCOMMIT: '1',
        KARMAX_CDP_KEEP_ALIVE: '1',
        KARMAX_CDP_USER_DATA_DIR: '/workspace/.karmax-injection/agent/browser-profile',
      },
    });
    expect(world.files.get('.karmax-injection/agent/chrome-cdp-launcher.mjs')?.toString()).toContain('--remote-debugging-port');
  });

  // #1456: the agent's own Chrome in a job held the browser's port. The
  // launcher's preflight names that before the agent starts, so the turn goes
  // on without the browser at once (not as a failure retried), saying why.
  it('leaves out a browser its launcher\'s preflight says cannot start, with the reason', async () => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-browser-blocked-'));
    fs.writeFileSync(path.join(localHome, '.claude.json'), JSON.stringify({ mcpServers: {
      'chrome-devtools': { command: 'npx', args: ['-y', 'chrome-devtools-mcp'] },
    } }));
    const world = fakeWorld(false, true);
    const exec = world.exec.bind(world);
    const preflights: Array<{ command: string; env?: Record<string, string> }> = [];
    world.exec = async (command, args, options) => {
      if (!options?.env?.KARMAX_CDP_PREFLIGHT) return exec(command, args, options);
      preflights.push({ command: [command, ...args].join(' '), env: options.env });
      return { code: 0, stderr: '', stdout: `${JSON.stringify({ blocked: { reason: 'port',
        message: 'port 19222, which your browser tools\' browser uses, is held by your job job-18f48038 (chrome, pid 46128): stop it (stop_job) or start your own browser on another port' } })}\n` };
    };
    const seeded = await seedRemoteAgentHome(world, 'claude', localHome);
    expect(seeded.browserMcp).toBeUndefined();
    expect(seeded.unavailableTools).toEqual(['chrome-devtools']);
    expect(seeded.unavailableReasons?.['chrome-devtools']).toContain('held by your job job-18f48038');
    // The very launcher the agent would run, with its environment.
    expect(preflights).toEqual([{ command: `${seeded.runtimeBin}/node /workspace/.karmax-injection/agent/chrome-cdp-launcher.mjs`,
      env: expect.objectContaining({ KARMAX_CDP_PORT: '19222', KARMAX_CDP_KEEP_ALIVE: '1',
        KARMAX_CDP_USER_DATA_DIR: '/workspace/.karmax-injection/agent/browser-profile', KARMAX_CDP_PREFLIGHT: '1' }) }]);
  });

  // A person signs into a site for the agent through a desktop world's noVNC
  // view (then save_session keeps it), so there the agent's browser must be
  // the visible one; a headless world keeps it headless.
  it('shows the agent\'s browser on a desktop world\'s display', async () => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-desktop-browser-'));
    fs.writeFileSync(path.join(localHome, '.claude.json'), JSON.stringify({ mcpServers: {
      'chrome-devtools': { command: 'npx', args: ['-y', 'chrome-devtools-mcp'] },
    } }));
    const desktop = fakeWorld(false, true);
    desktop.handle.meta = { environmentFlavor: 'desktop' };
    expect((await seedRemoteAgentHome(desktop, 'claude', localHome)).browserMcp?.['chrome-devtools']?.env)
      .toMatchObject({ KARMAX_CDP_HEADFUL: '1', DISPLAY: ':0' });
    const headless = (await seedRemoteAgentHome(fakeWorld(false, true), 'claude', localHome)).browserMcp?.['chrome-devtools']?.env;
    expect(headless).not.toHaveProperty('KARMAX_CDP_HEADFUL');
    expect(headless).not.toHaveProperty('DISPLAY');
  });

  it('copies only the requested native session between remote worlds', async () => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-destination-'));
    const source = fakeWorld();
    const destination = fakeWorld();
    destination.handle.root = '/destination';
    source.files.set('.karmax-injection/agent/claude/source-account/projects/-workspace/session-1.jsonl', Buffer.from('native history'));
    source.files.set('.karmax-injection/agent/claude/source-account/projects/-workspace/other.jsonl', Buffer.from('do not copy'));
    expect(await materializeRemoteSession(source, destination, 'claude', 'session-1', localHome)).toBe(true);
    const destinationHome = remoteAgentHomeRelative('claude', localHome);
    expect(destination.files.get(`${destinationHome}/projects/-destination/session-1.jsonl`)?.toString()).toBe('native history');
    expect([...destination.files.keys()].some((file) => file.endsWith('/other.jsonl'))).toBe(false);
  });

  it('transfers nested Codex lineage, then restores it from the durable home', async () => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-lineage-'));
    const source = fakeWorld(), destination = fakeWorld();
    const prefix = '.karmax-injection/agent/codex/source-account';
    const rollout = (id: string, base?: string) => Buffer.from(JSON.stringify({ type: 'session_meta',
      payload: { id, history_mode: 'paginated', ...(base ? { history_base: {
        thread_id: base, end_ordinal_exclusive: 2, end_byte_offset: 300,
      } } : {}) } }) + '\n');
    source.files.set(`${prefix}/sessions/rollout-leaf-session.jsonl`, rollout('leaf-session', 'parent-session'));
    source.files.set(`${prefix}/sessions/rollout-parent-session.jsonl`, rollout('parent-session', 'root-session'));
    source.files.set(`${prefix}/archived_sessions/rollout-root-session.jsonl`, rollout('root-session'));
    source.files.set(`${prefix}/sessions/rollout-unrelated.jsonl`, rollout('unrelated'));
    expect(await materializeRemoteSession(source, destination, 'codex', 'leaf-session', localHome)).toBe(true);
    const home = remoteAgentHomeRelative('codex', localHome);
    expect([...destination.files.keys()].filter((file) => !file.endsWith('.karmax-history-publish.sqlite')).sort()).toEqual(['leaf-session', 'parent-session', 'root-session']
      .map((id) => `${home}/sessions/forked/rollout-${id}.jsonl`).sort());
    expect(destination.files.get(`${home}/sessions/forked/rollout-parent-session.jsonl`))
      .toEqual(rollout('parent-session', 'root-session'));
    // Codex may archive an ancestor before the world is checkpointed.
    destination.files.set(`${home}/archived_sessions/rollout-root-session.jsonl`,
      destination.files.get(`${home}/sessions/forked/rollout-root-session.jsonl`)!);
    destination.files.delete(`${home}/sessions/forked/rollout-root-session.jsonl`);
    await syncRemoteAgentHome(destination, 'codex', { absolute: `/workspace/${home}`, relative: home }, localHome, 'leaf-session');
    const restored = fakeWorld();
    await seedRemoteAgentHome(restored, 'codex', localHome, 'leaf-session');
    for (const [file, content] of destination.files) if (!file.includes('.karmax-history-publish.sqlite')) expect(restored.files.get(`${home}/sessions/forked/${path.basename(file)}`)).toEqual(content);
  });

  it.each(['missing', 'cycle'])('rejects %s remote lineage without exposing a partial session', async (kind) => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-lineage-'));
    const source = fakeWorld(), destination = fakeWorld();
    source.files.set('.karmax-injection/agent/codex/source/sessions/rollout-leaf-session.jsonl',
      Buffer.from(JSON.stringify({ type: 'session_meta', payload: { history_base: {
        thread_id: kind === 'cycle' ? 'leaf-session' : 'missing-session',
      } } })));
    // A different account must not satisfy this dependency.
    source.files.set('.karmax-injection/agent/codex/other/sessions/rollout-missing-session.jsonl', Buffer.from('{}'));
    await expect(materializeRemoteSession(source, destination, 'codex', 'leaf-session', localHome)).rejects.toThrow(/missing ancestor|cyclic lineage/);
    expect(destination.files.size).toBe(0);
  });

  it('repairs prefix-compatible aliases throughout the requested lineage only', async () => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-aliases-'));
    const world = fakeWorld();
    const relative = remoteAgentHomeRelative('codex', localHome);
    const meta = (base?: string) => JSON.stringify({ type: 'session_meta', payload: {
      ...(base ? { history_base: { thread_id: base } } : {}),
    } }) + '\n';
    const leaf = meta('root-session'), root = meta();
    world.files.set(`${relative}/sessions/forked/rollout-leaf-session.jsonl`, Buffer.from(leaf + '{}\n'));
    world.files.set(`${relative}/sessions/dated/rollout-leaf-session.jsonl`, Buffer.from(leaf));
    world.files.set(`${relative}/sessions/forked/rollout-root-session.jsonl`, Buffer.from(root + '{}\n'));
    world.files.set(`${relative}/archived_sessions/rollout-root-session.jsonl`, Buffer.from(root));
    world.files.set(`${relative}/sessions/rollout-unrelated-session.jsonl`, Buffer.from('unrelated'));
    await reconcileRemoteCodexSessionCopies(world, { relative, absolute: `/workspace/${relative}` }, 'leaf-session');
    expect([...world.files.keys()].filter((file) => !file.includes('.karmax-history-backups') && !file.endsWith('.karmax-history-publish.sqlite')).sort()).toEqual([
      `${relative}/sessions/forked/rollout-leaf-session.jsonl`,
      `${relative}/sessions/forked/rollout-root-session.jsonl`,
      `${relative}/sessions/rollout-unrelated-session.jsonl`,
    ].sort());
  });

  it('preserves all copies when a lineage ancestor contains divergent bytes', async () => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-aliases-'));
    const world = fakeWorld();
    const relative = remoteAgentHomeRelative('codex', localHome);
    const leaf = JSON.stringify({ type: 'session_meta', payload: { history_base: { thread_id: 'root-session' } } });
    world.files.set(`${relative}/sessions/forked/rollout-leaf-session.jsonl`, Buffer.from(leaf + '\n'));
    world.files.set(`${relative}/sessions/dated/rollout-leaf-session.jsonl`, Buffer.from(leaf));
    world.files.set(`${relative}/sessions/forked/rollout-root-session.jsonl`, Buffer.from('{}\nnewer'));
    world.files.set(`${relative}/sessions/dated/rollout-root-session.jsonl`, Buffer.from('{}\nother'));
    const before = new Map(world.files);
    await expect(reconcileRemoteCodexSessionCopies(world, { relative, absolute: `/workspace/${relative}` }, 'leaf-session'))
      .rejects.toThrow('histories diverge');
    world.files.delete(`${relative}/.karmax-history-publish.sqlite`);
    expect(world.files).toEqual(before);
    expect(world.commands.some((command) => command.startsWith('rm '))).toBe(false);
  });

  // tavya-error eb9924d765011385: a turn's start-up read every sandbox copy of
  // the session's lineage to the host to settle aliases, so once those passed
  // the host's bound every turn of the task failed before the agent started.
  const sizedRollout = (world: ReturnType<typeof fakeWorld>, id: string, records: number) => {
    const lines = [JSON.stringify({ ordinal: 0, type: 'session_meta', payload: { id, timestamp: '2026-12-23T09:49:16Z',
      history_mode: 'paginated', dynamic_tools: forWorld(world, codexDynamicTools(true)) } })];
    for (let ordinal = 1; ordinal <= records; ordinal++) lines.push(JSON.stringify({ ordinal, type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'x'.repeat(1000) }] } }));
    return Buffer.from(lines.join('\n') + '\n');
  };

  it('resumes a Codex session whose sandbox history passes what the host keeps', async () => {
    process.env.KARMAX_REMOTE_HISTORY_MAX_BYTES = '4096';
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-large-history-'));
    fs.writeFileSync(path.join(localHome, 'auth.json'), freshCodexAuth());
    const world = fakeWorld(true);
    const relative = remoteAgentHomeRelative('codex', localHome);
    const id = '44444444-4444-4444-8444-444444444444';
    const history = sizedRollout(world, id, 6);
    const older = Buffer.from(history.subarray(0, history.indexOf(10, history.indexOf(10) + 1) + 1));
    // The host never kept a copy (its export failed for size), and Codex left an alias.
    world.files.set(`${relative}/sessions/forked/rollout-2026-12-23T09-49-16-${id}.jsonl`, history);
    world.files.set(`${relative}/sessions/2026/12/23/rollout-2026-12-23T09-49-16-${id}.jsonl`, older);
    const activities: any[] = [];
    const result = await new CodexAdapter().runTurn({
      profile: { id: 'p', name: 'codex', provider: 'codex', role: 'do', capabilities: [] }, world, session: id, fork: false,
      messages: [{ id: 'm', role: 'user', text: 'go on', ts: 0 }], systemPrompt: 'Do the task.', role: 'do',
      resolvedAuth: { configHome: localHome },
    } as any, { emit() {}, emitActivity: (activity: any) => activities.push(activity), platformRequest: async () => [] } as any);
    expect(result.termination).toMatchObject({ kind: 'success', status: 'completed' });
    expect(world.requests.find((request) => request.method === 'thread/resume')?.params.threadId).toBe(id);
    // The alias was settled in the sandbox: one discoverable copy, the longest.
    expect([...world.files.keys()].filter((file) => file.startsWith(`${relative}/sessions/`) && file.endsWith(`${id}.jsonl`)))
      .toEqual([`${relative}/sessions/forked/rollout-2026-12-23T09-49-16-${id}.jsonl`]);
    expect(world.files.get(`${relative}/sessions/forked/rollout-2026-12-23T09-49-16-${id}.jsonl`)).toEqual(history);
    // No history byte crossed to the host before the agent started.
    const started = world.commands.findIndex((command) => command.includes('launch-'));
    expect(world.commands.slice(0, started).some((command) => command.includes('head -c'))).toBe(false);
    expect(activities).toContainEqual(expect.objectContaining({ id: 'codex-session-tools', phase: 'failed',
      detail: expect.stringContaining('more than the 1 MiB the host keeps') }));
    // Keeping no host copy is said, never a failed turn.
    expect(activities).toContainEqual(expect.objectContaining({ kind: 'error', phase: 'failed',
      detail: expect.stringContaining('remote history byte limit exceeded') }));
  });

  it('settles a lineage larger than the host keeps without reading it to the host', async () => {
    process.env.KARMAX_REMOTE_HISTORY_MAX_BYTES = '1024';
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-aliases-'));
    const world = fakeWorld();
    const relative = remoteAgentHomeRelative('codex', localHome);
    const meta = (base?: string) => JSON.stringify({ type: 'session_meta', payload: {
      ...(base ? { history_base: { thread_id: base } } : {}), padding: 'p'.repeat(2000),
    } }) + '\n';
    const leaf = meta('root-session'), root = meta();
    world.files.set(`${relative}/sessions/forked/rollout-leaf-session.jsonl`, Buffer.from(leaf + '{}\n'));
    world.files.set(`${relative}/sessions/dated/rollout-leaf-session.jsonl`, Buffer.from(leaf));
    world.files.set(`${relative}/archived_sessions/rollout-root-session.jsonl`, Buffer.from(root + '{}\n'));
    world.files.set(`${relative}/sessions/dated/rollout-root-session.jsonl`, Buffer.from(root + '{}\n'));
    await reconcileRemoteCodexSessionCopies(world, { relative, absolute: `/workspace/${relative}` }, 'leaf-session');
    expect([...world.files.keys()].filter((file) => /\/(archived_)?sessions\//.test(file)).sort()).toEqual([
      `${relative}/archived_sessions/rollout-root-session.jsonl`,
      `${relative}/sessions/forked/rollout-leaf-session.jsonl`,
    ]);
    expect(world.files.get(`${relative}/sessions/forked/rollout-leaf-session.jsonl`)?.toString()).toBe(leaf + '{}\n');
    // The shorter alias is kept outside discovery, never lost.
    expect([...world.files].some(([file, content]) => file.includes('.karmax-history-backups') && content.toString() === leaf)).toBe(true);
    expect(world.commands.some((command) => command.includes('head -c') || command.includes('wc -c'))).toBe(false);
  });

  it('runs Codex app-server inside the remote PTY with the seeded subscription', async () => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-codex-'));
    fs.writeFileSync(path.join(localHome, 'auth.json'), freshCodexAuth());
    const world = fakeWorld(true);
    const secretEnv = { OPENAI_API_KEY: 'project-key', DATABASE_URL: 'project-db', NODE_OPTIONS: '--invalid-project-option' };
    const decoratedWorld = await ProjectResourceService.prototype.withEnvironment.call({ environmentFor: async () => secretEnv } as any, world);
    const sessions: string[] = [];
    const platformCalls: string[] = [];

    const result = await new CodexAdapter().runTurn({
      profile: { id: 'p', name: 'codex', provider: 'codex', role: 'do', capabilities: [] },
      world: decoratedWorld, secretEnv,
      messages: [{ id: 'm', role: 'user', text: 'edit the repository', ts: 0 }],
      systemPrompt: 'Do the task.', role: 'do', resolvedAuth: { configHome: localHome },
    } as any, { emit() {}, emitActivity() {}, onSession: (id: string) => sessions.push(id),
      platformRequest: async (method: string, requestPath: string) => { platformCalls.push(`${method} ${requestPath}`); return [{ type: 'ok' }]; } } as any);

    expect(result).toMatchObject({ termination: { kind: 'success', status: 'completed' }, session: '22222222-2222-4222-8222-222222222222', output: 'done remotely' });
    // The PTY only receives a short line; the launcher arrives through the file API.
    const launcher = world.openedPty?.command?.match(/^exec sh '\/workspace\/([^']+)'$/)?.[1];
    expect(launcher).toMatch(/^\.karmax-injection\/agent\/codex\/[0-9a-f]+\/launch-[0-9a-f-]+\.sh$/);
    const script = world.files.get(launcher!)?.toString() ?? '';
    expect(script).toContain(`@openai/codex@${CODEX_VERSION}`);
    expect(script).toContain('/opt/karmax/bin/codex');
    expect(script).toContain('app-server');
    expect(script).toContain('stty raw -echo');
    expect(script).toContain('exec sh -c');
    expect(script).toContain('karmax-agent.pid');
    expect(script).not.toContain('\u001eKARMAX_AGENT_READY\u001e');
    expect(spawnSync('sh', ['-n', '-c', script]).status).toBe(0);
    expect(world.openedPty?.env?.DATABASE_URL).toBeUndefined();
    expect(world.openedPty?.env?.NODE_OPTIONS).not.toBe('--invalid-project-option');
    expect(world.openedPty?.env?.OPENAI_API_KEY).toBe('');
    const remoteHome = remoteAgentHomeRelative('codex', localHome);
    expect(world.openedPty?.env).toMatchObject({ CODEX_HOME: `/workspace/${remoteHome}` });
    expect(world.files.get(`${remoteHome}/auth.json`)?.toString()).toContain('chatgpt');
    expect(sessions).toContain('22222222-2222-4222-8222-222222222222');
    expect(platformCalls).toEqual(['GET /api/tasks/task/events?since=0']);
    expect(world.dynamicTools).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'list_events' })]));
  });

  it.each(['stop', 'conflict'])('preserves successful Codex work after %s cleanup failure', async (failure) => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-cleanup-'));
    fs.writeFileSync(path.join(localHome, 'auth.json'), freshCodexAuth());
    const world = fakeWorld(true);
    const open = world.openPty.bind(world);
    world.openPty = async spec => {
      const pty = await open(spec);
      if (failure === 'stop') pty.close = async () => { throw new Error('exit unconfirmed'); };
      return pty;
    };
    let exports = 0;
    const exec = world.exec.bind(world);
    world.exec = async (command, args, options) => {
      if (command === 'bash' && args[1]?.includes('-type f -print') && world.requests.some(r => r.method === 'turn/start')) {
        exports++;
        if (failure === 'conflict') throw new CodexHistoryError('conflicting copies; preserving both');
      }
      return exec(command, args, options);
    };
    const activities: any[] = [];
    const result = await new CodexAdapter().runTurn({
      profile: { provider: 'codex' }, world, messages: [], systemPrompt: 'test', role: 'do', resolvedAuth: { configHome: localHome },
    } as any, { emit() {}, emitActivity: (a: any) => activities.push(a), platformRequest: async () => [] } as any);
    expect(result.termination.kind).toBe('success');
    expect(exports).toBe(failure === 'stop' ? 0 : 1);
    expect(activities).toContainEqual(expect.objectContaining({ kind: 'error', phase: 'failed' }));
  });

  it('preserves a successful Codex turn when best-effort remote state export times out', async () => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-codex-sync-timeout-'));
    fs.writeFileSync(path.join(localHome, 'auth.json'), freshCodexAuth());
    const world = fakeWorld(true);
    const exec = world.exec.bind(world);
    world.exec = async (command, args, options) => {
      if (command === 'bash' && args[1]?.includes('-type f -print') && world.requests.some(request => request.method === 'turn/start'))
        throw new Error('[canceled] Request handshake timed out after 60000ms');
      return exec(command, args, options);
    };
    const activities: any[] = [];

    const result = await new CodexAdapter().runTurn({
      profile: { id: 'p', name: 'codex', provider: 'codex', role: 'do', capabilities: [] },
      world,
      messages: [{ id: 'm', role: 'user', text: 'edit the repository', ts: 0 }],
      systemPrompt: 'Do the task.', role: 'do', resolvedAuth: { configHome: localHome },
    } as any, { emit() {}, emitActivity: (activity: any) => activities.push(activity),
      platformRequest: async () => [{ type: 'ok' }] } as any);

    expect(result).toMatchObject({
      termination: { kind: 'success', status: 'completed' },
      session: '22222222-2222-4222-8222-222222222222', output: 'done remotely',
    });
    expect(activities).toContainEqual(expect.objectContaining({
      kind: 'error', phase: 'failed', title: expect.stringMatching(/remote Codex state/i),
      detail: expect.stringContaining('Request handshake timed out'),
    }));
  });

  it.each(['new', 'resume', 'fork', 'cancelled'])('centrally refreshes and resumes once when a remote access-only token expires (%s)', async (mode) => {
    const fork = mode === 'fork';
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-codex-refresh-'));
    fs.writeFileSync(path.join(localHome, 'auth.json'), freshCodexAuth());
    const usageStub = path.join(localHome, 'refresh-stub.cjs');
    fs.writeFileSync(usageStub, `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') send({ id: request.id, result: {} });
  else if (request.method === 'account/read') {
    const authPath = path.join(process.env.CODEX_HOME, 'auth.json');
    const auth = JSON.parse(fs.readFileSync(authPath, 'utf8'));
    auth.tokens.id_token = 'e30.' + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url') + '.signature';
    fs.writeFileSync(authPath, JSON.stringify(auth));
    send({ id: request.id, result: { account: { type: 'chatgpt' } } });
  }
  else if (request.method === 'account/rateLimits/read') send({ id: request.id, result: { rateLimits: {} } });
  else if (request.method === 'model/list') send({ id: request.id, result: { data: [], nextCursor: null } });
});`);
    fs.chmodSync(usageStub, 0o755);
    process.env.KARMAX_CODEX_USAGE_CMD = usageStub;
    const world = fakeWorld(true, false, true);
    if (mode !== 'new') writeFakeHistory(world, localHome, '11111111-1111-4111-8111-111111111111');
    const activities: any[] = [];
    const controller = new AbortController();

    const result = await new CodexAdapter().runTurn({
      profile: { id: 'p', name: 'codex', provider: 'codex', role: 'do', capabilities: [] },
      world, session: mode === 'new' ? undefined : '11111111-1111-4111-8111-111111111111', fork,
      messages: [{ id: 'm', role: 'user', text: 'continue safely', ts: 0 }],
      systemPrompt: 'Do the task.', role: 'do', resolvedAuth: { configHome: localHome },
    } as any, { signal: controller.signal, emit() {}, emitActivity: (activity: any) => {
      activities.push(activity);
      if (mode === 'cancelled' && activity.id === 'codex-credential-recovery' && activity.phase === 'started') controller.abort();
    },
      platformRequest: async () => [{ type: 'ok' }] } as any).catch(error => error);

    if (mode === 'cancelled') {
      expect(result).toBeInstanceOf(Error);
      expect(world.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
      return;
    }

    expect(result).toMatchObject({ termination: { kind: 'success' }, session: fork ? '33333333-3333-4333-8333-333333333333' : mode === 'new' ? '22222222-2222-4222-8222-222222222222' : '11111111-1111-4111-8111-111111111111' });
    expect(world.requests.filter((request) => request.method === 'turn/start')).toHaveLength(2);
    expect(world.requests.filter((request) => request.method === 'thread/fork')).toHaveLength(fork ? 1 : 0);
    expect(activities).toContainEqual(expect.objectContaining({
      id: 'codex-credential-recovery', phase: 'completed',
      title: expect.stringMatching(/resuming turn/i),
    }));
  });

  // 2026-09-25 (openai/codex#48237): chatgpt.com rejected every model request
  // from ChatGPT logins with 401 invalid_api_key, while those logins still
  // refreshed and read their account. Parking the login as broken and asking a
  // person to sign in again could not help; the outage had to be waited out.
  it('reports a model rejection after a verified host refresh as a provider outage, not a dead login', async () => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-codex-outage-'));
    fs.writeFileSync(path.join(localHome, 'auth.json'), freshCodexAuth());
    const usageStub = path.join(localHome, 'usage-stub.cjs');
    fs.writeFileSync(usageStub, `#!/usr/bin/env node
const readline = require('readline');
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') send({ id: request.id, result: {} });
  else if (request.method === 'account/read') send({ id: request.id, result: { account: { type: 'chatgpt' } } });
  else if (request.method === 'account/rateLimits/read') send({ id: request.id, result: { rateLimits: {} } });
  else if (request.method === 'model/list') send({ id: request.id, result: { data: [], nextCursor: null } });
});`);
    fs.chmodSync(usageStub, 0o755);
    process.env.KARMAX_CODEX_USAGE_CMD = usageStub;
    const world = fakeWorld(true, false, 2);

    const failure = await new CodexAdapter().runTurn({
      profile: { id: 'p', name: 'codex', provider: 'codex', role: 'do', capabilities: [] },
      world, messages: [{ id: 'm', role: 'user', text: 'continue safely', ts: 0 }],
      systemPrompt: 'Do the task.', role: 'do', resolvedAuth: { configHome: localHome },
    } as any, { emit() {}, emitActivity() {}, platformRequest: async () => [{ type: 'ok' }] } as any).catch(error => error);

    expect(failure).toBeInstanceOf(ProviderOutage);
    expect(classifyProviderTurnError(failure).classification.limited).toBe(false);
    expect(isTransportError(failure)).toBe(true);
    expect(failure.message).toMatch(/OpenAI/);
    expect(failure.message).not.toMatch(/sign in again/i);
    expect(world.requests.filter((request) => request.method === 'turn/start')).toHaveLength(2);
  });

  it('reports the host-confirmed sign-out when mid-turn recovery finds the login revoked', async () => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-codex-revoked-'));
    fs.writeFileSync(path.join(localHome, 'auth.json'), freshCodexAuth());
    const usageStub = path.join(localHome, 'revoked-stub.cjs');
    fs.writeFileSync(usageStub, `#!/usr/bin/env node
const readline = require('readline');
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') send({ id: request.id, result: {} });
  else if (request.method === 'account/read') send({ id: request.id, result: { account: null, requiresOpenaiAuth: true } });
  else if (request.method === 'account/rateLimits/read') send({ id: request.id, result: { rateLimits: {} } });
  else if (request.method === 'model/list') send({ id: request.id, result: { data: [], nextCursor: null } });
});`);
    fs.chmodSync(usageStub, 0o755);
    process.env.KARMAX_CODEX_USAGE_CMD = usageStub;
    const world = fakeWorld(true, false, true);

    const failure = await new CodexAdapter().runTurn({
      profile: { id: 'p', name: 'codex', provider: 'codex', role: 'do', capabilities: [] },
      world, messages: [{ id: 'm', role: 'user', text: 'continue safely', ts: 0 }],
      systemPrompt: 'Do the task.', role: 'do', resolvedAuth: { configHome: localHome },
    } as any, { emit() {}, emitActivity() {}, platformRequest: async () => [{ type: 'ok' }] } as any).catch(error => error);

    // Still a sandbox-turn failure (AD-7), but it now says what the host found;
    // the host probe then confirms the sign-out (see usage.test.ts).
    expect(failure).toBeInstanceOf(SandboxProviderFailure);
    expect(failure.failure).toBeInstanceOf(ProviderFailure);
    expect(failure.failure.metadata).toMatchObject({ kind: 'credential', permanence: 'hard', provider: 'codex' });
    expect(failure.message).toMatch(/signed out by OpenAI/);
    expect(world.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
  });

  it('refreshes a nearly expired canonical access token before seeding a remote Codex process', async () => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-codex-preflight-'));
    const expiringAccessToken = codexJwt(Date.now() + 60 * 60_000);
    fs.writeFileSync(path.join(localHome, 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { id_token: codexJwt(Date.now() - 60_000), access_token: expiringAccessToken, refresh_token: 'host-authority' },
    }));
    const usageStub = path.join(localHome, 'preflight-stub.cjs');
    fs.writeFileSync(usageStub, `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const jwt = (seconds) => 'e30.' + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds })).toString('base64url') + '.signature';
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') send({ id: request.id, result: {} });
  else if (request.method === 'account/read') {
    const authPath = path.join(process.env.CODEX_HOME, 'auth.json');
    const auth = JSON.parse(fs.readFileSync(authPath, 'utf8'));
    auth.tokens.id_token = jwt(3600);
    auth.tokens.access_token = jwt(10 * 24 * 3600);
    fs.writeFileSync(authPath, JSON.stringify(auth));
    send({ id: request.id, result: { account: { type: 'chatgpt' } } });
  } else if (request.method === 'account/rateLimits/read') send({ id: request.id, result: { rateLimits: {} } });
  else if (request.method === 'model/list') send({ id: request.id, result: { data: [], nextCursor: null } });
});`);
    fs.chmodSync(usageStub, 0o755);
    process.env.KARMAX_CODEX_USAGE_CMD = usageStub;
    const world = fakeWorld(true);
    const activities: any[] = [];

    await new CodexAdapter().runTurn({
      profile: { id: 'p', name: 'codex', provider: 'codex', role: 'do', capabilities: [] },
      world,
      messages: [{ id: 'm', role: 'user', text: 'continue safely', ts: 0 }],
      systemPrompt: 'Do the task.', role: 'do', resolvedAuth: { configHome: localHome },
    } as any, { emit() {}, emitActivity: (activity: any) => activities.push(activity),
      platformRequest: async () => [{ type: 'ok' }] } as any);

    const remoteHome = remoteAgentHomeRelative('codex', localHome);
    const projected = JSON.parse(world.files.get(`${remoteHome}/auth.json`)!.toString());
    expect(projected.tokens.access_token).not.toBe(expiringAccessToken);
    expect(projected.tokens.refresh_token).toBe(CODEX_REMOTE_REFRESH_SENTINEL);
    expect(world.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
    expect(activities).toContainEqual(expect.objectContaining({
      id: 'codex-credential-preflight', phase: 'completed',
    }));
  });

  // Task legibench3#10 (2026-10-01 18:53): during an OpenAI sign-in outage the
  // pre-turn refresh of an expired one-hour ID token silently renewed nothing,
  // and the turn failed although the access token Codex uses had 225 hours left.
  it('runs a remote Codex turn on a valid access token even when the ID token expired and refresh is down', async () => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-codex-id-expired-'));
    fs.writeFileSync(path.join(localHome, 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: {
        id_token: codexJwt(Date.now() - 14 * 60 * 60_000),
        access_token: codexJwt(Date.now() + 225 * 60 * 60_000),
        refresh_token: 'host-authority',
      },
    }));
    const marker = path.join(localHome, 'unexpected-refresh');
    const usageStub = path.join(localHome, 'outage-stub.cjs');
    fs.writeFileSync(usageStub, `#!/usr/bin/env node
require('fs').writeFileSync(${JSON.stringify(marker)}, 'refresh attempted');
process.exit(1);`);
    fs.chmodSync(usageStub, 0o755);
    process.env.KARMAX_CODEX_USAGE_CMD = usageStub;
    const world = fakeWorld(true);
    const activities: any[] = [];

    const result = await new CodexAdapter().runTurn({
      profile: { id: 'p', name: 'codex', provider: 'codex', role: 'do', capabilities: [] },
      world,
      messages: [{ id: 'm', role: 'user', text: 'continue safely', ts: 0 }],
      systemPrompt: 'Do the task.', role: 'do', resolvedAuth: { configHome: localHome },
    } as any, { emit() {}, emitActivity: (activity: any) => activities.push(activity),
      platformRequest: async () => [{ type: 'ok' }] } as any);

    expect(result).toMatchObject({ termination: { kind: 'success' } });
    expect(fs.existsSync(marker)).toBe(false);
    expect(activities.filter((activity) => activity.id === 'codex-credential-preflight')).toEqual([]);
  });

  it.each([
    { fork: false, method: 'thread/resume' },
    { fork: true, method: 'thread/fork' },
  ])('adds Karmax tools before native Codex $method of an external session', async ({ fork, method }) => {
    localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-external-codex-'));
    fs.writeFileSync(path.join(localHome, 'auth.json'), freshCodexAuth());
    const session = '019f-external-thread';
    const directory = path.join(localHome, 'sessions', '2026', '07', '19');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, `rollout-${session}.jsonl`),
      `${JSON.stringify({ timestamp: 'now', type: 'session_meta', payload: { session_id: session, cwd: '/host' } })}\n` +
      `${JSON.stringify({ timestamp: 'now', type: 'event_msg', payload: { type: 'task_started' } })}\n`);
    const world = fakeWorld(true);

    await new CodexAdapter().runTurn({
      profile: { id: 'p', name: 'codex', provider: 'codex', role: 'do', capabilities: [] },
      world, session, fork,
      messages: [{ id: 'm', role: 'user', text: 'continue', ts: 0 }],
      systemPrompt: 'Do the task.', role: 'do', resolvedAuth: { configHome: localHome },
    } as any, { emit() {}, emitActivity() {},
      platformRequest: async () => [{ type: 'ok' }] } as any);

    expect(world.requests.some((request) => request.method === method)).toBe(true);
    const remoteHome = remoteAgentHomeRelative('codex', localHome);
    const original = fs.readFileSync(path.join(directory, `rollout-${session}.jsonl`));
    expect(world.files.get(`${remoteHome}/sessions/forked/rollout-${session}.jsonl`)).toEqual(original);
    const prepared = world.requests.find((request) => request.method === method).params.threadId;
    expect(prepared).not.toBe(session);
    const rollout = world.files.get([...world.files.keys()].find((file) => file.endsWith(`${prepared}.jsonl`))!)!.toString();
    const metadata = JSON.parse(rollout.split('\n')[0]!);
    expect(metadata.payload.dynamic_tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'function', name: 'list_events' }),
      expect.objectContaining({ type: 'function', name: 'publish_task_branch' }),
      expect.objectContaining({ type: 'function', name: 'propose_project_resource' }),
      expect.objectContaining({ type: 'function', name: 'message_agent' }),
    ]));
  });
});

function fakeWorld(appServer = false, browserReady = false, expiredTurns: boolean | number = false, forgedLimit = false): World & {
  files: Map<string, Buffer>; commands: string[]; requests: any[]; openedPty?: WorldPtySpec; dynamicTools?: any[];
} {
  const files = new Map<string, Buffer>();
  const commands: string[] = [];
  const requests: any[] = [];
  let turnStarts = 0;
  const world: World & { files: Map<string, Buffer>; commands: string[]; requests: any[]; openedPty?: WorldPtySpec; dynamicTools?: any[] } = {
    files, commands, requests,
    handle: { version: 2, kind: 'e2b', provider: 'e2b', sealedProviderRef: 'sealed', id: 'task', root: '/workspace', branch: 'task', base: 'main' },
    async exec(command, args) {
      commands.push([command, ...args].join(' '));
      if (command === 'bash' && args[1]?.includes('head -c')) {
        const match = args[1].match(/head -c (\d+) -- '([^']+)'/)!;
        const content = files.get(match[2]!.replace('/workspace/', '')) ?? Buffer.alloc(0);
        return { stdout: content.subarray(0, Number(match[1])).toString('base64'), stderr: '', code: 0 };
      }
      if (command === 'bash' && args[1]?.includes('-type f -print')) {
        return { stdout: [...files.keys()].map((file) => `/workspace/${file}`).join('\n'), stderr: '', code: 0 };
      }
      if (command === 'bash' && args[1]?.startsWith("wc -c < '")) {
        const content = files.get(args[1]!.match(/^wc -c < '([^']+)'/)![1]!.replace('/workspace/', ''));
        return content ? { stdout: `${content.length}\n`, stderr: '', code: 0 } : { stdout: '', stderr: 'No such file', code: 1 };
      }
      if (command === 'rm' && args[0] === '-f' && args[1] === '--') {
        for (const file of args.slice(2)) files.delete(file.replace('/workspace/', ''));
        return { stdout: '', stderr: '', code: 0 };
      }
      if (path.posix.basename(command) === 'node' && args[0] === '-e' && args[1]?.includes('.karmax-history-publish.sqlite')) {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-publish-'));
        try {
          for (const [file, content] of files) {
            const target = path.join(root, file);
            fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, content);
          }
          const result = spawnSync(process.execPath, [args[0]!, args[1]!, ...args.slice(2).map((arg) => arg.replace('/workspace/', root + '/'))], { encoding: 'utf8' });
          files.clear();
          const walk = (dir: string) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
              const file = path.join(dir, entry.name);
              if (entry.isDirectory()) walk(file);
              else files.set(path.relative(root, file), fs.readFileSync(file));
            }
          };
          walk(root);
          return { stdout: result.stdout, stderr: result.stderr, code: result.status ?? 1 };
        } finally { fs.rmSync(root, { recursive: true, force: true }); }
      }
      if (path.posix.basename(command) === 'node' && args[0] === '-e' && args[1]?.includes('process.versions.node'))
        return { stdout: '', stderr: '', code: 0 };
      if (browserReady && path.posix.basename(command) === 'node' && args[0] === '-e' && args[1]?.includes('executablePath'))
        return { stdout: '/opt/karmax/browsers/chromium', stderr: '', code: 0 };
      return { stdout: '', stderr: '', code: 0 };
    },
    async readFile(name) { return files.get(name)?.toString() ?? ''; },
    async readFileBuffer(name) { return files.get(name) ?? Buffer.alloc(0); },
    async writeFile(name, value) { files.set(name, Buffer.from(value)); },
    async writeFileBuffer(name, value) { files.set(name, Buffer.from(value)); },
    async listFiles() { return [...files.keys()]; },
    async startProcess() { throw new Error('unused'); },
    async openPty(spec = {}) {
      world.openedPty = spec;
      const data = new Set<(chunk: string) => void>();
      const exits = new Set<(code: number | null) => void>();
      let input = '';
      let ready = false;
      const send = (value: unknown) => { const line = JSON.stringify(value) + '\n'; for (const listener of data) listener(line); };
      const pty: WorldPty = {
        onData(listener) {
          data.add(listener);
          if (appServer && !ready) {
            ready = true;
            queueMicrotask(() => { if (data.has(listener)) listener('\u001eKARMAX_AGENT_READY\u001e'); });
          }
          return () => data.delete(listener);
        },
        onExit(listener) { exits.add(listener); return () => exits.delete(listener); },
        async write(chunk) {
          if (!appServer || chunk === '\x04') return;
          input += chunk;
          let newline: number;
          while ((newline = input.indexOf('\n')) >= 0) {
            const line = input.slice(0, newline); input = input.slice(newline + 1);
            if (!line.trim()) continue;
            const request = JSON.parse(line);
            requests.push(request);
            if (request.method === 'initialize') send({ id: request.id, result: {} });
            else if (request.method === 'account/rateLimits/read') send({ id: request.id, result: {
              rateLimits: { primary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1999999999 } },
            } });
            else if (request.method === 'mcpServerStatus/list') send({ id: request.id, result: { data: [], nextCursor: null } });
            else if (request.method === 'model/list') send({ id: request.id, result: { data: [], nextCursor: null } });
            else if (request.method === 'thread/start') {
              world.dynamicTools = request.params.dynamicTools;
              writeFakeHistory(world, undefined, '22222222-2222-4222-8222-222222222222');
              send({ id: request.id, result: { thread: { id: '22222222-2222-4222-8222-222222222222' } } });
            }
            else if (request.method === 'thread/resume')
              send({ id: request.id, result: { thread: { id: request.params.threadId } } });
            else if (request.method === 'thread/fork') {
              writeFakeHistory(world, undefined, '33333333-3333-4333-8333-333333333333');
              send({ id: request.id, result: { thread: { id: '33333333-3333-4333-8333-333333333333' } } });
            }
            else if (request.method === 'turn/start') {
              turnStarts++;
              send({ id: request.id, result: { turn: { id: 'remote-turn' } } });
              send({ method: 'turn/started', params: { turn: { id: 'remote-turn' } } });
              if (forgedLimit) {
                send({ method: 'error', params: { error: { message: 'Usage limit reached', retry_after: 1209600 }, willRetry: false } });
                continue;
              }
              if (turnStarts <= Number(expiredTurns)) {
                // Current Codex can preserve this only on the failed terminal
                // turn, not as a separate structured `error` notification. A
                // retry reproduces what a sandbox reported on 2026-09-25 once its
                // inert refresh marker could not recover a model-side 401.
                send({ method: 'turn/completed', params: { turn: {
                  id: 'remote-turn', status: 'failed', error: turnStarts === 1 ? {
                    message: 'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses, request id: req_remote_expired',
                    codexErrorInfo: 'other',
                  } : {
                    message: 'Your access token could not be refreshed. Please log out and sign in again.',
                    codexErrorInfo: 'unauthorized',
                  },
                } } });
                continue;
              }
              send({ id: 99, method: 'item/tool/call', params: { threadId: '22222222-2222-4222-8222-222222222222', turnId: 'remote-turn',
                callId: 'call-1', namespace: null, tool: 'list_events', arguments: { task_id: 'task', since: 0 } } });
            } else if (request.id === 99 && request.result?.success) {
              send({ method: 'item/completed', params: { item: { type: 'agentMessage', text: 'done remotely' } } });
              send({ method: 'turn/completed', params: { turn: { id: 'remote-turn', status: 'completed' } } });
            }
          }
        },
        async resize() {},
        async close() { for (const listener of exits) listener(0); },
      };
      return pty;
    },
    async destroy() {},
  };
  return world;
}

function writeFakeHistory(world: ReturnType<typeof fakeWorld>, localHome: string | undefined, id: string) {
  const prefix = localHome ? remoteAgentHomeRelative('codex', localHome)
    : String(world.openedPty?.env?.CODEX_HOME).replace('/workspace/', '');
  world.files.set(`${prefix}/sessions/forked/rollout-2026-09-09T00-00-00-${id}.jsonl`, Buffer.from(JSON.stringify({
    ordinal: 0, type: 'session_meta', payload: { id, timestamp: '2026-09-09T00:00:00Z', history_mode: 'paginated', dynamic_tools: forWorld(world, codexDynamicTools(true)) },
  }) + '\n'));
}
