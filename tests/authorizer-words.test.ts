import { afterAll, afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Pool } from 'pg';
import { Store } from '../src/store/db.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { WorldRegistry } from '../src/world/registry.js';
import { parseQuery } from '../src/domain/query-language.js';
import { evaluateQuery, fieldCatalogue, type SearchTask } from '../src/domain/search.js';
import { canonicalSelector, canonicalSelectors, documentedSelector, isAuthorizerSelector } from '../src/domain/authorizer.js';
import { AUTONOMY_WIKI_PATH, autonomyJudgeTitle, autonomyWikiPage } from '../src/domain/autonomous-projects.js';
import { BRAND } from '../src/domain/brand.js';
import { avatarCallKey } from '../src/domain/avatar-calls.js';
import { AUTHORIZER_PAGES_MIGRATION_KEY, AUTHORIZER_TITLES_MIGRATION_KEY, inFormerWord, renameAuthorizerTitles, renameAuthorizerWikiPages } from '../src/platform/authorizer-migration.js';
import { decider } from '../src/cli/commands/personal.js';
import { explainQuery } from '../src/domain/authorization-explain.js';

/**
 * "Avatār", then "authorized agent", became "Authorizer" (tasks #1316 and #1364,
 * wiki features/avatars § Words): the documented forms people and agents type,
 * the old ones kept working, and the one-time rename of what tavya itself had
 * stored in either old word.
 */
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

const pgUrl = process.env.KARMAX_TEST_POSTGRES_URL;
const admin = pgUrl ? new Pool({ connectionString: pgUrl }) : undefined;
afterAll(async () => { await admin?.end(); });

async function fixture(database = ':memory:') {
  const contentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-authorizer-'));
  dirs.push(contentDir);
  if (database !== ':memory:') await admin!.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  const store = await Store.create(database);
  await store.claimPersonalOrganization('owner');
  await store.setOrganizationMembership('org_personal', 'dev', 'member');
  const project = await store.createProject('Firm');
  await store.setProjectMembership(project.id, { kind: 'user', userId: 'dev' }, 'member');
  const authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope('org_personal'), profileId: 'superadmin' });
  await authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(project.id), profileId: 'developer' });
  const tokens = new TokenAuthority(store);
  const tokenFor = async (userId: string, projectId: string | null = project.id) => (await tokens.mintPrincipal(
    `user:${userId}`, await authorization.capabilities(`user:${userId}`, projectId ?? undefined, 'org_personal'),
    projectId ?? undefined, undefined, 'org_personal')).token;
  const client = { workflow: {
    getHandle: (id: string) => ({ executeUpdate: async () => ({}), signal: async () => undefined, terminate: async () => undefined,
      cancel: async () => undefined, describe: async () => ({ status: { name: 'TERMINATED' } }), result: async () => undefined,
      query: async () => (await store.getTask(id))?.lastView ?? [] }),
    start: async () => ({}),
  } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, contentDir, worlds: new WorldRegistry() });
  const agentToken = async (taskId: string, userId: string) => {
    const caps = await authorization.capabilities(`user:${userId}`, project.id, 'org_personal');
    return (await tokens.mint({ taskId, profileId: 'do', role: 'do', principal: `user:${userId}`, projectId: project.id,
      organizationId: 'org_personal', ceiling: caps, grantorCaps: caps })).token;
  };
  /** A developer's task under way, and its agent. */
  const working = async () => {
    const task = await api.createTask(await tokenFor('dev'), { projectId: project.id, prompt: 'Merge the release', draft: true });
    await store.saveView(task.id, { taskId: task.id, title: task.title, workflow: task.workflow, stage: 'do', status: 'active',
      messages: [], actions: [], state: {} } as any);
    return { task, agent: await agentToken(task.id, 'dev') };
  };
  return { store, project, tokens, api, working, owner: await tokenFor('owner', null), close: () => store.close() };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

