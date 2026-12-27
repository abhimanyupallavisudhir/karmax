import { describe, expect, it } from 'vitest';
import {
  applyShortcut, cellAt, defaultSettings, isTighter, nearestStricterPreset, nextPreset, normalizeSettings, presetPreview, PRESETS, PRESETS_ORDER, ROWS,
  strictestTable, strictness, tableOf, taskAutonomyTighter, ACTION_KINDS, type AutonomySettings, type Exception, type ExceptionCell, type Row,
} from '../src/domain/autonomy.js';
import { judge, type Action, type JudgeInput } from '../src/platform/autonomy/decide.js';
import { AutonomyTables } from '../src/platform/autonomy/tables.js';
import { budgetLeft, createAutonomy } from '../src/platform/autonomy/index.js';
import { AUTONOMY_MIGRATION_KEY, legacySettings, migrateAutonomyPhase1, OWNER_BALANCED, type LegacyBrowser } from '../src/platform/autonomy/migration.js';
import { actionRowOf, PersonBrowser } from '../src/platform/person-browser.js';
import { actionAsks, siteAccess, siteRule } from '../browser-extension/lib/policy.js';
import sites from '../browser-extension/lib/sites.json' with { type: 'json' };
import { getDomain } from 'tldts';
import { storeBackends } from './helpers/store-backends.js';
import { Store } from '../src/store/db.js';

/**
 * Autonomy's model, decide() and the migration (wiki features/autonomy; the
 * approved design features/autonomy): pure tables and presets, isTighter, the
 * effective table (person, task, creating tasks), every preset × row on the
 * browser surface, the never-widen migration as a property test, and the
 * store (compare-and-set, history, Undo) on SQLite and PostgreSQL.
 */
const ada = { kind: 'user' as const, id: 'ada' };
/** Where a URL is, as the server's browser judges it (decide()'s places). */
const browser = new PersonBrowser({ store: {} as never, hub: { onChange: () => {} } as never, elicitations: () => undefined, consoleHosts: () => ['tavya.io'],
  autonomy: { deps: { tables: { onChange: () => () => {} } } } as never, devices: {} as never });
const actor = { taskId: 'task_1', personUserId: 'ada', organizationId: 'org_1', projectId: 'proj_1', principal: 'task:task_1' };
const settingsOf = (preset: AutonomySettings['preset'], extra: Partial<AutonomySettings> = {}) => ({ ...defaultSettings(ada, preset), ...extra });
const verdict = (settings: AutonomySettings, action: Partial<Action> & { row: Row }, input: Partial<JudgeInput> = {}) =>
  judge({ actor, owner: 'ada', settings, action: { surface: 'browser', what: 'x', outward: true, ...action }, ...input });

