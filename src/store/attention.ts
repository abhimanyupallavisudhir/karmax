import type { SqlDatabase } from './sql.js';
import { conversationalTask, isCause, verdictOf, type Cause, type JudgedBy, type Judgment, type Touch, type TouchKind } from '../domain/attention.js';

// People's attention (wiki features/attention): one row per touch, written as
// its events are recorded (src/platform/attention.ts), so a page reads the
// touches of its window and never a task's log. `attention_tasks` keeps each
// task's open waits and recent asks between two passes of the projector.
// Both are derived from `events` (and `task_todos`): deleted with their task,
// never exported or imported, and rebuilt by projecting the events again.

export const ATTENTION_TABLES = `
  CREATE TABLE IF NOT EXISTS attention_touches (
    id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, projectId TEXT NOT NULL, taskId TEXT NOT NULL,
    kind TEXT NOT NULL, action TEXT NOT NULL, userId TEXT, subject TEXT,
    raisedAt INTEGER NOT NULL, answeredAt INTEGER NOT NULL,
    cause TEXT NOT NULL, verdict TEXT NOT NULL, confidence REAL NOT NULL, judgedBy TEXT NOT NULL,
    detail TEXT, acts INTEGER NOT NULL DEFAULT 1, judgeTries INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_attention_org ON attention_touches(organizationId, answeredAt);
  CREATE INDEX IF NOT EXISTS idx_attention_task ON attention_touches(taskId, answeredAt);
  CREATE INDEX IF NOT EXISTS idx_attention_subject ON attention_touches(projectId, subject);
  CREATE TABLE IF NOT EXISTS attention_tasks (taskId TEXT PRIMARY KEY, state TEXT NOT NULL, updatedAt INTEGER NOT NULL);
`;
/** The tables above: derived, so never imported or exported. */
export const ATTENTION_TABLE_NAMES = ['attention_touches', 'attention_tasks'] as const;

export type TouchRow = Touch & { subject?: string; /** Calls of the model that did not judge it (failed, or left it out). */ judgeTries?: number };

/** A row as the driver returns it. */
type Row = Record<string, unknown>;
const num = (value: unknown) => Number(value ?? 0);
function fromRow(row: any): TouchRow {
  const cause: Cause = isCause(row.cause) ? row.cause : 'unclassified';
  return {
    id: String(row.id), organizationId: String(row.organizationId), projectId: String(row.projectId), taskId: String(row.taskId),
    kind: String(row.kind) as TouchKind, action: String(row.action),
    ...(row.userId ? { userId: String(row.userId) } : {}), ...(row.subject ? { subject: String(row.subject) } : {}),
    raisedAt: num(row.raisedAt), answeredAt: num(row.answeredAt),
    cause, verdict: verdictOf(cause), confidence: Math.round(num(row.confidence) * 100) / 100, judgedBy: String(row.judgedBy) as JudgedBy,
    ...(row.detail ? { detail: String(row.detail) } : {}), acts: num(row.acts) || 1,
    ...(num(row.judgeTries) ? { judgeTries: num(row.judgeTries) } : {}),
  };
}

/** Record a touch; the same id again (a replay, a second projector) changes nothing. */
export async function insertTouch(db: SqlDatabase, touch: TouchRow): Promise<boolean> {
  const result = await db.prepare(`INSERT INTO attention_touches (id, organizationId, projectId, taskId, kind, action, userId, subject,
    raisedAt, answeredAt, cause, verdict, confidence, judgedBy, detail, acts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO NOTHING`).run(touch.id, touch.organizationId, touch.projectId, touch.taskId, touch.kind, touch.action,
    touch.userId ?? null, touch.subject ?? null, touch.raisedAt, touch.answeredAt, touch.cause, verdictOf(touch.cause),
    touch.confidence, touch.judgedBy, touch.detail ?? null, touch.acts);
  return Number(result.changes) > 0;
}

