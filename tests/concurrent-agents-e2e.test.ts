import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { bootHarness, type Harness } from './helpers/harness.js';
import { TASK_QUEUE } from '../src/temporal/config.js';
import { newId } from '../src/util/id.js';
import { input, view } from './helpers/pipeline-harness.js';

/**
 * Concurrent agents end to end (wiki planned/concurrent-agents, part E): real
 * Temporal, the real agents' own checkouts (Git worktrees in the task's world,
 * part B) and mock agents. Two agents edit one repository at once, the same
 * file and different ones; the conflict goes back to the agent whose work
 * lands and is resolved there; a file outside Git is shared by both; they
 * talk live; Review waits for the agent still working; and (part C, with
 * root) project data both write is watched by the share guard.
 */
/** Root, a C compiler and fanotify permission events: the share guard can run here. */
const fanotify = (() => {
  if (process.platform !== 'linux' || spawnSync('sudo', ['-n', 'true']).status !== 0) return false;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fanotify-probe-'));
  fs.writeFileSync(path.join(dir, 'p.c'), '#include <sys/fanotify.h>\n#include <fcntl.h>\nint main(void){return fanotify_init(FAN_CLASS_CONTENT,O_RDONLY)<0;}\n');
  const ok = spawnSync('cc', ['-o', `${dir}/p`, `${dir}/p.c`]).status === 0 && spawnSync('sudo', ['-n', `${dir}/p`]).status === 0;
  fs.rmSync(dir, { recursive: true, force: true });
  return ok;
})();

