import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootHarness, type Harness } from './helpers/harness.js';

/**
 * #1629 (2026-12-20), end to end on real Temporal, activities and gateway with
 * the mock agent: the evidence a person decides on travels with the ask (wiki
 * features/task-status § Evidence on an ask). An agent asking "Approve the
 * home screen?" used to leave its screenshots on a work item, so the person
 * hunted for them under Agent's work.
 */
const view = (handle: any) => handle.query('view') as Promise<any>;
const sha256 = (text: string) => crypto.createHash('sha256').update(text).digest('hex');

describe('an ask carries its evidence (#1629)', () => {
  let h: Harness;
  let gateway: Awaited<ReturnType<Harness['startGateway']>>;
  const previous = { floor: process.env.KARMAX_AGENT_MIN_FREE_MB, load: process.env.KARMAX_AGENT_MAX_LOAD_FACTOR };
  beforeAll(async () => {
    process.env.KARMAX_AGENT_MIN_FREE_MB = '0';
    process.env.KARMAX_AGENT_MAX_LOAD_FACTOR = '0';
    h = await bootHarness('mock', undefined, { apiObjects: true });
    gateway = await h.startGateway();
    process.env.KARMAX_GATEWAY_URL = gateway.internalUrl;
  }, 60_000);
  afterAll(async () => {
    delete process.env.KARMAX_GATEWAY_URL;
    for (const [name, value] of [['KARMAX_AGENT_MIN_FREE_MB', previous.floor], ['KARMAX_AGENT_MAX_LOAD_FACTOR', previous.load]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await gateway?.close();
    await h?.stop();
  });

  async function start(name: string, prompt: string) {
    const repo = await h.makeRepo(name);
    const token = (await h.tokens.mint({
      taskId: `t-${name}`, profileId: 'do', principal: 'user:a',
      ceiling: ['create-task', 'edit-task', 'read-task', 'signal-task', 'review:approve'],
      grantorCaps: ['create-task', 'edit-task', 'read-task', 'signal-task', 'review:approve'],
    })).token;
    const project = await h.store.createProject(`Evidence ${name}`, { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false });
    const task = await h.api.createTask(token, { projectId: project.id, workflow: 'software-dev', prompt, params: { confirm: { layers: [] } } });
    return { task, token, handle: h.client.workflow.getHandle(task.id) };
  }

  /** The agent's message that asks, once the task waits for its answer. */
  async function asked(handle: any, text: string) {
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 30_000 }).toBe('human');
    const message = (await view(handle)).messages.findLast((m: any) => m.role === 'agent' && m.text === text);
    expect(message, JSON.stringify((await view(handle)).messages.map((m: any) => m.text))).toBeTruthy();
    return message;
  }

  it('pause: saved when asked, on its message and its Needs-you item, kept once answered', async () => {
    const run = await start('pause', '@write shots/home.png ::the home screen\n@pause :: input evidence=shots/home.png -- Approve the home screen?');
    const message = await asked(run.handle, 'Approve the home screen?');
    expect(message.attachments).toEqual([{ kind: 'open', label: 'home.png', target: 'shots/home.png', artifact: expect.stringMatching(/^review-/) }]);
    // Saved as it was when asked, as the task's own copy.
    expect(await h.store.getPromotedArtifact(message.attachments[0].artifact)).toMatchObject({
      taskId: run.task.id, name: 'home.png', bytes: 'the home screen'.length, sha256: sha256('the home screen') });
    // Its Needs-you item carries the same evidence.
    const item = (await h.api.listTodos(run.token, run.task.id)).items.find((candidate) => candidate.id === `question:${message.id}`);
    expect(item).toMatchObject({ kind: 'question', attachments: message.attachments });
    await run.handle.signal('followUp', { id: 'answer', role: 'user', ts: Date.now(), text: '@incomplete\n@say Approved, shipping it.' });
    expect((await run.handle.result()).stage).toBe('done');
    // Answered, the question keeps its evidence (its history), and the copy stays.
    const done = await view(run.handle);
    expect(done.messages.find((m: any) => m.id === message.id)?.attachments).toEqual(message.attachments);
    expect(await h.store.getPromotedArtifact(message.attachments[0].artifact)).toBeTruthy();
  });

  it('pause refuses a file that is not there, saying why, and asks nothing', async () => {
    const run = await start('pause-missing', '@incomplete\n@pause :: input evidence=shots/none.png -- Approve it?');
    expect((await run.handle.result()).stage).toBe('done');
    const messages = (await view(run.handle)).messages;
    expect(messages.at(-1).text).toMatch(/could not save shots\/none\.png/);
    expect(messages.some((m: any) => m.text === 'Approve it?' || m.attachments)).toBe(false);
  });

  it('escalate_to_human: the question it says in the conversation carries the evidence', async () => {
    const attachments = JSON.stringify([{ kind: 'open', label: 'Shot', target: 'shots/home.png' }, { kind: 'open', label: 'Live', target: 'https://example.com/home' }]);
    const run = await start('escalate', `@write shots/home.png ::v2\n@tool escalate_to_human {"audience":["@creator"],"message":"Approve the v2 home screen?","attachments":${attachments}}`);
    const message = await asked(run.handle, 'Approve the v2 home screen?');
    expect(message.attachments).toEqual([
      { kind: 'open', label: 'Shot', target: 'shots/home.png', artifact: expect.stringMatching(/^review-/) },
      { kind: 'open', label: 'Live', target: 'https://example.com/home' },
    ]);
    expect(await h.store.getPromotedArtifact(message.attachments[0].artifact)).toMatchObject({ sha256: sha256('v2') });
    const item = (await h.api.listTodos(run.token, run.task.id)).items.find((candidate) => candidate.id === `question:${message.id}`);
    expect(item?.attachments).toEqual(message.attachments);
    await run.handle.signal('cancel');
    await run.handle.result();
  });
});
