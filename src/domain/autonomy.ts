/**
 * Autonomy (wiki features/autonomy; design: planned/autonomy): one table per
 * person saying what agents acting for them may do without asking. Pure: no
 * I/O, so the server, tests and the console's model agree.
 *
 * Rows are kinds of things agents do (Read · Act · Sensitive · Security ·
 * Money · Lending); cells say who agrees first: nobody (`do`), the person's
 * Authorizer (`authorizer`), or the person (`ask`). Order of strictness:
 * ask > authorizer > do, per row. A preset fills every row; Customize
 * overrides single cells; exceptions loosen or tighten one place (a site, an
 * app, an item); a task may only be stricter (its preset, and its creating
 * task's, row by row).
 */

export const ROWS = ['read', 'act', 'sensitive', 'security', 'money', 'lending'] as const;
export type Row = typeof ROWS[number];
export const CELLS = ['do', 'authorizer', 'ask'] as const;
export type Cell = typeof CELLS[number];
/** An exception's cell: a table cell, or `block` (never, whatever the table says). */
export type ExceptionCell = Cell | 'block';
export const PRESETS_ORDER = ['careful', 'balanced', 'delegated', 'full'] as const;
export type Preset = typeof PRESETS_ORDER[number];
export type Table = Record<Row, Cell>;

/** The four presets (planned/autonomy § Rows). Money is never `authorizer`: a payment from the person's money is theirs. */
export const PRESETS: Readonly<Record<Preset, Readonly<Table>>> = {
  careful: { read: 'do', act: 'ask', sensitive: 'ask', security: 'ask', money: 'ask', lending: 'ask' },
  balanced: { read: 'do', act: 'do', sensitive: 'ask', security: 'ask', money: 'ask', lending: 'ask' },
  delegated: { read: 'do', act: 'do', sensitive: 'authorizer', security: 'authorizer', money: 'ask', lending: 'authorizer' },
  // Money `do` = within the task's budget: budgets are invariants outside this table.
  full: { read: 'do', act: 'do', sensitive: 'do', security: 'do', money: 'do', lending: 'do' },
};
export const DEFAULT_PRESET: Preset = 'balanced';

/** The glossary's words for the console (web/app.js mirrors them). */
export const ROW_LABELS: Readonly<Record<Row, string>> = {
  read: 'Read and browse', act: 'Act', sensitive: 'Sensitive places', security: 'Security', money: 'Money', lending: 'Lending access',
};
export const CELL_LABELS: Readonly<Record<ExceptionCell, string>> = { do: 'Do', authorizer: 'Authorizer', ask: 'Ask me', block: 'Blocked' };
export const PRESET_LABELS: Readonly<Record<Preset, string>> = { careful: 'Careful', balanced: 'Balanced', delegated: 'Delegated', full: 'Full' };

/** Where an action happens: a site (host, or host:port for an address), an app, a personal item, a merchant. */
export type Place = { kind: 'site' | 'app' | 'item' | 'merchant'; key: string };
/** What an action is, finer than its row, for exceptions narrower than a row (a site allowed to *open*, downloads on one site). */
export const ACTION_KINDS = ['open', 'download', 'upload', 'send', 'post', 'delete', 'purchase', 'account', 'share'] as const;
export type ActionKind = typeof ACTION_KINDS[number];

export interface Exception {
  id: string;
  /** The rows it covers (`*`: all). */
  rows: Row[] | '*';
  place: Place;
  cell: ExceptionCell;
  /** Only these kinds of action within the rows (absent: all of them). Migration keeps old per-site rules this narrow. */
  kinds?: ActionKind[];
  at: number; by: string; via: 'profile' | 'card' | 'migration' | 'extension' | 'api';
}

export interface AutonomySettings {
  scope: { kind: 'user' | 'organization' | 'project'; id: string };
  preset: Preset;
  /** Customize: cells that differ from the preset. */
  cells: Partial<Table>;
  exceptions: Exception[];
  burstBrake: boolean;
  version: number;
  updatedAt: number;
  updatedBy: string;
}

