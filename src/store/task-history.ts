import crypto from 'node:crypto';
import type { Message, TaskView } from '../domain/types.js';
import type { Store } from './db.js';

// A task's whole history, searchable (wiki features/history-search): its
// conversation's messages and its agents' steps, one row each, indexed for
// full-text search. Derived data, kept lazily: a search or read of a task first
// adds what is new since the last one (steps whose latest event is past a
// high-water mark, a conversation whose mark changed), then queries. Nothing
// writes it as the task runs, so a task nobody searches costs nothing.
//
// SQLite: a plain table and an FTS5 table over it (external content, kept by
// triggers). PostgreSQL: the same table with a generated tsvector and a GIN
// index. Either way the task's own token (`scope`) is a term of the document,
// so a search intersects the task's postings with the query's instead of
// filtering every task's matches: a common word costs what one task holds.
// No B-tree holds text: `ref` is bounded (`boundedRef`), and PostgreSQL's
// B-tree refuses keys over ~2.7 KB (see `boundedKey` in agent-steps.ts).

export type HistoryKind = 'message' | 'step';
export interface HistoryEntry { taskId: string; ref: string; ts: number; kind: HistoryKind; who: string; text: string }
export interface HistoryHit { taskId: string; ref: string; ts: number; kind: HistoryKind; who: string; snippet: string }
/** A task whose history is read, up to `until` (a fork's source, up to the fork). */
export interface HistoryTask { taskId: string; until?: number }
export interface Scrubbing { scrub(text: string): string; readonly size: number }

/** Characters of one entry that are kept (and searched); the rest is noted, not stored. */
export const HISTORY_ENTRY_MAX = 16_000;
/** Steps indexed per transaction. */
const STEP_PAGE = 500;
/** Rows per INSERT. */
const INSERT_ROWS = 100;
const SNIPPET_OPEN = '«', SNIPPET_CLOSE = '»';

export const TASK_HISTORY_TABLE_NAMES = ['task_history', 'task_history_state'] as const;

export function taskHistoryTables(dialect: 'sqlite' | 'postgres'): string[] {
  // narration: 1 once its steps were read since the agent's notes on the way were indexed too.
  const state = `CREATE TABLE IF NOT EXISTS task_history_state (
    taskId TEXT PRIMARY KEY, steps INTEGER NOT NULL DEFAULT 0, conversation TEXT, secrets INTEGER NOT NULL DEFAULT 0,
    narration INTEGER NOT NULL DEFAULT 0)`;
  const columns = `taskId TEXT NOT NULL, ref TEXT NOT NULL, ts INTEGER NOT NULL, kind TEXT NOT NULL,
    who TEXT NOT NULL, scope TEXT NOT NULL, text TEXT NOT NULL, digest TEXT NOT NULL`;
  const keys = [
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_task_history_ref ON task_history(taskId, ref)',
    'CREATE INDEX IF NOT EXISTS idx_task_history_ts ON task_history(taskId, ts)',
  ];
  if (dialect === 'postgres') return [
    `CREATE TABLE IF NOT EXISTS task_history (id INTEGER PRIMARY KEY AUTOINCREMENT, ${columns},
      search tsvector GENERATED ALWAYS AS (to_tsvector('simple', scope) || to_tsvector('english', who || ' ' || text)) STORED)`,
    ...keys,
    'CREATE INDEX IF NOT EXISTS idx_task_history_search ON task_history USING GIN (search)',
    state,
  ];
  return [
    `CREATE TABLE IF NOT EXISTS task_history (id INTEGER PRIMARY KEY AUTOINCREMENT, ${columns})`,
    ...keys,
    `CREATE VIRTUAL TABLE IF NOT EXISTS task_history_fts USING fts5(scope, who, text,
      content='task_history', content_rowid='id', tokenize='porter unicode61')`,
    `CREATE TRIGGER IF NOT EXISTS task_history_added AFTER INSERT ON task_history BEGIN
      INSERT INTO task_history_fts (rowid, scope, who, text) VALUES (NEW.id, NEW.scope, NEW.who, NEW.text);
    END`,
    `CREATE TRIGGER IF NOT EXISTS task_history_removed AFTER DELETE ON task_history BEGIN
      INSERT INTO task_history_fts (task_history_fts, rowid, scope, who, text) VALUES ('delete', OLD.id, OLD.scope, OLD.who, OLD.text);
    END`,
    `CREATE TRIGGER IF NOT EXISTS task_history_changed AFTER UPDATE ON task_history BEGIN
      INSERT INTO task_history_fts (task_history_fts, rowid, scope, who, text) VALUES ('delete', OLD.id, OLD.scope, OLD.who, OLD.text);
      INSERT INTO task_history_fts (rowid, scope, who, text) VALUES (NEW.id, NEW.scope, NEW.who, NEW.text);
    END`,
    state,
  ];
}

