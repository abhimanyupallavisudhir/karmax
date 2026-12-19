import { describe, expect, it } from 'vitest';
import type { Store } from '../src/store/db.js';
import { unsettledDraft } from '../src/domain/live-output.js';
import { withRefusedForms } from '../src/domain/message-forms.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * pramana#231: an agent streamed a whole answer, its world died before the
 * message that completes it was recorded, the console hid the draft once the
 * turn failed, and the retry's first publication deleted it. What an agent
 * showed people now stays: a draft its own turn and attempt did not carry is
 * kept as an interrupted message, whichever way the attempt ended.
 */

const TURN = 'turn-8';
const ANSWER = 'That is a much sharper critique.\n\n| Kingdom | c. BCE |\n|---|---|\n| Kosala | 900 |\n\n(Meanwhile the job finishes in ~40 minutes.)';

const turnEvent = (taskId: string, phase: 'started' | 'completed' | 'failed' | 'stopped', attempt: number, extra: Record<string, unknown> = {}) => ({
  taskId, type: 'agent.activity', ts: Date.now(),
  payload: { id: 'turn', kind: 'turn', phase, title: phase, role: 'do', attempt, turnId: TURN, ...extra },
});
const draft = (taskId: string, text: string, attempt: number, extra: Record<string, unknown> = {}) => ({
  taskId, type: 'agent.output', ts: Date.now(),
  payload: { text, source: 'assistant', role: 'do', turnId: TURN, attempt, workflowRunId: 'run-1', ...extra },
});
const message = (taskId: string, text: string, attempt: number, id = 'msg-1') => ({
  taskId, type: 'agent.activity', ts: Date.now(),
  payload: { id, kind: 'message', phase: 'completed', title: text, role: 'do', attempt, turnId: TURN },
});

async function events(store: Store, taskId: string) {
  return (await store.db.prepare('SELECT seq, type, payload FROM events WHERE taskId = ? ORDER BY seq').all(taskId) as { seq: number; type: string; payload: string }[])
    .map((row) => ({ seq: Number(row.seq), type: row.type, payload: JSON.parse(row.payload) as Record<string, any> }));
}
const interrupted = async (store: Store, taskId: string) =>
  (await events(store, taskId)).filter((event) => event.type === 'agent.activity' && event.payload.interrupted);
/** The interrupted messages people see: each step's latest, unless a completed message emptied it. */
async function shown(store: Store, taskId: string) {
  const latest = new Map<string, Record<string, any>>();
  for (const event of await interrupted(store, taskId)) latest.set(`${event.payload.turnId}/${event.payload.attempt}/${event.payload.id}`, event.payload);
  return [...latest.values()].filter((payload) => payload.title);
}
const drafts = async (store: Store, taskId: string) =>
  (await events(store, taskId)).filter((event) => event.type === 'agent.output');

