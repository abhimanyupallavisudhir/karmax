import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AGENT_DIAGNOSTICS_LIMITS, AGENT_DIAGNOSTICS_READER, agentDiagnosticsCommand, redactDiagnosticText,
  shapeAgentDiagnostics, type AgentDiagnostics } from '../src/agent/home-diagnostics.js';
import { agentRecordId } from '../src/agent/remote-process.js';
import { organizationScope } from '../src/autonomy/vault-keys.js';
import { handleRef, recordSecretRefs } from '../src/autonomy/task-secrets.js';
import { routeCapability } from '../src/gateway/server.js';
import type { World, WorldHandle } from '../src/world/types.js';
import { capsOf, cliFixture } from './helpers/cli-fixture.js';

/**
 * GET /api/tasks/:id/agent-diagnostics and `tavya diagnose`: the read-only
 * look at what a task's agents left in its world, under diagnostic:read
 * rather than exec's task:edit (wiki ops/diagnostics). The world belongs to
 * the agent, so what it planted there must not leak anything and nothing but
 * the one fixed reader may run.
 */
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const uuid = () => crypto.randomUUID();
const bootId = () => fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
/** The identity a launcher records for a process (PROCESS_IDENTITY). */
const identityOf = (pid: number) => {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  return `${bootId()}:${stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[19]}`;
};

/** An agent home as a cloud world's launcher leaves it, with what a hostile
 * agent might plant beside it. */
function plantAgentHome(root: string, taskId: string) {
  const agentRoot = path.join(root, '.karmax-injection', 'agent');
  const home = path.join(agentRoot, 'claude', '3c161031bad99cb3a8c4');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, '.credentials.json'), '{"claudeAiOauth":{"accessToken":"PLANTED-CREDENTIAL-VALUE"}}');
  const doId = agentRecordId(`${taskId}:do`);
  // The Do agent's record names this very test process: it runs.
  fs.writeFileSync(path.join(home, `karmax-agent-${doId}.pid`), `${process.pid} ${Date.now()} ${identityOf(process.pid)}\n`);
  // A record from an older release and an earlier boot.
  fs.writeFileSync(path.join(home, 'karmax-agent.pid'), `4242 1764300000000 ${uuid()}:1234\n`);
  const journal = `startup-${uuid()}.log`;
  fs.writeFileSync(path.join(home, journal), [
    '{"phase":"shell-started","pid":101,"at":1764360000}',
    '{"phase":"child-exited","pid":102,"at":1764360060,"exitCode":143,"token":"sk-ant-api03-planted-secret-value"}',
    'ANTHROPIC_API_KEY=sk-ant-api03-planted-env-dump',
    '{"phase":"child-error","pid":101,"at":1764360061,"code":"ENOENT"}',
  ].join('\n') + '\n');
  const stderr = Array.from({ length: 300 }, (_, at) => `line ${at}`);
  stderr.push('Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123',
    'CLAUDE_CODE_OAUTH_TOKEN=oauth-token-planted-value',
    '{"refresh_token":"planted-refresh-token-value"}',
    'the vault item was very-secret-vault-value-123',
    'colour \u001b[31mred\u001b[0m and a bell\u0007');
  fs.writeFileSync(path.join(home, `agent-stderr-${doId}.log`), `${stderr.join('\n')}\n`);
  // A symlink planted under a name the reader takes, and a FIFO that would block an open.
  fs.symlinkSync(path.join(home, '.credentials.json'), path.join(home, `agent-stderr-${'f'.repeat(16)}.log`));
  execFileSync('mkfifo', [path.join(home, `startup-${uuid()}.log`)]);
  fs.writeFileSync(path.join(agentRoot, 'memory-guard.log'),
    '2026-11-28T20:46:00Z karmax memory guard: killed PID 77 (curl -H x --token=ghp_plantedgithubtoken123456 https://example.com) using 900 MB\n');
  return { home, doId, journal };
}

