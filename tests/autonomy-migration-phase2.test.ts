import { describe, expect, it } from 'vitest';
import { cellAt, defaultSettings, EXCEPTIONS_PER_PERSON, normalizeSettings, PRESETS_ORDER, ROWS, strictness, tableOf, type AutonomySettings, type Cell, type ExceptionCell, type Row } from '../src/domain/autonomy.js';
import { CONNECTION_PREFIX } from '../src/integrations/connection-requests.js';
import type { ServiceConnection } from '../src/integrations/service-connections.js';
import { accountPlace } from '../src/platform/autonomy/apps.js';
import { autonomyFor } from '../src/platform/autonomy/index.js';
import { itemPlace, viewedAt } from '../src/platform/autonomy/items.js';
import { AUTONOMY_PHASE2_KEY, migrateAutonomyPhase2, phase2Settings, type OldThing } from '../src/platform/autonomy/migration-phase2.js';
import type { ElicitationPolicy } from '../src/platform/elicitation-policy.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * Autonomy phase 2's migration (wiki features/autonomy § Migration): Sharing's
 * ownTasks / decides, a vault item's reveal, an account's answer policy and
 * "Approve all I hold" become the person's table — never wider (the property:
 * for every old setting, whatever is allowed after was allowed before).
 */

// ── a small deterministic generator (the property test must replay) ────────
function rng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}
const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;

const CELLS: Cell[] = ['do', 'authorizer', 'ask'];
function randomTable(r: () => number, places: OldThing['place'][]): AutonomySettings {
  const settings = defaultSettings({ kind: 'user', id: 'ada' }, pick(r, PRESETS_ORDER));
  for (const row of ROWS) if (r() < 0.3) settings.cells[row] = row === 'money' ? pick(r, ['do', 'ask'] as Cell[]) : pick(r, CELLS);
  // Some exceptions of theirs already at their things (a block among them).
  for (const place of places) if (r() < 0.3) {
    const row = pick(r, ROWS);
    const cell: ExceptionCell = r() < 0.2 ? 'block' : row === 'money' ? pick(r, ['do', 'ask'] as Cell[]) : pick(r, CELLS);
    settings.exceptions.push({ id: `e${settings.exceptions.length}`, rows: r() < 0.2 ? '*' : [row], place, cell, at: 1, by: 'user:ada', via: 'profile' });
  }
  return normalizeSettings(settings, settings.scope);
}

const linearMcp = { type: 'http', url: 'https://mcp.linear.app/mcp', auth: 'none' } as unknown as NonNullable<ServiceConnection['mcp']>;
const ACCOUNTS: Array<Pick<ServiceConnection, 'toolkit' | 'mcp' | 'label'>> = [
  { toolkit: 'gmail', label: 'Mail' },
  { toolkit: 'mcp', mcp: linearMcp, label: 'Linear' },
  { toolkit: 'mcp', mcp: linearMcp, label: 'Linear (work)' },
];
function randomThings(r: () => number): OldThing[] {
  const sharing = () => ({ ownTasks: pick(r, ['allow', 'ask'] as const), decides: pick(r, ['me', 'avatar'] as const) });
  const things: OldThing[] = [
    { thing: 'vault', place: itemPlace('vi_1'), label: 'Bank', sharing: sharing(), reveal: pick(r, ['auto', 'ask', 'never'] as const) },
    { thing: 'card', place: itemPlace('card_1'), label: 'Visa', sharing: sharing() },
    { thing: 'relay', place: { kind: 'item', key: 'relay' }, label: 'Browsing relay', sharing: sharing() },
    { thing: 'browser', place: { kind: 'item', key: 'browser' }, label: 'Your browser', sharing: sharing() },
  ];
  ACCOUNTS.forEach((account, i) => {
    const policy = r() < 0.3 ? undefined : pick(r, ['auto', 'avatar', 'ask'] as ElicitationPolicy[]);
    things.push({ thing: 'account', place: itemPlace(`conn_${i}`), label: account.label, sharing: sharing(), ...(policy ? { answer: { policy, account } } : {}) });
  });
  return things;
}

