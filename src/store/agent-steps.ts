import { boundedStepId, STEP_ID_MAX_BYTES, type AgentStep, type StepTurn } from '../domain/agent-steps.js';

// What a task page needs to know of its agents' steps, kept as their events
// are written, so no page reads a task's whole log (wiki ops/performance-history,
// "Steps, not events"). `agent_steps` has a row per step: its first and latest
// events, and whether it ended. `agent_turns` has one per turn: when it began
// and ended and how many steps it has. Counting a step once takes knowing
// whether it was seen before, so a turn's row alone could not stay exact.
//
// Database triggers keep both, in the transaction that inserts the event:
// whoever writes it. A release rolled back to runs on the same database and
// knows nothing of these tables; kept by this code, they would miss its steps
// for good. A task whose rows may not match its events (written before the
// tables existed, or events deleted by anyone but `pruneSteps`) is in
// `agent_steps_pending`, and is counted again from its events before it is read.

export type Dialect = 'sqlite' | 'postgres';

export const AGENT_STEP_TABLES = `
  CREATE TABLE IF NOT EXISTS agent_steps (
    taskId TEXT NOT NULL, turn TEXT NOT NULL, step TEXT NOT NULL,
    first INTEGER NOT NULL, last INTEGER NOT NULL, detail INTEGER,
    startedAt INTEGER NOT NULL, endedAt INTEGER NOT NULL, open INTEGER NOT NULL,
    role TEXT, participant TEXT, PRIMARY KEY (taskId, turn, step)
  );
  CREATE TABLE IF NOT EXISTS agent_turns (
    taskId TEXT NOT NULL, turn TEXT NOT NULL,
    first INTEGER NOT NULL, last INTEGER NOT NULL,
    startedAt INTEGER NOT NULL, endedAt INTEGER NOT NULL, steps INTEGER NOT NULL,
    role TEXT, participant TEXT, PRIMARY KEY (taskId, turn)
  );
  CREATE TABLE IF NOT EXISTS agent_steps_pending (taskId TEXT PRIMARY KEY);
  CREATE INDEX IF NOT EXISTS idx_agent_steps_last ON agent_steps(taskId, last);
  CREATE INDEX IF NOT EXISTS idx_agent_steps_open ON agent_steps(taskId, turn) WHERE open = 1;
  CREATE INDEX IF NOT EXISTS idx_agent_turns_started ON agent_turns(taskId, startedAt);
`;
/** The tables above: derived from `events`, so never imported or exported. */
export const AGENT_STEP_TABLE_NAMES = ['agent_steps', 'agent_turns', 'agent_steps_pending'] as const;

/** No key of these tables is longer than `STEP_ID_MAX_BYTES`: an event
 * written before `boundedStepId` (or by anyone else) may name a step or turn
 * longer than a key of PostgreSQL's B-tree holds (a third of a page, 2704 bytes
 * compressed), which would fail the event's insert. It is keyed by the same
 * digest. SQLite has no such limit, and no digest without an extension every
 * reader of the file would then need: there the source alone bounds them. */
const boundedKey = (id: string) => `CASE WHEN octet_length(${id}) <= ${STEP_ID_MAX_BYTES} THEN ${id}
  ELSE 'sha256:' || encode(sha256(convert_to(${id}, 'UTF8')), 'hex') END`;

/** The key `id` is stored under as a step, as the SQL above makes it. */
export const stepKey = (dialect: Dialect, id: string): string => dialect === 'postgres' ? boundedStepId(id) : id;

/** What one event says of its step, as SQL. `field` and `has` read its payload.
 * Events from before turns were recorded are each a step of no turn (''). */
