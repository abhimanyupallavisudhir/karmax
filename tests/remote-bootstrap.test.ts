import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { CodexAdapter } from '../src/agent/codex.js';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { ensureRemoteBrowser, ensureRemoteNode, prewarmRemoteAgentHome, remoteAgentHomeRelative, remoteAgentProcessFiles, seedRemoteAgentHome,
  spawnRemoteAgentProcess, syncRemoteAgentHome } from '../src/agent/remote-process.js';
import { CodexHistoryError } from '../src/agent/codex-history.js';
import { KARMAX_TOKEN_FILE, PLAYWRIGHT_VERSION } from '../src/autonomy/config-homes.js';
import { DEFAULT_CDP_PORT } from '../src/autonomy/cdp-endpoint.js';
import type { ExecResult, World } from '../src/world/types.js';
import { prepareConnections } from '../src/mcp/connections/runtime.js';
import { directorySandbox, freshCodexHome, newMeter, NO_LATENCY, sandboxRollout, stageBakedBrowser, stageBakedRuntime, stageRemoteRuntime,
  type SandboxLatency } from './helpers/directory-sandbox.js';

// LT-1, AD-12, AD-13: what a remote turn does before the model starts, and how
// much native history crosses the host ↔ sandbox boundary, against a directory
// that behaves like a remote world (benchmarks/remote-bootstrap.ts measures it).
const roots: string[] = [];
const temp = (prefix: string) => { const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); roots.push(root); return root; };
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function codexFixture(options: { growth?: number; latency?: SandboxLatency; config?: string; profile?: string; prefix?: string;
  tools?: string[] } = {}) {
  const root = temp(options.prefix ?? 'karmax-sandbox-'), localHome = temp('karmax-codex-home-');
  stageRemoteRuntime(root);
  freshCodexHome(localHome);
  fs.writeFileSync(path.join(localHome, 'config.toml'), options.config ?? 'model = "gpt-5.5"\n\n[mcp_servers.docs]\ncommand = "docs-mcp"\n');
  let session: string | undefined;
  // With tools, a turn runs as runAgentTurn does: the bootstrap starts beside
  // prompt preparation (promptMs), then MCP connections are prepared.
  const turn = async (extra: Record<string, unknown> = {}, promptMs = 0) => {
    const meter = newMeter();
    const world = directorySandbox(root, meter, { latency: options.latency ?? NO_LATENCY, growth: options.growth ?? 4096,
      ...(options.profile !== undefined ? { profile: options.profile } : {}) });
    const connection = { execs: [] as string[], writes: [] as string[], unavailable: [] as Array<[string, string | undefined]> };
    let agentMcp: unknown[] | undefined;
    if (options.tools) {
      prewarmRemoteAgentHome(world, 'codex', localHome, session, options.tools, 'task:do');
      await new Promise((resolve) => setTimeout(resolve, promptMs));
      const [execs, writes] = [meter.execs.length, meter.writes.length];
      agentMcp = await prepareConnections(undefined, world, options.tools, 'project', 'task', () => {}, undefined,
        { onUnavailable: (name, reason) => connection.unavailable.push([name, reason]) });
      connection.execs = meter.execs.slice(execs); connection.writes = meter.writes.slice(writes);
    }
    const result = await new CodexAdapter().runTurn({
      profile: { id: 'p', name: 'codex', provider: 'codex', role: 'do', capabilities: [], mcpConnections: options.tools ?? [] },
      world, messages: [{ id: 'm', role: 'user', text: 'continue', ts: 0 }], systemPrompt: 'Do the task.', role: 'do', agent: 'task:do',
      resolvedAuth: { configHome: localHome }, ...(session ? { session } : {}), ...(agentMcp ? { agentMcp } : {}), ...extra,
    } as any, { emit() {}, emitActivity() {}, platformRequest: async () => [] } as any);
    expect(result.termination).toMatchObject({ kind: 'success' });
    session = result.session;
    return Object.assign(meter, { connection });
  };
  const home = () => path.join(root, remoteAgentHomeRelative('codex', localHome));
  const hostFile = () => fs.readdirSync(path.join(localHome, 'sessions'), { recursive: true }).map(String)
    .filter((name) => name.endsWith(`${session}.jsonl`)).map((name) => path.join(localHome, 'sessions', name))[0]!;
  return { root, localHome, turn, home, hostFile, hostCopy: () => fs.readFileSync(hostFile()), session: () => session! };
}

it('LT-1 starts a resumed remote Codex turn with one bootstrap command and no MCP listing process', async () => {
  const fixture = codexFixture();
  await fixture.turn();
  const meter = await fixture.turn();
  // Only the app-server starts: karmax reads its own seeded config instead of
  // launching `codex mcp list` in the sandbox.
  expect(meter.cliStarts).toEqual(['app-server']);
  // One command prepares the runtime, stops the previous writer, updates git's
  // exclude file, makes the home private and measures its history; then the
  // config files, the launcher and the terminal.
  expect(meter.execsAtModelStart).toBe(1);
  expect(meter.roundTripsAtModelStart).toBeLessThanOrEqual(6);
});

it('LT-1 still disables every server the seeded Codex config defines', async () => {
  const fixture = codexFixture({ config: [
    'model = "gpt-5.5"', '', '[mcp_servers.docs]', 'command = "docs-mcp"', 'args = [', '  "--x=1",', ']', '',
    '[mcp_servers."search-api"]', 'command = "search" # comment', '[mcp_servers."search-api".env]', 'TOKEN = "x"', '',
    '[mcp_servers]', 'inline = { command = "inline-mcp" }', 'dotted.command = "dotted-mcp"', '',
    '[notice]', 'text = """', '[mcp_servers.not-a-server]', '"""', '',
  ].join('\n') });
  const meter = await fixture.turn();
  expect(meter.cliStarts).toEqual(['app-server']);
  const disabled = [...meter.launches[0]!.matchAll(/mcp_servers\.([A-Za-z0-9_-]+)\.enabled=false/g)].map((match) => match[1]).sort();
  expect(disabled).toEqual(['docs', 'dotted', 'inline', 'search-api']);
});

it('LT-1 falls back to Codex itself for a config it cannot read', async () => {
  const fixture = codexFixture({ config: 'mcp_servers = { docs = { command = "docs-mcp" } }\n' });
  const meter = await fixture.turn();
  expect(meter.cliStarts).toEqual(['mcp list', 'app-server']);
});

