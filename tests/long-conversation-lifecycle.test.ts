import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bootHarness, Harness } from './helpers/harness.js';
import { queryLiveView } from '../src/platform/live-view.js';

// tavya-error d12f284100afa330 (2026-12-20), on real Temporal, store and API
// with the mock agent: the CEO task's conversation reached 5.4 MB, and every
// lifecycle move read the run's live view, conversation included, in one
// query answer. gRPC caps that at 4 MB ("Query response too large"), so
// escalate_to_human failed with "the live workflow stage is unavailable (GRPC
// Message too large)". The replacement run it starts carried the conversation
// inline in its start too, past Temporal's 2 MB payload limit.

const PADDING = 'x'.repeat(1_000_000);
const MB = 1024 * 1024;

describe('a task whose conversation is larger than a query may answer', () => {
  let h: Harness;
  let gateway: Awaited<ReturnType<Harness['startGateway']>>;
  // The agent's platform tools reach the API through the gateway, as in production.
  beforeAll(async () => {
    h = await bootHarness('mock');
    gateway = await h.startGateway();
    process.env.KARMAX_GATEWAY_URL = gateway.internalUrl;
  }, 60_000);
  afterAll(async () => {
    delete process.env.KARMAX_GATEWAY_URL;
    await gateway?.close();
    await h?.stop();
  });

  it('escalates, moves and resumes with its whole conversation', async () => {
    const repo = await h.makeRepo('long-conversation');
    const token = (await h.tokens.mintPrincipal('user:a', ['*'], undefined, undefined, 'org_personal')).token;
    const project = await h.store.createProject('Long conversation', { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false });
    const task = await h.api.createTask(token, { projectId: project.id, workflow: 'software-dev',
      prompt: '@pause :: input -- Shall I start?', params: { confirm: { layers: [] } } });
    const handle = () => h.client.workflow.getHandle(task.id);
    const live = () => queryLiveView(handle());
    const asked = async () => expect.poll(async () => {
      const view = await live().catch(() => undefined);
      return view?.stage === 'do' && view.waitingFor?.kind === 'human' && !view.agentTurn && !!view.conversationRef;
    }, { timeout: 60_000, interval: 100 }).toBe(true);
    await asked();
    // Six follow-ups of 1 MB each, every one answered: a 6 MB conversation (over 5 MiB).
    for (let i = 1; i <= 6; i++) {
      await handle().signal('followUp', { id: `big-${i}`, role: 'user', ts: Date.now(),
        text: `@say Read part ${i}.\n@pause :: input -- Next part?\n${PADDING}` });
      await expect.poll(async () => (await h.store.taskSnapshotAsync(task.id))?.messages
        .some((m) => m.role === 'agent' && m.text === `Read part ${i}.`), { timeout: 60_000, interval: 100 }).toBe(true);
      await asked();
    }
    const stored = (await h.store.taskSnapshotAsync(task.id))!;
    const count = stored.messages.length;
    expect(JSON.stringify(stored.messages).length).toBeGreaterThan(5 * MB);
    // The whole view no longer fits one query answer: what every lifecycle move used to read.
    await expect(handle().query('view')).rejects.toThrow(/too large|larger than max|RESOURCE_EXHAUSTED/i);
    // The live view without it does, naming the publication that holds it.
    const lifecycle = await live();
    expect(lifecycle.messages).toBeUndefined();
    expect((await h.store.conversationSnapshot(task.id, lifecycle.conversationRef!))!.messages).toHaveLength(count);
    // A live read of the task: its lifecycle from the run, its conversation from the store.
    const read = (await h.api.getTaskView(token, task.id, { live: true }))!;
    expect(read.waitingFor?.kind).toBe('human');
    expect(read.messages).toHaveLength(count);

    // Mid-turn, the agent asks a person (escalate_to_human), as the CEO task did.
    const question = 'Which of the six parts should I publish first?';
    const { runId: before } = await handle().describe();
    await handle().signal('followUp', { id: 'escalate', role: 'user', ts: Date.now(),
      text: `@tool escalate_to_human ${JSON.stringify({ audience: ['user:a'], message: question })}` });
    // A replacement run holds the task for the person, its whole conversation loaded.
    const replacement = async (previous: string) => {
      let runId = '';
      await expect.poll(async () => {
        runId = (await handle().describe()).runId;
        const view = await live().catch(() => undefined);
        return runId !== previous && view?.waitingFor?.kind === 'human' && !!view.conversationRef;
      }, { timeout: 60_000, interval: 100 }).toBe(true);
      const history = await h.client.workflow.getHandle(task.id, runId).fetchHistory();
      const input = history.events![0]!.workflowExecutionStartedEventAttributes!.input!.payloads![0]!.data!;
      // Its conversation came by reference, not inline in its start.
      expect(input.length).toBeLessThan(MB);
      // (A run whose history passed its bound continued as new, passing it on the same way.)
      const recovery = JSON.parse(Buffer.from(input).toString()).recovery;
      expect(recovery.messages).toEqual([]);
      expect(recovery.conversation ?? recovery.continued?.conversation).toMatch(/^lifecycle-|:\d+$/);
      return { runId, conversation: (await h.store.conversationSnapshot(task.id, (await live()).conversationRef!))! };
    };
    const escalated = await replacement(before);
    expect((await live()).waitingFor).toMatchObject({ kind: 'human', audience: ['user:a'], detail: question });
    expect(escalated.conversation.messages.map((m) => m.id)).toEqual([...stored.messages.map((m) => m.id), 'escalate', expect.any(String)]);
    expect(escalated.conversation.messages.at(-1)).toMatchObject({ role: 'agent', text: question, asks: true });
    expect((await h.store.taskSnapshotAsync(task.id))!.messages).toHaveLength(count + 2);

    // The person answers; the run builds on the loaded conversation (a delta,
    // not a 6 MB publication) and the agent's turn hears all of it.
    await handle().signal('followUp', { id: 'answer', role: 'user', ts: Date.now(), text: '@heard\n@pause :: input -- Done?' });
    await expect.poll(async () => (await h.store.taskSnapshotAsync(task.id))?.messages
      .find((m) => m.role === 'agent' && m.text.includes('user: @say Read part 6.'))?.text ?? '',
    { timeout: 60_000, interval: 100 }).toContain(`agent: ${question}`);
    await asked();
    const answered = (await h.store.taskSnapshotAsync(task.id))!;
    expect(answered.messages.length).toBeGreaterThan(count + 2);

    // A person's stage moves read and carry the conversation the same way:
    // Done keeps its checkpoint without a copy of it…
    const done = await h.api.moveTaskStage(token, task.id, 'done');
    expect(done.status).toBe('done');
    const record = (await h.store.taskMetadataAsync(task.id))!;
    expect(JSON.stringify(record.lastView).length).toBeLessThan(MB);
    expect((await h.store.taskSnapshotAsync(task.id))!.messages.map((m) => m.id)).toEqual(answered.messages.map((m) => m.id));
    // …and reopening it starts a run from the task's whole conversation.
    const reopened = await h.api.moveTaskStage(token, task.id, 'do');
    expect(reopened.status).not.toBe('done');
    const held = await replacement(escalated.runId);
    // (It goes on working from there: what it adds comes after.)
    expect(held.conversation.messages.slice(0, answered.messages.length).map((m) => m.id)).toEqual(answered.messages.map((m) => m.id));
    await handle().signal('cancel').catch(() => undefined);
  }, 300_000);
});
