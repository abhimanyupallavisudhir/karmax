/**
 * Phase 2 migration of Autonomy (wiki features/autonomy § Migration; design
 * features/autonomy § Migration, the CEO's never-widen rule): the settings
 * phase 2 replaces become each person's table, once, at boot.
 *
 * - A person's own things — vault items, cards, app accounts, their browsing
 *   relay and their browser — keep exactly what their old Sharing did, as
 *   exceptions at the thing (its `item` place: the item's, card's or
 *   account's id; `relay`, `browser`), only where the table would say otherwise:
 *   `ownTasks` → their own tasks' use (Read; a card's Money: only where it
 *   asked, since a card's own payments follow the Money row now, the owner's
 *   ruling), `decides: avatar` → what asks goes to their Authorizer (never a
 *   card's own Money), a vault item's `reveal: auto` → Security Do there (its
 *   `never` stays the invariant it is), someone else's task → Lending (Do never
 *   lends: it asks, Decision 3).
 * - An app account's answer policy (`mcp-answer-policy`; unset = Ask, for an
 *   MCP server's questions) → an exception for that app's questions (its `app`
 *   place: two accounts of one app, the stricter).
 * - "Approve all I hold" on in every organization the person belongs to →
 *   their Lending row Do (a customized cell; Full when every other row is Do
 *   already). On in some only: kept asking (counted), since the table is the
 *   person's, not per organization. Off with Lending Do in their table (Full,
 *   chosen since phase 1, when Lending judged only their browser): Ask, counted.
 *
 * Nothing is looser after than before (`tests/autonomy-migration-phase2.test.ts`
 * proves it for every combination). Every thing of a kind needing the same:
 * one exception for all of them; more than a person may keep: their rows,
 * stricter (phase2Settings). One person's failure never stops the rest: they
 * are retried at the next boot (the marker waits for them), and only they: each
 * person migrated has a marker of their own, so a retry never rewrites a table
 * its person has changed since.
 */
import type { Store } from '../../store/db.js';
import {
  cellAt, EXCEPTIONS_PER_PERSON, normalizeSettings, placeKeyProblem, PRESETS, ROWS, strictness, tableOf,
  type AutonomySettings, type Cell, type Place, type Preset, type Row,
} from '../../domain/autonomy.js';
import { normalizeSharing, type PersonalSharing } from '../../domain/personal-items.js';
import { autoApproveKey } from '../../domain/task-authorizer.js';
import { CONNECTION_PREFIX, accountSharing } from '../../integrations/connection-requests.js';
import type { ServiceConnection } from '../../integrations/service-connections.js';
import type { ElicitationPolicy } from '../elicitation-policy.js';
import { accountPlace, withAnswerPolicy } from './apps.js';
import { itemPlace, USE_ROW, viewedAt, withPlaceCell, type ThingKind } from './items.js';
import { AutonomyTables } from './tables.js';

export const AUTONOMY_PHASE2_KEY = 'migration:autonomy:phase2:v1';
/** One person migrated (written right after their table): a later boot, retrying someone else, never touches them again. */
export const phase2PersonKey = (userId: string) => `${AUTONOMY_PHASE2_KEY}:${userId}`;

/** One of a person's things as its old settings left it. */
export interface OldThing {
  thing: ThingKind;
  place: Place;
  label: string;
  sharing: Pick<PersonalSharing, 'ownTasks' | 'decides'>;
  /** A vault item's reveal policy. */
  reveal?: 'auto' | 'ask' | 'never';
  /** An app account's answer policy (MCP questions): as stored, else `ask` for an MCP server; absent: none applies. */
  answer?: { policy: ElicitationPolicy; account: Pick<ServiceConnection, 'toolkit' | 'mcp' | 'label'> };
}

export type Source = ThingKind | 'answer';
export interface Phase2Mapped { settings: AutonomySettings; exceptions: Partial<Record<Source, number>>; lending?: 'do' | 'full' | 'pinned';
  /** More than a person may keep: their rows were made stricter instead. */
  rowLevel?: true }