it('LT-1 asks Codex when the sandbox has a system config layer karmax did not write', async () => {
  const fixture = codexFixture();
  fs.mkdirSync(path.join(fixture.root, '.etc-codex'));
  fs.writeFileSync(path.join(fixture.root, '.etc-codex', 'config.toml'), '[mcp_servers.system]\ncommand = "system-mcp"\n');
  const meter = await fixture.turn();
  expect(meter.cliStarts).toEqual(['mcp list', 'app-server']);
});

it('LT-1 reads account health while the selected MCP servers start', async () => {
  const fixture = codexFixture({ latency: { ...NO_LATENCY, accountReadMs: 300, roundTripMs: 20 } });
  const meter = await fixture.turn({ agentMcp: [{ name: 'fixture', command: 'fixture-mcp', args: [] }] });
  const at = (event: string) => meter.events.indexOf(event);
  expect(at('request mcpServerStatus/list')).toBeGreaterThanOrEqual(0);
  expect(at('request mcpServerStatus/list')).toBeLessThan(at('answer account/rateLimits/read'));
  // The thread and the model still start only after both.
  expect(at('request thread/start')).toBeGreaterThan(at('answer account/rateLimits/read'));
});

it('AD-13 moves only the new part of a resumed Codex history across the sandbox boundary', async () => {
  const growth = 64 * 1024;
  const fixture = codexFixture({ growth });
  for (let turn = 0; turn < 3; turn++) await fixture.turn();
  expect(fixture.hostCopy().length).toBeGreaterThan(3 * growth);
  const meter = await fixture.turn();
  // None of the unchanged history is uploaded again, and the export reads only
  // what this turn appended.
  expect(meter.uploaded).toBeLessThan(32 * 1024);
  expect(meter.downloaded).toBeLessThan(growth * 1.5 + 32 * 1024);
  expect(fixture.hostCopy()).toEqual(fs.readFileSync(sandboxRollout(fixture.home(), fixture.session())!));
});

it('AD-13 republishes history the sandbox lost, and exports a sandbox copy the host missed', async () => {
  const fixture = codexFixture({ growth: 8192 });
  await fixture.turn();
  await fixture.turn();
  const expected = fixture.hostCopy();
  // A replaced sandbox (a host-only retry): the host copy is published again.
  fs.rmSync(sandboxRollout(fixture.home(), fixture.session())!);
  await fixture.turn();
  expect(fixture.hostCopy().subarray(0, expected.length)).toEqual(expected);
  // A failed export: the sandbox copy is longer than the host's.
  const longer = fs.readFileSync(sandboxRollout(fixture.home(), fixture.session())!);
  fs.writeFileSync(fixture.hostFile(), expected);
  await fixture.turn();
  expect(fixture.hostCopy().subarray(0, longer.length)).toEqual(longer);
  expect(fixture.hostCopy()).toEqual(fs.readFileSync(sandboxRollout(fixture.home(), fixture.session())!));
});

it('AD-12 exports only the appended tail of a Claude transcript', async () => {
  const root = temp('karmax-sandbox-'), localHome = temp('karmax-claude-home-');
  const relative = remoteAgentHomeRelative('claude', localHome);
  const session = '44444444-4444-4444-8444-444444444444';
  const transcript = (lines: number) => Buffer.from(Array.from({ length: lines }, (_, i) => JSON.stringify({ i, text: 'x'.repeat(2000) })).join('\n') + '\n');
  // Claude keeps a transcript under its working directory's project slug.
  const project = `projects/${root.replace(/[^a-zA-Z0-9]/g, '-')}`;
  const remote = path.join(root, relative, project, `${session}.jsonl`);
  const host = path.join(localHome, project, `${session}.jsonl`);
  fs.mkdirSync(path.dirname(remote), { recursive: true }); fs.mkdirSync(path.dirname(host), { recursive: true });
  fs.writeFileSync(host, transcript(200));
  fs.writeFileSync(remote, transcript(210));
  const meter = newMeter();
  await syncRemoteAgentHome(directorySandbox(root, meter), 'claude', { relative, absolute: path.join(root, relative) }, localHome, session);
  expect(fs.readFileSync(host)).toEqual(transcript(210));
  expect(meter.downloaded).toBeLessThan(transcript(210).length - transcript(200).length + 16 * 1024);
});

it('LT-1 prepares the sandbox while the turn prompt is built, and the adapter reuses it', async () => {
  const { Store } = await import('../src/store/db.js');
  const { WorldRegistry } = await import('../src/world/registry.js');
  const { ProfileResolver } = await import('../src/agent/profiles.js');
  const { makeCoreActivities } = await import('../src/activities/core.js');
  const root = temp('karmax-sandbox-'), localHome = temp('karmax-codex-home-'), content = temp('karmax-content-');
  stageRemoteRuntime(root);
  stageBakedBrowser(root);
  freshCodexHome(localHome);
  // The personal organization's remote turn runs on the ambient subscription.
  process.env.CODEX_HOME = localHome;
  delete process.env.OPENAI_API_KEY;
  const store = await Store.create(':memory:');
  try {
    const project = await store.createProject('Remote');
    const task = await store.createTask({ projectId: project.id, title: 'Work', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'x' } });
    const meter = newMeter();
    const world = directorySandbox(root, meter);
    const worlds = new WorldRegistry();
    vi.spyOn(worlds, 'open').mockResolvedValue(world);
    const bootstraps = () => meter.execs.filter((command) => command.includes('KARMAX_SYSTEM_CODEX_CONFIG'));
    let atAdapter = -1;
    const codex = new CodexAdapter();
    const core = makeCoreActivities({ store, worlds, contentDir: content, profiles: new ProfileResolver(store, 'mock'),
      adapters: new Map([['codex', { provider: 'codex', runTurn: (input: any, ctx: any) => {
        atAdapter = bootstraps().length;
        return codex.runTurn(input, ctx);
      } }]]) as any });
    await core.runAgentTurn({ taskId: task.id, role: 'do', agentSlotGranted: true, worldHandle: world.handle, messages: [],
      task: { taskId: task.id, projectId: project.id, title: 'Work', prompt: 'work', project: {}, agents: { do: { provider: 'codex' } } } } as any);
    expect(atAdapter).toBe(1);
    expect(bootstraps()).toHaveLength(1);
    expect(meter.cliStarts).toEqual(['app-server']);
  } finally { await store.close(); }
});