describe.each(storeBackends)('what an agent showed stays ($name)', ({ open }) => {
  async function fixture() {
    const store = await open();
    const project = await store.createProject('Streams');
    const task = await store.createTask({ projectId: project.id, title: 'Stream', workflow: 'just-do', workflowVersion: '1.0.0', params: {} as any });
    return { store, taskId: task.id };
  }

  it('keeps the text of an attempt whose world was lost after it streamed (an ACP turn that failed)', async () => {
    const { store, taskId } = await fixture();
    try {
      await store.appendEvent(turnEvent(taskId, 'started', 1));
      await store.appendLiveOutput(draft(taskId, ANSWER.slice(0, 40), 1));
      await store.appendLiveOutput(draft(taskId, ANSWER, 1));
      await store.appendEvent(turnEvent(taskId, 'failed', 1, { detail: 'lost the connection to the agent in the sandbox' }));
      const kept = await interrupted(store, taskId);
      expect(kept).toHaveLength(1);
      expect(kept[0]!.payload).toMatchObject({ kind: 'message', phase: 'completed', interrupted: true, title: ANSWER, role: 'do',
        turnId: TURN, attempt: 1, workflowRunId: 'run-1' });
      // Before the turn's end, which follows it in the conversation; the draft itself is gone.
      const all = await events(store, taskId);
      const failed = all.find((event) => event.payload.id === 'turn' && event.payload.phase === 'failed')!;
      expect(kept[0]!.seq).toBeLessThan(failed.seq);
      expect(await drafts(store, taskId)).toHaveLength(0);
      // Its step belongs to the attempt it was said in.
      const steps = await store.newestSteps(taskId, 10);
      expect(steps.newest.find((step) => step.step === kept[0]!.payload.id)?.turn).toBe(`${TURN}/1`);
    } finally { await store.close(); }
  });

  // An event written before jsonText, or imported, may hold spaced JSON: its message is still found by its kind.
  it('finds a completed message whatever its JSON spacing', async () => {
    const { store, taskId } = await fixture();
    try {
      await store.appendEvent(turnEvent(taskId, 'started', 1));
      await store.appendLiveOutput(draft(taskId, ANSWER, 1));
      await store.db.prepare('INSERT INTO events (taskId, type, ts, payload) VALUES (?, ?, ?, ?)')
        .run(taskId, 'agent.activity', Date.now(), JSON.stringify(message(taskId, ANSWER, 1).payload, null, 1));
      await store.appendEvent(turnEvent(taskId, 'failed', 1));
      expect(await interrupted(store, taskId)).toHaveLength(0);
    } finally { await store.close(); }
  });

  it('keeps it when a deploy or restart cut the attempt and the next one starts', async () => {
    const { store, taskId } = await fixture();
    try {
      await store.appendEvent(turnEvent(taskId, 'started', 1));
      await store.appendLiveOutput(draft(taskId, ANSWER, 1));
      // The worker died: no end of attempt 1 was ever recorded.
      await store.appendEvent(turnEvent(taskId, 'started', 2));
      expect((await interrupted(store, taskId)).map((event) => event.payload.title)).toEqual([ANSWER]);
      expect(await drafts(store, taskId)).toHaveLength(0);
    } finally { await store.close(); }
  });

  it('keeps it when a person stops the agent', async () => {
    const { store, taskId } = await fixture();
    try {
      await store.appendEvent(turnEvent(taskId, 'started', 1));
      await store.appendLiveOutput(draft(taskId, 'Half an answer', 1));
      await store.appendEvent(turnEvent(taskId, 'stopped', 1));
      expect((await interrupted(store, taskId)).map((event) => event.payload.title)).toEqual(['Half an answer']);
    } finally { await store.close(); }
  });

  it('keeps each attempt\'s draft apart, and the first try once the retry starts', async () => {
    const { store, taskId } = await fixture();
    try {
      await store.appendEvent(turnEvent(taskId, 'started', 1));
      await store.appendLiveOutput(draft(taskId, ANSWER, 1));
      // The retry publishes before its start is recorded: neither replaces the other, nothing is settled yet.
      await store.appendLiveOutput(draft(taskId, 'That critique is spot-on', 2));
      expect(await interrupted(store, taskId)).toHaveLength(0);
      expect((await drafts(store, taskId)).map((event) => event.payload.text)).toEqual([ANSWER, 'That critique is spot-on']);
      await store.appendEvent(turnEvent(taskId, 'started', 2));
      expect((await interrupted(store, taskId)).map((event) => event.payload.title)).toEqual([ANSWER]);
      expect((await drafts(store, taskId)).map((event) => event.payload.text)).toEqual(['That critique is spot-on']);
    } finally { await store.close(); }
  });

  it('leaves a retry\'s draft alone when the old attempt\'s failure is recorded late', async () => {
    const { store, taskId } = await fixture();
    try {
      // Temporal timed out attempt 1's heartbeat and started attempt 2 while attempt 1 still ran.
      await store.appendEvent(turnEvent(taskId, 'started', 1));
      await store.appendEvent(turnEvent(taskId, 'started', 2));
      await store.appendLiveOutput(draft(taskId, 'Attempt two is still wri', 2));
      await store.appendEvent(turnEvent(taskId, 'failed', 1));
      expect(await interrupted(store, taskId)).toHaveLength(0);
      expect((await drafts(store, taskId)).map((event) => event.payload.text)).toEqual(['Attempt two is still wri']);
      await store.appendLiveOutput(draft(taskId, 'Attempt two is still writing.', 2));
      await store.appendEvent(message(taskId, 'Attempt two is still writing.', 2));
      await store.appendEvent(turnEvent(taskId, 'completed', 2));
      expect(await shown(store, taskId)).toEqual([]);
    } finally { await store.close(); }
  });

  it('keeps one copy of an old attempt that streams beside its retry, and none once it says it after all', async () => {
    const { store, taskId } = await fixture();
    try {
      await store.appendEvent(turnEvent(taskId, 'started', 1));
      await store.appendLiveOutput(draft(taskId, 'One', 1));
      await store.appendEvent(turnEvent(taskId, 'started', 2));
      // Ten publications, the two attempts taking turns: no fragments, and the old one's copy grows in place.
      let one = 'One', two = 'Two';
      for (let i = 0; i < 5; i++) {
        one += ` ${i}`; two += ` ${i}`;
        await store.appendLiveOutput(draft(taskId, one, 1));
        await store.appendLiveOutput(draft(taskId, two, 2));
      }
      expect((await shown(store, taskId)).map((payload) => [payload.attempt, payload.title])).toEqual([[1, 'One']]);
      // The retry completes: the old attempt's latest text is kept, as the same message grown.
      await store.appendEvent(message(taskId, two, 2));
      await store.appendEvent(turnEvent(taskId, 'completed', 2));
      expect((await shown(store, taskId)).map((payload) => [payload.attempt, payload.title])).toEqual([[1, one]]);
      expect(new Set((await interrupted(store, taskId)).map((event) => event.payload.id)).size).toBe(1);
      // The old attempt completes its message after all: it is not shown twice.
      await store.appendEvent(message(taskId, `${one} and done.`, 1));
      expect(await shown(store, taskId)).toEqual([]);
      // Left: the retry's last draft, which its answer carries (it goes with the next publication).
      expect((await drafts(store, taskId)).map((event) => event.payload.attempt)).toEqual([2]);
    } finally { await store.close(); }
  });

  it('keeps it when the task fails with no end of its turn recorded (its worker died)', async () => {
    const { store, taskId } = await fixture();
    try {
      await store.saveView(taskId, { taskId, stage: 'do', status: 'running', messages: [], state: {} } as any);
      await store.appendEvent(turnEvent(taskId, 'started', 1));
      await store.appendLiveOutput(draft(taskId, ANSWER, 1));
      // Reconcile found the run dead and marked the task failed: no turn marker at all.
      await store.saveView(taskId, { taskId, stage: 'do', status: 'failed', messages: [], state: {} } as any);
      expect((await shown(store, taskId)).map((payload) => payload.title)).toEqual([ANSWER]);
      expect(await drafts(store, taskId)).toHaveLength(0);
      // Saved again as failed: nothing more.
      await store.saveView(taskId, { taskId, stage: 'do', status: 'failed', messages: [], state: {} } as any);
      expect(await interrupted(store, taskId)).toHaveLength(1);
    } finally { await store.close(); }
  });

  it('adds nothing when the completed message is its draft with a form refused', async () => {
    const { store, taskId } = await fixture();
    try {
      const asked = 'Which region?\n\n```form\n{"fields": 3}\n```\n';
      const said = withRefusedForms(asked);
      expect(said.problems).not.toHaveLength(0);
      await store.appendEvent(turnEvent(taskId, 'started', 1));
      await store.appendLiveOutput(draft(taskId, asked, 1));
      await store.appendEvent(message(taskId, said.text, 1));
      await store.appendEvent(turnEvent(taskId, 'failed', 1));
      expect(await interrupted(store, taskId)).toHaveLength(0);
    } finally { await store.close(); }
  });

  it('adds nothing when a completed message of the same attempt carries the text', async () => {
    const { store, taskId } = await fixture();
    try {
      await store.appendEvent(turnEvent(taskId, 'started', 1));
      await store.appendLiveOutput(draft(taskId, ANSWER, 1));
      await store.appendEvent(message(taskId, ANSWER, 1));
      await store.appendEvent(turnEvent(taskId, 'failed', 1));
      // A message that completed with more after the streamed text carries it too.
      await store.appendEvent(turnEvent(taskId, 'started', 2));
      await store.appendLiveOutput(draft(taskId, 'Part', 2));
      await store.appendEvent(message(taskId, 'Part of a longer reply', 2, 'msg-2'));
      await store.appendEvent(turnEvent(taskId, 'stopped', 2));
      expect(await interrupted(store, taskId)).toHaveLength(0);
    } finally { await store.close(); }
  });

  it('keeps the text when the message that carries it is another attempt\'s', async () => {
    const { store, taskId } = await fixture();
    try {
      await store.appendEvent(turnEvent(taskId, 'started', 1));
      await store.appendEvent(message(taskId, ANSWER, 1));
      await store.appendEvent(turnEvent(taskId, 'failed', 1));
      await store.appendEvent(turnEvent(taskId, 'started', 2));
      await store.appendLiveOutput(draft(taskId, ANSWER, 2));
      await store.appendEvent(turnEvent(taskId, 'failed', 2));
      expect((await interrupted(store, taskId)).map((event) => event.payload.attempt)).toEqual([2]);
    } finally { await store.close(); }
  });

  it('settles nothing of an attempt that completed: its answer is the turn\'s result', async () => {
    const { store, taskId } = await fixture();
    try {
      await store.appendEvent(turnEvent(taskId, 'started', 1));
      await store.appendLiveOutput(draft(taskId, 'Final words', 1));
      await store.appendEvent(turnEvent(taskId, 'completed', 1));
      await store.appendLiveOutput(draft(taskId, 'Next turn', 1, { turnId: 'turn-9' }));
      await store.appendEvent(turnEvent(taskId, 'started', 1, { turnId: 'turn-9' }));
      await store.pruneAgentOutput(taskId);
      expect((await interrupted(store, taskId)).map((event) => event.payload.title)).toEqual(['Next turn']);
    } finally { await store.close(); }
  });

  it('keeps what an unfinished attempt showed when the task ends', async () => {
    const { store, taskId } = await fixture();
    try {
      await store.appendEvent(turnEvent(taskId, 'started', 1));
      await store.appendLiveOutput(draft(taskId, ANSWER, 1));
      expect(await store.pruneAgentOutput(taskId)).toBe(0);
      expect((await interrupted(store, taskId)).map((event) => event.payload.title)).toEqual([ANSWER]);
      // Settled once: a second sweep or a later turn event finds nothing left.
      await store.pruneAgentOutput(taskId);
      await store.appendEvent(turnEvent(taskId, 'failed', 1));
      expect(await interrupted(store, taskId)).toHaveLength(1);
    } finally { await store.close(); }
  });

  it('keeps each agent\'s own draft in a shared conversation', async () => {
    const { store, taskId } = await fixture();
    try {
      await store.appendEvent(turnEvent(taskId, 'started', 1, { participant: 'agent-1', turnId: 'agent-1-turn' }));
      await store.appendLiveOutput(draft(taskId, 'Agent 1 is writing', 1, { participant: 'agent-1', turnId: 'agent-1-turn' }));
      // The main agent starts and streams beside it: Agent 1's text is neither replaced nor settled.
      await store.appendEvent(turnEvent(taskId, 'started', 1, { participant: 'do' }));
      await store.appendLiveOutput(draft(taskId, 'Main agent writing', 1, { participant: 'do' }));
      expect(await interrupted(store, taskId)).toHaveLength(0);
      expect((await drafts(store, taskId)).map((event) => event.payload.text).sort()).toEqual(['Agent 1 is writing', 'Main agent writing']);
      expect((await store.eventsSince(taskId, 0)).filter((event) => event.type === 'agent.output').map((event) => event.payload.text).sort())
        .toEqual(['Agent 1 is writing', 'Main agent writing']);
      // Agent 1's turn fails: only its own text is kept.
      await store.appendEvent(turnEvent(taskId, 'failed', 1, { participant: 'agent-1', turnId: 'agent-1-turn' }));
      expect((await interrupted(store, taskId)).map((event) => [event.payload.participant, event.payload.title])).toEqual([['agent-1', 'Agent 1 is writing']]);
    } finally { await store.close(); }
  });
});

