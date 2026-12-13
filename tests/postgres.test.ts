import { ProjectTransfers } from '../src/platform/project-transfer.js';
import { beginEnvironmentBuild, finishEnvironmentBuild } from '../src/store/project-environment.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { VaultItems } from '../src/autonomy/vault-items.js';
import { AuthorizationService } from '../src/platform/authorization.js';
import { IdentityService } from '../src/auth/identity.js';
import { openStore, Store } from '../src/store/db.js';
import { openSqlDatabase } from '../src/store/sql.js';
import { BudgetService, MockPaymentProvider } from '../src/autonomy/payments.js';
import { AccountErasureService } from '../src/privacy/account-erasure.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { Vault } from '../src/autonomy/vault.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { GitHubAppService, GITHUB_APP_CLIENT_SECRET_HANDLE } from '../src/integrations/github-app.js';
import { ProjectGithubAccess } from '../src/integrations/project-github-access.js';
import { INSTALLATION_SCOPE } from '../src/autonomy/vault-keys.js';

const url = process.env.KARMAX_TEST_POSTGRES_URL;
const integration = url ? describe : describe.skip;
const admin = url ? new Pool({ connectionString: url }) : undefined;

/**
 * Hold an exclusive lock on `table` in another session until `release()`.
 * `waiting()` resolves once some other backend is blocked on it, so a test
 * asserts that a read is still pending only after the read has reached the
 * lock, however slowly the runner got there. The holder's own sleep bounds the
 * lock server-side if a regression blocks the JS event loop.
 */
async function holdLock(table: string) {
  const blocker = await admin!.connect();
  const pid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
  await blocker.query('BEGIN');
  await blocker.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
  let slept = false;
  const held = blocker.query('SELECT pg_sleep(10)').catch(() => undefined).finally(() => { slept = true; });
  let released: Promise<void> | undefined;
  return {
    waiting: () => vi.waitFor(async () => {
      const { rows } = await admin!.query(`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND $1 = ANY(pg_blocking_pids(pid))`, [pid]);
      expect(rows[0].n).toBeGreaterThan(0);
    }, { timeout: 5_000 }),
    release: () => released ??= (async () => {
      // A cancel that lands before the sleep starts is lost; repeat until it ends.
      while (!slept) {
        await admin!.query('SELECT pg_cancel_backend($1)', [pid]);
        await Promise.race([held, new Promise((resolve) => setTimeout(resolve, 50))]);
      }
      await blocker.query('ROLLBACK');
      blocker.release();
    })(),
  };
}