/** What its old settings made each of a thing's rows: the cell (and whether only a stricter one counts). */
export function oldCells(thing: OldThing): Array<{ row: Row; cell: Cell; stricterOnly?: true }> {
  const asked: Cell = thing.sharing.decides === 'avatar' ? 'authorizer' : 'ask';
  const out: Array<{ row: Row; cell: Cell; stricterOnly?: true }> = [];
  const useRow = USE_ROW[thing.thing];
  // A card's own payments: Money, the person's (never an Authorizer's); only "ask" carried over.
  if (thing.thing === 'card') { if (thing.sharing.ownTasks === 'ask') out.push({ row: 'money', cell: 'ask', stricterOnly: true }); }
  // The browser asked its owner for their own task (phase 1 put everyone else's on Lending already).
  else if (thing.thing === 'browser') out.push({ row: useRow, cell: thing.sharing.ownTasks === 'allow' ? 'do' : 'ask' });
  else out.push({ row: useRow, cell: thing.sharing.ownTasks === 'allow' ? 'do' : asked });
  if (thing.thing === 'vault' && thing.reveal && thing.reveal !== 'never') out.push({ row: 'security', cell: thing.reveal === 'auto' ? 'do' : asked });
  if (thing.thing !== 'browser') out.push({ row: 'lending', cell: asked });
  return out;
}

/** The cell decide() reaches at a thing's row: someone else's task never by Do (Decision 3). */
const effective = (settings: AutonomySettings, row: Row, place: Place, base?: Cell) => {
  const at = cellAt(viewedAt(settings, row, base), row, place);
  return row === 'lending' && at === 'do' ? 'ask' : at;
};

/** A kind of thing's ids start so (newId): one exception at `<prefix>*` covers all of a person's things of that kind. */
const ID_PREFIX: Partial<Record<ThingKind, { prefix: string; label: string }>> = {
  vault: { prefix: 'vi_', label: 'All your vault items' }, card: { prefix: 'card_', label: 'All your cards' }, account: { prefix: 'conn_', label: 'All your app accounts' },
};
type Need = { row: Row; cell: Cell };
const ANSWER_CELL: Record<ElicitationPolicy, Cell> = { auto: 'do', avatar: 'authorizer', ask: 'ask' };
/** Money is never an Authorizer's: where a stricter row would say so, it asks. */
const rowCell = (row: Row, cell: Cell): Cell => row === 'money' && cell === 'authorizer' ? 'ask' : cell;

/**
 * One person's table after phase 2: pure (the property test drives it).
 * - Each thing keeps its old settings as exceptions at it, where the table says otherwise. Where most things of a
 *   kind need the same cell at a row, one exception for the kind (`conn_*`: "All your app accounts") and one at each
 *   thing that differs (a thing's own exception wins over its kind's) — only when that cell is at least as strict as
 *   the table's there, since a thing of that kind added later meets it too (stricter than the table, never looser).
 * - A thing whose id no exception can name, or more than a person may keep (EXCEPTIONS_PER_PERSON): their rows
 *   instead (`rowLevel`), each at the strictest any of their things needed — stricter, never looser.
 * - Never refused for size: what still needs an exception after that (their browser, whose own tasks' base is Do; one
 *   of their own exceptions looser than what a thing asked) is kept above the limit rather than dropped.
 */