it('reads a running world\'s agent homes for a diagnostic:read holder, redacted, with nothing but the fixed reader', async () => {
  const f = await cliFixture(cleanups);
  const { task, world, num } = await f.cloudTask('Find why the agent died');
  const ref = `${f.project.id}#${num}`;
  const { doId, journal } = plantAgentHome(world.handle.root, task.id);
  // A value the task received is scrubbed, as from everything served about it.
  await f.broker.registerHandle('item:vi_diag:secret', 'very-secret-vault-value-123', organizationScope(f.project.organizationId!));
  await recordSecretRefs(f.store, task.id, [handleRef('item:vi_diag:secret')]);
  const exec = vi.spyOn(world, 'exec');

  const run = await f.tavya(f.laptop, ['diagnose', ref, '--json']);
  expect(run.code, run.stderr).toBe(0);
  const report = JSON.parse(run.stdout) as AgentDiagnostics;

  // It ran exactly the one reader, with the world root and the fixed limits.
  expect(exec).toHaveBeenCalledTimes(1);
  const { cmd, args } = agentDiagnosticsCommand(world.handle.root);
  expect(exec.mock.calls[0]!.slice(0, 2)).toEqual([cmd, args]);
  expect(args[1]).toBe(AGENT_DIAGNOSTICS_READER);

  expect(report).toMatchObject({ taskId: task.id, world: { id: world.handle.id, kind: 'e2b', state: 'running' }, bootId: bootId(), homesFound: 1 });
  const [home] = report.homes;
  expect(home!.path).toBe('.karmax-injection/agent/claude/3c161031bad99cb3a8c4');
  expect(home!.processes).toEqual(expect.arrayContaining([
    expect.objectContaining({ file: `karmax-agent-${doId}.pid`, agent: `${task.id}:do`, pid: process.pid, sameBoot: true, running: true }),
    expect.objectContaining({ file: 'karmax-agent.pid', legacy: true, pid: 4242, sameBoot: false, running: false }),
  ]));
  // Journals keep only the entries tavya writes, and only their known fields.
  const startup = home!.startupJournals.find((entry) => entry.file === journal)!;
  expect(startup.entries).toEqual([
    { phase: 'shell-started', pid: 101, at: 1764360000 },
    { phase: 'child-exited', pid: 102, at: 1764360060, exitCode: 143 },
    { phase: 'child-error', pid: 101, at: 1764360061, code: 'ENOENT' },
  ]);
  expect(startup.omitted).toBe(1);
  // stderr is a bounded tail, with the newest lines.
  const log = home!.stderr.find((entry) => entry.agent === `${task.id}:do`)!;
  expect(log.truncated).toBe(true);
  expect(log.lines).toHaveLength(AGENT_DIAGNOSTICS_LIMITS.tailLines);
  expect(log.lines.at(-1)).toBe('colour red and a bell');
  expect(log.lines).toContain('Authorization: Bearer [redacted]');
  expect(log.lines).toContain('CLAUDE_CODE_OAUTH_TOKEN=[redacted]');
  expect(log.lines).toContain('{"refresh_token":"[redacted]"}');
  expect(log.lines).toContain('the vault item was [redacted]');
  expect(report.memoryGuard!.log!.lines[0]).toContain('--token=[redacted]');
  // The symlink and the FIFO were skipped, and no planted secret came through.
  expect(home!.stderr.map((entry) => entry.file)).not.toContain(`agent-stderr-${'f'.repeat(16)}.log`);
  for (const planted of ['PLANTED-CREDENTIAL-VALUE', 'planted-secret-value', 'planted-env-dump', 'abcdefghijklmnopqrstuvwxyz0123',
    'oauth-token-planted-value', 'planted-refresh-token-value', 'very-secret-vault-value-123', 'ghp_planted', '\u001b'])
    expect(run.stdout).not.toContain(planted);

  // The human form names the agent and says it still runs.
  const text = await f.tavya(f.laptop, ['diagnose', ref]);
  expect(text.code, text.stderr).toBe(0);
  expect(text.stdout).toContain(`${task.id}:do  pid ${process.pid}`);
  expect(text.stdout).toMatch(/child-exited {2}pid 102 {2}exit 143/);
  expect(text.stdout).not.toContain('PLANTED');
});