describe('presets and tables', () => {
  it('order from careful to full, each row no looser than the next preset’s', () => {
    for (let i = 0; i + 1 < PRESETS_ORDER.length; i++) {
      const stricterPreset = settingsOf(PRESETS_ORDER[i]!);
      const looser = settingsOf(PRESETS_ORDER[i + 1]!);
      expect(isTighter(looser, stricterPreset)).toBe(true);
      expect(isTighter(stricterPreset, looser)).toBe(false);
    }
    expect(PRESETS.balanced).toEqual({ read: 'do', act: 'do', sensitive: 'ask', security: 'ask', money: 'ask', lending: 'ask' });
  });

  it('isTighter: cells row-wise, exceptions only stricter, the preset never looser, the burst brake off loosens', () => {
    const base = settingsOf('balanced');
    expect(isTighter(base, { ...base, cells: { act: 'ask' } })).toBe(true);
    expect(isTighter(base, { ...base, cells: { sensitive: 'do' } })).toBe(false);
    const block = { id: 'b', rows: '*' as const, place: { kind: 'site' as const, key: 'casino.example' }, cell: 'block' as const, at: 0, by: '', via: 'api' as const };
    const open = { ...block, id: 'o', rows: ['sensitive' as Row], place: { kind: 'site' as const, key: 'chase.com' }, cell: 'do' as const };
    expect(isTighter(base, { ...base, exceptions: [block] })).toBe(true);
    expect(isTighter({ ...base, exceptions: [block] }, base)).toBe(false);
    expect(isTighter(base, { ...base, exceptions: [open] })).toBe(false);
    expect(isTighter(base, { ...base, burstBrake: false })).toBe(false);
    // A preset switch that keeps every row as strict is tighter.
    expect(isTighter(base, { ...base, preset: 'careful', cells: { read: 'do' } })).toBe(true);
  });

  it('isTighter judges each place as decide() does: a loosening rule narrower than a sensitive entry is no tightening', () => {
    const at = { at: 0, by: '', via: 'api' as const };
    const google = { id: 'g', rows: '*' as const, place: { kind: 'site' as const, key: 'google.com' }, cell: 'do' as const, ...at };
    const mail = { id: 'm', rows: ['sensitive' as Row], place: { kind: 'site' as const, key: 'mail.google.com' }, cell: 'do' as const, ...at };
    const before = settingsOf('balanced', { exceptions: [google] });
    const after = settingsOf('balanced', { exceptions: [google, mail] });
    // decide(): before, Send on mail.google.com asks (google.com's Do never reaches a sensitive entry); after, it would not.
    const place = browser.sitePlace('https://mail.google.com/').place!;
    expect(cellAt(before, 'sensitive', place, 'send')).toBe('ask');
    expect(cellAt(after, 'sensitive', place, 'send')).toBe('do');
    expect(isTighter(before, after)).toBe(false);
    // A stricter rule there is a tightening.
    expect(isTighter(before, settingsOf('balanced', { exceptions: [google, { ...mail, cell: 'ask' as const }] }))).toBe(true);
    // Agreement with decide() on every place either side names, every row, kind and sensitive entry: isTighter ⇒ never looser.
    const hosts = ['https://google.com/', 'https://mail.google.com/', 'https://accounts.google.com/', 'https://x.mail.google.com/', 'https://shop.example/'];
    for (const [b, a] of [[before, after], [after, before], [before, settingsOf('careful', { exceptions: [google] })]] as const) {
      const looser = hosts.some((url) => ROWS.some((row) => [undefined, 'send', 'download'].some((kind) => {
        const where = browser.sitePlace(url).place!;
        return strictness(cellAt(a, row, where, kind as never)) < strictness(cellAt(b, row, where, kind as never));
      })));
      if (looser) expect(isTighter(b, a)).toBe(false);
    }
  });

  it('isTighter stays fast: 1 000 exceptions, one changed (even everywhere), well under 150 ms', () => {
    const at = { at: 0, by: '', via: 'api' as const };
    const many = Array.from({ length: 1_000 }, (_, i) => ({ id: `e${i}`, rows: (i % 3 ? ['act'] : '*') as Row[] | '*', kinds: i % 5 ? undefined : ['download' as never],
      place: { kind: 'site' as const, key: `${i % 7 ? `s${i}.` : ''}site${i % 50}.example` }, cell: (['do', 'ask', 'block', 'authorizer'] as const)[i % 4]!, ...at }));
    const before = settingsOf('balanced', { exceptions: many });
    const after = settingsOf('balanced', { exceptions: [...many, { id: 'new', rows: '*', place: { kind: 'site', key: 'site3.example' }, cell: 'block', ...at }] });
    const started = performance.now();
    expect(isTighter(before, after)).toBe(true);
    expect(isTighter(after, before)).toBe(false);
    // Even a change that covers every site (`*`).
    const everywhere = settingsOf('balanced', { exceptions: [...many, { id: 'all', rows: ['act'], place: { kind: 'site', key: '*' }, cell: 'ask', ...at }] });
    expect(isTighter(before, everywhere)).toBe(true);
    expect(performance.now() - started).toBeLessThan(150);
  });

  it('isTighter names no magic host: a rule keyed like a reserved name never hides the hosts no rule names', () => {
    const at = { at: 0, by: '', via: 'api' as const };
    const rule = (key: string, cell: ExceptionCell, id = key) => ({ id, rows: '*' as const, place: { kind: 'site' as const, key }, cell, ...at });
    const before = settingsOf('full', { exceptions: [rule('*', 'ask')] });
    const evil = browser.sitePlace('https://evil.com/').place!;
    for (const after of [
      settingsOf('full', { exceptions: [rule('unnamed.invalid', 'block')] }),
      settingsOf('full', { exceptions: [rule('invalid', 'block')] }),
      settingsOf('full', { exceptions: [rule('*', 'do'), rule('invalid', 'block')] }),
      settingsOf('full', { exceptions: [rule('*', 'do'), rule('tavya-unnamed.invalid', 'block')] }),
    ]) {
      expect(strictness(cellAt(after, 'read', evil, 'open'))).toBeLessThan(strictness(cellAt(before, 'read', evil, 'open')));
      expect(isTighter(before, after)).toBe(false);
    }
    // Moving `*` stricter is a tightening; a sensitive host no rule names is judged too.
    expect(isTighter(before, settingsOf('full', { exceptions: [rule('*', 'block')] }))).toBe(true);
    expect(isTighter(settingsOf('balanced', { exceptions: [{ ...rule('*', 'do'), rows: ['act'] }] }), settingsOf('balanced'))).toBe(true);
    expect(isTighter(settingsOf('balanced'), settingsOf('balanced', { exceptions: [{ ...rule('*', 'do'), rows: ['act'] }] }))).toBe(true);
    expect(isTighter(settingsOf('careful'), settingsOf('careful', { exceptions: [{ ...rule('*', 'do'), rows: ['act'] }] }))).toBe(false);
  });

  it('an exception names a plausible public host: no reserved names, no bare top-level domain, LDH labels, at most 8 labels', async () => {
    const store = await Store.create(':memory:');
    try {
      const tables = new AutonomyTables(store);
      const add = (key: string, mayLoosen = true) => tables.change(ada, (t) => ({ ...t, exceptions: [...t.exceptions,
        { id: `x_${key}`, rows: '*', place: { kind: 'site', key }, cell: 'block', at: 1, by: '', via: 'api' }] }), { by: 'user:ada', via: 'profile', mayLoosen });
      for (const key of ['invalid', 'unnamed.invalid', 'a.localhost', 'localhost', 'x.test', 'com', 'a_b.example.com', 'a..example.com', '-a.example.com', 'a.b.c.d.e.f.g.h.example.com'])
        await expect(add(key), key).rejects.toThrow(/not a site an exception can name/);
      for (const key of ['shop.example', 'a.b.c.d.e.f.example.com', 'xn--bcher-kva.example', '127.0.0.1:3000', 'localhost:5173', '*']) await add(key);
      expect((await tables.get(ada)).exceptions).toHaveLength(6);
    } finally { await store.close(); }
  });

  it('a change is bounded: an agent changes at most 20 exceptions (added, removed or edited), a person keeps at most 300', async () => {
    const store = await Store.create(':memory:');
    try {
      const tables = new AutonomyTables(store);
      const at = { at: 1, by: '', via: 'api' as const };
      const make = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}`, rows: '*' as const, place: { kind: 'site' as const, key: `${prefix}${i}.example` }, cell: 'ask' as const, ...at }));
      await tables.change(ada, (t) => ({ ...t, exceptions: make(100, 's') }), { by: 'user:ada', via: 'profile', mayLoosen: true });
      // A whole-list PATCH that blocks 21 of them: the same count, 21 changed.
      await expect(tables.change(ada, (t) => ({ ...t, exceptions: t.exceptions.map((e, i) => i < 21 ? { ...e, cell: 'block' as const } : e) }),
        { by: 'task-agent:t1:do', via: 'api', mayLoosen: false })).rejects.toThrow(/At most 20 exceptions/);
      await tables.change(ada, (t) => ({ ...t, exceptions: t.exceptions.map((e, i) => i < 20 ? { ...e, cell: 'block' as const } : e) }),
        { by: 'task-agent:t1:do', via: 'api', mayLoosen: false });
      // The person: up to 300, refused beyond with what to do.
      await tables.change(ada, (t) => ({ ...t, exceptions: [...t.exceptions, ...make(200, 'p')] }), { by: 'user:ada', via: 'profile', mayLoosen: true });
      await expect(tables.change(ada, (t) => ({ ...t, exceptions: [...t.exceptions, ...make(1, 'q')] }), { by: 'user:ada', via: 'profile', mayLoosen: true }))
        .rejects.toThrow(/At most 300 exceptions/);
    } finally { await store.close(); }
  });

  it('isTighter at the caps stays fast: 300 exceptions over nested keys 8 labels deep, 20 changed, under 50 ms', () => {
    const at = { at: 0, by: '', via: 'api' as const };
    const cells = ['do', 'ask', 'authorizer', 'block'] as const;
    const kinds = [undefined, ...ACTION_KINDS.map((k) => [k])];
    const chain = ['example.com', 'a.example.com', 'a.a.example.com', 'a.a.a.example.com', 'a.a.a.a.example.com', 'a.a.a.a.a.example.com', 'a.a.a.a.a.a.example.com'];
    const exceptions: Exception[] = [];
    // 140 on the chain (every row, kind and cell), 140 leaves 8 labels deep under it.
    for (let i = 0; i < 140; i++) exceptions.push({ id: `c${i}`, rows: i % 7 ? [ROWS[i % 6]!] : '*', place: { kind: 'site', key: chain[i % 7]! },
      cell: cells[i % 3]!, ...(kinds[i % 10] ? { kinds: kinds[i % 10] as never } : {}), ...at });
    for (let i = 0; i < 140; i++) exceptions.push({ id: `l${i}`, rows: [ROWS[i % 6]!], place: { kind: 'site', key: `l${i}.a.a.a.a.a.a.example.com` },
      cell: cells[i % 3]!, ...(kinds[i % 10] ? { kinds: kinds[i % 10] as never } : {}), ...at });
    const before = settingsOf('balanced', { exceptions });
    const added = Array.from({ length: 20 }, (_, i) => ({ id: `n${i}`, rows: [ROWS[i % 6]!], place: { kind: 'site' as const, key: i % 2 ? 'example.com' : '*' },
      cell: 'block' as const, ...(kinds[i % 10] ? { kinds: kinds[i % 10] as never } : {}), ...at }));
    const after = settingsOf('balanced', { exceptions: [...exceptions, ...added] });
    const times: number[] = [];
    for (let n = 0; n < 5; n++) {
      const started = performance.now();
      expect(isTighter(before, after)).toBe(true);
      expect(isTighter(after, before)).toBe(false);
      times.push(performance.now() - started);
    }
    expect(Math.min(...times) / 2).toBeLessThan(50);
  });

  it('an item group (`conn_*`) covers every item its prefix starts, below any item’s own exception; isTighter sees an item no exception names', async () => {
    const { placeKeyProblem } = await import('../src/domain/autonomy.js');
    const at = { at: 1, by: 'user:ada', via: 'profile' as const };
    const group: Exception = { id: 'g', rows: ['read'], place: { kind: 'item', key: 'conn_*' }, cell: 'ask', ...at };
    const own: Exception = { id: 'o', rows: ['read'], place: { kind: 'item', key: 'conn_mail' }, cell: 'do', ...at };
    const s = settingsOf('balanced', { exceptions: [group, own] });
    expect(cellAt(s, 'read', { kind: 'item', key: 'conn_new' })).toBe('ask');
    expect(cellAt(s, 'read', { kind: 'item', key: 'conn_mail' })).toBe('do');
    expect(cellAt(s, 'read', { kind: 'item', key: 'card_1' })).toBe('do');
    expect(placeKeyProblem({ kind: 'item', key: 'conn_*' })).toBeUndefined();
    for (const key of ['*', 'c*', 'conn_**', 'Conn_*']) expect(placeKeyProblem({ kind: 'item', key }), key).toBeDefined();
    // Dropping the group, or loosening it, loosens an account no exception names.
    expect(isTighter(s, { ...s, exceptions: [own] })).toBe(false);
    expect(isTighter(s, { ...s, exceptions: [{ ...group, cell: 'do' }, own] })).toBe(false);
    expect(isTighter(settingsOf('balanced', { exceptions: [own] }), s)).toBe(true);
    // Property: whatever isTighter accepts is no looser at any item, named or not.
    const r = (() => { let x = 7; return () => { x = (x * 1664525 + 1013904223) >>> 0; return x / 2 ** 32; }; })();
    const keys = ['conn_*', 'con*', 'conn_a', 'conn_b', 'card_x'];
    const places = ['conn_a', 'conn_b', 'conn_zz', 'cona', 'card_x'].map((key) => ({ kind: 'item' as const, key }));
    const cells: ExceptionCell[] = ['do', 'authorizer', 'ask', 'block'];
    const random = (): AutonomySettings => settingsOf(PRESETS_ORDER[Math.floor(r() * 4)]!, { exceptions: Array.from({ length: Math.floor(r() * 5) }, (_, i) =>
      ({ id: `e${i}`, rows: r() < 0.3 ? '*' as const : [ROWS[Math.floor(r() * ROWS.length)]!], place: { kind: 'item' as const, key: keys[Math.floor(r() * keys.length)]! }, cell: cells[Math.floor(r() * 4)]!, ...at })) });
    let accepted = 0;
    for (let i = 0; i < 3000; i++) {
      const before = random(), after = { ...random(), preset: before.preset };
      if (!isTighter(before, after)) continue;
      accepted++;
      for (const place of places) for (const row of ROWS)
        expect(strictness(cellAt(after, row, place)), `${i} ${place.key} ${row}`).toBeGreaterThanOrEqual(strictness(cellAt(before, row, place)));
    }
    expect(accepted).toBeGreaterThan(100);
  });

  it('the next preset never skips one: Delegated without an Authorizer says so and links to choosing one', () => {
    expect(nextPreset('careful')).toBe('balanced');
    expect(nextPreset('balanced')).toBe('delegated');
    expect(nextPreset('delegated')).toBe('full');
    expect(nextPreset('full')).toBeUndefined();
    expect(presetPreview(settingsOf('balanced'), 'delegated')).toBe('Sensitive places, Security, Lending access: Authorizer');
    // On a card: with an Authorizer, Switch to Delegated; without one, the entry says what it needs (a link, never a switch past it).
    const asked = (authorizer?: string) => verdict(settingsOf('balanced', { cells: { act: 'ask' } }),
      { row: 'act', kind: 'send', place: { kind: 'site', key: 'shop.example' } }, authorizer ? { authorizer } : {});
    const preset = (v: any) => v.shortcuts.find((s: any) => s.kind === 'preset');
    expect(preset(asked('avatar_1'))).toEqual({ kind: 'preset', label: 'Switch to Delegated', preview: 'Act: Do · Sensitive places, Security, Lending access: Authorizer' });
    expect(preset(asked())).toEqual({ kind: 'preset', label: 'Delegated needs an Authorizer · Choose…', needsAuthorizer: true });
    expect(() => applyShortcut(settingsOf('balanced'), { row: 'act' }, 'preset', { authorizerChosen: false, by: 'user:ada', at: 1 })).toThrow(/Authorizer/);
  });

  it('Money is never an Authorizer’s, and nonsense is refused', () => {
    expect(() => normalizeSettings({ preset: 'balanced', cells: { money: 'authorizer' } }, ada)).toThrow(/Money/);
    expect(() => normalizeSettings({ preset: 'balanced', cells: { act: 'maybe' } }, ada)).toThrow();
    // Never read as the default (review #1460): a stricter person's typo would loosen them.
    expect(() => normalizeSettings({ preset: 'nonsense' }, ada)).toThrow(/preset/);
  });

  it('nearest preset rounded stricter keeps every row at least as strict', () => {
    for (const read of ['do', 'ask'] as const) for (const act of ['do', 'ask'] as const) {
      const table = { ...PRESETS.balanced, read, act };
      const preset = nearestStricterPreset(table);
      for (const row of ROWS) expect(['do', 'authorizer', 'ask'].indexOf(strictestTable(PRESETS[preset], table)[row]))
        .toBeGreaterThanOrEqual(['do', 'authorizer', 'ask'].indexOf(table[row]));
      expect(PRESETS_ORDER.indexOf(preset)).toBeLessThanOrEqual(PRESETS_ORDER.indexOf('balanced'));
    }
  });
});

describe('decide() on the browser surface', () => {
  /** What each row's typical browser action is. */
  const ACTIONS: Record<Row, Partial<Action>> = {
    read: { kind: 'open', place: { kind: 'site', key: 'news.example' } },
    act: { kind: 'send', place: { kind: 'site', key: 'shop.example' } },
    sensitive: { kind: 'open', place: { kind: 'site', key: 'chase.com', category: 'banking' } },
    security: { kind: 'account', place: { kind: 'site', key: 'shop.example' } },
    money: { kind: 'purchase', place: { kind: 'site', key: 'shop.example' }, amount: { minor: 1_000, currency: 'usd' } },
    lending: { kind: 'share' },
  };

  it('every preset × row: its cell, with the Authorizer when one is chosen (else the person, saying so)', () => {
    const seen: string[] = [];
    for (const preset of PRESETS_ORDER) for (const row of ROWS) for (const authorizer of [undefined, 'avatar_1']) {
      const lending = row === 'lending' ? { sharing: { otherPerson: 'bea', visible: true, always: false } } : {};
      const v = verdict(settingsOf(preset), { row, ...ACTIONS[row] }, { ...(authorizer ? { authorizer } : {}), budget: { remaining: 5_000, currency: 'usd' }, ...lending });
      const cell = PRESETS[preset][row];
      // Do lends to nobody else's task without asking (Decisions 3).
      const expected = cell === 'do' ? (row === 'lending' ? 'ask person' : 'allow')
        : cell === 'authorizer' ? (authorizer ? 'ask authorizer' : 'ask person') : 'ask person';
      const got = v.verdict === 'allow' ? 'allow' : v.verdict === 'ask' ? `ask ${v.decider.kind}` : v.verdict;
      seen.push(`${preset} ${row} ${authorizer ? 'A' : '-'} ${got}`);
      expect([preset, row, authorizer, got]).toEqual([preset, row, authorizer, expected]);
      if (v.verdict === 'ask' && cell === 'authorizer' && !authorizer) expect(v).toMatchObject({ noAuthorizer: true, card: { note: 'No Authorizer here · Choose one' } });
    }
    expect(seen).toHaveLength(PRESETS_ORDER.length * ROWS.length * 2);
  });

  it('invariants first: tavya itself, non-web, a block, Stop, a pause, a stale browser', () => {
    const full = settingsOf('full');
    expect(verdict(full, { row: 'read', kind: 'open', place: { kind: 'site', key: 'tavya.io', category: 'tavya' } }).verdict).toBe('block');
    expect(verdict(full, { row: 'read', kind: 'open', place: { kind: 'site', key: 'file:///etc', category: 'not-web' } }).verdict).toBe('block');
    expect(verdict(full, { row: 'read', kind: 'open', place: { kind: 'site', key: 'news.example' } }, { stopped: true }).verdict).toBe('block');
    const blocked = { ...full, exceptions: [{ id: 'b', rows: '*' as const, place: { kind: 'site' as const, key: 'news.example' }, cell: 'block' as const, at: 0, by: 'user:ada', via: 'profile' as const }] };
    expect(verdict(blocked, { row: 'act', kind: 'send', place: { kind: 'site', key: 'm.news.example' } })).toMatchObject({ verdict: 'block', changedBy: 'user:ada' });
    expect(verdict(full, { row: 'read', kind: 'open', place: { kind: 'site', key: 'news.example' } }, { paused: true })).toMatchObject({ verdict: 'ask', cause: 'paused', decider: { kind: 'person' } });
    expect(verdict(full, { row: 'read', kind: 'open', place: { kind: 'site', key: 'news.example' }, stale: true })).toMatchObject({ verdict: 'ask', cause: 'stale' });
  });

  it('Money’s Do only within the task’s budget; an exception may not take it beyond', () => {
    const full = settingsOf('full');
    const buy = (minor: number) => verdict(full, { row: 'money', kind: 'purchase', place: { kind: 'site', key: 'shop.example' }, amount: { minor, currency: 'usd' } },
      { budget: { remaining: 2_000, currency: 'usd' } });
    expect(buy(1_500).verdict).toBe('allow');
    expect(buy(2_500)).toMatchObject({ verdict: 'ask', cause: 'budget', card: { note: 'Beyond this task’s budget' } });
    expect(verdict(full, { row: 'money', kind: 'purchase', place: { kind: 'site', key: 'shop.example' } }, { budget: { remaining: 2_000, currency: 'usd' } }))
      .toMatchObject({ verdict: 'ask', cause: 'budget' });
  });

  it('the chain follows the creating task and the parent task both; past its depth it asks', async () => {
    const store = await Store.create(':memory:');
    try {
      const autonomy = createAutonomy(store);
      await autonomy.deps.tables.change(ada, (t) => ({ ...t, preset: 'full', cells: {} }), { by: 'user:ada', via: 'profile', mayLoosen: true });
      const project = await store.createProject('P');
      await store.setOrganizationMembership(project.organizationId ?? 'org_personal', 'ada', 'member');
      const make = (title: string, params: Record<string, unknown>, extra: Record<string, unknown> = {}) => store.createTask({ projectId: project.id, title,
        workflow: 'just-do', workflowVersion: '1', createdBy: { kind: 'user', userId: 'ada' }, params: { prompt: '', ...params }, ...extra } as never);
      const careful = await make('Careful parent', { autonomy: 'careful' });
      const balancedCreator = await make('Balanced creator', { autonomy: 'balanced' });
      // Created by one task (Balanced), a sub-task of another (Careful): the stricter of both.
      const both = await make('Both', { autonomy: 'full' }, { parentTaskId: careful.id, createdBy: { kind: 'task-agent', taskId: balancedCreator.id, userId: 'ada' } });
      expect(await autonomy.effectiveTable('ada', both.id)).toEqual(PRESETS.careful);
      // A sub-task a person created under a Careful parent: the parent counts too.
      const underParent = await make('Under parent', {}, { parentTaskId: careful.id });
      expect(await autonomy.effectiveTable('ada', underParent.id)).toEqual(PRESETS.careful);
      // A chain deeper than it reads: every row asks (never silently dropped).
      let parent = (await make('Root', { autonomy: 'full' })).id;
      for (let n = 0; n < 20; n++) parent = (await make(`Level ${n}`, {}, { parentTaskId: parent })).id;
      expect(await autonomy.effectiveTable('ada', parent)).toEqual(Object.fromEntries(ROWS.map((row) => [row, 'ask'])));
    } finally { await store.close(); }
  });

  it('Money is never an Authorizer’s, even through an exception for every row', () => {
    const everything = normalizeSettings({ ...settingsOf('careful'), exceptions: [{ id: 'x', rows: '*', place: { kind: 'site', key: 'shop.example' }, cell: 'authorizer', at: 0, by: 'user:ada', via: 'profile' }] }, ada);
    expect(everything.exceptions[0]!.rows).toEqual(ROWS.filter((row) => row !== 'money'));
    const buy = verdict(everything, { row: 'money', kind: 'purchase', place: { kind: 'site', key: 'shop.example' }, amount: { minor: 100, currency: 'usd' } },
      { authorizer: 'avatar_1', budget: { remaining: 1_000, currency: 'usd' } });
    expect(buy).toMatchObject({ verdict: 'ask', decider: { kind: 'person' } });
    expect(verdict(everything, { row: 'act', kind: 'send', place: { kind: 'site', key: 'shop.example' } }, { authorizer: 'avatar_1' }))
      .toMatchObject({ verdict: 'ask', decider: { kind: 'authorizer' } });
  });

  it('Money’s Do counts what it already allowed: the budget is cumulative, and no budget means ask', async () => {
    const store = await Store.create(':memory:');
    try {
      let budget: { remaining: number; currency: string } | undefined = { remaining: 2_000, currency: 'usd' };
      const asked: Array<string | undefined> = [];
      const autonomy = createAutonomy(store, { budget: async (_taskId, participant) => { asked.push(participant); return budget; } });
      await autonomy.deps.tables.change(ada, (t) => ({ ...t, preset: 'full', cells: {} }), { by: 'user:ada', via: 'profile', mayLoosen: true });
      const pay = (minor: number) => autonomy.decide({ ...actor, participant: 'agent-2' }, { surface: 'browser', row: 'money', kind: 'purchase',
        place: { kind: 'site', key: 'shop.example' }, amount: { minor, currency: 'usd' }, what: 'Pay', outward: true, intent: { key: 'checkout:shop.example', commits: true } });
      expect((await pay(1_500)).verdict).toBe('allow');
      // 1 500 of 2 000 used: another 1 500 no longer fits; 500 does, and then nothing more.
      expect(await pay(1_500)).toMatchObject({ verdict: 'ask', cause: 'budget' });
      expect((await pay(500)).verdict).toBe('allow');
      expect(await pay(1)).toMatchObject({ verdict: 'ask', cause: 'budget' });
      // Concurrent payments never overrun it together.
      budget = { remaining: 4_000, currency: 'usd' };
      const together = await Promise.all([1, 2, 3, 4].map(() => pay(1_000)));
      expect(together.filter((v) => v.verdict === 'allow')).toHaveLength(2);
      // The agent's own budget is asked for (its participant), not only the task's.
      expect(new Set(asked)).toEqual(new Set(['agent-2']));
      // No budget (none set): Money's Do asks.
      budget = undefined;
      expect(await pay(1)).toMatchObject({ verdict: 'ask', cause: 'budget' });
      // What the gateway reads: the agent's own policy (its participant), and a budget never set is none, not unlimited.
      const calls: unknown[] = [];
      const payments = (budget: number | null, spent: number) => ({ participantPolicy: async (...args: unknown[]) => { calls.push(args); return { budget, spent, currency: 'usd' }; } });
      expect(await budgetLeft(payments(null, 0), 'proj_1', 'task_1', 'agent-2')).toBeUndefined();
      expect(await budgetLeft(payments(1_000, 300), 'proj_1', 'task_1', 'agent-2')).toEqual({ remaining: 700, currency: 'usd' });
      expect(await budgetLeft(payments(1_000, 1_300), 'proj_1', 'task_1')).toEqual({ remaining: 0, currency: 'usd' });
      expect(calls[0]).toEqual(['proj_1', 'task_1', 'agent-2']);
    } finally { await store.close(); }
  });

  it('a task stricter than its person; a child never looser than its parent', async () => {
    const store = await Store.create(':memory:');
    try {
      const autonomy = createAutonomy(store);
      await autonomy.deps.tables.change(ada, (t) => ({ ...t, preset: 'full', cells: {} }), { by: 'user:ada', via: 'profile', mayLoosen: true });
      const project = await store.createProject('P');
      await store.setOrganizationMembership(project.organizationId ?? 'org_personal', 'ada', 'member');
      const parent = await store.createTask({ projectId: project.id, title: 'Parent', workflow: 'just-do', workflowVersion: '1',
        createdBy: { kind: 'user', userId: 'ada' }, params: { prompt: '', autonomy: 'careful' } });
      const child = await store.createTask({ projectId: project.id, title: 'Child', workflow: 'just-do', workflowVersion: '1',
        createdBy: { kind: 'task-agent', taskId: parent.id, userId: 'ada' } as never, params: { prompt: '', autonomy: 'full' } });
      const plain = await store.createTask({ projectId: project.id, title: 'Plain', workflow: 'just-do', workflowVersion: '1',
        createdBy: { kind: 'user', userId: 'ada' }, params: { prompt: '' } });
      const send = { surface: 'browser' as const, row: 'act' as const, kind: 'send' as const, place: { kind: 'site' as const, key: 'shop.example' }, what: 'Send', outward: true };
      const as = (taskId: string) => ({ ...actor, taskId, principal: `task:${taskId}` });
      // The person's Full: a plain task acts.
      expect((await autonomy.decide(as(plain.id), send)).verdict).toBe('allow');
      // The task's Careful: stricter than its person.
      expect(await autonomy.effectiveTable('ada', parent.id)).toEqual(PRESETS.careful);
      expect(await autonomy.decide(as(parent.id), send)).toMatchObject({ verdict: 'ask', decider: { kind: 'person', userId: 'ada' } });
      // Its child asks for Full: it is never looser than its parent.
      expect(await autonomy.effectiveTable('ada', child.id)).toEqual(PRESETS.careful);
      expect((await autonomy.decide(as(child.id), send)).verdict).toBe('ask');
      // No shortcut is offered where the task's field is what asks (loosening the person's table would change nothing).
      const asked = await autonomy.decide(as(parent.id), send);
      expect(asked.verdict === 'ask' && asked.shortcuts).toEqual([]);
      expect(taskAutonomyTighter('careful', 'full')).toBe(false);
      expect(taskAutonomyTighter('same', 'full')).toBe(true);
    } finally { await store.close(); }
  });

  it('another person’s task in the owner’s browser: both people’s full settings judge it (their exceptions and blocks too), strictest wins', () => {
    const owner = settingsOf('full');
    const exception = (key: string, cell: 'block' | 'ask' | 'do', rows: Row[] | '*' = '*') =>
      ({ id: `x_${key}`, rows, place: { kind: 'site' as const, key }, cell, at: 0, by: 'user:bea', via: 'profile' as const });
    const theirs = settingsOf('full', { exceptions: [exception('casino.example', 'block'), exception('shop.example', 'ask', ['act'])] });
    const lent = (place: string, row: Row, kind: any) => verdict(owner, { row, kind, place: { kind: 'site', key: place } },
      { sharing: { otherPerson: 'bea', visible: true, always: true, settings: theirs } });
    // Bea blocked it for her own agents: her task does not use it in Ada's browser either.
    expect(lent('casino.example', 'read', 'open')).toMatchObject({ verdict: 'block' });
    expect(lent('www.casino.example', 'act', 'send')).toMatchObject({ verdict: 'block' });
    // Bea's agents ask her before acting on shop.example: in Ada's browser it asks too.
    expect(lent('shop.example', 'act', 'send')).toMatchObject({ verdict: 'ask' });
    expect(lent('shop.example', 'read', 'open')).toMatchObject({ verdict: 'allow' });
    expect(lent('news.example', 'act', 'send')).toMatchObject({ verdict: 'allow' });
    // And Ada's own stricter rule still wins over Bea's looser one.
    const adaAsks = settingsOf('full', { exceptions: [exception('news.example', 'ask', ['act'])] });
    expect(verdict(adaAsks, { row: 'act', kind: 'send', place: { kind: 'site', key: 'news.example' } },
      { sharing: { otherPerson: 'bea', visible: true, always: true, settings: settingsOf('full') } })).toMatchObject({ verdict: 'ask' });
  });

  it('one card per intent: a checkout’s approved card covers its Pay', () => {
    const balanced = settingsOf('balanced');
    const pay = { row: 'money' as const, kind: 'purchase' as const, place: { kind: 'site' as const, key: 'shop.example' }, intent: { key: 'checkout:shop.example', commits: true } };
    expect(verdict(balanced, pay).verdict).toBe('ask');
    expect(verdict(balanced, pay, { intent: { spend: 'sp_1' } })).toEqual({ verdict: 'allow', row: 'money', via: 'intent', spend: 'sp_1' });
    // An intent never opens what an invariant shuts.
    expect(verdict(balanced, pay, { intent: {}, stopped: true }).verdict).toBe('block');
  });

  it('shortcuts: here, one step looser, the next preset; none from another person’s limits', () => {
    const balanced = settingsOf('balanced', { cells: { act: 'ask' } });
    const send = { row: 'act' as const, kind: 'send' as const, place: { kind: 'site' as const, key: 'shop.example' } };
    const v = verdict(balanced, send);
    expect(v.verdict === 'ask' && v.shortcuts.map((s) => [s.kind, s.label])).toEqual([
      ['here', 'Always allow this on shop.example'], ['kind', 'Act: always allow'], ['preset', 'Delegated needs an Authorizer · Choose…']]);
    const at = 1;
    const here = applyShortcut(balanced, { row: 'act', kind: 'send', place: send.place }, 'here', { authorizerChosen: false, by: 'user:ada', at });
    expect(cellAt(here, 'act', send.place, 'send')).toBe('do');
    expect(cellAt(here, 'act', send.place, 'delete')).toBe('ask');
    expect(tableOf(applyShortcut(balanced, { row: 'act' }, 'kind', { authorizerChosen: true, by: 'user:ada', at })).act).toBe('authorizer');
    expect(applyShortcut(balanced, { row: 'act' }, 'preset', { authorizerChosen: true, by: 'user:ada', at })).toMatchObject({ preset: 'delegated', cells: {} });
    expect(() => applyShortcut(settingsOf('full'), { row: 'act' }, 'kind', { authorizerChosen: true, by: 'user:ada', at })).toThrow(/already/);
    // Money's “one step looser” skips the Authorizer.
    expect(tableOf(applyShortcut(balanced, { row: 'money' }, 'kind', { authorizerChosen: true, by: 'user:ada', at })).money).toBe('do');
    const lent = verdict(balanced, { row: 'lending', kind: 'share' }, { sharing: { otherPerson: 'bea', visible: true, always: false } });
    expect(lent.verdict === 'ask' && lent.shortcuts).toEqual([]);
    // “Always here” only for a site an exception can name (siteKeyProblem): never a button the route then refuses.
    for (const key of ['intranet', 'localhost', 'shop.test', 'router.invalid']) {
      const unnamed = verdict(balanced, { ...send, place: { kind: 'site', key } });
      expect(unnamed.verdict === 'ask' && unnamed.shortcuts.map((s) => s.kind)).toEqual(['kind', 'preset']);
    }
    const ported = verdict(balanced, { ...send, place: { kind: 'site', key: 'localhost:3000' } });
    expect(ported.verdict === 'ask' && ported.shortcuts.map((s) => s.kind)).toEqual(['here', 'kind', 'preset']);
 
    // Balanced with an Authorizer, a Send at a sensitive place (email): all three, as web/ask-card-always.browser.test.cjs shows them.
    const mail = verdict(settingsOf('balanced'), { row: 'sensitive', kind: 'send', place: { kind: 'site', key: 'mail.example' } }, { authorizer: 'av_1' });
    expect(mail.verdict === 'ask' && mail.decider.kind).toBe('person');
    expect(mail.verdict === 'ask' && mail.shortcuts.map((s) => [s.kind, s.label, s.preview])).toEqual([
      ['here', 'Always allow this on mail.example', undefined], ['kind', 'Sensitive places: your Authorizer decides', undefined],
      ['preset', 'Switch to Delegated', 'Sensitive places, Security, Lending access: Authorizer']]);
    // Without one: “Always this kind” goes straight to Do, and Delegated's entry leads to choosing an Authorizer.
    const own = verdict(settingsOf('balanced'), { row: 'sensitive', kind: 'send', place: { kind: 'site', key: 'mail.example' } });
    expect(own.verdict === 'ask' && own.shortcuts.map((s) => [s.kind, s.label, s.preview])).toEqual([
      ['here', 'Always allow this on mail.example', undefined], ['kind', 'Sensitive places: always allow', undefined], ['preset', 'Delegated needs an Authorizer · Choose…', undefined]]);
  });
});

/**
 * Never widen (features/autonomy § Migration; the CEO's review): for random old
 * browser settings, every action decide() allows on the migrated table was
 * allowed before — opening a site, each kind of action on it, downloads and
 * uploads — with no exemption. The owner's Balanced is the one ruling that
 * widens (Read and Act: Do): for them those two old switches count as allow.
 */
describe('the migration never widens (property test)', () => {
  const siteOf = (host: string) => getDomain(host, { allowPrivateDomains: true }) ?? host;
  const HOSTS = ['shop.example', 'www.shop.example', 'news.example', 'chase.com', 'online.chase.com', 'accounts.google.com', 'google.com',
    'mail.google.com', 'paypal.com', 'irs.gov', 'example.org', 'localhost:8080'];
  // Nested keys (a rule on a parent and on its subdomain) so the longest-rule-wins cases are generated.
  const KEYS = ['shop.example', 'www.shop.example', 'news.example', 'chase.com', 'online.chase.com', 'accounts.google.com', 'google.com', 'mail.google.com', 'paypal.com', 'irs.gov', 'localhost:8080'];
  const KINDS = ['send', 'post', 'delete', 'account', 'purchase', 'upload'] as const;
  let seed = 1_2_18;
  const random = () => { seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31; return seed / 2 ** 31; };
  const pick = <T,>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;

  /** Who answered an action's card before (master's cardDecider): the approvals of the site's own rule key, exactly; payments the person's. */
  const cardDecider = (policy: LegacyBrowser, card: { kind: 'action'; site: string; consequence: string }) => {
    if (card.consequence === 'purchase') return 'person';
    if (siteRule(policy as never, card.site).approvals === 'avatar') return 'avatar';
    const by = policy.answeredBy ?? 'me';
    if (by === 'me') return 'person';
    if (by === 'authorizer-except-sensitive' && sites && actionRowOf(card.site, { kind: card.consequence }) === 'sensitive') return 'person';
    return 'avatar';
  };

  function oldSettings(): LegacyBrowser {
    const out: LegacyBrowser = { sites: {} };
    if (random() < 0.8) out.otherSites = pick(['ask', 'allow'] as const);
    if (random() < 0.8) out.ordinaryActions = pick(['ask', 'allow'] as const);
    if (random() < 0.3) out.answeredBy = pick(['me', 'authorizer', 'authorizer-except-sensitive']);
    const n = Math.floor(random() * 6);
    for (let i = 0; i < n; i++) {
      const access = pick(['allowed', 'allowed', 'blocked'] as const);
      out.sites![pick(KEYS)] = { access, ...(random() < 0.4 ? { approvals: 'avatar' } : {}), ...(random() < 0.4 ? { downloads: true } : {}), ...(random() < 0.4 ? { uploads: true } : {}) };
    }
    return out;
  }

  it('2 000 random settings × every site × open, each action kind, download: allowed after ⇒ allowed before', () => {
    let checked = 0, allowedAfter = 0, toAuthorizer = 0;
    for (let n = 0; n < 2_000; n++) {
      const owner = n % 10 === 0;
      const raw = oldSettings();
      const settings = legacySettings('ada', raw, { owner, at: 0 }).settings;
      // The old rules, as the extension and server applied them; the owner's ruling counts as their old choice.
      const policy = { ...raw, ...(owner ? { otherSites: 'allow' as const, ordinaryActions: 'allow' as const } : {}) } as never;
      for (const host of HOSTS) {
        const url = `https://${host.replace(/:\d+$/, '')}${host.includes(':') ? `:${host.split(':')[1]}` : ''}/`;
        const before = siteAccess(sites, policy, url, { consoleHosts: ['tavya.io'], siteOf });
        const where = browser.sitePlace(url);
        const open = judge({ actor, owner: 'ada', settings, action: { surface: 'browser', row: where.row, kind: 'open', place: where.place!, what: '', outward: false } });
        checked++;
        if (open.verdict === 'allow') { allowedAfter++; expect([raw, host, 'open', before.access]).toEqual([raw, host, 'open', 'allowed']); }
        // What an agent may do there, once the page is open (either way: the action's own rule decides it).
        const site = before.site;
        for (const kind of KINDS) {
          const row = actionRowOf(site, { kind });
          const place = { kind: 'site' as const, key: site, ...(where.category ? { category: where.category } : {}) };
          const after = judge({ actor, owner: 'ada', settings, authorizer: 'avatar_1', action: { surface: 'browser', row, kind, place, what: '', outward: true,
            ...(kind === 'purchase' ? { amount: { minor: 100, currency: 'usd' } } : {}) }, budget: { remaining: 1_000_000, currency: 'usd' } });
          checked++;
          if (after.verdict === 'allow') { allowedAfter++; expect([raw, host, kind, actionAsks(sites, policy, { kind }, site, siteOf)]).toEqual([raw, host, kind, false]); }
          // Who decides is never widened either: a card the Authorizer answers now went to it before (the old cardDecider:
          // the approvals of the very rule that decided the site, never a shorter one's) or did not ask at all.
          if (after.verdict === 'ask' && after.decider.kind === 'authorizer' && actionAsks(sites, policy, { kind }, site, siteOf)) {
            toAuthorizer++;
            expect([raw, host, kind, before.access === 'allowed' ? cardDecider(policy, { kind: 'action', site, consequence: kind }) : 'never opened'])
              .not.toContainEqual('person');
          }
        }
        // Downloads: cancelled unless allowed for the site (no exemption).
        const download = judge({ actor, owner: 'ada', settings, action: { surface: 'browser', row: where.row === 'sensitive' ? 'sensitive' : 'act', kind: 'download',
          place: { kind: 'site', key: site, ...(where.category ? { category: where.category } : {}) }, what: '', outward: false } });
        checked++;
        if (download.verdict === 'allow') { allowedAfter++; expect([raw, host, 'download', siteRule(policy, site).downloads]).toEqual([raw, host, 'download', true]); }
      }
    }
    // It is a real test: many actions are allowed after, and each was checked against before.
    expect(allowedAfter).toBeGreaterThan(5_000);
    expect(toAuthorizer).toBeGreaterThan(500);
    expect(checked).toBeGreaterThan(150_000);
  });

  it('a parent’s “approvals by my Authorizer” does not reach a subdomain with its own rule (the old exact-key rule)', () => {
    const { settings } = legacySettings('ada', { otherSites: 'ask', ordinaryActions: 'ask',
      sites: { 'example.com': { access: 'allowed', approvals: 'avatar' }, 'shop.example.com': { access: 'allowed' } } }, { at: 0 });
    const send = (key: string) => judge({ actor, owner: 'ada', settings, authorizer: 'avatar_1',
      action: { surface: 'browser', row: 'act', kind: 'send', place: { kind: 'site', key }, what: 'Send', outward: true } });
    expect(send('example.com')).toMatchObject({ verdict: 'ask', decider: { kind: 'authorizer' } });
    expect(send('shop.example.com')).toMatchObject({ verdict: 'ask', decider: { kind: 'person' } });
    expect(send('cart.shop.example.com')).toMatchObject({ verdict: 'ask', decider: { kind: 'person' } });
  });

  it('answered by an Authorizer → Ask me (counted); per-site rules → exceptions; the owner → Balanced', () => {
    const mapped = legacySettings('bea', { otherSites: 'allow', ordinaryActions: 'ask', answeredBy: 'authorizer', sites: { 'shop.example': { access: 'allowed', downloads: true } } });
    expect(mapped.answeredByAuthorizer).toBe(true);
    expect(tableOf(mapped.settings)).toEqual({ ...PRESETS.balanced, act: 'ask' });
    expect(mapped.settings.exceptions.map((e) => [e.place.key, e.rows, e.cell, e.kinds])).toEqual([
      ['shop.example', ['read'], 'do', ['open']], ['shop.example', ['act'], 'do', ['download']]]);
    const owner = legacySettings(OWNER_BALANCED[0]!, { otherSites: 'ask', ordinaryActions: 'ask' }, { owner: true });
    expect(owner.settings).toMatchObject({ preset: 'balanced', cells: {} });
  });
});

