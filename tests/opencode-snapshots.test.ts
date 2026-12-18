import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AcpAdapter } from '../src/agent/acp.js';
import { localProviderCli } from '../src/agent/provider-cli.js';
import { saveSessionContent } from '../src/agent/session-store.js';

/**
 * tavya runs OpenCode with `snapshot: false` (pramana#231: snapshots wrote
 * `summary.diffs` and `patch` parts, 150 of a 274 MB session, which only
 * OpenCode's own undo reads). A session made before, full of them, must
 * still resume under it, record no more of them, and be saved whole. The
 * real, pinned OpenCode against a stand-in OpenRouter that scripts the model:
 * each turn writes a file, then says it is done.
 */
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'models-dev-effort.json');
const MODEL = 'openrouter/google/gemini-4-neon';
const opencode = localProviderCli('opencode');
const haveOpenCode = path.isAbsolute(opencode) && fs.existsSync(opencode);

describe.skipIf(!haveOpenCode)('an OpenCode session made with snapshots, continued without them', () => {
  let server: http.Server;
  let base = '';
  let dir = '';
  let world = '';
  let home = '';
  const saved = { ...process.env };

  const chunk = (delta: unknown, finish: string | null = null) => `data: ${JSON.stringify({
    id: 'gen-1', object: 'chat.completion.chunk', created: 1, model: 'google/gemini-4-neon',
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(finish ? { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } : {}),
  })}\n\n`;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (data) => { body += data; });
      req.on('end', () => {
        const sent = body ? JSON.parse(body) : undefined;
        if (!(sent?.tools ?? []).length) { // a title request
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'no title here', code: 400 } }));
          return;
        }
        const messages: any[] = sent.messages ?? [];
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (messages.at(-1)?.role === 'tool') {
          res.write(chunk({ role: 'assistant', content: 'done' }));
          res.write(chunk({}, 'stop'));
        } else {
          const turn = messages.filter((message) => message.role === 'user').length;
          res.write(chunk({ role: 'assistant', content: null, tool_calls: [{ index: 0, id: `call_${turn}`, type: 'function',
            function: { name: 'write', arguments: JSON.stringify({ filePath: path.join(world, 'README.md'), content: `version ${turn}\n`.repeat(50) }) } }] }));
          res.write(chunk({}, 'tool_calls'));
        }
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as any).port}/v1`;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-opencode-snapshots-'));
    world = path.join(dir, 'world');
    home = path.join(dir, 'home');
    fs.mkdirSync(world, { recursive: true });
    // OpenCode takes snapshots only in a Git checkout.
    execFileSync('git', ['init', '-q'], { cwd: world });
    fs.writeFileSync(path.join(world, 'README.md'), 'a project\n');
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qam', 'init', '--allow-empty'], { cwd: world });
    execFileSync('git', ['add', '-A'], { cwd: world });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'files'], { cwd: world });
    fs.mkdirSync(path.join(home, 'config', 'opencode'), { recursive: true });
    fs.writeFileSync(path.join(home, 'config', 'opencode', 'opencode.json'), JSON.stringify({ provider: { openrouter: { options: { baseURL: base } } } }));
    Object.assign(process.env, {
      KARMAX_OPENCODE_CMD: opencode,
      OPENCODE_MODELS_PATH: FIXTURE,
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      KARMAX_HOME: path.join(dir, 'karmax-home'),
    });
  });
  afterAll(() => {
    server?.close();
    for (const key of ['KARMAX_OPENCODE_CMD', 'OPENCODE_MODELS_PATH', 'OPENCODE_DISABLE_MODELS_FETCH', 'KARMAX_HOME']) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  const cliEnv = () => ({ ...process.env, XDG_DATA_HOME: path.join(home, 'data'), XDG_CONFIG_HOME: path.join(home, 'config'),
    OPENROUTER_API_KEY: 'test-key', OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: { '*': 'allow' }, autoupdate: false }) });
  /** OpenCode's CLI, not blocking this process: the stand-in vendor answers from it. */
  const cli = (args: string[]) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(opencode, args, { cwd: world, env: cliEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', (data) => { stdout += data; });
    child.stderr.on('data', (data) => { stderr += data; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  const exported = async (session: string) => {
    const out = await cli(['export', session]);
    if (out.code !== 0) throw new Error(out.stderr);
    return JSON.parse(out.stdout.slice(out.stdout.indexOf('{')));
  };
  const kinds = (session: any) => session.messages.flatMap((message: any) => message.parts.map((part: any) => part.type));

  it('resumes it under `snapshot: false`, adds no snapshots, and is saved whole', async () => {
    // Before tavya turned them off: OpenCode's own default, snapshots on.
    const run = await cli(['run', '--format', 'json', '-m', MODEL, 'write the notes']);
    const session = /"sessionID":"(ses_[A-Za-z0-9]+)"/.exec(run.stdout)?.[1];
    expect(session, run.stderr).toBeTruthy();
    const made = await exported(session!);
    // Its turn took snapshots (step-start/step-finish hashes). What else an
    // old session holds, in the shapes of pramana#231's export: a `patch`
    // part per step that changed files, and the patches on its user message.
    expect(made.messages.flatMap((message: any) => message.parts).filter((part: any) => part.snapshot).length).toBeGreaterThan(0);
    const assistant = made.messages.find((message: any) => message.info.role === 'assistant');
    const finish = assistant.parts.find((part: any) => part.type === 'step-finish');
    assistant.parts.push({ id: `${finish.id.slice(0, -1)}${finish.id.endsWith('z') ? 'y' : 'z'}`, sessionID: session, messageID: assistant.info.id,
      type: 'patch', hash: finish.snapshot, files: [path.join(world, 'README.md')] });
    const user = made.messages.find((message: any) => message.info.role === 'user');
    user.info.summary = { ...user.info.summary, diffs: [{ file: 'README.md', patch: '@@ -1 +1,50 @@\n-a project\n+version 1\n', additions: 50, deletions: 1, status: 'modified' }] };
    // …brought into a fresh home, as a restored world imports the host's copy.
    home = path.join(dir, 'restored-home');
    fs.mkdirSync(path.join(home, 'config', 'opencode'), { recursive: true });
    fs.writeFileSync(path.join(home, 'config', 'opencode', 'opencode.json'), JSON.stringify({ provider: { openrouter: { options: { baseURL: base } } } }));
    const file = path.join(dir, 'old-session.json');
    fs.writeFileSync(file, JSON.stringify(made, null, 2));
    const imported = await cli(['import', file]);
    expect(imported.code, imported.stderr).toBe(0);
    const before = await exported(session!);
    expect(kinds(before)).toContain('patch');
    expect(before.messages.find((message: any) => message.info.role === 'user').info.summary.diffs).toHaveLength(1);

    // tavya's turn on that session: OpenCode as tavya configures it.
    const result = await new AcpAdapter('opencode').runTurn({
      profile: { id: 'p', name: 'Agent', provider: 'opencode', modelProvider: 'openrouter', model: MODEL, role: 'do' },
      world: { handle: { id: 'w', root: world, branch: 'task', base: 'main' } },
      messages: [{ id: 'm', role: 'user', text: 'write them again', ts: 0 }],
      systemPrompt: 'Be brief.',
      role: 'do',
      session: session!,
      resolvedAuth: { apiKey: 'test-key', configHome: home },
    } as any, { emit() {}, emitActivity() {}, onSession() {} } as any);
    expect(result.output).toContain('done');
    expect(fs.readFileSync(path.join(world, 'README.md'), 'utf8')).toContain('version 2');

    const after = await exported(session!);
    // The old turn is whole, its patches included; the new one wrote none.
    expect(after.messages.slice(0, before.messages.length)).toEqual(before.messages);
    const added = after.messages.slice(before.messages.length);
    expect(added.length).toBeGreaterThan(1);
    expect(added.flatMap((message: any) => message.parts.map((part: any) => part.type))).not.toContain('patch');
    expect(added.flatMap((message: any) => message.parts).filter((part: any) => part.snapshot)).toEqual([]);
    expect(added.filter((message: any) => message.info.summary?.diffs?.length)).toEqual([]);
    // The edit's own diff, which tool cards show, is still there.
    expect(JSON.stringify(added)).toContain('version 2');

    // And the host keeps it, checked, with where it ends.
    const kept = await saveSessionContent('opencode', session!, Buffer.from(JSON.stringify(after, null, 2)));
    expect(kept.lastPoint).toBe(after.messages.at(-1).info.id);
  }, 240_000);
});
