import { describe, expect, it } from 'vitest';
import type { Store } from '../src/store/db.js';
import { FIND_HITS_MAX, HISTORY_ENTRY_MAX, explainHistorySearch, findTaskSteps, ftsQuery, historyStepsBehind, indexTaskHistory, readTaskHistory, scopeToken,
  searchTaskHistory, type Scrubbing } from '../src/store/task-history.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * A task's whole history, searchable (wiki features/history-search): its
 * conversation's messages and its agents' steps, indexed incrementally on
 * demand into an FTS5 table (SQLite) or a GIN-indexed tsvector (PostgreSQL).
 */
const T = Date.UTC(2026, 11, 1, 12);
const none: Scrubbing = { scrub: (text) => text, size: 0 };
const redacting = (...values: string[]): Scrubbing => ({ size: values.length,
  scrub: (text) => values.reduce((out, value) => out.split(value).join('[redacted]'), text) });

type Msg = { id: string; role: 'user' | 'agent' | 'system'; text: string; ts: number; author?: string; authorLabel?: string };

async function fixture(store: Store) {
  await store.claimPersonalOrganization('owner');
  const project = await store.createProject('History');
  const task = async (title = 'Task') => store.createTask({ projectId: project.id, title, workflow: 'software-dev', workflowVersion: '1.27.0',
    createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: title } });
  const say = (taskId: string, messages: Msg[]) => store.saveView(taskId, { taskId, title: 'Task', workflow: 'software-dev',
    stage: 'do', status: 'running', messages, state: {} } as any);
  const step = (taskId: string, ts: number, id: string, fields: Record<string, unknown>) => store.appendEvent({ type: 'agent.activity', taskId, ts,
    payload: { role: 'do', turnId: 'turn-1', attempt: 1, id, kind: 'command', phase: 'completed', title: id, ...fields } });
  return { project, task, say, step };
}