export const EXCEPTIONS_MAX = 1000;
export const isRow = (value: unknown): value is Row => typeof value === 'string' && (ROWS as readonly string[]).includes(value);
export const isCell = (value: unknown): value is Cell => typeof value === 'string' && (CELLS as readonly string[]).includes(value);
export const isPreset = (value: unknown): value is Preset => typeof value === 'string' && (PRESETS_ORDER as readonly string[]).includes(value);

/** 0 = do, 1 = authorizer, 2 = ask, 3 = block: a higher number is stricter. */
export const strictness = (cell: ExceptionCell): number => cell === 'block' ? 3 : CELLS.indexOf(cell);
export const stricter = <C extends ExceptionCell>(a: C, b: C): C => strictness(a) >= strictness(b) ? a : b;
/** Presets from strictest (careful) to loosest (full). */
export const presetStrictness = (preset: Preset): number => PRESETS_ORDER.length - 1 - PRESETS_ORDER.indexOf(preset);

export function defaultSettings(scope: AutonomySettings['scope'], preset: Preset = DEFAULT_PRESET): AutonomySettings {
  return { scope, preset, cells: {}, exceptions: [], burstBrake: true, version: 0, updatedAt: 0, updatedBy: '' };
}

/** The table a settings record gives: its preset, with Customize's cells over it. */
export function tableOf(settings: Pick<AutonomySettings, 'preset' | 'cells'>): Table {
  const out = { ...PRESETS[settings.preset] };
  for (const row of ROWS) { const cell = settings.cells?.[row]; if (isCell(cell)) out[row] = cell; }
  return out;
}

/** Row-wise strictest of several tables (absent ones ignored). */
export function strictestTable(...tables: Array<Partial<Table> | undefined>): Table {
  const out = { ...PRESETS.full } as Table;
  for (const table of tables) if (table) for (const row of ROWS) { const cell = table[row]; if (isCell(cell)) out[row] = stricter(out[row], cell); }
  return out;
}

/** The preset a table matches exactly, else undefined ("· customized"). */
export const presetOf = (table: Table): Preset | undefined => PRESETS_ORDER.find((preset) => ROWS.every((row) => PRESETS[preset][row] === table[row]));

/** The nearest preset at least as strict as `table` in every row (rounded stricter): the loosest such preset. */
export function nearestStricterPreset(table: Table): Preset {
  for (const preset of [...PRESETS_ORDER].reverse()) if (ROWS.every((row) => strictness(PRESETS[preset][row]) >= strictness(table[row]))) return preset;
  return 'careful';
}

// ── places ─────────────────────────────────────────────────────────────────
const covers = (entry: string, host: string) => host === entry || host.endsWith(`.${entry}`);
/** Does an exception's place cover this one? Sites: the key or a subdomain of it (an address with a port: exactly). Others: the same key. */
export function placeCovers(rule: Place, place: Place): boolean {
  if (rule.kind !== place.kind) return false;
  if (rule.kind !== 'site') return rule.key === place.key;
  // `*`: every site (the least specific: any site's own exception wins over it).
  if (rule.key === '*') return true;
  const key = rule.key.toLowerCase();
  const host = place.key.toLowerCase();
  return key.includes(':') || host.includes(':') ? key === host : covers(key, host);
}

/** The exception that decides `row` (and `kind`) at `place`: the most specific covering one (longest key), a narrower `kinds` first on a tie. */
export function exceptionFor(exceptions: readonly Exception[], row: Row, place: Place | undefined, kind?: ActionKind): Exception | undefined {
  if (!place) return undefined;
  let best: Exception | undefined;
  for (const exception of exceptions) {
    if (exception.rows !== '*' && !exception.rows.includes(row)) continue;
    if (exception.kinds && (!kind || !exception.kinds.includes(kind))) continue;
    if (!placeCovers(exception.place, place)) continue;
    if (!best || exception.place.key.length > best.place.key.length
      || (exception.place.key.length === best.place.key.length && (!!exception.kinds && !best.kinds || strictness(exception.cell) > strictness(best.cell)))) best = exception;
  }
  return best;
}

