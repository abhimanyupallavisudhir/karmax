/**
 * Autonomy (wiki features/autonomy): one table per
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

/** The four presets (features/autonomy § The table). Money is never `authorizer`: a payment from the person's money is theirs. */
export const PRESETS: Readonly<Record<Preset, Readonly<Table>>> = {
  careful: { read: 'do', act: 'ask', sensitive: 'ask', security: 'ask', money: 'ask', lending: 'ask' },
  balanced: { read: 'do', act: 'do', sensitive: 'ask', security: 'ask', money: 'ask', lending: 'ask' },
  delegated: { read: 'do', act: 'do', sensitive: 'authorizer', security: 'authorizer', money: 'ask', lending: 'authorizer' },
  // Money `do` = within the task's budget: budgets are invariants outside this table.
  full: { read: 'do', act: 'do', sensitive: 'do', security: 'do', money: 'do', lending: 'do' },
};
export const DEFAULT_PRESET: Preset = 'balanced';

/** Whose table: a person's, an organization's or a project's (phase 4: wiki features/autonomy § Organizations and projects). */
export type ScopeKind = 'user' | 'organization' | 'project';
/**
 * An organization's or a project's presets: a person's, except that Full keeps the Authorizer (the organization's or
 * project's judge) on Security and Lending (features/autonomy § Decisions 2) — with Do, every member's agent would take
 * maintainer-level permissions and organization secrets unchecked. Only an owner, as a person, may set those cells to Do.
 */
export const ORG_PRESETS: Readonly<Record<Preset, Readonly<Table>>> = {
  ...PRESETS,
  full: { ...PRESETS.full, security: 'authorizer', lending: 'authorizer' },
};
/** The presets of a scope's table. */
export const presetsFor = (kind?: ScopeKind): Readonly<Record<Preset, Readonly<Table>>> => kind === 'organization' || kind === 'project' ? ORG_PRESETS : PRESETS;
/** A preset's rows in a scope's table. */
export const presetTable = (preset: Preset, kind?: ScopeKind): Readonly<Table> => presetsFor(kind)[preset];
/** An organization's (or project's) things: their table, never a person's (phase 4). */
export const isOrgScope = (kind?: ScopeKind) => kind === 'organization' || kind === 'project';
/** Rows whose Do an organization's or project's table takes only from an owner, interactively (Decision 2). */
export const OWNER_DO_ROWS: readonly Row[] = ['security', 'lending'];
/** What the console says beside such a Do. */
export const OWNER_DO_WARNING = 'Every member’s agent gets this without a check';
/** A missing organization table: what happened before phase 4 (Full, the judge — else people — on Security and Lending). */
export const ORG_DEFAULT_PRESET: Preset = 'full';

/** The glossary's words for the console (web/app.js mirrors them). */
export const ROW_LABELS: Readonly<Record<Row, string>> = {
  read: 'Read and browse', act: 'Act', sensitive: 'Sensitive places', security: 'Security', money: 'Money', lending: 'Lending access',
};
export const CELL_LABELS: Readonly<Record<ExceptionCell, string>> = { do: 'Do', authorizer: 'Authorizer', ask: 'Ask me', block: 'Blocked' };
export const PRESET_LABELS: Readonly<Record<Preset, string>> = { careful: 'Careful', balanced: 'Balanced', delegated: 'Delegated', full: 'Full' };

/** Where an action happens: a site (host, or host:port for an address), an app, a personal item, a merchant. */
export type Place = { kind: 'site' | 'app' | 'item' | 'merchant'; key: string };
/** What an action is, finer than its row, for exceptions narrower than a row (a site allowed to *open*, downloads on one site). */
export const ACTION_KINDS = ['open', 'download', 'upload', 'send', 'post', 'delete', 'purchase', 'account', 'share',
  // Phase 2's surfaces: a vault item's use or reveal, an app's question (MCP elicitation), lending authority, a new app connection.
  'use', 'reveal', 'answer', 'lend', 'connect',
  // #1786: the agent's JavaScript in a page of the person's browser (the Security row).
  'script'] as const;
export type ActionKind = typeof ACTION_KINDS[number];

export interface Exception {
  id: string;
  /** The rows it covers (`*`: all). */
  rows: Row[] | '*';
  place: Place;
  cell: ExceptionCell;
  /** Only these kinds of action within the rows (absent: all of them). Migration keeps old per-site rules this narrow. */
  kinds?: ActionKind[];
  /** What a person reads for its place (an item's name, an app's): display only, never matched. */
  label?: string;
  at: number; by: string; via: 'profile' | 'card' | 'migration' | 'extension' | 'api';
}

