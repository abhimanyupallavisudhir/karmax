import { runsItself } from '../src/platform/elicitation-policy.js';
import { describe, expect, it } from 'vitest';
import { lentSites, siteLent } from '../src/platform/lent.js';
import { kvPersonalItems } from '../src/autonomy/vault-items.js';
import { autoApproveKey, autoApproveOrganizationKey } from '../src/domain/task-authorizer.js';
import { ACTION_CARDS_MIGRATION_KEY, SIMPLE_PERMISSIONS_MIGRATION_KEY, actionCard, dropAgentBudgets, migrateSimplePermissions,
  settleActionCards } from '../src/platform/simple-permissions-migration.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * The move off Autonomy (wiki features/simple-permissions § Migration, #1796): nothing that works today starts asking —
 * every site a person allowed, allowed once or used lately in their own Chrome is lent; Lending becomes "Approve all I
 * hold"; agents' own budgets and people's approval budgets go; the old records go. Once, idempotent, on both stores.
 */
describe.each(storeBackends)('simple-permissions migration ($name)', ({ open }) => {
  const DAY = 24 * 3600_000;
  const now = Date.UTC(2026, 11, 28);

  async function seeded() {
    const store = await open();
    const acme = await store.createOrganization({ name: 'Acme', ownerUserId: 'ada' });
    await store.setOrganizationMembership(acme.id, 'bob', 'member');
    const lab = await store.createOrganization({ name: 'Lab', ownerUserId: 'bob' });
    const project = await store.createProject('Site', {}, acme.id);
    // Ada: Delegated-like (Lending Do, Security Do), sites allowed at "do" for open/read, one only asked.
    await store.kvSet('autonomy-table:user:ada', JSON.stringify({ preset: 'balanced', cells: { lending: 'do', security: 'do' }, exceptions: [
      { place: { kind: 'site', key: 'github.com' }, rows: ['read', 'act'], cell: 'do', by: 'user:ada' },
      { place: { kind: 'site', key: 'mail.google.com' }, rows: '*', cell: 'do' },
      { place: { kind: 'site', key: 'checkout.stripe.com:443' }, rows: ['sensitive'], kinds: ['open', 'click'], cell: 'do' },
      { place: { kind: 'site', key: 'x.com' }, rows: ['sensitive'], kinds: ['post'], cell: 'do' },
      { place: { kind: 'site', key: 'bank.example' }, rows: '*', cell: 'ask' },
      { place: { kind: 'item', key: 'vi_a' }, rows: ['security'], cell: 'do' },
    ] }));
    // Bob: Careful (Lending Ask), one item reveal granted at the item.
    await store.kvSet('autonomy-table:user:bob', JSON.stringify({ preset: 'careful', exceptions: [
      { place: { kind: 'item', key: 'vi_b1' }, rows: ['security'], cell: 'do' }] }));
    await store.kvSet(autoApproveKey('bob', lab.id), 'on');
    await store.kvSet('autonomy-table:organization:' + acme.id, JSON.stringify({ preset: 'balanced' }));
    await store.kvSet('autonomy-table:organization:' + lab.id, JSON.stringify({ preset: 'full' }));
    await store.kvSet(autoApproveOrganizationKey(lab.id), 'disabled');
    await store.kvSet(kvPersonalItems('ada'), JSON.stringify([{ id: 'vi_a', policy: { use: 'auto', reveal: 'ask' } }, { id: 'vi_a2', policy: { use: 'auto', reveal: 'never' } }]));
    await store.kvSet(kvPersonalItems('bob'), JSON.stringify([{ id: 'vi_b1', policy: { use: 'auto', reveal: 'ask' } }, { id: 'vi_b2', policy: { use: 'auto', reveal: 'ask' } }]));
    // A browser's own site rules from before Autonomy, an Allow once, and what agents did lately (and long ago, and for someone else).
    await store.kvSet('person-browser:settings:bob', JSON.stringify({ sites: { 'notion.so': { access: 'allowed' }, 'evil.example': { access: 'blocked' } },
      sharing: { people: { ada: 'use' } } }));
    await store.kvSet('person-browser:site-ok:ada:task_1:linear.app', '1');
    await store.kvSet('person-browser:log:ada:1', JSON.stringify({ ts: now - 2 * DAY, site: 'figma.com', outcome: 'done' }));
    await store.kvSet('person-browser:log:ada:2', JSON.stringify({ ts: now - 40 * DAY, site: 'old.example', outcome: 'done' }));
    await store.kvSet('person-browser:log:ada:3', JSON.stringify({ ts: now - DAY, site: 'theirs.example', outcome: 'done', personUserId: 'bob' }));
    await store.kvSet('person-browser:log:ada:4', JSON.stringify({ ts: now - DAY, site: 'refused.example', outcome: 'denied' }));
    // Old records that go.
    await store.kvSet('autonomy:brake:ada', '{}');
    await store.kvSet('autonomy:paused:task_1', '{}');
    await store.kvSet('autonomy-table:project:proj_auto', JSON.stringify({ preset: 'full' }));
    // An autonomous project's record (another feature, wiki features/autonomous-projects): it stays.
    await store.kvSet('autonomy:project:proj_auto', JSON.stringify({ scope: 'project', avatarTaskId: 'task_judge' }));
    await store.kvSet('autonomy-card:el_1', '{}');
    await store.kvSet('person-browser:intent:ada:task_1', '{}');
    // An agent's own budget inside a task, and its agent field's.
    const task = await store.createTask({ projectId: project.id, title: 'Release', workflow: 'software-dev', workflowVersion: '1', params: {
      prompt: '', paymentPolicy: { budget: 5000, cardIds: ['card_1'], currency: 'usd' },
      confirm: { provider: 'claude', authority: { paymentPolicy: { budget: 0, cardIds: ['card_1'], currency: 'usd' } } },
      _agentAuthorization: { confirm: { capabilities: [], requested: { paymentPolicy: { budget: 0, cardIds: ['card_1'] } },
        paymentPolicy: { budget: 0, cardIds: ['card_1'], currency: 'usd' } }, 'agent-2': { capabilities: [], paymentPolicy: { budget: 300 } } },
    } as never });
    // People's approval budgets and an agent's colour row, as the old release kept them.
    const raw = (store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): Promise<unknown> } } }).db;
    await raw.prepare('INSERT INTO approval_budgets (organizationId, principal, currency, granted, original, toppedUpAt, toppedUpBy) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(acme.id, 'user:bob', 'usd', 1000, 1000, now, 'user:ada');
    await raw.prepare('INSERT INTO approval_budgets (organizationId, principal, currency, granted, original, toppedUpAt, toppedUpBy) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(acme.id, `task:${task.id}`, 'usd', null, 1000, now, 'system:migration');
    await raw.prepare('INSERT INTO approval_budget_ledger (id, organizationId, principal, kind, amount, currency, byPrincipal, counterpart, note, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('apl_1', acme.id, 'user:bob', 'set', 1000, 'usd', 'user:ada', null, null, now);
    return { store, acme, lab, task };
  }

  it('lends every site that works today, keeps Lending as "Approve all I hold", drops agents’ budgets and the old records', async () => {
    const { store, acme, lab, task } = await seeded();
    const report = await migrateSimplePermissions(store, now);
    expect(report).toBeDefined();
    // Every allowed site (its registrable domain), every Allow once, every site used lately for their own tasks.
    const ada = (await lentSites(store, 'ada')).map((entry) => entry.site).sort();
    expect(ada).toEqual(['figma.com', 'github.com', 'google.com', 'linear.app', 'stripe.com']);
    expect((await lentSites(store, 'bob')).map((entry) => entry.site)).toEqual(['notion.so']);
    // Not what was only asked, only posted, refused, long ago or someone else's task.
    for (const site of ['bank.example', 'x.com', 'refused.example', 'old.example', 'theirs.example']) expect(await siteLent(store, 'ada', site)).toBe(false);
    expect(await siteLent(store, 'bob', 'evil.example')).toBe(false);
    expect(report!.sites).toEqual({ allowed: 4, allowOnce: 1, usedLately: 1 });
    // Lending Do → on in each of Ada's organizations; Bob's Ask → off; an organization's Lending Ask → its switch off.
    expect(await store.kvGet(autoApproveKey('ada', acme.id))).toBe('on');
    expect(await store.kvGet(autoApproveKey('bob', lab.id))).toBeUndefined();
    expect(await store.kvGet(autoApproveOrganizationKey(acme.id))).toBe('disabled');
    expect(await store.kvGet(autoApproveOrganizationKey(lab.id))).toBeUndefined();
    // Reveals: Ada's row (never stays never), Bob's one item.
    const policies = async (owner: string) => JSON.parse((await store.kvGet(kvPersonalItems(owner)))!).map((item: { id: string; policy: { reveal: string } }) => [item.id, item.policy.reveal]);
    expect(await policies('ada')).toEqual([['vi_a', 'auto'], ['vi_a2', 'never']]);
    expect(await policies('bob')).toEqual([['vi_b1', 'auto'], ['vi_b2', 'ask']]);
    // The browser's record keeps only who may use it.
    expect(JSON.parse((await store.kvGet('person-browser:settings:bob'))!)).toEqual({ sharing: { people: { ada: 'use' } } });
    // One budget per task: agents' own budgets go, their cards stay; the task's own is untouched.
    const params = (await store.getTask(task.id))!.params as any;
    expect(params.paymentPolicy).toEqual({ budget: 5000, cardIds: ['card_1'], currency: 'usd' });
    expect(params.confirm.authority.paymentPolicy).toEqual({ cardIds: ['card_1'] });
    expect(params._agentAuthorization.confirm.paymentPolicy).toEqual({ cardIds: ['card_1'] });
    expect(params._agentAuthorization.confirm.requested.paymentPolicy).toEqual({ cardIds: ['card_1'] });
    expect(params._agentAuthorization['agent-2']).not.toHaveProperty('paymentPolicy');
    expect(report!.agentBudgets).toEqual([{ taskId: task.id, agent: 'confirm', budget: 0 }, { taskId: task.id, agent: 'agent-2', budget: 300 }]);
    expect(report!.approvalBudgets).toEqual({ budgets: 2, ledger: 1 });
    // The old records are gone.
    for (const prefix of ['autonomy-table:', 'autonomy:brake:', 'autonomy:paused:', 'autonomy-card:', 'person-browser:site-ok:', 'person-browser:intent:'])
      expect(await store.kvEntries(prefix)).toEqual([]);
    // …but an autonomous project still runs itself.
    expect((await store.kvEntries('autonomy:')).map((e) => e.key)).toEqual(['autonomy:project:proj_auto']);
    expect(await runsItself(store, 'proj_auto')).toBe(true);
    await store.close();
  });

  it('runs once; run again without its marker (a failed boot retried), it lends nothing twice and fails nothing', async () => {
    const { store } = await seeded();
    const first = await migrateSimplePermissions(store, now);
    expect(await migrateSimplePermissions(store, now)).toBeUndefined();
    await store.kvDelete(SIMPLE_PERMISSIONS_MIGRATION_KEY);
    const again = await migrateSimplePermissions(store, now);
    expect(again!.sites).toEqual({ allowed: 0, allowOnce: 0, usedLately: 0 });
    expect(again!.agentBudgets).toEqual([]);
    expect((await lentSites(store, 'ada')).length + (await lentSites(store, 'bob')).length).toBe(Object.values(first!.sites).reduce((a, b) => a + b, 0));
    await store.close();
  });

  it('answers every pending card that only asked about an action, once', async () => {
    const store = await open();
    const card = (id: string, source: Record<string, unknown>, extra: Record<string, unknown> = {}) => store.kvSet(`mcp-elicitation:task_1:${id}`,
      JSON.stringify({ id, taskId: 'task_1', status: 'open', source, request: { message: 'Click “Send”?', mode: 'form' }, ...extra }));
    await card('el_action', { kind: 'browser', connectionId: 'browser-action:ada' });
    await card('el_site', { kind: 'browser', connectionId: 'browser-site:ada' });
    await card('el_brake', { kind: 'autonomy', connectionId: 'autonomy:brake' });
    await card('el_app', { kind: 'account', connectionId: 'conn_1' }, { autonomy: { row: 'act' }, request: { message: 'Let task #4 create filter in Gmail?', mode: 'form' } });
    await card('el_question', { kind: 'account', connectionId: 'conn_1' }, { request: { message: 'Which calendar?', mode: 'form' } });
    await card('el_login', { kind: 'browser', connectionId: 'browser-login:ada' });
    await card('el_done', { kind: 'browser', connectionId: 'browser-action:ada' }, { status: 'accepted' });
    const answered: string[] = [];
    const elicitations = { answer: async (_task: string, id: string) => { answered.push(id); return {} as never; } } as never;
    expect(await settleActionCards(store, elicitations)).toBe(4);
    expect(answered.sort()).toEqual(['el_action', 'el_app', 'el_brake', 'el_site']);
    expect(await store.kvGet(ACTION_CARDS_MIGRATION_KEY)).toBeDefined();
    expect(await settleActionCards(store, elicitations)).toBe(0);
    expect(actionCard({ status: 'open', source: { kind: 'browser', connectionId: 'browser-login:x' }, request: { message: '' } } as never)).toBe(false);
    await store.close();
  });
});

describe('dropAgentBudgets', () => {
  it('leaves a task with no agent budget as it was', () => {
    const params = { paymentPolicy: { budget: 100 }, responder: { provider: 'claude', authority: { authorization: { level: 'viewer' } } } };
    expect(dropAgentBudgets(params)).toEqual([]);
    expect(params).toEqual({ paymentPolicy: { budget: 100 }, responder: { provider: 'claude', authority: { authorization: { level: 'viewer' } } } });
  });
});