/** The search term naming a task: one token to either tokenizer. */
export const scopeToken = (taskId: string): string => `x${taskId.toLowerCase().replace(/[^a-z0-9]/g, '')}`;

const digest = (text: string) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 32);
/** A message id is short; one that is not is keyed by its digest. */
const boundedRef = (ref: string) => ref.length <= 200 ? ref : `${ref.slice(0, 2)}sha256:${digest(ref)}`;

/** An entry's text as kept: at most `HISTORY_ENTRY_MAX` characters, saying what was left out. */
export function keptText(text: string): string {
  if (text.length <= HISTORY_ENTRY_MAX) return text;
  return `${text.slice(0, HISTORY_ENTRY_MAX)}\n[… ${text.length - HISTORY_ENTRY_MAX} more characters not kept in the history index]`;
}

type Row = Record<string, unknown>;
interface Pending { ref: string; ts: number; kind: HistoryKind; who: string; text: string; digest: string }
export interface IndexResult { steps: number; messages: number; removed: number; rescrubbed: number }

/**
 * Add what is new of a task's history to the index; `scrub` redacts its
 * secrets before anything is stored. Idempotent and incremental: steps are
 * read only past the stored high-water mark (their latest event's seq, below
 * the events watermark, so a step still being committed is read next time),
 * the conversation only when its mark changed, and a message only when its
 * digest did. When the task's secrets grew since its rows were scrubbed, its
 * rows are scrubbed again.
 */
