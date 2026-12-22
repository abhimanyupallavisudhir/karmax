import { describe, expect, it } from 'vitest';
import {
  applyShortcut, changeSummary, defaultSettings, isTighter, loosening, normalizeSettings, ORG_PRESETS, OWNER_DO_ROWS, ownerDoAdded, PRESETS, PRESETS_ORDER,
  ROWS, strictness, tableOf, type AutonomySettings, type Cell, type ExceptionCell, type Preset, type Row,
} from '../src/domain/autonomy.js';
import { judge, orgShortcutsFor, type Action, type JudgeInput, type Verdict } from '../src/platform/autonomy/decide.js';
import { AutonomyTables, LooseningRefused, OwnerDoRefused } from '../src/platform/autonomy/tables.js';
import { createAutonomy } from '../src/platform/autonomy/index.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * Autonomy phase 4 (wiki features/autonomy § Organizations and projects): an organization's and a project's tables
 * judge their things — cards, vault items, app accounts, authority no person lends — with their own presets (Full
 * keeps the judge on Security and Lending: Decision 2), a project never looser than its organization, the task's
 * field stricter still, and never a person's table (lead's ruling, 2026-12-20).
 */
const org = { kind: 'organization' as const, id: 'org_1' };
const project = { kind: 'project' as const, id: 'proj_1' };
const ada = { kind: 'user' as const, id: 'ada' };
const actor = { taskId: 'task_1', personUserId: 'ada', organizationId: 'org_1', projectId: 'proj_1', principal: 'task:task_1' };
const orgTable = (preset: Preset, extra: Partial<AutonomySettings> = {}) => ({ ...defaultSettings(org, preset), ...extra });
const projectTable = (preset: Preset, extra: Partial<AutonomySettings> = {}) => ({ ...defaultSettings(project, preset), ...extra });
/** An organization's thing on each surface phase 4 puts on decide(). */
const SURFACES: Array<{ surface: Action['surface']; place?: Action['place']; kind?: Action['kind'] }> = [
  { surface: 'spend', place: { kind: 'item', key: 'card_org' }, kind: 'purchase' },
  { surface: 'vault', place: { kind: 'item', key: 'vi_org' }, kind: 'use' },
  { surface: 'app', place: { kind: 'app', key: 'gmail' }, kind: 'send' },
  { surface: 'permission', kind: 'lend' },
  { surface: 'repository', kind: 'lend' },
];
const orgAction = (row: Row, extra: Partial<Action> = {}): Action => ({ surface: 'vault', row, what: 'x', outward: row !== 'read', org: {},
  ...(row === 'money' ? { amount: { minor: 500, currency: 'usd' } } : {}), ...extra });
const verdictOf = (tables: AutonomySettings[], action: Action, input: Partial<JudgeInput> = {}) =>
  judge({ actor, owner: 'ada', settings: defaultSettings(ada, 'balanced'), action, budget: { remaining: 10_000, currency: 'usd' }, ...input,
    org: { tables, ...(input.org?.judge ? { judge: input.org.judge } : {}) } });
const got = (v: Verdict) => v.verdict === 'allow' ? 'allow' : v.verdict === 'ask'
  ? `ask ${v.decider.kind}${v.decider.kind === 'organization' && v.decider.avatarId ? ' judge' : ''}` : v.verdict;
/** What a cell means on an organization's thing: Do allows; Authorizer asks the judge (with one), else people; Ask asks people. */
const expected = (cell: ExceptionCell, judgeThere: boolean) => cell === 'do' ? 'allow' : cell === 'block' ? 'block'
  : cell === 'authorizer' && judgeThere ? 'ask organization judge' : 'ask organization';