/** What an action at a thing's row met before phase 2 (pre-phase-2 code, per thing). */
function before(thing: OldThing, row: Row): ExceptionCell | undefined {
  const asked: Cell = thing.sharing.decides === 'avatar' ? 'authorizer' : 'ask';
  const own: Cell = thing.sharing.ownTasks === 'allow' ? 'do' : asked;
  switch (thing.thing) {
    case 'vault': return row === 'read' ? own : row === 'security' ? (thing.reveal === 'auto' ? 'do' : thing.reveal === 'never' ? 'block' : asked) : row === 'lending' ? asked : undefined;
    case 'card': return row === 'money' ? (thing.sharing.ownTasks === 'allow' ? 'do' : 'ask') : row === 'lending' ? asked : undefined;
    case 'account': case 'relay': return row === 'read' ? own : row === 'lending' ? asked : undefined;
    case 'browser': return row === 'read' ? (thing.sharing.ownTasks === 'allow' ? 'do' : 'ask') : undefined;
  }
}
/** What decide() meets after (someone else's task never by Do: Decision 3). */
function after(settings: AutonomySettings, thing: OldThing, row: Row): ExceptionCell {
  // (A browser's own-task use is Do where no exception there says otherwise: its sites ask as Read says.)
  const at = cellAt(thing.thing === 'browser' && row === 'read' ? viewedAt(settings, row, 'do') : settings, row, thing.place);
  return row === 'lending' && at === 'do' ? 'ask' : at;
}