export async function indexTaskHistory(store: Store, taskId: string, scrubbing: Scrubbing,
  options: { creator?: string; conversation?: boolean } = {}): Promise<IndexResult> {
  const db = store.db;
  const result: IndexResult = { steps: 0, messages: 0, removed: 0, rescrubbed: 0 };
  const state = (await db.prepare('SELECT steps, conversation, secrets, narration FROM task_history_state WHERE taskId = ?').get(taskId)) as
    { steps: number; conversation: string | null; secrets: number; narration: number } | undefined;
  await db.prepare('INSERT INTO task_history_state (taskId) VALUES (?) ON CONFLICT (taskId) DO NOTHING').run(taskId);
  const scope = scopeToken(taskId);
  if (state && scrubbing.size > Number(state.secrets)) result.rescrubbed = await rescrub(store, taskId, scrubbing);
  if (!state || scrubbing.size !== Number(state.secrets))
    await db.prepare('UPDATE task_history_state SET secrets = ? WHERE taskId = ?').run(scrubbing.size, taskId);

  // Steps. A task whose summaries were just counted again is read from the start,
  // as is one indexed before the agent's notes on the way were (they are read again, once).
  let mark = (await store.countStepsIfPending(taskId)) || !Number(state?.narration ?? 0) ? 0 : Number(state?.steps ?? 0);
  const final = await store.eventWatermark();
  for (;;) {
    const steps = (await db.prepare(`SELECT first, last, detail, startedAt FROM agent_steps
      WHERE taskId = ? AND last > ? AND last <= ? ORDER BY last LIMIT ${STEP_PAGE}`).all(taskId, mark, final)) as Row[];
    if (!steps.length) break;
    const seqs = [...new Set(steps.flatMap((s) => [Number(s.last), ...(s.detail == null ? [] : [Number(s.detail)])]))];
    const events = new Map((await store.eventsBySeq(taskId, seqs)).map((event) => [event.seq, event.payload as Row]));
    const entries: Pending[] = [];
    const emptied: string[] = [];
    for (const step of steps) {
      const latest = events.get(Number(step.last));
      if (!latest) continue;
      // An emptied interrupted copy: its attempt completed the message after
      // all, which the conversation has. A row indexed before it was emptied goes.
      if (latest.interrupted && !latest.title) { emptied.push(`e:${Number(step.first)}`); continue; }
      const detail = latest.detail ?? (step.detail == null ? undefined : events.get(Number(step.detail))?.detail);
      const text = [latest.title, detail].filter((part) => typeof part === 'string' && part).join('\n');
      // A message step is what the agent said: its notes on the way (NARRATION), and its replies, which
      // the conversation has too (search and read leave them to it); an interrupted one never reached it.
      const who = latest.bySubagent ? 'subagent' : latest.interrupted ? 'interrupted' : String(latest.kind ?? 'step');
      entries.push({ ref: `e:${Number(step.first)}`, ts: Number(step.startedAt), kind: 'step', who: scrubbing.scrub(who),
        text: keptText(scrubbing.scrub(text)), digest: String(step.last) });
    }
    const next = Number(steps[steps.length - 1]!.last);
    await db.transaction(async () => {
      await db.lock(`task-history:${taskId}`);
      await upsert(store, taskId, scope, entries);
      if (emptied.length) await db.prepare(`DELETE FROM task_history WHERE taskId = ? AND ref IN (${emptied.map(() => '?').join(', ')})`)
        .run(taskId, ...emptied);
      await db.prepare('UPDATE task_history_state SET steps = CASE WHEN steps > ? THEN steps ELSE ? END WHERE taskId = ?').run(next, next, taskId);
    });
    result.steps += entries.length;
    mark = next;
    if (steps.length < STEP_PAGE) break;
  }
  if (!Number(state?.narration ?? 0)) await db.prepare('UPDATE task_history_state SET narration = 1 WHERE taskId = ?').run(taskId);
  if (options.conversation === false) return result;

  // Messages, when the conversation changed.
  const current = await conversationMark(store, taskId);
  if (current !== (state?.conversation ?? null)) {
    const view = await store.taskSnapshotAsync(taskId);
    const listed = conversationMessages(view, options.creator);
    const known = new Map(((await db.prepare("SELECT ref, digest FROM task_history WHERE taskId = ? AND kind = 'message'").all(taskId)) as Row[])
      .map((row) => [String(row.ref), String(row.digest)]));
    const entries: Pending[] = [];
    const seen = new Set<string>();
    for (const { ref, message, who } of listed) {
      if (seen.has(ref)) continue;
      seen.add(ref);
      const sum = digest(`${who}\0${message.ts}\0${message.text ?? ''}`);
      if (known.get(ref) === sum) continue;
      entries.push({ ref, ts: Number(message.ts) || 0, kind: 'message', who: scrubbing.scrub(who),
        text: keptText(scrubbing.scrub(String(message.text ?? ''))), digest: sum });
    }
    const gone = [...known.keys()].filter((ref) => !seen.has(ref));
    await db.transaction(async () => {
      await db.lock(`task-history:${taskId}`);
      await upsert(store, taskId, scope, entries);
      for (let i = 0; i < gone.length; i += 500) {
        const some = gone.slice(i, i + 500);
        await db.prepare(`DELETE FROM task_history WHERE taskId = ? AND ref IN (${some.map(() => '?').join(', ')})`).run(taskId, ...some);
      }
      await db.prepare('UPDATE task_history_state SET conversation = ? WHERE taskId = ?').run(current, taskId);
    });
    result.messages = entries.length;
    result.removed = gone.length;
  }
  return result;
}

