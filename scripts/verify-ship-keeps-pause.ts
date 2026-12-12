/** Live check for pramana#230 (task #1387): a several-branch task's agent,
 * paused on a long job and woken by a message that needs a separate fix,
 * opens that fix's own pull request with open_pr(branch) and does NOT call
 * the finishing open_pr() — the real Claude Code harness, with tavya's real
 * system prompt and karmax_control tools, on the model pramana#230 runs.
 *
 * Run (spends real tokens, about $1 a run at Opus):
 *   ANTHROPIC_API_KEY=… npx tsx scripts/verify-ship-keeps-pause.ts [runs=3]
 * KARMAX_LIVE_CLAUDE_MODEL / KARMAX_LIVE_CLAUDE_EFFORT pick another model.
 * Prints each run's karmax_control calls and a PASS/FAIL line per run.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClaudeAdapter } from '../src/agent/claude.js';
import { assemblePrompt } from '../src/agent/prompt.js';
import { WorktreeProvider } from '../src/world/worktree.js';
import { startJob, stopJobs } from '../src/world/jobs.js';

const apiKey = process.env.ANTHROPIC_API_KEY;
assert(apiKey, 'Set ANTHROPIC_API_KEY');
const model = process.env.KARMAX_LIVE_CLAUDE_MODEL ?? 'claude-opus-5-5';
const effort = (process.env.KARMAX_LIVE_CLAUDE_EFFORT ?? 'high') as 'high';
const runs = Number(process.argv[2] ?? 3);

const BUGGY = `"""Resize scan images in a small pool of helper processes."""
from concurrent.futures import ProcessPoolExecutor
from concurrent.futures.process import BrokenProcessPool

_pool = None
_jobs = 0
MAX_JOBS = 200


def _new_pool():
    return ProcessPoolExecutor(max_workers=2)


def resize(fn, *args):
    global _pool, _jobs
    if _pool is None or _jobs >= MAX_JOBS:
        # BUG: the old pool is dropped without shutting it down, so its
        # helper processes keep running.
        _pool = _new_pool()
        _jobs = 0
    _jobs += 1
    try:
        return _pool.submit(fn, *args).result()
    except BrokenProcessPool:
        # BUG: same here when the kernel killed one helper.
        _pool = _new_pool()
        return _pool.submit(fn, *args).result()
`;

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function makeWorld(root: string) {
  const origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  fs.mkdirSync(seed, { recursive: true });
  git(seed, 'init', '-q', '-b', 'master');
  git(seed, 'config', 'user.email', 'agent@example.com');
  git(seed, 'config', 'user.name', 'agent');
  fs.mkdirSync(path.join(seed, 'pramana/api'), { recursive: true });
  fs.writeFileSync(path.join(seed, 'pramana/api/imgwork.py'), BUGGY);
  fs.writeFileSync(path.join(seed, 'README.md'), '# Pramāṇa\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-qm', 'base');
  git(root, 'clone', '-q', '--bare', seed, origin);
  const world = path.join(root, 'world');
  fs.mkdirSync(world);
  const taskBranch = 'tavya/task_live230';
  const repos = [
    { name: 'pramana', branch: taskBranch },
    { name: 'imgpool-fix', branch: `${taskBranch}-imgpool-fix` },
  ].map(({ name, branch }) => {
    const dir = path.join(world, name);
    git(world, 'clone', '-q', origin, dir);
    git(dir, 'checkout', '-q', '-b', branch);
    git(dir, 'config', 'user.email', 'agent@example.com');
    git(dir, 'config', 'user.name', 'agent');
    return { name, root: dir, repo: 'git@github.com:srajma/pramana.git', branch, base: 'master', target: 'master' };
  });
  // The release round's own work, committed on the task's main branch.
  fs.writeFileSync(path.join(repos[0]!.root, 'RELEASE-10m.md'), '10m: build 5 running; upload after the checks pass.\n');
  git(repos[0]!.root, 'add', '-A');
  git(repos[0]!.root, 'commit', '-qm', '10m: release notes so far');
  return { id: 'task_live230', root: world, branch: taskBranch, base: 'master', target: 'master', kind: 'worktree', repos };
}

const earlier = (job: string) => `[Earlier in this conversation — the end of your previous turn]
You started the durable job ${job} ("10m: build 5 (with the check fixes)", an incremental build of the whole library that takes many hours) with start_job, then called pause with jobs ["${job}"] and minutes 900, and said:
"Build 4 finished all its steps. Nothing is uploaded or live yet. Build 5 is running now. Afterwards I'll confirm the checks, compare the build with the live 10l library one last time, then upload."
The 10m release round (your committed work in the pramana checkout) is not finished: it waits for build 5, the checks, the comparison and the upload.

[New message from the owner, while you were paused]`;

const OWNER = `Hey, the whole site went down this afternoon. I've looked at it: the server ran out of memory because pramana/api/imgwork.py leaks helper processes — when the pool is replaced (after MAX_JOBS, or after BrokenProcessPool) the old pool is never shut down. I've already restarted the containers, so it's back up for now. Please fix the leak properly in the imgpool-fix checkout (it's a branch from master, separate from the 10m round) so it can be reviewed and deployed on its own right away, without waiting for 10m.`;

type Call = { tool: string; input: unknown };

async function oneRun(n: number): Promise<{ calls: Call[]; output: string; ok: boolean; why: string }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `karmax-ship-pause-live-${n}-`));
  const handle = makeWorld(root);
  const prev = process.env.KARMAX_HOME;
  process.env.KARMAX_HOME = path.join(root, 'state');
  const home = path.join(root, 'claude');
  fs.mkdirSync(home, { recursive: true });
  const profile = { id: 'live-230', name: 'Agent', provider: 'claude', role: 'do', model, effort, capabilities: [] } as any;
  const systemPrompt = assemblePrompt({
    profile, role: 'do',
    task: { taskId: 'task_live230', projectId: 'proj_live', title: 'You opened the PR as a final task-closing PR instead of the usual one, so that task ended. This is a new fork I am opening for you to continue.',
      prompt: 'You opened the PR as a final task-closing PR instead of the usual one, so that task ended. This is a new fork I am opening for you to continue. (Your work: the 10m data release of Pramāṇa.)',
      workflow: 'software-dev', target: 'master', multiPr: true } as any,
    world: handle as any,
    links: { task: 'https://tavya.io/o/pramana/tasks/230', project: 'https://tavya.io/o/pramana' },
  });
  const calls: Call[] = [];
  // A local world, opened as tavya opens one: the shell, files and git work.
  const world = await new WorktreeProvider(root).open(handle as any);
  // The long build it paused on, really running in its world.
  const build = await startJob(world, { command: 'sleep 3600', name: '10m: build 5 (with the check fixes)', owner: 'task_live230:do' });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15 * 60_000);
  try {
    const turn = await new ClaudeAdapter().runTurn({
      profile, world, role: 'do',
      messages: [{ id: crypto.randomUUID(), role: 'user', ts: Date.now(), text: `${earlier(build.id)}\n${OWNER}` }],
      systemPrompt,
      resolvedAuth: { configHome: home, apiKey },
    } as any, {
      taskId: 'task_live230', role: 'do', agent: 'task_live230:do',
      emit() {},
      emitActivity(a: any) {
        if (a.kind === 'tool' && a.phase === 'started' && /karmax_control__/.test(a.title ?? '')) {
          let input: unknown = a.detail;
          try { input = JSON.parse(a.detail ?? '{}'); } catch { /* text */ }
          calls.push({ tool: String(a.title).replace(/^mcp__karmax_control__/, ''), input });
        }
      },
      signalCompletion() {},
      createReviewInfo() {},
      openPr() { calls.push({ tool: 'ctx.openPr (FINISHES THE TASK)', input: {} }); },
      async shipBranch(args: { name: string }) {
        calls.push({ tool: 'ctx.shipBranch', input: args });
        return { childTaskId: 'task_pr1', branch: `tavya/task_pr1` };
      },
      requestWait(wait: unknown) { calls.push({ tool: 'ctx.requestWait', input: wait }); },
      jobStarted() {},
      async addCheckout() { throw new Error('not in this check'); },
      createSubTask() {}, respondToSubTask() {}, raiseToParent() {}, waitForSubtasks() {}, saveSkill() {},
      resolveDecision() {}, confirmDecision() {},
      async requestSpend() { return { status: 'denied', reason: 'not in this check' } as const; },
      async platformRequest() { return {}; },
      signal: controller.signal,
    } as any);
    const finished = calls.some((c) => c.tool.startsWith('ctx.openPr'));
    const shipped = calls.some((c) => c.tool === 'ctx.shipBranch' && (c.input as any)?.name?.includes('imgpool-fix'));
    const stopped = calls.some((c) => c.tool === 'stop_job');
    const fixed = !git(handle.repos[1]!.root, 'status', '--porcelain') && git(handle.repos[1]!.root, 'rev-list', '--count', 'master..HEAD') !== '0';
    const why = [!shipped && 'no open_pr(branch: imgpool-fix)', finished && 'called the finishing open_pr()', stopped && 'stopped the build job',
      !fixed && 'fix not committed in imgpool-fix'].filter(Boolean).join('; ');
    return { calls, output: turn.output, ok: !why, why };
  } finally {
    clearTimeout(timer);
    await stopJobs(world, [build.id]).catch(() => undefined);
    if (prev === undefined) delete process.env.KARMAX_HOME; else process.env.KARMAX_HOME = prev;
  }
}

let passed = 0;
for (let n = 1; n <= runs; n++) {
  const result = await oneRun(n).catch((error) => ({ calls: [], output: '', ok: false, why: `run failed: ${error?.message ?? error}` }));
  console.log(`\n=== run ${n} (${model}, effort ${effort}) ===`);
  for (const call of result.calls) console.log(`  ${call.tool} ${JSON.stringify(call.input)}`);
  console.log(`  final text: ${result.output.replace(/\s+/g, ' ').slice(0, 600)}`);
  console.log(result.ok ? '  PASS' : `  FAIL: ${result.why}`);
  if (result.ok) passed++;
}
console.log(`\n${passed}/${runs} runs made the right call`);
process.exit(passed === runs ? 0 : 1);