export interface AutonomySettings {
  scope: { kind: ScopeKind; id: string };
  preset: Preset;
  /** Customize: cells that differ from the preset. */
  cells: Partial<Table>;
  exceptions: Exception[];
  burstBrake: boolean;
  /** Stop all (wiki features/autonomy § Stop all): every agent acting for the person is refused, on every surface, until they resume. */
  stopped?: { by: string; at: number };
  /** An organization's: the preset a person who joins it afterwards starts with, when they have no table yet (absent: Balanced). */
  newMembers?: Preset;
  /**
   * An organization's or project's table with a Do on Security or Lending: per row, the owner who set that cell (a user
   * id; an exception's Do is backed by its own `by`). Lending's Do approves at once as them, within what they hold while
   * they are still an owner; each goes with its Do.
   */
  backedBy?: Partial<Record<'security' | 'lending', string>>;
  /** A project's: “Same as organization” — it adds nothing to its organization's table (as a project with none). */
  inherit?: true;
  version: number;
  updatedAt: number;
  updatedBy: string;
}

export const EXCEPTIONS_MAX = 1000;
export const isRow = (value: unknown): value is Row => typeof value === 'string' && (ROWS as readonly string[]).includes(value);
export const isCell = (value: unknown): value is Cell => typeof value === 'string' && (CELLS as readonly string[]).includes(value);
/** What an organization may start its new members on: Balanced (the default) or stricter. */
export const NEW_MEMBER_PRESETS = ['careful', 'balanced'] as const;
export const isPreset = (value: unknown): value is Preset => typeof value === 'string' && (PRESETS_ORDER as readonly string[]).includes(value);

/** 0 = do, 1 = authorizer, 2 = ask, 3 = block: a higher number is stricter. */
export const strictness = (cell: ExceptionCell): number => cell === 'block' ? 3 : CELLS.indexOf(cell);
export const stricter = <C extends ExceptionCell>(a: C, b: C): C => strictness(a) >= strictness(b) ? a : b;
/** Presets from strictest (careful) to loosest (full). */
export const presetStrictness = (preset: Preset): number => PRESETS_ORDER.length - 1 - PRESETS_ORDER.indexOf(preset);

export function defaultSettings(scope: AutonomySettings['scope'], preset: Preset = isOrgScope(scope.kind) ? ORG_DEFAULT_PRESET : DEFAULT_PRESET): AutonomySettings {
  return { scope, preset, cells: {}, exceptions: [], burstBrake: true, version: 0, updatedAt: 0, updatedBy: '' };
}