describe('the phase 2 mapping', () => {
  it('never widens: for every old setting, whatever is allowed after was allowed before', () => {
    for (let seed = 1; seed <= 3000; seed++) {
      const r = rng(seed);
      const things = randomThings(r);
      const settings = randomTable(r, things.map((t) => t.place));
      const autoApprove = r() < 0.4;
      const { settings: next } = phase2Settings(settings, things, autoApprove, 5);
      const where = `seed ${seed}`;
      for (const thing of things) for (const row of ROWS) {
        const old = before(thing, row);
        // (`reveal: never` stays the invariant it was, on the item itself.)
        if (old === undefined || old === 'block' || (thing.thing === 'browser' && row === 'lending')) continue;
        // The browser's Lending, and a card's own Money where its old Sharing allowed it (Money's Do: only within the budget
        // either way), were decided by the table before too; for the rest, the thing's old setting is what it met.
        const was = thing.thing === 'card' && row === 'money' && old === 'do' ? cellAt(settings, 'money', thing.place) : old;
        expect(strictness(after(next, thing, row)), `${where}: ${thing.thing} ${row}`).toBeGreaterThanOrEqual(strictness(was));
      }
      // An app's questions: no account of it answered with less than its own policy asked.
      for (const thing of things) if (thing.answer) for (const row of ROWS) {
        const old: Cell = thing.answer.policy === 'auto' ? 'do' : thing.answer.policy === 'avatar' ? 'authorizer' : 'ask';
        expect(strictness(cellAt(next, row, accountPlace(thing.answer.account), 'answer')), `${where}: answers ${row}`).toBeGreaterThanOrEqual(strictness(old));
      }
      // Their own tasks' requests for authority they hold (Lending, no place): Do only where "Approve all I hold" was on.
      if (!autoApprove) expect(tableOf(next).lending, where).not.toBe('do');
      // Nothing else moved: every other row anywhere is as it was.
      for (const row of ROWS) if (row !== 'lending') expect(tableOf(next)[row], where).toBe(tableOf(settings)[row]);
      for (const site of ['example.com', 'bank.com']) for (const row of ROWS)
        if (row !== 'lending') expect(cellAt(next, row, { kind: 'site', key: site }), where).toBe(cellAt(settings, row, { kind: 'site', key: site }));
      // A block of theirs holds.
      for (const e of settings.exceptions) if (e.cell === 'block') for (const row of e.rows === '*' ? ROWS : e.rows)
        expect(cellAt(next, row, e.place), where).toBe('block');
    }
  });

  it('a browser whose own tasks asked keeps asking, also where Read asks already (its sites are what Read judges)', () => {
    const careful = defaultSettings({ kind: 'user', id: 'ada' }, 'careful');
    careful.cells.read = 'ask';
    const browser: OldThing = { thing: 'browser', place: itemPlace('browser'), label: 'Your browser', sharing: { ownTasks: 'ask', decides: 'me' } };
    const { settings, exceptions } = phase2Settings(careful, [browser], false);
    expect(cellAt(settings, 'read', itemPlace('browser'))).toBe('ask');
    expect(settings.exceptions.filter((e) => e.place.key === 'browser')).toMatchObject([{ rows: ['read'], cell: 'ask' }]);
    expect(exceptions).toEqual({ browser: 1 });
    // Allowed before: nothing to keep.
    expect(phase2Settings(careful, [{ ...browser, sharing: { ownTasks: 'allow', decides: 'me' } }], false).exceptions).toEqual({});
  });

  it('keeps each old setting exactly where it was looser than the table (no new asks for what they had let go)', () => {
    const things: OldThing[] = [{ thing: 'vault', place: itemPlace('vi_1'), label: 'Bank', sharing: { ownTasks: 'allow', decides: 'avatar' }, reveal: 'auto' }];
    const careful = defaultSettings({ kind: 'user', id: 'ada' }, 'careful');
    careful.cells.read = 'ask';
    const { settings, exceptions } = phase2Settings(careful, things, false);
    expect(cellAt(settings, 'read', itemPlace('vi_1'))).toBe('do');
    expect(cellAt(settings, 'security', itemPlace('vi_1'))).toBe('do');
    expect(cellAt(settings, 'lending', itemPlace('vi_1'))).toBe('authorizer');
    expect(exceptions).toEqual({ vault: 3 });
    // Elsewhere, their table as it was.
    expect(cellAt(settings, 'read', itemPlace('vi_2'))).toBe('ask');
    // Defaults on a Balanced table: nothing to add.
    const plain: OldThing = { thing: 'vault', place: itemPlace('vi_3'), label: 'Plain', sharing: { ownTasks: 'allow', decides: 'me' }, reveal: 'ask' };
    expect(phase2Settings(defaultSettings({ kind: 'user', id: 'ada' }, 'balanced'), [plain], false).exceptions).toEqual({});
  });

  it('"Approve all I hold" is Lending Do; a Full table without it keeps its Lending asking', () => {
    const balanced = defaultSettings({ kind: 'user', id: 'ada' }, 'balanced');
    const on = phase2Settings(balanced, [], true);
    expect(on.lending).toBe('do');
    expect(on.settings.preset).toBe('balanced');
    expect(on.settings.cells).toEqual({ lending: 'do' });
    const nearlyFull = { ...defaultSettings({ kind: 'user', id: 'ada' }, 'full'), cells: { lending: 'ask' as Cell } };
    expect(phase2Settings(nearlyFull, [], true)).toMatchObject({ lending: 'full', settings: { preset: 'full', cells: {} } });
    const full = defaultSettings({ kind: 'user', id: 'ada' }, 'full');
    expect(phase2Settings(full, [], false)).toMatchObject({ lending: 'pinned', settings: { preset: 'full', cells: { lending: 'ask' } } });
  });

  it('a card’s own payments follow the Money row (only an old ask carries over); never to an Authorizer', () => {
    const full = defaultSettings({ kind: 'user', id: 'ada' }, 'full');
    const card = (ownTasks: 'allow' | 'ask', decides: 'me' | 'avatar'): OldThing => ({ thing: 'card', place: itemPlace('card_1'), label: 'Visa', sharing: { ownTasks, decides } });
    expect(cellAt(phase2Settings(full, [card('ask', 'avatar')], true).settings, 'money', itemPlace('card_1'))).toBe('ask');
    const balanced = defaultSettings({ kind: 'user', id: 'ada' }, 'balanced');
    expect(cellAt(phase2Settings(balanced, [card('allow', 'me')], false).settings, 'money', itemPlace('card_1'))).toBe('ask');
  });

  it('an app’s questions: the stricter of two accounts of it; an MCP account never asked about is Ask', () => {
    const [, linear, work] = ACCOUNTS;
    const things: OldThing[] = [
      { thing: 'account', place: itemPlace('conn_a'), label: 'Linear', sharing: { ownTasks: 'allow', decides: 'me' }, answer: { policy: 'auto', account: linear! } },
      { thing: 'account', place: itemPlace('conn_b'), label: 'Linear (work)', sharing: { ownTasks: 'allow', decides: 'me' }, answer: { policy: 'avatar', account: work! } },
    ];
    const { settings, exceptions } = phase2Settings(defaultSettings({ kind: 'user', id: 'ada' }, 'balanced'), things, false);
    // (Money is never an Authorizer's: it asks.)
    for (const row of ROWS) expect(cellAt(settings, row, accountPlace(linear!), 'answer')).toBe(row === 'money' ? 'ask' : 'authorizer');
    expect(exceptions.answer).toBe(1);
  });
});