/** The cell for `row` (and `kind`) at `place` in a person's settings: the table's, unless an exception covers the place. A block exception covers every row. */
export function cellAt(settings: Pick<AutonomySettings, 'preset' | 'cells' | 'exceptions'>, row: Row, place?: Place & { specific?: string }, kind?: ActionKind): ExceptionCell {
  const blocked = place && settings.exceptions.find((exception) => exception.cell === 'block' && placeCovers(exception.place, place)
    && (exception.rows === '*' || exception.rows.includes(row)) && (!exception.kinds || (!!kind && exception.kinds.includes(kind))));
  if (blocked) return 'block';
  const table = tableOf(settings)[row];
  const exception = exceptionFor(settings.exceptions, row, place, kind);
  // A sensitive place names how specific a loosening rule must be (`specific`: its sites.json entry):
  // an allow of google.com never reaches mail.google.com; a stricter rule always does.
  if (exception && place?.specific && strictness(exception.cell) < strictness(table) && exception.place.key.length < place.specific.length) return table;
  return exception?.cell ?? table;
}

// ── tighter / looser ───────────────────────────────────────────────────────
/**
 * Is `after` no looser than `before` anywhere (planned/autonomy § Decisions 6)?
 * Every row's cell at every place either names (and away from all of them),
 * for every kind an exception narrows to, must be at least as strict; the
 * preset may only move stricter; turning the burst brake off is loosening.
 * Places: a site's cell is decided by the longest covering key, so the union of
 * both sides' keys (plus "nowhere in particular") covers every host.
 */
export function isTighter(before: AutonomySettings, after: AutonomySettings): boolean {
  if (presetStrictness(after.preset) < presetStrictness(before.preset)) return false;
  if (before.burstBrake && !after.burstBrake) return false;
  const places: Array<Place | undefined> = [undefined];
  const kinds: Array<ActionKind | undefined> = [undefined];
  for (const exception of [...before.exceptions, ...after.exceptions]) {
    places.push(exception.place);
    for (const kind of exception.kinds ?? []) if (!kinds.includes(kind)) kinds.push(kind);
  }
  for (const place of places) for (const row of ROWS) for (const kind of kinds)
    if (strictness(cellAt(after, row, place, kind)) < strictness(cellAt(before, row, place, kind))) return false;
  return true;
}

/** What loosened, in words (for a refusal): the first row that did, else the preset or the brake. */
export function loosening(before: AutonomySettings, after: AutonomySettings): string | undefined {
  if (isTighter(before, after)) return undefined;
  if (presetStrictness(after.preset) < presetStrictness(before.preset)) return `switch to ${PRESET_LABELS[after.preset]}`;
  if (before.burstBrake && !after.burstBrake) return 'turn the burst brake off';
  const a = tableOf(after), b = tableOf(before);
  const row = ROWS.find((r) => strictness(a[r]) < strictness(b[r]));
  if (row) return `let agents ${ROW_LABELS[row].toLowerCase()} with less checking`;
  return 'loosen an exception';
}

// ── the card shortcuts ─────────────────────────────────────────────────────
/** One step looser, for "Always allow <kind>": ask → authorizer (when one is chosen and the row is not Money) → do. */
export function looserCell(row: Row, cell: Cell, authorizerChosen: boolean): Cell | undefined {
  if (cell === 'ask') return authorizerChosen && row !== 'money' ? 'authorizer' : 'do';
  if (cell === 'authorizer') return 'do';
  return undefined;
}