describe('organization presets', () => {
  it('are a person’s, except that Full keeps the judge on Security and Lending (Decision 2)', () => {
    for (const preset of PRESETS_ORDER) for (const row of ROWS) {
      const want = preset === 'full' && OWNER_DO_ROWS.includes(row) ? 'authorizer' : PRESETS[preset][row];
      expect([preset, row, ORG_PRESETS[preset][row]]).toEqual([preset, row, want]);
    }
    expect(tableOf(orgTable('full'))).toEqual({ read: 'do', act: 'do', sensitive: 'do', security: 'authorizer', money: 'do', lending: 'authorizer' });
    // A missing organization (or project) table is Full: what happened before phase 4.
    expect(defaultSettings(org).preset).toBe('full');
    expect(normalizeSettings({}, org).preset).toBe('full');
    expect(normalizeSettings({}, ada).preset).toBe('balanced');
  });

  it('order from careful to full, each preset no looser than the next, in an organization too', () => {
    for (let i = 0; i + 1 < PRESETS_ORDER.length; i++) {
      expect(isTighter(orgTable(PRESETS_ORDER[i + 1]!), orgTable(PRESETS_ORDER[i]!))).toBe(true);
      expect(isTighter(orgTable(PRESETS_ORDER[i]!), orgTable(PRESETS_ORDER[i + 1]!))).toBe(false);
    }
  });

  it('a Do on Security or Lending is an owner’s change; every other is not (a person’s table never asks)', () => {
    const full = orgTable('full');
    expect(ownerDoAdded(full, { ...full, cells: { security: 'do' } })).toEqual(['security']);
    expect(ownerDoAdded(full, { ...full, cells: { security: 'do', lending: 'do' } })).toEqual(['security', 'lending']);
    expect(ownerDoAdded(full, { ...full, cells: { act: 'ask' } })).toEqual([]);
    // An exception Do covering one, at any place, is the same.
    const exception = { id: 'e', rows: '*' as const, place: { kind: 'item' as const, key: 'vi_1' }, cell: 'do' as const, at: 0, by: '', via: 'api' as const };
    expect(ownerDoAdded(full, { ...full, exceptions: [exception] })).toEqual(['security', 'lending']);
    expect(ownerDoAdded(full, { ...full, exceptions: [{ ...exception, rows: ['read'] }] })).toEqual([]);
    // Already Do: nothing new.
    const withDo = { ...full, cells: { security: 'do' as Cell } };
    expect(ownerDoAdded(withDo, { ...withDo, cells: { security: 'do', act: 'ask' } })).toEqual([]);
    // A person's Full is Do there by itself.
    expect(ownerDoAdded(defaultSettings(ada, 'balanced'), defaultSettings(ada, 'full'))).toEqual([]);
    // A project's table too.
    expect(ownerDoAdded(projectTable('full'), projectTable('full', { cells: { lending: 'do' } }))).toEqual(['lending']);
  });

  it('a project that starts running itself loosens, whatever it followed before (review #1460)', () => {
    const inherit = normalizeSettings({ inherit: true }, project);
    expect(loosening(inherit, projectTable('full'))).toBe('let the project run itself');
    expect(loosening(projectTable('delegated'), projectTable('full'))).toBe('let the project run itself');
    expect(loosening(projectTable('full'), projectTable('full', { cells: { act: 'ask' } }))).toBeUndefined();
    expect(loosening(inherit, projectTable('careful'))).toBeUndefined();
    // …except in an organization that runs itself: its projects' questions are its judge's already. Rows still count.
    expect(loosening(inherit, projectTable('full'), { organizationRunsItself: true })).toBeUndefined();
    expect(loosening(projectTable('careful'), projectTable('full'), { organizationRunsItself: true })).toBe('switch to Full');
    // An organization's Full is no project running itself.
    expect(loosening(orgTable('delegated'), orgTable('full'))).toBe('switch to Full');
    // Nor does a card offer it: Project settings' own step.
    const pay = { row: 'money', kind: 'pay', what: 'Pay', surface: 'spend' } as unknown as Action;
    expect(orgShortcutsFor(projectTable('delegated'), pay, true).map((s) => s.kind)).not.toContain('preset');
    expect(orgShortcutsFor(projectTable('balanced'), pay, true).map((s) => s.label)).toContain('Switch to Delegated');
    expect(orgShortcutsFor(orgTable('delegated'), pay, true).map((s) => s.label)).toContain('Switch to Full');
  });

  it('an unknown preset is refused on every scope, never read as the default (review #1460)', () => {
    for (const scope of [org, ada, project]) for (const preset of ['Careful', 'wild', '', 7]) expect(() => normalizeSettings({ preset }, scope)).toThrow(/preset/);
    expect(normalizeSettings({}, org).preset).toBe('full');
  });

  it('the preset for new members: looser is loosening, stricter is not; Balanced by default; an organization’s only', () => {
    const full = orgTable('full');
    expect(loosening(full, { ...full, newMembers: 'full' })).toBe('start new members on Full');
    expect(loosening({ ...full, newMembers: 'full' }, { ...full, newMembers: 'careful' })).toBeUndefined();
    expect(loosening(full, { ...full, newMembers: 'careful' })).toBeUndefined();
    expect(normalizeSettings({ newMembers: 'careful' }, org).newMembers).toBe('careful');
    expect(normalizeSettings({ newMembers: 'balanced' }, org).newMembers).toBeUndefined();
    expect(normalizeSettings({ newMembers: 'careful' }, ada).newMembers).toBeUndefined();
    expect(() => normalizeSettings({ newMembers: 'wild' }, org)).toThrow(/newMembers/);
    // It may make a newcomer stricter, never looser: their table is theirs for every organization (review #1460).
    for (const looser of ['delegated', 'full']) expect(() => normalizeSettings({ newMembers: looser }, org)).toThrow(/careful or balanced/);
    expect(changeSummary(full, { ...full, newMembers: 'careful' })).toBe('New members: Balanced → Careful');
  });
});