integration('PostgreSQL cutover', () => {
  beforeEach(async () => {
    await admin!.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  });
  afterAll(async () => { await admin?.end(); });

  // 2026-11-08: every boot re-set the seq defaults with ALTER TABLE, whose
  // ACCESS EXCLUSIVE lock waited behind a deploy's pg_dump until the statement
  // timeout failed the boot. An unchanged default takes no lock.
  it('opens beside a reader of events, as a pg_dump backup holds one', async () => {
    await (await Store.create(url!)).close();
    const reader = await admin!.connect();
    try {
      await reader.query('BEGIN');
      await reader.query('SELECT 1 FROM events LIMIT 1');
      const opened = Store.create(url!);
      const outcome = await Promise.race([opened.then(() => 'opened'),
        new Promise((resolve) => setTimeout(() => resolve('blocked'), 5_000))]);
      expect(outcome).toBe('opened');
      await (await opened).close();
    } finally {
      await reader.query('ROLLBACK');
      reader.release();
    }
  });

  // tavya-error cb701a5d3ee7fe2e (2026-11-23): every GitHub account link on
  // tavya.io failed with "transaction callback returned with pending queries".
  // The link told ProjectGithubAccess from inside its transaction, and the
  // organizations lookup it started ran on that transaction's connection.
  it('links a GitHub account while project access watches account changes', async () => {
    const store = await Store.create(url!);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-pg-github-link-'));
    const access = new ProjectGithubAccess({ store, githubApp: {} as never, debounceMs: 60_000 });
    try {
      const broker = new CredentialBroker(new Vault(dir));
      await broker.registerHandle(GITHUB_APP_CLIENT_SECRET_HANDLE, 'client-secret', INSTALLATION_SCOPE);
      const fetch = (async (input: string | URL | Request) => {
        const { pathname } = new URL(String(input));
        if (pathname === '/login/oauth/access_token') return Response.json({ access_token: 'user-token' });
        if (pathname === '/user') return Response.json({ id: 42, login: 'octocat' });
        return new Response('not found', { status: 404 });
      }) as typeof globalThis.fetch;
      const app = await GitHubAppService.create(store, broker, { clientId: 'Iv1.client', fetch });
      await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
      access.watch(app);
      await expect(app.authorizeUser('owner', 'oauth-code')).resolves.toMatchObject({ id: '42', login: 'octocat' });
      expect(await app.listUserAccounts('owner')).toEqual([expect.objectContaining({ id: '42', login: 'octocat', active: true })]);
    } finally {
      access.stop();
      await store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('looks up one identity user by primary key', async () => {
    const named = async () => (await admin!.query(`SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND application_name = 'karmax'`)).rows[0].n as number;
    const before = await named();
    const identity = await IdentityService.open(':memory:', { databaseUrl: url!, baseURL: 'http://localhost:4599',
      secret: 'fixture-only-identity-secret-32-characters' });
    try {
      const user = await identity.createUser({ name: 'Alice', email: 'alice@example.com', password: 'fixture-password-123' });
      expect(await identity.userById(user.id)).toMatchObject({ id: user.id, email: user.email });
      // Its own pool is named like the store's, so doctor sees it as the app.
      expect(await named()).toBeGreaterThan(before);
    } finally { await identity.close(); }
  });

  it('looks up merged task events without hydrating event history', async () => {
    const store = await Store.create(url!);
    try {
      const project = await store.createProject('Merge');
      const task = await store.createTask({ projectId: project.id, title: 'T', workflow: 'just-do', workflowVersion: '1', params: { prompt: 'fixture' } });
      await store.appendEvent({ taskId: task.id, type: 'merge.result', ts: 1, payload: { merged: true } });
      expect(await store.hasMergedTaskEvent(task.id)).toBe(true);
    } finally { await store.close(); }
  });

  // Sub-tasks spawned in one agent turn are created within one millisecond,
  // and task ids end in random bytes, so only the list position is a stable
  // tie-break. SQLite's rowid is translated to id here.
  it('lists children created in the same millisecond in creation order', async () => {
    const store = await Store.create(url!);
    try {
      const project = await store.createProject('Same millisecond');
      const parent = await store.createTask({ projectId: project.id, title: 'Parent', workflow: 'software-dev',
        workflowVersion: '1.26.0', params: { prompt: 'p' } });
      vi.spyOn(Date, 'now').mockReturnValue(1_790_000_000_000);
      const children = [];
      for (let i = 0; i < 8; i++)
        children.push(await store.createTask({ projectId: project.id, title: `Child ${i}`, workflow: 'software-dev',
          workflowVersion: '1.26.0', params: { prompt: `c${i}` }, parentTaskId: parent.id }));
      vi.restoreAllMocks();
      expect((await store.childTaskSummaries(parent.id)).map((summary) => summary.id)).toEqual(children.map((child) => child.id));
    } finally { vi.restoreAllMocks(); await store.close(); }
  });

  it('expires deduplicated GitHub PR observations', async () => {
    const store = await Store.create(url!);
    try {
      expect(await store.claimGithubPrObservation('digest', 1000)).toBe(true);
      expect(await store.claimGithubPrObservation('digest', 1001)).toBe(false);
      expect((await store.retentionSweep(1000 + 31 * 86400_000)).githubPrObservations).toBe(1);
    } finally { await store.close(); }
  });

  it('translates JSON draft booleans and arbitrary json_remove paths', async () => {
    const store = await Store.create(url!);
    try {
      const project = await store.createProject('JSON translation');
      const task = await store.createTask({ projectId: project.id, title: 'Draft', workflow: 'just-do',
        workflowVersion: '1', params: { prompt: 'fixture', draft: true } });
      const draft = await store.db.prepare("SELECT COALESCE(json_extract(params, '$.draft'), 0) AS draft FROM tasks WHERE id=?")
        .get(task.id) as { draft: number };
      expect(Number(draft.draft)).toBe(1);
      await store.db.prepare('UPDATE tasks SET params=? WHERE id=?')
        .run(JSON.stringify({ prompt: 'fixture', draft: 'false' }), task.id);
      const stringDraft = await store.db.prepare("SELECT COALESCE(json_extract(params, '$.draft'), 0) AS draft FROM tasks WHERE id=?")
        .get(task.id) as { draft: number };
      expect(Number(stringDraft.draft)).toBe(1);
      const removed = await store.db.prepare("SELECT json_remove(params, '$.prompt', '$.draft', '$.missing', '$.nested.value') AS value FROM tasks WHERE id=?")
        .get(task.id) as { value: string };
      expect(JSON.parse(removed.value)).toEqual({});
    } finally { await store.close(); }
  });

  it('matches exact team selectors during deletion', async () => {
    const store = await Store.create(url!);
    try {
      const org = await store.createOrganization({ name: 'Teams', ownerUserId: 'owner' });
      const project = await store.createProject('App', {}, org.id);
      const dev = await store.createTeam({ organizationId: org.id, name: 'Dev' });
      const developers = await store.createTeam({ organizationId: org.id, name: 'Developers' });
      await store.createTask({ projectId: project.id, title: 'T', workflow: 'just-do', workflowVersion: '1',
        params: { prompt: 'fixture', responder: { kind: 'human', audience: ['@team:developers'] } } });
      await store.deleteTeam(dev.id);
      await expect(store.deleteTeam(developers.id)).rejects.toThrow(/still used/);
    } finally { await store.close(); }
  });

  it('removes project admission reservations with the project', async () => {
    const store = await Store.create(url!);
    try {
      const project = await store.createProject('Reservations');
      const task = await store.createTask({ projectId: project.id, title: 'T', workflow: 'just-do', workflowVersion: '1', params: { prompt: 'fixture' } });
      await store.db.prepare(`INSERT INTO usage_admissions
        (id, organizationId, projectId, taskId, kind, provider, fundingSource, state, createdAt)
        VALUES (?, ?, ?, ?, 'agent', 'mock', 'byok', 'active', 1)`)
        .run('reservation', project.organizationId, project.id, task.id);
      await store.deleteProject(project.id);
      expect(await store.db.prepare('SELECT id FROM usage_admissions WHERE projectId=?').all(project.id)).toEqual([]);
    } finally { await store.close(); }
  });

  it('accounts chunked checkpoints by storage location and collects each exactly once', async () => {
    const store = await Store.create(url!);
    try {
      const project = await store.createProject('Checkpoints');
      const organizationId = project.organizationId!;
      const now = Date.now();
      for (const id of ['storage-managed-x', 'storage-s3-x']) await store.saveStorageLocation({ id, organizationId, name: id,
        kind: id.includes('s3') ? 's3' : 'managed', config: {}, isDefault: !id.includes('s3'), status: 'ready', createdAt: now, updatedAt: now });
      const checkpoint = (id: string, filesystemDelta: Record<string, unknown>) => store.saveWorldCheckpoint({ id, worldId: 'world',
        generation: 1, projectId: project.id, runnerPoolId: 'local', environmentDigest: 'local', repos: [], createdAt: now,
        filesystemDelta: filesystemDelta as any });
      await checkpoint('legacy', { objectKey: 'legacy', sha256: 'a', bytes: 1000 });
      await checkpoint('chunked', { objectKey: 'chunked', sha256: 'b', bytes: 70, format: 2, storageLocationId: 'storage-s3-x' });
      await store.retainResourceChunks(organizationId, [{ id: 'c'.repeat(64), bytes: 4096 }], 'storage-s3-x');
      expect((await store.storageLocationUsage('storage-managed-x')).retainedBytes).toBe(1000);
      expect((await store.storageLocationUsage('storage-s3-x')).retainedBytes).toBe(4096 + 70);
      await expect(store.deleteStorageLocation('storage-s3-x')).rejects.toThrow(/task checkpoints/);
      expect((await store.listProjectCheckpoints(project.id)).map(row => row.id).sort()).toEqual(['chunked', 'legacy']);
      expect(await Promise.all([store.completeCheckpointDeletion('chunked'), store.completeCheckpointDeletion('chunked')]))
        .toEqual(expect.arrayContaining([true, false]));
      expect((await store.storageLocationUsage('storage-s3-x')).retainedBytes).toBe(4096);
    } finally { await store.close(); }
  });

  it('scans only literal kv key prefixes', async () => {
    const store = await Store.create(url!);
    try {
      await store.kvSet('case:A', 'one');
      await store.kvSet('case:a', 'two');
      await store.kvSet('case%literal', 'three');
      expect(await store.kvEntries('case:A')).toEqual([{ key: 'case:A', value: 'one' }]);
      expect(await store.kvEntries('case%')).toEqual([{ key: 'case%literal', value: 'three' }]);
    } finally { await store.close(); }
  });

  it('creates the event-type index for approval and inbox scans', async () => {
    const store = await Store.create(url!);
    try {
      const indexes = await store.db.prepare("SELECT indexname FROM pg_indexes WHERE tablename='events'").all() as Array<{ indexname: string }>;
      expect(indexes.map((row) => row.indexname)).toContain('idx_events_type');
    } finally { await store.close(); }
  });

  it('backfills when each task last changed status from its lifecycle events', async () => {
    const legacy = await Store.create(url!);
    const project = await legacy.createProject('Ordered');
    const task = await legacy.createTask({ projectId: project.id, title: 'Moved', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 't' } });
    for (const [ts, payload] of [[100, { status: 'active' }], [200, { status: 'active', agentTurn: 'running' }],
      [300, { status: 'waiting', waitingFor: 'human' }], [400, { status: 'waiting', waitingFor: 'human', waitingDetail: 'again' }]] as const)
      await legacy.appendEvent({ taskId: task.id, type: 'view.updated', ts, payload: { stage: 'do', ...payload } });
    await legacy.close();
    await admin!.query('ALTER TABLE tasks DROP COLUMN "statusChangedAt"'); // as deployed before the column
    const store = await Store.create(url!);
    try {
      expect((await store.getTask(task.id))!.statusChangedAt).toBe(300);
    } finally { await store.close(); }
  });

  it('adds the candidate failure reason to an existing database and round-trips it', async () => {
    (await Store.create(url!).then((store) => store.close()));
    await admin!.query('ALTER TABLE resource_candidates DROP COLUMN error'); // as deployed before the column
    const store = await Store.create(url!);
    try {
      const project = await store.createProject('Candidates');
      const task = await store.createTask({ projectId: project.id, title: 'Data', workflow: 'software-dev', workflowVersion: '1.26.0', params: { prompt: 'fixture' } });
      const attachment = await store.createResourceAttachment({ organizationId: project.organizationId!, projectId: project.id,
        name: 'Data', driver: 'object-tree@1', target: { kind: 'path', path: 'data' }, access: 'read', isolation: 'fork',
        source: { candidate: true }, credentialHandles: [], publish: 'discard', enabled: false });
      const candidate = await store.createResourceCandidate({ organizationId: project.organizationId!, projectId: project.id,
        taskId: task.id, worldId: task.id, worldGeneration: 1, attachmentId: attachment.id, sourceKind: 'path', sourcePath: 'data' });
      await store.beginDiscardResourceCandidate(candidate.id, task.id);
      await store.resolveResourceCandidate(candidate.id, 'discarded', 'system:resource-stage-failed', 'disk is full');
      expect(await store.getResourceCandidate(candidate.id)).toMatchObject({ state: 'discarded', error: 'disk is full' });
    } finally { await store.close(); }
  });

  it('selects only unsettled attempt metadata for reconciliation', async () => {
    const store = await Store.create(url!);
    try {
      const project = await store.createProject('Reconciliation');
      const live = await store.createTask({ projectId: project.id, title: 'Live', workflow: 'just-do', workflowVersion: '1', params: { prompt: 'fixture' } });
      const done = await store.createTask({ projectId: project.id, title: 'Done', workflow: 'just-do', workflowVersion: '1', params: { prompt: 'fixture' } });
      await store.saveView(done.id, { taskId: done.id, title: done.title, workflow: done.workflow,
        stage: 'done', status: 'done', messages: [], actions: [], state: {}, updatedAt: 1 });
      expect((await store.listReconciliationCandidates(project.id)).map((task) => task.id)).toEqual([live.id]);
    } finally { await store.close(); }
  });

  it('prunes superseded terminal view snapshots without losing the current conversation', async () => {
    const store = await Store.create(url!);
    try {
      const project = await store.createProject('Retention');
      const task = await store.createTask({ projectId: project.id, title: 'Done', workflow: 'just-do', workflowVersion: '1',
        params: { prompt: 'fixture', _workflowRunId: 'run' } });
      await store.kvSet(`view-conversation:${task.id}:run:0`, '{"messages":[]}');
      await store.kvSet(`view-conversation:${task.id}:run:1`, '{"messages":[]}');
      await store.saveView(task.id, { taskId: task.id, title: task.title, workflow: task.workflow,
        stage: 'done', status: 'done', messages: [], actions: [], state: {}, updatedAt: 1 }, 'run:1');
      // RT-30a: pre-fix run-scoped and legacy turn checkpoints go too.
      for (const key of [`turnsession:${task.id}:run#1`, 'turnsession:legacy:run:activity']) await store.kvSet(key, 'x');
      expect((await store.retentionSweep(Date.now() + 30 * 24 * 60 * 60 * 1000))).toMatchObject({ viewSnapshots: 1, turnSessions: 2 });
      expect(await store.kvGet(`view-conversation:${task.id}:run:0`)).toBeUndefined();
      expect(await store.kvGet(`view-conversation:${task.id}:run:1`)).toBeDefined();
      expect((await store.retentionSweep(Date.now() + 31 * 24 * 60 * 60 * 1000)).turnSessions).toBe(0);
    } finally { await store.close(); }
  });

  // The upgrade rehearsal (#421): PostgreSQL may cast every kv value before the
  // join narrows them to settle times, and one non-numeric value ("developer",
  // "seen") aborted the whole hourly sweep, so nothing was ever purged.
  it('sweeps settled tasks while other kv values are not numbers', async () => {
    // Make PostgreSQL scan kv and filter it before the join, as production's planner did.
    const planned = new URL(url!);
    planned.searchParams.set('options', '-c enable_nestloop=off -c enable_indexscan=off -c enable_bitmapscan=off');
    const store = await Store.create(planned.toString());
    try {
      const project = await store.createProject('Retention with settings');
      const task = await store.createTask({ projectId: project.id, title: 'Done', workflow: 'just-do', workflowVersion: '1',
        params: { prompt: 'fixture', _workflowRunId: 'run' } });
      await store.saveView(task.id, { taskId: task.id, title: task.title, workflow: task.workflow,
        stage: 'done', status: 'done', messages: [], actions: [], state: {}, updatedAt: 1 });
      for (const [key, value] of [['authz:default:global', 'developer'], ['git:onboarding:x', 'seen'], ['session:x', 'mock-1']] as const)
        await store.kvSet(key, value);
      await store.kvSet(`turnsession:${task.id}:run#1`, 'x');
      await store.kvSet(`retention:settled:${task.id}`, String(Date.now() - 8 * 86_400_000));
      expect((await store.retentionSweep(Date.now())).turnSessions).toBe(1);
    } finally { await store.close(); }
  });

  // tavya-error 2b61171469404794 (2026-12-13 11:05:50 UTC): while something
  // in the gateway had over 256 statements in flight, the lifecycle sweep's
  // own reads (provider usage, stuck wakes, promoted artifacts, conversation
  // exports) were each refused at once. They wait their turn behind a burst.
  it('runs the lifecycle sweep\'s reads beside a burst of a thousand others', async () => {
    const store = await Store.create(url!);
    try {
      const project = await store.createProject('Burst');
      const burst = Promise.all(Array.from({ length: 1_000 }, () => store.getProject(project.id)));
      const { expireConversationExports } = await import('../src/store/conversation-exports.js');
      const objects = { delete: async () => {} } as unknown as Parameters<typeof expireConversationExports>[1];
      expect(await expireConversationExports(store, objects, Date.now())).toBe(0);
      expect((await burst).every((found) => found?.id === project.id)).toBe(true);
    } finally { await store.close(); }
  });

  it('skips completed PostgreSQL row migrations on repeated initialization', async () => {
    const store = await Store.create(url!);
    try {
      const prepare = store.db.prepare.bind(store.db);
      const queries: string[] = [];
      store.db.prepare = ((sql: string) => { queries.push(sql); return prepare(sql); }) as typeof store.db.prepare;
      await (store as any).migrateData();
      expect(queries.some((sql) => sql.includes('SELECT id, config FROM projects'))).toBe(false);
    } finally { await store.close(); }
  });

  it('expires old events and audit rows while retaining unresolved approval evidence', async () => {
    const store = await Store.create(url!);
    try {
      const now = Date.UTC(2026, 8, 26);
      const project = await store.createProject('Retention');
      const task = await store.createTask({ projectId: project.id, title: 'T', workflow: 'just-do', workflowVersion: '1', params: { prompt: 'fixture' } });
      await store.appendEvent({ taskId: task.id, type: 'task.note', ts: now - 91 * 86400_000, payload: {} });
      await store.appendEvent({ taskId: task.id, type: 'permission.approval-requested', ts: now - 91 * 86400_000, payload: { requestId: 'ask' } });
      await store.appendAudit({ principalId: 'user:a', action: 'old', ts: now - 366 * 86400_000 });
      const swept = await store.retentionSweep(now);
      expect(swept.events).toBe(1);
      expect(swept.auditEntries).toBe(1);
      expect((await store.eventsSince(task.id, 0)).map((event) => event.type)).toEqual(['permission.approval-requested']);
    } finally { await store.close(); }
  });

  it('keeps completion dates after event retention', async () => {
    const store = await Store.create(url!);
    try {
      const now = Date.UTC(2026, 8, 26);
      const project = await store.createProject('Insight metrics');
      const task = await store.createTask({ projectId: project.id, title: 'Shipped', workflow: 'just-do', workflowVersion: '1', params: { prompt: 'fixture' } });
      await store.appendEvent({ taskId: task.id, type: 'view.updated', ts: now - 86400_000, payload: { status: 'done' } });
      await store.retentionSweep(now + 100 * 86400_000);
      expect((await store.insightRows('org_personal', now - 30 * 86400_000, now)).completions)
        .toContainEqual({ taskId: task.id, doneAt: now - 86400_000 });
    } finally { await store.close(); }
  });

  it('revokes scoped tokens through indexed project membership', async () => {
    const store = await Store.create(url!);
    try {
      const project = await store.createProject('Tokens');
      const task = await store.createTask({ projectId: project.id, title: 'T', workflow: 'just-do', workflowVersion: '1', params: { prompt: 'fixture' } });
      await store.putScopedToken('by-project', 'one', { principal: 'user:a', projectId: project.id }, Date.now() + 60_000);
      await store.putScopedToken('by-task', 'two', { principal: 'user:b', taskId: task.id }, Date.now() + 60_000);
      await store.putScopedToken('other', 'three', { principal: 'user:c', projectId: 'unrelated' }, Date.now() + 60_000);
      expect(await store.revokeScopedTokens({ projectId: project.id })).toBe(2);
      expect((await store.db.prepare('SELECT tokenHash FROM scoped_tokens WHERE revokedAt IS NULL').all()))
        .toEqual([{ tokenHash: 'other' }]);
    } finally { await store.close(); }
  });

  it('backfills legacy PostgreSQL scoped-token membership', async () => {
    const db = openSqlDatabase(url!);
    await db.exec(`CREATE TABLE scoped_tokens (tokenHash TEXT PRIMARY KEY, tokenId TEXT NOT NULL UNIQUE,
      json TEXT NOT NULL, expiresAt INTEGER NOT NULL, revokedAt INTEGER)`);
    await db.prepare('INSERT INTO scoped_tokens VALUES (?,?,?,?,NULL)').run('old-token', 'old-id',
      JSON.stringify({ principal: 'user:old', projectIds: ['project-old'] }), Date.now() + 60_000);
    await db.close();
    const store = await Store.create(url!);
    try { expect(await store.revokeScopedTokens({ projectId: 'project-old' })).toBe(1); }
    finally { await store.close(); }
  });

  it('closes one real identity while preserving shared PostgreSQL task content and the other owner', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-pg-erasure-'));
    const store = await Store.create(url!);
    const identity = await IdentityService.open(':memory:', { databaseUrl: url!, secret: 'fixture-only-erasure-secret-32-characters', baseURL: 'http://localhost:4598' });
    try {
      const owner = await identity.createUser({ name: 'Continuing owner', email: 'owner@example.test', password: 'fixture-owner-password' });
      const subject = await identity.createUser({ name: 'Closing subject', email: 'subject@example.test', password: 'fixture-subject-password' });
      const org = await store.createOrganization({ name: 'Shared erasure fixture', ownerUserId: owner.id });
      await store.setOrganizationMembership(org.id, subject.id, 'member');
      const project = await store.createProject('Shared tasks', {}, org.id);
      const task = await store.createTask({ projectId: project.id, title: 'Retained pending scoped review', workflow: 'just-do', workflowVersion: '1', params: { prompt: 'fixture' }, createdBy: { kind: 'user', userId: subject.id } });
      await store.db.prepare('UPDATE tasks SET lastView=? WHERE id=?').run(JSON.stringify({ status: 'done' }), task.id);
      const tokens = new TokenAuthority(store);
      const human = await tokens.mintPrincipal(`user:${subject.id}`, ['*']);
      const service = new AccountErasureService(store, identity, new CredentialBroker(new Vault(path.join(home, 'vault'))), home);
      const preview = await service.preview(subject.id);
      expect(preview.relatedTaskIds).toContain(task.id);
      expect(preview.blockers).toEqual([]);
      expect((await service.close(subject.id, { fingerprint: preview.fingerprint, confirmation: `CLOSE ${subject.id}`, exportHandled: true }, 'operator')).state).toBe('closed');
      expect(await tokens.verify(human.token)).toBeUndefined();
      expect((await identity.listUsers()).map(user => user.id)).toEqual([owner.id]);
      expect((await store.getTask(task.id))?.title).toBe('Retained pending scoped review');
      expect(await store.organizationMembership(org.id, owner.id)).toBeDefined();
      expect(await store.organizationMembership(org.id, subject.id)).toBeUndefined();
    } finally {
      await identity.close(); await store.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);

  it('migrates a shared GitHub installation and preserves connections across restarts', async () => {
    const db = openSqlDatabase(url!);
    await db.exec(`CREATE TABLE git_connections (
      id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, provider TEXT NOT NULL,
      installationId TEXT NOT NULL, accountLogin TEXT NOT NULL, accountType TEXT,
      createdAt INTEGER NOT NULL, suspendedAt INTEGER, UNIQUE (provider, installationId));
      INSERT INTO git_connections VALUES ('original', 'org_personal', 'github', '42', 'acme', 'User', 123, 456)`);
    await db.close();
    let store = await Store.create(url!);
    try {
      const original = (await store.getGitConnection('original'))!;
      expect(original).toMatchObject({ createdAt: 123, suspendedAt: 456 });
      const other = await store.createOrganization({ name: 'Second', ownerUserId: 'owner' });
      const second = await store.upsertGitConnection({ ...original, id: undefined, organizationId: other.id });
      expect(second.id).not.toBe(original.id);
      expect((await store.upsertGitConnection({ ...second, id: 'losing-concurrent-candidate' })).id).toBe(second.id);
      await store.close();
      store = await Store.create(url!);
      expect(await store.getGitConnection(original.id)).toEqual(original);
      expect(await store.gitConnectionsForInstallation('github', '42')).toHaveLength(2);
    } finally { await store.close(); }
  });

  it('migrates multiple pages of legacy conversations without losing history on restart or status writes', async () => {
    let store = await Store.create(url!);
    const expected = new Map<string, any>();
    try {
      const project = await store.createProject('Legacy PostgreSQL history');
      for (let index = 0; index < 205; index++) {
        const task = await store.createTask({ projectId: project.id, title: `Legacy ${index}`, workflow: 'just-do',
          workflowVersion: '1.0.0', params: { prompt: 'fixture' } });
        const view = { taskId: task.id, title: task.title, workflow: task.workflow, stage: 'review', status: 'waiting',
          actions: [], state: {}, updatedAt: 1,
          messages: [{ id: 'message', role: 'agent', text: `History ${index}`, ts: 1 }],
          transcripts: { do: [{ role: 'assistant', text: `Transcript ${index}` }] } };
        await store.db.prepare('UPDATE tasks SET lastView=?, conversation=NULL WHERE id=?').run(JSON.stringify(view), task.id);
        expected.set(task.id, view);
      }
      await store.close();
      store = await Store.create(url!);
      for (const [id, view] of expected) {
        expect((await store.getTask(id))?.lastView).toEqual(view);
        expect((await store.taskMetadata(id))?.lastView?.messages).toBeUndefined();
      }
      const [id, view] = [...expected][0]!;
      await store.checkpointReviewInfo(id, { summary: 'Status updated after migration' });
      await store.close();
      store = await Store.create(url!);
      expect((await store.getTask(id))?.lastView).toEqual({ ...view, reviewInfo: { summary: 'Status updated after migration' } });
      expect((await store.getTask([...expected.keys()].at(-1)!))?.lastView).toEqual([...expected.values()].at(-1));
    } finally { await store.close(); }
  });

  it('serializes build admission and rolls back failed transfers across independent pools', async () => {
    const first = await Store.create(url!);
    const otherUrl = new URL(url!);
    otherUrl.searchParams.set('application_name', 'independent-transfer-test');
    const second = await Store.create(otherUrl.href);
    try {
      const project = await first.createProject('Transfer');
      const destination = await first.createOrganization({ name: 'Receiving', ownerUserId: 'receiver' });
      const scope = { organizationId: project.organizationId!, transferGeneration: '' };
      const attempts = await Promise.allSettled([
        beginEnvironmentBuild(first, project.id, scope, 'e2b', 'digest'),
        beginEnvironmentBuild(second, project.id, scope, 'e2b', 'digest'),
      ]);
      expect(attempts.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      const admitted = attempts.find(result => result.status === 'fulfilled');
      if (admitted?.status !== 'fulfilled') throw new Error('No build admitted');
      expect(await finishEnvironmentBuild(first, admitted.value, { status: 'failed', error: 'provider stopped' })).toBe(true);
      const actor = { principal: 'system:test', authorize: async () => {}, workflowClosed: async () => true };
      const preview = await new ProjectTransfers(first, actor).preview(project.id, destination.id);
      const audit = vi.spyOn(second, 'appendAudit').mockRejectedValueOnce(new Error('audit write failed'));
      const transfers = new ProjectTransfers(second, actor);
      await expect(transfers.move(project.id, destination.id, preview.id)).rejects.toThrow('audit write failed');
      expect((await first.getProject(project.id))?.organizationId).toBe(project.organizationId);
      expect(await first.kvGet(`project-transfer-lock:${project.id}`)).toBeUndefined();
      audit.mockRestore();
      expect((await transfers.move(project.id, destination.id, preview.id)).organizationId).toBe(destination.id);
      expect(await finishEnvironmentBuild(first, admitted.value, { status: 'ready', ref: 'stale' })).toBe(false);
    } finally { await second.close(); await first.close(); }
  });

  it('serializes compound vault edits across independent PostgreSQL pools', async () => {
    const first = await Store.create(url!);
    const otherUrl = new URL(url!);
    otherUrl.searchParams.set('application_name', 'independent-vault-test');
    const second = await Store.create(otherUrl.href);
    try {
      const a = new VaultItems(first);
      const b = new VaultItems(second);
      const created = await Promise.all([
        a.save({ type: 'note', label: 'First' }),
        b.save({ type: 'note', label: 'Second' }),
      ]);
      expect((await a.list()).map(item => item.id).sort()).toEqual(created.map(item => item.id).sort());
      await Promise.all([
        a.save({ type: 'note', id: created[0]!.id, label: 'Renamed' }),
        b.save({ type: 'note', id: created[0]!.id, tags: ['preserved'] }),
      ]);
      expect(await a.get(created[0]!.id)).toMatchObject({ label: 'Renamed', tags: ['preserved'] });
    } finally { await first.close(); await second.close(); }
  });

  it('reads dependency principals without hydrating any attempt history', async () => {
    const store = (await Store.create(url!));
    try {
      const project = (await store.createProject('Dependencies', {}));
      const first = (await store.createTask({ projectId: project.id, title: 'First', workflow: 'just-do',
        workflowVersion: '1', params: { prompt: 'work' } }));
      const second = (await store.createTask({ projectId: project.id, title: 'Second', workflow: 'just-do',
        workflowVersion: '1', intentId: first.intentId, params: { prompt: 'work', draft: true } }));
      (await store.db.prepare('UPDATE tasks SET lastView=?, conversation=?').run(
        JSON.stringify({ status: 'done' }), 'must not decode history'));
      expect((await store.attemptPrincipalState(second.id))).toEqual({ principalAttemptId: first.id, status: 'done' });
      (await store.db.prepare('UPDATE task_intents SET principalAttemptId=? WHERE id=?').run(second.id, first.intentId!));
      (await store.db.prepare('UPDATE tasks SET lastView=NULL WHERE id=?').run(second.id));
      expect((await store.attemptPrincipalState(first.id))).toEqual({ principalAttemptId: second.id, status: undefined });
      expect((await store.attemptPrincipalState('missing'))).toBeUndefined();
    } finally { (await store.close()); }
  });

  it('reads every unarchived attempt for search, principal first, marking the others', async () => {
    const store = (await Store.create(url!));
    try {
      const project = (await store.createProject('Attempts'));
      const first = (await store.createTask({ projectId: project.id, title: 'Done', workflow: 'just-do',
        workflowVersion: '1', params: { prompt: 'work', archived: true } }));
      const second = (await store.createTask({ projectId: project.id, title: 'Working', workflow: 'just-do',
        workflowVersion: '1', intentId: first.intentId, params: { prompt: 'work' } }));
      const solo = (await store.createTask({ projectId: project.id, title: 'Solo', workflow: 'just-do',
        workflowVersion: '1', params: { prompt: 'work', archived: true } }));
      const read = async (includeArchived: boolean) => {
        const rows: [string, boolean][] = [];
        for await (const page of store.taskReadPages(project.id, { includeArchived, attempts: true }))
          rows.push(...page.map((task): [string, boolean] => [task.id, !!task.otherAttempt]));
        return rows;
      };
      expect(await read(false)).toEqual([[second.id, true]]);
      expect(await read(true)).toEqual([[first.id, false], [second.id, true], [solo.id, false]]);
      expect((await store.listTasks(project.id)).map((task) => task.id)).toEqual([first.id, solo.id]);
    } finally { (await store.close()); }
  });

  it('uses native asynchronous pagination with compact views and archive filtering', async () => {
    const store = (await Store.create(url!));
    try {
      const project = (await store.createProject('Page'));
      for (let i = 0; i < 4; i++) (await store.createTask({ projectId: project.id, title: `Task ${i}`, workflow: 'just-do',
        workflowVersion: '1.0.0', params: { prompt: 'work', archived: i === 0 } }));
      const page = await store.taskSummaryPage(project.id, { limit: 2, offset: 1 });
      expect(page.total).toBe(3);
      expect(page.tasks.map(task => task.title)).toEqual(['Task 2', 'Task 3']);
      expect((await store.taskSummaryPage(project.id, { includeArchived: true })).total).toBe(4);
      const taskId = page.tasks[0]!.id;
      const cursor = (await store.latestEventSeq());
      (await store.appendEvent({ taskId, type: 'fixture', ts: 1, payload: { text: 'ordered' } }));
      const events = await store.nextEventsSince(cursor, 500);
      expect(events.map(event => event.payload.text)).toEqual(['ordered']);
      expect(await store.taskProjectIds(events.map(event => event.taskId))).toEqual(new Map([[taskId, project.id]]));
    } finally { (await store.close()); }
  });

  it('reads task details and review audiences without the synchronous PostgreSQL bridge', async () => {
    const store = (await Store.create(url!));
    const authorization = (await AuthorizationService.create(store));
    try {
      const org = (await store.createOrganization({ name: 'Async audience', ownerUserId: 'owner' }));
      const project = (await store.createProject('Detail', {}, org.id));
      const task = (await store.createTask({ projectId: project.id, title: 'Review', workflow: 'just-do', workflowVersion: '1',
        params: { prompt: 'fixture' }, confirmationPolicy: {
          rule: 'any', targets: [{ kind: 'project-role', projectId: project.id, role: 'owner' }],
        } }));
      (await store.saveView(task.id, { taskId: task.id, title: task.title, workflow: task.workflow, stage: 'do', status: 'active',
        messages: [{ id: 'm', text: 'history', role: 'agent', ts: 1 }], state: {}, actions: [], updatedAt: 1 }));
      const expected = (await store.getTask(task.id));
      const expectedCaps = (await authorization.capabilities('user:owner', project.id));
      const prepare = vi.spyOn(Atomics, 'wait').mockImplementation(() => { throw Error('blocking database access'); });
      try {
        expect(await authorization.capabilitiesAsync('user:owner', project.id)).toEqual(expectedCaps);
        expect(await store.getOrganizationIdentityPolicyAsync(org.id)).toMatchObject({ enforceSso: false });
        expect(await store.hasSignupAcceptanceAsync('owner')).toBe(false);
        expect(await store.getTaskAsync(task.id)).toEqual(expected);
        expect(await store.listTasksAsync(project.id)).toEqual([expected]);
        expect((await store.listTasksAsync(project.id, false))[0]?.lastView?.messages).toBeUndefined();
        expect(await store.listTagsAsync(project.id)).toEqual([]);
        expect((await store.taskSummaryPage(project.id)).tasks[0]?.reviewers).toEqual(expected?.reviewers);
        expect((await store.taskMetadataAsync(task.id))?.num).toBe(task.num);
        expect(await store.taskPointerByNumAsync(project.id, task.num!)).toEqual({ id: task.id, num: task.num, projectId: project.id });
        expect(await store.taskSnapshotAsync(task.id)).toEqual(expected?.lastView);
      } finally { prepare.mockRestore(); }
    } finally { (await store.close()); }
  });

  it('keeps the event loop live while a native permission lookup waits for the database', async () => {
    const store = (await Store.create(url!));
    let lock: Awaited<ReturnType<typeof holdLock>> | undefined;
    try {
      const authorization = (await AuthorizationService.create(store));
      (await authorization.grant('root', { principalId: 'user:reader', scopeKey: 'global', profileId: 'god' }));
      (await store.kvSet('permission-probe', 'ready'));
      await authorization.capabilitiesAsync('user:reader');
      lock = await holdLock('authorization_profiles');
      let complete = false;
      const reading = authorization.capabilitiesAsync('user:reader').then(caps => { complete = true; return caps; });
      await lock.waiting();
      expect(complete).toBe(false);
      expect(await store.kvGetAsync('permission-probe')).toBe('ready');
      expect(complete).toBe(false);
      await lock.release();
      expect(await reading).toEqual(['*']);
    } finally { await lock?.release(); (await store.close()); }
  });

  it('keeps timers and independent reads live while a task-table lock delays detail and full-list reads', async () => {
    const store = (await Store.create(url!));
    let lock: Awaited<ReturnType<typeof holdLock>> | undefined;
    try {
      const project = (await store.createProject('Blocked read'));
      const task = (await store.createTask({ projectId: project.id, title: 'Lock fixture', workflow: 'just-do',
        workflowVersion: '1', params: { prompt: 'fixture' } }));
      (await store.kvSet('unrelated-read', 'ready'));
      await store.taskMetadataAsync(task.id); // establish the pool before timing the lock
      lock = await holdLock('tasks');
      let finished = false;
      const read = Promise.all([store.taskMetadataAsync(task.id), store.listTasksAsync(project.id)])
        .then(([value, tasks]) => { expect(tasks.map(t => t.id)).toEqual([task.id]); finished = true; return value; });
      await lock.waiting();
      expect(finished).toBe(false);
      expect(await store.kvGetAsync('unrelated-read')).toBe('ready');
      expect(finished).toBe(false);
      await lock.release();
      expect((await read)?.id).toBe(task.id);
    } finally { await lock?.release(); (await store.close()); }
  });

  it('looks up usage IDs in bounded batches and task ownership without loading views', async () => {
    const store = (await Store.create(url!));
    try {
      const project = (await store.createProject('Usage attribution'));
      const task = (await store.createTask({ projectId: project.id, title: 'Run', workflow: 'just-do',
        workflowVersion: '1.0.0', params: { prompt: 'Run' } }));
      expect((await store.taskAttribution(task.id))).toEqual({ projectId: project.id, organizationId: project.organizationId });
      expect((await store.taskAttribution('missing'))).toBeUndefined();
      (await store.recordUsage({ id: 'usage:e2b:known', organizationId: project.organizationId!, provider: 'e2b',
        kind: 'world.active', quantity: 1, unit: 'second', costMicros: 14, startedAt: 1, endedAt: 1001 }));
      expect((await store.recordedUsageEvents([])).size).toBe(0);
      const ids = Array.from({ length: 501 }, (_, i) => `missing-${i}`);
      expect((await store.recordedUsageEvents([...ids, 'usage:e2b:known'])))
        .toEqual(new Map([['usage:e2b:known', { organizationId: project.organizationId, fundingSource: 'customer' }]]));
      (await store.reattributeUsageEvent('usage:e2b:known', { organizationId: 'org_owner', projectId: project.id, taskId: task.id, worldId: task.id }));
      expect((await store.recordedUsageEvents(['usage:e2b:known'])))
        .toEqual(new Map([['usage:e2b:known', { organizationId: 'org_owner', taskId: task.id, fundingSource: 'customer' }]]));
    } finally { (await store.close()); }
  });

  it('pins explicit transactions and rejects raw control and caught statement failures', async () => {
    const db = openSqlDatabase(url!);
    try {
      await expect(db.exec('BEGIN')).rejects.toThrow('use transaction()');
      await db.transaction(async () => {
        expect(db.inTransaction()).toBe(true);
        await db.exec('-- batch with a comment\nSELECT 1; SELECT 2');
      });
      expect(db.inTransaction()).toBe(false);
      await expect(db.transaction(async () => {
        await expect(db.exec('SELECT * FROM missing_payment_table')).rejects.toThrow();
        expect(db.inTransaction()).toBe(true);
      })).rejects.toThrow();
      expect(db.inTransaction()).toBe(false);
      await db.exec('SELECT 1');
    } finally { await db.close(); }
  });

  it('locks payment accounting in a real transaction and preserves nested rollback', async () => {
    const store = (await Store.create(url!));
    try {
      expect(store.db.inTransaction()).toBe(false);
      const project = (await store.createProject('Postgres payments'));
      const provider = new MockPaymentProvider(store);
      const card = await provider.provisionCard({ scope: 'project', scopeId: project.id, label: 'Work', cap: 10000 });
      await provider.fund(card.id, 10000);
      const task = (await store.createTask({ projectId: project.id, title: 'Pay', workflow: 'just-do',
        workflowVersion: '1.0.0', params: { prompt: 'Pay', paymentPolicy: { cardIds: [card.id], budget: 100 },
          _authorization: { capabilities: [`use-card:${card.id}`] } } }));
      const service = new BudgetService(store, provider);
      const ctx = { projectId: project.id, taskId: task.id, capabilities: [`use-card:${card.id}`] };
      expect(await service.cards({ ...ctx, capabilities: [] })).toEqual([]);
      const results = await Promise.all([service.request(ctx, { amount: 100, why: 'first' }),
        service.request(ctx, { amount: 100, why: 'second' })]);
      expect(results.map(r => r.status).sort()).toEqual(['granted', 'needs_approval']);
      (await store.updateTaskParams(task.id, { ...task.params, paymentPolicy: { cardIds: [card.id], budget: 200 } }));
      expect((await service.reconcileTask(ctx)).map(r => r.status)).toEqual(['granted']);
      expect((await store.paymentSpent(task.id))).toBe(200);
      expect(store.db.inTransaction()).toBe(false);
      await expect(store.transaction(async () => {
        await store.paymentTransaction(async () => store.updateCard(card.id, { available: 1 }));
        expect(store.db.inTransaction()).toBe(true);
        throw new Error('rollback outer transaction');
      })).rejects.toThrow('rollback outer transaction');
      expect((await store.getCard(card.id)).available).toBe(9800);
    } finally { (await store.close()); }
  });

  it('pools an Authorizer’s forks with it, not the tasks it only approved', async () => {
    const store = (await Store.create(url!));
    try {
      const project = (await store.createProject('Postgres Authorizer pool'));
      const create = (title: string, params: Record<string, unknown>) => store.createTask({ projectId: project.id, title,
        workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: title, ...params } });
      const avatar = await create('Atlas', { draft: true, avatar: { callableBy: ['@project'] } });
      const backed = { _authorization: { capabilities: [], principal: `avatar:${avatar.id}` } };
      const fork = await create('Fork', { ...backed, 'agent:do': { resumeFrom: { taskId: avatar.id, role: 'do' } } });
      const approved = await create('Approved', backed);
      expect((await store.paymentBudgetFamily(fork.id)).ancestorIds).toEqual([avatar.id]);
      expect((await store.paymentBudgetFamily(approved.id))).toEqual({ taskIds: [approved.id], ancestorIds: [] });
    } finally { (await store.close()); }
  });

  it('patches task fields without replacing unrelated metadata or merging revoked grants', async () => {
    const store = (await Store.create(url!));
    try {
      const project = (await store.createProject('Parameter patches'));
      const task = (await store.createTask({ projectId: project.id, title: 'Resume', workflow: 'software-dev',
        workflowVersion: '1.0.0', params: { prompt: 'work', _workflowRunId: 'live-run',
          _authorization: { capabilities: ['old'], delegationId: 'revoked' } } }));
      (await store.patchTaskParams(task.id, { base: 'main', _authorization: { capabilities: ['new'] },
        nullable: null, ignored: undefined }));
      expect((await store.getTask(task.id))?.params).toEqual({ prompt: 'work', _workflowRunId: 'live-run',
        base: 'main', _authorization: { capabilities: ['new'] }, nullable: null });
    } finally { (await store.close()); }
  });

  it('retains shared snapshot chunks and releases only the last reference', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-postgres-chunks-'));
    const { store } = (await openStore(path.join(home, 'karmax.db'), url!));
    try {
      const chunks = [{ id: 'shared-chunk', bytes: 12 }];
      (await store.retainResourceChunks('org_personal', chunks));
      (await store.retainResourceChunks('org_personal', chunks));
      expect((await store.releaseResourceChunks('org_personal', ['shared-chunk']))).toEqual([]);
      expect((await store.releaseResourceChunks('org_personal', ['shared-chunk']))).toEqual(['shared-chunk']);
    } finally {
      (await store.close()); fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('transactionally imports application and identity SQLite data and is idempotent', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-postgres-'));
    const storeFile = path.join(home, 'karmax.db');
    const authFile = path.join(home, 'auth.db');
    const source = (await Store.create(storeFile));
    const project = (await source.createProject('Migrated workspace'));
    const task = (await source.createTask({ projectId: project.id, title: 'Keep me', workflow: 'software-dev',
      workflowVersion: 'software-dev@1', params: { prompt: 'Keep me', draft: false } }));
    const eventSeq = (await source.appendEvent({ taskId: task.id, type: 'view.updated', ts: Date.now(), payload: { status: 'active' } }));
    (await source.createTag({ projectId: project.id, name: 'database' }));
    // Simulate a legacy row that needs an idempotent data migration after copy.
    (await source.db.prepare('UPDATE tasks SET intentId=NULL, attemptNumber=NULL WHERE id=?').run(task.id));
    (await source.close());

    const secret = 'test-secret-with-at-least-32-characters';
    const sqliteIdentity = await IdentityService.open(authFile, { secret });
    const user = await sqliteIdentity.createUser({ name: 'Alice', email: 'alice@example.com', password: 'correct-horse-battery' });
    await sqliteIdentity.close();

    const opened = (await openStore(storeFile, url!));
    expect(opened.migration).toMatchObject({ imported: true });
    expect((await opened.store.getTask(task.id))).toMatchObject({ title: 'Keep me', intentId: task.id, attemptNumber: 1 });
    expect((await opened.store.eventsSince(task.id, 0)).map((event) => event.seq)).toEqual([eventSeq]);
    expect((await opened.store.listTags(project.id)).map((tag) => tag.name)).toEqual(['database']);
    (await opened.store.saveView(task.id, { status: 'active', stage: 'do', messages: [], transcripts: {} } as any));
    expect((await opened.store.listTaskSummaries(project.id))[0]).toMatchObject({ id: task.id, lastView: { status: 'active', stage: 'do' } });
    // The view's lifecycle event is the first row written after cutover: the
    // PostgreSQL sequence continues after the imported events.
    expect((await opened.store.eventsSince(task.id, 0)).map((event) => [event.seq, event.type]))
      .toEqual([[eventSeq, 'view.updated'], [eventSeq + 1, 'view.updated']]);
    (await opened.store.setTaskArchived(task.id, true));
    expect((await opened.store.getTask(task.id))?.params.archived).toBe(true);
    expect(Number((await opened.store.operationalSnapshot()).databaseBytes)).toBeGreaterThan(0);
    expect(fs.existsSync(storeFile)).toBe(true);
    const postCutoverProject = (await opened.store.createProject('Post-cutover workspace'));
    const postCutoverTask = (await opened.store.createTask({ projectId: postCutoverProject.id, title: 'Written in PostgreSQL',
      workflow: 'software-dev', workflowVersion: 'software-dev@1', params: { prompt: 'Written in PostgreSQL', draft: false } }));
    expect((await opened.store.appendEvent({ taskId: postCutoverTask.id, type: 'task.created', ts: Date.now(), payload: {} })))
      .toBe(eventSeq + 2);
    (await opened.store.deleteProject(postCutoverProject.id));
    expect((await opened.store.getProject(postCutoverProject.id))).toBeUndefined();
    (await opened.store.close());

    const identity = await IdentityService.open(authFile, { secret, databaseUrl: url! });
    expect(identity.migration).toMatchObject({ imported: true });
    expect((await identity.listUsers()).map((candidate) => candidate.id)).toEqual([user.id]);
    expect(await identity.providersForUserAsync(user.id)).toEqual((await identity.providersForUser(user.id)));
    expect((await identity.signIn('alice@example.com', 'correct-horse-battery')).status).toBe(200);
    const connectedStore = (await openStore(storeFile, url!)).store;
    identity.connectOrganizationNames(async () => (await connectedStore.organizationNameReservations()));
    connectedStore.connectUserNames(async () => (await identity.listUsers()));
    (await connectedStore.claimPersonalOrganization(user.id, user.name));
    expect((await connectedStore.migratePersonalOrganizationNames((await identity.listUsers())))).toBe(0);
    const bob = await identity.createUser({ name: 'Bob', email: 'bob@example.com', password: 'correct-horse-battery' });
    expect((await identity.listUsers()).map((candidate) => candidate.id)).toContain(bob.id);
    await identity.removeUser(bob.id);
    expect((await identity.listUsers()).map((candidate) => candidate.id)).not.toContain(bob.id);
    (await connectedStore.close());
    await identity.close();

    const reopened = (await openStore(storeFile, url!));
    expect(reopened.migration).toEqual({ imported: false, tables: 0, rows: 0 });
    // The imported event and the view's lifecycle event, not imported twice.
    expect((await reopened.store.eventsSince(task.id, 0))).toHaveLength(2);
    (await reopened.store.close());

    const reopenedIdentity = await IdentityService.open(authFile, { secret, databaseUrl: url! });
    expect(reopenedIdentity.migration).toEqual({ imported: false, tables: 0, rows: 0 });
    expect((await reopenedIdentity.listUsers())).toHaveLength(1);
    await reopenedIdentity.close();
    fs.rmSync(home, { recursive: true, force: true });
  }, 30_000);

  it('refuses to merge an unmarked SQLite source into a non-empty target', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-postgres-refusal-'));
    const sourceFile = path.join(home, 'karmax.db');
    const source = (await Store.create(sourceFile));
    const sourceProject = (await source.createProject('SQLite source'));
    (await source.createTask({ projectId: sourceProject.id, title: 'Source task', workflow: 'software-dev',
      workflowVersion: 'software-dev@1', params: { prompt: 'Source task', draft: false } }));
    (await source.close());

    const target = (await Store.create(url!));
    const targetProject = (await target.createProject('Existing PostgreSQL data'));
    (await target.createTask({ projectId: targetProject.id, title: 'Target task', workflow: 'software-dev',
      workflowVersion: 'software-dev@1', params: { prompt: 'Target task', draft: false } }));
    (await target.close());

    await expect((async () => (await openStore(sourceFile, url!)))()).rejects.toThrow(/refusing SQLite import into non-empty PostgreSQL/);
    expect(fs.existsSync(sourceFile)).toBe(true);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('disambiguates legacy organization names before PostgreSQL import', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-postgres-org-names-'));
    const sourceFile = path.join(home, 'karmax.db');
    const source = (await Store.create(sourceFile));
    const oldest = (await source.createOrganization({ name: 'Acme' }));
    (await source.db.exec('DROP INDEX idx_organizations_name_nocase'));
    (await source.db.prepare(`INSERT INTO organizations (id, name, slug, kind, createdAt)
      VALUES ('org_duplicate', 'ACME', 'acme-2', 'team', ?)`).run(oldest.createdAt + 1));
    (await source.close());

    const opened = (await openStore(sourceFile, url!));
    expect(opened.migration).toMatchObject({ imported: true });
    expect((await opened.store.getOrganization(oldest.id))?.name).toBe('Acme');
    expect((await opened.store.getOrganization('org_duplicate'))?.name).toBe('acme-2');
    (await opened.store.close());
    fs.rmSync(home, { recursive: true, force: true });
  });
});