/** The next looser preset, for "Switch to <next>" (Delegated needs an Authorizer: without one it is skipped). */
export function nextPreset(preset: Preset, authorizerChosen: boolean): Preset | undefined {
  for (let i = PRESETS_ORDER.indexOf(preset) + 1; i < PRESETS_ORDER.length; i++) {
    const next = PRESETS_ORDER[i]!;
    if (next === 'delegated' && !authorizerChosen) continue;
    return next;
  }
  return undefined;
}

const CELL_PHRASE: Record<Cell, string> = { do: 'no check', authorizer: 'your Authorizer decides', ask: 'you decide' };
/** One line saying which rows change between two tables, grouped by their new cell ("Sensitive places, Security, Lending access: your Authorizer decides"). */
export function tableDiff(from: Table, to: Table): string {
  const groups = new Map<Cell, Row[]>();
  for (const row of ROWS) if (from[row] !== to[row]) groups.set(to[row], [...(groups.get(to[row]) ?? []), row]);
  if (!groups.size) return 'Nothing changes';
  return [...groups].map(([cell, rows]) => `${rows.map((row) => ROW_LABELS[row]).join(', ')}: ${CELL_PHRASE[cell]}`).join(' · ');
}

/** The preview of switching presets, as the card shows it. */
export function presetPreview(settings: Pick<AutonomySettings, 'preset' | 'cells'>, to: Preset): string {
  return tableDiff(tableOf(settings), PRESETS[to]);
}

// ── validation ─────────────────────────────────────────────────────────────
export class AutonomyValidationError extends Error {}

/** A settings record as stored or sent, made safe: unknown values refused, Money never `authorizer`. */
export function normalizeSettings(raw: unknown, scope: AutonomySettings['scope']): AutonomySettings {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Partial<AutonomySettings>;
  const out = defaultSettings(scope, isPreset(value.preset) ? value.preset : DEFAULT_PRESET);
  for (const row of ROWS) {
    const cell = value.cells?.[row];
    if (cell === undefined) continue;
    if (!isCell(cell)) throw new AutonomyValidationError(`${row} must be do, authorizer or ask`);
    if (row === 'money' && cell === 'authorizer') throw new AutonomyValidationError('Money is never decided by an Authorizer: do or ask');
    if (cell !== PRESETS[out.preset][row]) out.cells[row] = cell;
  }
  const exceptions = Array.isArray(value.exceptions) ? value.exceptions : [];
  if (exceptions.length > EXCEPTIONS_MAX) throw new AutonomyValidationError(`At most ${EXCEPTIONS_MAX} exceptions`);
  out.exceptions = exceptions.map(normalizeException);
  out.burstBrake = value.burstBrake !== false;
  out.version = Number.isInteger(value.version) ? value.version! : 0;
  out.updatedAt = Number(value.updatedAt) || 0;
  out.updatedBy = typeof value.updatedBy === 'string' ? value.updatedBy : '';
  return out;
}

export function normalizeException(raw: unknown): Exception {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Partial<Exception>;
  const rows = value.rows === '*' ? '*' : Array.isArray(value.rows) ? value.rows : [];
  if (rows !== '*' && (!rows.length || !rows.every(isRow))) throw new AutonomyValidationError('An exception names rows (or *)');
  const place = value.place;
  if (!place || !['site', 'app', 'item', 'merchant'].includes(place.kind) || typeof place.key !== 'string' || !place.key.trim())
    throw new AutonomyValidationError('An exception names a place: {kind: site|app|item|merchant, key}');
  const cell = value.cell;
  if (cell !== 'block' && !isCell(cell)) throw new AutonomyValidationError('An exception’s cell is do, authorizer, ask or block');
  if (cell === 'authorizer' && rows !== '*' && rows.includes('money')) throw new AutonomyValidationError('Money is never decided by an Authorizer');
  const kinds = Array.isArray(value.kinds) ? value.kinds.filter((kind): kind is ActionKind => (ACTION_KINDS as readonly string[]).includes(kind)) : undefined;
  return { id: typeof value.id === 'string' && value.id ? value.id.slice(0, 64) : `ex_${Math.random().toString(36).slice(2, 10)}`,
    rows: rows === '*' ? '*' : [...new Set(rows)], place: { kind: place.kind, key: place.key.trim().toLowerCase().slice(0, 300) }, cell,
    ...(kinds?.length ? { kinds } : {}), at: Number(value.at) || 0, by: typeof value.by === 'string' ? value.by : '',
    via: (['profile', 'card', 'migration', 'extension', 'api'] as const).find((via) => via === value.via) ?? 'api' };
}