export function phase2Settings(before: AutonomySettings, all: OldThing[], autoApprove: boolean, at = Date.now()): Phase2Mapped {
  let settings: AutonomySettings = { ...before, cells: { ...before.cells }, exceptions: [...before.exceptions] };
  const who = { by: 'migration', at, via: 'migration' as const };
  let lending: Phase2Mapped['lending'];
  // Approve all I hold: their own tasks' Lending is Do (first, so their things' Lending is judged against it).
  if (autoApprove && tableOf(settings).lending !== 'do') {
    const table = { ...tableOf(settings), lending: 'do' as Cell };
    if (ROWS.every((row) => table[row] === 'do')) { settings = { ...settings, preset: 'full' as Preset, cells: {} }; lending = 'full'; }
    else {
      const { lending: _was, ...rest } = settings.cells;
      settings = { ...settings, cells: PRESETS[settings.preset].lending === 'do' ? rest : { ...rest, lending: 'do' } };
      lending = 'do';
    }
  } else if (!autoApprove && tableOf(settings).lending === 'do') {
    // A table they chose since phase 1 said Lending Do, which judged only others' use of their browser then; their own
    // tasks' requests asked them. Kept asking (counted): only they choose Do for it now.
    settings = { ...settings, cells: { ...settings.cells, lending: 'ask' } };
    lending = 'pinned';
  }
  const base = (thing: OldThing, row: Row): Cell | undefined => thing.thing === 'browser' && row === USE_ROW.browser ? 'do' : undefined;
  /** What a thing's old settings need that `s` does not say yet. */
  const needs = (s: AutonomySettings, thing: OldThing): Need[] => oldCells(thing).filter(({ row, cell, stricterOnly }) => {
    const now = effective(s, row, thing.place, base(thing, row));
    return now !== 'block' && now !== cell && !(stricterOnly && strictness(cell) <= strictness(now)); // a block of theirs holds
  }).map(({ row, cell }) => ({ row, cell }));
  /** Their rows, each at least as strict as every cell these things need (a row never looser than it was). */
  const strictRows = (s: AutonomySettings, of: OldThing[]) => {
    for (const thing of of) for (const { row, cell } of needs(s, thing))
      if (strictness(rowCell(row, cell)) > strictness(tableOf(s)[row])) s = { ...s, cells: { ...s.cells, [row]: rowCell(row, cell) } };
    return s;
  };
  // A thing whose id no exception can name (stored before ids were checked): its needs go to their rows.
  const unnamed = all.filter((t) => placeKeyProblem(t.place));
  const things = all.filter((t) => !placeKeyProblem(t.place));
  if (unnamed.length) settings = strictRows(settings, unnamed);
  // Each app's questions: the strictest policy of the person's accounts of it.
  const RANK: Record<ElicitationPolicy, number> = { auto: 0, avatar: 1, ask: 2 };
  const apps = new Map<string, NonNullable<OldThing['answer']>>();
  for (const { answer } of all) {
    if (!answer) continue;
    const key = accountPlace(answer.account).key;
    const was = apps.get(key);
    if (!was || RANK[answer.policy] > RANK[was.policy]) apps.set(key, answer);
  }

  /** Exceptions at each thing still needing one; counted. */
  const atThings = (s: AutonomySettings, exceptions: Partial<Record<Source, number>>, stricter = false) => {
    for (const thing of things) for (const { row, cell } of needs(s, thing)) {
      // (Their rows instead: what they had let go is dropped, never what they had asked for.)
      if (stricter && strictness(cell) <= strictness(effective(s, row, thing.place, base(thing, row)))) continue;
      s = withPlaceCell(s, thing.place, row, cell, { ...who, label: thing.label }, base(thing, row));
      exceptions[thing.thing] = (exceptions[thing.thing] ?? 0) + 1;
    }
    return s;
  };
  /** Each app's questions as one exception (or, `rows`, or an app no exception can name: its rows stricter where they answered with less). */
  let unnamedApp = false;
  const answers = (s: AutonomySettings, exceptions: Partial<Record<Source, number>>, rows = false) => {
    for (const answer of apps.values()) {
      const place = accountPlace(answer.account);
      const target = ANSWER_CELL[answer.policy];
      const looser = ROWS.filter((row) => { const now = cellAt(s, row, place, 'answer'); return now !== 'block' && strictness(now) < strictness(rowCell(row, target)); });
      const unnamable = !!placeKeyProblem(place);
      if (unnamable) unnamedApp = true;
      if (rows || unnamable) { for (const row of looser) s = { ...s, cells: { ...s.cells, [row]: rowCell(row, target) } }; continue; }
      if (!ROWS.some((row) => { const now = cellAt(s, row, place, 'answer'); return now !== 'block' && now !== target; })) continue;
      // (Normalized at once: an Authorizer's `*` covers every row but Money, which the table then says.)
      s = normalizeSettings(withAnswerPolicy(s, answer.account, answer.policy, who), s.scope);
      // Money's questions are never an Authorizer's: where its row would answer them, they ask.
      if (target === 'authorizer' && cellAt(s, 'money', place, 'answer') === 'do')
        s = { ...s, exceptions: [...s.exceptions, { id: `ex_${Math.random().toString(36).slice(2, 10)}`, rows: ['money'], place, cell: 'ask', kinds: ['answer'], ...who }] };
      exceptions.answer = (exceptions.answer ?? 0) + 1;
    }
    return s;
  };
  const fits = (s: AutonomySettings) => s.exceptions.length <= EXCEPTIONS_PER_PERSON || s.exceptions.length <= before.exceptions.length;
  const done = (s: AutonomySettings, exceptions: Partial<Record<Source, number>>, rowLevel?: boolean): Phase2Mapped =>
    ({ settings: normalizeSettings({ ...s, updatedAt: at, updatedBy: 'migration' }, s.scope), exceptions, ...(lending ? { lending } : {}),
      ...(rowLevel || unnamed.length || unnamedApp ? { rowLevel: true as const } : {}) });

  // 1. Exceptions: at each row, one for a kind where it saves some (most of its things needing the same cell, which is
  //    no looser than the table's there), and one at each thing that still differs.
  let grouped = settings;
  const exceptions: Partial<Record<Source, number>> = {};
  for (const [kind, id] of Object.entries(ID_PREFIX) as Array<[ThingKind, { prefix: string; label: string }]>) {
    const ofKind = things.filter((t) => t.thing === kind);
    // (A thing of the kind whose id no exception can name would meet the group without a rule of its own to win.)
    if (ofKind.length < 2 || !ofKind.every((t) => t.place.kind === 'item' && t.place.key.startsWith(id.prefix))
      || unnamed.some((t) => t.place.key.startsWith(id.prefix))) continue;
    const group: Place = { kind: 'item', key: `${id.prefix}*` };
    for (const row of ROWS) {
      // What each thing should meet at this row: its old setting's cell where it needs one, else what it meets now.
      const now = ofKind.map((t) => effective(grouped, row, t.place));
      const wanted = ofKind.map((t, i) => needs(grouped, t).find((n) => n.row === row)?.cell ?? now[i]!);
      const needing = ofKind.filter((_, i) => wanted[i] !== now[i]).length;
      if (needing < 2) continue;
      const table = effective(grouped, row, { kind: 'item', key: `${id.prefix}\u0000new` });
      const counts = new Map<Cell, number>();
      for (const cell of wanted) if (cell !== 'block') counts.set(cell as Cell, (counts.get(cell as Cell) ?? 0) + 1);
      // The commonest first (a tie: the stricter); never one looser than the table (a thing added later meets it).
      const candidates = [...counts].filter(([cell]) => strictness(rowCell(row, cell)) >= strictness(table))
        .sort((a, b) => b[1] - a[1] || strictness(b[0]) - strictness(a[0])).map(([cell]) => rowCell(row, cell));
      for (const cell of candidates) {
        let trial = withPlaceCell(grouped, group, row, cell, { ...who, label: id.label });
        const differ = ofKind.filter((t, i) => effective(trial, row, t.place) !== wanted[i]);
        if (1 + differ.length >= needing) continue;
        for (const t of differ) trial = withPlaceCell(trial, t.place, row, wanted[ofKind.indexOf(t)] as Cell, { ...who, label: t.label });
        // (Every thing now meets what it wanted: an outlier's own rule wins over its kind's.)
        if (ofKind.some((t, i) => effective(trial, row, t.place) !== wanted[i])) continue;
        grouped = trial;
        exceptions[kind] = (exceptions[kind] ?? 0) + 1 + differ.length;
        break;
      }
    }
  }
  const mapped = answers(atThings(grouped, exceptions), exceptions);
  if (fits(mapped)) return done(mapped, exceptions);

  // 2. Too many: their rows, each at the strictest any thing needed; exceptions only where a rule at a thing still
  //    overrides its row; each app's questions still as an exception of their own (few).
  const rows = strictRows(settings, things);
  const left: Partial<Record<Source, number>> = {};
  const byRows = atThings(rows, left, true);
  const withAnswers = answers(byRows, left);
  if (fits(withAnswers)) return done(withAnswers, left, true);
  // 3. Even those too many: the questions' rows too. What still needs an exception (their browser; one of their own
  //    looser than a thing asked) is kept, above the limit if need be: stricter, never refused.
  const strict: Partial<Record<Source, number>> = {};
  return done(atThings(answers(rows, {}, true), strict, true), strict, true);
}