describe.each(storeBackends)('task history index ($name)', ({ name, open }) => {
  // pramana#231: a message its turn never finished is not in the conversation, so it is found as a step.
  it('indexes an interrupted message, which the conversation never had', async () => {
    const store = await open();
    const f = await fixture(store);
    const t = await f.task();
    await f.step(t.id, T, 'turn', { kind: 'turn', phase: 'started', title: 'Agent started working' });
    await store.appendLiveOutput({ taskId: t.id, type: 'agent.output', ts: T + 1_000,
      payload: { text: 'The Kosala kingdom c. 900 BCE', source: 'assistant', role: 'do', turnId: 'turn-1', attempt: 1 } });
    await f.step(t.id, T + 2_000, 'turn', { kind: 'turn', phase: 'failed', title: 'Agent turn failed' });
    await indexTaskHistory(store, t.id, none, { creator: 'user:owner' });
    const { hits } = await searchTaskHistory(store, [{ taskId: t.id }], 'Kosala');
    expect(hits.map((hit) => [hit.kind, hit.who])).toEqual([['step', 'interrupted']]);
    await store.close();
  });

  // The interrupted copy is emptied once its attempt completes the message after all: the conversation has it.
  it('drops an interrupted message its attempt completed after all', async () => {
    const store = await open();
    const f = await fixture(store);
    const t = await f.task();
    const text = 'The Kosala kingdom c. 900 BCE';
    await f.step(t.id, T, 'turn', { kind: 'turn', phase: 'started', title: 'Agent started working' });
    await store.appendLiveOutput({ taskId: t.id, type: 'agent.output', ts: T + 1_000,
      payload: { text, source: 'assistant', role: 'do', turnId: 'turn-1', attempt: 1 } });
    await f.step(t.id, T + 2_000, 'turn', { kind: 'turn', phase: 'failed', title: 'Agent turn failed' });
    await indexTaskHistory(store, t.id, none, { creator: 'user:owner' });
    expect((await searchTaskHistory(store, [{ taskId: t.id }], 'Kosala')).hits.map((hit) => hit.who)).toEqual(['interrupted']);
    await f.step(t.id, T + 3_000, 'msg-1', { kind: 'message', title: text });
    await indexTaskHistory(store, t.id, none, { creator: 'user:owner' });
    const rows = await store.db.prepare("SELECT who, text FROM task_history WHERE taskId = ? AND who = 'interrupted'").all(t.id);
    expect(rows).toEqual([]);
    await store.close();
  });

  it('indexes messages and the latest phase of each step, leaving out replies the conversation already has', async () => {
    const store = await open();
    const f = await fixture(store);
    const t = await f.task();
    await f.say(t.id, [
      { id: 'm0', role: 'user', text: 'Make the flamingo service faster.', ts: T },
      { id: 'a1', role: 'agent', text: 'I profiled the flamingo service; the cache misses.', ts: T + 5_000 },
      { id: 'n2', role: 'system', text: 'Sub-task #4 finished.', ts: T + 6_000, author: 'task:task_child' },
    ]);
    const first = await f.step(t.id, T + 1_000, 'cmd-1', { title: 'npm run profile', phase: 'started' });
    await f.step(t.id, T + 1_500, 'cmd-1', { title: 'npm run profile', phase: 'updated', detail: 'warming up' });
    await f.step(t.id, T + 2_000, 'cmd-1', { title: 'npm run profile', phase: 'completed', detail: 'flamingo p99 812ms' });
    await f.step(t.id, T + 4_000, 'reply', { kind: 'message', title: 'I profiled the flamingo service; the cache misses.' });

    // The reply is indexed as a step too (find's Reasoning box finds the agent's words), but read and search leave it to the conversation.
    expect(await indexTaskHistory(store, t.id, none, { creator: 'user:owner' })).toMatchObject({ steps: 2, messages: 3 });
    const read = await readTaskHistory(store, [{ taskId: t.id }], { last: 10 });
    expect(read.entries.map((e) => [e.ref, e.kind, e.who, e.text])).toEqual([
      ['m:m0', 'message', 'user:owner', 'Make the flamingo service faster.'],
      [`e:${first}`, 'step', 'command', 'npm run profile\nflamingo p99 812ms'],
      ['m:a1', 'message', 'agent', 'I profiled the flamingo service; the cache misses.'],
      ['m:n2', 'message', 'task:task_child', 'Sub-task #4 finished.'],
    ]);
    expect(read.more).toEqual({ before: false, after: false });

    const { hits, total } = await searchTaskHistory(store, [{ taskId: t.id }], 'flamingo');
    expect(total).toBe(3);
    expect(hits.map((hit) => hit.ref).sort()).toEqual([`e:${first}`, 'm:a1', 'm:m0'].sort());
    expect(hits.every((hit) => hit.snippet.includes('«flamingo»'))).toBe(true);
    expect((await searchTaskHistory(store, [{ taskId: t.id }], 'flamingo', { kind: 'step' })).hits.map((hit) => hit.ref)).toEqual([`e:${first}`]);
    // Stemmed, as either tokenizer reads English: "profiling" finds "profile" and "profiled".
    expect((await searchTaskHistory(store, [{ taskId: t.id }], 'profiling')).total).toBe(2);
    expect((await searchTaskHistory(store, [{ taskId: t.id }], '"cache misses" -flamingo')).total).toBe(0);
    expect((await searchTaskHistory(store, [{ taskId: t.id }], 'p99 OR nothingmatches')).hits.map((hit) => hit.ref)).toEqual([`e:${first}`]);
    // Punctuation and operators are words, never a syntax error.
    expect((await searchTaskHistory(store, [{ taskId: t.id }], 'NEAR( "unbalanced * : {who}')).hits).toEqual([]);
    // PostgreSQL's English configuration drops stop words; SQLite's porter tokenizer keeps them.
    expect((await searchTaskHistory(store, [{ taskId: t.id }], 'the')).total).toBe(name === 'PostgreSQL' ? 0 : 2);
    await store.close();
  });

  it('indexes incrementally: only steps past the high-water mark, only messages that changed', async () => {
    const store = await open();
    const f = await fixture(store);
    const t = await f.task();
    await f.say(t.id, [{ id: 'm0', role: 'user', text: 'Start.', ts: T }]);
    for (let i = 0; i < 30; i++) await f.step(t.id, T + i, `s${i}`, { detail: `output ${i}` });
    expect(await indexTaskHistory(store, t.id, none)).toEqual({ steps: 30, messages: 1, removed: 0, rescrubbed: 0 });
    const mark = async () => Number(((await store.db.prepare('SELECT steps FROM task_history_state WHERE taskId = ?').get(t.id)) as { steps: number }).steps);
    const before = await mark();
    expect(before).toBeGreaterThan(0);
    // Nothing new: nothing read again.
    expect(await indexTaskHistory(store, t.id, none)).toEqual({ steps: 0, messages: 0, removed: 0, rescrubbed: 0 });

    // A new step and a step that finished: just those two.
    await f.step(t.id, T + 100, 'late', { phase: 'started', detail: 'begun' });
    await f.step(t.id, T + 101, 's3', { phase: 'completed', detail: 'output 3, finished again' });
    expect(await indexTaskHistory(store, t.id, none)).toMatchObject({ steps: 2, messages: 0 });
    expect(await mark()).toBeGreaterThan(before);
    expect((await searchTaskHistory(store, [{ taskId: t.id }], 'finished')).hits).toHaveLength(1);
    expect(Number(((await store.db.prepare('SELECT COUNT(*) AS n FROM task_history WHERE taskId = ?').get(t.id)) as { n: number }).n)).toBe(32);

    // A message added, one edited, one gone.
    await f.say(t.id, [{ id: 'm0', role: 'user', text: 'Start, edited.', ts: T }, { id: 'u1', role: 'user', text: 'More.', ts: T + 200 }]);
    expect(await indexTaskHistory(store, t.id, none)).toMatchObject({ steps: 0, messages: 2, removed: 0 });
    await f.say(t.id, [{ id: 'u1', role: 'user', text: 'More.', ts: T + 200 }]);
    expect(await indexTaskHistory(store, t.id, none)).toMatchObject({ messages: 0, removed: 1 });
    expect((await searchTaskHistory(store, [{ taskId: t.id }], 'edited')).hits).toEqual([]);
    await store.close();
  });

  it('never keeps a secret: scrubbed before it is stored, and stored rows scrubbed again when the task learns one', async () => {
    const store = await open();
    const f = await fixture(store);
    const t = await f.task();
    await f.say(t.id, [{ id: 'm0', role: 'user', text: 'The key is sk-live-AAAA1111 and the other sk-live-BBBB2222.', ts: T }]);
    await f.step(t.id, T + 1, 'env', { title: 'env', detail: 'TOKEN=sk-live-BBBB2222' });
    await indexTaskHistory(store, t.id, redacting('sk-live-AAAA1111'));
    const text = async () => ((await store.db.prepare('SELECT text FROM task_history WHERE taskId = ? ORDER BY ts').all(t.id)) as { text: string }[]).map((r) => r.text);
    expect(await text()).toEqual(['The key is [redacted] and the other sk-live-BBBB2222.', 'env\nTOKEN=sk-live-BBBB2222']);
    expect((await searchTaskHistory(store, [{ taskId: t.id }], 'AAAA1111')).hits).toEqual([]);
    expect(await indexTaskHistory(store, t.id, redacting('sk-live-AAAA1111', 'sk-live-BBBB2222'))).toMatchObject({ rescrubbed: 2 });
    expect(await text()).toEqual(['The key is [redacted] and the other [redacted].', 'env\nTOKEN=[redacted]']);
    expect((await searchTaskHistory(store, [{ taskId: t.id }], 'BBBB2222')).hits).toEqual([]);
    await store.close();
  });

  it('ranks the best matches first, then the newest', async () => {
    const store = await open();
    const f = await fixture(store);
    const t = await f.task();
    await f.say(t.id, [
      { id: 'a', role: 'user', text: 'otter', ts: T },
      { id: 'b', role: 'user', text: 'otter otter otter, and the otter again', ts: T + 1 },
      { id: 'c', role: 'user', text: 'otter', ts: T + 2 },
      { id: 'd', role: 'user', text: 'beaver', ts: T + 3 },
    ]);
    await indexTaskHistory(store, t.id, none);
    expect((await searchTaskHistory(store, [{ taskId: t.id }], 'otter')).hits.map((hit) => hit.ref)).toEqual(['m:b', 'm:c', 'm:a']);
    expect((await searchTaskHistory(store, [{ taskId: t.id }], 'otter', { limit: 1 }))).toMatchObject({ total: 3, hits: [{ ref: 'm:b' }] });
    await store.close();
  });

  it('reads several tasks, each up to its cut, and never another task', async () => {
    const store = await open();
    const f = await fixture(store);
    const source = await f.task('Source'), fork = await f.task('Fork'), other = await f.task('Other');
    await f.say(source.id, [{ id: 'm0', role: 'user', text: 'heron before the fork', ts: T }, { id: 'u1', role: 'user', text: 'heron after the fork', ts: T + 10 }]);
    await f.say(fork.id, [{ id: 'm0', role: 'user', text: 'heron in the fork', ts: T + 20 }]);
    await f.say(other.id, [{ id: 'm0', role: 'user', text: 'heron elsewhere', ts: T + 5 }]);
    for (const t of [source, fork, other]) await indexTaskHistory(store, t.id, none);
    const scope = [{ taskId: fork.id }, { taskId: source.id, until: T + 5 }];
    const { hits } = await searchTaskHistory(store, scope, 'heron');
    expect(hits.map((hit) => [hit.taskId, hit.ref]).sort()).toEqual([[fork.id, 'm:m0'], [source.id, 'm:m0']].sort());
    expect((await readTaskHistory(store, scope, { last: 10 })).entries.map((e) => e.text)).toEqual(['heron before the fork', 'heron in the fork']);
    expect((await readTaskHistory(store, scope, { around: { taskId: source.id, ref: 'm:u1' } })).found).toBe(false);
    await store.close();
  });

  it('reads around an entry, in a span of time, or the newest, saying whether there is more', async () => {
    const store = await open();
    const f = await fixture(store);
    const t = await f.task();
    await f.say(t.id, Array.from({ length: 20 }, (_, i) => ({ id: `u${i}`, role: 'user' as const, text: `message ${i}`, ts: T + i * 1000 })));
    await indexTaskHistory(store, t.id, none);
    const around = await readTaskHistory(store, [{ taskId: t.id }], { around: { taskId: t.id, ref: 'm:u10' }, before: 2, after: 3 });
    expect(around.entries.map((e) => e.ref)).toEqual(['m:u8', 'm:u9', 'm:u10', 'm:u11', 'm:u12', 'm:u13']);
    expect(around.more).toEqual({ before: true, after: true });
    const edge = await readTaskHistory(store, [{ taskId: t.id }], { around: { taskId: t.id, ref: 'm:u1' }, before: 5, after: 0 });
    expect(edge.entries.map((e) => e.ref)).toEqual(['m:u0', 'm:u1']);
    expect(edge.more).toEqual({ before: false, after: true });
    const span = await readTaskHistory(store, [{ taskId: t.id }], { from: T + 5000, to: T + 9000 });
    expect(span.entries.map((e) => e.ref)).toEqual(['m:u5', 'm:u6', 'm:u7', 'm:u8', 'm:u9']);
    expect(span.more).toEqual({ before: true, after: false });
    const last = await readTaskHistory(store, [{ taskId: t.id }], { last: 3 });
    expect(last.entries.map((e) => e.ref)).toEqual(['m:u17', 'm:u18', 'm:u19']);
    expect(last.more).toEqual({ before: true, after: false });
    await store.close();
  });

  it('keeps a long entry whole up to its bound and stores text no B-tree could hold', async () => {
    const store = await open();
    const f = await fixture(store);
    const t = await f.task();
    const blob = 'Q'.repeat(5_000);
    await f.step(t.id, T, 'dump', { title: 'cat key.pem', detail: `pelican ${blob} ${'word '.repeat(5_000)}` });
    await f.say(t.id, [{ id: 'm0', role: 'user', text: `pelican ${blob}`, ts: T + 1 }]);
    await indexTaskHistory(store, t.id, none);
    const entries = (await readTaskHistory(store, [{ taskId: t.id }], { last: 5 })).entries;
    expect(entries[0]!.text.length).toBeGreaterThan(HISTORY_ENTRY_MAX);
    expect(entries[0]!.text).toMatch(/\[… \d+ more characters not kept in the history index\]$/);
    expect(entries[1]!.text).toBe(`pelican ${blob}`);
    expect((await searchTaskHistory(store, [{ taskId: t.id }], 'pelican')).total).toBe(2);
    await store.close();
  });

  // A fork whose source had a shell step whose output held a NUL byte. PostgreSQL's
  // text refuses U+0000 ("invalid byte sequence for encoding UTF8: 0x00"), so
  // indexing it failed every read and search of the task, and of each fork of it.
  it('reads and searches a task whose message or step holds a NUL byte, keeping it visible as ␀', async () => {
    const store = await open();
    const f = await fixture(store);
    const t = await f.task();
    await f.say(t.id, [{ id: 'm0', role: 'user', text: 'Read the binary\u0000header file.', ts: T }]);
    const nul = await f.step(t.id, T + 1_000, 'cmd-1', { title: 'xxd header.bin', detail: 'magic\u0000\u0000 okapi' });
    await f.step(t.id, T + 2_000, 'cmd-2', { title: 'echo done', detail: 'done' });
    expect(await indexTaskHistory(store, t.id, none)).toMatchObject({ steps: 2, messages: 1 });
    const read = await readTaskHistory(store, [{ taskId: t.id }], { last: 10 });
    expect(read.entries.map((e) => e.text)).toEqual(['Read the binary\u2400header file.', 'xxd header.bin\nmagic\u2400\u2400 okapi', 'echo done\ndone']);
    expect(read.entries.some((e) => e.text.includes('\u0000'))).toBe(false);
    const { hits } = await searchTaskHistory(store, [{ taskId: t.id }], 'okapi');
    expect(hits.map((hit) => hit.ref)).toEqual([`e:${nul}`]);
    expect(hits[0]!.snippet).not.toContain('\u0000');
    // Read around the entry, and whole by its ref.
    expect((await readTaskHistory(store, [{ taskId: t.id }], { around: { taskId: t.id, ref: `e:${nul}` }, before: 1, after: 1 })).entries).toHaveLength(3);
    // A later entry still indexes: the NUL stopped nothing after it.
    await f.step(t.id, T + 3_000, 'cmd-3', { title: 'ls', detail: 'zebra\u0000' });
    expect(await indexTaskHistory(store, t.id, none)).toMatchObject({ steps: 1 });
    expect((await searchTaskHistory(store, [{ taskId: t.id }], 'zebra')).total).toBe(1);
    await store.close();
  });

  it('forgets a step whose events aged out, and keeps the rest', async () => {
    const store = await open();
    const f = await fixture(store);
    const t = await f.task();
    const now = Date.now(), old = now - 91 * 86_400_000;
    const gone = await f.step(t.id, old, 'ancient', { detail: 'osprey long ago' });
    const kept = await f.step(t.id, now - 1_000, 'recent', { detail: 'osprey today' });
    await f.say(t.id, [{ id: 'm0', role: 'user', text: 'Find the osprey.', ts: old }]);
    await indexTaskHistory(store, t.id, none);
    expect((await searchTaskHistory(store, [{ taskId: t.id }], 'osprey')).total).toBe(3);
    await store.retentionSweep(now);
    const refs = (await searchTaskHistory(store, [{ taskId: t.id }], 'osprey')).hits.map((hit) => hit.ref).sort();
    // The conversation is kept for good; steps go with their events.
    expect(refs).toEqual([`e:${kept}`, 'm:m0'].sort());
    expect(refs).not.toContain(`e:${gone}`);
    expect(await indexTaskHistory(store, t.id, none)).toMatchObject({ steps: 0, messages: 0 });
    await store.close();
  });

  it('is deleted with its task', async () => {
    const store = await open();
    const f = await fixture(store);
    const t = await f.task();
    await f.say(t.id, [{ id: 'm0', role: 'user', text: 'Gone soon.', ts: T }]);
    await indexTaskHistory(store, t.id, none);
    await store.deleteTask(t.id);
    for (const table of ['task_history', 'task_history_state'])
      expect(Number(((await store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE taskId = ?`).get(t.id)) as { n: number }).n)).toBe(0);
    await store.close();
  });

  it('answers a task of 20,000 entries from its index', async () => {
    const store = await open();
    const f = await fixture(store);
    const t = await f.task();
    const neighbours = await Promise.all(Array.from({ length: 10 }, () => f.task()));
    const values = (taskId: string, count: number, word: (i: number) => string) => Array.from({ length: count }, (_, i) =>
      [taskId, `e:${i + 1}`, T + i, 'step', 'command', scopeToken(taskId), `npm test run ${i} ${word(i)} output of the suite`, String(i)]);
    const insert = async (rows: unknown[][]) => {
      for (let i = 0; i < rows.length; i += 100) {
        const some = rows.slice(i, i + 100);
        await store.db.prepare(`INSERT INTO task_history (taskId, ref, ts, kind, who, scope, text, digest) VALUES
          ${some.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}`).run(...some.flat());
      }
    };
    // The task's own entries are real steps: its events, indexed from scratch, then incrementally.
    const word = (i: number) => (i % 1000 === 7 ? 'kingfisher' : 'routine');
    for (let i = 0; i < 20_000; i += 200) {
      const some = Array.from({ length: 200 }, (_, k) => i + k);
      await store.db.prepare(`INSERT INTO events (taskId, type, ts, payload) VALUES ${some.map(() => "(?, 'agent.activity', ?, ?)").join(', ')}`)
        .run(...some.flatMap((n) => [t.id, T + n, JSON.stringify({ role: 'do', turnId: 'turn-1', attempt: 1, id: `step-${n}`, kind: 'command',
          phase: 'completed', title: `npm test run ${n}`, detail: `${word(n)} output of the suite` })]));
    }
    let started = performance.now();
    expect(await indexTaskHistory(store, t.id, none)).toMatchObject({ steps: 20_000 });
    const buildMs = performance.now() - started;
    await f.step(t.id, T + 30_000, 'one-more', { detail: 'kingfisher again' });
    started = performance.now();
    expect(await indexTaskHistory(store, t.id, none)).toMatchObject({ steps: 1 });
    const updateMs = performance.now() - started;
    // Other tasks: as many entries again, the rare word as rare there.
    for (const neighbour of neighbours) await insert(values(neighbour.id, 2_000, (i) => (i % 1000 === 7 ? 'kingfisher' : 'chores')));
    if (name === 'PostgreSQL') await store.db.exec('ANALYZE task_history');
    started = performance.now();
    const rare = await searchTaskHistory(store, [{ taskId: t.id }], 'kingfisher');
    const rareMs = performance.now() - started;
    expect(rare.total).toBe(21);
    expect(rare.hits.every((hit) => hit.taskId === t.id)).toBe(true);
    started = performance.now();
    const common = await searchTaskHistory(store, [{ taskId: t.id }], 'suite');
    const commonMs = performance.now() - started;
    expect(common.total).toBe(20_000);
    started = performance.now();
    const around = await readTaskHistory(store, [{ taskId: t.id }], { around: { taskId: t.id, ref: rare.hits[5]!.ref } });
    const aroundMs = performance.now() - started;
    expect(around.entries).toHaveLength(11);
    console.log(`[task-history ${name}] 20k entries: first index ${buildMs.toFixed(0)} ms, next ${updateMs.toFixed(0)} ms, rare ${rareMs.toFixed(0)} ms, common ${commonMs.toFixed(0)} ms, around ${aroundMs.toFixed(0)} ms`);
    expect(updateMs).toBeLessThan(200);
    expect(rareMs).toBeLessThan(500);
    expect(aroundMs).toBeLessThan(200);
    expect(commonMs).toBeLessThan(3_000);
    // The search as it runs: the task's postings, not a scan of every row.
    const plan = await explainHistorySearch(store, [{ taskId: t.id }], 'kingfisher');
    if (name === 'PostgreSQL') {
      expect(plan).toMatch(/Bitmap Index Scan on idx_task_history_search/);
      expect(plan).not.toMatch(/Seq Scan/);
    } else {
      expect(plan).toMatch(/VIRTUAL TABLE INDEX/);
      expect(plan).not.toMatch(/SCAN h\b/);
    }
    await store.close();
  }, 120_000);
});

describe('ftsQuery', () => {
  it('reads a web-search query as FTS5, every term quoted', () => {
    expect(ftsQuery('cache miss')).toBe('("cache" AND "miss")');
    expect(ftsQuery('"cache miss" -flamingo')).toBe('("cache miss" NOT "flamingo")');
    expect(ftsQuery('a OR b')).toBe('("a") OR ("b")');
    expect(ftsQuery('-only')).toBe('');
    expect(ftsQuery('NEAR( "x')).toBe('("NEAR(" AND "x")');
  });
});

// The console's find bar in a conversation's steps (wiki features/conversation-find).
describe.each(storeBackends)('find in steps ($name)', ({ open }) => {
  it('finds text, not words, case-insensitively, in tool calls or the agent\'s words, oldest first, with counts and where each is', async () => {
    const store = await open();
    const f = await fixture(store);
    const t = await f.task();
    await f.step(t.id, T, 'cmd-1', { kind: 'command', title: 'grep Walrus', detail: 'walrus.ts: WALRUS walrus' });
    await f.step(t.id, T + 1_000, 'think-1', { kind: 'reasoning', title: 'The walruses come first' });
    await f.step(t.id, T + 2_000, 'note-1', { kind: 'message', title: 'Next: the walrus tests.' });
    await f.step(t.id, T + 3_000, 'tool-1', { kind: 'tool', title: 'Read seal.ts' });
    await f.say(t.id, [{ id: 'm1', role: 'user', text: 'Walrus please', ts: T }]);
    expect(await historyStepsBehind(store, t.id)).toBe(true);
    await indexTaskHistory(store, t.id, none, { conversation: false });
    expect(await historyStepsBehind(store, t.id)).toBe(false);
    // Only steps: the conversation is the console's to search.
    expect(await store.db.prepare("SELECT count(*) AS n FROM task_history WHERE taskId = ? AND kind = 'message'").get(t.id)).toMatchObject({ n: 0 });
    const tools = await findTaskSteps(store, t.id, 'alru', { words: false, tools: true });
    expect(tools).toEqual({ more: false, hits: [{ seq: expect.any(Number), ts: T, kind: 'command', count: 4, turn: 'turn-1/1', step: 'cmd-1', role: 'do' }] });
    const words = await findTaskSteps(store, t.id, 'WALRUS', { words: true, tools: false });
    expect(words.hits.map((hit) => [hit.kind, hit.step, hit.count])).toEqual([['reasoning', 'think-1', 1], ['message', 'note-1', 1]]);
    expect((await findTaskSteps(store, t.id, 'walrus', { words: true, tools: true })).hits.map((hit) => hit.step)).toEqual(['cmd-1', 'think-1', 'note-1']);
    expect((await findTaskSteps(store, t.id, 'walrus', { words: false, tools: false })).hits).toEqual([]);
    // A query is text: a quote, a percent sign or an underscore is itself.
    await f.step(t.id, T + 4_000, 'cmd-2', { kind: 'command', title: "echo '50%_done'" });
    expect(await historyStepsBehind(store, t.id)).toBe(true);
    await indexTaskHistory(store, t.id, none, { conversation: false });
    expect((await findTaskSteps(store, t.id, "'50%_", { words: false, tools: true })).hits.map((hit) => hit.step)).toEqual(['cmd-2']);
    expect((await findTaskSteps(store, t.id, '5_%', { words: false, tools: true })).hits).toEqual([]);
    // Bounded, saying there are more.
    expect(FIND_HITS_MAX).toBe(1000);
    const two = await findTaskSteps(store, t.id, 'walrus', { words: true, tools: true, limit: 2 });
    expect([two.hits.length, two.more]).toEqual([2, true]);
    await store.close();
  });

  it('reads an index made before the agent\'s notes on the way were kept once more, and search_history leaves them out', async () => {
    const store = await open();
    const f = await fixture(store);
    const t = await f.task();
    await f.step(t.id, T, 'note-1', { kind: 'message', title: 'Looking at the narwhal first.' });
    await f.step(t.id, T + 1_000, 'cmd-1', { kind: 'command', title: 'ls' });
    await indexTaskHistory(store, t.id, none);
    // As an index made by the previous release: past every step, without them.
    await store.db.prepare("DELETE FROM task_history WHERE taskId = ? AND who = 'message'").run(t.id);
    await store.db.prepare('UPDATE task_history_state SET narration = 0 WHERE taskId = ?').run(t.id);
    expect(await historyStepsBehind(store, t.id)).toBe(true);
    expect((await findTaskSteps(store, t.id, 'narwhal', { words: true, tools: false })).hits).toEqual([]);
    await indexTaskHistory(store, t.id, none, { conversation: false });
    expect((await findTaskSteps(store, t.id, 'narwhal', { words: true, tools: false })).hits.map((hit) => hit.step)).toEqual(['note-1']);
    expect(await historyStepsBehind(store, t.id)).toBe(false);
    expect((await searchTaskHistory(store, [{ taskId: t.id }], 'narwhal')).hits).toEqual([]);
    expect((await readTaskHistory(store, [{ taskId: t.id }], { last: 10 })).entries.map((entry) => entry.who)).toEqual(['command']);
    await store.close();
  });
});
