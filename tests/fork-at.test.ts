import { Pool } from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { AuthorizationService, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { sessionCapabilities } from '../src/auth/app-grants.js';
import { saveTurnEnd } from '../src/agent/fork-at.js';

/** Forking an agent at a message ("Fork from here"): POST /api/tasks/:id/fork-agent
 * with `at`, saved as a draft. Production runs PostgreSQL: these run there too
 * when KARMAX_TEST_POSTGRES_URL points at a disposable database. */
const postgresUrl = process.env.KARMAX_TEST_POSTGRES_URL;
const admin = postgresUrl ? new Pool({ connectionString: postgresUrl }) : undefined;
let backend = 'sqlite';
afterAll(async () => { await admin?.end(); });

const T = 1_790_000_000_000;
const file = (letter: string, name: string) => ({ id: letter.repeat(64), name, mediaType: 'text/plain', bytes: 5 });
const BEFORE = file('a', 'before.txt');
const RESENT = file('b', 'resent.txt');
const AFTER = file('c', 'after.txt');
const IMAGE = { id: 'd'.repeat(64), mediaType: 'image/png' };
const reply = (id: string, ts: number, extra = {}) => ({ id, role: 'agent', text: `${id} said`, ts: T + ts,
  sourceActivity: { turnId: `turn-${id}`, id: `native-${id}`, attempt: 1 }, ...extra });
const TALK = [
  { id: 'm0', role: 'user', text: 'Start.', ts: T, files: [BEFORE] }, reply('a1', 1_000),
  { id: 'u2', role: 'user', text: 'Review this.', ts: T + 2_000, files: [RESENT], images: [IMAGE] }, reply('a3', 3_000),
  { id: 'u4', role: 'user', text: 'Secret later.', ts: T + 4_000, files: [AFTER] }, reply('a5', 5_000),
];

async function fixture(messages: any[] = TALK, view: object = {}) {
  if (backend === 'postgres') await admin!.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  const store = (await Store.create(backend === 'postgres' ? postgresUrl! : ':memory:'));
  (await store.claimPersonalOrganization('owner'));
  const project = (await store.createProject('Work'));
  const authorization = (await AuthorizationService.create(store));
  (await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: projectScope(project.id), profileId: 'maintainer' }));
  const tokens = new TokenAuthority(store);
  const token = (await tokens.mintPrincipal('user:owner', (await sessionCapabilities(authorization, 'owner', undefined,
    { projectId: project.id, organizationId: 'org_personal' })), project.id, undefined, 'org_personal')).token;
  const client = { workflow: { getHandle: () => ({ query: async () => undefined }), start: async () => ({}) } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization });
  for (const each of [BEFORE, RESENT, AFTER, IMAGE]) (await store.grantAttachment(each.id, project.id));
  const task = async (title: string, said: any[], params: Record<string, unknown> = {}, extra: object = {}) => {
    const record = (await store.createTask({ projectId: project.id, title, workflow: 'software-dev', workflowVersion: '1.27.0',
      createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'Start.', ...params } }));
    (await store.saveView(record.id, { taskId: record.id, title, workflow: 'software-dev', stage: 'do', status: 'waiting',
      messages: said, state: {}, actions: [], ...extra } as any));
    (await store.kvSet(`session:${record.id}:do`, 'native-session'));
    return record;
  };
  const source = (await task('Source', messages, {}, view));
  const fork = (at: string, more: object = {}) => api.forkTaskAgent(token, { taskId: source.id, at, draft: true, ...more });
  return { store, api, token, project, source, task, fork };
}
const files = (task: { params: any }) => (task.params.files ?? []).map((each: any) => each.name).sort();