describe('decide() on an organization’s things', () => {
  it('every organization preset × row on every surface: its cell, the judge where one approves, else people; Money’s Do within the budget', () => {
    for (const preset of PRESETS_ORDER) for (const { surface, place, kind } of SURFACES) for (const row of ROWS) for (const judgeThere of [false, true]) {
      const cell = ORG_PRESETS[preset][row];
      const v = verdictOf([orgTable(preset)], orgAction(row, { surface, ...(place ? { place } : {}), ...(kind ? { kind } : {}) }), judgeThere ? { org: { tables: [], judge: 'judge_1' } } : {});
      expect([preset, surface, row, judgeThere, got(v)]).toEqual([preset, surface, row, judgeThere, expected(cell, judgeThere)]);
    }
    // Beyond the budget: the budget's own ask, as ever.
    expect(verdictOf([orgTable('full')], orgAction('money', { amount: { minor: 50_000, currency: 'usd' } }))).toMatchObject({ verdict: 'ask', cause: 'budget' });
  });

  it('every project preset × row: a project’s table is never looser than its organization’s', () => {
    for (const orgPreset of PRESETS_ORDER) for (const projectPreset of PRESETS_ORDER) for (const row of ROWS) {
      const want = strictness(ORG_PRESETS[orgPreset][row]) >= strictness(ORG_PRESETS[projectPreset][row]) ? ORG_PRESETS[orgPreset][row] : ORG_PRESETS[projectPreset][row];
      const v = verdictOf([orgTable(orgPreset), projectTable(projectPreset)], orgAction(row));
      expect([orgPreset, projectPreset, row, got(v)]).toEqual([orgPreset, projectPreset, row, expected(want, false)]);
    }
    // A project's exception never loosens what its organization asks; its stricter one tightens.
    const loose = { id: 'p', rows: ['act' as Row], place: { kind: 'item' as const, key: 'vi_org' }, cell: 'do' as const, at: 0, by: '', via: 'api' as const };
    expect(got(verdictOf([orgTable('careful'), projectTable('careful', { exceptions: [loose] })], orgAction('act', { place: { kind: 'item', key: 'vi_org' } })))).toBe('ask organization');
    expect(got(verdictOf([orgTable('full'), projectTable('full', { exceptions: [{ ...loose, cell: 'block' }] })], orgAction('act', { place: { kind: 'item', key: 'vi_org' } })))).toBe('block');
  });

  it('a person’s table has no effect on an organization’s thing, whatever its preset, exceptions or blocks (lead’s ruling)', () => {
    for (const personPreset of PRESETS_ORDER) for (const orgPreset of PRESETS_ORDER) for (const row of ROWS) {
      const block = { id: 'b', rows: '*' as const, place: { kind: 'item' as const, key: 'vi_org' }, cell: 'block' as const, at: 0, by: '', via: 'api' as const };
      const person = { ...defaultSettings(ada, personPreset), exceptions: [block] };
      const withPerson = verdictOf([orgTable(orgPreset)], orgAction(row, { place: { kind: 'item', key: 'vi_org' } }), { settings: person });
      const without = verdictOf([orgTable(orgPreset)], orgAction(row, { place: { kind: 'item', key: 'vi_org' } }), { settings: undefined as never, owner: undefined });
      expect([personPreset, orgPreset, row, got(withPerson)]).toEqual([personPreset, orgPreset, row, got(without)]);
    }
  });

  it('the task’s field applies to an organization’s thing: a task stricter than its organization, a child stricter than its parent', () => {
    for (const taskPreset of PRESETS_ORDER) for (const row of ROWS) {
      const taskChain = { ...PRESETS[taskPreset] };
      const v = verdictOf([orgTable('full')], orgAction(row), { taskChain });
      const want = strictness(PRESETS[taskPreset][row]) > strictness(ORG_PRESETS.full[row]) ? PRESETS[taskPreset][row] : ORG_PRESETS.full[row];
      expect([taskPreset, row, got(v)]).toEqual([taskPreset, row, expected(want, false)]);
      // The task's field asks: no “Always ▾” (changing the organization's table would not help).
      if (v.verdict === 'ask' && strictness(PRESETS[taskPreset][row]) > strictness(ORG_PRESETS.full[row])) expect(v.shortcuts).toEqual([]);
    }
  });

  it('the thing’s own setting stands in for the row; an exception of the table at it wins over it', () => {
    const place = { kind: 'item' as const, key: 'vi_org' };
    expect(got(verdictOf([orgTable('full')], orgAction('security', { place, org: { cell: 'do' } })))).toBe('allow');
    expect(got(verdictOf([orgTable('full')], orgAction('read', { place, org: { cell: 'authorizer' } }), { org: { tables: [], judge: 'j' } }))).toBe('ask organization judge');
    const ask = { id: 'x', rows: ['security' as Row], place, cell: 'ask' as const, at: 0, by: '', via: 'api' as const };
    expect(got(verdictOf([orgTable('full', { exceptions: [ask] })], orgAction('security', { place, org: { cell: 'do' } })))).toBe('ask organization');
  });

  it('Stop all of the task’s person blocks their tasks’ use of organization things too', () => {
    const stopped = { ...defaultSettings(ada, 'full'), stopped: { by: 'user:ada', at: 1 } };
    for (const row of ROWS) expect(verdictOf([orgTable('full')], orgAction(row), { settings: stopped })).toMatchObject({ verdict: 'block', cause: 'stopped' });
  });

  it('the burst brake covers an organization’s thing: an allow waits on the person’s one card', () => {
    const v = verdictOf([orgTable('full')], orgAction('act'), { brake: { card: { id: 'card_1', text: 'Waiting' } } });
    expect(v).toMatchObject({ verdict: 'ask', cause: 'brake', decider: { kind: 'person', userId: 'ada' } });
  });

  it('“Always ▾” on an organization’s card changes its table; never a Do on Security or Lending, never with a tie', () => {
    const careful = orgTable('careful');
    const act = verdictOf([careful], orgAction('act', { place: { kind: 'item', key: 'vi_org' } }));
    expect(act).toMatchObject({ verdict: 'ask', scope: org });
    expect((act as Extract<Verdict, { verdict: 'ask' }>).shortcuts.map((s) => s.kind)).toEqual(['here', 'kind', 'preset']);
    for (const row of OWNER_DO_ROWS) {
      const v = verdictOf([orgTable('full')], orgAction(row, { place: { kind: 'item', key: 'vi_org' } }), { org: { tables: [], judge: 'j' } }) as Extract<Verdict, { verdict: 'ask' }>;
      expect([row, v.shortcuts.map((s) => s.kind)]).toEqual([row, []]);
      const asking = verdictOf([orgTable('balanced')], orgAction(row, { place: { kind: 'item', key: 'vi_org' } }), { org: { tables: [], judge: 'j' } }) as Extract<Verdict, { verdict: 'ask' }>;
      // Ask → the judge decides is offered; never Do.
      expect([row, asking.shortcuts.map((s) => s.label)]).toEqual([row, [`${row === 'security' ? 'Security' : 'Lending access'}: the Approver decides`, 'Switch to Delegated']]);
    }
    // Both tables ask: no single table to change.
    const tie = verdictOf([careful, projectTable('careful')], orgAction('act')) as Extract<Verdict, { verdict: 'ask' }>;
    expect(tie.shortcuts).toEqual([]);
    expect(tie.scope).toBeUndefined();
    // The shortcut applied to an organization's table: its presets.
    const next = applyShortcut(careful, { row: 'act' }, 'preset', { authorizerChosen: false, by: 'user:o', at: 1 });
    expect(next.preset).toBe('balanced');
    expect(applyShortcut(orgTable('delegated'), { row: 'act' }, 'preset', { authorizerChosen: false, by: 'user:o', at: 1 }).preset).toBe('full');
  });
});

