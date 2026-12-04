import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { allowed } from '../src/platform/authz/decision.js';
import { flushShadowCounts, intendedDisagreement, recordShadow, shadowCounts, storedShadowCounts } from '../src/platform/authz/shadow.js';
import { stubGateway } from './helpers/stub-gateway.js';
import { AuthorizationService, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority, connectLiveAuthority } from '../src/platform/tokens.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import type { AuthorizationSelection } from '../src/domain/types.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * The permission engine (wiki features/permission-engine): one decision
 * function, a principal resolved once, and the decision path in words.
 */
describe.each(storeBackends)('the permission engine ($name)', ({ name, open }) => {
  async function fixture() {
    const store = await open();
    store.connectUserNames(() => [{ id: 'ada', name: 'Ada Owner' }, { id: 'dana', name: 'Dana Dev' }, { id: 'olga', name: 'Olga Other' }]);
    await store.claimPersonalOrganization('ada');
    await store.setOrganizationMembership('org_personal', 'dana', 'member');
    const project = await store.createProject('tavya');
    const hidden = await store.createProject('Payroll');
    const authorization = await AuthorizationService.create(store);
    await authorization.grant('system:test', { principalId: 'user:ada', scopeKey: 'organization:org_personal', profileId: 'superadmin' });
    await authorization.grant('system:test', { principalId: 'user:dana', scopeKey: projectScope(project.id), profileId: 'developer' });
    const tokens = new TokenAuthority(store);
    connectLiveAuthority(tokens, authorization);
    const client = { workflow: {
      getHandle: () => ({ executeUpdate: async () => undefined, query: async () => [], signal: async () => undefined }),
      start: async () => ({}),
    } } as any;
    const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization });
    const engine = api.engine;
    const tokenFor = async (userId: string, projectId = project.id) => (await tokens.mintPrincipal(`user:${userId}`,
      await authorization.capabilities(`user:${userId}`, projectId, 'org_personal'), projectId, undefined, 'org_personal')).token;
    const developer: AuthorizationSelection = { level: 'developer', scope: 'projects', projectIds: [project.id] };
    const danasTask = await api.createTask(await tokenFor('dana'), { projectId: project.id, workflow: 'just-do', title: 'Deploy',
      prompt: 'Deploy it.', authorization: developer });
    return { store, project, hidden, authorization, tokens, api, engine, tokenFor, developer, danasTask };
  }

  it('is the one place capabilities are checked: nothing outside it calls TokenAuthority.check', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) { if (!file.endsWith(path.join('platform', 'authz'))) walk(file); continue; }
        if (!file.endsWith('.ts') || file.endsWith('tokens.ts')) continue;
        const text = fs.readFileSync(file, 'utf8');
        if (/\btokens[!?]?\.check\(/.test(text)) offenders.push(path.relative(process.cwd(), file));
      }
    };
    walk(path.join(process.cwd(), 'src'));
    expect(offenders).toEqual([]);
  });

  it('explains a task\'s authority in words: whom it acts for, its level, who approved a credential, and that it still holds', async () => {
    const f = await fixture();
    const vault = new VaultItems(f.store, undefined, undefined, 'org_personal');
    const key = await vault.save({ type: 'api-key', label: 'Stripe dashboard', domains: ['stripe.com'], policy: { use: 'ask', reveal: 'never' } });
    const asked = await vault.request({ taskId: f.danasTask.id, projectId: f.project.id, caps: [], itemId: key.id, mode: 'use' });
    await vault.resolve(asked.requestId!, { action: 'task', by: 'user:ada' });
    const ada = (await f.engine.principal(await f.tokenFor('ada')))!;
    const decision = await f.engine.authorize(ada, { kind: 'task-can', taskId: f.danasTask.id, capability: `use-credential:item:${key.id}` } as never);
    const { text, allow } = await f.engine.explain(ada, decision);
    expect(allow).toBe(true);
    expect(text).toMatch(/^Task #\d+ acts for Dana Dev \(Developer in [^)]+\); it is authorized as Developer, granted by Dana Dev; use-credential:item:\S+ was approved for it by you on \d+ \w+; /);
    expect(text).toMatch(/→ allowed\.$/);
  });

  it('says a task granted something its person can no longer grant no longer holds it', async () => {
    const f = await fixture();
    const ada = (await f.engine.principal(await f.tokenFor('ada')))!;
    const before = await f.engine.authorize(ada, { kind: 'task-can', taskId: f.danasTask.id, capability: 'task:create' } as never);
    expect(before.allow).toBe(true);
    expect((await f.engine.explain(ada, before)).text).toContain('Dana Dev can still grant it');
    await f.authorization.revoke('system:test', 'user:dana', projectScope(f.project.id));
    await f.authorization.grant('system:test', { principalId: 'user:dana', scopeKey: projectScope(f.project.id), profileId: 'viewer' });
    const after = await f.engine.authorize(ada, { kind: 'task-can', taskId: f.danasTask.id, capability: 'task:create' } as never);
    expect(after.allow).toBe(false);
    expect((await f.engine.explain(ada, after)).text).toContain('it was granted task:create, but Dana Dev can no longer grant it');
  });

  it('never names what its reader cannot see (#1102): another project is "a project you can\'t see"', async () => {
    const f = await fixture();
    const dana = (await f.engine.principal(await f.tokenFor('dana')))!;
    const refused = await f.engine.authorize(dana, 'project:settings:write', { projectId: f.hidden.id });
    expect(refused.allow).toBe(false);
    const { text } = await f.engine.explain(dana, refused);
    expect(text).not.toContain('Payroll');
    expect(text).toContain('a project you can\'t see');
    // The same question in a project Dana reads names it.
    const own = await f.engine.explain(dana, await f.engine.authorize(dana, 'project:settings:write', { projectId: f.project.id }));
    expect(own.text).toContain('project tavya');
    expect(own.whoCanGrant).toBe('Ada Owner');
  });

  it('narrows a turn acting for a person at its next check once the person\'s role is lowered, keeping what others approved', async () => {
    const f = await fixture();
    const stored = (await f.store.getTask(f.danasTask.id))!.params._authorization as { delegationId: string; capabilities: string[] };
    const { token } = await f.tokens.mint({ taskId: f.danasTask.id, profileId: 'do-default', role: 'do', principal: 'user:dana',
      projectId: f.project.id, organizationId: 'org_personal', ceiling: ['*'], grantorCaps: [...stored.capabilities, 'settings:read'],
      delegationId: stored.delegationId, beyondPerson: ['settings:read', 'task:escalate'] });
    expect((await f.engine.check(token, 'task:create', { projectId: f.project.id })).ok).toBe(true);
    await f.authorization.revoke('system:test', 'user:dana', projectScope(f.project.id));
    await f.authorization.grant('system:test', { principalId: 'user:dana', scopeKey: projectScope(f.project.id), profileId: 'viewer' });
    const narrowed = await f.engine.check(token, 'task:create', { projectId: f.project.id });
    expect(narrowed).toMatchObject({ ok: false, missing: 'task:create' });
    expect(narrowed.reason).toContain('the person this task acts for no longer holds it');
    // What Dana still holds, and what someone else approved, it keeps for the turn.
    expect((await f.engine.check(token, 'task:read', { projectId: f.project.id })).ok).toBe(true);
    expect((await f.engine.check(token, 'settings:read')).ok).toBe(true);
  });

  it('records a decision under the one who decides, never the person an agent acts for (#1071)', async () => {
    const f = await fixture();
    const stored = (await f.store.getTask(f.danasTask.id))!.params._authorization as { delegationId: string; capabilities: string[] };
    const { token } = await f.tokens.mint({ taskId: f.danasTask.id, profileId: 'do-default', role: 'do', principal: 'user:dana',
      projectId: f.project.id, organizationId: 'org_personal', ceiling: ['*'], grantorCaps: stored.capabilities, delegationId: stored.delegationId });
    const agent = (await f.engine.principal(token))!;
    expect(agent).toMatchObject({ kind: 'task-agent', id: `task-agent:${f.danasTask.id}:do`, person: 'dana', interactive: false });
    expect((await f.engine.principal(await f.tokenFor('dana')))).toMatchObject({ kind: 'person', id: 'user:dana', interactive: true });
  });

  it('measures what it costs: a capability check, and a request decision', async () => {
    const f = await fixture();
    const token = await f.tokenFor('dana');
    const dana = (await f.engine.principal(token))!;
    const times = async (run: () => Promise<unknown>) => {
      const samples: number[] = [];
      for (let i = 0; i < 200; i++) { const at = performance.now(); await run(); samples.push(performance.now() - at); }
      samples.sort((a, b) => a - b);
      return { median: samples[100]!, p95: samples[190]! };
    };
    const capability = await times(() => f.engine.check(token, 'task:read', { projectId: f.project.id }));
    // A turn acting for a person asks again whether they still hold it (the live bound).
    const stored = (await f.store.getTask(f.danasTask.id))!.params._authorization as { delegationId: string; capabilities: string[] };
    const agent = (await f.tokens.mint({ taskId: f.danasTask.id, profileId: 'do-default', role: 'do', principal: 'user:dana',
      projectId: f.project.id, organizationId: 'org_personal', ceiling: ['*'], grantorCaps: stored.capabilities,
      delegationId: stored.delegationId, beyondPerson: ['task:escalate'] })).token;
    const bound = await times(() => f.engine.check(agent, 'task:read', { projectId: f.project.id }));
    const vault = new VaultItems(f.store, undefined, undefined, 'org_personal');
    const key = await vault.save({ type: 'api-key', label: 'K', domains: ['k.example'], policy: { use: 'ask', reveal: 'never' } });
    const asked = await vault.request({ taskId: f.danasTask.id, projectId: f.project.id, caps: [], itemId: key.id, mode: 'use' });
    const request = (await vault.requests()).find((candidate) => candidate.id === asked.requestId)!;
    const decide = await times(() => f.engine.authorize(dana, { kind: 'decide-request', type: 'credential', request,
      organizationId: 'org_personal', verb: 'deny' } as never));
    process.stderr.write(`[authz cost ${name}] capability median ${capability.median.toFixed(3)} ms p95 ${capability.p95.toFixed(3)} ms; agent (person-bound) median ${bound.median.toFixed(3)} ms p95 ${bound.p95.toFixed(3)} ms; `
      + `credential decision median ${decide.median.toFixed(3)} ms p95 ${decide.p95.toFixed(3)} ms\n`);
    // Bounds generous enough for a loaded CI runner: the point is that it is measured, and not pathological.
    expect(capability.p95).toBeLessThan(50);
    expect(bound.p95).toBeLessThan(100);
    expect(decide.p95).toBeLessThan(250);
  });

  // Staging redeploys several times a day, so what the shadow comparators saw must outlive a restart (#1244):
  // #1215 reads a week of them to decide which comparators to delete.
  it('keeps shadow counts per site and UTC day in the store, merged across processes', async () => {
    const f = await fixture();
    const site = `test.durable.${name}`;
    intendedDisagreement(site, 'a test site whose disagreement is deliberate');
    const today = new Date().toISOString().slice(0, 10);
    for (let i = 0; i < 3; i++) await f.engine.shadow(site, allowed(), async () => true);
    await f.engine.shadow(site, allowed(), async () => false);
    expect(await f.store.kvGet(`authz-shadow:${today}:${site}`)).toBeUndefined(); // the hot path only counts in memory
    await flushShadowCounts();
    expect(JSON.parse((await f.store.kvGet(`authz-shadow:${today}:${site}`))!)).toEqual({ agreed: 3, disagreed: 1 });
    expect(shadowCounts()[site]).toMatchObject({ agreed: 3, disagreed: 1, intended: 'a test site whose disagreement is deliberate' });

    // Another process (the worker) flushes the same key between this one's read and its write: neither overwrites the other.
    await f.engine.shadow(site, allowed(), async () => true);
    const compareAndSet = f.store.kvCompareAndSet.bind(f.store);
    let raced = false;
    f.store.kvCompareAndSet = async (key, expected, next) => {
      if (!raced && key === `authz-shadow:${today}:${site}`) {
        raced = true;
        await compareAndSet(key, expected, JSON.stringify({ agreed: 13, disagreed: 1 }));
      }
      return compareAndSet(key, expected, next);
    };
    await flushShadowCounts();
    f.store.kvCompareAndSet = compareAndSet;
    expect(raced).toBe(true);
    expect(JSON.parse((await f.store.kvGet(`authz-shadow:${today}:${site}`))!)).toEqual({ agreed: 14, disagreed: 1 });

    // Each outcome counts on its own UTC day; `since` leaves out earlier days.
    await recordShadow({ site, engine: true, legacy: true, detail: {}, at: Date.UTC(2026, 10, 30, 23, 59) }, undefined, f.store);
    await recordShadow({ site, engine: false, legacy: true, detail: {}, at: Date.UTC(2026, 11, 1, 0, 1) }, undefined, f.store);
    await flushShadowCounts();
    const stored = await storedShadowCounts(f.store);
    expect(stored.byDay['2026-11-30']![site]).toEqual({ agreed: 1, disagreed: 0 });
    expect(stored.byDay['2026-12-01']![site]).toEqual({ agreed: 0, disagreed: 1 });
    expect(stored.total[site]).toMatchObject({ agreed: 15, disagreed: 2, days: 3, intended: 'a test site whose disagreement is deliberate' });
    const since = await storedShadowCounts(f.store, '2026-12-01');
    expect(Object.keys(since.byDay)).not.toContain('2026-11-30');
    expect(since.total[site]).toMatchObject({ agreed: 14, disagreed: 2, days: 2 });
  });

  it('writes nothing when shadow mode is off (production)', async () => {
    const f = await fixture();
    const site = `test.durable-off.${name}`;
    const before = process.env.KARMAX_AUTHZ_SHADOW;
    process.env.KARMAX_AUTHZ_SHADOW = '0';
    try { await f.engine.shadow(site, allowed(), async () => true); }
    finally { process.env.KARMAX_AUTHZ_SHADOW = before; }
    await flushShadowCounts();
    expect(await f.store.kvEntries('authz-shadow:')).toEqual([]);
    expect(shadowCounts()[site]).toBeUndefined();
  });
});