/** The table a settings record gives: its preset (its scope's: an organization's Full differs), with Customize's cells over it. */
export function tableOf(settings: Pick<AutonomySettings, 'preset' | 'cells'> & { scope?: { kind: ScopeKind } }): Table {
  const out = { ...presetTable(settings.preset, settings.scope?.kind) };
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
export const presetOf = (table: Table, kind?: ScopeKind): Preset | undefined => PRESETS_ORDER.find((preset) => ROWS.every((row) => presetTable(preset, kind)[row] === table[row]));

/** The nearest preset at least as strict as `table` in every row (rounded stricter): the loosest such preset. */
export function nearestStricterPreset(table: Table, kind?: ScopeKind): Preset {
  for (const preset of [...PRESETS_ORDER].reverse()) if (ROWS.every((row) => strictness(presetTable(preset, kind)[row]) >= strictness(table[row]))) return preset;
  return 'careful';
}

// ── places ─────────────────────────────────────────────────────────────────
const covers = (entry: string, host: string) => host === entry || host.endsWith(`.${entry}`);
/** Does an exception's place cover this one? Sites: the key or a subdomain of it (an address with a port: exactly). Others: the same key. */
export function placeCovers(rule: Place, place: Place): boolean {
  if (rule.kind !== place.kind) return false;
  // An item key ending in `*` (`conn_*`: every app account of the person): every item whose id starts so.
  if (rule.kind === 'item' && rule.key.endsWith('*')) return place.key.toLowerCase().startsWith(rule.key.slice(0, -1).toLowerCase());
  if (rule.kind !== 'site') return rule.key.toLowerCase() === place.key.toLowerCase();
  // `*`: every site (the least specific: any site's own exception wins over it).
  if (rule.key === '*') return true;
  const key = rule.key.toLowerCase();
  const host = place.key.toLowerCase();
  return key.includes(':') || host.includes(':') ? key === host : covers(key, host);
}

const matches = (exception: Exception, row: Row, kind?: ActionKind) => (exception.rows === '*' || exception.rows.includes(row))
  && (!exception.kinds || (!!kind && exception.kinds.includes(kind)));
/** An item key covering every item it prefixes (`conn_*`). */
export const isItemGroup = (place: Place) => place.kind === 'item' && place.key.endsWith('*');
/** How specific an exception's place is: its key's length (an item group's: its prefix's, below any item it covers). */
const specificity = (place: Place) => isItemGroup(place) ? place.key.length - 1 : place.key.length;
/** The most specific of `covering` (exceptions already known to cover the place) for `row` and `kind`: the longest key, a narrower `kinds` first on a tie, then the stricter. */
function mostSpecific(covering: readonly Exception[], row: Row, kind?: ActionKind): Exception | undefined {
  let best: Exception | undefined;
  for (const exception of covering) {
    if (!matches(exception, row, kind)) continue;
    const length = specificity(exception.place), bestLength = best ? specificity(best.place) : -1;
    if (!best || length > bestLength
      || (length === bestLength && (!!exception.kinds && !best.kinds || strictness(exception.cell) > strictness(best.cell)))) best = exception;
  }
  return best;
}
/** What decides `row` (and `kind`) among `covering`, before the table: a block covering the place, else the most specific exception. */
type CellParts = { block: boolean; best?: Exception };
function cellParts(covering: readonly Exception[], row: Row, kind?: ActionKind): CellParts {
  return { block: covering.some((exception) => exception.cell === 'block' && matches(exception, row, kind)), best: mostSpecific(covering, row, kind) };
}
/** The cell from its parts, at a place whose sensitive entry is `specificLength` long (0: not sensitive). */
function cellOfParts({ block, best }: CellParts, table: Table, row: Row, specificLength: number): ExceptionCell {
  if (block) return 'block';
  if (best && specificLength && strictness(best.cell) < strictness(table[row]) && best.place.key.length < specificLength) return table[row];
  return best?.cell ?? table[row];
}
/**
 * THE cell (decide() and isTighter both evaluate through it): a block covering the place wins; else
 * the most specific exception, unless the place is a sensitive entry (`specific`: its sites.json
 * entry) and the exception would loosen it from a rule broader than that entry — an allow of
 * google.com never reaches mail.google.com; a stricter rule always does; else the table.
 */
function cellFrom(covering: readonly Exception[], table: Table, row: Row, specific: string | undefined, kind?: ActionKind): ExceptionCell {
  return cellOfParts(cellParts(covering, row, kind), table, row, specific?.length ?? 0);
}
const coveringOf = (exceptions: readonly Exception[], place: Place | undefined) => place ? exceptions.filter((exception) => placeCovers(exception.place, place)) : [];
/** coveringOf, indexed: a site's covering rules are those keyed by one of its domain suffixes (or `*`), found by lookup, not by a scan. */
function coveringIndex(exceptions: readonly Exception[]): (place: Place) => Exception[] {
  const byKey = new Map<string, Exception[]>();
  const groups: Exception[] = [];
  for (const e of exceptions) {
    if (isItemGroup(e.place)) { groups.push(e); continue; }
    const key = `${e.place.kind}:${e.place.key.toLowerCase()}`; byKey.set(key, [...(byKey.get(key) ?? []), e]);
  }
  return (place) => {
    const host = place.key.toLowerCase();
    if (place.kind === 'item') return [...(byKey.get(`item:${host}`) ?? []), ...groups.filter((e) => placeCovers(e.place, place))];
    if (place.kind !== 'site') return byKey.get(`${place.kind}:${host}`) ?? [];
    const out = [...(byKey.get('site:*') ?? [])];
    if (host.includes(':')) return [...out, ...(byKey.get(`site:${host}`) ?? [])];
    for (let suffix = host; ; ) {
      out.push(...(byKey.get(`site:${suffix}`) ?? []));
      const dot = suffix.indexOf('.');
      if (dot < 0) break;
      suffix = suffix.slice(dot + 1);
    }
    return out.filter((e) => placeCovers(e.place, place));
  };
}

/** The exception that decides `row` (and `kind`) at `place`: the most specific covering one (longest key), a narrower `kinds` first on a tie. */
export function exceptionFor(exceptions: readonly Exception[], row: Row, place: Place | undefined, kind?: ActionKind): Exception | undefined {
  return mostSpecific(coveringOf(exceptions, place), row, kind);
}

/** The cell for `row` (and `kind`) at `place` in a person's settings: the table's, unless an exception covers the place. A block exception covers every row. */
export function cellAt(settings: Pick<AutonomySettings, 'preset' | 'cells' | 'exceptions'>, row: Row, place?: Place & { specific?: string }, kind?: ActionKind): ExceptionCell {
  return cellFrom(coveringOf(settings.exceptions, place), tableOf(settings), row, place?.specific, kind);
}

/**
 * The cell at an organization's or project's thing (phase 4): as cellAt, but where no exception of the table covers
 * the place for this row and kind, the thing's own setting (`own`: a vault item's use/reveal policy) stands in for the
 * row — it is the thing's exception, kept on the thing — except where the row is Ask: that is an admin's cap on
 * members' use of the organization's things, which no thing's own setting gets past.
 */
export function cellAtThing(settings: Pick<AutonomySettings, 'preset' | 'cells' | 'exceptions'> & { scope?: { kind: ScopeKind } }, row: Row,
  place: (Place & { specific?: string }) | undefined, kind: ActionKind | undefined, own: ExceptionCell | undefined): ExceptionCell {
  const parts = cellParts(coveringOf(settings.exceptions, place), row, kind);
  if (own !== undefined && !parts.block && !parts.best) { const row_ = tableOf(settings)[row]; return row_ === 'ask' ? 'ask' : own; }
  return cellOfParts(parts, tableOf(settings), row, place?.specific?.length ?? 0);
}

/**
 * Who backs a table's Do on an owner-only row for this action: the exception's owner when an exception decides it, else
 * the cell's (`backedBy`). Undefined: no Do there, or nobody recorded.
 */
export function ownerDoBacker(settings: AutonomySettings, row: 'security' | 'lending', place?: Place & { specific?: string }, kind?: ActionKind): string | undefined {
  const best = cellParts(coveringOf(settings.exceptions, place), row, kind).best;
  if (best) return best.cell === 'do' && best.by ? best.by.replace(/^user:/, '') : undefined;
  return tableOf(settings)[row] === 'do' ? settings.backedBy?.[row] : undefined;
}

/** Whether an organization's or project's table lets anything go on Security or Lending without a check (a cell or an exception Do). */
export function hasOwnerDo(settings: AutonomySettings): boolean {
  if (!isOrgScope(settings.scope.kind)) return false;
  const table = tableOf(settings);
  return OWNER_DO_ROWS.some((row) => table[row] === 'do')
    || settings.exceptions.some((e) => e.cell === 'do' && (e.rows === '*' || e.rows.some((row) => OWNER_DO_ROWS.includes(row))));
}

/**
 * The rows `after` newly lets go without a check that only an owner may (OWNER_DO_ROWS at an organization's or
 * project's table: a Do cell, or an exception Do covering one): empty for a person's table, or none added.
 */
export function ownerDoAdded(before: AutonomySettings, after: AutonomySettings): Row[] {
  if (!isOrgScope(after.scope.kind)) return [];
  const was = tableOf(before), now = tableOf(after);
  const rows = new Set<Row>(OWNER_DO_ROWS.filter((row) => now[row] === 'do' && was[row] !== 'do'));
  for (const e of exceptionChanges(before, after).added)
    if (e.cell === 'do') for (const row of OWNER_DO_ROWS) if (e.rows === '*' || e.rows.includes(row)) rows.add(row);
  return [...rows];
}

// ── tighter / looser ───────────────────────────────────────────────────────
const exceptionSignature = (e: Exception) => JSON.stringify([e.rows === '*' ? '*' : [...e.rows].sort(), e.place.kind, e.place.key.toLowerCase(), e.cell, e.kinds ? [...e.kinds].sort() : null]);
/**
 * A host no exception names: only `*` covers it (an empty key: no rule's key covers it, since keys are
 * never empty). Never a made-up host name, which a rule keyed like it would also cover.
 */
export const UNNAMED_SITE: Place = Object.freeze({ kind: 'site', key: '' }) as Place;

/** The exceptions `after` adds and the ones it drops, by what they say (a multiset difference; ids do not count). */
export function exceptionChanges(before: AutonomySettings, after: AutonomySettings): { added: Exception[]; removed: Exception[] } {
  const count = new Map<string, number>();
  for (const e of before.exceptions) { const key = exceptionSignature(e); count.set(key, (count.get(key) ?? 0) + 1); }
  const added: Exception[] = [];
  for (const e of after.exceptions) {
    const key = exceptionSignature(e), n = count.get(key) ?? 0;
    if (n > 0) count.set(key, n - 1); else added.push(e);
  }
  const removed: Exception[] = [];
  for (const e of before.exceptions) {
    const key = exceptionSignature(e), n = count.get(key) ?? 0;
    if (n > 0) { removed.push(e); count.set(key, n - 1); }
  }
  return { added, removed };
}

/**
 * Do `after`'s exceptions leave every place no looser than `before`'s (tables compared by the caller)?
 * Evaluated through cellParts/cellOfParts, as decide() evaluates, at every place a changed exception covers:
 * - a site's cell is decided by the exceptions covering it, so every host is judged like the longest
 *   key either side names that covers it, and a host no key names (UNNAMED_SITE) when `*` changed;
 * - each as an ordinary host and as a sensitive one at every entry length that changes which
 *   exception may loosen it (the step points of cellOfParts: 1 and each side's best key + 1);
 * - every kind an exception narrows to, and none.
 * Cost: places × rows × kinds × the exceptions covering each place: bounded by the caps on a change
 * (EXCEPTIONS_PER_PERSON exceptions, keys of at most SITE_KEY_LABELS labels).
 */
function exceptionsTighter(before: AutonomySettings, after: AutonomySettings, tableBefore: Table, tableAfter: Table): boolean {
  const { added, removed } = exceptionChanges(before, after);
  const changed = [...added, ...removed];
  if (!changed.length) return true;
  const kinds = new Set<ActionKind | undefined>([undefined]);
  for (const e of [...before.exceptions, ...after.exceptions]) for (const kind of e.kinds ?? []) kinds.add(kind);
  const named = new Map<string, Place>();
  for (const e of [...before.exceptions, ...after.exceptions])
    if (e.place.key !== '*' || e.place.kind !== 'site') named.set(`${e.place.kind}:${e.place.key.toLowerCase()}`, e.place);
  if (changed.some((e) => e.place.kind === 'site' && e.place.key === '*')) named.set('site:', UNNAMED_SITE);
  // An item group that changed: also an item of it no exception names (its prefix and a character no id has).
  for (const e of changed) if (isItemGroup(e.place)) { const key = `${e.place.key.slice(0, -1).toLowerCase()} `; named.set(`item:${key}`, { kind: 'item', key }); }
  const indexBefore = coveringIndex(before.exceptions), indexAfter = coveringIndex(after.exceptions), indexChanged = coveringIndex(changed);
  const forRow = (list: readonly Exception[], row: Row) => list.filter((e) => e.rows === '*' || e.rows.includes(row));
  for (const place of named.values()) {
    const touching = indexChanged(place);
    if (!touching.length) continue;
    const coverBefore = indexBefore(place), coverAfter = indexAfter(place);
    // Only a (row, kind) some changed exception matches can change (the rest compare equal sets, over a table
    // the caller found no looser): its rows, and its kinds (all of them when one names none).
    const rows = new Set<Row>(touching.flatMap((e) => e.rows === '*' ? [...ROWS] : e.rows));
    const touchedKinds = touching.some((e) => !e.kinds) ? kinds : new Set<ActionKind | undefined>(touching.flatMap((e) => e.kinds ?? []));
    for (const row of rows) {
      const rowBefore = forRow(coverBefore, row), rowAfter = forRow(coverAfter, row);
      for (const kind of touchedKinds) {
        const partsBefore = cellParts(rowBefore, row, kind), partsAfter = cellParts(rowAfter, row, kind);
        const lengths = place.kind !== 'site' ? [0] : [0, 1, (partsBefore.best?.place.key.length ?? 0) + 1, (partsAfter.best?.place.key.length ?? 0) + 1];
        for (const length of lengths)
          if (strictness(cellOfParts(partsAfter, tableAfter, row, length)) < strictness(cellOfParts(partsBefore, tableBefore, row, length))) return false;
      }
    }
  }
  return true;
}

/**
 * What `after` loosens compared with `before`, in words (for a refusal), or undefined when it is no
 * looser anywhere (features/autonomy § Decisions 6): the preset may only move stricter, the table
 * may only tighten row by row, turning the burst brake off is loosening, and every place keeps a
 * cell at least as strict. One evaluation: callers ask this once per change.
 */
/** {@link loosening}'s answer when a project starts running itself (its Full). */
export const PROJECT_RUNS_ITSELF = 'let the project run itself';
export function loosening(before: AutonomySettings, after: AutonomySettings,
  /** The project's organization runs itself: its projects' questions are already its judge's, so a project's Full adds no loosening of its own. */
  { organizationRunsItself = false }: { organizationRunsItself?: boolean } = {}): string | undefined {
  // A project that starts running itself (its Full: questions with no answer policy go to its judge, not people) loosens,
  // whatever it followed before — Same as organization included.
  const runsItself = (settings: AutonomySettings) => settings.scope?.kind === 'project' && settings.preset === 'full' && !settings.inherit;
  if (!organizationRunsItself && runsItself(after) && !runsItself(before)) return PROJECT_RUNS_ITSELF;
  // A project following its organization adds nothing: any table it takes only adds limits; dropping one may loosen.
  if (before.inherit) return undefined;
  if (after.inherit) return 'follow the organization’s table';
  if (presetStrictness(after.preset) < presetStrictness(before.preset)) return `switch to ${PRESET_LABELS[after.preset]}`;
  if (before.stopped && !after.stopped) return 'let agents act for you again';
  if (before.burstBrake && !after.burstBrake) return 'turn the burst brake off';
  if (presetStrictness(after.newMembers ?? DEFAULT_PRESET) < presetStrictness(before.newMembers ?? DEFAULT_PRESET)) return `start new members on ${PRESET_LABELS[after.newMembers!]}`;
  const tableBefore = tableOf(before), tableAfter = tableOf(after);
  const row = ROWS.find((r) => strictness(tableAfter[r]) < strictness(tableBefore[r]));
  if (row) return `let agents ${ROW_LABELS[row].toLowerCase()} with less checking`;
  return exceptionsTighter(before, after, tableBefore, tableAfter) ? undefined : 'loosen an exception';
}

/** Is `after` no looser than `before` anywhere? (`loosening` says what, in one evaluation.) */
export const isTighter = (before: AutonomySettings, after: AutonomySettings): boolean => loosening(before, after) === undefined;

// ── what a change may write ────────────────────────────────────────────────
/** Exceptions a person keeps at most (written by anyone; older stored tables are still read up to EXCEPTIONS_MAX). */
export const EXCEPTIONS_PER_PERSON = 300;
/** Exceptions one change by someone who may only tighten (an agent) may add, drop or edit. */
export const EXCEPTIONS_PER_AGENT_CHANGE = 20;
/** Labels a site key may have at most (a.b.c.d.e.f.example.com is 8). */
export const SITE_KEY_LABELS = 8;
const RESERVED_TLDS = new Set(['invalid', 'localhost', 'test']);
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
/**
 * Why a site key is not one an exception can name, or undefined: `*`; a public host (2–8 LDH labels,
 * not a bare top-level domain, not under .invalid, .localhost or .test); an IPv4 address; or a host,
 * IPv4 or bracketed IPv6 address with a port (matched exactly, so it covers nothing else).
 */
export function siteKeyProblem(key: string): string | undefined {
  if (key === '*') return undefined;
  const port = /^(.+):(\d{1,5})$/.exec(key);
  const host = port ? port[1]! : key;
  if (port && /^\[[0-9a-f:]+\]$/.test(host)) return undefined;
  if (IPV4.test(host)) return undefined;
  const labels = host.split('.');
  const plausible = labels.every((label) => LABEL.test(label)) && labels.length <= SITE_KEY_LABELS
    && (port ? true : labels.length >= 2 && !RESERVED_TLDS.has(labels.at(-1)!) && !/^\d+$/.test(labels.at(-1)!));
  return plausible ? undefined : `${key} is not a site an exception can name (a public host such as shop.example.com, at most ${SITE_KEY_LABELS} labels)`;
}

const APP_KEY = /^[a-z0-9][a-z0-9_.:/-]{0,119}$/;
const ITEM_KEY = /^[a-z0-9][a-z0-9_:-]{0,79}$/;
/** An item key, or a group of them: an id's prefix of at least 3 characters and `*` (`conn_*`). */
const ITEM_GROUP_KEY = /^[a-z0-9][a-z0-9_:-]{2,79}\*$/;
/** Why a place's key is not one an exception can name, or undefined: a site (siteKeyProblem), an app (its catalogue id, `mcp:<server>` or a toolkit), an item's or a merchant's id. */
export function placeKeyProblem(place: Place): string | undefined {
  if (place.kind === 'site') return siteKeyProblem(place.key);
  if (place.kind === 'app') return APP_KEY.test(place.key) ? undefined : `${place.key.slice(0, 60)} is not an app an exception can name`;
  if (place.kind === 'item') return ITEM_KEY.test(place.key) || ITEM_GROUP_KEY.test(place.key) ? undefined : `${place.key.slice(0, 60)} is not an item an exception can name`;
  return siteKeyProblem(place.key) && !ITEM_KEY.test(place.key) ? `${place.key.slice(0, 60)} is not a merchant an exception can name` : undefined;
}

/**
 * What may not be written, or undefined: new site keys must be plausible (siteKeyProblem), a person
 * keeps at most EXCEPTIONS_PER_PERSON exceptions, and someone who may only tighten changes at most
 * EXCEPTIONS_PER_AGENT_CHANGE (added, removed or edited) at a time. These bound isTighter's work.
 */
export function changeProblem(before: AutonomySettings, after: AutonomySettings, { mayLoosen, restoring = false, migrating = false }: { mayLoosen: boolean;
  /** Undo: back to a table that was stored before (its keys and size were accepted then, or by the migration). */
  restoring?: boolean;
  /** A migration keeping what someone's old settings asked: never refused for size (it keeps the strictest it can). */
  migrating?: boolean }): string | undefined {
  const { added, removed } = exceptionChanges(before, after);
  if (!restoring) for (const e of added) { const problem = placeKeyProblem(e.place); if (problem) return problem; }
  if (!restoring && !migrating && after.exceptions.length > EXCEPTIONS_PER_PERSON && after.exceptions.length > before.exceptions.length)
    return `At most ${EXCEPTIONS_PER_PERSON} exceptions: remove some first (Profile → Autonomy), or set the table instead`;
  if (!mayLoosen && Math.max(added.length, removed.length) > EXCEPTIONS_PER_AGENT_CHANGE)
    return `At most ${EXCEPTIONS_PER_AGENT_CHANGE} exceptions changed at a time`;
  return undefined;
}

// ── the card shortcuts ─────────────────────────────────────────────────────
/** One step looser, for "Always allow <kind>": ask → authorizer (when one is chosen and the row is not Money) → do. */
export function looserCell(row: Row, cell: Cell, authorizerChosen: boolean): Cell | undefined {
  if (cell === 'ask') return authorizerChosen && row !== 'money' ? 'authorizer' : 'do';
  if (cell === 'authorizer') return 'do';
  return undefined;
}

/** The next looser preset, for "Switch to <next>" (Delegated needs an Authorizer: without one it is skipped). */
/** The next looser preset, never skipping one (Delegated without an Authorizer is offered as “needs an Authorizer”, not passed over). */
export function nextPreset(preset: Preset): Preset | undefined {
  return PRESETS_ORDER[PRESETS_ORDER.indexOf(preset) + 1];
}
/** Does switching to this preset need an Authorizer first (its rows name one)? An organization's never: with no judge, people decide. */
export const presetNeedsAuthorizer = (preset: Preset, kind?: ScopeKind) => !isOrgScope(kind) && ROWS.some((row) => PRESETS[preset][row] === 'authorizer');

const CELL_PHRASE: Record<Cell, string> = { do: 'Do', authorizer: 'Authorizer', ask: 'Ask me' };
/** An organization's or project's cells, as its Settings names them: its Authorizer is the Approver; Ask asks people. */
const ORG_CELL_PHRASE: Record<Cell, string> = { do: 'Do', authorizer: 'Approver', ask: 'Ask' };
/** One line saying which rows change between two tables, grouped by their new cell ("Sensitive places, Security, Lending access: Authorizer"). */
export function tableDiff(from: Table, to: Table, kind?: ScopeKind): string {
  const phrase = kind && isOrgScope(kind) ? ORG_CELL_PHRASE : CELL_PHRASE;
  const groups = new Map<Cell, Row[]>();
  for (const row of ROWS) if (from[row] !== to[row]) groups.set(to[row], [...(groups.get(to[row]) ?? []), row]);
  if (!groups.size) return 'Nothing changes';
  return [...groups].map(([cell, rows]) => `${rows.map((row) => ROW_LABELS[row]).join(', ')}: ${phrase[cell]}`).join(' · ');
}

/** One line for a change in the history ("Preset: Balanced → Delegated", "Exception: shop.example · Money · Do"). */
export function changeSummary(before: AutonomySettings | undefined, after: AutonomySettings): string {
  const parts: string[] = [];
  // A person's first table: what it changed from its preset as is, else the preset itself.
  if (!before) {
    const changed = changeSummary({ ...after, cells: {}, exceptions: [] }, after);
    return changed === 'No change' ? `Preset: ${PRESET_LABELS[after.preset]}` : changed;
  }
  if (!!before.inherit !== !!after.inherit || (after.inherit && before.inherit)) {
    const label = (s: AutonomySettings) => s.inherit ? 'Same as organization' : PRESET_LABELS[s.preset];
    return label(before) === label(after) ? 'No change' : `Preset: ${label(before)} → ${label(after)}`;
  }
  if (before.preset !== after.preset) parts.push(`Preset: ${PRESET_LABELS[before.preset]} → ${PRESET_LABELS[after.preset]}`);
  const diff = tableDiff(tableOf(before), tableOf(after), after.scope?.kind);
  if (diff !== 'Nothing changes' && before.preset === after.preset) parts.push(diff);
  const ids = new Set(before.exceptions.map((e) => e.id));
  const kept = new Set(after.exceptions.map((e) => e.id));
  const rows = (e: AutonomySettings['exceptions'][number]) => e.rows === '*' ? 'Everything' : e.rows.map((row) => ROW_LABELS[row]).join(', ');
  for (const e of after.exceptions) if (!ids.has(e.id)) parts.push(`Exception: ${e.place.key} · ${rows(e)} · ${e.cell !== 'block' && after.scope && isOrgScope(after.scope.kind) ? ORG_CELL_PHRASE[e.cell] : CELL_LABELS[e.cell]}`);
  for (const e of before.exceptions) if (!kept.has(e.id)) parts.push(`Exception removed: ${e.place.key} · ${rows(e)}`);
  if (before.burstBrake !== after.burstBrake) parts.push(`Burst brake ${after.burstBrake ? 'on' : 'off'}`);
  if ((before.newMembers ?? DEFAULT_PRESET) !== (after.newMembers ?? DEFAULT_PRESET))
    parts.push(`New members: ${PRESET_LABELS[before.newMembers ?? DEFAULT_PRESET]} → ${PRESET_LABELS[after.newMembers ?? DEFAULT_PRESET]}`);
  if (!before.stopped !== !after.stopped) parts.push(after.stopped ? 'Stopped all agents' : 'Let agents act again');
  return parts.join(' · ') || 'No change';
}

/** The preview of switching presets, as the card shows it. */
export function presetPreview(settings: Pick<AutonomySettings, 'preset' | 'cells'> & { scope?: { kind: ScopeKind } }, to: Preset): string {
  return tableDiff(tableOf(settings), presetTable(to, settings.scope?.kind), settings.scope?.kind);
}

// ── validation ─────────────────────────────────────────────────────────────
export class AutonomyValidationError extends Error {}

/** A settings record as stored or sent, made safe: unknown values refused, Money never `authorizer`. */
export function normalizeSettings(raw: unknown, scope: AutonomySettings['scope']): AutonomySettings {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Partial<AutonomySettings>;
  // A preset named is one of the four: an unknown one (a typo, “Careful”) is refused, never read as the default (which may be looser).
  if (value.preset !== undefined && !isPreset(value.preset)) throw new AutonomyValidationError('preset must be careful, balanced, delegated or full');
  const out = defaultSettings(scope, value.preset ?? (isOrgScope(scope.kind) ? ORG_DEFAULT_PRESET : DEFAULT_PRESET));
  for (const row of ROWS) {
    const cell = value.cells?.[row];
    if (cell === undefined) continue;
    if (!isCell(cell)) throw new AutonomyValidationError(`${row} must be do, authorizer or ask`);
    if (row === 'money' && cell === 'authorizer') throw new AutonomyValidationError('Money is never decided by an Authorizer: do or ask');
    if (cell !== presetTable(out.preset, scope.kind)[row]) out.cells[row] = cell;
  }
  const exceptions = Array.isArray(value.exceptions) ? value.exceptions : [];
  if (exceptions.length > EXCEPTIONS_MAX) throw new AutonomyValidationError(`At most ${EXCEPTIONS_MAX} exceptions`);
  out.exceptions = exceptions.map(normalizeException);
  out.burstBrake = value.burstBrake !== false;
  if (scope.kind === 'organization' && value.newMembers !== undefined) {
    // It may make a newcomer stricter, never looser: their table is theirs, for every organization they belong to.
    if (!(NEW_MEMBER_PRESETS as readonly unknown[]).includes(value.newMembers)) throw new AutonomyValidationError('newMembers must be careful or balanced');
    if (value.newMembers !== DEFAULT_PRESET) out.newMembers = value.newMembers;
  }
  if (isOrgScope(scope.kind) && value.backedBy) {
    // One owner for the table (before each row kept its own): theirs for each row.
    const raw = typeof value.backedBy === 'string' ? { security: value.backedBy, lending: value.backedBy } : value.backedBy as Record<string, unknown>;
    const backed: NonNullable<AutonomySettings['backedBy']> = {};
    for (const row of OWNER_DO_ROWS as Array<'security' | 'lending'>) if (typeof raw[row] === 'string' && raw[row]) backed[row] = raw[row] as string;
    if (Object.keys(backed).length) out.backedBy = backed;
  }
  // “Same as organization”: nothing of its own is kept (a project only).
  if (scope.kind === 'project' && value.inherit === true) {
    Object.assign(out, { preset: ORG_DEFAULT_PRESET, cells: {}, exceptions: [], inherit: true });
    delete out.backedBy;
  }
  const stopped = value.stopped as { by?: unknown; at?: unknown } | undefined;
  if (stopped && typeof stopped === 'object') out.stopped = { by: typeof stopped.by === 'string' ? stopped.by : '', at: Number(stopped.at) || 0 };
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
  // “Every row” to the Authorizer: every row but Money (a payment from the person's money is theirs).
  const named = cell === 'authorizer' && rows === '*' ? ROWS.filter((row) => row !== 'money') : rows;
  const kinds = Array.isArray(value.kinds) ? value.kinds.filter((kind): kind is ActionKind => (ACTION_KINDS as readonly string[]).includes(kind)) : undefined;
  return { id: typeof value.id === 'string' && value.id ? value.id.slice(0, 64) : `ex_${Math.random().toString(36).slice(2, 10)}`,
    rows: named === '*' ? '*' : [...new Set(named)], place: { kind: place.kind, key: place.key.trim().toLowerCase().slice(0, 300) }, cell,
    ...(kinds?.length ? { kinds } : {}), ...(typeof value.label === 'string' && value.label.trim() ? { label: value.label.trim().slice(0, 120) } : {}),
    at: Number(value.at) || 0, by: typeof value.by === 'string' ? value.by : '',
    via: (['profile', 'card', 'migration', 'extension', 'api'] as const).find((via) => via === value.via) ?? 'api' };
}

// ── card shortcuts ─────────────────────────────────────────────────────────
export type ShortcutKind = 'here' | 'kind' | 'preset';
export const SHORTCUT_KINDS: readonly ShortcutKind[] = ['here', 'kind', 'preset'];
/** What a card asked about, as its `autonomy` records it. */
export interface CardSubject { row: Row; kind?: string; place?: Place & { label?: string } }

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
    const key = card.place.key.toLowerCase();
    // A stricter rule for this very thing here (same place, same kinds) would still win the tie: this row leaves it.
    const same = (e: Exception) => e.place.kind === card.place!.kind && e.place.key.toLowerCase() === key && e.cell !== 'block' && e.cell !== 'do'
      && JSON.stringify([...(e.kinds ?? [])].sort()) === JSON.stringify(kind ? [kind] : []) && (e.rows === '*' || e.rows.includes(card.row));
    next.exceptions = next.exceptions.flatMap((e) => {
      if (!same(e)) return [e];
      const rows = (e.rows === '*' ? [...ROWS] : e.rows).filter((row) => row !== card.row);
      return rows.length ? [{ ...e, rows }] : [];
    });
    next.exceptions = [...next.exceptions, { id: `ex_${Math.random().toString(36).slice(2, 10)}`, rows: [card.row], place: { kind: card.place.kind, key },
      cell: 'do', ...(kind ? { kinds: [kind] } : {}), ...(card.place.label ? { label: card.place.label.slice(0, 120) } : {}), at, by, via: 'card' }];
    return next;
  }
  if (shortcut === 'kind') {
    const looser = looserCell(card.row, tableOf(settings)[card.row], authorizerChosen);
    if (!looser) throw new AutonomyValidationError(`${ROW_LABELS[card.row]} is already Do`);
    next.cells = { ...next.cells, [card.row]: looser };
    if (presetTable(next.preset, settings.scope.kind)[card.row] === looser) delete next.cells[card.row];
    return next;
  }
  const preset = nextPreset(settings.preset);
  if (!preset) throw new AutonomyValidationError('There is no looser preset');
  if (presetNeedsAuthorizer(preset, settings.scope.kind) && !authorizerChosen) throw new AutonomyValidationError(`${PRESET_LABELS[preset]} needs an Authorizer: choose one first`);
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
