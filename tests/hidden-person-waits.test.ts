import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootHarness, type Harness } from './helpers/harness.js';

/**
 * #1800 (2026-12-27): tasks that waited on a person who never saw them in For
 * you. End to end on real Temporal, activities and the gateway, with scripted
 * mock agents:
 *
 * - admin-docs #12: the agent asked the owner in prose ("finish signup … and
 *   let me know") and paused seven days on a timer. Such a pause is made an
 *   ask with the same deadline.
 * - tavya #1687: its agent Responder passed the main agent's question on to the
 *   owner with `escalate`; that posted a mention, and the Responder's reply
 *   then closed the question (ask-27), so nobody had it. The question now goes
 *   to the people named, still the main agent's, with its form.
 * (A question its working creator agent never answers: tests/ask-creator-chain.test.ts.)
 */
const view = (handle: any) => handle.query('view') as Promise<any>;

describe('a task waiting on a person always reaches them (#1800)', () => {
  let h: Harness;
  let gateway: Awaited<ReturnType<Harness['startGateway']>>;
  let organizationId: string;
  const previous = { floor: process.env.KARMAX_AGENT_MIN_FREE_MB, load: process.env.KARMAX_AGENT_MAX_LOAD_FACTOR };
  beforeAll(async () => {
    process.env.KARMAX_AGENT_MIN_FREE_MB = '0';
    process.env.KARMAX_AGENT_MAX_LOAD_FACTOR = '0';
    h = await bootHarness('mock', undefined, { apiObjects: true });
    gateway = await h.startGateway();
    process.env.KARMAX_GATEWAY_URL = gateway.internalUrl;
    organizationId = 'org_personal';
    await h.store.setOrganizationMembership(organizationId, 'b', 'member');
  }, 60_000);
  afterAll(async () => {
    delete process.env.KARMAX_GATEWAY_URL;
    for (const [name, value] of [['KARMAX_AGENT_MIN_FREE_MB', previous.floor], ['KARMAX_AGENT_MAX_LOAD_FACTOR', previous.load]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await gateway?.close();
    await h?.stop();
  });

  async function start(name: string, prompt: string, params: Record<string, unknown> = {}) {
    const repo = await h.makeRepo(name);
    const caps = ['create-task', 'edit-task', 'read-task', 'signal-task', 'review:approve'] as any;
    const token = (await h.tokens.mint({ taskId: `t-${name}`, profileId: 'do', principal: 'user:a', ceiling: caps, grantorCaps: caps })).token;
    const project = await h.store.createProject(`Waits ${name}`, { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false });
    const task = await h.api.createTask(token, { projectId: project.id, workflow: 'software-dev', prompt, params: { confirm: { layers: [] }, ...params } });
    return { task, token, project, handle: h.client.workflow.getHandle(task.id) };
  }
  const forYou = async (userId: string, taskId: string) => (await h.store.attentionAsks(userId, organizationId)).get(taskId)?.kinds ?? [];

  it('a timed pause whose reply asks the person becomes an ask with that deadline: in their For you, the agent told', async () => {
    const run = await start('prose-ask', '@say I rechecked the signup. You can also finish signup in the open tab and let me know when you are signed in.\n@pause 10080');
    try {
      await expect.poll(async () => (await view(run.handle)).waitingFor?.kind, { timeout: 30_000 }).toBe('human');
      const v = await view(run.handle);
      // The same deadline: the agent carries on after its seven days, answered or not.
      expect(v.waitingFor.until).toBeGreaterThan(Date.now() + 10_000 * 60_000);
      const asked = v.messages.findLast((m: any) => m.role === 'agent');
      expect(asked).toMatchObject({ asks: true });
      expect(asked.text).toContain('let me know');
      expect((await h.store.eventsOfType(run.task.id, 'turn.result')).at(-1)?.payload?.proseAsk).toMatch(/let me know/);
      await expect.poll(async () => (await forYou('a', run.task.id)).length, { timeout: 10_000 }).toBeGreaterThan(0);
      // Its Needs-you item is the question, open.
      const items = (await h.api.listTodos(run.token, run.task.id)).items;
      expect(items.find((item) => item.id === `question:${asked.id}`)).toMatchObject({ kind: 'question', done: false });
      // The person answers: the agent reads why its reply became a question, and how to take it back.
      await run.handle.signal('followUp', { id: 'answer', role: 'user', ts: Date.now(), text: 'Signed in.\n@heardlast\n@pause 30' });
      await expect.poll(async () => (await view(run.handle)).messages.filter((m: any) => m.role === 'agent').length, { timeout: 30_000 }).toBeGreaterThan(v.messages.filter((m: any) => m.role === 'agent').length);
      const heard = (await view(run.handle)).messages.findLast((m: any) => m.role === 'agent').text;
      expect(heard).toContain('asked it for you as your question');
      expect(heard).toContain('withdraw_ask');
    } finally {
      await run.handle.signal('cancel').catch(() => undefined);
    }
  }, 120_000);

  it('a timed pause whose reply asks nothing stays a timer, out of For you', async () => {
    const run = await start('prose-no-ask', '@say Nothing changed, and nothing needs you. I will check again in 30 minutes.\n@pause 30');
    try {
      await expect.poll(async () => (await view(run.handle)).waitingFor?.kind, { timeout: 30_000 }).toBe('timer');
      expect((await view(run.handle)).messages.findLast((m: any) => m.role === 'agent')?.asks).toBeUndefined();
      expect(await forYou('a', run.task.id)).toEqual([]);
    } finally {
      await run.handle.signal('cancel').catch(() => undefined);
    }
  }, 120_000);

  it("the Responder's escalate passes the main agent's question on to the people it names; its reply closes nothing", async () => {
    const run = await start('responder-escalates', '@pause :: input -- Part 2 needs your OK before I build it.', {
      responder: { kind: 'agent', provider: 'mock',
        prompt: '@tool escalate {"to":["user:b"],"note":"Bea decides designs: I recommend Approve."}\n@say I have passed it on to Bea.' },
    });
    try {
      await expect.poll(async () => (await view(run.handle)).waitingFor, { timeout: 45_000 })
        .toMatchObject({ kind: 'human', audience: ['user:b'] });
      const v = await view(run.handle);
      // Still the main agent's question, and open: the Responder's reply was not delivered to it as an answer.
      const question = v.messages.find((m: any) => m.role === 'agent' && (m.author ?? 'do') === 'do' && m.text.includes('Part 2 needs your OK'));
      expect(question).toMatchObject({ asks: true });
      const reply = v.messages.find((m: any) => m.author === 'responder' && m.text === 'I have passed it on to Bea.');
      expect(reply?.to ?? []).not.toContain('agent:do');
      const items = (await h.api.listTodos(run.token, run.task.id)).items;
      expect(items.find((item) => item.id === `question:${question.id}`)).toMatchObject({ kind: 'question', done: false });
      // Bea has it in For you.
      await expect.poll(async () => (await forYou('b', run.task.id)).length, { timeout: 10_000 }).toBeGreaterThan(0);
      // Her answer reaches the main agent.
      await run.handle.signal('followUp', { id: 'bea', role: 'user', author: 'user:b', ts: Date.now(), text: 'Approve\n@incomplete\n@say Building it.' });
      await expect.poll(async () => (await view(run.handle)).messages.some((m: any) => m.role === 'agent' && m.text.includes('Building it.')), { timeout: 30_000 }).toBe(true);
    } finally {
      await run.handle.signal('cancel').catch(() => undefined);
    }
  }, 150_000);
});