/** What changes whenever a task's conversation does: the snapshot it was
 * published from and its size (PostgreSQL reads a stored value's size
 * without reading the value). */
async function conversationMark(store: Store, taskId: string): Promise<string | null> {
  const size = store.db.dialect === 'postgres' ? 'octet_length(conversation)' : 'length(CAST(conversation AS BLOB))';
  const row = (await store.db.prepare(`SELECT conversationRef, ${size} AS bytes FROM tasks WHERE id = ?`).get(taskId)) as Row | undefined;
  if (!row || row.bytes == null) return null;
  return `${row.conversationRef ?? ''}|${Number(row.bytes)}`;
}

/** Who said a message, as an entry names it. */
export function messageWho(message: Message, creator?: string): string {
  if (message.role === 'agent') return !message.author || message.author === 'do' ? 'agent' : `agent:${message.author}`;
  if (message.role === 'system') return message.author ?? 'system';
  return message.authorLabel?.trim() || message.author || creator || 'person';
}

/** The messages of a task's conversation and of its other agents' transcripts. */
function conversationMessages(view: TaskView | undefined, creator?: string): Array<{ ref: string; message: Message; who: string }> {
  if (!view) return [];
  const out = (view.messages ?? []).map((message) => ({ ref: boundedRef(`m:${message.id}`), message, who: messageWho(message, creator) }));
  for (const transcript of view.participants?.length ? [] : view.transcripts ?? []) {
    if (transcript.role === 'do') continue;
    for (const message of transcript.messages ?? [])
      out.push({ ref: boundedRef(`m:${transcript.role}/${message.id}`), message,
        who: message.role === 'agent' ? `agent:${transcript.role}` : messageWho(message, creator) });
  }
  return out;
}

async function upsert(store: Store, taskId: string, scope: string, entries: Pending[]): Promise<void> {
  for (let i = 0; i < entries.length; i += INSERT_ROWS) {
    const some = entries.slice(i, i + INSERT_ROWS);
    await store.db.prepare(`INSERT INTO task_history (taskId, ref, ts, kind, who, scope, text, digest)
      VALUES ${some.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}
      ON CONFLICT (taskId, ref) DO UPDATE SET ts = excluded.ts, kind = excluded.kind, who = excluded.who,
        text = excluded.text, digest = excluded.digest`)
      .run(...some.flatMap((e) => [taskId, e.ref, e.ts, e.kind, e.who, scope, e.text, e.digest]));
  }
}

/** Scrub a task's stored rows again with secrets learned since. */
async function rescrub(store: Store, taskId: string, scrubbing: Scrubbing): Promise<number> {
  let changed = 0;
  for (let after = 0; ;) {
    const rows = (await store.db.prepare('SELECT id, who, text FROM task_history WHERE taskId = ? AND id > ? ORDER BY id LIMIT 500')
      .all(taskId, after)) as Row[];
    if (!rows.length) return changed;
    for (const row of rows) {
      const who = scrubbing.scrub(String(row.who)), text = scrubbing.scrub(String(row.text));
      if (who === row.who && text === row.text) continue;
      await store.db.prepare('UPDATE task_history SET who = ?, text = ? WHERE id = ?').run(who, text, row.id);
      changed++;
    }
    after = Number(rows[rows.length - 1]!.id);
  }
}

/** What search and read leave out: what the agent said, as steps. Its replies are the
 * conversation's messages already; its notes on the way are for find (`findTaskSteps`). */
const SAID_AS_STEP = " AND NOT (h.kind = 'step' AND h.who = 'message')";

/** The rows of these tasks, each up to its cut, as SQL (`h` is task_history). */
function within(tasks: HistoryTask[]): { sql: string; params: unknown[] } {
  const parts = tasks.map((task) => task.until === undefined ? 'h.taskId = ?' : '(h.taskId = ? AND h.ts <= ?)');
  return { sql: `(${parts.join(' OR ')})`, params: tasks.flatMap((task) => task.until === undefined ? [task.taskId] : [task.taskId, task.until]) };
}