describe.each(['sqlite', ...(postgresUrl ? ['postgres'] : [])])('on %s', (database) => {
beforeEach(() => { backend = database; });

describe('fork at a message', () => {
  it("after an agent's message: a draft with nothing to send yet, and no later attachment", async () => {
    const f = (await fixture());
    const draft = (await f.fork('a3'));
    expect(draft.params).toMatchObject({ draft: true, prompt: '', 'agent:do': { resumeFrom: { taskId: f.source.id, role: 'do', at: 'a3' } } });
    expect(draft.fork).toMatchObject({ after: 'a3' });
    expect(files(draft)).toEqual(['before.txt', 'resent.txt']);
    (await f.store.close());
  });

  it("before a person's message: that message to edit and send again, with its attachments", async () => {
    const f = (await fixture());
    const draft = (await f.fork('u2', { provider: 'codex', effort: 'high' }));
    expect(draft.params).toMatchObject({ prompt: 'Review this.', images: [IMAGE],
      'agent:do': { provider: 'codex', effort: 'high', resumeFrom: { taskId: f.source.id, role: 'do', at: 'u2' } } });
    expect(draft.fork).toMatchObject({ after: 'a1' });
    expect(files(draft)).toEqual(['before.txt', 'resent.txt']);
    expect((await f.fork('u2', { message: 'Something else.' })).params.prompt).toBe('Something else.');
    (await f.store.close());
  });

  it("runs on the agent that turn ran on, which alone can take its session as it is, unless told otherwise", async () => {
    const f = (await fixture());
    (await f.store.kvSet(`sessionmeta:${f.source.id}:do`, JSON.stringify({ provider: 'claude', model: 'claude-opus-5-5', effort: 'high' })));
    (await saveTurnEnd(f.store, f.source.id, 'do', 'turn-a3', { provider: 'codex', model: 'gpt-5.5', effort: 'low',
      session: 'native-session', endedAt: T + 3_000 }));
    const agent = (draft: { params: any }) => { const { resumeFrom: _at, ...rest } = draft.params['agent:do']; return rest; };
    expect(agent(await f.fork('a3'))).toEqual({ provider: 'codex', model: 'gpt-5.5', effort: 'low' });
    // A turn from before its agent was kept: the one its session names.
    expect(agent(await f.fork('u2'))).toEqual({ provider: 'claude', model: 'claude-opus-5-5', effort: 'high' });
    // Another model of the same agent keeps its session; another agent takes none of its settings.
    expect(agent(await f.fork('a3', { effort: 'high' }))).toEqual({ provider: 'codex', model: 'gpt-5.5', effort: 'high' });
    expect(agent(await f.fork('a3', { provider: 'claude' }))).toEqual({ provider: 'claude' });
    (await f.store.close());
  });

  it('says which messages it leaves out to start where a turn ended', async () => {
    const f = (await fixture([TALK[0], TALK[1], TALK[2], { id: 'u3', role: 'user', text: 'And this.', ts: T + 2_500 }, reply('a4', 4_000)]));
    expect((await f.fork('u3')).fork).toMatchObject({ after: 'a1', skipped: ['u2'] });
    (await f.store.close());
  });

  it('refuses a message that is not there, another agent\'s, or to start with nothing to say', async () => {
    const f = (await fixture([...TALK, reply('r6', 6_000, { author: 'agent-1' })], { participants: [{ key: 'do' }, { key: 'agent-1' }] }));
    await expect(f.fork('gone')).rejects.toThrow(/no message gone/);
    await expect(f.fork('r6')).rejects.toThrow(/fork agent-1 at it/);
    await expect(f.fork('a3', { draft: false })).rejects.toThrow(/needs a message/);
    expect((await f.fork('r6', { role: 'agent-1' })).params['agent:do'])
      .toMatchObject({ resumeFrom: { taskId: f.source.id, role: 'agent-1', at: 'r6' } });
    // The same pointer set on a task directly is checked the same way.
    await expect(f.api.createTask(f.token, { projectId: f.project.id, title: 'x', workflow: 'software-dev', draft: true,
      params: { prompt: 'x', 'agent:do': { resumeFrom: { taskId: f.source.id, role: 'do', at: 'm0' } } } } as any))
      .rejects.toThrow(/start a new task instead/);
    (await f.store.close());
  });

  it("before the first message: a new task, or, in a fork, what that fork began with", async () => {
    const f = (await fixture());
    expect(((await f.fork('m0')).params['agent:do'] as any)?.resumeFrom).toBeUndefined();

    // A whole fork made after a3: before its own first message its agent was
    // the source as of then, not as the source is now.
    const child = (await f.task('Child', [{ id: 'm0', role: 'user', text: 'Go on.', ts: T + 3_600 }, reply('a1', 3_700)],
      { 'agent:do': { resumeFrom: { taskId: f.source.id, role: 'do' } } }));
    (await f.store.appendEvent({ type: 'session.forked', taskId: child.id, ts: T + 3_500,
      payload: { from: { taskId: f.source.id }, role: 'do', native: true } }));
    const draft = (await f.api.forkTaskAgent(f.token, { taskId: child.id, at: 'm0', draft: true }));
    expect(draft.params).toMatchObject({ prompt: 'Go on.', 'agent:do': { resumeFrom: { taskId: f.source.id, role: 'do', at: 'a3' } } });
    expect(files(draft)).toEqual(['before.txt', 'resent.txt']);

    // A fork made at a message keeps that message.
    const pointed = (await f.task('Pointed', [{ id: 'm0', role: 'user', text: 'Again.', ts: T + 9_000 }],
      { 'agent:do': { resumeFrom: { taskId: f.source.id, role: 'do', at: 'u2' } } }));
    expect((await f.api.forkTaskAgent(f.token, { taskId: pointed.id, at: 'm0', draft: true })).params['agent:do'])
      .toMatchObject({ resumeFrom: { taskId: f.source.id, role: 'do', at: 'u2' } });
    (await f.store.close());
  });

  it("shows the fork its source's conversation only up to the message, whenever it is made", async () => {
    const f = (await fixture());
    const draft = (await f.fork('u2'));
    const history = (await f.api.taskForkHistory(f.token, draft.id));
    expect(history.map((segment) => [segment.taskId, segment.messages.map((message) => message.id)]))
      .toEqual([[f.source.id, ['m0', 'a1']]]);
    (await f.store.close());
  });
});

describe('the files a fork at a message starts from', () => {
  const sha = '1'.repeat(40);
  async function withWorld(landed = false) {
    const f = (await fixture(TALK, landed ? { stage: 'done', status: 'done', targetBranch: 'main' } : {}));
    (await f.store.registerWorld({ id: f.source.id, kind: 'worktree', root: '/w', branch: 'tavya/source', base: 'main', target: 'main',
      repos: [{ name: 'a', repo: '/repos/a', root: '/w', branch: 'tavya/source', base: 'main' }] } as any, f.project.id));
    for (const [i, id] of ['a1', 'a3', 'a5'].entries()) {
      (await f.store.appendEvent({ type: 'turn.prompt', taskId: f.source.id, ts: T + 500 + i * 2_000, payload: { role: 'do' } }));
      (await saveTurnEnd(f.store, f.source.id, 'do', `turn-${id}`, { provider: 'claude', session: 'native-session', point: `end-${id}`,
        endedAt: T + 900 + i * 2_000, ...(id === 'a1' ? { commits: [{ source: '/repos/a', name: 'a', sha }] } : {}) }));
    }
    const checkpoint = (id: string, ts: number) => f.store.saveWorldCheckpoint({ id, worldId: f.source.id, generation: 1,
      projectId: f.project.id, runnerPoolId: 'local', environmentDigest: 'x', repos: [], createdAt: T + ts } as any);
    return { ...f, checkpoint };
  }

  it('takes and keeps the checkpoint of that turn, until the draft forks elsewhere', async () => {
    const f = (await withWorld());
    (await f.checkpoint('cp-a3', 3_200));
    (await f.checkpoint('cp-a5', 5_200));
    const draft = (await f.fork('a3'));
    expect(draft.fork?.files).toEqual({ kind: 'checkpoint', checkpointId: 'cp-a3', at: T + 3_200, exact: true });
    expect(draft.params).toMatchObject({ base: 'tavya/source', target: 'main' });
    expect(await f.store.kvGet(`fork-checkpoint:${draft.id}`)).toBe('cp-a3');
    // Pruning the source's older checkpoints leaves the one this draft starts from.
    for (const ts of [6_000, 7_000, 8_000]) (await f.checkpoint(`cp-${ts}`, ts));
    (await f.store.pruneWorldCheckpoints(f.source.id));
    expect((await f.store.worldCheckpoints(f.source.id)).map((each) => each.id)).toContain('cp-a3');
    (await f.store.close());
  });

  it("takes the turn's commits, else the first later checkpoint and says so", async () => {
    const f = (await withWorld());
    (await f.checkpoint('cp-a5', 5_200));
    expect((await f.fork('a1')).fork?.files).toEqual({ kind: 'commits', at: T + 900, exact: true, commits: [{ source: '/repos/a', name: 'a', sha }] });
    const later = (await f.fork('a3'));
    expect(later.fork?.files).toEqual({ kind: 'checkpoint', checkpointId: 'cp-a5', at: T + 5_200, exact: false });
    expect(await f.store.kvGet(`fork-checkpoint:${later.id}`)).toBe('cp-a5');
    (await f.store.close());
  });

  it('a new attempt at a message holds exactly the cut session and the files of that point', async () => {
    const f = (await withWorld());
    (await f.checkpoint('cp-a3', 3_200));
    (await f.checkpoint('cp-a5', 5_200));
    // The source attempt's own settings: a max price nobody is recorded as
    // choosing stays behind (pramana #231), the rest comes along.
    (await f.store.updateTaskParams(f.source.id, { ...f.source.params, base: 'main', wikiContext: ['[[proj:design]]'],
      computer: { cpu: 4, memoryMb: 8192, maxPriceMicrosPerHour: 357_000 } }));
    const made = (await f.fork('a3', { attempt: true }));
    const attempt = (await f.store.getTask(made.id))!;
    expect(attempt).toMatchObject({ intentId: f.source.intentId, attemptNumber: 2, title: 'Source' });
    expect(attempt.params).toMatchObject({ draft: true, prompt: '', base: 'tavya/source', target: 'main', wikiContext: ['[[proj:design]]'],
      computer: { cpu: 4, memoryMb: 8192 }, 'agent:do': { resumeFrom: { taskId: f.source.id, role: 'do', at: 'a3' } },
      _forkWorld: { taskId: f.source.id, point: { role: 'do', at: 'a3' }, files: { kind: 'checkpoint', checkpointId: 'cp-a3', exact: true } } });
    expect((attempt.params.computer as any).maxPriceMicrosPerHour).toBeUndefined();
    expect(files(attempt)).toEqual(['before.txt', 'resent.txt']);
    expect(made.fork).toEqual({ after: 'a3', files: { kind: 'checkpoint', checkpointId: 'cp-a3', at: T + 3_200, exact: true } });
    expect(await f.store.kvGet(`fork-checkpoint:${attempt.id}`)).toBe('cp-a3');
    // Its conversation is its source's only up to there.
    expect((await f.api.taskForkHistory(f.token, attempt.id)).map((segment) => segment.messages.map((message) => message.id)))
      .toEqual([['m0', 'a1', 'u2', 'a3']]);
    expect((await f.store.attemptGroup(f.source.id))!.attempts.map((each) => each.id)).toEqual([f.source.id, attempt.id]);

    // At someone's message: that message to edit and send again, with what was attached to it.
    const again = (await f.fork('u2', { attempt: true }));
    expect(again).toMatchObject({ attemptNumber: 3, params: { prompt: 'Review this.', images: [IMAGE],
      'agent:do': { resumeFrom: { taskId: f.source.id, role: 'do', at: 'u2' } }, _forkWorld: { point: { at: 'u2' } } } });
    expect(files(again)).toEqual(['before.txt', 'resent.txt']);
    expect(again.fork).toMatchObject({ after: 'a1', files: { kind: 'commits', exact: true } });

    // It keeps the task's title and grants, and there is no attempt once one entered Merge.
    await expect(f.fork('a3', { attempt: true, title: 'Other' })).rejects.toThrow(/keeps its task’s title/);
    await expect(f.fork('a3', { attempt: true, reauthorize: true })).rejects.toThrow(/keeps its task’s title and grants/);
    (await f.store.claimAttempt(f.source.id));
    await expect(f.fork('a3', { attempt: true })).rejects.toThrow(/after an attempt enters Merge/);
    (await f.store.close());
  });

  it('a new attempt at a message never carries its task\'s max price, whoever set it', async () => {
    const f = (await withWorld());
    const price = { cpu: 8, memoryMb: 8192, maxPriceMicrosPerHour: 357_000 };
    // Nobody chose it (a quote saved or a resize re-priced it, pramana #231): left behind.
    (await f.store.updateTaskParams(f.source.id, { ...f.source.params, computer: price }));
    expect((await f.fork('a3', { attempt: true })).params.computer).toEqual({ cpu: 8, memoryMb: 8192 });
    // A person set it on the task: a limit on that task, not on a copy (owner, 2026-12-18).
    const by = { by: 'user:owner', label: 'Ann' };
    (await f.store.updateTaskParams(f.source.id, { ...f.source.params, computer: price, _maxPriceBy: by }));
    const copy = (await f.fork('a3', { attempt: true })).params;
    expect(copy.computer).toEqual({ cpu: 8, memoryMb: 8192 });
    expect(copy._maxPriceBy).toBeUndefined();
    (await f.store.close());
  });

  it('a new attempt started at once needs something to say, and is queued', async () => {
    const f = (await withWorld());
    await expect(f.fork('a3', { attempt: true, draft: false })).rejects.toThrow(/needs a message/);
    const queued: string[] = [];
    const queueTask = f.api.queueTask.bind(f.api);
    f.api.queueTask = (async (token: string, id: string) => { queued.push(id); return queueTask(token, id); }) as any;
    const started = (await f.fork('a3', { attempt: true, draft: false, message: 'Try it the other way.' }));
    expect(queued).toEqual([started.id]);
    expect(started).toMatchObject({ intentId: f.source.intentId, params: { prompt: 'Try it the other way.',
      'agent:do': { resumeFrom: { at: 'a3' } } } });
    expect(started.params.draft).toBeFalsy();
    (await f.store.close());
  });

  it('never calls a landed branch the files of an earlier point', async () => {
    const f = (await withWorld(true));
    expect((await f.fork('a5')).fork?.files).toEqual({ kind: 'now', exact: false });
    expect((await f.fork('a1')).fork?.files).toMatchObject({ kind: 'commits', exact: true });
    (await f.store.close());
  });
});
});