describe('the phase 2 mapping at scale', () => {
  const vault = (n: number, sharing: (i: number) => OldThing['sharing'], reveal: (i: number) => OldThing['reveal']): OldThing[] =>
    Array.from({ length: n }, (_, i) => ({ thing: 'vault' as const, place: itemPlace(`vi_${i}`), label: `Item ${i}`, sharing: sharing(i), reveal: reveal(i) }));
  const noLooser = (before: AutonomySettings, next: AutonomySettings, things: OldThing[]) => {
    for (const thing of things) for (const row of ROWS) {
      const old = before && (thing.thing === 'vault' ? (row === 'read' ? (thing.sharing.ownTasks === 'allow' ? 'do' : thing.sharing.decides === 'avatar' ? 'authorizer' : 'ask')
        : row === 'security' ? (thing.reveal === 'auto' ? 'do' : thing.reveal === 'never' ? undefined : thing.sharing.decides === 'avatar' ? 'authorizer' : 'ask')
        : row === 'lending' ? (thing.sharing.decides === 'avatar' ? 'authorizer' : 'ask') : undefined) : undefined);
      if (old) expect(strictness(after(next, thing, row)), `${thing.label} ${row}`).toBeGreaterThanOrEqual(strictness(old));
    }
  };

  it('every one of a kind mapping alike: one exception for all of them (`vi_*`), which a new one meets too', () => {
    const before = defaultSettings({ kind: 'user', id: 'ada' }, 'full');
    const things = vault(301, () => ({ ownTasks: 'ask', decides: 'me' }), () => 'ask');
    const { settings, exceptions } = phase2Settings(before, things, false, 5);
    noLooser(before, settings, things);
    expect(settings.exceptions.length).toBeLessThanOrEqual(2);
    expect(exceptions.vault).toBe(settings.exceptions.length);
    expect(cellAt(settings, 'read', itemPlace('vi_new'))).toBe('ask');
    expect(cellAt(settings, 'security', itemPlace('vi_new'))).toBe('ask');
    // One kind only: an account is not a vault item.
    expect(cellAt(settings, 'read', itemPlace('conn_1'))).toBe('do');
  });

  it('more than a person may keep: their rows instead, stricter, never looser (Full, 400 differing items)', () => {
    const before = defaultSettings({ kind: 'user', id: 'ada' }, 'full');
    const things = vault(400, (i) => ({ ownTasks: i % 2 ? 'ask' : 'allow', decides: 'me' }), (i) => i % 3 ? 'ask' : 'auto');
    const mapped = phase2Settings(before, things, false, 5);
    noLooser(before, mapped.settings, things);
    expect(mapped.settings.exceptions.length).toBeLessThanOrEqual(EXCEPTIONS_PER_PERSON);
    expect(mapped.rowLevel).toBe(true);
    expect(tableOf(mapped.settings)).toMatchObject({ read: 'ask', security: 'ask' });
  });

  it('Delegated, ~150 items each needing their own rules: rows, never looser', () => {
    const before = defaultSettings({ kind: 'user', id: 'ada' }, 'delegated');
    const things = vault(160, (i) => ({ ownTasks: i % 2 ? 'ask' : 'allow', decides: i % 5 ? 'me' : 'avatar' }), (i) => i % 4 ? 'ask' : 'auto');
    const mapped = phase2Settings(before, things, false, 5);
    noLooser(before, mapped.settings, things);
    expect(mapped.settings.exceptions.length).toBeLessThanOrEqual(EXCEPTIONS_PER_PERSON);
    expect(mapped.rowLevel).toBe(true);
  });
});