/** A web-search style query (words, "phrases", OR, -word) as an FTS5
 * expression; every term quoted, so no input is a syntax error. */
export function ftsQuery(query: string): string {
  const groups: string[][] = [[]];
  const negated: string[][] = [[]];
  for (const match of query.matchAll(/(-?)"([^"]*)"?|(\S+)/g)) {
    const word = match[3];
    if (word && /^or$/i.test(word)) { groups.push([]); negated.push([]); continue; }
    const negative = match[1] === '-' || (word?.startsWith('-') ?? false);
    const text = (match[2] ?? word!.replace(/^-/, '')).replace(/"/g, '');
    if (!/[\p{L}\p{N}]/u.test(text)) continue;
    (negative ? negated : groups)[groups.length - 1]!.push(`"${text}"`);
  }
  return groups.map((positive, index) => positive.length
    ? `(${positive.join(' AND ')}${negated[index]!.map((term) => ` NOT ${term}`).join('')})` : '')
    .filter(Boolean).join(' OR ');
}

/** The statement of a search, and its parameters. PostgreSQL gets the query
 * as constants (no CTE), so it plans with the actual terms: the GIN index for
 * a selective one, whatever is cheaper for a word in most of the task. */
function searchStatement(dialect: 'sqlite' | 'postgres', tasks: HistoryTask[], query: string, kind: HistoryKind | undefined, limit: number) {
  const where = within(tasks);
  const kindSql = `${kind ? ' AND h.kind = ?' : ''}${SAID_AS_STEP}`;
  const kindParams = kind ? [kind] : [];
  if (dialect === 'postgres') {
    const scopes = tasks.map((task) => scopeToken(task.taskId)).join(' | ');
    const matched = `FROM task_history h WHERE numnode(websearch_to_tsquery('english', ?)) > 0
      AND h.search @@ (websearch_to_tsquery('english', ?) && to_tsquery('simple', ?)) AND ${where.sql}${kindSql}`;
    return {
      hits: { sql: `SELECT h.taskId, h.ref, h.ts, h.kind, h.who, h.text, ts_rank(h.search, websearch_to_tsquery('english', ?)) AS rank,
          count(*) OVER () AS total ${matched} ORDER BY rank DESC, h.ts DESC LIMIT ?`,
        params: [query, query, query, scopes, ...where.params, ...kindParams, limit] },
    };
  }
  const expression = ftsQuery(query);
  if (!expression) return undefined;
  const match = `scope : (${tasks.map((task) => `"${scopeToken(task.taskId)}"`).join(' OR ')}) AND {who text} : (${expression})`;
  const matched = `FROM task_history_fts JOIN task_history h ON h.id = task_history_fts.rowid
    WHERE task_history_fts MATCH ? AND ${where.sql}${kindSql}`;
  return {
    hits: { sql: `SELECT h.taskId, h.ref, h.ts, h.kind, h.who, bm25(task_history_fts, 0, 1, 1) AS rank,
        snippet(task_history_fts, 2, '${SNIPPET_OPEN}', '${SNIPPET_CLOSE}', '…', 24) AS snippet
      ${matched} ORDER BY rank, h.ts DESC LIMIT ?`, params: [match, ...where.params, ...kindParams, limit] },
    total: { sql: `SELECT count(*) AS total ${matched}`, params: [match, ...where.params, ...kindParams] },
  };
}