export interface Phase2Report {
  at: number;
  /** People whose table changed. */
  people: number;
  byPreset: Partial<Record<Preset, number>>;
  /** Exceptions added, by what they came from. */
  exceptions: Partial<Record<Source, number>>;
  /** "Approve all I hold" → Lending Do (`full`: every other row was Do already). */
  lendingDo: number;
  lendingFull: number;
  /** Lending Do in a table without "Approve all I hold": kept asking. */
  lendingPinned: number;
  /** On in some of their organizations, not all: kept asking. */
  autoApprovePartial: number;
  /** More exceptions than a person may keep: their rows were made stricter instead. */
  rowLevel: number;
  /** People whose table could not be written (retried at the next boot: no marker until none fail). */
  failed: string[];
  /** Migrated at an earlier boot (that one had someone fail): left exactly as they are. */
  done: number;
  byOrganization: Record<string, { people: number; byPreset: Partial<Record<Preset, number>>; exceptions: number; lendingDo: number }>;
}

type MigrationStore = Pick<Store, 'kvGet' | 'kvEntries' | 'listOrganizations' | 'listUserCards' | 'listCardOwners'> & Partial<Pick<Store, 'kvSet'>>;

const parse = <T>(raw: string | undefined): T | undefined => { try { return raw ? JSON.parse(raw) as T : undefined; } catch { return undefined; } };

