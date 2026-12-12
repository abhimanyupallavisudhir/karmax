import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
    // Agents' platform calls (notify) reach this gateway, as in production.
    vi.stubEnv('KARMAX_GATEWAY_URL', base);
    const session: any = await fetch(`${base}/api/session`).then((r) => r.json());
    headers = { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' };
  }, 60_000);
  afterAll(async () => { await h?.stop(); vi.unstubAllEnvs(); });

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
    return text ? JSON.parse(text) : undefined;
  };

  // #1260 hold, reviewer of task #1335: the main agent calls Agent 1 to run a
  // fit; Agent 1 starts a job and pauses; the main turn ends asking nothing.
  // When the job ends, Agent 1 is queued — no longer waiting — and must run,
  // and its result reach the main agent, before the report could go to Review.
  it("a main turn that asks nothing waits for the agent it called: that agent's result reaches it before Review", async () => {
    const repo = await h.makeRepo('e2e-hold');
    const project = await h.store.createProject('Hold', { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false });
    const task = await call('POST', `/api/projects/${project.id}/tasks`, { title: 'Hold',
      prompt: 'Prepare.\n@write a.txt :: one\n@run git add -A && git commit -q -m work\n'
        // It calls a new agent in (notify's agents: the next agent-N, Agent 1).
        + '@tool notify {"to":[],"agents":[{"provider":"mock","prompt":"@heardlast"}],"message":"Fit it.\\n@namedjob fit :: sleep 4; echo fitted\\n@pause 60 :: last"}\n@incomplete' });
    const view = () => call('GET', `/api/tasks/${task.id}`);
    const byAgentOne = (v: any) => v.messages.filter((m: any) => m.role === 'agent' && m.author === 'agent-1');
    // Sample the task until it reaches Review: it never is there before Agent 1 answered.
    const samples: Array<{ stage: string; answered: number; agentOne?: string }> = [];
    await expect.poll(async () => {
      const v = await view();
      samples.push({ stage: v.stage, answered: byAgentOne(v).length, agentOne: v.participants?.find((p: any) => p.key === 'agent-1')?.state });
      return v.stage;
    }, { timeout: 90_000, interval: 100 }).toBe('review');
    expect(samples.some((sample) => sample.agentOne === 'waiting')).toBe(true);
    expect(samples.filter((sample) => sample.stage === 'review' && sample.answered < 2)).toEqual([]);
    // While Agent 1 waited, or was queued to run with its result, the task held in Do.
    expect(samples.filter((sample) => sample.agentOne === 'waiting' || sample.agentOne === 'queued').every((sample) => sample.stage === 'do')).toBe(true);
    const v = await view();
    const replies = byAgentOne(v);
    expect(replies).toHaveLength(2);
    // Its result went to the main agent, which called it, and the main agent took another turn after it.
    expect(replies[1].text).toContain('heard last: (Resumed: your job has finished.)');
    expect(replies[1].to).toEqual(['agent:do']);
    const answeredAt = v.messages.indexOf(v.messages.find((m: any) => m.id === replies[1].id));
    const mainAfter = v.messages.slice(answeredAt + 1).filter((m: any) => m.role === 'agent' && (m.author ?? 'do') === 'do');
    expect(mainAfter.length).toBeGreaterThan(0);
    await call('POST', `/api/tasks/${task.id}/signal`, { signal: 'cancel' });
  }, 180_000);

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
  // pramana#231 (task #1388): the owner asked the Agent something, then — while
  // it worked on that — sent this exact message to Agent 1. The message reached
  // Agent 1's queue, but the saved view the page reads still said Agent 1 was
  // idle until the Agent's turn ended, so nothing showed it waiting
  // (software-dev-called-agent-shown-v1).
  it('a message to an idle agent while the Agent works shows that agent queued on the page at once', async () => {
    const repo = await h.makeRepo('e2e-called-shown');
    const project = await h.store.createProject('CalledShown', { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false });
    const task = await call('POST', `/api/projects/${project.id}/tasks`, { title: 'Explorer', prompt: 'Prepare.\n@write a.txt :: one' });
    // What the page reads: the saved view, not a live query.
    const page = () => call('GET', `/api/tasks/${task.id}`);
    const state = (v: any, key: string) => v.participants?.find((p: any) => p.key === key)?.state;
    const said = (v: any, key: string) => v.messages.filter((m: any) => m.role === 'agent' && (m.author ?? 'do') === key);
    await expect.poll(async () => (await page()).stage, { timeout: 60_000 }).toBe('review');
    // Agent 1 joins, answers once, and is idle again.
    await call('POST', `/api/tasks/${task.id}/messages`, { text: 'Hello.', to: ['agent:agent-1'], agents: { 'agent-1': { provider: 'mock' } } });
    await expect.poll(async () => { const v = await page(); return said(v, 'agent-1').length > 0 && v.status === 'waiting' && state(v, 'agent-1'); },
      { timeout: 60_000 }).toBe('idle');
    // The Agent works on an earlier question (it takes a while)…
    const quote = '> The BenjaminIndology additions encoded "JUB 4.6.1: Bhagīratha ↔ Dhṛtarāṣṭra" as one Vedic meeting. JUB 4.6.1 actually puts Bhagīratha Aikṣvāka with Baka Dālbhya. Dhṛtarāṣṭra only enters through another text, KS 10.6, where Vaka Dālbhya disputes with him.\n\nInteresting! So this *is* a Vedic placement of Bhagīratha right? Why doesn\'t Bhagiratha appear in the explorer?';
    await call('POST', `/api/tasks/${task.id}/messages`, { text: `${quote}\n@sleep 12000`, to: ['agent:do'] });
    await expect.poll(async () => state(await page(), 'do'), { timeout: 60_000 }).toBe('running');
    // …when the same words go to Agent 1, as the composer sends "@Agent 1 > …".
    await call('POST', `/api/tasks/${task.id}/messages`, { text: `@Agent 1 ${quote}`, to: ['agent:agent-1'] });
    // While the Agent still works, the page lists Agent 1 as called (the
    // "Called — runs when the current turn ends" chip), not idle.
    await expect.poll(async () => { const v = await page(); return [state(v, 'do'), state(v, 'agent-1')]; }, { timeout: 6_000, interval: 100 })
      .toEqual(['running', 'queued']);
    // And it is Agent 1 that answers it, after the Agent's turn.
    await expect.poll(async () => said(await page(), 'agent-1').length, { timeout: 60_000 }).toBe(2);
    const v = await page();
    const asked = v.messages.findIndex((m: any) => m.role === 'user' && m.text.startsWith('@Agent 1 > The BenjaminIndology'));
    expect(v.messages[asked].to).toEqual(['agent:agent-1']);
    expect(v.messages.indexOf(said(v, 'agent-1')[1])).toBeGreaterThan(asked);
    await call('POST', `/api/tasks/${task.id}/signal`, { signal: 'cancel' });
  }, 180_000);
});