function eventColumns(dialect: Dialect, payload: string, seq: string) {
  const field = (name: string) => dialect === 'postgres' ? `(${payload} ->> '${name}')` : `CAST(json_extract(${payload}, '$.${name}') AS TEXT)`;
  const known = `${field('turnId')} IS NOT NULL AND ${field('attempt')} IS NOT NULL AND ${field('id')} IS NOT NULL`;
  const key = (id: string) => dialect === 'postgres' ? boundedKey(id) : id;
  return {
    turn: `CASE WHEN ${known} THEN ${key(`${field('turnId')} || '/' || ${field('attempt')}`)} ELSE '' END`,
    step: `CASE WHEN ${known} THEN ${key(field('id'))} ELSE CAST(${seq} AS TEXT) END`,
    detail: `CASE WHEN ${dialect === 'postgres' ? `jsonb_exists(${payload}, 'detail')` : `json_type(${payload}, '$.detail') IS NOT NULL`} THEN ${seq} END`,
    open: `CASE WHEN ${field('phase')} IN ('completed', 'failed', 'stopped') THEN 0 ELSE 1 END`,
    role: field('role'), participant: field('participant'),
  };
}

const lower = (table: string, column: string) => `${column} = CASE WHEN excluded.${column} < ${table}.${column} THEN excluded.${column} ELSE ${table}.${column} END`;
const higher = (table: string, column: string) => `${column} = CASE WHEN excluded.${column} > ${table}.${column} THEN excluded.${column} ELSE ${table}.${column} END`;
const known = (table: string, column: string) => `${column} = COALESCE(excluded.${column}, ${table}.${column})`;
const span = (table: string) => [lower(table, 'first'), higher(table, 'last'), lower(table, 'startedAt'), higher(table, 'endedAt'),
  known(table, 'role'), known(table, 'participant')].join(', ');
const STEP_COLUMNS = 'taskId, turn, step, first, last, detail, startedAt, endedAt, open, role, participant';
const TURN_COLUMNS = 'taskId, turn, first, last, startedAt, endedAt, steps, role, participant';
// Merging is the same in any order, and twice as once.
const MERGE_STEP = `ON CONFLICT (taskId, turn, step) DO UPDATE SET ${span('agent_steps')},
  detail = CASE WHEN agent_steps.detail IS NULL OR excluded.detail > agent_steps.detail THEN excluded.detail ELSE agent_steps.detail END,
  open = CASE WHEN excluded.open = 0 THEN 0 ELSE agent_steps.open END`;

/** One inserted event, merged into its step and its turn. The turn's row comes
 * first: it is locked, so two writers of one turn count a new step once. */
function recordStatements(x: Record<'turn' | 'step' | 'detail' | 'open' | 'role' | 'participant', string>): string[] {
  return [
    `INSERT INTO agent_turns (${TURN_COLUMNS})
      SELECT NEW.taskId, ${x.turn}, NEW.seq, NEW.seq, NEW.ts, NEW.ts, 0, ${x.role}, ${x.participant} WHERE ${x.turn} <> ''
      ON CONFLICT (taskId, turn) DO UPDATE SET ${span('agent_turns')}`,
    `UPDATE agent_turns SET steps = steps + 1 WHERE taskId = NEW.taskId AND turn = ${x.turn}
      AND NOT EXISTS (SELECT 1 FROM agent_steps s WHERE s.taskId = NEW.taskId AND s.turn = ${x.turn} AND s.step = ${x.step})`,
    `INSERT INTO agent_steps (${STEP_COLUMNS})
      SELECT NEW.taskId, ${x.turn}, ${x.step}, NEW.seq, NEW.seq, ${x.detail}, NEW.ts, NEW.ts, ${x.open}, ${x.role}, ${x.participant} WHERE 1 = 1
      ${MERGE_STEP}`,
  ];
}

/** SQLite's triggers, each one statement: they hold semicolons, so they are
 * prepared rather than split as a batch. */
export function sqliteStepTriggers(): string[] {
  return [
    `CREATE TRIGGER IF NOT EXISTS agent_steps_recorded AFTER INSERT ON events WHEN NEW.type = 'agent.activity' BEGIN
      ${recordStatements(eventColumns('sqlite', 'NEW.payload', 'NEW.seq')).join(';\n')};
    END`,
    `CREATE TRIGGER IF NOT EXISTS agent_steps_deleted AFTER DELETE ON events WHEN OLD.type = 'agent.activity' BEGIN
      INSERT INTO agent_steps_pending (taskId) SELECT OLD.taskId WHERE 1 = 1 ON CONFLICT (taskId) DO NOTHING;
    END`,
  ];
}