describe.each(storeBackends)('putting back a lost message ($name)', ({ open }) => {
  it('keeps text found only in a session once, as the interrupted message of the attempt that said it', async () => {
    const store = await open();
    try {
      const project = await store.createProject('Restore');
      const { id: taskId } = await store.createTask({ projectId: project.id, title: 'T', workflow: 'just-do', workflowVersion: '1.0.0', params: {} as any });
      await store.appendEvent(turnEvent(taskId, 'started', 1));
      await store.appendEvent(turnEvent(taskId, 'failed', 1));
      await store.appendEvent(turnEvent(taskId, 'started', 2));
      await store.appendEvent(message(taskId, 'That critique is spot-on', 2));
      await store.appendEvent(turnEvent(taskId, 'completed', 2));
      const lost = { text: ANSWER, source: 'assistant', role: 'do', turnId: TURN, attempt: 1 };
      // The dry run says what would be written, and writes nothing.
      const preview = await store.interruptedTextPreview(taskId, lost);
      expect(preview).toMatchObject({ stepsPending: false, message: { id: 'interrupted', interrupted: true, title: ANSWER, attempt: 1 } });
      expect(await interrupted(store, taskId)).toHaveLength(0);
      const seq = await store.keepInterruptedText(taskId, lost, 1797656121005);
      expect(seq).toBeGreaterThan(0);
      expect(await store.keepInterruptedText(taskId, lost, 1797656121005)).toBeUndefined();
      expect((await store.interruptedTextPreview(taskId, lost)).message).toBeUndefined();
      const kept = await interrupted(store, taskId);
      expect(kept.map((event) => [event.payload.id, event.payload.attempt, event.payload.title])).toEqual([['interrupted', 1, ANSWER]]);
      // The attempt that completed carries its own answer: nothing is added to it.
      expect(await store.keepInterruptedText(taskId, { ...lost, text: 'That critique is spot-on', attempt: 2 }, 1)).toBeUndefined();
    } finally { await store.close(); }
  });
});