/** Fold one more act into a touch: a burst of messages, Confirm's two records. */
export async function foldIntoTouch(db: SqlDatabase, id: string, fold: { userId?: string; detail?: string; judgment?: Judgment }): Promise<void> {
  const row = await db.prepare('SELECT userId, detail, cause, confidence, judgedBy FROM attention_touches WHERE id = ?').get(id) as Row | undefined;
  if (!row) return;
  // A sure judgment replaces an unsure one; a rule's word is never replaced by a guess.
  const judgment = fold.judgment && (row.judgedBy === 'none' || num(row.confidence) < fold.judgment.confidence) ? fold.judgment : undefined;
  await db.prepare(`UPDATE attention_touches SET acts = acts + 1, userId = ?, detail = ?, cause = ?, verdict = ?, confidence = ?, judgedBy = ?
    WHERE id = ?`).run(row.userId ?? fold.userId ?? null, row.detail ?? fold.detail ?? null,
    judgment?.cause ?? row.cause, verdictOf(judgment?.cause ?? (isCause(row.cause) ? row.cause : 'unclassified')),
    judgment?.confidence ?? num(row.confidence), judgment?.judgedBy ?? row.judgedBy, id);
}

/** The model's judgment of a touch no rule judged. A rule's word stands. */
export async function judgeTouch(db: SqlDatabase, id: string, judgment: Judgment): Promise<void> {
  await db.prepare(`UPDATE attention_touches SET cause = ?, verdict = ?, confidence = ?, judgedBy = ? WHERE id = ? AND judgedBy <> 'rule'`)
    .run(judgment.cause, verdictOf(judgment.cause), judgment.confidence, judgment.judgedBy, id);
}

/** Every touch a rule judged as this cause, in every organization (a rule changed: re-judge the ones it judged). */
export async function ruleJudgedTouches(db: SqlDatabase, cause: Cause): Promise<TouchRow[]> {
  const rows = await db.prepare(`SELECT * FROM attention_touches WHERE judgedBy = 'rule' AND cause = ? ORDER BY answeredAt`).all(cause);
  return rows.map(fromRow);
}

/** A rule's judgment withdrawn: the touch goes back to the model, with every try it has. */
export async function unjudgeRuleTouch(db: SqlDatabase, id: string, cause: Cause): Promise<boolean> {
  const result = await db.prepare(`UPDATE attention_touches SET cause = 'unclassified', verdict = ?, confidence = 0, judgedBy = 'none', judgeTries = 0
    WHERE id = ? AND judgedBy = 'rule' AND cause = ?`).run(verdictOf('unclassified'), id, cause);
  return Number(result.changes) > 0;
}

/** A touch the projector would no longer record (a chat's follow-up that corrects nothing). */
export async function deleteRuleTouch(db: SqlDatabase, id: string, cause: Cause): Promise<boolean> {
  const result = await db.prepare(`DELETE FROM attention_touches WHERE id = ? AND judgedBy = 'rule' AND cause = ?`).run(id, cause);
  return Number(result.changes) > 0;
}

/** A task's conversation messages from `fromSeq` on, in order: the acts a message touch was made of. */
export async function conversationMessagesFrom(db: SqlDatabase, taskId: string, fromSeq: number, limit: number):
  Promise<Array<{ seq: number; ts: number; payload: string }>> {
  const rows = await db.prepare(`SELECT seq, ts, payload FROM events WHERE taskId = ? AND type = 'conversation.message' AND seq >= ?
    ORDER BY seq LIMIT ?`).all(taskId, fromSeq, limit) as Row[];
  return rows.map((row) => ({ seq: num(row.seq), ts: num(row.ts), payload: String(row.payload) }));
}

/** An organization's touches answered in [from, to), optionally of one project or person. */
export async function touchesBetween(db: SqlDatabase, organizationId: string, from: number, to: number,
  filter: { projectId?: string; userId?: string } = {}): Promise<TouchRow[]> {
  const where = ['organizationId = ?', 'answeredAt >= ?', 'answeredAt < ?'];
  const params: unknown[] = [organizationId, from, to];
  if (filter.projectId) { where.push('projectId = ?'); params.push(filter.projectId); }
  if (filter.userId) { where.push('userId = ?'); params.push(filter.userId); }
  const rows = await db.prepare(`SELECT * FROM attention_touches WHERE ${where.join(' AND ')} ORDER BY answeredAt`).all(...params);
  return rows.map(fromRow);
}