// ── card shortcuts ─────────────────────────────────────────────────────────
export type ShortcutKind = 'here' | 'kind' | 'preset';
export const SHORTCUT_KINDS: readonly ShortcutKind[] = ['here', 'kind', 'preset'];
/** What a card asked about, as its `autonomy` records it. */
export interface CardSubject { row: Row; kind?: string; place?: Place }

/**
 * A card's "Always ▾" applied to the person's settings (a copy is edited):
 * - `here`: an exception Do for this row at this place (this kind of action, when the card names one);
 *   Money's stays within the task's budget, which decide() checks before any table.
 * - `kind`: the row's cell one step looser (Ask me → Authorizer when one is chosen and the row is not Money → Do).
 * - `preset`: the next looser preset (its rows replace any customized ones).
 * Throws when it would change nothing it may.
 */
export function applyShortcut(settings: AutonomySettings, card: CardSubject, shortcut: ShortcutKind,
  { authorizerChosen, by, at }: { authorizerChosen: boolean; by: string; at: number }): AutonomySettings {
  const next = structuredClone(settings) as AutonomySettings;
  if (shortcut === 'here') {
    if (!card.place) throw new AutonomyValidationError('This card names no place to always allow');
    const kind = (ACTION_KINDS as readonly string[]).includes(card.kind ?? '') ? card.kind as ActionKind : undefined;
    next.exceptions = [...next.exceptions, { id: `ex_${Math.random().toString(36).slice(2, 10)}`, rows: [card.row], place: { kind: card.place.kind, key: card.place.key.toLowerCase() },
      cell: 'do', ...(kind ? { kinds: [kind] } : {}), at, by, via: 'card' }];
    return next;
  }
  if (shortcut === 'kind') {
    const looser = looserCell(card.row, tableOf(settings)[card.row], authorizerChosen);
    if (!looser) throw new AutonomyValidationError(`${ROW_LABELS[card.row]} already needs no check`);
    next.cells = { ...next.cells, [card.row]: looser };
    if (PRESETS[next.preset][card.row] === looser) delete next.cells[card.row];
    return next;
  }
  const preset = nextPreset(settings.preset, authorizerChosen);
  if (!preset) throw new AutonomyValidationError('There is no looser preset');
  next.preset = preset;
  next.cells = {};
  return next;
}

// ── a task's field ─────────────────────────────────────────────────────────
/** `params.autonomy`: `same` (the person's table) or a preset the task may not be looser than. */
export type TaskAutonomy = 'same' | Preset;
export const TASK_AUTONOMY_FIELD = 'autonomy';
export const isTaskAutonomy = (value: unknown): value is TaskAutonomy => value === 'same' || isPreset(value);
/** The table a task's field contributes (none for `same`). */
export const taskTable = (value: TaskAutonomy | undefined): Table | undefined => value && value !== 'same' ? { ...PRESETS[value] } : undefined;
/** May a running task's field change from `before` to `after`? Only stricter: `same` → a preset (it may be looser than the person's: the person's table still applies, so it is not loosening), a preset → a stricter one. */
export function taskAutonomyTighter(before: TaskAutonomy | undefined, after: TaskAutonomy): boolean {
  if (!before || before === 'same') return true;
  if (after === 'same') return false;
  return presetStrictness(after) >= presetStrictness(before);
}