describe.each(storeBackends)('the phase 2 migration ($name)', ({ open }) => {

  async function fixture() {
    const store = await open();
    const acme = await store.createOrganization({ name: 'Acme', ownerUserId: 'ada' });
    const beta = await store.createOrganization({ name: 'Beta', ownerUserId: 'ada' });
    await store.setOrganizationMembership(acme.id, 'bob', 'member');
    // Ada: a vault item her tasks ask for, revealed automatically, her Authorizer decides; an MCP account never asked
    // about; her relay; "Approve all I hold" on in both her organizations.
    await store.kvSet('vault:personal-items:ada', JSON.stringify([{ id: 'vi_bank', label: 'Bank', kind: 'password',
      sharing: { visibility: 'private', ownTasks: 'ask', decides: 'avatar' }, policy: { use: 'auto', reveal: 'auto' } }]));
    await store.kvSet(CONNECTION_PREFIX + 'conn_lin', JSON.stringify({ id: 'conn_lin', organizationId: acme.id, ownerId: 'ada', toolkit: 'mcp',
      mcp: { type: 'http', url: 'https://mcp.linear.app/mcp' }, label: 'Linear', projectIds: [], status: 'active', createdAt: 1, updatedAt: 1 }));
    await store.kvSet('relay:settings:ada', JSON.stringify({ sharing: { visibility: 'organization', ownTasks: 'allow', decides: 'avatar' } }));
    for (const org of [acme, beta]) await store.kvSet(`auto-approve:ada:${org.id}`, '1');
    // Bob: a card his tasks ask for; "Approve all I hold" on in his only organization… and a Gmail account from before
    // Sharing (his tasks asked) with an answer policy set.
    await store.createCard({ id: 'card_bob', provider: 'vault-card', scope: 'user', scopeId: 'bob', label: 'Visa', cap: 5000, available: 5000,
      createdAt: 1, sharing: { visibility: 'private', ownTasks: 'ask', decides: 'me' } });
    await store.kvSet(`auto-approve:bob:${acme.id}`, '1');
    await store.kvSet(CONNECTION_PREFIX + 'conn_gm', JSON.stringify({ id: 'conn_gm', organizationId: acme.id, ownerId: 'bob', toolkit: 'gmail',
      label: 'Bob mail', projectIds: [], status: 'active', createdAt: 1, updatedAt: 1 }));
    await store.kvSet('mcp-answer-policy:conn_gm', JSON.stringify({ policy: 'auto', by: 'user:bob', at: 1 }));
    return { store, acme, beta };
  }

  it('maps every old setting onto the table, once; the dry run writes nothing and reports the same', async () => {
    const { store, acme } = await fixture();
    const dry = await migrateAutonomyPhase2(store, undefined, { dryRun: true });
    expect(await store.kvGet('autonomy-table:user:ada')).toBeUndefined();
    const tables = autonomyFor(store).deps.tables;
    const report = await migrateAutonomyPhase2(store, tables);
    expect(report).toMatchObject({ people: 2, lendingDo: 2, exceptions: { vault: 3, relay: 1, answer: 2, account: 2 } });
    expect({ ...dry, at: 0 }).toEqual({ ...report, at: 0 });
    expect(report!.byOrganization[acme.id]).toMatchObject({ people: 2, lendingDo: 2 });
    const ada = await tables.get({ kind: 'user', id: 'ada' });
    expect(tableOf(ada).lending).toBe('do');
    expect(cellAt(ada, 'read', itemPlace('vi_bank'))).toBe('authorizer');
    expect(cellAt(ada, 'security', itemPlace('vi_bank'))).toBe('do');
    expect(cellAt(ada, 'lending', itemPlace('vi_bank'))).toBe('authorizer');
    expect(cellAt(ada, 'lending', { kind: 'item', key: 'relay' })).toBe('authorizer');
    for (const row of ROWS) expect(cellAt(ada, row, accountPlace({ toolkit: 'mcp', mcp: linearMcp }), 'answer')).toBe('ask');
    const bob = await tables.get({ kind: 'user', id: 'bob' });
    expect(cellAt(bob, 'read', itemPlace('conn_gm'))).toBe('ask');
    expect(cellAt(bob, 'money', itemPlace('card_bob'))).toBe('ask');
    expect(tableOf(bob).lending).toBe('do');
    // Every exception says it came from the migration; the old fields are left as stored.
    expect(ada.exceptions.every((e) => e.via === 'migration' && e.by === 'migration')).toBe(true);
    expect(JSON.parse((await store.kvGet('relay:settings:ada'))!).sharing.decides).toBe('avatar');
    expect(JSON.parse((await store.kvGet(AUTONOMY_PHASE2_KEY))!)).toMatchObject({ people: 2 });
    // Once: a later boot does nothing, and keeps what the person changed since.
    await tables.change({ kind: 'user', id: 'ada' }, (s) => ({ ...s, exceptions: [] }), { by: 'user:ada', via: 'profile', mayLoosen: true });
    expect(await migrateAutonomyPhase2(store, tables)).toBeUndefined();
    expect((await tables.get({ kind: 'user', id: 'ada' })).exceptions).toEqual([]);
  });

  it('one person’s table that cannot be written never stops the rest; nobody is left looser, and the marker waits for them', async () => {
    const { store } = await fixture();
    // Ada: 400 items needing their own rules (her rows instead); Zed, after her: an item his tasks asked for.
    await store.kvSet('vault:personal-items:ada', JSON.stringify(Array.from({ length: 400 }, (_, i) => ({ id: `vi_${i}`, label: `Item ${i}`, kind: 'password',
      sharing: { visibility: 'private', ownTasks: i % 2 ? 'ask' : 'allow', decides: 'me' }, policy: { reveal: i % 3 ? 'ask' : 'auto' } }))));
    await store.kvSet('vault:personal-items:zed', JSON.stringify([{ id: 'vi_z', label: 'Zed’s', kind: 'password', sharing: { visibility: 'private', ownTasks: 'ask', decides: 'me' } }]));
    const tables = autonomyFor(store).deps.tables;
    await tables.change({ kind: 'user', id: 'ada' }, (s) => ({ ...s, preset: 'full', cells: {} }), { by: 'user:ada', via: 'profile', mayLoosen: true });
    await tables.change({ kind: 'user', id: 'zed' }, (s) => ({ ...s, preset: 'full', cells: {} }), { by: 'user:zed', via: 'profile', mayLoosen: true });
    // Bob's table cannot be written at all (as if his row were corrupt): the others go on.
    const change = tables.change.bind(tables);
    tables.change = (async (scope, fn, opts) => { if (scope.id === 'bob') throw new Error('disk on fire'); return change(scope, fn, opts); }) as typeof tables.change;
    const report = await migrateAutonomyPhase2(store, tables);
    expect(report).toMatchObject({ rowLevel: 1, failed: ['bob'] });
    const ada = await tables.get({ kind: 'user', id: 'ada' });
    expect(tableOf(ada)).toMatchObject({ read: 'ask', security: 'ask' });
    expect(cellAt(await tables.get({ kind: 'user', id: 'zed' }), 'read', itemPlace('vi_z'))).toBe('ask');
    // Bob is retried at the next boot (no marker yet); then it is done.
    expect(await store.kvGet(AUTONOMY_PHASE2_KEY)).toBeUndefined();
    tables.change = change;
    expect(await migrateAutonomyPhase2(store, tables)).toMatchObject({ failed: [] });
    expect(cellAt(await tables.get({ kind: 'user', id: 'bob' }), 'read', itemPlace('conn_gm'))).toBe('ask');
    expect(await store.kvGet(AUTONOMY_PHASE2_KEY)).toBeDefined();
  });

  it('"Approve all I hold" on in only some of a person’s organizations: kept asking, counted', async () => {
    const { store, beta } = await fixture();
    await store.kvDelete(`auto-approve:ada:${beta.id}`);
    const report = await migrateAutonomyPhase2(store, autonomyFor(store).deps.tables);
    expect(report).toMatchObject({ autoApprovePartial: 1, lendingDo: 1 });
    expect(tableOf(await autonomyFor(store).deps.tables.get({ kind: 'user', id: 'ada' })).lending).toBe('ask');
  });
});