/** Everyone who has one of the things phase 2 maps. */
async function people(store: MigrationStore, accounts: ServiceConnection[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const prefix of ['vault:personal-items:', 'relay:settings:', 'person-browser:settings:'])
    for (const { key } of await store.kvEntries(prefix)) out.add(key.slice(prefix.length));
  for (const { key } of await store.kvEntries('auto-approve:')) {
    const [userId] = key.slice('auto-approve:'.length).split(':');
    if (userId && userId !== 'organization') out.add(userId);
  }
  // Everyone with a table: its Lending row may need keeping as it was.
  for (const { key } of await store.kvEntries('autonomy-table:user:')) out.add(key.slice('autonomy-table:user:'.length));
  for (const account of accounts) if (account.ownerId) out.add(account.ownerId);
  for (const userId of await store.listCardOwners()) out.add(userId);
  out.delete('');
  return out;
}

/** One person's things as stored. */
async function thingsOf(store: MigrationStore, userId: string, accounts: ServiceConnection[]): Promise<OldThing[]> {
  const things: OldThing[] = [];
  for (const item of parse<Array<{ id: string; label?: string; sharing?: unknown; policy?: { reveal?: 'auto' | 'ask' | 'never' } }>>(await store.kvGet(`vault:personal-items:${userId}`)) ?? [])
    things.push({ thing: 'vault', place: itemPlace(item.id), label: item.label ?? item.id, sharing: normalizeSharing(item.sharing), reveal: item.policy?.reveal ?? 'ask' });
  for (const card of (await store.listUserCards(userId)) as Array<{ id: string; label?: string; sharing?: unknown; status?: string }>)
    if (card.status !== 'canceled') things.push({ thing: 'card', place: itemPlace(card.id), label: card.label ?? card.id, sharing: normalizeSharing(card.sharing) });
  for (const account of accounts.filter((a) => a.ownerId === userId)) {
    const stored = parse<{ policy?: ElicitationPolicy }>(await store.kvGet(`mcp-answer-policy:${account.id}`))?.policy;
    const policy = stored === 'auto' || stored === 'avatar' || stored === 'ask' ? stored : account.mcp ? 'ask' : undefined;
    things.push({ thing: 'account', place: itemPlace(account.id), label: account.label, sharing: accountSharing(account),
      ...(policy ? { answer: { policy, account } } : {}) });
  }
  const relay = parse<{ sharing?: unknown }>(await store.kvGet(`relay:settings:${userId}`));
  if (relay) things.push({ thing: 'relay', place: { kind: 'item', key: 'relay' }, label: 'Browsing relay', sharing: normalizeSharing(relay.sharing) });
  const browser = parse<{ sharing?: unknown }>(await store.kvGet(`person-browser:settings:${userId}`));
  if (browser?.sharing) things.push({ thing: 'browser', place: { kind: 'item', key: 'browser' }, label: 'Your browser', sharing: normalizeSharing(browser.sharing) });
  return things;
}