describe('shadow counts survive a restart (#1244)', () => {
  it('flushes what is still counted in memory when the store closes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-authz-shadow-'));
    try {
      const file = path.join(dir, 'karmax.db');
      const store = await Store.create(file);
      const at = Date.UTC(2026, 11, 3, 12);
      await recordShadow({ site: 'test.restart', engine: true, legacy: true, detail: {}, at }, undefined, store);
      await store.close();
      const reopened = await Store.create(file);
      expect(await reopened.kvGet('authz-shadow:2026-12-03:test.restart')).toBe(JSON.stringify({ agreed: 1, disagreed: 0 }));
      await reopened.close();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('GET /api/authorization/engine returns the stored counts by day and in total, keeping counts since boot', async () => {
    const h = await stubGateway();
    try {
      await h.store.kvSet('authz-shadow:2026-12-01:spend.view', JSON.stringify({ agreed: 4, disagreed: 0 }));
      await h.store.kvSet('authz-shadow:2026-12-02:spend.view', JSON.stringify({ agreed: 2, disagreed: 1 }));
      await recordShadow({ site: 'connection.view', engine: true, legacy: true, detail: {}, at: Date.UTC(2026, 11, 2, 8) }, undefined, h.store);
      const { token } = await h.tokens.mintPrincipal('user:ops', ['diagnostic:read']);
      const read = async (query = '') => {
        const res = await fetch(`${h.base}/api/authorization/engine${query}`, { headers: { authorization: `Bearer ${token}` } });
        return { status: res.status, body: await res.json() as any };
      };
      const all = await read();
      expect(all.status).toBe(200);
      expect(all.body.shadow).toBeTypeOf('object');
      // Counted in memory a moment ago, but read as stored: the read flushes this process's counts first.
      expect(all.body.shadowByDay).toEqual({
        '2026-12-01': { 'spend.view': { agreed: 4, disagreed: 0 } },
        '2026-12-02': { 'spend.view': { agreed: 2, disagreed: 1 }, 'connection.view': { agreed: 1, disagreed: 0 } },
      });
      expect(all.body.shadowTotal['spend.view']).toEqual({ agreed: 6, disagreed: 1, days: 2 });
      const since = await read('?since=2026-12-02');
      expect(Object.keys(since.body.shadowByDay)).toEqual(['2026-12-02']);
      expect(since.body.shadowTotal['spend.view']).toEqual({ agreed: 2, disagreed: 1, days: 1 });
      expect((await read('?since=yesterday')).status).toBe(400);
    } finally { await h.close(); }
  });
});