it('needs diagnostic:read, not task:edit, and refuses whoever lacks it', async () => {
  const f = await cliFixture(cleanups);
  const { task, world, num } = await f.cloudTask('Diagnose me');
  plantAgentHome(world.handle.root, task.id);
  const read = (token: string) => fetch(`${f.server.url}/api/tasks/${task.id}/agent-diagnostics`, { headers: { authorization: `Bearer ${token}` } });

  // A Viewer reads the task but not its world's diagnostics.
  const viewer = await read(f.viewer);
  expect(viewer.status).toBe(403);
  expect(((await viewer.json()) as { error: string }).error).toContain('diagnostic:read');
  const refused = await f.tavya(f.laptop, ['diagnose', `${f.project.id}#${num}`], { token: f.viewer });
  expect(refused.code).not.toBe(0);
  expect(refused.stderr).toContain('diagnostic:read');

  // A Viewer granted diagnostic:read may, without task:edit (which exec needs).
  const caps = [...capsOf('viewer'), 'diagnostic:read'];
  expect(caps).not.toContain('task:edit');
  const diagnostician = (await f.tokens.mintPrincipal('user:carol', caps, f.project.id)).token;
  const allowed = await read(diagnostician);
  expect(allowed.status).toBe(200);
  expect(((await allowed.json()) as AgentDiagnostics).homes).toHaveLength(1);
  const exec = await fetch(`${f.server.url}/api/tasks/${task.id}/exec`, { method: 'POST',
    headers: { authorization: `Bearer ${diagnostician}`, 'content-type': 'application/json' }, body: JSON.stringify({ command: 'true' }) });
  expect(exec.status).toBe(403);

  // diagnostic:read without seeing the task is no way in.
  const blind = (await f.tokens.mintPrincipal('user:dave', ['diagnostic:read'], f.project.id)).token;
  expect((await read(blind)).status).toBe(403);
});

it('says the world is not running instead of waking a parked one', async () => {
  const f = await cliFixture(cleanups);
  const { task, world, num } = await f.cloudTask('Parked');
  plantAgentHome(world.handle.root, task.id);
  const provider = f.worlds.get('e2b');
  const open = vi.spyOn(provider, 'open');
  const read = () => fetch(`${f.server.url}/api/tasks/${task.id}/agent-diagnostics`, { headers: { authorization: `Bearer ${f.maintainer}` } });

  await provider.park!(world.handle as WorldHandle);
  await f.store.setWorldState((await f.store.currentWorld(world.handle.id))!, 'parked');
  const parked = await read();
  expect(parked.status).toBe(409);
  expect(await parked.json()).toMatchObject({ state: 'parked', error: expect.stringContaining('not running') });
  const cli = await f.tavya(f.laptop, ['diagnose', `${f.project.id}#${num}`]);
  expect(cli.code).not.toBe(0);
  expect(cli.stderr).toContain('not running (parked)');

  // The store still says ready, but the provider's control plane has paused it
  // (E2B's runtime cap): connecting would resume it, so it is not opened.
  await f.store.setWorldState((await f.store.currentWorld(world.handle.id))!, 'ready');
  (provider as { probe?: (handle: WorldHandle) => Promise<string | undefined> }).probe = async () => 'parked';
  expect((await read()).status).toBe(409);
  expect(open).not.toHaveBeenCalled();
  expect(await provider.status!(world.handle as WorldHandle)).toBe('parked');

  // Running again: it reads.
  (provider as { probe?: unknown }).probe = async () => 'ready';
  await provider.open(world.handle as WorldHandle);
  expect((await read()).status).toBe(200);
});