/** Touches nobody has judged yet that the model may still try: never tried
 * first (newest first), then those it failed on, so one touch the model
 * cannot judge never holds back the rest. */
export async function unjudgedTouches(db: SqlDatabase, organizationId: string, since: number, limit: number, maxTries: number): Promise<TouchRow[]> {
  const rows = await db.prepare(`SELECT * FROM attention_touches WHERE organizationId = ? AND answeredAt >= ? AND judgedBy = 'none'
    AND judgeTries < ? ORDER BY judgeTries, answeredAt DESC LIMIT ?`).all(organizationId, since, maxTries, limit);
  return rows.map(fromRow);
}

/** Organizations with touches the model may still judge since `since`. */
export async function organizationsToJudge(db: SqlDatabase, since: number, maxTries: number): Promise<string[]> {
  const rows = await db.prepare(`SELECT DISTINCT organizationId FROM attention_touches WHERE answeredAt >= ? AND judgedBy = 'none'
    AND judgeTries < ?`).all(since, maxTries) as Row[];
  return rows.map((row) => String(row.organizationId));
}

/** Touches of an organization answered in [from, to) that nobody judged (the attentionUnjudged alert). */
export async function unjudgedBetween(db: SqlDatabase, organizationId: string, from: number, to: number): Promise<Array<{ taskId: string; answeredAt: number; judgeTries: number }>> {
  const rows = await db.prepare(`SELECT taskId, answeredAt, judgeTries FROM attention_touches WHERE organizationId = ? AND answeredAt >= ? AND answeredAt < ?
    AND judgedBy = 'none' ORDER BY answeredAt`).all(organizationId, from, to) as Row[];
  return rows.map((row) => ({ taskId: String(row.taskId), answeredAt: num(row.answeredAt), judgeTries: num(row.judgeTries) }));
}

/** Of these tasks, the Ask and co-ordinator chats (conversationalTask): their touches count, but not per landed
 * task, since the metrics count no chat as landed work (#1627). Reads two fields of params, not the whole of it. */
