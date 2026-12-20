/**
 * Phase 2 migration of Autonomy (wiki features/autonomy § Migration; design
 * planned/autonomy § Migration, the CEO's never-widen rule): the settings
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
 * proves it for every combination). The old fields stay stored as they were,
 * read by nothing in this release: a rollback finds them untouched.
 */
import type { Store } from '../../store/db.js';
import {
  cellAt, normalizeSettings, PRESETS, ROWS, strictness, tableOf,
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
export interface Phase2Mapped { settings: AutonomySettings; exceptions: Partial<Record<Source, number>>; lending?: 'do' | 'full' | 'pinned' }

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

/** One person's table after phase 2: pure (the property test drives it). */
export function phase2Settings(before: AutonomySettings, things: OldThing[], autoApprove: boolean, at = Date.now()): Phase2Mapped {
  let settings: AutonomySettings = { ...before, cells: { ...before.cells }, exceptions: [...before.exceptions] };
  const exceptions: Partial<Record<Source, number>> = {};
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
  for (const thing of things) {
    // A browser's own-task use is not its Read row's (its sites are): Do unless an exception there says otherwise.
    const base = (row: Row): Cell | undefined => thing.thing === 'browser' && row === USE_ROW.browser ? 'do' : undefined;
    for (const { row, cell, stricterOnly } of oldCells(thing)) {
      const now = effective(settings, row, thing.place, base(row));
      if (now === 'block' || now === cell) continue; // a block of theirs holds; the table already says it
      if (stricterOnly && strictness(cell) <= strictness(now)) continue;
      settings = withPlaceCell(settings, thing.place, row, cell, { ...who, label: thing.label }, base(row));
      if (effective(settings, row, thing.place, base(row)) !== cell) continue; // (never: withPlaceCell sets exactly it)
      exceptions[thing.thing] = (exceptions[thing.thing] ?? 0) + 1;
    }
  }
  // Each app's questions: the strictest policy of the person's accounts of it.
  const RANK: Record<ElicitationPolicy, number> = { auto: 0, avatar: 1, ask: 2 };
  const apps = new Map<string, NonNullable<OldThing['answer']>>();
  for (const { answer } of things) {
    if (!answer) continue;
    const key = accountPlace(answer.account).key;
    const was = apps.get(key);
    if (!was || RANK[answer.policy] > RANK[was.policy]) apps.set(key, answer);
  }
  for (const answer of apps.values()) {
    const place = accountPlace(answer.account);
    const target: Cell = answer.policy === 'auto' ? 'do' : answer.policy === 'avatar' ? 'authorizer' : 'ask';
    if (ROWS.some((row) => { const now = cellAt(settings, row, place, 'answer'); return now !== 'block' && now !== target; })) {
      // (Normalized at once: an Authorizer's `*` covers every row but Money, which the table then says.)
      settings = normalizeSettings(withAnswerPolicy(settings, answer.account, answer.policy, who), settings.scope);
      // Money's questions are never an Authorizer's: where its row would answer them, they ask.
      if (target === 'authorizer' && cellAt(settings, 'money', place, 'answer') === 'do')
        settings = { ...settings, exceptions: [...settings.exceptions, { id: `ex_${Math.random().toString(36).slice(2, 10)}`, rows: ['money'], place, cell: 'ask', kinds: ['answer'], ...who }] };
      exceptions.answer = (exceptions.answer ?? 0) + 1;
    }
  }
  return { settings: normalizeSettings({ ...settings, updatedAt: at, updatedBy: 'migration' }, settings.scope), exceptions, ...(lending ? { lending } : {}) };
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
  const report: Phase2Report = { at: Date.now(), people: 0, byPreset: {}, exceptions: {}, lendingDo: 0, lendingFull: 0, lendingPinned: 0, autoApprovePartial: 0, byOrganization: {} };
  const accounts = (await store.kvEntries(CONNECTION_PREFIX)).map(({ value }) => parse<ServiceConnection>(value))
    .filter((a): a is ServiceConnection => !!a?.ownerId && !!a.id);
  for (const userId of await people(store, accounts)) {
    const scope = { kind: 'user' as const, id: userId };
    const organizations = await store.listOrganizations(userId);
    const on = await Promise.all(organizations.map(async (o) => !!(await store.kvGet(autoApproveKey(userId, o.id)))));
    const autoApprove = on.length > 0 && on.every(Boolean);
    if (!autoApprove && on.some(Boolean)) report.autoApprovePartial++;
    const things = await thingsOf(store, userId, accounts);
    let mapped: Phase2Mapped | undefined;
    if (dryRun) mapped = phase2Settings(await read.get(scope), things, autoApprove, report.at);
    else await tables!.change(scope, (before) => (mapped = phase2Settings(before, things, autoApprove, report.at)).settings,
      { by: 'migration', via: 'migration', mayLoosen: true });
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
  if (!dryRun) await store.kvSet!(AUTONOMY_PHASE2_KEY, JSON.stringify(report));
  return report;
}