/** A function's body is one string literal, whose identifiers nothing else quotes. */
const body = (sql: string) => `'${sql.replace(/\b(?:[a-z]+)(?:[A-Z][a-z]*)+\b(?!'')/g, (word) => `"${word}"`).replace(/'/g, "''")}'`;

/** `karmax_json(text)`: jsonb of JSON text that `::jsonb` refuses. JSON.stringify
 * writes a NUL (U+0000) and half of a surrogate pair (text cut inside an emoji)
 * as escapes (`\\u0000`, `\\ud83d`) that jsonb refuses, failing the statement.
 * Here a NUL reads as ␀ (as text columns store it, src/store/sql.ts NUL_STANDIN)
 * and a lone half as U+FFFD; a whole pair, and an escape after an escaped
 * backslash (the text "\\u0000" itself), stay as they are. For event payloads
 * only (this trigger and json_extract of a `payload`, src/store/postgres-sql.mjs):
 * events written before jsonText hold such escapes, and an append must never
 * fail on one. tasks.params and "lastView" are checked when written instead
 * (Store.migrateJsonChecks) and read plainly. Created first in Store.migrate,
 * replaced in place on every boot. */
export const POSTGRES_JSON_FUNCTION = (() => {
  const free = String.raw`(?<!\\)((?:\\\\)*)`;
  const high = String.raw`\\u[dD][89abAB][0-9a-fA-F]{2}`;
  const low = String.raw`\\u[dD][c-fC-F][0-9a-fA-F]{2}`;
  const lone = `${free}(${high}(?!${low})|(?<!${high})${low})`;
  // Only what jsonb refuses takes the slow branch. Text without any escape
  // (nearly every row) costs one strpos; JSON.stringify also writes control
  // characters (ANSI \u001b in pasted terminal output) as \u00XX, which jsonb
  // reads, so such text costs one regex match, never the rewrite
  // (benchmarks/karmax-json.ts measures it).
  const parse = String.raw`SELECT CASE WHEN strpos(payload, '\u') = 0
    OR (strpos(payload, '\u0000') = 0 AND payload !~ '\\u[dD][89a-fA-F]') THEN payload::jsonb
    ELSE regexp_replace(regexp_replace(payload, '${free}\\u0000', '\1\\u2400', 'g'), '${lone}', '\1\\ufffd', 'g')::jsonb END`;
  return `CREATE OR REPLACE FUNCTION karmax_json(payload text) RETURNS jsonb LANGUAGE sql IMMUTABLE AS '${parse.replace(/'/g, "''")}'`;
})();

/** PostgreSQL's functions (replaced in place on every boot), and its triggers
 * by name. A trigger is created only when missing: creating one waits for the
 * table's writers (not its readers, so not for a backup). */