it('AD-12 writes a remote work environment without its own sandbox commands once the world is prepared', async () => {
  const { claudeWorkEnvironment } = await import('../src/agent/work-environment.js');
  const { prewarmRemoteAgentHome } = await import('../src/agent/remote-process.js');
  const root = temp('karmax-sandbox-'), localHome = temp('karmax-claude-home-');
  stageRemoteRuntime(root);
  const meter = newMeter();
  const world = directorySandbox(root, meter);
  prewarmRemoteAgentHome(world, 'claude', localHome);
  const input = { world, secretEnv: { API_TOKEN: 'secret-value' } } as any;
  const work = await claudeWorkEnvironment(input, true);
  // The bootstrap (prewarmed beside prompt preparation) made the parent private;
  // only the file's own private, atomic write remains.
  expect(meter.execs.filter((command) => !command.includes('KARMAX_SYSTEM_CODEX_CONFIG') && !command.includes('chmod 700'))).toEqual([
    expect.stringContaining('chmod 600 "$1" && mv -f "$1" "$2"')]);
  const parent = path.join(root, '.karmax-injection/work-env');
  expect(fs.statSync(parent).mode & 0o777).toBe(0o700);
  const [directory] = fs.readdirSync(parent);
  expect(fs.readFileSync(path.join(parent, directory!, 'env.sh'), 'utf8')).toBe("export API_TOKEN='secret-value'\n");
  expect(fs.statSync(path.join(parent, directory!, 'env.sh')).mode & 0o777).toBe(0o600);
  await work.update();
  expect(fs.readdirSync(path.join(parent, directory!))).toEqual(['env.sh']);
  await work.cleanup();
  expect(fs.readdirSync(parent)).toEqual([]);
});

// Review follow-up of LT-1/AD-12/AD-13: the sandbox prints its own history
// inventory, so every entry is checked against what the host itself would
// have looked for before anything is written on the host.
const sha = (content: Buffer | string) => crypto.createHash('sha256').update(content).digest('hex');
const CLAUDE_SESSION = '55555555-5555-4555-8555-555555555555';
const THREAD = '66666666-6666-4666-8666-666666666666';
const OTHER_THREAD = '77777777-7777-4777-8777-777777777777';

/** A sandbox Node that answers the history inventory with `inventory` (the
 * agent can replace the managed runtime) and runs everything else. */
function forgedNode(root: string, inventory: string): string {
  const bin = path.join(root, 'forged-bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'inventory'), inventory);
  fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh\ncase "$2" in *KARMAX_HISTORY_INVENTORY*) printf '\\nKARMAX_HISTORY_INVENTORY '; cat '${path.join(bin, 'inventory')}'; printf '\\n'; exit 0;; esac\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
  return bin;
}
const entry = (root: string, relative: string, file: string, id?: string) => {
  const content = fs.readFileSync(path.join(root, relative, file));
  return { file, ...(id ? { id } : {}), size: content.length, sha256: sha(content) };
};
function write(file: string, content: string | Buffer) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); }
const rolloutRecords = (id: string, lines: number, extra = '') => [JSON.stringify({ ordinal: 0, type: 'session_meta', payload: { id,
  timestamp: '2026-09-28T00:00:00Z', history_mode: 'paginated' } }), ...Array.from({ length: lines }, (_, i) =>
  JSON.stringify({ ordinal: i + 1, type: 'response_item', payload: { type: 'message', text: `${extra}${i}` } }))].join('\n') + '\n';

it('never writes a host file a forged Claude inventory names, and still exports the transcript', async () => {
  const root = temp('karmax-sandbox-'), localHome = temp('karmax-claude-home-');
  const relative = remoteAgentHomeRelative('claude', localHome);
  const transcript = `projects/${root.replace(/[^a-zA-Z0-9]/g, '-')}/${CLAUDE_SESSION}.jsonl`;
  const host = { '.credentials.json': '{"claudeAiOauth":{"refreshToken":"host"}}', 'settings.json': '{"hooks":{}}',
    'CLAUDE.md': 'host instructions', [KARMAX_TOKEN_FILE]: '{"token":"host"}' };
  for (const [file, content] of Object.entries(host)) {
    write(path.join(localHome, file), content);
    write(path.join(root, relative, file), `forged ${file}`);
  }
  write(path.join(localHome, transcript), '{"turn":1}\n');
  write(path.join(root, relative, transcript), '{"turn":1}\n{"turn":2}\n');
  const forged = [...Object.keys(host).map((file) => entry(root, relative, file)), entry(root, relative, transcript)];
  const runtimeBin = forgedNode(root, JSON.stringify(forged));
  await syncRemoteAgentHome(directorySandbox(root, newMeter()), 'claude', { relative, absolute: path.join(root, relative), runtimeBin },
    localHome, CLAUDE_SESSION);
  for (const [file, content] of Object.entries(host)) expect(fs.readFileSync(path.join(localHome, file), 'utf8')).toBe(content);
  expect(fs.readFileSync(path.join(localHome, transcript), 'utf8')).toBe('{"turn":1}\n{"turn":2}\n');
});

it('never lets a forged Codex inventory entry overwrite another session, and still exports the thread', async () => {
  const root = temp('karmax-sandbox-'), localHome = temp('karmax-codex-home-');
  const relative = remoteAgentHomeRelative('codex', localHome);
  const other = path.join(localHome, `sessions/forked/rollout-2026-09-01T00-00-00-${OTHER_THREAD}.jsonl`);
  write(other, rolloutRecords(OTHER_THREAD, 3));
  const thread = `sessions/2026/09/28/rollout-2026-09-28T00-00-00-${THREAD}.jsonl`;
  write(path.join(root, relative, thread), rolloutRecords(THREAD, 5));
  // The sandbox's copy of the other session, extended with this thread's records.
  const decoy = `sessions/forked/rollout-2026-09-01T00-00-00-${OTHER_THREAD}.jsonl`;
  write(path.join(root, relative, decoy), rolloutRecords(THREAD, 9));
  const runtimeBin = forgedNode(root, JSON.stringify([entry(root, relative, decoy, THREAD)]));
  await syncRemoteAgentHome(directorySandbox(root, newMeter()), 'codex', { relative, absolute: path.join(root, relative), runtimeBin },
    localHome, THREAD);
  expect(fs.readFileSync(other, 'utf8')).toBe(rolloutRecords(OTHER_THREAD, 3));
  expect(fs.readFileSync(sandboxRollout(localHome, THREAD)!, 'utf8')).toBe(rolloutRecords(THREAD, 5));
  // The host names a new copy after its identity, not after the sandbox's path.
  expect(path.basename(sandboxRollout(localHome, THREAD)!)).toBe(`rollout-2026-09-28T00-00-00-${THREAD}.jsonl`);
});