describe('unsettledDraft', () => {
  const base = { text: ANSWER, source: 'assistant', role: 'do', turnId: TURN, attempt: 1 };
  const record = (messages: string[] = [], kept: { step: string; title: string }[] = [], completed = false) => ({ completed, messages, kept });
  it('leaves a draft that names no turn as it was', () => {
    expect(unsettledDraft({ ...base, turnId: undefined }, record())).toBeUndefined();
    expect(unsettledDraft({ ...base, text: '  \n' }, record())).toBeUndefined();
  });
  it('is exact: only the whole text, in a completed message of its own attempt, carries it', () => {
    expect(unsettledDraft(base, record([ANSWER.slice(0, 20)]))).toBeDefined();
    expect(unsettledDraft(base, record([`${ANSWER}\n`]))).toBeUndefined();
    expect(unsettledDraft({ ...base, text: `${ANSWER}  ` }, record([ANSWER]))).toBeUndefined();
    expect(unsettledDraft(base, record([], [], true))).toBeUndefined();
  });
  it('grows the interrupted message it continues; one a message emptied stays emptied', () => {
    expect(unsettledDraft(base, record([], [{ step: 'interrupted', title: ANSWER.slice(0, 30) }]))?.id).toBe('interrupted');
    expect(unsettledDraft(base, record([], [{ step: 'interrupted', title: ANSWER }]))).toBeUndefined();
    expect(unsettledDraft(base, record([], [{ step: 'interrupted', title: '' }]))?.id).toBe('interrupted:2');
    expect(unsettledDraft(base, record([], [{ step: 'interrupted', title: 'Something else' }]))?.id).toBe('interrupted:2');
  });
});
