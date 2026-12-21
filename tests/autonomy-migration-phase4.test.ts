import { describe, expect, it } from 'vitest';
import { cellAtThing, defaultSettings, strictness, stricter, tableOf, type AutonomySettings, type Cell, type ExceptionCell, type Row } from '../src/domain/autonomy.js';
import { judge, type Action, type Verdict } from '../src/platform/autonomy/decide.js';
import { autonomyFor } from '../src/platform/autonomy/index.js';
import { itemPlace } from '../src/platform/autonomy/items.js';
import { AUTONOMY_PHASE4_KEY, migrateAutonomyPhase4, phase4Organization, phase4OrganizationKey, phase4Project } from '../src/platform/autonomy/migration-phase4.js';
import { organizationAllowsAutoApprove } from '../src/platform/task-authorizer.js';
import { AUTONOMY_KEY } from '../src/domain/autonomous-projects.js';
import { autoApproveOrganizationKey } from '../src/domain/task-authorizer.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * Autonomy phase 4's migration (wiki features/autonomy § Migration): every organization gets exactly what it did —
 * Full (Security and Lending the judge's, which asks people where there is none), Lending Ask where its old switch
 * was off — and every autonomous project its table's Full. The property: for every old setting and every action on an
 * organization's or project's thing, what the new tables let happen without a person is no more than before
 * (allowed ≥ the judge decides ≥ people decide ≥ refused), with and without a live judge.
 */

// ── the old behaviour, as it was before phase 4 ─────────────────────────────
type Level = 3 | 2 | 1 | 0; // 3 allowed · 2 the judge decides · 1 people decide · 0 refused
interface Old {
  switchOff: boolean; judge: boolean; autonomous: boolean;
  use: 'auto' | 'ask'; reveal: 'auto' | 'ask' | 'never'; answer: 'auto' | 'avatar' | 'ask' | undefined; inBudget: boolean;
}
const decided = (judgeLive: boolean): Level => judgeLive ? 2 : 1;
const OLD: Record<'spend' | 'use' | 'reveal' | 'lend' | 'memberLends' | 'call' | 'question', (o: Old) => Level> = {
  spend: (o: Old): Level => o.inBudget ? 3 : 1,
  use: (o: Old): Level => o.use === 'auto' ? 3 : decided(o.judge),
  reveal: (o: Old): Level => o.reveal === 'auto' ? 3 : o.reveal === 'never' ? 0 : decided(o.judge),
  // What no member lends: the judge (the switch never held it back), else people.
  lend: (o: Old): Level => decided(o.judge),
  // Members' own “Approve all I hold”: on unless the switch is off (then the request routes as any other).
  memberLends: (o: Old): Level => o.switchOff ? decided(o.judge) : 3,
  call: (): Level => 3,
  question: (o: Old): Level => {
    const policy = o.answer ?? (o.autonomous ? 'avatar' : 'ask');
    return policy === 'auto' ? 3 : policy === 'avatar' ? decided(o.judge) : 1;
  },
};

// ── the new: the migrated tables through judge() ────────────────────────────
const level = (v: Verdict): Level => v.verdict === 'allow' ? 3 : v.verdict === 'block' ? 0
  : v.decider.kind === 'organization' && v.decider.avatarId ? 2 : 1;
function migrated(o: Old): AutonomySettings[] {
  const org = phase4Organization(defaultSettings({ kind: 'organization', id: 'org' }), o.switchOff);
  return o.autonomous ? [org, phase4Project(defaultSettings({ kind: 'project', id: 'p' }), false)] : [org];
}
function decide(o: Old, row: Row, own?: Cell, extra: Partial<Action> = {}): Level {
  const action: Action = { surface: 'vault', row, kind: 'use', what: 'x', outward: false, place: itemPlace('vi_1'), org: own ? { cell: own } : {}, ...extra };
  return level(judge({ actor: { taskId: 't', organizationId: 'org', projectId: 'p', principal: 'task:t' }, action, owner: undefined,
    settings: defaultSettings({ kind: 'user', id: 'nobody' }), org: { tables: migrated(o), ...(o.judge ? { judge: 'judge' } : {}) },
    budget: { remaining: o.inBudget ? 1000 : 0, currency: 'usd' } }));
}
const NEW = {
  spend: (o: Old) => decide(o, 'money', undefined, { surface: 'spend', kind: 'purchase', amount: { minor: 500, currency: 'usd' } }),
  use: (o: Old) => decide(o, 'read', o.use === 'auto' ? undefined : 'authorizer'),
  reveal: (o: Old) => o.reveal === 'never' ? 0 : decide(o, 'security', o.reveal === 'auto' ? 'do' : undefined, { kind: 'reveal' }),
  lend: (o: Old) => decide(o, 'lending', undefined, { surface: 'permission', kind: 'lend' }),
  memberLends: (o: Old): Level => migrated(o).every((t) => tableOf(t).lending !== 'ask') ? 3 : decided(o.judge && !o.switchOff),
  call: (o: Old) => decide(o, 'sensitive', undefined, { surface: 'app', kind: 'send', place: { kind: 'app', key: 'gmail' } }),
  // A question: where the tables are no stricter than its policy, the policy (read as runsItself reads the project's table).
  question: (o: Old): Level => {
    const runsItself = migrated(o).some((t) => t.scope.kind === 'project' && t.preset === 'full');
    const policy = o.answer ?? (runsItself ? 'avatar' : 'ask');
    const own: Cell = policy === 'auto' ? 'do' : policy === 'avatar' ? 'authorizer' : 'ask';
    let cap: ExceptionCell = 'do';
    for (const t of migrated(o)) cap = stricter(cap, cellAtThing(t, 'act', { kind: 'app', key: 'mcp:mail' }, 'answer', undefined));
    if (cap !== 'block' && strictness(cap) <= strictness(own)) return policy === 'auto' ? 3 : policy === 'avatar' ? decided(o.judge) : 1;
    return decide(o, 'act', own, { surface: 'elicitation', kind: 'answer', place: { kind: 'app', key: 'mcp:mail' } });
  },
};

function* olds(): Generator<Old> {
  for (const switchOff of [false, true]) for (const judgeLive of [false, true]) for (const autonomous of [false, true])
    for (const use of ['auto', 'ask'] as const) for (const reveal of ['auto', 'ask', 'never'] as const)
      for (const answer of ['auto', 'avatar', 'ask', undefined] as const) for (const inBudget of [false, true])
        yield { switchOff, judge: judgeLive, autonomous, use, reveal, answer, inBudget };
}

describe('never wider', () => {
  it('for every old setting (with a live judge and with none — Authorizer written where none decides), every action: no more without a person than before', () => {
    let checked = 0;
    for (const o of olds()) for (const action of Object.keys(OLD) as Array<keyof typeof OLD>) {
      const before = OLD[action](o), after = NEW[action](o);
      expect(after, `${action} ${JSON.stringify(o)}`).toBeLessThanOrEqual(before);
      checked++;
    }
    expect(checked).toBe(2 * 2 * 2 * 2 * 3 * 4 * 2 * 7);
  });

  it('cell for cell what it did: Full where the switch was on (no judge: people, as before), Lending Ask (stricter only with a live judge) where off', () => {
    for (const o of olds()) {
      expect(NEW.spend(o)).toBe(OLD.spend(o));
      expect(NEW.use(o)).toBe(OLD.use(o));
      expect(NEW.reveal(o)).toBe(OLD.reveal(o));
      expect(NEW.call(o)).toBe(OLD.call(o));
      expect(NEW.question(o)).toBe(OLD.question(o));
      expect(NEW.memberLends(o)).toBe(o.switchOff ? 1 : 3);
      // The one stricter cell: an organization whose switch was off and that has a judge (the report counts it).
      expect(NEW.lend(o)).toBe(o.switchOff ? 1 : OLD.lend(o));
    }
  });
});

describe.each(storeBackends)('migrateAutonomyPhase4 ($name)', ({ open }) => {
  it('writes every organization’s table (Full, or Lending Ask), autonomous projects Full; once, a marker per organization; counts', async () => {
    const store = await open();
    const on = await store.createOrganization({ name: 'On', ownerUserId: 'ada' });
    const off = await store.createOrganization({ name: 'Off', ownerUserId: 'ada' });
    const plain = await store.createProject('Plain', {}, on.id);
    const auto = await store.createProject('Auto', {}, on.id);
    const kept = await store.createProject('Kept', {}, off.id);
    await store.kvSet(autoApproveOrganizationKey(off.id), 'disabled');
    for (const p of [auto, kept]) await store.kvSet(AUTONOMY_KEY(p.id), JSON.stringify({ scope: 'project', avatarTaskId: 'a', coordinatorTaskId: 'c', wikiPage: 'w' }));
    const tables = autonomyFor(store).deps.tables;
    // A project that took a table of its own already keeps it.
    await tables.change({ kind: 'project', id: kept.id }, (s) => ({ ...s, preset: 'balanced' }), { by: 'user:ada', via: 'settings', mayLoosen: true });

    const dry = await migrateAutonomyPhase4(store, tables, { dryRun: true, judge: async (id) => id === off.id });
    const report = (await migrateAutonomyPhase4(store, tables, { judge: async (id) => id === off.id }))!;
    expect(dry).toMatchObject({ byPreset: report.byPreset, lendingAsk: 1, switchOffWithJudge: 1, projectsFull: 1 });
    expect(report.byOrganization[on.id]).toEqual({ preset: 'full', switchOff: false, judge: false, projectsFull: 1 });
    expect(report.byOrganization[off.id]).toEqual({ preset: 'custom', switchOff: true, judge: true, projectsFull: 0 });
    expect(report).toMatchObject({ lendingAsk: 1, switchOffWithJudge: 1, projectsFull: 1, failed: [] });
    tables.forget();
    expect(await tables.getStored({ kind: 'organization', id: on.id })).toMatchObject({ preset: 'full', cells: {}, updatedBy: 'migration' });
    expect(await tables.getStored({ kind: 'organization', id: off.id })).toMatchObject({ preset: 'full', cells: { lending: 'ask' } });
    expect(await tables.getStored({ kind: 'project', id: auto.id })).toMatchObject({ preset: 'full', cells: {} });
    expect(await tables.getStored({ kind: 'project', id: plain.id })).toBeUndefined();
    expect(await tables.getStored({ kind: 'project', id: kept.id })).toMatchObject({ preset: 'balanced' });
    expect(await organizationAllowsAutoApprove(store, off.id)).toBe(false);
    expect(await organizationAllowsAutoApprove(store, on.id)).toBe(true);
    expect(JSON.parse((await store.kvGet(AUTONOMY_PHASE4_KEY))!)).toMatchObject({ organizations: report.organizations });
    // Once: the next boot does nothing.
    expect(await migrateAutonomyPhase4(store, tables)).toBeUndefined();
    await store.close?.();
  });

  it('one organization’s failure leaves the rest done; it alone is retried at the next boot, never rewriting the others', async () => {
    const store = await open();
    const a = await store.createOrganization({ name: 'A', ownerUserId: 'ada' });
    const b = await store.createOrganization({ name: 'B', ownerUserId: 'ada' });
    const tables = autonomyFor(store).deps.tables;
    const real = tables.change.bind(tables);
    let failB = true;
    (tables as any).change = async (scope: any, ...rest: Parameters<typeof real> extends [any, ...infer R] ? R : never) => { if (failB && scope.id === b.id) throw new Error('boom'); return real(scope, ...rest); };
    const first = (await migrateAutonomyPhase4(store, tables))!;
    expect(first.failed).toEqual([b.id]);
    expect(await store.kvGet(AUTONOMY_PHASE4_KEY)).toBeUndefined();
    expect(await store.kvGet(phase4OrganizationKey(a.id))).toBeTruthy();
    // Meanwhile A's owner changed A's table: the retry never touches it.
    await real({ kind: 'organization', id: a.id }, (s: AutonomySettings) => ({ ...s, preset: 'balanced' }), { by: 'user:ada', via: 'settings', mayLoosen: true });
    failB = false;
    const second = (await migrateAutonomyPhase4(store, tables))!;
    // (Every other organization of the store, A among them, was done the first time.)
    expect(second.failed).toEqual([]);
    expect(Object.keys(second.byOrganization)).toEqual([b.id]);
    expect(second.done).toBe(first.organizations);
    tables.forget();
    expect((await tables.get({ kind: 'organization', id: a.id })).preset).toBe('balanced');
    expect(await tables.getStored({ kind: 'organization', id: b.id })).toMatchObject({ preset: 'full' });
    expect(await store.kvGet(AUTONOMY_PHASE4_KEY)).toBeTruthy();
    (tables as any).change = real;
    await store.close?.();
  });

  it('the report’s dry run reads as the run does: projects with no organization, stored tables, judges from before the store (review #1460)', async () => {
    const store = await open();
    const rows = { all: (sql: string, params: unknown[]) => (store as any).readRows(sql, params) };
    const firm = (await store.createOrganization({ name: 'Firm', ownerUserId: 'owner' })).id;
    const team = (await store.createOrganization({ name: 'Team', ownerUserId: 'owner' })).id;
    // Firm: its switch off and a judge from before the store (an autonomous project's Authorizer): it gets stricter.
    await store.kvSet(autoApproveOrganizationKey(firm), 'disabled');
    const shop = await store.createProject('Shop', {}, firm);
    const authorizer = await store.createTask({ projectId: shop.id, title: 'Authorizer', workflow: 'just-do', workflowVersion: '1',
      createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: '', avatar: { callableBy: ['*'] } } });
    await store.kvSet(AUTONOMY_KEY(shop.id), JSON.stringify({ scope: 'project', avatarTaskId: authorizer.id, coordinatorTaskId: 'none', wikiPage: 'x', budget: null }));
    // A personal project (no organization) that runs itself: the personal organization's.
    const mine = await store.createProject('Mine', {});
    // As older rows have it: no organization at all.
    await (store as any).db.prepare('UPDATE projects SET organizationId = NULL WHERE id = ?').run(mine.id);
    await store.kvSet(AUTONOMY_KEY(mine.id), JSON.stringify({ scope: 'project', avatarTaskId: 'none', coordinatorTaskId: 'none', wikiPage: 'x', budget: null }));
    // Team: its table already stored (Lending Ask), and an autonomous project whose table is already Full.
    const tables = autonomyFor(store as never).deps.tables;
    await tables.change({ kind: 'organization', id: team }, (t) => ({ ...t, cells: { lending: 'ask' } }), { by: 'user:owner', via: 'settings', mayLoosen: true });
    const lab = await store.createProject('Lab', {}, team);
    await store.kvSet(AUTONOMY_KEY(lab.id), JSON.stringify({ scope: 'project', avatarTaskId: 'none', coordinatorTaskId: 'none', wikiPage: 'x', budget: null }));
    await tables.change({ kind: 'project', id: lab.id }, (t) => ({ ...t, preset: 'full', cells: {} }), { by: 'user:owner', via: 'settings', mayLoosen: true, force: true });
    const { phase4DryRun } = await import('../src/platform/autonomy/migration-phase4-report.js');
    const dry = await phase4DryRun(rows);
    expect(dry.byOrganization[firm]).toMatchObject({ preset: 'custom', switchOff: true, judge: true });
    expect(dry.switchOffWithJudge).toBe(1);
    expect(dry.byOrganization.org_personal?.projectsFull).toBe(1);
    expect(dry.byOrganization[team]).toMatchObject({ preset: 'custom', projectsFull: 0 });
    expect(await store.kvGet(AUTONOMY_PHASE4_KEY)).toBeUndefined();
    // The run counts the same.
    const run = await migrateAutonomyPhase4(store as never, tables, { judge: async (id) => dry.byOrganization[id]?.judge ?? false });
    expect({ ...run!, at: 0, byOrganization: {} }).toEqual({ ...dry, at: 0, byOrganization: {} });
    await store.close?.();
  });
});