export async function chatTaskIds(db: SqlDatabase, taskIds: readonly string[]): Promise<Set<string>> {
  const chats = new Set<string>();
  const set = (value: unknown) => value != null && !['', '0', 'false', 'null'].includes(String(value));
  for (let i = 0; i < taskIds.length; i += 200) {
    const ids = taskIds.slice(i, i + 200);
    const rows = await db.prepare(`SELECT id, json_extract(params, '$.computer.provider') AS provider, json_extract(params, '$.coordinator') AS coordinator
      FROM tasks WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids) as Row[];
    for (const row of rows)
      if (conversationalTask({ computer: { provider: row.provider ?? undefined }, coordinator: set(row.coordinator) })) chats.add(String(row.id));
  }
  return chats;
}

/** Whether the model has judged any of the organization's touches answered since `since`: its judging worked before. */
export async function modelJudgedSince(db: SqlDatabase, organizationId: string, since: number): Promise<boolean> {
  return Boolean(await db.prepare(`SELECT 1 AS found FROM attention_touches WHERE organizationId = ? AND answeredAt >= ? AND judgedBy = 'model'
    LIMIT 1`).get(organizationId, since));
}

/** One more call of the model that did not judge these touches. */
export async function countJudgeTry(db: SqlDatabase, ids: readonly string[]): Promise<void> {
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    await db.prepare(`UPDATE attention_touches SET judgeTries = judgeTries + 1 WHERE judgedBy = 'none'
      AND id IN (${chunk.map(() => '?').join(',')})`).run(...chunk);
  }
}

/** Whether a person already approved this subject in this project before `before`. */
export async function approvedBefore(db: SqlDatabase, projectId: string, subject: string, before: number, exceptId: string): Promise<boolean> {
  const row = await db.prepare(`SELECT 1 AS found FROM attention_touches WHERE projectId = ? AND subject = ? AND action = 'approve'
    AND answeredAt < ? AND id <> ? LIMIT 1`).get(projectId, subject, before, exceptId);
  return Boolean(row);
}

export async function readTaskStates(db: SqlDatabase, taskIds: string[]): Promise<Map<string, string>> {
  const states = new Map<string, string>();
  for (let i = 0; i < taskIds.length; i += 200) {
    const ids = taskIds.slice(i, i + 200);
    const rows = await db.prepare(`SELECT taskId, state FROM attention_tasks WHERE taskId IN (${ids.map(() => '?').join(',')})`).all(...ids) as Row[];
    for (const row of rows) states.set(String(row.taskId), String(row.state));
  }
  return states;
}

export async function writeTaskState(db: SqlDatabase, taskId: string, state: string, now: number): Promise<void> {
  await db.prepare(`INSERT INTO attention_tasks (taskId, state, updatedAt) VALUES (?, ?, ?)
    ON CONFLICT (taskId) DO UPDATE SET state = excluded.state, updatedAt = excluded.updatedAt`).run(taskId, state, now);
}

/** The events the projector reads, in a bounded range of seqs. */
export async function attentionEvents(db: SqlDatabase, after: number, through: number, types: readonly string[]):
  Promise<Array<{ seq: number; taskId: string; type: string; ts: number; payload: string }>> {
  const rows = await db.prepare(`SELECT seq, taskId, type, ts, payload FROM events WHERE seq > ? AND seq <= ?
    AND type IN (${types.map(() => '?').join(',')}) ORDER BY seq`).all(after, through, ...types) as Row[];
  return rows.map((row) => ({ seq: num(row.seq), taskId: String(row.taskId), type: String(row.type), ts: num(row.ts), payload: String(row.payload) }));
}

/** The highest seq, and the first seq at or after `ts`. */
export async function eventBounds(db: SqlDatabase, ts: number): Promise<{ max: number; firstAt?: number }> {
  const max = num(((await db.prepare('SELECT MAX(seq) AS seq FROM events').get()) as Row | undefined)?.seq);
  const first = ((await db.prepare('SELECT MIN(seq) AS seq FROM events WHERE ts >= ?').get(ts)) as Row | undefined)?.seq;
  return { max, ...(first == null ? {} : { firstAt: num(first) }) };
}

/** Each task's organization, project and params, for the tasks of a batch. */
export async function attentionTasks(db: SqlDatabase, taskIds: string[]): Promise<Map<string, { organizationId: string; projectId: string; params: Record<string, unknown> }>> {
  const tasks = new Map<string, { organizationId: string; projectId: string; params: Record<string, unknown> }>();
  for (let i = 0; i < taskIds.length; i += 200) {
    const ids = taskIds.slice(i, i + 200);
    const rows = await db.prepare(`SELECT t.id, t.projectId, t.params, COALESCE(p.organizationId, 'org_personal') AS organizationId
      FROM tasks t JOIN projects p ON p.id = t.projectId WHERE t.id IN (${ids.map(() => '?').join(',')})`).all(...ids) as Row[];
    for (const row of rows) {
      let params: Record<string, unknown> = {};
      try { params = typeof row.params === 'string' ? JSON.parse(row.params) : (row.params as Record<string, unknown> | null) ?? {}; } catch { /* none */ }
      tasks.set(String(row.id), { organizationId: String(row.organizationId), projectId: String(row.projectId), params });
    }
  }
  return tasks;
}

/** "You" to-do items a person ticked since `since` (wiki features/task-todos). */
export async function tickedYouSteps(db: SqlDatabase, since: number): Promise<Array<{ taskId: string; id: string; text: string;
  doneBy: string; doneAt: number; createdAt: number }>> {
  const rows = await db.prepare(`SELECT taskId, id, text, doneBy, doneAt, createdAt FROM task_todos
    WHERE owner = 'you' AND done = 1 AND doneAt >= ? AND doneBy LIKE 'user:%' AND deletedAt IS NULL`).all(since) as Row[];
  return rows.map((row) => ({ taskId: String(row.taskId), id: String(row.id), text: String(row.text), doneBy: String(row.doneBy),
    doneAt: num(row.doneAt), createdAt: num(row.createdAt) }));
}