describe('the route forms', () => {
  it('reads authorizer:<id> as the stored avatar:<id>, and shows the documented form', () => {
    expect(canonicalSelector('authorizer:task_1')).toBe('avatar:task_1');
    expect(canonicalSelector('Authorizer:task_1')).toBe('avatar:task_1');
    expect(canonicalSelector('avatar:task_1')).toBe('avatar:task_1');
    expect(canonicalSelectors(['user:dana', 'authorizer:t', '@project'])).toEqual(['user:dana', 'avatar:t', '@project']);
    expect(canonicalSelectors(undefined)).toBeUndefined();
    expect(documentedSelector('avatar:task_1')).toBe('authorizer:task_1');
    expect(documentedSelector('user:dana')).toBe('user:dana');
    expect(['authorizer:a', 'avatar:b', 'user:c'].map(isAuthorizerSelector)).toEqual([true, true, false]);
  });

  it('still reads the old authorized-agent:<id>', () => {
    expect(canonicalSelector('authorized-agent:task_1')).toBe('avatar:task_1');
    expect(canonicalSelector('Authorized-Agent:task_1')).toBe('avatar:task_1');
    expect(isAuthorizerSelector('authorized-agent:a')).toBe(true);
  });

  it('my_authorization takes authorizer_id, and still authorized_agent_id and avatar_id', () => {
    expect(explainQuery({ authorizer_id: 'task_1' })).toBe('avatar=task_1');
    expect(explainQuery({ authorized_agent_id: 'task_1' })).toBe('avatar=task_1');
    expect(explainQuery({ avatar_id: 'task_1', task_id: 'task_2' })).toBe('avatar=task_1&task=task_2');
    expect(explainQuery({ method: 'GET' })).toBeUndefined();
  });

  it('the CLI takes --decides authorizer (and the old authorized-agent and avatar) as the API\'s avatar', () => {
    expect([decider('authorizer'), decider('authorized-agent'), decider('avatar'), decider('me')]).toEqual(['avatar', 'avatar', 'avatar', 'me']);
  });
});

describe('search', () => {
  const NOW = Date.UTC(2026, 11, 9);
  const task = (id: string, params: Record<string, unknown>) => ({ id, projectId: 'p1', listId: 'l1', workflow: 'software-dev',
    workflowVersion: '1.0.0', params, createdAt: NOW, order: 0, title: id }) as unknown as SearchTask;
  const tasks = [task('atlas', { draft: true, avatar: { callableBy: ['@project'] } }), task('plain', { draft: true })];
  const ids = (q: string) => evaluateQuery(tasks, parseQuery(q), { now: NOW }).tasks.map((t) => t.id);

  it('is:authorizer is the documented facet; is:authorized-agent and is:avatar still find the same', () => {
    expect(ids('is:authorizer')).toEqual(['atlas']);
    expect(ids('is:authorized-agent')).toEqual(['atlas']);
    expect(ids('is:avatar')).toEqual(['atlas']);
    expect(ids('-is:authorizer')).toEqual(['plain']);
    const facets = fieldCatalogue().find((field) => field.key === 'is')!.options!.map((option) => option.value);
    expect(facets).toContain('authorizer');
    expect(facets).not.toContain('authorized-agent');
    expect(facets).not.toContain('avatar');
    // `delegate:` is the task's delegate principal, a field of its own, unchanged.
    expect(fieldCatalogue().find((field) => field.key === 'delegate')?.label).toBe('Delegate');
  });
});