/**
 * Run it once (the marker holds its report); later boots return undefined.
 * `dryRun`: writes nothing and reports what it would do (src/scripts/autonomy-migration-report.ts --phase 2).
 */
export async function migrateAutonomyPhase2(store: MigrationStore, tables: AutonomyTables | undefined,
  { dryRun = false }: { dryRun?: boolean } = {}): Promise<Phase2Report | undefined> {
  if (!dryRun && await store.kvGet(AUTONOMY_PHASE2_KEY)) return undefined;
  if (!dryRun && (!tables || !store.kvSet)) throw new Error('the migration writes through the tables');
  // A dry run reads the tables as stored (no fallback: phase 1 has run wherever this does).
  const read = tables ?? new AutonomyTables(store as never);
  const report: Phase2Report = { at: Date.now(), people: 0, byPreset: {}, exceptions: {}, lendingDo: 0, lendingFull: 0, lendingPinned: 0, autoApprovePartial: 0, rowLevel: 0, failed: [], done: 0, byOrganization: {} };
  const accounts = (await store.kvEntries(CONNECTION_PREFIX)).map(({ value }) => parse<ServiceConnection>(value))
    .filter((a): a is ServiceConnection => !!a?.ownerId && !!a.id);
  for (const userId of await people(store, accounts)) {
    const scope = { kind: 'user' as const, id: userId };
    // Migrated at an earlier boot: what they changed since is theirs (the old fields are stale by now).
    if (await store.kvGet(phase2PersonKey(userId))) { report.done++; continue; }
    const organizations = await store.listOrganizations(userId);
    const on = await Promise.all(organizations.map(async (o) => !!(await store.kvGet(autoApproveKey(userId, o.id)))));
    const autoApprove = on.length > 0 && on.every(Boolean);
    if (!autoApprove && on.some(Boolean)) report.autoApprovePartial++;
    const things = await thingsOf(store, userId, accounts);
    let mapped: Phase2Mapped | undefined;
    // One person's failure never stops the rest (nor leaves them looser: they are retried at the next boot).
    try {
      if (dryRun) mapped = phase2Settings(await read.get(scope), things, autoApprove, report.at);
      else {
        await tables!.change(scope, (before) => (mapped = phase2Settings(before, things, autoApprove, report.at)).settings,
          { by: 'migration', via: 'migration', mayLoosen: true });
        // (A crash between the two re-runs this one person at the next boot, against the table just written.)
        await store.kvSet!(phase2PersonKey(userId), JSON.stringify({ at: report.at }));
      }
    } catch (error) {
      report.failed.push(userId);
      console.error(`  • Autonomy phase 2: ${userId}'s table not written (retried at the next boot): ${(error as Error).message}`);
      continue;
    }
    if (mapped!.rowLevel) report.rowLevel++;
    const added = Object.values(mapped!.exceptions).reduce((sum, n) => sum + (n ?? 0), 0);
    if (!added && !mapped!.lending) continue;
    report.people++;
    const preset = mapped!.settings.preset;
    report.byPreset[preset] = (report.byPreset[preset] ?? 0) + 1;
    for (const [source, n] of Object.entries(mapped!.exceptions)) report.exceptions[source as Source] = (report.exceptions[source as Source] ?? 0) + (n ?? 0);
    if (mapped!.lending === 'do') report.lendingDo++;
    if (mapped!.lending === 'full') report.lendingFull++;
    if (mapped!.lending === 'pinned') report.lendingPinned++;
    for (const organization of organizations) {
      const counts = report.byOrganization[organization.id] ??= { people: 0, byPreset: {}, exceptions: 0, lendingDo: 0 };
      counts.people++;
      counts.byPreset[preset] = (counts.byPreset[preset] ?? 0) + 1;
      counts.exceptions += added;
      if (mapped!.lending === 'do' || mapped!.lending === 'full') counts.lendingDo++;
    }
  }
  if (!dryRun && !report.failed.length) await store.kvSet!(AUTONOMY_PHASE2_KEY, JSON.stringify(report));
  return report;
}