/** The entries matching `query`, best first (rank, then the newest), with a snippet each. */
export async function searchTaskHistory(store: Store, tasks: HistoryTask[], query: string,
  options: { kind?: HistoryKind; limit?: number } = {}): Promise<{ hits: HistoryHit[]; total: number }> {
  if (!tasks.length) return { hits: [], total: 0 };
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 20)));
  const statement = searchStatement(store.db.dialect, tasks, query, options.kind, limit);
  if (!statement) return { hits: [], total: 0 };
  const rows = (await store.db.prepare(statement.hits.sql).all(...statement.hits.params)) as Row[];
  let total = rows.length ? Number(rows[0]!.total) : 0;
  if (statement.total) total = rows.length < limit ? rows.length
    : Number(((await store.db.prepare(statement.total.sql).get(...statement.total.params)) as Row).total);
  // PostgreSQL's headline re-reads the text: only for the hits kept.
  const snippets = store.db.dialect === 'postgres' && rows.length
    ? ((await store.db.prepare(`SELECT ts_headline('english', u.t, websearch_to_tsquery('english', ?),
        'StartSel=${SNIPPET_OPEN}, StopSel=${SNIPPET_CLOSE}, MaxWords=30, MinWords=12, MaxFragments=2, FragmentDelimiter=" … "') AS snippet
        FROM unnest(?::text[]) WITH ORDINALITY AS u(t, n) ORDER BY u.n`).all(query, rows.map((row) => String(row.text)))) as Row[])
      .map((row) => String(row.snippet ?? ''))
    : rows.map((row) => String(row.snippet ?? ''));
  return { total, hits: rows.map((row, index) => ({ taskId: String(row.taskId), ref: String(row.ref),
    ts: Number(row.ts), kind: row.kind as HistoryKind, who: String(row.who), snippet: snippets[index]! })) };
}

/** How the database runs a search, for tests and diagnosis. */
export async function explainHistorySearch(store: Store, tasks: HistoryTask[], query: string): Promise<string> {
  const statement = searchStatement(store.db.dialect, tasks, query, undefined, 20);
  if (!statement) return '';
  const rows = (await store.db.prepare(`${store.db.dialect === 'postgres' ? 'EXPLAIN' : 'EXPLAIN QUERY PLAN'} ${statement.hits.sql}`)
    .all(...statement.hits.params)) as Row[];
  return rows.map((row) => String(row.detail ?? Object.values(row)[0])).join('\n');
}

const entryOf = (row: Row): HistoryEntry & { id: number } => ({ id: Number(row.id), taskId: String(row.taskId), ref: String(row.ref),
  ts: Number(row.ts), kind: row.kind as HistoryKind, who: String(row.who), text: String(row.text) });

export type HistoryWindow =
  | { around: { taskId: string; ref: string }; before?: number; after?: number }
  | { from?: number; to?: number; limit?: number }
  | { last: number };

/** The most entries one read returns. An answer holds about 60,000 characters
 * and shows at least 2,000 of each entry (src/platform/task-history.ts): with
 * 100, as before, `last: 100` answered 200,000 and an agent's tool refused it.
 * Asking for more reads this many, and says there are more. */
export const HISTORY_WINDOW_MAX = 30;