describe('routes through the API', () => {
  it('asks the project\'s Authorizer named as authorizer:<id>, and offers it in that form', async () => {
    const f = await fixture();
    const autonomy = await f.api.makeAutonomous(f.owner, f.project.id, 'project', { mayLoosen: true });
    const { task, agent } = await f.working();
    const grantors = await f.api.permissionGrantorsFor(agent, { capabilities: ['review:approve'] });
    expect(grantors.avatars.map((avatar) => avatar.selector)).toEqual([`authorizer:${autonomy.avatarTaskId}`]);
    expect(grantors.default).toBe(`authorizer:${autonomy.avatarTaskId}`);
    const targets = await f.api.humanEscalationTargets(agent);
    expect(targets.avatars.map((avatar) => avatar.selector)).toEqual([`authorizer:${autonomy.avatarTaskId}`]);

    const asked = await f.api.requestPermission(agent, { capabilities: ['review:approve'], reason: 'Approve my release review',
      audience: [`authorizer:${autonomy.avatarTaskId}`] });
    // Stored as before, so every reader of request records keeps working.
    expect(asked).toMatchObject({ status: 'needs_approval', audience: [`avatar:${autonomy.avatarTaskId}`] });
    const decider = (await f.store.listTasks(f.project.id)).find((candidate) => candidate.params?._avatarRole === 'decide')!;
    expect(decider.title).toMatch(/^Authorizer: /);
    expect(decider.params).toMatchObject({ 'agent:do': { resumeFrom: { taskId: autonomy.avatarTaskId } } });
    expect(task.id).toBeTruthy();
  });

  it('keeps authorized-agent:<id> and avatar:<id> working', async () => {
    const f = await fixture();
    const autonomy = await f.api.makeAutonomous(f.owner, f.project.id, 'project', { mayLoosen: true });
    const { agent } = await f.working();
    for (const selector of [`authorized-agent:${autonomy.avatarTaskId}`, `avatar:${autonomy.avatarTaskId}`])
      await expect(f.api.requestPermission(agent, { capabilities: ['review:approve'], reason: `Approve it (${selector})`,
        audience: [selector] })).resolves.toMatchObject({ status: 'needs_approval', audience: [`avatar:${autonomy.avatarTaskId}`] });
  });

  it('refuses an Authorizer the task may not call the same way in every form', async () => {
    const f = await fixture();
    const autonomy = await f.api.makeAutonomous(f.owner, f.project.id, 'project', { mayLoosen: true });
    await f.api.updateArmedParams(f.owner, autonomy.avatarTaskId, { avatar: { callableBy: ['user:owner'], roles: ['confirm'] } }, { keepArmed: false });
    const { agent } = await f.working();
    for (const selector of [`authorizer:${autonomy.avatarTaskId}`, `authorized-agent:${autonomy.avatarTaskId}`, `avatar:${autonomy.avatarTaskId}`])
      await expect(f.api.requestPermission(agent, { capabilities: ['review:approve'], reason: 'Approve it', audience: [selector] }))
        .rejects.toThrow(/Authorizer .* can't be called for this task: it acts for .*, who isn't on its Callable by list/);
  });
});