describe('what the reader returns is taken as untrusted', () => {
  const world = { handle: { id: 'w', kind: 'e2b', root: '/home/user/w' } } as Pick<World, 'handle'>;

  it('keeps only well-formed fields of forged output', () => {
    const shaped = shapeAgentDiagnostics({
      bootId: 'not-a-boot-id; rm -rf /',
      homesFound: 'many',
      homes: [
        { provider: '../../etc', home: 'x', pidfiles: [], journals: [], stderr: [] },
        { provider: 'claude', home: 'abc', counts: { pidfiles: 1, journals: 1, stderr: 1 },
          pidfiles: [{ name: '../../.credentials.json', read: { lines: ['secret'] } },
            { name: 'karmax-agent.pid', read: { lines: ['12 notatime sk-ant-api03-forged-identity'] }, current: 'x' }],
          journals: [{ name: 'startup-x.log', read: { lines: ['{"phase":"a"}'] } },
            { name: `startup-${uuid()}.log`, read: { bytes: 10, modifiedAt: 5, truncated: false,
              lines: ['{"phase":"Bad Phase"}', '{"phase":"ok","pid":"1; echo","code":"lowercase","exitCode":null}'] } }],
          stderr: [{ name: 'agent-stderr.log', read: { bytes: 1, modifiedAt: 1, truncated: false, lines: ['sk-ant-api03-forged-1234567890'] } },
            { name: '.credentials.json', read: { lines: ['x'] } }] },
      ],
      memoryGuard: { running: 'yes', log: { lines: [] } },
    }, { taskId: 't', world });
    expect(shaped.bootId).toBeUndefined();
    expect(shaped.homesFound).toBe(1);
    expect(shaped.homes).toHaveLength(1);
    const [home] = shaped.homes;
    expect(home!.processes).toEqual([{ file: 'karmax-agent.pid', legacy: true, pid: 12, running: false }]);
    expect(home!.startupJournals).toHaveLength(1);
    expect(home!.startupJournals[0]!.entries).toEqual([{ phase: 'ok', exitCode: null }]);
    expect(home!.startupJournals[0]!.omitted).toBe(1);
    expect(home!.stderr).toEqual([expect.objectContaining({ file: 'agent-stderr.log', legacy: true, lines: ['[redacted]'] })]);
    expect(shaped.memoryGuard).toEqual({ running: false, log: expect.objectContaining({ lines: [] }) });
    expect(JSON.stringify(shaped)).not.toContain('forged');
  });

  it('redacts credentials, secret-named assignments and JWTs but keeps counts', () => {
    const scrub = (text: string) => text.split('task-received-value').join('[redacted]');
    expect(redactDiagnosticText('got task-received-value', scrub)).toBe('got [redacted]');
    expect(redactDiagnosticText('OPENAI_API_KEY=sk-proj-abcdefghijklmnop')).toBe('OPENAI_API_KEY=[redacted]');
    expect(redactDiagnosticText('export GH_TOKEN="abcdefghijklmno"')).toBe('export GH_TOKEN="[redacted]"');
    expect(redactDiagnosticText('password: hunter2hunter2')).toBe('password: [redacted]');
    expect(redactDiagnosticText('id eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXZhbHVl')).toBe('id [redacted]');
    expect(redactDiagnosticText('https://user:pa55word@example.com/x')).toBe('https://user:[redacted]@example.com/x');
    expect(redactDiagnosticText('input_tokens: 1234, output_tokens: 56')).toBe('input_tokens: 1234, output_tokens: 56');
    expect(redactDiagnosticText('Claude Code process exited with code 143')).toBe('Claude Code process exited with code 143');
  });
});

it('maps the route to diagnostic:read for reads only', () => {
  expect(routeCapability('GET', '/api/tasks/task_1/agent-diagnostics')).toBe('diagnostic:read');
  expect(routeCapability('POST', '/api/tasks/task_1/agent-diagnostics')).toBe('task:edit');
  expect(routeCapability('POST', '/api/tasks/task_1/exec')).toBe('task:edit');
});