/** Entries of these tasks in time order: around one, in a span of time, or the newest. */
export async function readTaskHistory(store: Store, tasks: HistoryTask[], window: HistoryWindow, kind?: HistoryKind):
  Promise<{ entries: HistoryEntry[]; more: { before: boolean; after: boolean }; found: boolean }> {
  const empty = { entries: [], more: { before: false, after: false } };
  if (!tasks.length) return { ...empty, found: false };
  const where = within(tasks);
  const kinds = `${kind ? ' AND h.kind = ?' : ''}${SAID_AS_STEP}`;
  const base = [...where.params, ...(kind ? [kind] : [])];
  const page = async (condition: string, params: unknown[], order: 'ASC' | 'DESC', count: number) => count <= 0 ? [] :
    ((await store.db.prepare(`SELECT h.id, h.taskId, h.ref, h.ts, h.kind, h.who, h.text FROM task_history h
      WHERE ${where.sql}${kinds} AND ${condition} ORDER BY h.ts ${order}, h.id ${order} LIMIT ?`)
      .all(...base, ...params, count)) as Row[]).map(entryOf);
  const strip = ({ id: _id, ...entry }: HistoryEntry & { id: number }) => entry;
  if ('around' in window) {
    const anchorRow = (await store.db.prepare(`SELECT h.id, h.taskId, h.ref, h.ts, h.kind, h.who, h.text FROM task_history h
      WHERE h.taskId = ? AND h.ref = ? AND ${where.sql}`).get(window.around.taskId, window.around.ref, ...where.params)) as Row | undefined;
    if (!anchorRow) return { ...empty, found: false };
    const anchor = entryOf(anchorRow);
    const side = Math.floor((HISTORY_WINDOW_MAX - 1) / 2);
    const before = clamp(window.before ?? 5, 0, side), after = clamp(window.after ?? 5, 0, side);
    const earlier = await page('(h.ts < ? OR (h.ts = ? AND h.id < ?))', [anchor.ts, anchor.ts, anchor.id], 'DESC', before + 1);
    const later = await page('(h.ts > ? OR (h.ts = ? AND h.id > ?))', [anchor.ts, anchor.ts, anchor.id], 'ASC', after + 1);
    return { found: true, more: { before: earlier.length > before, after: later.length > after },
      entries: [...earlier.slice(0, before).reverse(), anchor, ...later.slice(0, after)].map(strip) };
  }
  if ('last' in window) {
    const count = clamp(window.last, 1, HISTORY_WINDOW_MAX);
    const newest = await page('1 = 1', [], 'DESC', count + 1);
    return { found: true, more: { before: newest.length > count, after: false }, entries: newest.slice(0, count).reverse().map(strip) };
  }
  const limit = clamp(window.limit ?? 20, 1, HISTORY_WINDOW_MAX);
  const from = window.from ?? 0, to = window.to ?? Number.MAX_SAFE_INTEGER;
  const rows = await page('h.ts >= ? AND h.ts <= ?', [from, to], 'ASC', limit + 1);
  const earlier = from > 0 ? await page('h.ts < ?', [from], 'DESC', 1) : [];
  return { found: true, more: { before: earlier.length > 0, after: rows.length > limit }, entries: rows.slice(0, limit).map(strip) };
}

/** One entry, whole. */
export async function historyEntry(store: Store, tasks: HistoryTask[], taskId: string, ref: string): Promise<HistoryEntry | undefined> {
  const where = within(tasks);
  const row = (await store.db.prepare(`SELECT h.id, h.taskId, h.ref, h.ts, h.kind, h.who, h.text FROM task_history h
    WHERE h.taskId = ? AND h.ref = ? AND ${where.sql}`).get(taskId, ref, ...where.params)) as Row | undefined;
  if (!row) return undefined;
  const { id: _id, ...entry } = entryOf(row);
  return entry;
}

/** Forget the steps whose first event was deleted (events age out, wiki features/managed-storage). */
export async function forgetHistorySteps(store: Store, taskId: string, seqs: number[]): Promise<void> {
  for (let i = 0; i < seqs.length; i += 500) {
    const some = seqs.slice(i, i + 500).map((seq) => `e:${seq}`);
    await store.db.prepare(`DELETE FROM task_history WHERE taskId = ? AND ref IN (${some.map(() => '?').join(', ')})`).run(taskId, ...some);
  }
}

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, Math.floor(Number.isFinite(value) ? value : low)));

// ── Find in a conversation's steps (wiki features/conversation-find) ──
// The console finds in a conversation's messages itself; a step's text is
// found here, as a substring (not words: find-as-you-type), in the steps of
// one task, in time order. Only what places a hit is answered, never its text.

/** The steps of these kinds are the agent's words (the Reasoning box); every other is a tool call. */
export const STEP_WORDS = ['reasoning', 'message', 'interrupted'] as const;
/** The most hits one find answers. */
export const FIND_HITS_MAX = 1000;