describe.each(storeBackends)('organization and project tables on $name', ({ open }) => {
  const asOwner = { by: 'user:owner', via: 'profile', mayLoosen: true, ownerDo: true };
  const asAdmin = { by: 'user:admin', via: 'profile', mayLoosen: true };
  const asAgent = { by: 'task-agent:task_1:do', via: 'api', mayLoosen: false };

  it('same store, history and Undo as a person’s; a missing table is Full', async () => {
    const store = await open();
    const tables = new AutonomyTables(store);
    expect((await tables.get(org)).preset).toBe('full');
    expect(await tables.getStored(project)).toBeUndefined();
    await tables.change(org, (t) => ({ ...t, preset: 'balanced' }), asAdmin);
    await tables.change(project, (t) => ({ ...t, preset: 'careful' }), asAdmin);
    expect((await tables.getStored(project))?.preset).toBe('careful');
    expect((await tables.history(org)).map((c) => c.version)).toEqual([1]);
    await tables.undo(org, 1, asAdmin);
    expect((await tables.get(org)).preset).toBe('full');
    expect(await store.kvGet('autonomy-table:organization:org_1')).toContain('"full"');
  });

  it('agents tighten, never loosen; Do on Security or Lending only by an owner, interactively — never the migration, an admin or an agent', async () => {
    const store = await open();
    const tables = new AutonomyTables(store);
    await tables.change(org, (t) => ({ ...t, preset: 'balanced' }), asAdmin);
    await expect(tables.change(org, (t) => ({ ...t, preset: 'full' }), asAgent)).rejects.toBeInstanceOf(LooseningRefused);
    const { after } = await tables.change(org, (t) => ({ ...t, cells: { act: 'ask' } }), asAgent);
    expect(after.updatedBy).toBe('task-agent:task_1:do');
    expect((await tables.history(org))[0]).toMatchObject({ by: 'task-agent:task_1:do', via: 'api' });
    await tables.change(org, (t) => ({ ...t, preset: 'full', cells: {} }), asAdmin);
    for (const who of [asAdmin, { by: 'migration', via: 'migration', mayLoosen: true }, { ...asAgent, mayLoosen: true }])
      for (const row of OWNER_DO_ROWS) await expect(tables.change(org, (t) => ({ ...t, cells: { [row]: 'do' } }), who)).rejects.toBeInstanceOf(OwnerDoRefused);
    const { after: owned } = await tables.change(org, (t) => ({ ...t, cells: { security: 'do' } }), asOwner);
    expect(tableOf(owned).security).toBe('do');
    expect((await tables.history(org))[0]).toMatchObject({ by: 'user:owner' });
    // Undo of an owner's taking it back gives the Do again: an owner's too.
    await tables.change(org, (t) => ({ ...t, cells: {} }), asAdmin);
    const version = (await tables.get(org)).version;
    await expect(tables.undo(org, version, asAdmin)).rejects.toBeInstanceOf(OwnerDoRefused);
    await tables.undo(org, version, { by: 'user:owner', mayLoosen: true, ownerDo: true });
    expect(tableOf(await tables.get(org)).security).toBe('do');
  });

  it('decide(): an organization’s thing by its tables, logged in the person’s log and counted by their brake; a project’s table caps it', async () => {
    const store = await open();
    const cards: string[] = [];
    const autonomy = createAutonomy(store, { judgeOf: async () => undefined,
      brakeCard: async ({ actor: a }) => { cards.push(a.taskId); return { id: `card_${cards.length}`, text: 'Waiting' }; } });
    const tables = autonomy.deps.tables;
    // Careful person: no effect on the organization's thing.
    await tables.change(ada, (t) => ({ ...t, preset: 'careful' }), { by: 'user:ada', via: 'profile', mayLoosen: true });
    const send = orgAction('act', { surface: 'app', place: { kind: 'app', key: 'gmail' }, kind: 'send' });
    const v = await autonomy.decide(actor, send);
    expect(v).toMatchObject({ verdict: 'allow' });
    await autonomy.deps.actions!.flush();
    const logged = await autonomy.deps.actions!.list('ada', {});
    expect(logged.actions.map((a) => [a.surface, a.row])).toEqual([['app', 'act']]);
    // The project tightens: it asks its people.
    await tables.change(project, (t) => ({ ...t, preset: 'careful' }), asAdmin);
    tables.forget();
    expect(got(await autonomy.decide(actor, send))).toBe('ask organization');
    // 21 outward allows in one tree: the brake pauses it, on the person's one card.
    await tables.change(project, (t) => ({ ...t, preset: 'full' }), asAdmin);
    tables.forget();
    let last: Verdict | undefined;
    for (let i = 0; i < 25; i++) last = await autonomy.decide(actor, send);
    expect(last).toMatchObject({ verdict: 'ask', cause: 'brake', decider: { kind: 'person', userId: 'ada' } });
    expect(cards.length).toBe(1);
  });

  it('the preset for new members reaches someone who joins after it was set (the store’s join hook, after its commit)', async () => {
    const store = await open();
    const organization = await store.createOrganization({ name: 'Joiners', ownerUserId: 'owner' });
    const autonomy = createAutonomy(store);
    const tables = autonomy.deps.tables;
    await store.setOrganizationMembership(organization.id, 'early', 'member');
    await tables.change({ kind: 'organization', id: organization.id }, (s) => ({ ...s, newMembers: 'careful' }), asAdmin);
    await store.setOrganizationMembership(organization.id, 'late', 'member');
    await expect.poll(async () => { tables.forget(); return (await tables.get({ kind: 'user', id: 'late' })).preset; }).toBe('careful');
    expect(await tables.stored({ kind: 'user', id: 'early' })).toBe(false);
    // In their own log, as the organization's doing (review #1460).
    await expect.poll(async () => (await autonomy.deps.actions!.list('late')).actions?.map((a: { by?: string; surface?: string }) => [a.by, a.surface]))
      .toEqual([[`organization:${organization.id}`, 'settings']]);
    // A role change is no join: nothing is written again.
    await tables.change({ kind: 'user', id: 'late' }, (s) => ({ ...s, preset: 'balanced' }), { by: 'user:late', via: 'profile', mayLoosen: true });
    await store.setOrganizationMembership(organization.id, 'late', 'admin');
    await new Promise((resolve) => setTimeout(resolve, 50));
    tables.forget();
    expect((await tables.get({ kind: 'user', id: 'late' })).preset).toBe('balanced');
  });
});