export function postgresStepTriggers(): { functions: string[]; triggers: Record<string, string> } {
  const x = eventColumns('postgres', 'p', 'NEW.seq');
  const variables = { turn: 'v_turn', step: 'v_step', detail: 'v_detail', open: 'v_open', role: 'v_role', participant: 'v_participant' };
  // The payload's keys are camelCase too, but as text: assigned before the
  // statements, whose identifiers alone are quoted.
  const read = (Object.keys(variables) as (keyof typeof variables)[]).map((key) => `${variables[key]} := ${x[key]};`).join('\n').replace(/'/g, "''");
  const write = body(recordStatements(variables).join(';\n')).slice(1, -1);
  return {
    functions: [
      POSTGRES_JSON_FUNCTION,
      // A summary is derived from the event, so it never fails the event: an
      // error here (none is known: every key is bounded) leaves the task to be
      // counted again, which the app reports if it fails too (Store.countBeforeRead).
      // The guard costs a subtransaction per event, unmeasurable beside the
      // append: events are written one per transaction (wiki incidents/lessons).
      `CREATE OR REPLACE FUNCTION karmax_record_step() RETURNS trigger LANGUAGE plpgsql AS '
        DECLARE p jsonb;
          v_turn text; v_step text; v_detail bigint; v_open bigint; v_role text; v_participant text;
        BEGIN
          BEGIN
            p := karmax_json(NEW.payload);
            ${read}
            ${write};
          EXCEPTION WHEN OTHERS THEN
            RAISE WARNING ''agent step of event % of task % not summarised: %'', NEW.seq, NEW."taskId", SQLERRM;
            INSERT INTO agent_steps_pending ("taskId") VALUES (NEW."taskId") ON CONFLICT DO NOTHING;
          END;
          RETURN NULL;
        END'`,
      `CREATE OR REPLACE FUNCTION karmax_step_deleted() RETURNS trigger LANGUAGE plpgsql AS '
        BEGIN
          INSERT INTO agent_steps_pending ("taskId") VALUES (OLD."taskId") ON CONFLICT DO NOTHING;
          RETURN NULL;
        END'`,
    ],
    triggers: {
      agent_steps_recorded: `CREATE TRIGGER agent_steps_recorded AFTER INSERT ON events
        FOR EACH ROW WHEN (NEW.type = 'agent.activity') EXECUTE FUNCTION karmax_record_step()`,
      agent_steps_deleted: `CREATE TRIGGER agent_steps_deleted AFTER DELETE ON events
        FOR EACH ROW WHEN (OLD.type = 'agent.activity') EXECUTE FUNCTION karmax_step_deleted()`,
    },
  };
}

/** The steps a task's events add up to, where `where` (on `events`) says. The
 * payload is parsed once per row, in a subquery OFFSET 0 keeps from being
 * merged away: PostgreSQL would parse it again for each field (4x slower). */
export function countSteps(dialect: Dialect, where: string): string {
  const x = eventColumns(dialect, 'p', 'seq');
  return `SELECT taskId, turn, step, MIN(seq) AS first, MAX(seq) AS last, MAX(detail) AS detail,
      MIN(ts) AS startedAt, MAX(ts) AS endedAt, MIN(open) AS open, MAX(role) AS role, MAX(participant) AS participant
    FROM (SELECT taskId, seq, ts, ${x.turn} AS turn, ${x.step} AS step, ${x.detail} AS detail, ${x.open} AS open,
        ${x.role} AS role, ${x.participant} AS participant
      FROM (SELECT taskId, seq, ts, ${dialect === 'postgres' ? 'karmax_json(payload)' : 'payload'} AS p FROM events
        WHERE taskId = ? AND type = 'agent.activity' ${where} ${dialect === 'postgres' ? 'OFFSET 0' : ''}) AS parsed) AS counted
    GROUP BY taskId, turn, step`;
}

/** The turn of each event, to be narrowed by a WHERE. */
export const eventTurns = (dialect: Dialect): string =>
  `SELECT seq, ${eventColumns(dialect, dialect === 'postgres' ? 'karmax_json(payload)' : 'payload', 'seq').turn} AS turn FROM events`;

export const mergeCountedSteps = (dialect: Dialect, where: string): string =>
  `INSERT INTO agent_steps (${STEP_COLUMNS}) SELECT * FROM (${countSteps(dialect, where)}) AS found WHERE 1 = 1 ${MERGE_STEP}`;

/** A task's turns as its steps add up to them; `where` narrows it to one. */
export const countTurns = (where = ''): string => `INSERT INTO agent_turns (${TURN_COLUMNS})
  SELECT taskId, turn, MIN(first), MAX(last), MIN(startedAt), MAX(endedAt), COUNT(*), MAX(role), MAX(participant)
  FROM agent_steps WHERE taskId = ? AND turn <> '' ${where} GROUP BY taskId, turn`;

type Row = Record<string, string | number | null>;
const agent = (r: Row) => ({ ...(r.role == null ? {} : { role: String(r.role) }),
  ...(r.participant == null ? {} : { participant: String(r.participant) }) });

export const stepOf = (r: Row): AgentStep => ({ ...(r.turn ? { turn: String(r.turn) } : {}), step: String(r.step),
  first: Number(r.first), last: Number(r.last), ...(r.detail == null ? {} : { detail: Number(r.detail) }),
  startedAt: Number(r.startedAt), endedAt: Number(r.endedAt), open: Number(r.open) === 1, ...agent(r) });

export const turnOf = (r: Row): StepTurn => ({ turn: String(r.turn), ...agent(r), first: Number(r.first), last: Number(r.last),
  startedAt: Number(r.startedAt), endedAt: Number(r.endedAt), steps: Number(r.steps) });