export interface StepFindHit {
  /** The step's first event: its ref is `e:<seq>`. */
  seq: number; ts: number; kind: string;
  /** How often the query occurs in the step's kept text. */
  count: number;
  /** Its turn (`<turnId>/<attempt>`), item id and who took it, as the step's events name them. */
  turn: string; step: string; role?: string; participant?: string;
}

/** Whether a task's steps are ahead of its index (then `indexTaskHistory` has steps to add). */
export async function historyStepsBehind(store: Store, taskId: string): Promise<boolean> {
  const db = store.db;
  const state = (await db.prepare('SELECT steps, narration FROM task_history_state WHERE taskId = ?').get(taskId)) as
    { steps: number; narration: number } | undefined;
  if (!state || !Number(state.narration)) return true;
  if (await db.prepare('SELECT 1 AS pending FROM agent_steps_pending WHERE taskId = ?').get(taskId)) return true;
  const final = await store.eventWatermark();
  return !!(await db.prepare('SELECT 1 AS newer FROM agent_steps WHERE taskId = ? AND last > ? AND last <= ? LIMIT 1')
    .get(taskId, Number(state.steps), final));
}

/** The steps of `taskId` whose text holds `query` (case-insensitive), oldest first;
 * `words`: the agent's words (STEP_WORDS), `tools`: its tool calls. */
export async function findTaskSteps(store: Store, taskId: string, query: string,
  options: { words: boolean; tools: boolean; limit?: number }): Promise<{ hits: StepFindHit[]; more: boolean }> {
  const needle = query.toLowerCase();
  if (!needle.trim() || (!options.words && !options.tools)) return { hits: [], more: false };
  const limit = Math.max(1, Math.min(FIND_HITS_MAX, Math.floor(options.limit ?? FIND_HITS_MAX)));
  const words = STEP_WORDS.map(() => '?').join(', ');
  const kinds = options.words && options.tools ? '' : ` AND h.who ${options.words ? 'IN' : 'NOT IN'} (${words})`;
  const kindParams = options.words && options.tools ? [] : [...STEP_WORDS];
  const db = store.db;
  const holds = db.dialect === 'postgres' ? 'strpos(lower(h.text), CAST(? AS TEXT)) > 0' : 'instr(lower(h.text), CAST(? AS TEXT)) > 0';
  // Occurrences: what removing every one of them takes off the text's length.
  const count = '(length(lower(h.text)) - length(replace(lower(h.text), CAST(? AS TEXT), \'\'))) / length(CAST(? AS TEXT))';
  const rows = (await db.prepare(`SELECT h.ref, h.ts, h.who, ${count} AS n FROM task_history h
    WHERE h.taskId = ? AND h.kind = 'step'${kinds} AND ${holds} ORDER BY h.ts, h.id LIMIT ?`)
    .all(needle, needle, taskId, ...kindParams, needle, limit + 1)) as Row[];
  const kept = rows.slice(0, limit);
  const firsts = kept.map((row) => Number(String(row.ref).slice(2))).filter(Number.isSafeInteger);
  const steps = new Map<number, Row>();
  for (let i = 0; i < firsts.length; i += 500) {
    const some = firsts.slice(i, i + 500);
    for (const row of (await db.prepare(`SELECT first, turn, step, role, participant FROM agent_steps
      WHERE taskId = ? AND first IN (${some.map(() => '?').join(', ')})`).all(taskId, ...some)) as Row[]) steps.set(Number(row.first), row);
  }
  const hits: StepFindHit[] = [];
  for (const row of kept) {
    const seq = Number(String(row.ref).slice(2));
    const step = steps.get(seq);
    // A step whose events aged out (wiki features/managed-storage) cannot be shown.
    if (!step || !step.turn) continue;
    hits.push({ seq, ts: Number(row.ts), kind: String(row.who), count: Math.max(1, Number(row.n) || 1), turn: String(step.turn), step: String(step.step),
      ...(step.role != null ? { role: String(step.role) } : {}), ...(step.participant != null ? { participant: String(step.participant) } : {}) });
  }
  return { hits, more: rows.length > limit };
}