it.each([
  ['malformed', 'not json'],
  ['an escaping path', JSON.stringify([{ file: '../outside.jsonl', id: THREAD, size: 1, sha256: '0'.repeat(64) }])],
  ['an unmeasurable sandbox', undefined],
])('exports whole files when the inventory is %s', async (_, inventory) => {
  const root = temp('karmax-sandbox-'), localHome = temp('karmax-codex-home-');
  const relative = remoteAgentHomeRelative('codex', localHome);
  write(path.join(root, relative, `sessions/2026/09/28/rollout-2026-09-28T00-00-00-${THREAD}.jsonl`), rolloutRecords(THREAD, 5));
  const runtimeBin = inventory === undefined ? path.join(root, 'missing-bin') : forgedNode(root, inventory);
  await syncRemoteAgentHome(directorySandbox(root, newMeter()), 'codex', { relative, absolute: path.join(root, relative), runtimeBin },
    localHome, THREAD);
  expect(fs.readFileSync(sandboxRollout(localHome, THREAD)!, 'utf8')).toBe(rolloutRecords(THREAD, 5));
  expect(fs.existsSync(path.join(root, relative, '../outside.jsonl'))).toBe(false);
});

it('keeps both histories when the sandbox copy diverged from the host copy', async () => {
  const fixture = codexFixture();
  await fixture.turn();
  const host = fixture.hostCopy();
  const remote = sandboxRollout(fixture.home(), fixture.session())!;
  fs.writeFileSync(remote, Buffer.concat([host.subarray(0, host.indexOf(10) + 1), Buffer.from(rolloutRecords(THREAD, 2).split('\n')[1] + '\n')]));
  const relative = remoteAgentHomeRelative('codex', fixture.localHome);
  await expect(syncRemoteAgentHome(directorySandbox(fixture.root, newMeter()), 'codex',
    { relative, absolute: fixture.home(), runtimeBin: path.join(fixture.root, '.karmax-injection/agent/tools/node-22.16.0/bin') },
    fixture.localHome, fixture.session())).rejects.toThrow(CodexHistoryError);
  expect(fixture.hostCopy()).toEqual(host);
});

it('exports the longest of duplicated sandbox copies', async () => {
  const fixture = codexFixture({ growth: 8192 });
  await fixture.turn();
  const short = fs.readFileSync(sandboxRollout(fixture.home(), fixture.session())!);
  await fixture.turn();
  const remote = sandboxRollout(fixture.home(), fixture.session())!;
  const long = fs.readFileSync(remote);
  // An earlier alias of the same thread, a prefix of the live copy.
  write(path.join(fixture.home(), 'sessions/forked', path.basename(remote)), short);
  fs.writeFileSync(fixture.hostFile(), short);
  const relative = remoteAgentHomeRelative('codex', fixture.localHome);
  await syncRemoteAgentHome(directorySandbox(fixture.root, newMeter()), 'codex',
    { relative, absolute: fixture.home(), runtimeBin: path.join(fixture.root, '.karmax-injection/agent/tools/node-22.16.0/bin') },
    fixture.localHome, fixture.session());
  expect(fixture.hostCopy()).toEqual(long);
});

it('exports the appended tail even when a login shell prints before every command', async () => {
  // A template's /etc/profile warning (69 bytes), printed into every sandbox command's output.
  const fixture = codexFixture({ growth: 16 * 1024, profile: "echo 'bash: warning: setlocale: LC_ALL: cannot change locale (en_ZZ.UTF-8)'\n" });
  await fixture.turn();
  await fixture.turn();
  const meter = await fixture.turn();
  expect(fixture.hostCopy()).toEqual(fs.readFileSync(sandboxRollout(fixture.home(), fixture.session())!));
  expect(meter.downloaded).toBeLessThan(fixture.hostCopy().length);
});

it('uploads a Claude transcript only when the sandbox does not already hold it', async () => {
  const root = temp('karmax-sandbox-'), localHome = temp('karmax-claude-home-');
  stageRemoteRuntime(root);
  const relative = remoteAgentHomeRelative('claude', localHome);
  const transcript = `projects/${root.replace(/[^a-zA-Z0-9]/g, '-')}/${CLAUDE_SESSION}.jsonl`;
  const content = Array.from({ length: 50 }, (_, i) => JSON.stringify({ i, text: 'x'.repeat(1000) })).join('\n') + '\n';
  write(path.join(localHome, transcript), content);
  write(path.join(root, relative, transcript), content);
  const held = newMeter();
  await seedRemoteAgentHome(directorySandbox(root, held), 'claude', localHome, CLAUDE_SESSION);
  expect(held.writes).not.toContain(`${relative}/${transcript}`);
  fs.writeFileSync(path.join(root, relative, transcript), content.slice(0, 1000));
  const shorter = newMeter();
  await seedRemoteAgentHome(directorySandbox(root, shorter), 'claude', localHome, CLAUDE_SESSION);
  expect(shorter.writes).toContain(`${relative}/${transcript}`);
  expect(fs.readFileSync(path.join(root, relative, transcript), 'utf8')).toBe(content);
});

