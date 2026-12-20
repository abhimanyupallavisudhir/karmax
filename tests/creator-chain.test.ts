import { describe, expect, it } from 'vitest';
import { AuthorizationService, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { makeChildActivities } from '../src/activities/children.js';
import { CREATOR_CHAIN_MAX, creatorChain } from '../src/domain/creator-chain.js';
import type { TaskRecord, TaskView } from '../src/domain/types.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * #1610 (2026-12-19): the CEO's agent created #1600, whose agent created
 * #1607, whose agent created #1610. #1610's question named no one, and its
 * default route — "the creator" — looked only one task up: #1607 had ended, so
 * it went straight to the owner and waited 8 h, while the CEO's agent worked.
 *
 * - A task an agent creates that names no Responder inherits the Responder its
 *   creating task set itself, fixed at creation and shown with where it came
 *   from (`_responderFrom`) — unless the creating agent could not set it up
 *   itself, when its questions go up the creator chain instead.
 * - Its questions go to the nearest agent still working up the chain of tasks
 *   that created it (creatorAgent with `chain`), and move only upward.
 * - A message from any task above it answers its questions.
 */
describe.each(storeBackends)('the creator chain ($name)', ({ open }) => {
  async function fixture() {
    const store = await open();
    const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
    const project = await store.createProject('Site', {}, organization.id);
    const secret = await store.createProject('Secret', {}, organization.id);
    const authorization = await AuthorizationService.create(store);
    await authorization.bootstrapOrganizationOwner('system:test', 'owner', organization.id);
    await store.setOrganizationMembership(organization.id, 'dev', 'member');
    await authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(project.id), profileId: 'developer' });
    const tokens = new TokenAuthority(store);
    const client = { workflow: {
      getHandle: () => ({ executeUpdate: async () => undefined, query: async () => { throw new Error('no live query'); },
        describe: async () => ({ runId: 'run', status: { name: 'RUNNING' } }), signal: async () => undefined }),
      start: async () => ({}),
    } } as any;
    const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization });
    const view = (taskId: string, stage = 'do', status = 'active', extra: Partial<TaskView> = {}) => store.saveView(taskId, { taskId, title: 'T',
      workflow: 'software-dev', stage, status, messages: [], actions: [], state: {}, updatedAt: 1, ...extra } as unknown as TaskView);
    const task = (title: string, createdBy: TaskRecord['createdBy'], params: Record<string, unknown> = {}, projectId = project.id) =>
      store.createTask({ projectId, title, workflow: 'software-dev', workflowVersion: '1.30.0', createdBy, params: { prompt: 'work', ...params } });
    const by = (t: TaskRecord) => ({ kind: 'task-agent' as const, taskId: t.id, role: 'do' as const });
    /** A → B → C: the CEO (a person's task), the task its agent made, and the one that task's agent made. */
    const chain = async () => {
      const a = await task('CEO', { kind: 'user', userId: 'dev' });
      const b = await task('Mirror cache', by(a));
      const c = await task('Measure the cache', by(b));
      return { a, b, c };
    };
    const held = await authorization.capabilities('user:dev', project.id, organization.id);
    const agentOf = async (t: TaskRecord) => (await tokens.mint({ taskId: t.id, profileId: 'do', role: 'do', participant: 'do',
      principal: `task-agent:${t.id}:do`, projectId: project.id, organizationId: organization.id, ceiling: held, grantorCaps: held })).token;
    const human = async () => (await tokens.mintPrincipal('user:dev', held, project.id, undefined, organization.id)).token;
    return { store, project, secret, api, view, task, by, chain, agentOf, human, children: makeChildActivities(store) };
  }

  describe('who answers a question on the default route', () => {
    it('B ended, A working: the CEO above it, told which ended task lies between', async () => {
      const f = await fixture();
      const { a, b, c } = await f.chain();
      await f.view(a.id);
      await f.view(b.id, 'done', 'done');
      const asked = await f.children.creatorAgent(c.id, { chain: true });
      expect(asked).toMatchObject({ taskId: a.id, role: 'do', live: true });
      expect(asked!.via).toHaveLength(1);
      expect(asked!.via![0]).toBe(`Task #${b.num}`);
      // Before ASK_CREATOR_CHAIN (a run that asked before this release): its creating task only, as before.
      expect(await f.children.creatorAgent(c.id)).toMatchObject({ taskId: b.id, live: false });
    });

    it('B and A ended: nobody works above it, so people are asked', async () => {
      const f = await fixture();
      const { a, b, c } = await f.chain();
      await f.view(a.id, 'done', 'done');
      await f.view(b.id, 'cancelled', 'cancelled');
      expect(await f.children.creatorAgent(c.id, { chain: true })).toMatchObject({ taskId: b.id, live: false });
    });

    it('all ended, and a task never run, count alike; a person-created task has no agent above it', async () => {
      const f = await fixture();
      const { a, b, c } = await f.chain();
      // Neither ever ran: no view.
      expect((await f.children.creatorAgent(c.id, { chain: true }))?.live).toBe(false);
      expect(await f.children.creatorAgent(a.id, { chain: true })).toBeUndefined();
      void b;
    });

    it('B working: B, the nearest, not the CEO; in Review or stopped on a failed turn as before', async () => {
      const f = await fixture();
      const { a, b, c } = await f.chain();
      await f.view(a.id);
      await f.view(b.id);
      expect(await f.children.creatorAgent(c.id, { chain: true })).toMatchObject({ taskId: b.id, live: true });
      expect((await f.children.creatorAgent(c.id, { chain: true }))!.via).toBeUndefined();
      await f.view(b.id, 'review', 'waiting');
      expect((await f.children.creatorAgent(c.id, { chain: true }))!.taskId).toBe(a.id);
      await f.view(b.id, 'do', 'blocked');
      expect((await f.children.creatorAgent(c.id, { chain: true }))!.taskId).toBe(b.id);
    });

    it('moves only upward: the agent asked while it works, else the next above it, never one below', async () => {
      const f = await fixture();
      const { a, b, c } = await f.chain();
      await f.view(a.id);
      await f.view(b.id, 'done', 'done');
      // Asked A; B comes back to work meanwhile: A is still the one asked.
      await f.view(b.id);
      expect(await f.children.creatorAgent(c.id, { chain: true, asked: a.id })).toMatchObject({ taskId: a.id, live: true });
      // Asked B; B stops: A.
      await f.view(b.id, 'done', 'done');
      expect(await f.children.creatorAgent(c.id, { chain: true, asked: b.id })).toMatchObject({ taskId: a.id, live: true });
      // Asked A; A stops: nobody above — people.
      await f.view(a.id, 'done', 'done');
      expect((await f.children.creatorAgent(c.id, { chain: true, asked: a.id }))!.live).toBe(false);
    });

    it('a chain is bounded: a loop ends it, and so does its length', async () => {
      const f = await fixture();
      const x = await f.task('X', { kind: 'user', userId: 'dev' });
      const y = await f.task('Y', f.by(x));
      // X claims Y created it: a loop (data never written so, but never followed for ever).
      await f.store.db.prepare('UPDATE tasks SET createdBy=? WHERE id=?').run(JSON.stringify(f.by(y)), x.id);
      expect((await creatorChain(await f.store.getTask(y.id) as TaskRecord, (id) => f.store.getTask(id))).map((t) => t.id)).toEqual([x.id]);
      let top = await f.task('Root', { kind: 'user', userId: 'dev' });
      const tops = [top];
      for (let i = 0; i < CREATOR_CHAIN_MAX + 3; i++) { top = await f.task(`T${i}`, f.by(top)); tops.push(top); }
      expect(await creatorChain(top, (id) => f.store.getTask(id))).toHaveLength(CREATOR_CHAIN_MAX);
    });
  });

  describe('the Responder of a task an agent creates', () => {
    it('is the one its creating task set itself, fixed at creation, with where it came from', async () => {
      const f = await fixture();
      const responder = { kind: 'human', audience: ['user:dev'] };
      const creator = await f.task('Creator', { kind: 'user', userId: 'dev' }, { responder });
      await f.view(creator.id);
      const task = await f.api.createTask(await f.agentOf(creator), { projectId: f.project.id, prompt: 'follow up' });
      expect(task.params.responder).toEqual(responder);
      expect(task.params._responderFrom).toBe(creator.id);
      // Fixed: a later change of the creator's does not reach it.
      await f.store.patchTaskParams(creator.id, { responder: { kind: 'human', audience: ['@owners'] } });
      expect((await f.store.getTask(task.id))!.params.responder).toEqual(responder);
    });

    it('an agent Responder too, and down the chain: each task copies its creating task\'s', async () => {
      const f = await fixture();
      const ceo = await f.task('CEO', { kind: 'user', userId: 'dev' });
      const responder = { kind: 'agent', provider: 'claude', model: 'claude-opus-5-5', resumeFrom: { taskId: ceo.id, role: 'do' } };
      const b = await f.task('B', f.by(ceo), { responder });
      const c = await f.api.createTask(await f.agentOf(b), { projectId: f.project.id, prompt: 'next' });
      expect(c.params.responder).toEqual(responder);
      const d = await f.api.createTask(await f.agentOf((await f.store.getTask(c.id))!), { projectId: f.project.id, prompt: 'after' });
      expect(d.params.responder).toEqual(responder);
      expect(d.params._responderFrom).toBe(c.id);
    });

    it('is not copied when the creating agent could not set it up itself: its questions go up the creator chain', async () => {
      const f = await fixture();
      // The creator's Responder resumes a conversation in a project its agent may not read.
      const hidden = await f.task('Private', { kind: 'user', userId: 'owner' }, {}, f.secret.id);
      const creator = await f.task('Creator', { kind: 'user', userId: 'dev' },
        { responder: { kind: 'agent', provider: 'claude', model: 'claude-opus-5-5', resumeFrom: { taskId: hidden.id, role: 'do' } } });
      await f.view(creator.id);
      const task = await f.api.createTask(await f.agentOf(creator), { projectId: f.project.id, prompt: 'follow up' });
      expect(task.params.responder).toBeUndefined();
      expect(task.params._responderFrom).toBeUndefined();
      // So "the creator" answers: the agent above it that works.
      expect(await f.children.creatorAgent(task.id, { chain: true })).toMatchObject({ taskId: creator.id, live: true });
    });

    it('is not copied from Task defaults, nor over one the agent names, nor for a person\'s task', async () => {
      const f = await fixture();
      await f.store.setSettings(f.project.id, 'software-dev', { responder: { kind: 'human', audience: ['@maintainers'] } });
      const plain = await f.task('Creator', { kind: 'user', userId: 'dev' });
      const child = await f.api.createTask(await f.agentOf(plain), { projectId: f.project.id, prompt: 'x' });
      expect(child.params.responder).toBeUndefined();
      expect(child.params._responderFrom).toBeUndefined();
      const withOne = await f.task('With one', { kind: 'user', userId: 'dev' }, { responder: { kind: 'human', audience: ['user:dev'] } });
      const own = { kind: 'human', audience: ['@owners'] };
      const named = await f.api.createTask(await f.agentOf(withOne), { projectId: f.project.id, prompt: 'x', params: { responder: own } });
      expect(named.params.responder).toEqual(own);
      expect(named.params._responderFrom).toBeUndefined();
      // A person's task: unchanged, its Responder its own or Task defaults', and @creator that person.
      const person = await f.api.createTask(await f.human(), { projectId: f.project.id, prompt: 'x' });
      expect(person.params.responder).toBeUndefined();
      expect(person.params._responderFrom).toBeUndefined();
      expect(person.createdBy).toEqual({ kind: 'user', userId: 'dev' });
      expect(await f.children.creatorAgent(person.id, { chain: true })).toBeUndefined();
      // Nobody sets where it came from by hand.
      const forged = await f.api.createTask(await f.human(), { projectId: f.project.id, prompt: 'x', params: { _responderFrom: withOne.id } });
      expect(forged.params._responderFrom).toBeUndefined();
    });
  });

  it('a message from any task above it answers its question; one from a task it made does not', async () => {
    const f = await fixture();
    const { a, b, c } = await f.chain();
    await f.view(a.id);
    await f.view(b.id, 'done', 'done');
    const other = await f.task('Its own sub-work', f.by(c));
    const now = Date.now();
    const question = { id: 'q1', role: 'agent', text: 'Raise the 32-mirror limit?', ts: now, asks: true };
    const asked = { messages: [question], waitingFor: { kind: 'parent', reviewerTask: a.id, detail: question.text } };
    const open = async (answer?: Record<string, unknown>) => {
      await f.view(c.id, 'do', 'waiting', { ...asked, messages: answer ? [question, answer] : [question] } as never);
      const list = await f.api.listTodos(await f.human(), c.id);
      return list.items.filter((item: any) => item.kind === 'question' && !item.done).length;
    };
    expect(await open()).toBe(1);
    expect(await open({ id: 'm1', role: 'user', author: `task:${other.id}`, text: 'FYI: done', ts: now + 1 })).toBe(1);
    expect(await open({ id: 'm2', role: 'user', author: `task:${a.id}`, text: 'Yes, raise it to 64.', ts: now + 2 })).toBe(0);
  });
});