describe('concurrent agents end to end (real Temporal, real checkouts, mock agents)', () => {
  let h: Harness;
  let base: string;
  let headers: Record<string, string>;
  beforeAll(async () => {
    h = await bootHarness('mock');
    base = (await h.startGateway()).url;
    // Agents' platform calls (notify) reach this gateway, as in production.
    vi.stubEnv('KARMAX_GATEWAY_URL', base);
    const session: any = await fetch(`${base}/api/session`).then((r) => r.json());
    headers = { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' };
  }, 60_000);
  afterAll(async () => { await h?.stop(); vi.unstubAllEnvs(); });
  const call = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(`${base}${route}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${route}: ${res.status} ${text}`);
    return text ? JSON.parse(text) : undefined;
  };

  const lines = (fifth: string) => Array.from({ length: 10 }, (_, i) => (i === 4 ? fifth : `line ${i + 1}`)).join('\\n') + '\\n';
  const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const start = (taskId: string, args: Record<string, unknown>) => h.client.workflow.start('softwareDev@1.30.0', {
    taskQueue: TASK_QUEUE, workflowId: taskId, args: [{ ...args, concurrentAgents: true }],
  });
  const agent1 = (v: any) => v.participants?.find((p: any) => p.key === 'agent-1');
  const finish = async (handle: any) => {
    await handle.signal('cancel');
    await handle.result().catch(() => undefined);
  };
  /** A repository with a 10-line shared.txt and an ignored scratch.log. */
  const makeRepo = async (name: string) => {
    const repo = await h.makeRepo(name);
    fs.writeFileSync(path.join(repo, 'shared.txt'), lines('line 5').replace(/\\n/g, '\n'));
    fs.writeFileSync(path.join(repo, '.gitignore'), 'scratch.log\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'shared.txt']);
    return repo;
  };

  it('two agents edit one repository at once: different files merge, the same file goes back to Agent 1, data outside Git is shared, they talk live', async () => {
    // As in production: the flag read when the run starts, the task made through the API.
    expect((await fetch(`${base}/api/settings/feature-flags`, { method: 'PUT', headers,
      body: JSON.stringify({ name: 'concurrent-agents', stage: 'on' }) })).status).toBe(200);
    const repo = await makeRepo('e2e');
    const project = await h.store.createProject('Concurrent', { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false });
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-e2e-data-'));
    const results = path.join(data, 'results.txt');
    // Agent 1's work, and (its instructions) how it resolves a handed-back merge in a later turn.
    const agentWork = [
      'Edit line 5 too, and add agent.txt.',
      '@sleep 3000',
      `@run pwd > ${data}/agent-root; cat ${results} > ${data}/agent-saw; echo agent-1 >> ${results}`,
      `@write shared.txt :: ${lines('agent 5')}`,
      '@write agent.txt :: from agent 1',
      '@write scratch.log :: agent scratch',
      `@tool notify ${JSON.stringify({ to: ['agent:do'], message: 'I changed line 5 of shared.txt too.\n@say main heard Agent 1 live' })}`,
      '@say agent 1 edited line 5',
    ].join('\n');
    const resolve = `@run git rev-parse -q --verify MERGE_HEAD >/dev/null && printf '${lines('main 5 + agent 5')}' > shared.txt; true`;
    // The main agent calls Agent 1 in, works 12 s (hearing it meanwhile), then edits line 5 of shared.txt.
    const task = await call('POST', `/api/projects/${project.id}/tasks`, { title: 'Together', prompt: [
      'Work.',
      `@run pwd > ${data}/main-root; echo main >> ${results}`,
      `@tool notify ${JSON.stringify({ to: [], agents: [{ provider: 'mock', prompt: resolve }], message: agentWork })}`,
      '@sleep 12000',
      `@write shared.txt :: ${lines('main 5')}`,
      '@write main.txt :: from main',
      '@write scratch.log :: main scratch',
    ].join('\n') });
    const read = () => call('GET', `/api/tasks/${task.id}`);

    // Both work at once, each in its own checkout.
    await expect.poll(async () => {
      const v = await read();
      return [v.agentTurn?.state, agent1(v)?.turn?.state];
    }, { timeout: 30_000, interval: 200 }).toEqual(['running', 'running']);
    await expect.poll(() => fs.existsSync(path.join(data, 'agent-root')), { timeout: 20_000 }).toBe(true);
    const root = fs.readFileSync(path.join(data, 'main-root'), 'utf8').trim();
    const own = fs.readFileSync(path.join(data, 'agent-root'), 'utf8').trim();
    expect(own).not.toBe(root);
    expect(git(own, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(`${git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])}-agent-1`);
    // Data outside Git is one copy: Agent 1 read what the main agent wrote there.
    expect(fs.readFileSync(path.join(data, 'agent-saw'), 'utf8')).toBe('main\n');

    // Its work waits for the main agent's turn to end, then conflicts in shared.txt and goes back to it.
    await expect.poll(async () => (await read()).messages.some((m: any) => m.role === 'system' && /conflicts with the task's branch in `([^`]+\/)?shared\.txt`: back to Agent 1/.test(m.text)),
      { timeout: 40_000 }).toBe(true);
    let v = await read();
    const conflict = v.messages.find((m: any) => m.role === 'system' && m.text.includes('back to Agent 1'));
    expect(conflict.to).toEqual(['agent:agent-1']);
    // The checkout never has conflict markers.
    expect(fs.readFileSync(path.join(root, 'shared.txt'), 'utf8')).not.toContain('<<<<<<<');

    // Agent 1 resolves it in its next turn; it lands, and only then Review.
    await expect.poll(async () => (await read()).messages.some((m: any) => /^Agent 1's work landed · \d files$/.test(m.text)),
      { timeout: 40_000 }).toBe(true);
    await expect.poll(async () => (await read()).stage, { timeout: 40_000 }).toBe('review');
    v = await read();
    const shared = fs.readFileSync(path.join(root, 'shared.txt'), 'utf8');
    expect(shared).toContain('main 5 + agent 5');
    expect(shared).not.toContain('<<<<<<<');
    expect(fs.readFileSync(path.join(root, 'main.txt'), 'utf8').trim()).toBe('from main');
    expect(fs.readFileSync(path.join(root, 'agent.txt'), 'utf8').trim()).toBe('from agent 1');
    // Ignored files stay each agent's own: Agent 1's scratch.log never landed.
    expect(fs.readFileSync(path.join(root, 'scratch.log'), 'utf8').trim()).toBe('main scratch');
    expect(fs.readFileSync(path.join(own, 'scratch.log'), 'utf8').trim()).toBe('agent scratch');
    expect(fs.readFileSync(results, 'utf8')).toBe('main\nagent-1\n');
    // The main agent heard Agent 1 live, in the turn it was in; Agent 1's reply went to its caller.
    const mainReplies = v.messages.filter((m: any) => m.role === 'agent' && (m.author ?? 'do') === 'do');
    const told = v.messages.find((m: any) => m.author === 'agent-1' && m.text.includes('I changed line 5'));
    expect(told?.to).toEqual(['agent:do']);
    // (Its first message is its call to Agent 1.)
    expect(mainReplies[0].to).toEqual(['agent:agent-1']);
    // Its one reply: the turn that was running when Agent 1 spoke heard it; no extra turn for it.
    expect(mainReplies.slice(1).map((m: any) => m.text)).toEqual(['main heard Agent 1 live']);
    expect(v.messages.indexOf(told)).toBeLessThan(v.messages.indexOf(mainReplies[1]));
    const answered = v.messages.find((m: any) => m.author === 'agent-1' && m.text.includes('agent 1 edited line 5'));
    expect(answered?.to).toEqual(['agent:do']);
    expect(git(root, ['status', '--porcelain'])).toBe('');
    await call('POST', `/api/tasks/${task.id}/signal`, { signal: 'cancel' });
    fs.rmSync(data, { recursive: true, force: true });
  }, 150_000);

  it('project data written by both agents: the share guard keeps the version overwritten and tells both (part C, needs root)', async (ctx) => {
    if (!fanotify) { console.warn('concurrent-agents-e2e: SKIPPING the share-guard case — no passwordless sudo, C compiler or fanotify here (CI has them).'); ctx.skip(); }
    expect((await fetch(`${base}/api/settings/feature-flags`, { method: 'PUT', headers,
      body: JSON.stringify({ name: 'concurrent-agents', stage: 'on' }) })).status).toBe(200);
    const repo = await makeRepo('guarded');
    const project = await h.store.createProject('Guarded', { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false });
    // Writable project data, projected at data/ in the task's world (not Git).
    const volume = await h.store.createResourceAttachment({ organizationId: project.organizationId!, projectId: project.id, name: 'Data', driver: 'volume@1',
      target: { kind: 'path', path: 'data' }, access: 'write', isolation: 'fork', source: {}, credentialHandles: [], publish: 'review' });
    await h.resources.importFiles(volume.id, [{ path: 'fit.json', data: Buffer.from('base\n') }]);
    const marks = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-e2e-guard-'));
    // Agent 1 overwrites the fit the main agent wrote while both work.
    const agentWork = [
      'Refit.',
      '@sleep 10000',
      `@run pwd > ${marks}/agent-root; echo agent-1 > data/fit.json`,
      '@instructed is shared with the other agents and watched while you work at once',
    ].join('\n');
    const task = await call('POST', `/api/projects/${project.id}/tasks`, { title: 'Fit together', prompt: [
      'Fit.',
      `@tool notify ${JSON.stringify({ to: [], agents: [{ provider: 'mock' }], message: agentWork })}`,
      // Once both work (the guard is on), the main agent writes the fit; Agent 1 overwrites it later.
      '@sleep 6000',
      `@run pwd > ${marks}/main-root; echo main > data/fit.json`,
      '@sleep 8000',
    ].join('\n') });
    const read = () => call('GET', `/api/tasks/${task.id}`);
    await expect.poll(async () => (await read()).messages.find((m: any) => m.id.startsWith('prn-shared'))?.to, { timeout: 60_000 })
      .toEqual(['agent:do', 'agent:agent-1']);
    const v = await read();
    const notice = v.messages.find((m: any) => m.id.startsWith('prn-shared'));
    const shelf = /kept at `([^`]+)`/.exec(notice.text)?.[1];
    // Paths as the agents know them: relative to the world.
    expect(notice.text).toMatch(/^Agent 1 is writing `([^`/]+\/)?data\/fit\.json`, which Agent 0 wrote: Agent 0's version is kept at `\.karmax-injection\/shelf\/[^`]+\/fit\.json`\.$/);
    const root = fs.readFileSync(path.join(marks, 'main-root'), 'utf8').trim();
    // (The world holds the repository's checkout in a folder of its own.)
    const worldRoot = path.dirname(root);
    expect(fs.readFileSync(path.join(root, 'data', 'fit.json'), 'utf8')).toBe('agent-1\n');
    // The main agent's version, kept.
    expect(fs.readFileSync(path.join(worldRoot, shelf!), 'utf8')).toBe('main\n');
    // Agent 1's own tree is its worktree; the data it wrote is the one shared copy.
    expect(fs.readFileSync(path.join(marks, 'agent-root'), 'utf8').trim()).not.toBe(root);
    // Its prompt said the data is watched.
    await expect.poll(async () => (await read()).messages.find((m: any) => m.author === 'agent-1')?.text ?? '', { timeout: 30_000 })
      .toContain('instructed: is shared with the other agents and watched');
    // The guard is off once fewer than two agents work.
    await expect.poll(() => fs.existsSync(path.join(worldRoot, '.karmax-injection/share-guard/pid')),
      { timeout: 40_000 }).toBe(false);
    await call('POST', `/api/tasks/${task.id}/signal`, { signal: 'cancel' });
    fs.rmSync(marks, { recursive: true, force: true });
  }, 150_000);

  it('Review waits for an agent still working, then starts once its work landed', async () => {
    const repo = await makeRepo('review');
    const taskId = newId('task');
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-e2e-review-'));
    const handle = await start(taskId, input({ taskId, repo, title: 'Review after', prompt: `Work.\n@run pwd > ${data}/main-root\n@sleep 4000\n@write main.txt :: from main` }));
    await expect.poll(async () => (await view(handle)).agentTurn?.state, { timeout: 20_000 }).toBe('running');
    await handle.executeUpdate('updateParams', { args: [{ 'agent:agent-1': { provider: 'mock' } }] });
    await handle.signal('followUp', { id: newId('m'), role: 'user', author: 'user:ann', authorLabel: 'Ann', ts: Date.now(), to: ['agent:agent-1'],
      text: 'Slow work.\n@sleep 15000\n@write slow.txt :: from agent 1' });
    await expect.poll(async () => agent1(await view(handle))?.turn?.state, { timeout: 20_000 }).toBe('running');
    // The main agent finished; the task stays in Do while Agent 1 works.
    await expect.poll(async () => (await view(handle)).messages.some((m: any) => m.role === 'agent' && !m.author), { timeout: 20_000 }).toBe(true);
    let v = await view(handle);
    expect(v.stage).toBe('do');
    expect(agent1(v)?.turn?.state).toBe('running');
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect((await view(handle)).stage).toBe('do');
    await expect.poll(async () => (await view(handle)).stage, { timeout: 40_000 }).toBe('review');
    v = await view(handle);
    expect(v.messages.some((m: any) => m.text === "Agent 1's work landed · 1 file")).toBe(true);
    const root = fs.readFileSync(path.join(data, 'main-root'), 'utf8').trim();
    expect(fs.readFileSync(path.join(root, 'slow.txt'), 'utf8').trim()).toBe('from agent 1');
    expect(fs.readFileSync(path.join(root, 'main.txt'), 'utf8').trim()).toBe('from main');
    await finish(handle);
    fs.rmSync(data, { recursive: true, force: true });
  }, 120_000);

  /** A task whose main agent asks for Review while Agent 1 still works, then Agent 1 stops (so-arena#6). */
  const stoppedAfterReviewAsked = async (name: string) => {
    const repo = await makeRepo(name);
    const taskId = newId('task');
    const handle = await start(taskId, input({ taskId, repo, title: 'Agent stops', prompt: 'Work.\n@sleep 3000\n@write main.txt :: from main' }));
    await expect.poll(async () => (await view(handle)).agentTurn?.state, { timeout: 20_000 }).toBe('running');
    await handle.executeUpdate('updateParams', { args: [{ 'agent:agent-1': { provider: 'mock' } }] });
    await handle.signal('followUp', { id: newId('m'), role: 'user', author: 'user:ann', authorLabel: 'Ann', ts: Date.now(), to: ['agent:agent-1'],
      text: 'Slow work.\n@sleep 9000\n@noprogressonce' });
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 30_000 }).toBe('subagent');
    await expect.poll(async () => (await view(handle)).status, { timeout: 40_000 }).toBe('blocked');
    return handle;
  };

  it('an agent that stops after Review was asked holds the task in Do, stopped, with Retry; Confirm cannot land it; Retry runs it again, then Review', async () => {
    const handle = await stoppedAfterReviewAsked('stop-retry');
    let v = await view(handle);
    expect(v.stage).toBe('do');
    expect(v.waitingFor).toMatchObject({ kind: 'human', reason: 'error', participant: 'agent-1' });
    expect(v.error).toMatch(/^Agent 1 stopped: The agent made no progress/);
    expect(agent1(v)?.stopped?.error).toMatch(/made no progress/);
    expect(v.actions.map((a: any) => a.label)).toEqual(expect.arrayContaining(['Retry', 'Review anyway']));
    expect(v.actions.some((a: any) => a.name === 'confirm')).toBe(false);
    // Confirm sent anyway: nothing is in Review, nothing lands.
    await handle.signal('confirm');
    await new Promise((resolve) => setTimeout(resolve, 2000));
    v = await view(handle);
    expect(v.stage).toBe('do');
    expect(v.status).toBe('blocked');
    // Retry: Agent 1 runs again; its Stopped clears at once, and Review follows its work.
    await handle.signal('retry');
    await expect.poll(async () => agent1(await view(handle))?.stopped, { timeout: 20_000 }).toBeUndefined();
    await expect.poll(async () => (await view(handle)).stage, { timeout: 60_000 }).toBe('review');
    v = await view(handle);
    expect(v.error).toBeFalsy();
    expect(v.waitingFor?.participant).toBeUndefined();
    await finish(handle);
  }, 150_000);

  it('Review anyway takes a task held for a stopped agent to Review, as Open PR does', async () => {
    const handle = await stoppedAfterReviewAsked('stop-review');
    await handle.signal('openPr', { userId: 'user:ann' });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 40_000 }).toBe('review');
    const v = await view(handle);
    expect(v.status).not.toBe('blocked');
    expect(v.actions.some((a: any) => a.name === 'confirm')).toBe(true);
    await finish(handle);
  }, 150_000);
});