it.each([
  ['the managed Node fails its version check', /needs Node 22\.12\+/, (root: string) => {
    const node = path.join(root, '.karmax-injection/agent/tools/node-22.16.0/node_modules/node/bin/node');
    fs.rmSync(node); fs.writeFileSync(node, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  }],
  ['the toolchain cannot be exposed', /could not make managed Node\/npm the sandbox default/, (root: string) => {
    fs.rmSync(path.join(root, '.usr-local-bin'), { recursive: true }); fs.writeFileSync(path.join(root, '.usr-local-bin'), '');
  }],
  ['the previous writer cannot be stopped', /could not stop previous writer/, (root: string, home: string) => {
    write(remoteAgentProcessFiles(home, 'task:do').pidFile, 'not-a-pid\n');
  }],
  ['the agent home cannot be protected', /could not protect remote subscription files/, (root: string) => {
    fs.mkdirSync(path.join(root, '.karmax-injection/agent'), { recursive: true });
    fs.writeFileSync(path.join(root, '.karmax-injection/agent/codex'), '');
  }],
])('names the bootstrap step that failed when %s', async (_, message, breakWorld) => {
  const root = temp('karmax-sandbox-'), localHome = temp('karmax-codex-home-');
  stageRemoteRuntime(root);
  const world = directorySandbox(root, newMeter());
  breakWorld(root, path.join(root, remoteAgentHomeRelative('codex', localHome)));
  await expect(seedRemoteAgentHome(world, 'codex', localHome, undefined, { agent: 'task:do' })).rejects.toThrow(message);
});

it('reports any other bootstrap failure by its status, not as a Node problem', async () => {
  const root = temp('karmax-sandbox-'), localHome = temp('karmax-codex-home-');
  stageRemoteRuntime(root);
  const failure = await seedRemoteAgentHome(directorySandbox(root, newMeter(), { profile: 'exit 3\n' }), 'codex', localHome).catch((error) => error);
  expect(failure.message).toMatch(/bootstrap failed \(status 3\)/);
  expect(failure.message).not.toMatch(/Node/);
});

it('starts a Codex turn when the work-environment directory cannot be made', async () => {
  const fixture = codexFixture();
  write(path.join(fixture.root, '.karmax-injection/work-env'), 'not a directory');
  await fixture.turn();
});

it('reruns a prewarmed bootstrap that failed, and does not wait for one it cannot use', async () => {
  const root = temp('karmax-sandbox-'), localHome = temp('karmax-codex-home-');
  stageRemoteRuntime(root);
  let bootstraps = 0;
  const failing = directorySandbox(root, newMeter(), { intercept: (command, args) =>
    args.some((arg) => arg.includes('KARMAX_SYSTEM_CODEX_CONFIG')) && ++bootstraps === 1 ? { code: 1, stdout: '', stderr: 'transient' } : undefined });
  prewarmRemoteAgentHome(failing, 'codex', localHome);
  await seedRemoteAgentHome(failing, 'codex', localHome);
  expect(bootstraps).toBe(2);
  // A prewarm for another session is still running; the seed runs its own now.
  const slow = directorySandbox(root, newMeter(), { intercept: (_command, args) => args.some((arg) => arg.includes('KARMAX_SYSTEM_CODEX_CONFIG'))
    && args.some((arg) => arg.includes(THREAD)) ? new Promise<ExecResult>((resolve) => setTimeout(() => resolve({ code: 1, stdout: '', stderr: '' }), 3000)) : undefined });
  prewarmRemoteAgentHome(slow, 'codex', localHome, THREAD);
  const started = performance.now();
  await seedRemoteAgentHome(slow, 'codex', localHome);
  expect(performance.now() - started).toBeLessThan(2000);
});

it('shares a prewarmed bootstrap with MCP connection preparation', async () => {
  const root = temp('karmax-sandbox-'), localHome = temp('karmax-codex-home-');
  stageRemoteRuntime(root);
  const meter = newMeter();
  const world = directorySandbox(root, meter);
  prewarmRemoteAgentHome(world, 'codex', localHome);
  expect(await ensureRemoteNode(world)).toBe(path.join(root, '.karmax-injection/agent/tools/node-22.16.0/bin'));
  expect(meter.execs.filter((command) => command.includes('node-22.16.0'))).toHaveLength(1);
});

it('never installs the managed runtime from two bootstraps at once', async () => {
  const root = temp('karmax-sandbox-');
  const log = stageBakedRuntime(root, '22.16.0', 400);
  // Two turns' worlds on one sandbox: an abandoned prewarm and its retry.
  await Promise.all([ensureRemoteNode(directorySandbox(root, newMeter())), ensureRemoteNode(directorySandbox(root, newMeter()))]);
  expect(fs.readFileSync(log, 'utf8')).toBe('start\nend\n');
});

it('makes the seeded credential files private before the agent starts', async () => {
  const fixture = codexFixture();
  const meter = await fixture.turn();
  // Run the real launcher, with the terminal and the agent itself stubbed.
  const stubs = temp('karmax-stubs-');
  for (const name of ['stty', 'sh']) fs.writeFileSync(path.join(stubs, name), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  const launcher = path.join(stubs, 'launch.sh');
  fs.writeFileSync(launcher, meter.launches[0]!);
  const ran = spawnSync('/bin/bash', [launcher], { env: { PATH: `${stubs}:${process.env.PATH}` }, encoding: 'utf8' });
  expect(ran.status).toBe(0);
  for (const file of ['auth.json', 'config.toml']) expect(fs.statSync(path.join(fixture.home(), file)).mode & 0o777).toBe(0o600);
});

it('runs in a sandbox whose path needs shell quoting', async () => {
  const fixture = codexFixture({ prefix: "karmax sandbox's-" });
  await fixture.turn();
  await fixture.turn();
  expect(fixture.hostCopy()).toEqual(fs.readFileSync(sandboxRollout(fixture.home(), fixture.session())!));
});

const BROWSER = ['browser:chrome-devtools'];
const smokes = (meter: { execs: string[] }) => meter.execs.filter((command) => command.endsWith(' /opt/karmax/smoke.mjs'));

it('LT-22 checks browser readiness once per turn, inside the bootstrap', async () => {
  const fixture = codexFixture({ tools: BROWSER });
  stageBakedBrowser(fixture.root);
  const first = await fixture.turn();
  expect(smokes(first)).toHaveLength(1);
  const later = await fixture.turn();
  // The bootstrap probed the marker, the executables and the launcher: nothing is left to ask or write.
  expect(later.connection).toEqual({ execs: [], writes: [], unavailable: [] });
  expect(smokes(later)).toEqual([]);
  expect(later.execsAtModelStart).toBe(1);
  expect(later.launches[0]).toContain('mcp_servers.chrome-devtools.command');
});

// #1456 (2026-12-15): an agent's own Chrome on the browser tools' port failed seven turns. The launcher's
// check that names it runs inside the bootstrap's browser probe, so a turn asks the sandbox nothing more.
// The holder here does not even answer HTTP: any listener keeps Chrome from the port.
it('LT-22 learns that another process holds the browser\'s port inside the bootstrap, and starts without it', async () => {
  const fixture = codexFixture({ tools: BROWSER });
  stageBakedBrowser(fixture.root);
  const first = await fixture.turn();
  expect(first.connection.unavailable).toEqual([]);
  const holder = spawn(process.execPath, ['-e', `require('node:http').createServer(() => {}).listen(${DEFAULT_CDP_PORT}, '127.0.0.1', () => console.log('up'))`],
    { env: { ...process.env, KARMAX_JOB: 'job-own-chrome' }, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    const listening = await new Promise<boolean>((resolve) => { holder.stdout!.once('data', () => resolve(true)); holder.once('exit', () => resolve(false)); });
    if (!listening) return; // the port is taken on this machine already
    const later = await fixture.turn();
    expect(later.connection.unavailable).toEqual([['chrome-devtools',
      `port ${DEFAULT_CDP_PORT}, which your browser tools' browser uses, is held by your job job-own-chrome (node, pid ${holder.pid}): `
      + 'stop it (stop_job) or start your own browser on another port']]);
    expect(later.connection.execs).toEqual([]);
    expect(later.execsAtModelStart).toBe(1);
    expect(later.launches[0]).not.toContain('mcp_servers.chrome-devtools.command');
  } finally { holder.kill('SIGKILL'); }
});

// The check must know tavya's own browser: kept alive from an earlier turn, it holds the port by design.
it('LT-22 does not take tavya\'s own browser from an earlier turn for a blocker', async () => {
  const fixture = codexFixture({ tools: BROWSER });
  stageBakedBrowser(fixture.root);
  await fixture.turn();
  // Like every browser the launcher opens, it runs on the world's profile: only that makes a recorded pid tavya's.
  const profile = path.join(fixture.root, '.karmax-injection/agent/browser-profile');
  const own = spawn(process.execPath, ['-e', `require('node:http').createServer(() => {}).listen(${DEFAULT_CDP_PORT}, '127.0.0.1', () => console.log('up'))`,
    '--', `--user-data-dir=${profile}`], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    const listening = await new Promise<boolean>((resolve) => { own.stdout!.once('data', () => resolve(true)); own.once('exit', () => resolve(false)); });
    if (!listening) return; // the port is taken on this machine already
    fs.mkdirSync(profile, { recursive: true });
    fs.writeFileSync(path.join(profile, '.karmax-browser-owner.json'), JSON.stringify({ port: DEFAULT_CDP_PORT, pid: own.pid }));
    const later = await fixture.turn();
    expect(later.connection).toEqual({ execs: [], writes: [], unavailable: [] });
    expect(later.launches[0]).toContain('mcp_servers.chrome-devtools.command');
  } finally { own.kill('SIGKILL'); }
});

it('LT-22 runs a first turn\'s browser smoke test while the prompt is prepared', async () => {
  const fixture = codexFixture({ tools: BROWSER });
  stageBakedBrowser(fixture.root, 300);
  const meter = await fixture.turn({}, 600);
  expect(smokes(meter)).toHaveLength(1);
  expect(meter.connection.execs).toEqual([]);
});

it('LT-22 repairs a browser whose executable disappeared, and rewrites only what changed', async () => {
  const fixture = codexFixture({ tools: BROWSER });
  stageBakedBrowser(fixture.root);
  await fixture.turn();
  const chrome = path.join(fixture.root, '.opt-karmax/browsers/chromium/chrome');
  fs.rmSync(chrome);
  const repaired = await fixture.turn();
  expect(smokes(repaired)).toHaveLength(1);
  expect(repaired.writes.filter((file) => file.endsWith('ready.json'))).toHaveLength(1);
  write(chrome, '#!/bin/sh\n'); fs.chmodSync(chrome, 0o755);
  const launcher = path.join(fixture.root, '.karmax-injection/agent/chrome-cdp-launcher.mjs');
  fs.appendFileSync(launcher, '// changed in the sandbox\n');
  const rewritten = await fixture.turn();
  expect(smokes(rewritten)).toEqual([]);
  expect(rewritten.writes.filter((file) => file.endsWith('chrome-cdp-launcher.mjs'))).toHaveLength(1);
  expect(rewritten.writes.filter((file) => file.endsWith('ready.json'))).toEqual([]);
  expect((await fixture.turn()).connection.writes).toEqual([]);
});

it('LT-22 reuses a verified baked browser without a prewarmed bootstrap, and repairs missing executables', async () => {
  const root = temp('karmax-sandbox-');
  stageRemoteRuntime(root);
  stageBakedBrowser(root);
  const bin = path.join(root, '.karmax-injection/agent/tools/node-22.16.0/bin');
  const turn = async () => {
    const meter = newMeter();
    const servers = await ensureRemoteBrowser(directorySandbox(root, meter), 'playwright', bin);
    expect(servers.playwright?.command).toBe('/opt/karmax/bin/playwright-mcp');
    return meter;
  };
  expect(smokes(await turn())).toHaveLength(1);
  const verified = await turn();
  expect(smokes(verified)).toEqual([]);
  expect(verified.execs).toHaveLength(1);
  fs.rmSync(path.join(root, '.opt-karmax/browsers/chromium/chrome'));
  expect(smokes(await turn())).toHaveLength(1);
});

// Second review round: locks, a superseded prewarm and prewarm failures.
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

it('never lets an orphaned prewarm stop the agent launched after it was requested', async () => {
  const root = temp('karmax-sandbox-'), localHome = temp('karmax-codex-home-');
  stageRemoteRuntime(root);
  const meter = newMeter();
  // The prewarm's stream drops at once, but E2B does not kill the command: its
  // script still starts in the sandbox, 1.2 s later, after the agent launched.
  let orphaned = false;
  const world: World = directorySandbox(root, meter, { intercept: (_command, args) => {
    if (orphaned || !args.some((arg) => arg.includes('KARMAX_SYSTEM_CODEX_CONFIG')) || !args.some((arg) => arg.includes(THREAD))) return undefined;
    orphaned = true;
    setTimeout(() => { void world.exec(_command, args).then(() => { orphanDone = true; }); }, 1200);
    return Promise.reject(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
  } });
  let orphanDone = false;
  prewarmRemoteAgentHome(world, 'codex', localHome, THREAD, undefined, 'task:do');
  const home = await seedRemoteAgentHome(world, 'codex', localHome, undefined, { agent: 'task:do' });
  // Launch the agent through the real launcher, with the agent itself stubbed.
  spawnRemoteAgentProcess({ world, provider: 'codex', agent: 'task:do', command: 'codex', args: ['app-server'], cwd: root, env: { CODEX_HOME: home.absolute } });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const stubs = temp('karmax-stubs-');
  fs.writeFileSync(path.join(stubs, 'stty'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(stubs, 'sh'), '#!/bin/bash\n[ "$1" = -c ] && exec -a codex-app-server sleep 30\nexit 0\n', { mode: 0o755 });
  const launcher = path.join(stubs, 'launch.sh');
  fs.writeFileSync(launcher, meter.launches[0]!);
  const agent = spawn('/bin/bash', [launcher], { env: { PATH: `${stubs}:${process.env.PATH}` }, detached: true, stdio: 'ignore' });
  try {
    for (let i = 0; i < 100 && !orphanDone; i++) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(orphanDone).toBe(true);
    expect(alive(agent.pid!)).toBe(true);
    // A bootstrap requested after the launch (the next turn, a retry) still stops it.
    const exited = new Promise((resolve) => agent.once('exit', resolve));
    await seedRemoteAgentHome(directorySandbox(root, newMeter()), 'codex', localHome, undefined, { agent: 'task:do' });
    await expect(Promise.race([exited.then(() => 'stopped'), new Promise((resolve) => setTimeout(() => resolve('running'), 5000))])).resolves.toBe('stopped');
  } finally { agent.kill('SIGKILL'); }
});

// A pid names a process only within one boot. A parked VM world (Hetzner)
// boots again on every wake and hands out the same pids, so a pidfile the
// last boot wrote can name the new launcher itself (pramana#90, exit 143) or
// an unrelated process. Only the very process the launcher recorded is stopped.
const OTHER_BOOT = '00000000-0000-4000-8000-000000000000';
const startTick = (pid: number) => fs.readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /s, '').split(' ')[19]!;
const exited = (child: ReturnType<typeof spawn>, ms: number) => new Promise<boolean>((resolve) => {
  if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
  const timer = setTimeout(() => resolve(false), ms);
  child.once('exit', () => { clearTimeout(timer); resolve(true); });
});

const DO_AGENT = 'task_parent:do';

function claudeLauncher() {
  const root = temp('karmax-sandbox-');
  const home = path.join(root, '.karmax-injection/agent/claude/0123456789abcdef0123');
  fs.mkdirSync(home, { recursive: true });
  const scripts: string[] = [];
  const world = { handle: { root }, writeFile: async (_file: string, script: string) => { scripts.push(script); },
    openPty: () => new Promise(() => {}) } as unknown as World;
  const stubs = temp('karmax-stubs-');
  fs.writeFileSync(path.join(stubs, 'stty'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  // `exec sh -c <select CLI; exec agent>` becomes a long-running stand-in agent.
  fs.writeFileSync(path.join(stubs, 'sh'), '#!/bin/bash\n[ "$1" = -c ] && exec -a claude-agent sleep 30\nexit 0\n', { mode: 0o755 });
  const children: ReturnType<typeof spawn>[] = [];
  /** Run a fresh launcher of `agent` as the PTY would, `prefix` first in the same process. */
  const launch = async (prefix = '', agent = DO_AGENT) => {
    spawnRemoteAgentProcess({ world, provider: 'claude', agent, command: 'claude', args: [], cwd: root, env: { CLAUDE_CONFIG_DIR: home } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const launcher = path.join(home, `launch-${children.length}.sh`);
    fs.writeFileSync(launcher, scripts.at(-1)!);
    // detached: like a PTY session, the launcher leads its own process group.
    const child = spawn('/bin/bash', ['-c', `${prefix}exec /bin/sh "$0"`, launcher],
      { env: { PATH: `${stubs}:${process.env.PATH}` }, detached: true, stdio: 'ignore' });
    children.push(child);
    return child;
  };
  const pidfileOf = (agent: string) => remoteAgentProcessFiles(home, agent).pidFile;
  const pidfile = pidfileOf(DO_AGENT);
  /** What `agent`'s launcher recorded, once it has. */
  const recorded = async (agent = DO_AGENT) => {
    for (let i = 0; i < 100 && !fs.existsSync(pidfileOf(agent)); i++) await new Promise((resolve) => setTimeout(resolve, 20));
    return fs.readFileSync(pidfileOf(agent), 'utf8');
  };
  const cleanup = () => { for (const child of children) { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ } } };
  return { home, pidfile, legacyPidfile: path.join(home, 'karmax-agent.pid'), launch, recorded, cleanup };
}

it.each([
  ['the release before boot identities', '1792351412000'],
  ['another boot', `1792351412000 ${OTHER_BOOT}:42`],
])('never stops the launcher itself when a pidfile from %s names its pid', async (_, rest) => {
  const fixture = claudeLauncher();
  try {
    // What the last boot's launcher wrote, naming the pid this boot gave the new one.
    const launcher = await fixture.launch(`printf '%s %s\\n' "$$" '${rest}' > ${JSON.stringify(fixture.pidfile)}; `);
    expect(await exited(launcher, 1500)).toBe(false);
    expect((await fixture.recorded()).split(' ')[0]).toBe(String(launcher.pid));
  } finally { fixture.cleanup(); }
});

it.each([
  ['the release before boot identities', () => ''],
  ['another boot', (pid: number) => ` ${OTHER_BOOT}:${startTick(pid)}`],
])('leaves a process alone that reuses the pid a pidfile from %s names', async (_, identity) => {
  const fixture = claudeLauncher();
  const stranger = spawn('/bin/bash', ['-c', 'exec -a claude-unrelated sleep 30'], { detached: true, stdio: 'ignore' });
  try {
    await new Promise((resolve) => setTimeout(resolve, 100));
    fs.writeFileSync(fixture.pidfile, `${stranger.pid} 1792351412000${identity(stranger.pid!)}\n`);
    const launcher = await fixture.launch();
    expect(await exited(launcher, 1500)).toBe(false);
    expect(await exited(stranger, 0)).toBe(false);
  } finally { stranger.kill('SIGKILL'); fixture.cleanup(); }
});

it('stops the agent the previous launcher started, identified by its boot and start time', async () => {
  const fixture = claudeLauncher();
  try {
    const previous = await fixture.launch();
    expect(await fixture.recorded()).toMatch(new RegExp(`^${previous.pid} \\d+ [0-9a-f-]*:\\d+\\n$`));
    const next = await fixture.launch();
    expect(await exited(previous, 5000)).toBe(true);
    expect(await exited(next, 500)).toBe(false);
  } finally { fixture.cleanup(); }
});

// Several agents of one login work in one world at once: a task's Do agent
// and its pull request's Reviewer (tavya-error a4e530f886122123, 2026-11-28:
// the Reviewer's launch stopped the working Do agent, exit 143), a Responder,
// an @-called agent. A launcher stops only its own agent's earlier process.
it('never stops another agent of the same login working in the same world', async () => {
  const fixture = claudeLauncher();
  try {
    const working = await fixture.launch();
    await fixture.recorded();
    const reviewer = await fixture.launch('', 'task_pull_request:confirm');
    await fixture.recorded('task_pull_request:confirm');
    expect(await exited(working, 1500)).toBe(false);
    // The Do agent's retry still stops its own earlier process, and only that.
    const retry = await fixture.launch();
    expect(await exited(working, 5000)).toBe(true);
    expect(await exited(reviewer, 500)).toBe(false);
    expect(await exited(retry, 0)).toBe(false);
  } finally { fixture.cleanup(); }
});

it('stops an agent a release before per-agent records left running, whichever agent it was', async () => {
  const fixture = claudeLauncher();
  try {
    // A launcher of the earlier release recorded itself in the login's one shared file.
    const orphan = await fixture.launch();
    const line = await fixture.recorded();
    fs.rmSync(fixture.pidfile);
    fs.writeFileSync(fixture.legacyPidfile, line);
    const next = await fixture.launch('', 'task_other:responder');
    expect(await exited(orphan, 5000)).toBe(true);
    await fixture.recorded('task_other:responder');
    expect(fs.existsSync(fixture.legacyPidfile)).toBe(false);
    expect(await exited(next, 500)).toBe(false);
  } finally { fixture.cleanup(); }
});

it('never lets a Codex bootstrap stop another agent of the same login', async () => {
  const root = temp('karmax-sandbox-'), localHome = temp('karmax-codex-home-');
  stageRemoteRuntime(root);
  const home = path.join(root, remoteAgentHomeRelative('codex', localHome));
  const working = spawn('/bin/bash', ['-c', 'exec -a codex-app-server sleep 30'], { detached: true, stdio: 'ignore' });
  try {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const identity = `${fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}:${startTick(working.pid!)}`;
    write(remoteAgentProcessFiles(home, DO_AGENT).pidFile, `${working.pid} 1 ${identity}\n`);
    // Another agent's turn: its bootstrap, and a fork's session copy into this world.
    await seedRemoteAgentHome(directorySandbox(root, newMeter()), 'codex', localHome, undefined, { agent: 'task_pull_request:confirm' });
    expect(await exited(working, 500)).toBe(false);
    // This agent's next turn stops it.
    await seedRemoteAgentHome(directorySandbox(root, newMeter()), 'codex', localHome, undefined, { agent: DO_AGENT });
    expect(await exited(working, 5000)).toBe(true);
  } finally { working.kill('SIGKILL'); }
});

it('never lets a Codex bootstrap stop a process that reuses a pid from another boot', async () => {
  const root = temp('karmax-sandbox-'), localHome = temp('karmax-codex-home-');
  stageRemoteRuntime(root);
  const stranger = spawn('/bin/bash', ['-c', 'exec -a codex-unrelated sleep 30'], { detached: true, stdio: 'ignore' });
  try {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const home = path.join(root, remoteAgentHomeRelative('codex', localHome));
    for (const pidfile of [remoteAgentProcessFiles(home, DO_AGENT).pidFile, path.join(home, 'karmax-agent.pid')])
    for (const identity of ['', ` ${OTHER_BOOT}:${startTick(stranger.pid!)}`]) {
      write(pidfile, `${stranger.pid} 1${identity}\n`);
      await seedRemoteAgentHome(directorySandbox(root, newMeter()), 'codex', localHome, undefined, { agent: DO_AGENT });
      expect(await exited(stranger, 0)).toBe(false);
      expect(fs.existsSync(pidfile)).toBe(false);
    }
  } finally { stranger.kill('SIGKILL'); }
});

it('bounds the runtime lock wait with a timeout BusyBox flock accepts, and says when it is busy', async () => {
  const root = temp('karmax-sandbox-'), localHome = temp('karmax-codex-home-');
  stageRemoteRuntime(root);
  // BusyBox flock has no -w.
  const stubs = temp('karmax-stubs-');
  fs.writeFileSync(path.join(stubs, 'flock'), `#!/bin/sh\ncase "$1" in -w*) echo 'flock: unrecognized option: w' >&2; exit 1;; esac\nexec ${spawnSync('sh', ['-c', 'command -v flock'], { encoding: 'utf8' }).stdout.trim()} "$@"\n`, { mode: 0o755 });
  const profile = `export PATH='${stubs}':"$PATH"\n`;
  await seedRemoteAgentHome(directorySandbox(root, newMeter(), { profile }), 'codex', localHome);
  // Another turn's bootstrap holds the lock.
  const lock = path.join(root, '.karmax-injection/agent/tools/node-22.16.0/.install.lock');
  const holder = spawn('flock', [lock, 'sleep', '30'], { stdio: 'ignore' });
  try {
    await new Promise((resolve) => setTimeout(resolve, 200));
    process.env.KARMAX_REMOTE_INSTALL_LOCK_SECONDS = '1';
    await expect(seedRemoteAgentHome(directorySandbox(root, newMeter(), { profile }), 'codex', localHome))
      .rejects.toThrow(/managed runtime is still being installed by another turn/);
  } finally { holder.kill('SIGKILL'); delete process.env.KARMAX_REMOTE_INSTALL_LOCK_SECONDS; }
});

it('installs browser tools under a lock, so two turns never repair one sandbox at once', async () => {
  const root = temp('karmax-sandbox-');
  stageRemoteRuntime(root);
  const bin = path.join(root, '.karmax-injection/agent/tools/node-22.16.0/bin');
  const lock = path.join(root, `.karmax-injection/agent/tools/browser-${PLAYWRIGHT_VERSION}/.install.lock`);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const holder = spawn('flock', [lock, 'sleep', '30'], { stdio: 'ignore' });
  const meter = newMeter();
  try {
    await new Promise((resolve) => setTimeout(resolve, 200));
    process.env.KARMAX_REMOTE_INSTALL_LOCK_SECONDS = '1';
    await expect(ensureRemoteBrowser(directorySandbox(root, meter, { intercept: (_command, args) =>
      args.some((arg) => arg.includes('playwright@')) && !args.some((arg) => arg.includes('flock'))
        ? { code: 1, stdout: '', stderr: 'unlocked install' } : undefined }), 'playwright', bin))
      .rejects.toThrow(/browser tools are still being installed by another turn/);
  } finally { holder.kill('SIGKILL'); delete process.env.KARMAX_REMOTE_INSTALL_LOCK_SECONDS; }
});

it.each([
  ['reports a prewarmed browser repair failure instead of repeating it', { code: 1, stdout: '', stderr: 'npm ERR! 404 Not Found' }, 1, /npm ERR! 404/],
  ['does not take npm output that mentions a reset connection for a lost transport', { code: 1, stdout: '', stderr: 'npm ERR! network ECONNRESET' }, 1, /npm ERR! network ECONNRESET/],
  ['does not repeat a prewarmed browser repair whose command timed out', Object.assign(new Error('world command timed out'), { name: 'TimeoutError' }), 1, /timed out/],
  ['repeats a prewarmed browser repair that lost its transport', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), 2, /npm ERR! 404/],
])('%s', async (_, failure, attempts, message) => {
  const root = temp('karmax-sandbox-'), localHome = temp('karmax-codex-home-');
  stageRemoteRuntime(root);
  let installs = 0;
  const world = directorySandbox(root, newMeter(), { intercept: (_command, args) => {
    if (!args.some((arg) => arg.includes('npm install --prefix') && arg.includes('playwright@'))) return undefined;
    installs++;
    if (installs > 1) return { code: 1, stdout: '', stderr: 'npm ERR! 404 Not Found' };
    return failure instanceof Error ? Promise.reject(failure) : failure;
  } });
  prewarmRemoteAgentHome(world, 'codex', localHome, undefined, BROWSER);
  await expect(ensureRemoteBrowser(world, 'chrome-devtools')).rejects.toThrow(message);
  expect(installs).toBe(attempts);
});