/** The migration, on SQLite and (with KARMAX_TEST_POSTGRES_URL) PostgreSQL. */
const databases: Array<[string, string]> = [['SQLite', ':memory:'], ...(pgUrl ? [['PostgreSQL', pgUrl] as [string, string]] : [])];
describe.each(databases)('the one-time rename of stored words (%s)', (_name, database) => {
  const quiet = { log: () => undefined };
  const judgeOf = async (f: Fixture) => (await f.store.getTask((await f.api.makeAutonomous(f.owner, f.project.id, 'project', { mayLoosen: true })).avatarTaskId))!;

  it('gives autonomy\'s judges, still titled as tavya made them in either old word, the new title — once', async () => {
    const f = await fixture(database);
    try {
      const judge = await judgeOf(f);
      expect(judge.title).toBe(autonomyJudgeTitle('project'));
      expect(judge.title).toBe('Project Authorizer');
      await f.store.setTaskTitle(judge.id, 'Project authorized agent');
      // One from before #1316's rename, on an install that never ran it.
      const older = await f.store.createProject('Older');
      const olderJudge = (await f.store.getTask((await f.api.makeAutonomous(f.owner, older.id, 'project', { mayLoosen: true })).avatarTaskId))!;
      await f.store.setTaskTitle(olderJudge.id, 'Project Avatār');
      // Another project's, renamed by a person: theirs.
      const other = await f.store.createProject('Other');
      const otherJudge = (await f.store.getTask((await f.api.makeAutonomous(f.owner, other.id, 'project', { mayLoosen: true })).avatarTaskId))!;
      await f.store.setTaskTitle(otherJudge.id, 'Our authorized agent');

      const dry = await renameAuthorizerTitles(f.store, { ...quiet, dryRun: true });
      expect(dry!.tasks).toEqual(expect.arrayContaining([
        { taskId: judge.id, projectId: f.project.id, from: 'Project authorized agent', to: 'Project Authorizer' },
        { taskId: olderJudge.id, projectId: older.id, from: 'Project Avatār', to: 'Project Authorizer' }]));
      expect(dry!.tasks).toHaveLength(2);
      expect((await f.store.getTask(judge.id))!.title).toBe('Project authorized agent');
      expect(await f.store.kvGet(AUTHORIZER_TITLES_MIGRATION_KEY)).toBeUndefined();

      const lines: string[] = [];
      const report = await renameAuthorizerTitles(f.store, { log: (line) => lines.push(line) });
      // One line at boot says how many, the count on production after deploy.
      expect(lines[0]).toBe('  • Authorizer words: 2 task title(s) and 0 decide call(s) renamed');
      expect(report!.tasks.map((change) => change.taskId).sort()).toEqual([judge.id, olderJudge.id].sort());
      expect((await f.store.getTask(judge.id))!.title).toBe('Project Authorizer');
      expect((await f.store.getTask(olderJudge.id))!.title).toBe('Project Authorizer');
      expect((await f.store.getTask(otherJudge.id))!.title).toBe('Our authorized agent');
      expect(await renameAuthorizerTitles(f.store, quiet)).toBeUndefined();
      expect(JSON.parse((await f.store.kvGet(AUTHORIZER_TITLES_MIGRATION_KEY))!).tasks).toHaveLength(2);
    } finally { await f.close(); }
  });

  it('renames an open decide task and the title its call keeps, never a finished one', async () => {
    const f = await fixture(database);
    try {
      const judge = await judgeOf(f);
      const decide = async (title: string, status: string) => {
        const task = await f.store.createTask({ projectId: f.project.id, title, workflow: 'just-do', workflowVersion: '1',
          params: { _avatarRole: 'decide' } } as any);
        await f.store.saveView(task.id, { taskId: task.id, title, workflow: 'just-do', stage: status === 'active' ? 'do' : 'done', status,
          messages: [], actions: [], state: {} } as any);
        await f.store.kvSet(avatarCallKey(task.id), JSON.stringify({ forkTaskId: task.id, avatarId: judge.id, role: 'decide', title,
          prompt: 'Decide', failure: { taskId: 'task_asking', type: 'x', payload: {} }, subject: { kind: 'permission', id: 'perm_1' },
          organizationId: 'org_personal', attempt: 1, computerless: true, at: Date.now() }));
        return task.id;
      };
      const open = await decide('Authorized agent: #12 may use general/apple_id?', 'active');
      const older = await decide('Avatār: #13 may deploy?', 'active');
      const done = await decide('Authorized agent: #14 may pay?', 'done');

      const report = await renameAuthorizerTitles(f.store, quiet);
      expect((await f.store.getTask(open))!.title).toBe('Authorizer: #12 may use general/apple_id?');
      expect((await f.store.getTask(older))!.title).toBe('Authorizer: #13 may deploy?');
      // Finished: its history stays; its call record (settled at the next sweep) may still take the word.
      expect((await f.store.getTask(done))!.title).toBe('Authorized agent: #14 may pay?');
      expect(JSON.parse((await f.store.kvGet(avatarCallKey(open)))!).title).toBe('Authorizer: #12 may use general/apple_id?');
      expect(JSON.parse((await f.store.kvGet(avatarCallKey(older)))!).title).toBe('Authorizer: #13 may deploy?');
      expect(report!.tasks.map((change) => change.taskId).sort()).toEqual([open, older].sort());
      expect(report!.calls.sort()).toEqual([open, older, done].sort());

      // Idempotent: unmarked, a second run finds nothing left to rename.
      await f.store.kvDelete(AUTHORIZER_TITLES_MIGRATION_KEY);
      const again = await renameAuthorizerTitles(f.store, quiet);
      expect(again!.tasks).toEqual([]);
      expect(again!.calls).toEqual([]);
    } finally { await f.close(); }
  });

  it('leaves a judge alone that is finished, and is idempotent before it is marked', async () => {
    const f = await fixture(database);
    try {
      const judge = await judgeOf(f);
      await f.store.setTaskTitle(judge.id, 'Organization authorized agent');
      // A run that failed half-way leaves no mark: running again finds nothing left to do twice.
      await renameAuthorizerTitles(f.store, quiet);
      await f.store.kvDelete(AUTHORIZER_TITLES_MIGRATION_KEY);
      expect((await renameAuthorizerTitles(f.store, quiet))!.tasks).toEqual([]);
      expect((await f.store.getTask(judge.id))!.title).toBe('Organization Authorizer');

      await f.store.kvDelete(AUTHORIZER_TITLES_MIGRATION_KEY);
      await f.store.setTaskTitle(judge.id, 'Project authorized agent');
      await f.store.saveView(judge.id, { taskId: judge.id, title: judge.title, workflow: judge.workflow, stage: 'done', status: 'done',
        messages: [], actions: [], state: {} } as any);
      expect((await renameAuthorizerTitles(f.store, quiet))!.tasks).toEqual([]);
      expect((await f.store.getTask(judge.id))!.title).toBe('Project authorized agent');
    } finally { await f.close(); }
  });

  it('rewrites an autonomy wiki page only while it is tavya\'s text in an old word, word for word', async () => {
    const f = await fixture(database);
    try {
      await judgeOf(f);
      const current = autonomyWikiPage('project', BRAND);
      expect(current).toMatch(/project's Authorizer, which decides/);
      const write = (content: string) => f.api.saveWikiPageResolved(f.owner, 'project', f.project.id, { path: AUTONOMY_WIKI_PATH, content, kind: 'skill' });
      const read = async () => ((await f.api.readWikiResolved(f.owner, 'project', f.project.id, AUTONOMY_WIKI_PATH)) as any).page.content as string;
      const deps = { store: f.store, api: f.api, tokens: f.tokens };

      for (const word of ['authorized agent', 'Avatār'] as const) {
        await f.store.kvDelete(AUTHORIZER_PAGES_MIGRATION_KEY);
        const old = inFormerWord(current, word);
        expect(old).not.toBe(current);
        expect(old).toContain(`project's ${word}, which decides`);
        await write(old);
        expect((await renameAuthorizerWikiPages(deps, { ...quiet, dryRun: true }))!.pages).toEqual([{ scope: 'project', id: f.project.id, path: AUTONOMY_WIKI_PATH }]);
        expect(await read()).toBe(old);
        const lines: string[] = [];
        expect((await renameAuthorizerWikiPages(deps, { log: (line) => lines.push(line) }))!.pages).toHaveLength(1);
        expect(lines[0]).toBe('  • Authorizer words: 1 autonomy wiki page(s) renamed');
        expect(await read()).toBe(current);
        expect(await f.store.kvGet(AUTHORIZER_PAGES_MIGRATION_KEY)).toBeTruthy();
        expect(await renameAuthorizerWikiPages(deps, quiet)).toBeUndefined();
      }

      // Edited by someone: theirs, also when it still has an old word.
      await f.store.kvDelete(AUTHORIZER_PAGES_MIGRATION_KEY);
      const edited = `${inFormerWord(current, 'authorized agent')}\nOur own rule.\n`;
      await write(edited);
      expect((await renameAuthorizerWikiPages(deps, quiet))!.pages).toEqual([]);
      expect(await read()).toBe(edited);
    } finally { await f.close(); }
  });
});
