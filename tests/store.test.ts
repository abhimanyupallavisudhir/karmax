import * as __asyncCollections from '../src/util/async-collections.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { Store, isReviewRequestEvent, deleteRows } from '../src/store/db.js';
import { storeBackends } from './helpers/store-backends.js';

describe.each(storeBackends)('Store ($name)', ({ name, open }) => {
  let store: Store;
  beforeEach(async () => {
    store = (await open());
  });

  // A parent's Sub-tasks panel reads its children from here: a finished child is
  // archived out of the live task list and a replaced parent run forgets settled
  // children, so neither may be missing or fall back to "setup" (task #367).
  it('summarizes every child of a parent with its list fields, archived ones included', async () => {
    const project = await store.createProject('Children');
    const make = (title: string, parentTaskId?: string) => store.createTask({ projectId: project.id, title, workflow: 'software-dev',
      workflowVersion: '1.26.0', params: { prompt: title }, ...(parentTaskId ? { parentTaskId } : {}) });
    const parent = await make('Parent');
    const first = await make('First', parent.id);
    const second = await make('Second', parent.id);
    await make('Unrelated');
    const view = (status: string, stage: string) => ({ taskId: first.id, title: 'First', workflow: 'software-dev', stage, status,
      messages: [{ id: 'm', role: 'user', text: 'x'.repeat(10_000), ts: 1 }], actions: [], updatedAt: 1 }) as any;
    await store.saveView(first.id, view('done', 'done'));
    await store.saveView(second.id, { ...view('waiting', 'review'), taskId: second.id, title: 'Second', waitingFor: { kind: 'parent', detail: 'Review me' } });
    expect((await store.getTask(first.id))?.params.archived).toBe(true);
    const summaries = await store.childTaskSummaries(parent.id);
    expect(summaries.map((summary) => summary.id)).toEqual([first.id, second.id]);
    expect(summaries[0]).toMatchObject({ num: first.num, title: 'First', workflow: 'software-dev', lastView: { stage: 'done', status: 'done' } });
    expect(summaries[1]!.lastView).toMatchObject({ stage: 'review', status: 'waiting', waitingFor: { kind: 'parent' } });
    expect(JSON.stringify(summaries)).not.toContain('x'.repeat(100));
    expect(await store.childTaskSummaries(first.id)).toEqual([]);
  });

  // The overview's Agent forks panel: a finished fork is archived out of the live
  // task list, so the source task's view must still carry it, forks of forks too.
  it('summarizes every agent fork of a task, archived and nested ones included', async () => {
    const project = await store.createProject('Forks');
    const other = await store.createProject('Elsewhere');
    const make = (title: string, params: Record<string, unknown>, projectId = project.id) => store.createTask({ projectId, title,
      workflow: 'software-dev', workflowVersion: '1.26.0', params: { prompt: title, ...params } });
    const source = await make('Source', {});
    const first = await make('First', { 'agent:do': { resumeFrom: { taskId: source.id, role: 'do' } } });
    const nested = await make('Nested', { 'agent:do': { resumeFrom: { taskId: first.id, role: 'do' } } });
    const confirmer = await make('Confirmer', { confirm: { layers: [{ kind: 'agent', resumeFrom: { taskId: source.id, role: 'merge' } }] } });
    await make('Raw session', { 'agent:do': { resumeFrom: { sessionId: source.id } } });
    await make('Mention', { prompt: `see ${source.id}` });
    await make('Other project', { 'agent:do': { resumeFrom: { taskId: source.id, role: 'do' } } }, other.id);
    await store.saveView(first.id, { taskId: first.id, title: 'First', workflow: 'software-dev', stage: 'done', status: 'done',
      messages: [], actions: [], updatedAt: 1 } as any);
    expect((await store.getTask(first.id))?.params.archived).toBe(true);
    const forks = await store.forkTaskSummaries(source.id);
    expect(forks.map((fork) => [fork.id, fork.forkOf])).toEqual([
      [first.id, [source.id]], [nested.id, [first.id]], [confirmer.id, [source.id]]]);
    expect(forks[0]).toMatchObject({ num: first.num, title: 'First', lastView: { stage: 'done', status: 'done' } });
    expect(await store.forkTaskSummaries(nested.id)).toEqual([]);
  });

  // The mirror image: a fork's Forked from panel names every task it descends
  // from, archived ones too, oldest first.
  it('summarizes every task a fork descends from, archived and nested ones included', async () => {
    const project = await store.createProject('Fork sources');
    const other = await store.createProject('Elsewhere');
    const make = (title: string, params: Record<string, unknown>, projectId = project.id) => store.createTask({ projectId, title,
      workflow: 'software-dev', workflowVersion: '1.26.0', params: { prompt: title, ...params } });
    const foreign = await make('Other project', {}, other.id);
    const root = await make('Root', { 'agent:do': { resumeFrom: { taskId: foreign.id, role: 'do' } } });
    const side = await make('Side', {});
    const first = await make('First', { 'agent:do': { resumeFrom: { taskId: root.id, role: 'do' } } });
    const nested = await make('Nested', { 'agent:do': { resumeFrom: { taskId: first.id, role: 'do' } },
      confirm: { layers: [{ kind: 'agent', resumeFrom: { taskId: side.id, role: 'merge' } }] } });
    const looped = await make('Looped', {});
    await store.updateTaskParams(looped.id, { prompt: 'Looped', 'agent:do': { resumeFrom: { taskId: looped.id, role: 'do' } } } as any);
    await store.saveView(root.id, { taskId: root.id, title: 'Root', workflow: 'software-dev', stage: 'done', status: 'done',
      messages: [], actions: [], updatedAt: 1 } as any);
    expect((await store.getTask(root.id))?.params.archived).toBe(true);
    const sources = await store.forkSourceTaskSummaries(nested.id);
    expect(sources.map((source) => [source.id, source.forkOf])).toEqual([
      [root.id, []], [side.id, []], [first.id, [root.id]]]);
    expect(sources[0]).toMatchObject({ num: root.num, title: 'Root', lastView: { stage: 'done', status: 'done' } });
    expect(await store.forkSourceTaskSummaries(side.id)).toEqual([]);
    expect(await store.forkSourceTaskSummaries(looped.id)).toEqual([]);
  });

  // Ids only carry millisecond time plus random bytes, so children created in
  // the same millisecond must keep their insertion order rather than id order.
  it('lists children created in the same millisecond in creation order', async () => {
    const project = await store.createProject('Same millisecond');
    const parent = await store.createTask({ projectId: project.id, title: 'Parent', workflow: 'software-dev', workflowVersion: '1.26.0', params: { prompt: 'p' } });
    vi.spyOn(Date, 'now').mockReturnValue(1_790_000_000_000);
    const children = [];
    for (let i = 0; i < 8; i++)
      children.push(await store.createTask({ projectId: project.id, title: `Child ${i}`, workflow: 'software-dev',
        workflowVersion: '1.26.0', params: { prompt: `c${i}` }, parentTaskId: parent.id }));
    vi.restoreAllMocks();
    expect((await store.childTaskSummaries(parent.id)).map((summary) => summary.id)).toEqual(children.map((child) => child.id));
  });

  it('finds a merged result without loading the task event history', async () => {
    const project = await store.createProject('Merge');
    const task = await store.createTask({ projectId: project.id, title: 'T', workflow: 'just-do', workflowVersion: '1', params: { prompt: 'fixture' } });
    await store.appendEvent({ taskId: task.id, type: 'merge.result', ts: 1, payload: { merged: false } });
    expect(await store.hasMergedTaskEvent(task.id)).toBe(false);
    await store.appendEvent({ taskId: task.id, type: 'merge.result', ts: 2, payload: { merged: true } });
    expect(await store.hasMergedTaskEvent(task.id)).toBe(true);
  });

  it('deduplicates GitHub PR observations and expires them after a month', async () => {
    expect(await store.claimGithubPrObservation('digest', 1000)).toBe(true);
    expect(await store.claimGithubPrObservation('digest', 1001)).toBe(false);
    expect((await store.retentionSweep(1000 + 31 * 86400_000)).githubPrObservations).toBe(1);
    expect(await store.claimGithubPrObservation('digest', 1000 + 31 * 86400_000)).toBe(true);
  });

  it('removes project admission reservations with the project', async () => {
    const project = await store.createProject('Reservations');
    const task = await store.createTask({ projectId: project.id, title: 'T', workflow: 'just-do', workflowVersion: '1', params: { prompt: 'fixture' } });
    await store.db.prepare(`INSERT INTO usage_admissions
      (id, organizationId, projectId, taskId, kind, provider, fundingSource, state, createdAt)
      VALUES (?, ?, ?, ?, 'agent', 'mock', 'byok', 'active', 1)`)
      .run('reservation', project.organizationId, project.id, task.id);
    await store.deleteProject(project.id);
    expect(await store.db.prepare('SELECT id FROM usage_admissions WHERE projectId=?').all(project.id)).toEqual([]);
  });

  it('removes a task\'s resource checkpoint pointers with the task and the project', async () => {
    const project = await store.createProject('Resource pointers');
    const kept = await store.createTask({ projectId: project.id, title: 'Kept', workflow: 'just-do', workflowVersion: '1', params: { prompt: 'fixture' } });
    const gone = await store.createTask({ projectId: project.id, title: 'Gone', workflow: 'just-do', workflowVersion: '1', params: { prompt: 'fixture' } });
    await store.kvSet(`resource-checkpoint:${kept.id}:attachment`, '{}');
    await store.kvSet(`resource-checkpoint:${gone.id}:attachment`, '{}');
    await store.deleteTask(gone.id);
    expect(await store.kvGet(`resource-checkpoint:${gone.id}:attachment`)).toBeUndefined();
    expect(await store.kvGet(`resource-checkpoint:${kept.id}:attachment`)).toBe('{}');
    await store.deleteProject(project.id);
    expect(await store.kvGet(`resource-checkpoint:${kept.id}:attachment`)).toBeUndefined();
  });

  it('keeps a task\'s delegation and authorization across other projects when one of them is deleted, without that one', async () => {
    // Task #610: after its agent deleted a throwaway project it had been granted,
    // every later turn failed to mint ("invalid, expired, or task-mismatched human
    // delegation"): the whole delegation was revoked, and the task could not run again.
    const { TokenAuthority } = await import('../src/platform/tokens.js');
    const tokens = new TokenAuthority(store);
    const doomed = await store.createProject('Throwaway');
    const home = await store.createProject('Home');
    const expiresAt = Date.now() + 60_000;
    const delegation = (id: string, taskId: string, scope: Record<string, unknown>, parentDelegationId?: string) =>
      store.putHumanDelegation(id, { id, taskId, humanUserId: 'owner', organizationId: 'org_personal', ...scope,
        ...(parentDelegationId ? { parentDelegationId } : {}), issuedAt: Date.now(), expiresAt }, expiresAt);
    const authorization = (delegationId: string) => ({ level: 'developer', scope: 'projects', projectIds: [home.id, doomed.id],
      organizationId: 'org_personal', capabilities: ['task:read'], delegationId });
    const own = await store.createTask({ projectId: home.id, title: 'Agent', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: 'fixture', _authorization: authorization('dlg_own'),
        _agentAuthorization: { 'agent-1': { ...authorization('dlg_called'), requested: { authorization: { level: 'developer', scope: 'projects', projectIds: [home.id, doomed.id] } } } } } });
    const inside = await store.createTask({ projectId: doomed.id, title: 'Canary', workflow: 'just-do', workflowVersion: '1', params: { prompt: 'fixture' } });
    await delegation('dlg_own', own.id, { projectIds: [home.id, doomed.id] });
    await delegation('dlg_called', own.id, { projectIds: [doomed.id, home.id] }, 'dlg_own');
    await delegation('dlg_canary', inside.id, { projectIds: [doomed.id, home.id] });
    await delegation('dlg_only', own.id, { projectIds: [doomed.id] });
    await delegation('dlg_primary', own.id, { projectId: doomed.id });

    await store.deleteProject(doomed.id);

    const live = async (id: string) => (await store.getHumanDelegation(id))?.projectIds;
    expect(await live('dlg_own')).toEqual([home.id]);
    expect(await live('dlg_called')).toEqual([home.id]);
    for (const id of ['dlg_canary', 'dlg_only', 'dlg_primary']) expect(await store.getHumanDelegation(id)).toBeUndefined();
    const params = (await store.getTask(own.id))!.params as any;
    expect(params._authorization.projectIds).toEqual([home.id]);
    expect(params._authorization.delegationId).toBe('dlg_own');
    expect(params._agentAuthorization['agent-1'].projectIds).toEqual([home.id]);
    expect(params._agentAuthorization['agent-1'].requested.authorization.projectIds).toEqual([home.id]);
    // The next turn mints from what is stored, as `turnAuthority` does.
    for (const entry of [params._authorization, params._agentAuthorization['agent-1']]) {
      const minted = await tokens.mint({ taskId: own.id, profileId: 'agent', principal: 'user:owner', projectIds: entry.projectIds,
        organizationId: 'org_personal', delegationId: entry.delegationId, ceiling: ['task:read'], grantorCaps: ['task:read'] });
      expect(minted.record.humanSubject?.userId).toBe('owner');
    }
  });

  it('exports personal data without holding a database write transaction', async () => {
    vi.spyOn(store, 'getSettings').mockImplementation(async () => {
      expect(store.db.inTransaction()).toBe(false);
      return undefined;
    });
    await store.exportUserData('no-records');
  });

  it('looks up literal kv prefixes through the primary-key range', async () => {
    await store.kvSet('case:A', 'one');
    await store.kvSet('case:a', 'two');
    await store.kvSet('case%literal', 'three');
    const prepare = vi.spyOn(store.db, 'prepare');
    expect(await store.kvEntries('case:A')).toEqual([{ key: 'case:A', value: 'one' }]);
    expect(await store.kvEntries('case%')).toEqual([{ key: 'case%literal', value: 'three' }]);
    expect(prepare.mock.calls.some(([sql]) => /FROM kv WHERE k(?: COLLATE "C")? >= \? AND k(?: COLLATE "C")? < \?/.test(sql))).toBe(true);
  });

  it('compares and sets a kv value atomically', async () => {
    expect(await store.kvCompareAndSet('cas:k', undefined, 'one')).toBe(true);
    expect(await store.kvCompareAndSet('cas:k', undefined, 'other')).toBe(false);
    expect(await store.kvCompareAndSet('cas:k', 'stale', 'two')).toBe(false);
    expect(await store.kvGet('cas:k')).toBe('one');
    expect(await store.kvCompareAndSet('cas:k', 'one', 'two')).toBe(true);
    expect(await store.kvCompareAndSet('cas:k', 'one', undefined)).toBe(false);
    expect(await store.kvCompareAndSet('cas:k', 'two', undefined)).toBe(true);
    expect(await store.kvGet('cas:k')).toBeUndefined();
    expect(await store.kvCompareAndSet('cas:k', undefined, undefined)).toBe(true);
    // Only one of two racing writers that read the same value wins.
    await store.kvSet('cas:race', 'base');
    expect((await Promise.all([store.kvCompareAndSet('cas:race', 'base', 'a'), store.kvCompareAndSet('cas:race', 'base', 'b')]))
      .filter(Boolean)).toHaveLength(1);
  });

  it.skipIf(name !== 'SQLite')('indexes event type with task id for inbox and approval scans', async () => {
    const indexes = await store.db.prepare('PRAGMA index_list(events)').all() as Array<{ name: string }>;
    expect(indexes.map((row) => row.name)).toContain('idx_events_type');
  });

  it('does not rescan completed row migrations on each boot', async () => {
    const queries: string[] = [];
    const prepare = store.db.prepare.bind(store.db);
    store.db.prepare = ((sql: string) => { queries.push(sql); return prepare(sql); }) as typeof store.db.prepare;
    await (store as any).migrateData();
    expect(queries.some((sql) => /SELECT id, config FROM projects|SELECT k, v FROM kv WHERE k LIKE 'vault:items/.test(sql))).toBe(false);
  });

  it.skipIf(name !== 'SQLite')('expires old events and audit entries while retaining recent history', async () => {
    expect(((await store.db.prepare('PRAGMA synchronous').get()) as { synchronous: number }).synchronous).toBe(1);
    const now = Date.UTC(2026, 8, 26);
    const project = await store.createProject('Retention');
    const task = await store.createTask({ projectId: project.id, title: 'T', workflow: 'just-do', workflowVersion: '1', params: { prompt: 'fixture' } });
    await store.appendEvent({ taskId: task.id, type: 'task.note', ts: now - 91 * 86400_000, payload: { text: 'old' } });
    await store.appendEvent({ taskId: task.id, type: 'task.note', ts: now - 1 * 86400_000, payload: { text: 'new' } });
    await store.appendAudit({ principalId: 'user:a', action: 'old', ts: now - 366 * 86400_000 });
    await store.appendAudit({ principalId: 'user:a', action: 'new', ts: now - 1 * 86400_000 });
    const swept = await store.retentionSweep(now);
    expect(swept.events).toBe(1);
    expect(swept.auditEntries).toBe(1);
    expect((await store.eventsSince(task.id, 0)).map((event) => event.payload.text)).toEqual(['new']);
    expect((await store.db.prepare('SELECT action FROM audit_log ORDER BY seq').all())).toEqual([{ action: 'new' }]);
  });

  it('retains old unresolved approval requests until their resolution is recorded', async () => {
    const now = Date.UTC(2026, 8, 26);
    const project = await store.createProject('Approvals');
    const task = await store.createTask({ projectId: project.id, title: 'T', workflow: 'just-do', workflowVersion: '1', params: { prompt: 'fixture' } });
    await store.appendEvent({ taskId: task.id, type: 'permission.approval-requested',
      ts: now - 91 * 86400_000, payload: { requestId: 'ask' } });
    expect((await store.retentionSweep(now)).events).toBe(0);
    await store.appendEvent({ taskId: task.id, type: 'permission.approval-resolved',
      ts: now, payload: { requestId: 'ask' } });
    expect((await store.retentionSweep(now)).events).toBe(1);
  });

  it('revokes project-scoped tokens through indexed project membership', async () => {
    const project = await store.createProject('Tokens');
    const task = await store.createTask({ projectId: project.id, title: 'T', workflow: 'just-do', workflowVersion: '1', params: { prompt: 'fixture' } });
    await store.putScopedToken('by-project', 'one', { principal: 'user:a', projectId: project.id }, Date.now() + 1000);
    await store.putScopedToken('by-task', 'two', { principal: 'user:b', taskId: task.id }, Date.now() + 1000);
    await store.putScopedToken('other', 'three', { principal: 'user:c', projectIds: ['unrelated'] }, Date.now() + 1000);
    const queries: string[] = [];
    const prepare = store.db.prepare.bind(store.db);
    store.db.prepare = ((sql: string) => { queries.push(sql); return prepare(sql); }) as typeof store.db.prepare;
    expect(await store.revokeScopedTokens({ projectId: project.id })).toBe(2);
    expect((await store.db.prepare('SELECT tokenHash FROM scoped_tokens WHERE revokedAt IS NULL').all()))
      .toEqual([{ tokenHash: 'other' }]);
    expect(queries.some((sql) => sql.includes('SELECT tokenHash, json FROM scoped_tokens WHERE revokedAt IS NULL'))).toBe(false);
  });

  it('keeps a token that also reaches other projects when one of them is deleted, without that one', async () => {
    // Task #610: deleting a throwaway project an agent had been granted revoked the
    // agent's whole task token, so it could not even open its pull request.
    const doomed = await store.createProject('Throwaway');
    const home = await store.createProject('Home');
    const own = await store.createTask({ projectId: home.id, title: 'Agent', workflow: 'just-do', workflowVersion: '1', params: { prompt: 'fixture' } });
    const inside = await store.createTask({ projectId: doomed.id, title: 'Canary', workflow: 'just-do', workflowVersion: '1', params: { prompt: 'fixture' } });
    await store.putScopedToken('agent', 'one', { principal: 'agent:a', taskId: own.id, projectIds: [home.id, doomed.id] }, Date.now() + 60_000);
    await store.putScopedToken('canary', 'two', { principal: 'agent:b', taskId: inside.id, projectIds: [doomed.id, home.id] }, Date.now() + 60_000);
    await store.putScopedToken('primary', 'three', { principal: 'user:c', projectId: doomed.id, projectIds: [home.id] }, Date.now() + 60_000);
    expect(await store.revokeScopedTokens({ projectId: doomed.id })).toBe(2);
    expect((await store.db.prepare('SELECT tokenHash FROM scoped_tokens WHERE revokedAt IS NULL').all())).toEqual([{ tokenHash: 'agent' }]);
    expect((await store.db.prepare('SELECT projectId FROM scoped_token_projects WHERE tokenHash=?').all('agent'))).toEqual([{ projectId: home.id }]);
  });

  it('deprovisions a member without reading every live token body', async () => {
    const org = await store.createOrganization({ name: 'Tokens', ownerUserId: 'owner' });
    await store.setOrganizationMembership(org.id, 'member', 'member');
    await store.putScopedToken('member-token', 'one', { principal: 'user:member', organizationId: org.id }, Date.now() + 60_000);
    await store.putScopedToken('owner-token', 'two', { principal: 'user:owner', organizationId: org.id }, Date.now() + 60_000);
    const queries: string[] = [];
    const prepare = store.db.prepare.bind(store.db);
    store.db.prepare = ((sql: string) => { queries.push(sql); return prepare(sql); }) as typeof store.db.prepare;
    await store.deprovisionOrganizationUser(org.id, 'member');
    expect((await store.db.prepare('SELECT tokenHash FROM scoped_tokens WHERE revokedAt IS NULL').all()))
      .toEqual([{ tokenHash: 'owner-token' }]);
    expect(queries.some((sql) => sql.includes('SELECT tokenHash, json FROM scoped_tokens WHERE revokedAt IS NULL'))).toBe(false);
  });

  it.skipIf(name !== 'SQLite')('backfills indexed scopes on legacy durable tokens', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-token-scope-'));
    const file = path.join(dir, 'store.db');
    const legacy = new DatabaseSync(file);
    legacy.exec(`CREATE TABLE scoped_tokens (tokenHash TEXT PRIMARY KEY, tokenId TEXT NOT NULL UNIQUE,
      json TEXT NOT NULL, expiresAt INTEGER NOT NULL, revokedAt INTEGER)`);
    legacy.prepare('INSERT INTO scoped_tokens VALUES (?,?,?,?,NULL)')
      .run('old-token', 'old-id', JSON.stringify({ principal: 'user:old', projectIds: ['project-old'] }), Date.now() + 60_000);
    legacy.close();
    const migrated = await Store.create(file);
    try {
      expect(await migrated.revokeScopedTokens({ projectId: 'project-old' })).toBe(1);
    } finally { await migrated.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('deletes a task\'s kv rows through the primary-key range (PS-8)', async () => {
    const project = (await store.createProject('Prefix deletes'));
    const task = (await store.createTask({ projectId: project.id, title: 'Doomed', workflow: 'just-do', workflowVersion: '1', params: { prompt: 'x' } }));
    const kept = (await store.createTask({ projectId: project.id, title: 'Kept', workflow: 'just-do', workflowVersion: '1', params: { prompt: 'x' } }));
    for (const id of [task.id, kept.id]) {
      await store.kvSet(`turnsession:${id}#1`, 'x');
      await store.kvSet(`conversation-share-index:${id}:s`, `share-${id}`);
      await store.kvSet(`conversation-share:share-${id}`, 'y');
    }
    const prepare = vi.spyOn(store.db, 'prepare');
    await store.deleteTask(task.id);
    await store.clearTurnCheckpoints(kept.id);
    const sql = prepare.mock.calls.map(([statement]) => String(statement));
    prepare.mockRestore();
    expect(sql.filter((statement) => /FROM kv WHERE substr\(k/.test(statement))).toEqual([]);
    expect(sql.some((statement) => /FROM kv WHERE k(?: COLLATE "C")? >= \? AND k(?: COLLATE "C")? < \?/.test(statement))).toBe(true);
    expect(await store.kvGet(`turnsession:${task.id}#1`)).toBeUndefined();
    expect(await store.kvGet(`conversation-share:share-${task.id}`)).toBeUndefined();
    expect(await store.kvGet(`turnsession:${kept.id}#1`)).toBeUndefined();
    expect(await store.kvGet(`conversation-share:share-${kept.id}`)).toBe('y');
  });

  it.skipIf(name !== 'SQLite')('repairs unclassified usage at each boot through an index of only those rows (PS-5)', async () => {
    const insert = (id: string, costMicros: number) => store.db.prepare(`INSERT INTO usage_events
      (id, organizationId, provider, kind, quantity, unit, costMicros, startedAt, endedAt, costClassification)
      VALUES (?, 'org_personal', 'anthropic', 'model.tokens', 1, 'token', ?, 0, 1, 'none')`).run(id, costMicros);
    for (let i = 0; i < 50; i++) await insert(`classified-${i}`, 0);
    // A rollback to a release without the column writes unclassified rows again.
    await insert('unclassified', 5);
    const plan = await store.db.prepare(`EXPLAIN QUERY PLAN UPDATE usage_events SET costClassification='incurred'
      WHERE costMicros>0 AND costClassification='none'`).all() as Array<{ detail: string }>;
    expect(plan.map((row) => row.detail).join(' ')).toContain('idx_usage_unclassified');
    await (store as any).migrate();
    expect(await store.db.prepare("SELECT costClassification FROM usage_events WHERE id='unclassified'").get()).toEqual({ costClassification: 'incurred' });
    expect(await store.db.prepare("SELECT count(*) AS n FROM usage_events WHERE costClassification='none'").get()).toEqual({ n: 50 });
  });

  it('patches task fields without replacing unrelated metadata or merging revoked grants', async () => {
    const project = (await store.createProject('Parameter patches'));
    const task = (await store.createTask({ projectId: project.id, title: 'Resume', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'work', _workflowRunId: 'live-run',
        _authorization: { capabilities: ['old'], delegationId: 'revoked' } } }));
    (await store.patchTaskParams(task.id, { base: 'main', _authorization: { capabilities: ['new'] },
      nullable: null, ignored: undefined }));
    expect((await store.getTask(task.id))?.params).toEqual({ prompt: 'work', _workflowRunId: 'live-run',
      base: 'main', _authorization: { capabilities: ['new'] }, nullable: null });
  });

  it.skipIf(name !== 'SQLite')('reads hosted projects as PR delivery (push on tavya\'s repositories) while rejecting new local-only writes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-hosted-remote-'));
    const dbPath = path.join(dir, 'karmax.db');
    const previous = process.env.KARMAX_DEPLOYMENT;
    try {
      delete process.env.KARMAX_DEPLOYMENT;
      const legacy = (await Store.create(dbPath));
      const oldDefault = (await legacy.createProject('Old default'));
      const oldNone = (await legacy.createProject('Old explicit none', { remote: 'none' }));
      (await legacy.setSettings(oldNone.id, '__common__', { remote: 'none', target: 'main' }));
      // Until 2026-11-14 the hosted default was written down, also on repositories tavya hosts.
      const onTavya = (await legacy.createProject('On tavya', { remote: 'pr', repos: ['tavya:repo_notes1/notes.git'] }));
      (await legacy.close());

      process.env.KARMAX_DEPLOYMENT = 'hosted';
      const hosted = (await Store.create(dbPath));
      // An absent policy is the hosted default where it is read, not written down.
      expect((await hosted.getProject(oldDefault.id))?.config.remote).toBeUndefined();
      expect((await hosted.effectiveProjectConfig(oldDefault.id)).remote).toBe('pr');
      // A remote policy lives in the settings row alone (task #1323).
      expect((await hosted.getProject(oldNone.id))?.config).not.toHaveProperty('remote');
      expect((await hosted.effectiveProjectConfig(oldNone.id)).remote).toBe('pr');
      expect((await hosted.getSettings(oldNone.id, '__common__'))).toMatchObject({ remote: 'pr', target: 'main' });
      expect((await hosted.getProject(onTavya.id))?.config.remote).toBeUndefined();
      expect((await hosted.effectiveProjectConfig(onTavya.id)).remote).toBe('push');
      const created = (await hosted.createProject('New hosted'));
      expect(created.config.remote).toBeUndefined();
      expect((await hosted.effectiveProjectConfig(created.id)).remote).toBe('pr');
      await expect((async () => (await hosted.createProject('No local-only', { remote: 'none' })))()).rejects.toThrow(/hosted GitHub projects require/i);
      await expect((async () => (await hosted.updateProjectConfig(oldNone.id, { remote: 'none' })))()).rejects.toThrow(/hosted GitHub projects require/i);
      await expect((async () => (await hosted.setSettings(oldNone.id, '__common__', { remote: 'none' })))()).rejects.toThrow(/hosted GitHub projects require/i);
      (await hosted.close());
    } finally {
      if (previous === undefined) delete process.env.KARMAX_DEPLOYMENT;
      else process.env.KARMAX_DEPLOYMENT = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Task defaults own the shared fields (multiPr, remote, …) in `__common__`;
  // a copy in a workflow row would shadow them and revert every save.
  it('routes shared fields written to a workflow row into the shared row', async () => {
    const project = (await store.createProject('Shared settings'));
    (await store.setSettings(project.id, '__common__', { otherAttempts: 'cancel', multiPr: true }));
    (await store.setSettings(project.id, 'software-dev', { multiPr: false, onCommandFailure: 'continue' }));
    expect((await store.getSettings(project.id, 'software-dev'))).toEqual({ onCommandFailure: 'continue' });
    expect((await store.getSettings(project.id, '__common__'))).toEqual({ otherAttempts: 'cancel', multiPr: false });
    // Rows that are not a workflow's keep their keys.
    (await store.setSettings(project.id, 'payments', { budget: 5 }));
    expect((await store.getSettings(project.id, 'payments'))).toEqual({ budget: 5 });
  });

  // Several branches (multiPr) once had a second home in the project's config,
  // which only sub-tasks read (task #1318). The migration drops every copy and
  // leaves the shared rows as they were: they are what Task defaults showed and
  // what every top-level task ran with, so they win where the two disagreed.
  it('moves several branches out of stored project configs, the settings row winning', async () => {
    const write = (id: string, config: Record<string, unknown>) =>
      (store as any).db.prepare('UPDATE projects SET config=? WHERE id=?').run(JSON.stringify(config), id);
    const agrees = (await store.createProject('Agrees'));
    const disagrees = (await store.createProject('Disagrees'));
    const inherits = (await store.createProject('Inherits'));
    const untouched = (await store.createProject('Untouched', { copyGlobs: ['*.env'] }));
    (await store.setSettings(agrees.id, '__common__', { multiPr: true, otherAttempts: 'cancel' }));
    (await store.setSettings(disagrees.id, '__common__', { multiPr: true }));
    (await write(agrees.id, { multiPr: true, copyGlobs: ['a'] }));
    (await write(disagrees.id, { multiPr: false }));
    (await write(inherits.id, { multiPr: false, defaultBase: 'main' }));
    (await store.kvDelete('migration:settings-owned-project-config:v2')); // a database from before it
    const configOf = async (id: string) => JSON.parse(((await (store as any).db.prepare('SELECT config FROM projects WHERE id=?').get(id)) as any).config);

    (await (store as any).migrateSettingsOwnedConfig());
    expect((await configOf(agrees.id))).toEqual({ copyGlobs: ['a'] });
    expect((await configOf(disagrees.id))).toEqual({});
    expect((await configOf(inherits.id))).toEqual({ defaultBase: 'main' });
    expect((await configOf(untouched.id))).toEqual({ copyGlobs: ['*.env'] });
    expect((await store.getSettings(agrees.id, '__common__'))).toEqual({ multiPr: true, otherAttempts: 'cancel' });
    expect((await store.getSettings(disagrees.id, '__common__'))).toEqual({ multiPr: true });
    expect((await store.getSettings(inherits.id, '__common__'))).toBeUndefined();
    expect((await store.kvGet('migration:settings-owned-project-config:v2'))).toBe('1');

    // Done once: a copy written behind the store's back afterwards stays until forced.
    (await write(inherits.id, { multiPr: false }));
    (await (store as any).migrateSettingsOwnedConfig());
    expect((await configOf(inherits.id))).toEqual({ multiPr: false });
    (await (store as any).migrateSettingsOwnedConfig(true));
    expect((await configOf(inherits.id))).toEqual({});
  });

  it('keeps several branches in the shared row whichever way a project config is written', async () => {
    const project = (await store.createProject('Config writes', { multiPr: false }));
    expect((await store.getSettings(project.id, '__common__'))).toEqual({ multiPr: false });
    expect(project.config).not.toHaveProperty('multiPr');
    expect((await store.projectView(project)).config.multiPr).toBe(false);
    (await store.setSettings(project.id, '__common__', { multiPr: false, otherAttempts: 'ask' }));
    const updated = (await store.updateProjectConfig(project.id, { multiPr: true, copyGlobs: ['x'] }));
    expect(updated.config).toEqual({ copyGlobs: ['x'] });
    expect((await store.getSettings(project.id, '__common__'))).toEqual({ multiPr: true, otherAttempts: 'ask' });
    (await store.updateProjectConfig(project.id, { multiPr: null } as any));
    expect((await store.getSettings(project.id, '__common__'))).toEqual({ otherAttempts: 'ask' });
    const views = (await store.projectViews([project, (await store.createProject('Other'))]));
    expect(views.map((view) => view.config.multiPr)).toEqual([undefined, undefined]);
    (await expect(store.updateProjectConfig(project.id, { multiPr: 'on' } as any))).rejects.toThrow(/multiPr must be true or false/);
    (await expect(store.createProject('Bad', { multiPr: 1 } as any))).rejects.toThrow(/multiPr must be true or false/);
    expect((await store.listProjects()).some((p) => p.name === 'Bad')).toBe(false);
  });

  // remote and landingAuthority had the same two homes as several branches
  // until task #1323: Task defaults and top-level tasks read the settings row,
  // sub-tasks and some landing steps the config copy. The owner decided Task
  // defaults win; a project with no settings row, which showed its config's
  // remote as its own Task default, keeps it in a row of its own unless it only
  // repeats what the project inherits.
  it('moves remote policy and landing authority out of stored project configs, Task defaults winning', async () => {
    const write = (id: string, config: Record<string, unknown>) =>
      (store as any).db.prepare('UPDATE projects SET config=? WHERE id=?').run(JSON.stringify(config), id);
    const configOf = async (id: string) => JSON.parse(((await (store as any).db.prepare('SELECT config FROM projects WHERE id=?').get(id)) as any).config);
    const audits = async () => ((await (store as any).db.prepare('SELECT scopeKey, detail FROM audit_log WHERE action=? ORDER BY seq')
      .all('project.settings-moved')) as Array<{ scopeKey: string; detail: string }>).map((row) => ({ scopeKey: row.scopeKey, ...JSON.parse(row.detail) }));
    const effective = async (id: string) => {
      const config = (await store.effectiveProjectConfig(id));
      return { remote: config.remote, landingAuthority: config.landingAuthority ?? 'auto' };
    };
    (await store.setSettings('organization:org_personal', '__common__', { remote: 'pr', landingAuthority: 'auto' }));
    const rowWins = (await store.createProject('Row wins'));
    (await store.setSettings(rowWins.id, '__common__', { remote: 'push', landingAuthority: 'karmax' }));
    (await write(rowWins.id, { remote: 'pr', landingAuthority: 'external', copyGlobs: ['a'] }));
    const hidden = (await store.createProject('Hidden copy'));
    (await store.setSettings(hidden.id, '__common__', { otherAttempts: 'cancel' }));
    (await write(hidden.id, { remote: 'push', landingAuthority: 'external' }));
    const rowless = (await store.createProject('Row-less'));
    (await write(rowless.id, { remote: 'push', landingAuthority: 'external', defaultBase: 'develop', defaultTarget: 'main', copyGlobs: ['*.env'] }));
    const repeats = (await store.createProject('Repeats its organization'));
    (await write(repeats.id, { remote: 'pr' }));
    const legacy = (await store.createProject('Legacy flag'));
    (await write(legacy.id, { openGithubPr: true }));
    const untouched = (await store.createProject('Untouched', { copyGlobs: ['x'] }));
    (await store.kvDelete('migration:settings-owned-project-config:v2')); // a database from before it
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    (await (store as any).migrateSettingsOwnedConfig());
    // The project's own row value wins; the copy goes.
    expect((await configOf(rowWins.id))).toEqual({ copyGlobs: ['a'] });
    expect((await store.getSettings(rowWins.id, '__common__'))).toEqual({ remote: 'push', landingAuthority: 'karmax' });
    expect((await effective(rowWins.id))).toEqual({ remote: 'push', landingAuthority: 'karmax' });
    // A copy Task defaults never showed goes: the project inherits.
    expect((await configOf(hidden.id))).toEqual({});
    expect((await store.getSettings(hidden.id, '__common__'))).toEqual({ otherAttempts: 'cancel' });
    expect((await effective(hidden.id))).toEqual({ remote: 'pr', landingAuthority: 'auto' });
    // A project with no row keeps the remote its Task defaults showed, in a row
    // that starts from what they showed; its hidden landing authority goes.
    expect((await configOf(rowless.id))).toEqual({ defaultBase: 'develop', defaultTarget: 'main', copyGlobs: ['*.env'] });
    expect((await store.getSettings(rowless.id, '__common__'))).toEqual({ base: 'develop', target: 'main', copyGlobs: ['*.env'], remote: 'push' });
    expect((await effective(rowless.id))).toEqual({ remote: 'push', landingAuthority: 'auto' });
    // A copy that only repeats what the project inherits goes, without a row.
    expect((await configOf(repeats.id))).toEqual({});
    expect((await store.getSettings(repeats.id, '__common__'))).toBeUndefined();
    expect((await configOf(legacy.id))).toEqual({});
    expect((await store.getSettings(legacy.id, '__common__'))).toBeUndefined();
    expect((await effective(legacy.id))).toEqual({ remote: 'pr', landingAuthority: 'auto' });
    expect((await configOf(untouched.id))).toEqual({ copyGlobs: ['x'] });

    // Every project it changed is audited, with what sub-tasks got before and after.
    const entries = await audits();
    expect(entries.map((entry) => entry.scopeKey).sort()).toEqual([rowWins, hidden, rowless, repeats, legacy].map((p) => `project:${p.id}`).sort());
    const changesOf = (project: { id: string }) => entries.find((entry) => entry.projectId === project.id)!.changes;
    expect(changesOf(rowWins)).toEqual([
      { key: 'remote', config: 'pr', row: 'push', outcome: 'row-wins', before: 'pr', after: 'push' },
      { key: 'landingAuthority', config: 'external', row: 'karmax', outcome: 'row-wins', before: 'external', after: 'karmax' },
    ]);
    expect(changesOf(hidden)).toEqual([
      { key: 'remote', config: 'push', outcome: 'dropped', before: 'push', after: 'pr' },
      { key: 'landingAuthority', config: 'external', outcome: 'dropped', before: 'external', after: 'auto' },
    ]);
    expect(changesOf(rowless)).toEqual([
      { key: 'remote', config: 'push', outcome: 'moved-to-row', before: 'push', after: 'push' },
      { key: 'landingAuthority', config: 'external', outcome: 'dropped', before: 'external', after: 'auto' },
    ]);
    expect(changesOf(repeats)).toEqual([{ key: 'remote', config: 'pr', outcome: 'dropped', before: 'pr', after: 'pr' }]);
    expect(entries.find((entry) => entry.projectId === legacy.id)).toMatchObject({ openGithubPr: true,
      changes: [{ key: 'remote', config: 'pr', outcome: 'dropped', before: 'pr', after: 'pr' }] });
    // One summary line.
    const lines = log.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('Task defaults are the one home'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/: 5 project configs moved \(remote .*; landingAuthority .*\); 5 values sub-tasks get changed/);
    for (const part of [/remote [^;]*1 row-wins/, /remote [^;]*3 dropped/, /remote [^;]*1 moved-to-row/, /landingAuthority [^;]*1 row-wins/, /landingAuthority [^;]*2 dropped/])
      expect(lines[0]).toMatch(part);

    // Idempotent: done once, and forcing it again finds nothing left to move.
    (await (store as any).migrateSettingsOwnedConfig());
    (await (store as any).migrateSettingsOwnedConfig(true));
    expect((await audits()).length).toBe(5);
    // Nothing left to move: nothing said (a CLI's output stays its own).
    expect(log.mock.calls.filter((call) => String(call[0]).includes('Task defaults are the one home'))).toHaveLength(1);
    expect((await configOf(rowless.id))).toEqual({ defaultBase: 'develop', defaultTarget: 'main', copyGlobs: ['*.env'] });
    expect((await store.getSettings(rowless.id, '__common__'))).toEqual({ base: 'develop', target: 'main', copyGlobs: ['*.env'], remote: 'push' });
    log.mockRestore();
  });

  it('keeps remote policy and landing authority in the shared row whichever way they are written', async () => {
    const project = (await store.createProject('Policy writes', { defaultBase: 'develop', remote: 'push', landingAuthority: 'external' }));
    // A project's first row starts from what its config showed in Task defaults.
    expect((await store.getSettings(project.id, '__common__'))).toEqual({ base: 'develop', remote: 'push', landingAuthority: 'external' });
    expect(project.config).toEqual({ defaultBase: 'develop' });
    expect((await store.projectView(project)).config).toMatchObject({ remote: 'push', landingAuthority: 'external' });
    expect((await store.effectiveProjectConfig(project.id))).toMatchObject({ remote: 'push', landingAuthority: 'external' });
    // Task defaults' write is what every reader gets.
    (await store.setSettings(project.id, '__common__', { base: 'develop', landingAuthority: 'karmax' }));
    expect((await store.projectView(project)).config).toMatchObject({ landingAuthority: 'karmax' });
    expect((await store.projectView(project)).config).not.toHaveProperty('remote');
    expect((await store.effectiveProjectConfig(project.id)).landingAuthority).toBe('karmax');
    // The project API's write lands in the same row; null inherits again.
    const updated = (await store.updateProjectConfig(project.id, { remote: 'pr', landingAuthority: null } as any));
    expect(updated.config).toEqual({ defaultBase: 'develop' });
    expect((await store.getSettings(project.id, '__common__'))).toEqual({ base: 'develop', remote: 'pr' });
    (await store.setSettings('organization:org_personal', '__common__', { landingAuthority: 'external' }));
    expect((await store.effectiveProjectConfig(project.id)).landingAuthority).toBe('external');
    expect((await store.projectView(project)).config).not.toHaveProperty('landingAuthority');
    // A base written together with them is in the project's first row too.
    const together = (await store.createProject('Together'));
    (await store.updateProjectConfig(together.id, { defaultBase: 'release', remote: 'push' }));
    expect((await store.getSettings(together.id, '__common__'))).toEqual({ base: 'release', remote: 'push' });
    // The deprecated openGithubPr flag is read as remote: pr, and never stored.
    const flagged = (await store.createProject('Flagged', { openGithubPr: true } as any));
    expect(flagged.config).toEqual({});
    expect((await store.getSettings(flagged.id, '__common__'))).toEqual({ remote: 'pr' });
    (await expect(store.updateProjectConfig(project.id, { landingAuthority: 'someone' } as any))).rejects.toThrow(/landingAuthority must be auto, external, karmax/);
    (await expect(store.updateProjectConfig(project.id, { remote: 'github' } as any))).rejects.toThrow(/remote must be none, push, pr/);
    expect((await store.getSettings(project.id, '__common__'))).toEqual({ base: 'develop', remote: 'pr' });
  });

  it.skipIf(name !== 'SQLite')('moves shared fields out of old workflow rows, keeping what software-dev showed', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-shared-settings-mig-'));
    const dbPath = path.join(dir, 'karmax.db');
    const legacy = (await Store.create(dbPath));
    const project = (await legacy.createProject('Old rows'));
    (await legacy.kvDelete('migration:shared-settings-in-common')); // Simulate a pre-migration database.
    (await legacy.close());
    const raw = new DatabaseSync(dbPath);
    const put = raw.prepare('INSERT INTO settings (scopeKey, workflow, json) VALUES (?, ?, ?)');
    put.run(project.id, '__common__', JSON.stringify({ otherAttempts: 'cancel', target: 'shared' }));
    put.run(project.id, 'software-dev', JSON.stringify({ multiPr: false, otherAttempts: 'ask', onCommandFailure: 'continue' }));
    put.run(project.id, 'goal', JSON.stringify({ target: 'goal-only', remote: 'push' }));
    put.run('organization:org_team', 'software-dev', JSON.stringify({ base: 'develop' }));
    put.run(project.id, 'payments', JSON.stringify({ budget: 5 }));
    // The personal tenant's old installation rows, read only while it had none.
    put.run('global', '__common__', JSON.stringify({ remote: 'pr' }));
    put.run('global', 'software-dev', JSON.stringify({ multiPr: false, onCommandFailure: 'agent' }));
    put.run('global', 'payments', JSON.stringify({ budget: 7 }));
    put.run('global', 'timing', JSON.stringify({ enabled: true }));
    put.run('organization:org_personal', 'software-dev', JSON.stringify({ onCommandFailure: 'fail' }));
    raw.close();

    const migrated = (await Store.create(dbPath));
    // software-dev's stale value wins (it was what the form showed), the shared
    // row keeps the rest, and another workflow fills only what neither had.
    expect((await migrated.getSettings(project.id, '__common__'))).toEqual({ otherAttempts: 'ask', target: 'shared', multiPr: false, remote: 'push' });
    expect((await migrated.getSettings(project.id, 'software-dev'))).toEqual({ onCommandFailure: 'continue' });
    expect((await migrated.getSettings(project.id, 'goal'))).toEqual({});
    expect((await migrated.getSettings('organization:org_team', '__common__'))).toEqual({ base: 'develop' });
    expect((await migrated.getSettings('organization:org_team', 'software-dev'))).toEqual({});
    expect((await migrated.getSettings(project.id, 'payments'))).toEqual({ budget: 5 });
    expect((await migrated.getSettings('organization:org_personal', '__common__'))).toEqual({ remote: 'pr' });
    expect((await migrated.getSettings('organization:org_personal', 'software-dev'))).toEqual({ onCommandFailure: 'fail' });
    expect((await migrated.getSettings('organization:org_personal', 'payments'))).toEqual({ budget: 7 });
    expect((await migrated.getSettings('organization:org_personal', 'timing'))).toBeUndefined();
    (await migrated.close());
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(name !== 'SQLite')('removes legacy E2B lease estimates while preserving reconciled executions', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-e2b-usage-mig-'));
    const dbPath = path.join(dir, 'karmax.db');
    const legacy = (await Store.create(dbPath));
    (await legacy.recordUsage({ id: 'legacy-lease', organizationId: 'org_personal', provider: 'e2b',
      kind: 'world.active', quantity: 10 * 24 * 60 * 60, unit: 'second', costMicros: 29_911_680,
      startedAt: 1, endedAt: 2, metadata: { runnerPoolId: 'old' } }));
    (await legacy.recordUsage({ id: 'provider-execution', organizationId: 'org_personal', provider: 'e2b',
      kind: 'world.active', quantity: 300, unit: 'second', costMicros: 9_075,
      startedAt: 1, endedAt: 2, metadata: { source: 'provider-lifecycle', executionId: 'execution-1' } }));
    (await legacy.kvDelete('migration:data-2026-09-26')); // Simulate a pre-migration database.
    (await legacy.close());

    const migrated = (await Store.create(dbPath));
    expect((await migrated.usageSummary('org_personal'))).toEqual({
      costMicros: 9_075, events: 1, byKind: { 'world.active': 9_075 },
      incurredCostMicros: 9_075, estimatedCostMicros: 0, activeReservationsMicros: 0,
      byCostClassification: { incurred: 9_075 },
      byFundingSource: { customer: 9_075 }, byProvider: { e2b: 9_075 }, quantities: { second: 300 },
      requests: { total: 0, managed: 0, byok: 0, customer: 0 },
      active: { agentTurns: 0, worlds: 0, executions: 0 },
    });
    (await migrated.close());
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('prorates provider executions that cross a monthly query boundary', async () => {
    const boundary = Date.UTC(2026, 7, 1);
    (await store.recordUsage({ organizationId: 'org_personal', provider: 'e2b', kind: 'world.active',
      quantity: 10, unit: 'second', costMicros: 100, startedAt: boundary - 5_000,
      endedAt: boundary + 5_000, metadata: { source: 'provider-lifecycle' } }));

    expect((await store.usageSummary('org_personal', boundary - 10_000, boundary)).costMicros).toBe(50);
    expect((await store.usageSummary('org_personal', boundary, boundary + 10_000)).costMicros).toBe(50);
  });

  it.skipIf(name !== 'SQLite')('preserves configured turn caps when migrating role-default profiles', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-mig-'));
    const dbPath = path.join(dir, 'karmax.db');
    // an older build persisted a role default with maxTurns
    const s1 = (await Store.create(dbPath));
    (await s1.upsertProfile({ id: 'do-default', name: 'Do', role: 'do', provider: 'claude',
      capabilities: ['create-sub-task', 'create-review-info', 'signal-completion', 'save-skill'], maxTurns: 24 } as any));
    (await s1.upsertProfile({ id: 'custom-big', name: 'Big', role: 'do', provider: 'claude', capabilities: [], maxTurns: 99 } as any));
    (await s1.kvDelete('migration:data-2026-09-26'));
    // reopening runs migrateData
    const s2 = (await Store.create(dbPath));
    expect((await s2.getProfile('do-default'))!.maxTurns).toBe(24); // explicit cap preserved
    expect((await s2.getProfile('do-default'))!.capabilities).toEqual(expect.arrayContaining(['task:git:publish', 'task:git:import']));
    expect((await s2.getProfile('do-default'))!.capabilities).not.toContain('task:world:read');
    expect((await s2.getProfile('custom-big'))!.maxTurns).toBe(99); // non-default profiles untouched
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(name !== 'SQLite')('backfills folder-as-domain metadata on legacy pass-connector vault items', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-vault-domain-mig-'));
    const dbPath = path.join(dir, 'karmax.db');
    const s1 = (await Store.create(dbPath));
    const org = 'org_personal';
    const item = (o: any) => ({ type: 'login', fields: ['password'], policy: { use: 'auto', reveal: 'ask' }, ...o });
    (await s1.kvSet(`vault:items:${org}`, JSON.stringify([
      // legacy mirror: domain is the top folder, username missing → repaired
      item({ id: 'vi_a', label: '.wifi/bbm.glidestudent.co.uk/abhimanyu0', domains: ['.wifi'],
        provenance: { source: 'connector:pass', externalId: '.wifi/bbm.glidestudent.co.uk/abhimanyu0', at: 1 } }),
      // already-correct mirror: left untouched (idempotent)
      item({ id: 'vi_b', label: 'services/github.com/alice', domains: ['github.com'], username: 'alice',
        provenance: { source: 'connector:pass', externalId: 'services/github.com/alice', at: 1 } }),
      // no DNS-looking segment: nothing to derive, stays as-is
      item({ id: 'vi_c', label: 'secrets/rootpw', domains: ['secrets'],
        provenance: { source: 'connector:pass', externalId: 'secrets/rootpw', at: 1 } }),
      // task-created item (not a connector mirror): never touched
      item({ id: 'vi_d', label: 'Conduit', domains: ['demo.realworld.show'],
        provenance: { source: 'task:task_x', taskId: 'task_x', at: 1 } }),
    ])));
    (await s1.kvDelete('migration:data-2026-09-26'));
    // reopening runs migrateData
    const s2 = (await Store.create(dbPath));
    const byId: Record<string, any> = Object.fromEntries(
      (JSON.parse((await s2.kvGet(`vault:items:${org}`))!) as any[]).map((i) => [i.id, i]));
    expect(byId.vi_a.domains).toEqual(['bbm.glidestudent.co.uk']);
    expect(byId.vi_a.username).toBe('abhimanyu0');
    expect(byId.vi_b.domains).toEqual(['github.com']); // already correct
    expect(byId.vi_b.username).toBe('alice');
    expect(byId.vi_c.domains).toEqual(['secrets']); // nothing derivable
    expect(byId.vi_c.username).toBeUndefined();
    expect(byId.vi_d.domains).toEqual(['demo.realworld.show']); // task item untouched
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(name !== 'SQLite')('migrates expanded legacy project infrastructure defaults back to organization inheritance', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-project-policy-mig-'));
    const dbPath = path.join(dir, 'karmax.db');
    const legacy = {
      defaultBase: 'main', repos: ['/repo'], worldProvider: 'worktree', runnerPoolId: null,
      resources: { cpu: 2, memoryMb: 2048 },
      network: { allowDomains: [], allowCidrs: [], unrestricted: false },
      environment: {}, monthlyBudgetMicros: null, hibernateAfterMs: 7 * 24 * 60 * 60 * 1000,
    };
    const s1 = (await Store.create(dbPath));
    const migrated = (await s1.createProject('Legacy', legacy as any));
    const intentional = (await s1.createProject('Intentional restriction', {
      ...legacy, network: { unrestricted: false, allowDomains: ['internal.example'], allowCidrs: [] },
    } as any));
    (await s1.kvDelete('migration:data-2026-09-26'));
    (await s1.close());

    const s2 = (await Store.create(dbPath));
    expect((await s2.getProject(migrated.id))!.config).toEqual({
      defaultBase: 'main', repos: ['/repo'], worldProvider: 'worktree',
    });
    expect((await s2.effectiveProjectConfig(migrated.id)).network).toEqual({ unrestricted: true });
    expect((await s2.getProject(intentional.id))!.config.network).toEqual({
      unrestricted: false, allowDomains: ['internal.example'], allowCidrs: [],
    });
    (await s2.close());
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(name !== 'SQLite')('adds tag descriptions to an existing tag catalogue', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-tag-description-mig-'));
    const dbPath = path.join(dir, 'karmax.db');
    const legacy = (await Store.create(dbPath));
    const project = (await legacy.createProject('Legacy tags'));
    const tag = (await legacy.createTag({ projectId: project.id, name: 'frontend' }));
    // Recreate the pre-description schema while preserving its catalogue rows.
    (await legacy.db.exec('ALTER TABLE tags DROP COLUMN description'));
    (await legacy.close());

    const migrated = (await Store.create(dbPath));
    expect(((await migrated.db.prepare('PRAGMA table_info(tags)').all()) as any[]).map((column) => column.name)).toContain('description');
    expect((await migrated.getTag(tag.id))).toMatchObject({ name: 'frontend' });
    expect((await migrated.updateTag(tag.id, { description: 'Client-facing work.' }))?.description).toBe('Client-facing work.');
    (await migrated.close());
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(name !== 'SQLite')('backfills kind-less tags to topic on an existing catalogue', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-tag-kind-mig-'));
    const dbPath = path.join(dir, 'karmax.db');
    const legacy = (await Store.create(dbPath));
    const project = (await legacy.createProject('Legacy kinds'));
    const bare = (await legacy.createTag({ projectId: project.id, name: 'orphan' }));
    const typed = (await legacy.createTag({ projectId: project.id, name: 'bug', kind: 'type' }));
    const flagged = (await legacy.createTag({ projectId: project.id, name: 'no-merge', kind: 'flag' }));
    // An older build (and `tag_task` before this change) left `kind` NULL.
    (await legacy.db.prepare('UPDATE tags SET kind = NULL WHERE id = ?').run(bare.id));
    (await legacy.kvDelete('migration:data-2026-09-26'));
    (await legacy.close());

    const migrated = (await Store.create(dbPath));
    expect((await migrated.getTag(bare.id))!.kind).toBe('topic');
    // A tag that already declares a kind is never reclassified.
    expect((await migrated.getTag(typed.id))!.kind).toBe('type');
    expect((await migrated.getTag(flagged.id))!.kind).toBe('flag');
    (await migrated.close());
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('defaults a new tag to the topic kind', async () => {
    const p = (await store.createProject('Kinds'));
    // The implicit path: an agent naming a new tag via tag_task passes no kind.
    expect((await store.createTag({ projectId: p.id, name: 'auth' })).kind).toBe('topic');
    // An explicit kind is honoured.
    expect((await store.createTag({ projectId: p.id, name: 'bug', kind: 'type' })).kind).toBe('type');
    expect((await store.createTag({ projectId: p.id, name: 'no-merge', kind: 'flag' })).kind).toBe('flag');
    // Reusing an existing tag without naming a kind must not reclassify it.
    expect((await store.createTag({ projectId: p.id, name: 'bug' })).kind).toBe('type');
  });

  it('keeps distinct non-ASCII project names routable (UI-15)', async () => {
    const first = await store.createProject('日本語');
    const second = await store.createProject('中文');
    expect(first.name).toBe('日本語');
    expect(second.name).toBe('中文');
  });

  it('rejects invalid tag kinds on creation and updates (UI-1)', async () => {
    const project = await store.createProject('Tags');
    const tag = await store.createTag({ projectId: project.id, name: 'valid', kind: 'type' });
    for (const kind of ['\" onclick=\"alert(1)', 'unknown', '', 123, {}]) {
      await expect(store.createTag({ projectId: project.id, name: 'parent/child', kind: kind as any })).rejects.toThrow(/tag kind/i);
      await expect(store.updateTag(tag.id, { kind: kind as any })).rejects.toThrow(/tag kind/i);
    }
    expect((await store.listTags(project.id)).length).toBe(1);
    expect((await store.getTag(tag.id))?.kind).toBe('type');
    expect((await store.updateTag(tag.id, { kind: null }))?.kind).toBeUndefined();
  });

  it('applies a path tag kind to its ancestors, not just the leaf', async () => {
    const p = (await store.createProject('Paths'));
    // A hierarchy is within-kind: kind-scoped sectioning drops a child whose
    // parent carries a different kind, so ancestors inherit the declared kind.
    const leaf = (await store.createTag({ projectId: p.id, name: 'release/blocker', kind: 'flag' }));
    expect(leaf.kind).toBe('flag');
    const parent = (await store.getTag(leaf.parentId!))!;
    expect(parent).toMatchObject({ name: 'release', kind: 'flag' });
    // With no kind declared, the whole path defaults to topic.
    const plain = (await store.createTag({ projectId: p.id, name: 'frontend/web' }));
    expect(plain.kind).toBe('topic');
    expect((await store.getTag(plain.parentId!))!.kind).toBe('topic');
  });

  it('creates a project with a default task list', async () => {
    const p = (await store.createProject(' Work / Clients / Acme ', { defaultBase: 'main' }));
    expect(p.id).toMatch(/^proj_/);
    expect(p).toMatchObject({ name: 'Acme', folder: 'Work/Clients' });
    const lists = (await store.listLists(p.id));
    expect(lists).toHaveLength(1);
    expect(lists[0]!.name).toBe('Tasks');
    expect((await store.getProject(p.id))!.config.defaultBase).toBe('main');
  });

  it('keeps the final project name unique within its organization', async () => {
    const other = (await store.createOrganization({ name: 'Other org' }));
    const first = (await store.createProject('Work/Clients/Web Site'));
    expect(first).toMatchObject({ name: 'Web Site', folder: 'Work/Clients' });
    // Folder paths do not enter the URL, so the leaf slug is the unique key.
    await expect((async () => (await store.createProject('Personal/web site')))()).rejects.toThrow(/already exists/i);
    await expect((async () => (await store.createProject('Other/Web-site')))()).rejects.toThrow(/already exists/i);
    await expect((async () => (await store.createProject('')))()).rejects.toThrow(/required/i);
    // The same leaf is valid in a different organization.
    expect((await store.createProject('Archive/Web Site', {}, other.id))).toMatchObject({ name: 'Web Site', folder: 'Archive' });

    const second = (await store.createProject('Second'));
    await expect((async () => (await store.renameProject(second.id, 'New/Web Site')))()).rejects.toThrow(/already exists/i);
    expect((await store.getProject(second.id))).toMatchObject({ name: 'Second' });
    expect((await store.renameProject(second.id, 'New/Console'))).toMatchObject({ name: 'Console', folder: 'New' });
    expect((await store.renameProject(second.id, 'Console'))).not.toHaveProperty('folder');
  });

  it('reorders projects in the sidebar, per organization', async () => {
    const other = (await store.createOrganization({ name: 'Acme Inc' }));
    const [a, b, c] = (await __asyncCollections.map(['A', 'B', 'C'], async (n) => (await store.createProject(n))));
    const foreign = (await store.createProject('Z', {}, other.id));
    const order = async () => (await store.listProjects()).filter((p) => p.organizationId === 'org_personal').map((p) => p.name);
    expect((await order())).toEqual(['A', 'B', 'C']); // creation order until someone drags

    // Drop C above A: "before" names the project it now sits on top of.
    (await store.reorderProject(c!.id, a!.id));
    expect((await order())).toEqual(['C', 'A', 'B']);
    // Positions are re-densified, so the next drag reads an unambiguous list.
    expect((await store.listProjects()).filter((p) => p.organizationId === 'org_personal').map((p) => p.order)).toEqual([0, 1, 2]);

    // No `before` = drop past the last project.
    (await store.reorderProject(c!.id));
    expect((await order())).toEqual(['A', 'B', 'C']);
    // A no-op drag (dropped back where it was) is stable.
    (await store.reorderProject(b!.id, c!.id));
    expect((await order())).toEqual(['A', 'B', 'C']);

    // Another organization's projects are never touched, and a project created
    // after a reorder still lands at the end of its own organization.
    expect((await store.getProject(foreign.id))!.order).toBe(0);
    const d = (await store.createProject('D'));
    expect((await order())).toEqual(['A', 'B', 'C', 'D']);
    expect(d.order).toBe(3);
    // A `before` in a foreign organization is meaningless — treat it as "last".
    (await store.reorderProject(a!.id, foreign.id));
    expect((await order())).toEqual(['B', 'C', 'D', 'A']);
    await expect((async () => (await store.reorderProject('proj_nope')))()).rejects.toThrow(/no project/);
  });

  it('files projects into implicit sidebar folders', async () => {
    const [a, b] = (await __asyncCollections.map(['A', 'B'], async (n) => (await store.createProject(n))));
    // A folder is nothing but a path a project names — no entity to create.
    expect((await store.setProjectFolder(a!.id, 'Work/Clients')).folder).toBe('Work/Clients');
    expect((await store.getProject(a!.id))!.folder).toBe('Work/Clients');
    // Paths are canonicalized: segments trimmed, empty segments dropped.
    expect((await store.setProjectFolder(a!.id, '  Work / Clients / ')).folder).toBe('Work/Clients');
    // Clearing returns the project to the top level, with no folder key at all.
    expect((await store.setProjectFolder(a!.id, ''))).not.toHaveProperty('folder');
    expect((await store.getProject(a!.id))!.folder).toBeUndefined();
    await expect((async () => (await store.setProjectFolder('proj_nope', 'X')))()).rejects.toThrow(/no project/);

    // A drop can move and re-file in one gesture; the returned order carries it.
    const moved = (await store.reorderProject(b!.id, a!.id, 'Work'));
    expect(moved.find((p) => p.id === b!.id)!.folder).toBe('Work');
    expect((await store.getProject(b!.id))!.folder).toBe('Work');
    // …and folder '' on a reorder is an explicit move back to the top level,
    // while an omitted folder leaves it alone.
    (await store.reorderProject(b!.id, a!.id));
    expect((await store.getProject(b!.id))!.folder).toBe('Work');
    (await store.reorderProject(b!.id, a!.id, ''));
    expect((await store.getProject(b!.id))!.folder).toBeUndefined();
  });

  it('renames an implicit sidebar folder and its nested projects atomically', async () => {
    const direct = (await store.createProject('Work/Clients/Site'));
    const nested = (await store.createProject('Work/Clients/Internal/Admin'));
    const sibling = (await store.createProject('Work/Notes'));

    expect((await store.projectFolderProjects(direct.id, 'Work/Clients')).map((project) => project.id))
      .toEqual([direct.id, nested.id]);
    const renamed = (await store.renameProjectFolder(direct.id, 'Work/Clients', 'Customers'));
    expect(renamed.folder).toBe('Work/Customers');
    expect(renamed.projects).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: direct.id, folder: 'Work/Customers' }),
      expect.objectContaining({ id: nested.id, folder: 'Work/Customers/Internal' }),
    ]));
    expect((await store.getProject(sibling.id))!.folder).toBe('Work');

    (await store.createProject('Work/Archive/Old'));
    await expect((async () => (await store.renameProjectFolder(direct.id, 'Work/Customers', 'Archive')))()).rejects.toThrow(/already exists/i);
    expect((await store.getProject(direct.id))!.folder).toBe('Work/Customers');
    await expect((async () => (await store.renameProjectFolder(direct.id, 'Work/Customers', 'Bad/Name')))()).rejects.toThrow(/cannot contain/i);
    await expect((async () => (await store.projectFolderProjects(sibling.id, 'Work/Customers')))()).rejects.toThrow(/does not belong/i);
  });

  it.skipIf(name !== 'SQLite')('keeps creation order for projects that predate the sidebar ordering column', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-project-ord-mig-'));
    const dbPath = path.join(dir, 'karmax.db');
    const legacy = (await Store.create(dbPath));
    const ids = (await __asyncCollections.map(['A', 'B', 'C'], async (n) => (await legacy.createProject(n)).id));
    // Undo the column so the reopened store has to migrate a pre-`ord` schema.
    (legacy as any).db.exec('ALTER TABLE projects DROP COLUMN ord');

    const store2 = (await Store.create(dbPath));
    expect((await store2.listProjects()).map((p) => p.name)).toEqual(['A', 'B', 'C']);
    // …and the first drag still works off that implicit order.
    (await store2.reorderProject(ids[2]!, ids[0]!));
    expect((await store2.listProjects()).map((p) => p.name)).toEqual(['C', 'A', 'B']);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('rejects reserved routing names for projects and organizations', async () => {
    // A project is addressed at /<org>/<project> by the slug of its name, and an
    // organization owns the top URL segment — a name that slugifies to a built-in
    // route word (wiki, settings, dashboard, api, …) would be unreachable.
    for (const name of ['wiki', 'Settings', 'DASHBOARD', 'Insights', 'inbox', 'profile', 'api', 'tasks', 'queue', ' Wiki ']) {
      await expect((async () => (await store.createProject(name)))()).rejects.toThrow(/reserved/i);
      await expect((async () => (await store.createOrganization({ name })))()).rejects.toThrow(/reserved/i);
    }
    // An explicit organization slug is checked too, not just the derived one.
    await expect((async () => (await store.createOrganization({ name: 'Fine name', slug: 'settings' })))()).rejects.toThrow(/reserved/i);
    // Ordinary names still work, and a name merely containing a reserved word is fine.
    await (async () => (await store.createProject('My Wiki Notes')))();
    expect((await store.createOrganization({ name: 'Acme' })).slug).toBe('acme');
  });

  it('renames projects and organizations without changing their identity', async () => {
    const organization = (await store.createOrganization({ name: 'Acme' }));
    const project = (await store.createProject('Website', {}, organization.id));

    expect((await store.renameProject(project.id, '  Commerce / Storefront  '))).toMatchObject({
      id: project.id, organizationId: organization.id, name: 'Storefront', folder: 'Commerce',
    });
    expect((await store.renameOrganization(organization.id, '  Acme Labs  '))).toMatchObject({
      id: organization.id, name: 'Acme Labs', slug: 'acme-labs',
    });
    expect((await store.getProject(project.id))).toMatchObject({ name: 'Storefront', folder: 'Commerce' });
    expect((await store.getOrganization(organization.id))?.name).toBe('Acme Labs');
    await expect((async () => (await store.renameProject(project.id, 'settings')))()).rejects.toThrow(/reserved/i);
    await expect((async () => (await store.renameProject(project.id, '   ')))()).rejects.toThrow(/required/i);
    await expect((async () => (await store.renameOrganization(organization.id, '')))()).rejects.toThrow(/required/i);
  });

  it('moves an organization to its new name\'s URL and keeps its old URLs as its own', async () => {
    const acme = (await store.createOrganization({ name: 'Acme' }));
    const beta = (await store.createOrganization({ name: 'Beta' }));
    const previous = async (id: string) => (await store.withPreviousSlugs([(await store.getOrganization(id))!]))[0]!.previousSlugs;

    expect((await store.renameOrganization(acme.id, 'ACME'))).toMatchObject({ slug: 'acme' });
    expect((await previous(acme.id))).toBeUndefined();
    expect((await store.renameOrganization(acme.id, 'Acme Labs')).slug).toBe('acme-labs');
    expect((await store.getOrganization(acme.id))?.slug).toBe('acme-labs');
    expect((await previous(acme.id))).toEqual(['acme']);

    // The old address still belongs to Acme: a newcomer with that name gets a suffix.
    expect((await store.createOrganization({ name: 'acme' })).slug).toBe('acme-2');
    expect((await store.renameOrganization(beta.id, 'Acme Labs!')).slug).toBe('acme-labs-2');
    expect((await previous(beta.id))).toEqual(['beta']);

    // Renaming back reclaims an organization's own old slug.
    expect((await store.renameOrganization(acme.id, 'ACME Inc')).slug).toBe('acme-inc');
    expect((await store.renameOrganization(acme.id, 'Acme Labs')).slug).toBe('acme-labs');
    expect((await previous(acme.id))).toEqual(['acme-inc', 'acme']);

    await expect(store.renameOrganization(acme.id, 'Settings')).rejects.toThrow(/reserved/i);
    await expect(store.renameOrganization(acme.id, 'Docs')).rejects.toThrow(/reserved/i);
    expect((await store.getOrganization(acme.id))).toMatchObject({ name: 'Acme Labs', slug: 'acme-labs' });

    // Deleting the organization frees every address it held.
    (await store.deleteOrganization(acme.id));
    expect((await store.createOrganization({ name: 'Acme Inc' })).slug).toBe('acme-inc');
  });

  it('keeps organization names unique across organizations and users', async () => {
    const store = (await open());
    store.connectUserNames(() => [{ id: 'alice', name: 'Alice' }]);
    const acme = (await store.createOrganization({ name: 'Acme' }));

    await expect((async () => (await store.createOrganization({ name: '  ACME  ' })))()).rejects.toThrow(/already used by an organization/i);
    await expect((async () => (await store.createOrganization({ name: 'alice' })))()).rejects.toThrow(/already used by a user/i);
    await expect((async () => (await store.renameOrganization(acme.id, 'ALICE')))()).rejects.toThrow(/already used by a user/i);
    expect((await store.createOrganization({ name: 'Alice', kind: 'personal', ownerUserId: 'alice' })).name).toBe('Alice');
  });

  it.skipIf(name !== 'SQLite')('disambiguates organization names that predate the unique-name index', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-org-name-mig-'));
    const dbPath = path.join(dir, 'karmax.db');
    try {
      const legacy = (await Store.create(dbPath));
      const oldest = (await legacy.createOrganization({ name: 'Acme' }));
      (await legacy.db.exec('DROP INDEX idx_organizations_name_nocase'));
      (await legacy.db.prepare(`INSERT INTO organizations (id, name, slug, kind, createdAt)
        VALUES ('org_duplicate', 'ACME', 'acme-2', 'team', ?)`).run(oldest.createdAt + 1));
      const project = (await legacy.createProject('Legacy project', {}, 'org_duplicate'));
      (await legacy.close());

      const migrated = (await Store.create(dbPath));
      expect((await migrated.getOrganization(oldest.id))?.name).toBe('Acme');
      expect((await migrated.getOrganization('org_duplicate'))?.name).toBe('acme-2');
      expect((await migrated.getProject(project.id))?.organizationId).toBe('org_duplicate');
      expect((await migrated.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_organizations_name_nocase'").get()))
        .toBeTruthy();
      (await migrated.close());

      const reopened = (await Store.create(dbPath));
      expect((await reopened.getOrganization('org_duplicate'))?.name).toBe('acme-2');
      (await reopened.close());
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('creates and lists tasks in order', async () => {
    const p = (await store.createProject('Acme'));
    const t1 = (await store.createTask({
      projectId: p.id,
      title: 'First',
      workflow: 'software-dev',
      workflowVersion: '1.0.0',
      params: { prompt: 'do a thing' },
    }));
    const t2 = (await store.createTask({
      projectId: p.id,
      title: 'Second',
      workflow: 'just-do',
      workflowVersion: '1.0.0',
      params: { prompt: 'do another' },
    }));
    const tasks = (await store.listTasks(p.id));
    expect(tasks.map((t) => t.id)).toEqual([t1.id, t2.id]);
    expect(tasks[0]!.params.prompt).toBe('do a thing');
  });

  it('groups alternate attempts behind one principal list row and re-elects on cancellation', async () => {
    const p = (await store.createProject('Acme'));
    const first = (await store.createTask({ projectId: p.id, title: 'Intent', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'first' }, confirmer: { mode: 'agent' } }));
    const second = (await store.createTask({ projectId: p.id, listId: first.listId, title: first.title, workflow: first.workflow, workflowVersion: first.workflowVersion, params: { prompt: 'second', draft: true }, intentId: first.intentId }));
    expect(second.attemptNumber).toBe(2);
    expect(second.num).toBeUndefined();
    expect((await store.listTasks(p.id)).map((t) => t.id)).toEqual([first.id]);
    expect((await store.listTaskAttempts(p.id)).map((t) => t.id)).toEqual([first.id, second.id]);
    const cancelled = { taskId: first.id, title: first.title, workflow: first.workflow, stage: 'cancelled' as const, status: 'cancelled' as const, messages: [], actions: [], state: {}, updatedAt: 1 };
    (await store.saveView(first.id, cancelled));
    expect((await store.attemptGroup(first.id))!.principalAttemptId).toBe(second.id);
    expect((await store.listTasks(p.id)).map((t) => t.id)).toEqual([second.id]);
    expect((await store.listTasks(p.id))[0]!.num).toBe(first.num); // logical # is stable
    expect((await store.getTaskByNum(p.id, first.num!))!.id).toBe(second.id); // permalink follows principal
    expect((await store.attemptGroup(second.id))!.confirmer).toEqual({ mode: 'agent' });
    await (async () => (await store.setIntentConfirmer(first.intentId!, 'confirm', { mode: 'agent' })))();
    // The task FORM can't tell whether a live attempt's gate has already played, so it
    // still refuses to diverge the shared route once an attempt is queued...
    await expect((async () => (await store.setIntentConfirmer(first.intentId!, 'confirm', { mode: 'human' })))()).rejects.toThrow(/shared/);
    // ...but the route is `untilUsed`, not `queue`: KarmaxApi.updateParams passes
    // `inFlight` once the live workflow itself has accepted the re-route (SPEC §4.5/§5.5).
    (await store.setIntentConfirmer(first.intentId!, 'confirm', { mode: 'human' }, { inFlight: true }));
    expect((await store.attemptGroup(second.id))!.confirmer).toEqual({ mode: 'human' });
    expect((await store.getTask(second.id))!.params.confirm).toEqual({ mode: 'human' }); // mirrored onto every attempt
  });

  // #965/#976, 2026-11-17: who reviews the error fixer's runs could not be
  // changed — its series is no draft, yet it never runs (only its runs do,
  // each its own intent) and no Review gate of it has ever played.
  it('lets the review route of a task that has not started change: a series, or a task waiting for its trigger', async () => {
    const p = (await store.createProject('Acme'));
    const make = (params: Record<string, unknown>) => store.createTask({ projectId: p.id, title: 'Fix', workflow: 'software-dev',
      workflowVersion: '1.30.0', params: { prompt: 'fix', ...params }, confirmer: { layers: [{ kind: 'human', audience: ['@creator'] }] } });
    const series = (await make({ repeatable: true, triggerState: 'armed', triggers: [{ kind: 'event', type: 'app.error', recurring: true }] }));
    const armed = (await make({ triggerState: 'armed', triggers: [{ kind: 'schedule', at: '2027-01-01T00:00:00Z' }] }));
    const agent = { layers: [{ kind: 'agent', maxRevisions: 3 }] };
    for (const task of [series, armed]) {
      (await store.setIntentConfirmer(task.intentId!, 'confirm', agent));
      expect((await store.attemptGroup(task.id))!.confirmer).toEqual(agent);
      expect((await store.getTask(task.id))!.params.confirm).toEqual(agent);
    }
    // Once it has fired it runs, and its gate may have played: the form may not re-route it.
    (await store.updateTaskParams(armed.id, { ...(await store.getTask(armed.id))!.params, triggerState: 'fired' }));
    await expect((async () => (await store.setIntentConfirmer(armed.intentId!, 'confirm', { layers: [] })))()).rejects.toThrow(/shared/);
  });

  it.skipIf(name !== 'SQLite')('does not turn persisted attempts into top-level tasks on restart', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-attempt-mig-'));
    const dbPath = path.join(dir, 'karmax.db');
    const s1 = (await Store.create(dbPath));
    const p = (await s1.createProject('Acme'));
    const first = (await s1.createTask({ projectId: p.id, title: 'Intent', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'first' } }));
    const second = (await s1.createTask({ projectId: p.id, title: 'Intent', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'second' }, intentId: first.intentId }));
    (await s1.close());

    // Re-running schema migrations must create an intent only for the root task.
    const s2 = (await Store.create(dbPath));
    expect((await s2.db.prepare('SELECT id FROM task_intents WHERE id=?').get(second.id))).toBeUndefined();
    expect((await s2.listTasks(p.id)).map((t) => t.id)).toEqual([first.id]);

    // Repair databases already polluted by the old migration.
    (await s2.db.prepare('INSERT INTO task_intents (id, principalAttemptId, createdAt) VALUES (?, ?, ?)')
      .run(second.id, second.id, second.createdAt));
    (await s2.close());
    const s3 = (await Store.create(dbPath));
    expect((await s3.db.prepare('SELECT id FROM task_intents WHERE id=?').get(second.id))).toBeUndefined();
    expect((await s3.listTasks(p.id)).map((t) => t.id)).toEqual([first.id]);
    expect((await s3.attemptsOf(first.id))).toHaveLength(2);
    (await s3.close());
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('grants exactly one Merge commitment and makes the winner principal', async () => {
    const p = (await store.createProject('Acme'));
    const first = (await store.createTask({ projectId: p.id, title: 'Intent', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'first' } }));
    const second = (await store.createTask({ projectId: p.id, title: 'Intent', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'second' }, intentId: first.intentId }));
    (await store.kvSet(`attempt-choice:${second.id}`, 'cancel'));
    expect((await store.claimAttempt(second.id))).toEqual({ accepted: true, cancel: [first.id] });
    expect((await store.claimAttempt(first.id))).toEqual({ accepted: false, cancel: [first.id] });
    const group = (await store.attemptGroup(first.id))!;
    expect(group.committedAttemptId).toBe(second.id);
    expect(group.principalAttemptId).toBe(second.id);
  });

  it('hydrates tags onto attempt-group records (task page reads these)', async () => {
    const p = (await store.createProject('Acme'));
    const t = (await store.createTask({ projectId: p.id, title: 'Tagged', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'x' } }));
    const tag = (await store.createTag({ projectId: p.id, name: 'dontmerge' }));
    (await store.setTaskTags(t.id, [tag.id]));
    // The task page resolves its record via attemptGroup — its attempts must carry tags,
    // just like listPrincipalTasks does, or the tag renders on the list but not the page.
    const group = (await store.attemptGroup(t.id))!;
    expect(group.attempts.find((a) => a.id === t.id)?.tags).toEqual([tag.id]);
    expect((await store.attemptsOf(t.id)).find((a) => a.id === t.id)?.tags).toEqual([tag.id]);
  });

  it('numbers queued tasks per project, each starting at #1 (task 10.6)', async () => {
    const a = (await store.createProject('Acme'));
    const b = (await store.createProject('Beta'));
    const draft = (await store.createTask({ projectId: a.id, title: 'A-draft', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'later', draft: true } }));
    const a1 = (await store.createTask({ projectId: a.id, title: 'A-one', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'x' } }));
    const b1 = (await store.createTask({ projectId: b.id, title: 'B-one', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'y' } }));
    const a2 = (await store.createTask({ projectId: a.id, title: 'A-two', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'z' } }));
    // Never-queued drafts have no number and do not consume one. Each project's
    // queued work therefore runs its own #1, #2, … independently.
    expect(draft.num).toBeUndefined();
    expect((await store.getTask(draft.id))!.num).toBeUndefined();
    expect([a1.num, a2.num]).toEqual([1, 2]);
    expect(b1.num).toBe(1);
    // resolvable by (project, number) — drives the /projects/:name/tasks/:num permalink + search
    expect((await store.getTaskByNum(a.id, 1))!.id).toBe(a1.id);
    expect((await store.getTaskByNum(b.id, 1))!.id).toBe(b1.id); // same #1, different project
    expect((await store.getTaskByNum(a.id, 2))!.id).toBe(a2.id);
    expect((await store.getTaskByNum(a.id, 99))).toBeUndefined();
    expect((await store.getTask(a2.id))!.num).toBe(2);

    // The number is allocated at the queue transition and remains stable if the
    // transition is invoked again.
    (await store.clearDraft(draft.id));
    expect((await store.getTask(draft.id))!.num).toBe(3);
    (await store.clearDraft(draft.id));
    expect((await store.getTask(draft.id))!.num).toBe(3);
  });

  it('assigns one logical number when an alternate draft is queued first', async () => {
    const p = (await store.createProject('Acme'));
    const first = (await store.createTask({ projectId: p.id, title: 'Intent', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'first', draft: true } }));
    const second = (await store.createTask({ projectId: p.id, title: 'Intent', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'second', draft: true }, intentId: first.intentId }));
    expect(first.num).toBeUndefined();
    expect(second.num).toBeUndefined();

    (await store.clearDraft(second.id));
    expect((await store.getTask(first.id))!.num).toBe(1);
    expect((await store.getTask(second.id))!.num).toBe(1);
    expect((await store.getTaskByNum(p.id, 1))!.id).toBe(first.id);
  });

  it.skipIf(name !== 'SQLite')('backfills per-project task numbers for rows created before the column existed', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-num-'));
    const dbPath = path.join(dir, 'karmax.db');
    const s1 = (await Store.create(dbPath));
    const a = (await s1.createProject('Acme'));
    const b = (await s1.createProject('Beta'));
    const a1 = (await s1.createTask({ projectId: a.id, title: 'A older', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: '1' } }));
    const b1 = (await s1.createTask({ projectId: b.id, title: 'B older', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: '2' } }));
    const a2 = (await s1.createTask({ projectId: a.id, title: 'A newer', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: '3' } }));
    const draft = (await s1.createTask({ projectId: a.id, title: 'A draft', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'later', draft: true } }));
    // simulate a pre-feature install: no num column, no per-project index
    (s1 as any).db.exec('DROP INDEX IF EXISTS idx_tasks_num_project');
    (s1 as any).db.exec('ALTER TABLE tasks DROP COLUMN num');
    (await s1.close());
    const s2 = (await Store.create(dbPath)); // reopen → migrate() re-numbers per project in creation order
    expect((await s2.getTask(a1.id))!.num).toBe(1);
    expect((await s2.getTask(a2.id))!.num).toBe(2);
    expect((await s2.getTask(b1.id))!.num).toBe(1); // project B starts fresh at #1
    expect((await s2.getTask(draft.id))!.num).toBeUndefined(); // never-queued legacy drafts stay unnumbered
    // brand-new tasks continue each project's sequence
    expect((await s2.createTask({ projectId: a.id, title: 'A next', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: '4' } })).num).toBe(3);
    expect((await s2.createTask({ projectId: b.id, title: 'B next', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: '5' } })).num).toBe(2);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('stores and clears cosmetic human notes on a task', async () => {
    const p = (await store.createProject('Acme'));
    const t = (await store.createTask({
      projectId: p.id,
      title: 'X',
      workflow: 'software-dev',
      workflowVersion: '1.0.0',
      params: { prompt: 'x' },
    }));
    expect((await store.getTask(t.id))!.notes).toBeUndefined(); // none by default
    // notes live off params (never assembled into any prompt)
    expect((await store.getTask(t.id))!.params.notes).toBeUndefined();
    (await store.setTaskNotes(t.id, 'remember to check the flaky test'));
    expect((await store.getTask(t.id))!.notes).toBe('remember to check the flaky test');
    expect((await store.getTask(t.id))!.params.prompt).toBe('x'); // params untouched
    (await store.setTaskNotes(t.id, ''));
    expect((await store.getTask(t.id))!.notes).toBeUndefined(); // empty clears
  });

  it.skipIf(name !== 'SQLite')('adds the notes column to a pre-existing database on reopen', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-notes-'));
    const dbPath = path.join(dir, 'karmax.db');
    const s1 = (await Store.create(dbPath));
    const p = (await s1.createProject('Acme'));
    const t = (await s1.createTask({
      projectId: p.id,
      title: 'X',
      workflow: 'software-dev',
      workflowVersion: '1.0.0',
      params: { prompt: 'x' },
    }));
    // simulate an install that predates the column, then reopen (runs migrate)
    (await s1.db.exec('ALTER TABLE tasks DROP COLUMN notes'));
    const s2 = (await Store.create(dbPath));
    (await s2.setTaskNotes(t.id, 'jotted after upgrade'));
    expect((await s2.getTask(t.id))!.notes).toBe('jotted after upgrade');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('tracks parent/child relationships', async () => {
    const p = (await store.createProject('Acme'));
    const parent = (await store.createTask({
      projectId: p.id,
      title: 'Parent',
      workflow: 'software-dev',
      workflowVersion: '1.0.0',
      params: { prompt: 'parent' },
    }));
    const child = (await store.createTask({
      projectId: p.id,
      title: 'Child',
      workflow: 'software-dev',
      workflowVersion: '1.0.0',
      params: { prompt: 'child' },
      parentTaskId: parent.id,
    }));
    expect((await store.childTasks(parent.id)).map((t) => t.id)).toEqual([child.id]);
  });

  it('persists and replays a view snapshot', async () => {
    const p = (await store.createProject('Acme'));
    const t = (await store.createTask({
      projectId: p.id,
      title: 'X',
      workflow: 'software-dev',
      workflowVersion: '1.0.0',
      params: { prompt: 'x' },
    }));
    (await store.saveView(t.id, {
      taskId: t.id,
      title: 'X',
      workflow: 'software-dev',
      stage: 'done',
      status: 'done',
      messages: [],
      actions: [],
      state: { ok: true },
      updatedAt: Date.now(),
    }));
    expect((await store.getTask(t.id))!.lastView!.stage).toBe('done');
  });

  it('auto-archives a task when it resolves to done or cancelled', async () => {
    const p = (await store.createProject('Acme'));
    const mk = async (title: string) =>
      (await store.createTask({ projectId: p.id, title, workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'x' } }));
    const view = (id: string, status: string) => ({
      taskId: id, title: 't', workflow: 'software-dev', stage: status as any, status: status as any,
      messages: [], actions: [], state: {}, updatedAt: 1,
    });

    const done = (await mk('done one'));
    (await store.saveView(done.id, view(done.id, 'active')));
    expect((await store.getTask(done.id))!.params.archived).toBeFalsy(); // still running → visible
    (await store.saveView(done.id, view(done.id, 'done')));
    expect((await store.getTask(done.id))!.params.archived).toBe(true); // resolved → archived

    const cancelled = (await mk('cancelled one'));
    (await store.saveView(cancelled.id, view(cancelled.id, 'cancelled')));
    expect((await store.getTask(cancelled.id))!.params.archived).toBe(true);

    const failed = (await mk('failed one'));
    (await store.saveView(failed.id, view(failed.id, 'failed')));
    expect((await store.getTask(failed.id))!.params.archived).toBeFalsy(); // failed stays visible
  });

  it('does not re-archive a finished task the user un-archived', async () => {
    const p = (await store.createProject('Acme'));
    const t = (await store.createTask({ projectId: p.id, title: 'X', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'x' } }));
    const view = { taskId: t.id, title: 'X', workflow: 'software-dev', stage: 'done' as const, status: 'done' as const, messages: [], actions: [], state: {}, updatedAt: 1 };
    (await store.saveView(t.id, view));
    expect((await store.getTask(t.id))!.params.archived).toBe(true);
    // user un-archives to keep it in view, then the view is refreshed again
    (await store.updateTaskParams(t.id, { ...(await store.getTask(t.id))!.params, archived: false }));
    (await store.saveView(t.id, { ...view, updatedAt: 2 }));
    expect((await store.getTask(t.id))!.params.archived).toBe(false); // respected — no re-archive on same terminal status
  });

  it('archives a logical task consistently when its principal is a draft attempt', async () => {
    const p = (await store.createProject('Acme'));
    const original = (await store.createTask({
      projectId: p.id, title: 'X', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'x' },
    }));
    (await store.saveView(original.id, {
      taskId: original.id, title: 'X', workflow: 'software-dev', stage: 'cancelled', status: 'cancelled',
      messages: [], actions: [], state: {}, updatedAt: 1,
    }));
    const draft = (await store.createTask({
      projectId: p.id, title: 'X', workflow: 'software-dev', workflowVersion: '1.0.0',
      params: { prompt: 'try again', draft: true }, intentId: original.intentId,
    }));
    (await store.electPrincipal(original.intentId!));
    expect((await store.attemptGroup(original.id))?.principalAttemptId).toBe(draft.id);

    // The archive action may originate from any selected attempt. The projected
    // principal must still move to Archived, and every sibling must agree so a
    // later principal election cannot resurrect the task on the active list.
    (await store.setTaskArchived(original.id, true));
    expect((await store.listTasks(p.id))[0]?.params).toMatchObject({ draft: true, archived: true });
    expect((await store.attemptsOf(original.id)).every((attempt) => attempt.params.archived === true)).toBe(true);

    (await store.setTaskArchived(draft.id, false));
    expect((await store.attemptsOf(original.id)).every((attempt) => attempt.params.archived === false)).toBe(true);
  });

  it('appends and reads events incrementally', async () => {
    const p = (await store.createProject('Acme'));
    const t = (await store.createTask({
      projectId: p.id,
      title: 'X',
      workflow: 'software-dev',
      workflowVersion: '1.0.0',
      params: { prompt: 'x' },
    }));
    (await store.appendEvent({ type: 'do.output', taskId: t.id, ts: 1, payload: { text: 'a' } }));
    const s2 = (await store.appendEvent({ type: 'do.output', taskId: t.id, ts: 2, payload: { text: 'b' } }));
    const s3 = (await store.appendEvent({ type: 'do.output', taskId: t.id, ts: 3, payload: { text: 'c' } }));
    expect((await store.eventsSince(t.id, 0))).toHaveLength(3);
    expect((await store.eventsSince(t.id, s2 - 1)).map((e) => e.payload.text)).toEqual(['b', 'c']);
    expect((await store.eventBySeq(t.id, s2))?.payload.text).toBe('b');
    expect((await store.eventsSince(t.id, 0, 2)).map((e) => e.payload.text)).toEqual(['b', 'c']);
    expect((await store.latestEventSeq())).toBe(s3);
    expect((await store.nextEventsSince(0, 2)).map((e) => e.payload.text)).toEqual(['a', 'b']);
    (await store.appendEvent({ type: 'conversation.explanation', taskId: t.id, ts: 4, payload: { text: 'plain language' } }));
    expect((await store.eventsOfType(t.id, 'conversation.explanation')).map((e) => e.payload.text)).toEqual(['plain language']);
  });

  it('reads list summaries without materializing conversation history', async () => {
    const project = (await store.createProject('Acme'));
    const task = (await store.createTask({
      projectId: project.id,
      title: 'X',
      workflow: 'software-dev',
      workflowVersion: '1.0.0',
      params: { prompt: 'x' },
    }));
    (await store.saveView(task.id, {
      taskId: task.id,
      title: 'X',
      workflow: 'software-dev',
      stage: 'do',
      status: 'active',
      messages: [{ id: 'm', role: 'agent', text: 'large conversation', ts: 1 }],
      transcripts: [{ role: 'do', label: 'Do', messages: [{ id: 'm', role: 'agent', text: 'large conversation', ts: 1 }] }],
      actions: [],
      state: {},
      updatedAt: 1,
    }));

    expect((await store.listTasks(project.id))[0]?.lastView?.messages).toHaveLength(1);
    const summary = (await store.listTaskSummaries(project.id))[0]?.lastView;
    expect(summary).toMatchObject({ stage: 'do', status: 'active' });
    expect(summary?.messages).toBeUndefined();
    expect(summary?.transcripts).toBeUndefined();
  });

  it('round-trips profiles', async () => {
    (await store.upsertProfile({
      id: 'do-default',
      name: 'Do',
      provider: 'mock',
      role: 'do',
      capabilities: ['create-sub-task'],
    }));
    expect((await store.getProfile('do-default'))!.provider).toBe('mock');
    (await store.upsertProfile({
      id: 'do-default',
      name: 'Do',
      provider: 'claude',
      role: 'do',
      capabilities: [],
    }));
    expect((await store.getProfile('do-default'))!.provider).toBe('claude');
    expect((await store.listProfiles())).toHaveLength(1);
  });

  it.skipIf(name !== 'SQLite')('opens with a busy timeout so lock collisions wait instead of failing', async () => {
    expect(((await store.db.prepare('PRAGMA busy_timeout').get()) as any).timeout).toBe(5000);
  });


  // ─── retention, projections, and delete completeness ───────────────────────

  it('counts statuses in SQL rather than parsing every task transcript', async () => {
    const project = (await store.createProject('Ops'));
    const big = 'x'.repeat(2000);
    for (const status of ['done', 'active', 'active'] as const) {
      const t = (await store.createTask({ projectId: project.id, title: status, workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'p' } }));
      (await store.saveView(t.id, { taskId: t.id, title: status, workflow: 'just-do', stage: 'do', status,
        messages: [{ role: 'assistant', text: big } as any], actions: [], state: {}, updatedAt: 1 } as any));
    }
    // A task that has never produced a view reads as `setup`.
    (await store.createTask({ projectId: project.id, title: 'fresh', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'p' } }));
    expect((await store.operationalSnapshot()).tasks).toMatchObject({ done: 1, active: 2, setup: 1 });
  });

  it('filters armed tasks and series runs in SQL', async () => {
    const project = (await store.createProject('Triggers'));
    const armed = (await store.createTask({ projectId: project.id, title: 'a', workflow: 'just-do', workflowVersion: '1.0.0',
      params: { prompt: 'p', triggers: [{ kind: 'event', type: 'x.y' }], triggerState: 'armed' } }));
    const plain = (await store.createTask({ projectId: project.id, title: 'b', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'p' } }));
    const run = (await store.createTask({ projectId: project.id, title: 'r', workflow: 'just-do', workflowVersion: '1.0.0',
      params: { prompt: 'p', runOf: plain.id } }));
    expect((await store.listArmedTasks()).map((t) => t.id)).toEqual([armed.id]);
    expect((await store.runsOf(plain.id)).map((t) => t.id)).toEqual([run.id]);
    expect((await store.runsOf(armed.id))).toEqual([]);
    expect(Object.fromEntries(await store.runCounts([plain.id, armed.id]))).toEqual({ [plain.id]: 1, [armed.id]: 0 });
    expect(await store.runCounts([])).toEqual(new Map());
  });

  it('lists a series\' runs without their conversations', async () => {
    const project = (await store.createProject('Runs'));
    const series = (await store.createTask({ projectId: project.id, title: 's', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'p', repeatable: true } }));
    const run = (await store.createTask({ projectId: project.id, title: 'r', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'p', runOf: series.id, archived: true } }));
    (await store.saveView(run.id, { taskId: run.id, title: 'r', workflow: 'just-do', stage: 'done', status: 'done',
      messages: [{ id: 'm', text: 'long history', role: 'agent', ts: 1 }], state: {}, actions: [], updatedAt: 1 } as any));
    const [listed] = await store.runsOf(series.id);
    expect(listed).toMatchObject({ id: run.id, num: run.num, params: { archived: true }, lastView: { status: 'done' } });
    expect(listed!.lastView?.messages).toBeUndefined();
  });

  it('prunes high-volume agent.output rows when a task settles (and only then)', async () => {
    const project = (await store.createProject('Retention'));
    const t = (await store.createTask({ projectId: project.id, title: 't', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'p' } }));
    for (let i = 0; i < 5; i++) (await store.appendEvent({ taskId: t.id, type: 'agent.output', ts: i, payload: { text: 'chunk' } }));
    (await store.appendEvent({ taskId: t.id, type: 'view.updated', ts: 9, payload: { status: 'active' } }));
    const outputCount = async () => Number(((await store.db.prepare("SELECT COUNT(*) n FROM events WHERE taskId=? AND type='agent.output'").get(t.id)) as any).n);
    const view = (status: string) => ({ taskId: t.id, title: 't', workflow: 'just-do', stage: 'do', status, messages: [], actions: [], state: {}, updatedAt: 1 } as any);
    (await store.saveView(t.id, view('active')));
    expect((await outputCount())).toBe(5); // still running: the live stream needs them
    (await store.saveView(t.id, view('done')));
    expect((await outputCount())).toBe(0);
    // Non-output history survives.
    expect((await store.eventsSince(t.id, 0)).some((e) => e.type === 'view.updated')).toBe(true);
  });

  it('keeps agent.output for a FAILED task — that is the one a human has to read', async () => {
    const project = (await store.createProject('Retention failed'));
    const t = (await store.createTask({ projectId: project.id, title: 't', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'p' } }));
    for (let i = 0; i < 5; i++) (await store.appendEvent({ taskId: t.id, type: 'agent.output', ts: i, payload: { text: 'chunk' } }));
    const outputCount = async () => Number(((await store.db.prepare("SELECT COUNT(*) n FROM events WHERE taskId=? AND type='agent.output'").get(t.id)) as any).n);
    const view = (status: string) => ({ taskId: t.id, title: 't', workflow: 'just-do', stage: 'do', status, messages: [], actions: [], state: {}, updatedAt: 1 } as any);
    (await store.saveView(t.id, view('active')));
    // Pruning is only safe because the agent text is already in the view/transcripts.
    // For `failed` it is not: reconcile.ts SYNTHESIZES a failed view for any task
    // whose Temporal execution died, so a boot-time reconcile after a crash wiped
    // the streamed output of everything that was mid-flight — exactly the evidence
    // needed to work out why. `failed` also does not auto-archive, for the same reason.
    (await store.saveView(t.id, view('failed')));
    expect((await outputCount())).toBe(5);
  });

  it('sweeps expired scoped tokens and aged-out webhook deliveries', async () => {
    const now = Date.now();
    const token = store.db.prepare('INSERT INTO scoped_tokens (tokenHash, tokenId, json, expiresAt) VALUES (?, ?, ?, ?)');
    (await token.run('h-old', 'tok-old', '{}', now - 1_000));
    (await token.run('h-live', 'tok-live', '{}', now + 60_000));
    expect((await store.recordGithubDelivery('d-old', 'push'))).toBe(true);
    (await store.db.prepare('UPDATE github_webhook_deliveries SET receivedAt=? WHERE deliveryId=?').run(now - 30 * 86400_000, 'd-old'));
    expect((await store.recordGithubDelivery('d-new', 'push'))).toBe(true);
    const swept = (await store.retentionSweep(now));
    expect(swept.scopedTokens).toBe(1);
    expect(swept.githubDeliveries).toBe(1);
    expect(Number(((await store.db.prepare('SELECT COUNT(*) n FROM scoped_tokens').get()) as any).n)).toBe(1);
    // The aged-out id can be claimed again; the recent one is still deduped.
    expect((await store.recordGithubDelivery('d-old', 'push'))).toBe(true);
    expect((await store.recordGithubDelivery('d-new', 'push'))).toBe(false);
  });

  it('deleteTask clears every table deleteProject does, in one transaction', async () => {
    const project = (await store.createProject('Cleanup'));
    const other = (await store.createTask({ projectId: project.id, title: 'other', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'p' } }));
    const t = (await store.createTask({ projectId: project.id, title: 't', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'p' } }));
    (await store.appendEvent({ taskId: t.id, type: 'agent.output', ts: 1, payload: {} }));
    (await store.db.prepare("INSERT INTO task_confirmation (taskId, cycle, policy, createdAt) VALUES (?, 1, '{}', 1)").run(t.id));
    (await store.db.prepare("INSERT INTO confirmation_votes (taskId, cycle, userId, votedAt) VALUES (?, 1, 'u', 1)").run(t.id));
    (await store.db.prepare(`INSERT INTO collaboration_requests (id, requesterTaskId, targetTaskId, targetRole, action, status, afterSeq, createdAt, updatedAt)
      VALUES ('c1', ?, ?, 'do', 'ask', 'open', 0, 1, 1)`).run(t.id, other.id));
    (await store.db.prepare("INSERT INTO world_instances (worldId, generation, handle, state, createdAt, updatedAt) VALUES (?, 1, '{}', 'ready', 1, 1)").run(t.id));
    (await store.db.prepare(`INSERT INTO inbox (id, organizationId, userId, eventSeq, taskId, kind, unread, actionable, createdAt)
      VALUES ('ib1', 'org_personal', 'u', 1, ?, 'update', 1, 0, 1)`).run(t.id));
    (await store.db.prepare(`INSERT INTO delivery_outbox (id, inboxId, channel, state, attempts, nextAt, createdAt)
      VALUES ('do1', 'ib1', 'email', 'pending', 0, 0, 1)`).run());

    await store.resourceReview(t.id, { begin: 'review' });
    await store.kvSet(`view-publication-fence:${t.id}:run:37`, '1:fence');
    await store.kvSet(`view-publication-fence:${other.id}:run:37`, '2:other');
    (await store.deleteTask(t.id));
    expect(await store.kvGet(`resource-review:${t.id}`)).toBeUndefined();
    expect(await store.kvGet(`view-publication-fence:${t.id}:run:37`)).toBeUndefined();
    expect(await store.kvGet(`view-publication-fence:${other.id}:run:37`)).toBe('2:other');

    const count = async (sql: string, ...args: any[]) => Number(((await store.db.prepare(sql).get(...args)) as any).n);
    expect((await count('SELECT COUNT(*) n FROM tasks WHERE id=?', t.id))).toBe(0);
    expect((await count('SELECT COUNT(*) n FROM events WHERE taskId=?', t.id))).toBe(0);
    expect((await count('SELECT COUNT(*) n FROM task_confirmation WHERE taskId=?', t.id))).toBe(0);
    expect((await count('SELECT COUNT(*) n FROM confirmation_votes WHERE taskId=?', t.id))).toBe(0);
    expect((await count('SELECT COUNT(*) n FROM collaboration_requests'))).toBe(0);
    expect((await count('SELECT COUNT(*) n FROM world_instances WHERE worldId=?', t.id))).toBe(0);
    expect((await count('SELECT COUNT(*) n FROM inbox WHERE taskId=?', t.id))).toBe(0);
    // claimDelivery inner-joins inbox, so an orphaned outbox row would be
    // permanently unclaimable — it must go with its inbox row.
    expect((await count('SELECT COUNT(*) n FROM delivery_outbox'))).toBe(0);
  });

  it('routes only a genuine review REQUEST to the review audience', () => {
    // `ev.type.includes('review')` is a substring match on an open vocabulary:
    // every `preview.*` type contains it, and so would any package-declared type.
    // Matching a whole `review` segment fixed that but still swept in
    // `review.built`, which a task emits on every agent turn — dozens of
    // identical "review requested" rows for one task actually sitting in review.
    expect(isReviewRequestEvent('software-dev.review-requested')).toBe(true);
    expect(isReviewRequestEvent('review.requested')).toBe(true);
    expect(isReviewRequestEvent('review.built')).toBe(false);
    expect(isReviewRequestEvent('github.pr.review')).toBe(false);
    expect(isReviewRequestEvent('preview.requested')).toBe(false);
    expect(isReviewRequestEvent('preview.active')).toBe(false);
    expect(isReviewRequestEvent('world.preview-created')).toBe(false);
    expect(isReviewRequestEvent('agent.previewed')).toBe(false);
  });

  it('chunks IN(...) deletes past SQLite\'s variable limit', async () => {
    const project = (await store.createProject('Big'));
    // 40k ids exceeds SQLITE_MAX_VARIABLE_NUMBER (32,766) — one placeholder each
    // used to make deleteProject a hard error for a large project.
    const ids = Array.from({ length: 40_000 }, (_, i) => `t_${i}`);
    (await store.db.prepare("INSERT INTO task_tags (taskId, tagId) VALUES ('t_5', 'tag_x')").run());
    (await store.db.prepare("INSERT INTO task_tags (taskId, tagId) VALUES ('t_39999', 'tag_x')").run());
    await expect(deleteRows(store.db as any, 'task_tags', 'taskId', ids)).resolves.toBeUndefined();
    expect(Number(((await store.db.prepare('SELECT COUNT(*) n FROM task_tags').get()) as any).n)).toBe(0);
    expect(project.id).toBeTruthy();
  });

  it.skipIf(name !== 'SQLite')('a write waits out another process holding the write lock (no "database is locked")', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-lock-'));
    const dbPath = path.join(dir, 'karmax.db');
    const s = (await Store.create(dbPath));
    const sentinel = path.join(dir, 'locked');
    // A second process takes the write lock and holds it for ~800ms — the window
    // a tsx-watch restart creates when the incoming app boots (migrations,
    // credential writes) while the outgoing one is still appending events.
    const child = spawn(process.execPath, [
      '-e',
      `const { DatabaseSync } = require('node:sqlite');
       const db = new DatabaseSync(${JSON.stringify(dbPath)});
       db.exec('BEGIN IMMEDIATE');
       require('node:fs').writeFileSync(${JSON.stringify(sentinel)}, '1');
       setTimeout(() => { db.exec('COMMIT'); }, 800);`,
    ]);
    try {
      await expect.poll(() => fs.existsSync(sentinel), { timeout: 10_000 }).toBe(true);
      // Without busy_timeout this throws ERR_SQLITE_ERROR "database is locked".
      (await s.upsertProfile({ id: 'p-lock', name: 'P', role: 'do', provider: 'mock', capabilities: [] } as any));
      expect((await s.getProfile('p-lock'))!.name).toBe('P');
    } finally {
      child.kill();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Continue-as-new hands a task's run pin to the next run only while no
// replacement has claimed it (WF-3, WF-4).
it('swaps a task run pin only from its current value', async () => {
  const store = await Store.create(':memory:');
  try {
    const project = await store.createProject('Pins');
    const task = await store.createTask({ projectId: project.id, title: 'T', workflow: 'software-dev',
      workflowVersion: '1.26.0', params: { prompt: 'p', _workflowRunId: 'run-1' } });
    expect(await store.swapTaskRun(task.id, 'run-0', '')).toBe(false);
    expect(await store.swapTaskRun(task.id, 'run-1', '')).toBe(true);
    expect(await store.swapTaskRun(task.id, '', 'run-2')).toBe(true);
    expect(await store.swapTaskRun(task.id, '', 'run-3')).toBe(false);
    expect((await store.taskMetadata(task.id))?.params).toMatchObject({ prompt: 'p', _workflowRunId: 'run-2' });
    const unpinned = await store.createTask({ projectId: project.id, title: 'U', workflow: 'software-dev',
      workflowVersion: '1.26.0', params: { prompt: 'p' } });
    expect(await store.swapTaskRun(unpinned.id, '', 'run-9')).toBe(true);
  } finally { await store.close(); }
});