describe.each(storeBackends)('the store ($name)', ({ open }) => {
  it('compare-and-set on the version, the history and Undo', async () => {
    const store = await open();
    try {
      const tables = new AutonomyTables(store);
      expect((await tables.get(ada)).version).toBe(0);
      const first = await tables.change(ada, (t) => ({ ...t, preset: 'careful' }), { by: 'user:ada', via: 'profile', mayLoosen: true });
      expect(first.after).toMatchObject({ preset: 'careful', version: 1, updatedBy: 'user:ada' });
      // A stale version is refused (two tabs, or Undo after another change).
      await expect(tables.change(ada, (t) => ({ ...t, preset: 'full' }), { by: 'user:ada', via: 'profile', mayLoosen: true, expectVersion: 0 })).rejects.toThrow(/changed since/);
      // Loosening without the person's session: refused; tightening: logged with the task.
      await expect(tables.change(ada, (t) => ({ ...t, preset: 'full' }), { by: 'task-agent:t1:do', via: 'api', mayLoosen: false })).rejects.toThrow(/Only you can/);
      await tables.change(ada, (t) => ({ ...t, cells: { read: 'ask' } }), { by: 'task-agent:t1:do', via: 'api', mayLoosen: false });
      // Concurrent writers: compare-and-set retries; both land, versions consecutive.
      const other = new AutonomyTables(store);
      await Promise.all([
        tables.change(ada, (t) => ({ ...t, exceptions: [...t.exceptions, { id: 'x1', rows: '*', place: { kind: 'site', key: 'a.example' }, cell: 'block', at: 1, by: '', via: 'api' }] }), { by: 'user:ada', via: 'profile', mayLoosen: true }),
        other.change(ada, (t) => ({ ...t, exceptions: [...t.exceptions, { id: 'x2', rows: '*', place: { kind: 'site', key: 'b.example' }, cell: 'block', at: 1, by: '', via: 'api' }] }), { by: 'user:ada', via: 'profile', mayLoosen: true }),
      ]);
      tables.forget();
      const now = await tables.get(ada);
      expect(now.version).toBe(4);
      expect(now.exceptions.map((e) => e.id).sort()).toEqual(['x1', 'x2']);
      const history = await tables.history(ada);
      expect(history.map((h) => [h.version, h.by])).toEqual([[4, 'user:ada'], [3, 'user:ada'], [2, 'task-agent:t1:do'], [1, 'user:ada']]);
      // Undo the latest: back to version 3's table, as version 5.
      const undone = await tables.undo(ada, 4, { by: 'user:ada', mayLoosen: true });
      expect(undone.after.version).toBe(5);
      expect(undone.after.exceptions).toHaveLength(1);
      // Undo of an older change once another followed: refused.
      await expect(tables.undo(ada, 2, { by: 'user:ada', mayLoosen: true })).rejects.toThrow(/changed since/);
      // The first change: back to no table at all (the default).
      expect((await store.autonomyChanges('user', 'ada', { version: 1 }))[0]).toMatchObject({ version: 1, by: 'user:ada', via: 'profile' });
    } finally { await store.close(); }
  });

  it('the migration: counts per organization and preset in its marker; the owner gets Balanced; a table written meanwhile is kept; once', async () => {
    const store = await open();
    try {
      const org = await store.createOrganization({ name: 'Acme' } as never).catch(() => undefined);
      const autonomy = createAutonomy(store);
      const owner = OWNER_BALANCED[0]!;
      await store.kvSet('person-browser:settings:bea', JSON.stringify({ otherSites: 'ask', ordinaryActions: 'ask', answeredBy: 'authorizer', sites: {
        'shop.example': { access: 'allowed' }, 'casino.example': { access: 'blocked' } } }));
      await store.kvSet('person-browser:settings:cy', JSON.stringify({ otherSites: 'allow', ordinaryActions: 'allow' }));
      await store.kvSet(`person-browser:settings:${owner}`, JSON.stringify({ otherSites: 'ask', ordinaryActions: 'ask' }));
      await store.kvSet('person-browser:settings:dee', JSON.stringify({ otherSites: 'ask' }));
      // Dee changed hers already (a table exists): kept.
      await autonomy.deps.tables.change({ kind: 'user', id: 'dee' }, (t) => ({ ...t, preset: 'full' }), { by: 'user:dee', via: 'profile', mayLoosen: true });
      if (org) await store.setOrganizationMembership(org.id, 'bea', 'member');
      // A dry run (src/scripts/autonomy-migration-report.ts) writes nothing and counts what the run then does.
      const dry = await migrateAutonomyPhase1(store, undefined, { dryRun: true });
      expect(await store.kvGet(AUTONOMY_MIGRATION_KEY)).toBeUndefined();
      expect(await store.kvGet('autonomy-table:user:bea')).toBeUndefined();
      const report = await migrateAutonomyPhase1(store, autonomy.deps.tables);
      expect(report).toMatchObject({ people: 3, kept: 1, answeredByAuthorizer: 1, byPreset: { careful: 1, balanced: 2 } });
      expect({ ...dry, at: 0 }).toEqual({ ...report, at: 0 });
      if (org) expect(report!.byOrganization[org.id]).toMatchObject({ people: 1, byPreset: { careful: 1 }, answeredByAuthorizer: 1 });
      expect(JSON.parse((await store.kvGet(AUTONOMY_MIGRATION_KEY))!)).toMatchObject({ people: 3, byPreset: { careful: 1, balanced: 2 } });
      autonomy.deps.tables.forget();
      expect(await autonomy.deps.tables.get({ kind: 'user', id: owner })).toMatchObject({ preset: 'balanced', cells: {} });
      expect(await autonomy.deps.tables.get({ kind: 'user', id: 'dee' })).toMatchObject({ preset: 'full' });
      const bea = await autonomy.deps.tables.get({ kind: 'user', id: 'bea' });
      expect(tableOf(bea)).toEqual({ ...PRESETS.careful, read: 'ask' });
      expect(bea.exceptions.map((e) => [e.place.key, e.cell])).toEqual([['shop.example', 'do'], ['casino.example', 'block']]);
      expect((await autonomy.deps.tables.history({ kind: 'user', id: 'bea' }))[0]).toMatchObject({ by: 'migration', via: 'migration' });
      expect(await migrateAutonomyPhase1(store, autonomy.deps.tables)).toBeUndefined();
    } finally { await store.close(); }
  });
});
