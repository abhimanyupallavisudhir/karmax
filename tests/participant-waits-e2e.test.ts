import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootHarness, type Harness } from './helpers/harness.js';

/**
 * End to end over HTTP: a person calls an agent into a task in Review through
 * the API (POST /api/tasks/:id/messages with `agents`); the agent (mock
 * inference, everything else real: Temporal, the git world, durable jobs)
 * starts a job and pauses for it, the task page shows it waiting on its own
 * job while the task stays in Review, and the job's end resumes that agent —
 * not the main one — with its output (software-dev-participant-waits-v1).
 */
describe('a called-in agent pauses on a job end to end (HTTP → API → real Temporal → git world → mock agent)', () => {
  let h: Harness;
  let base: string;
  let headers: Record<string, string>;

  beforeAll(async () => {
    h = await bootHarness('mock');
    base = (await h.startGateway()).url;
    const session: any = await fetch(`${base}/api/session`).then((r) => r.json());
    headers = { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' };
  }, 60_000);
  afterAll(async () => { await h?.stop(); });

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
    return text ? JSON.parse(text) : undefined;
  };

  it('is resumed with its job result in its own session while the task stays in Review', async () => {
    const repo = await h.makeRepo('e2e-agent-wait');
    const project = await h.store.createProject('AgentWait', { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false });
    const task = await call('POST', `/api/projects/${project.id}/tasks`, { title: 'Fit', prompt: 'Prepare.\n@write a.txt :: one' });
    const view = () => call('GET', `/api/tasks/${task.id}`);
    const said = (v: any, key: string) => v.messages.filter((m: any) => m.role === 'agent' && (m.author ?? 'do') === key);
    await expect.poll(async () => (await view()).stage, { timeout: 60_000 }).toBe('review');
    const mainTurns = said(await view(), 'do').length;

    await call('POST', `/api/tasks/${task.id}/messages`, {
      text: 'Run the fit.\n@namedjob fit :: sleep 3; echo fitted\n@pause 30 :: last',
      to: ['agent:agent-1'], agents: { 'agent-1': { provider: 'mock', prompt: '@heardlast' } },
    });
    // The task page shows who waits on what.
    await expect.poll(async () => (await view()).participants?.find((p: any) => p.key === 'agent-1')?.waitingFor?.summary, { timeout: 30_000 })
      .toBe('fit');
    let v = await view();
    expect(v.stage).toBe('review');
    expect(v.participants.find((p: any) => p.key === 'agent-1')).toMatchObject({ label: 'Agent 1', role: 'agent', state: 'waiting',
      waitingFor: { kind: 'job', participant: 'agent-1' } });
    // The job ran in the world, owned by Agent 1.
    const jobId = v.participants.find((p: any) => p.key === 'agent-1').waitingFor.jobs[0];
    expect(jobId).toMatch(/^job-[a-f0-9]{8}$/);

    await expect.poll(async () => said(await view(), 'agent-1').length, { timeout: 60_000 }).toBe(2);
    v = await view();
    expect(said(v, 'agent-1')[1].text).toContain('heard last: (Resumed: your job has finished.)');
    expect(v.messages.some((m: any) => m.to?.[0] === 'agent:agent-1' && m.text.includes('fitted'))).toBe(true);
    expect(said(v, 'do')).toHaveLength(mainTurns);
    expect(v.stage).toBe('review');

    await call('POST', `/api/tasks/${task.id}/signal`, { signal: 'confirm' });
    await expect.poll(async () => (await view()).stage, { timeout: 60_000 }).toBe('done');
  }, 180_000);
});
