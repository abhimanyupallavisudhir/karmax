import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { Store } from '../src/store/db.js';
import { AttentionLedger, attentionReport, personWait } from '../src/platform/attention.js';
import { askSignature, failureCause, parseJudgment, sameAsk, saysAgentWasWrong } from '../src/domain/attention.js';
import { touchesBetween } from '../src/store/attention.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import { lifecycleEventPayload } from '../src/domain/view-publication.js';

// People's attention (wiki features/attention): every time a person had to act
// for work to go on is one touch, projected from the events as they are
// written and backfilled from the same events. SQLite always; PostgreSQL too
// when KARMAX_TEST_POSTGRES_URL points at a disposable database.
const postgresUrl = process.env.KARMAX_TEST_POSTGRES_URL;
const admin = postgresUrl ? new Pool({ connectionString: postgresUrl }) : undefined;
const BACKENDS = ['sqlite', ...(postgresUrl ? ['postgres'] : [])];
let backend = 'sqlite';
afterAll(async () => { await admin?.end(); });

const DAY = 86_400_000;
const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 3, 12);
const OWNER = 'user:owner';
const DEV = 'user:dev';

async function seed() {
  if (backend === 'postgres') await admin!.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  const store = await Store.create(backend === 'postgres' ? postgresUrl! : ':memory:', { hosted: true });
  const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' } as any);
  const web = await store.createProject('Web', {}, organization.id);
  const api = await store.createProject('Backend', {}, organization.id);
  let clock = NOW - 10 * DAY;
  const at = (ms: number) => { clock = ms; return ms; };
  const task = (projectId: string, title: string, params: Record<string, unknown> = {}) => store.createTask({ projectId, title,
    workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: title, ...params } as any });
  const event = (taskId: string, type: string, payload: Record<string, unknown>, ts = clock) => store.appendEvent({ taskId, type, ts, payload });
  const view = (taskId: string, view: Record<string, unknown>, ts = clock) => event(taskId, 'view.updated', {
    stage: 'do', status: 'active', waitingFor: null, waitingDetail: null, ...view }, ts);
  const ask = (taskId: string, detail: string, ts = clock) => view(taskId, { status: 'waiting', waitingFor: 'human', waitingDetail: detail }, ts);
  const say = (taskId: string, author: string, text: string, ts = clock) => event(taskId, 'conversation.message', {
    role: 'do', message: { id: `u${ts}`, role: 'user', text, ts, author, authorLabel: 'Someone' } }, ts);
  const ledger = new AttentionLedger(store, { now: () => NOW });
  const touches = async () => (await touchesBetween(store.db, organization.id, 0, Number.MAX_SAFE_INTEGER))
    .sort((a, b) => a.answeredAt - b.answeredAt);
  return { store, organization, web, api, task, event, view, ask, say, at, ledger, touches };
}

describe('attention vocabulary', () => {
  it('knows a re-asked question when its words barely changed', () => {
    const first = askSignature('**Fix the iOS profiles.** Who does the portal step? Then may the agent rebuild the profiles and re-run Mobile (run 45)?');
    const again = askSignature('Still waiting: **Fix the iOS profiles.** Who does the portal step? Then may the agent rebuild the profiles and re-run Mobile (run 46)?');
    expect(sameAsk(first, again)).toBe(true);
    expect(sameAsk(first, askSignature('Which database should the analytics service use, Postgres or SQLite?'))).toBe(false);
  });

  it('reads corrections narrowly, and failures by their class', () => {
    expect(saysAgentWasWrong("That's not what I asked: you forgot the tests")).toBe(true);
    expect(saysAgentWasWrong('It still doesn’t work on mobile'.replace('’', "'"))).toBe(true);
    expect(saysAgentWasWrong('Also add a dark mode, please')).toBe(false);
    expect(failureCause('Sandbox is probably not running anymore').cause).toBe('crash');
    expect(failureCause('Out of compute: the month’s credit is spent').cause).toBe('money');
    expect(failureCause('Claude usage limit reached; resets at 5pm').cause).toBe('out-of-quota');
    expect(failureCause('TypeError: cannot read properties of undefined').cause).toBe('task-failed');
  });

  it('caps a model’s word below a rule’s, and ignores what it was not asked', () => {
    const judgments = parseJudgment('1 could-find-out 0.9\n2 taste 0.4\n3 nonsense 0.9\n9 decision 1', 3);
    expect(judgments[0]).toEqual({ cause: 'could-find-out', confidence: 0.75, judgedBy: 'model' });
    expect(judgments[1]).toEqual({ cause: 'taste', confidence: 0.4, judgedBy: 'model' });
    expect(judgments[2]).toBeUndefined();
  });

  it('records why people are asked, and what stopped a task, in the lifecycle event', () => {
    expect(lifecycleEventPayload({ stage: 'merge', status: 'waiting', waitingFor: { kind: 'human', reason: 'ci', detail: 'CI failed' } } as any))
      .toMatchObject({ waitingReason: 'ci' });
    expect(lifecycleEventPayload({ stage: 'do', status: 'failed', error: 'boom', waitingFor: undefined } as any)).toMatchObject({ error: 'boom' });
    // Nothing new to say: the payload is as before (an unchanged view writes no event).
    expect(lifecycleEventPayload({ stage: 'do', status: 'active', error: 'old', waitingFor: undefined } as any)).not.toHaveProperty('error');
    expect(personWait({ stage: 'merge', status: 'waiting', waitingFor: 'human', waitingReason: 'ci', waitingDetail: 'x' }, 1)?.kind).toBe('ci');
  });
});

describe.each(BACKENDS)('%s', (name) => {
  beforeEach(() => { backend = name; });

  describe('touches', () => {
    it('records an answered question: who, when asked, when answered', async () => {
      const f = await seed();
      const t = await f.task(f.web.id, 'Pick a database');
      await f.view(t.id, {}, f.at(NOW - 5 * DAY));
      await f.ask(t.id, 'Which database should the analytics service use, Postgres or SQLite?', f.at(NOW - 5 * DAY + MIN));
      await f.say(t.id, OWNER, 'Postgres', f.at(NOW - 5 * DAY + 61 * MIN));
      await f.view(t.id, {}, f.at(NOW - 5 * DAY + 62 * MIN));
      const result = await f.ledger.project();
      expect(result.caughtUp).toBe(true);
      const [touch, ...rest] = await f.touches();
      expect(rest).toEqual([]);
      expect(touch).toMatchObject({ kind: 'question', action: 'answer', userId: OWNER, taskId: t.id, projectId: f.web.id,
        raisedAt: NOW - 5 * DAY + MIN, answeredAt: NOW - 5 * DAY + 61 * MIN, cause: 'unclassified', verdict: 'unsure', judgedBy: 'none' });
      expect(touch!.detail).toMatch(/^Which database/);
      // Projecting again (a second pass, a second process) writes nothing new.
      await f.store.kvDelete('attention:cursor');
      await f.ledger.project();
      expect(await f.touches()).toHaveLength(1);
      await f.store.close();
    });

    it("counts only a person's answer: a message from the task it reports to answers nothing (#1494)", async () => {
      const f = await seed();
      const t = await f.task(f.web.id, 'Verify the Google account');
      await f.view(t.id, {}, f.at(NOW - DAY));
      await f.ask(t.id, 'Google has just texted a 6-digit code. Reply with it now.', f.at(NOW - DAY + MIN));
      // The CEO's note about a port clash wakes the task mid-ask: not an answer.
      await f.say(t.id, 'task:task_ceo', 'Port 9222 is taken by #1492: use 9223.', f.at(NOW - DAY + 2 * MIN));
      await f.ledger.project();
      expect(await f.touches()).toEqual([]);
      await f.say(t.id, OWNER, '482913', f.at(NOW - DAY + 10 * MIN));
      await f.ledger.project();
      expect(await f.touches()).toEqual([expect.objectContaining({ kind: 'question', userId: OWNER, raisedAt: NOW - DAY + MIN, answeredAt: NOW - DAY + 10 * MIN })]);
    });

    it('counts a question re-asked unanswered as one touch from its first ask; one asked again after an answer is avoidable (#1190)', async () => {
      const f = await seed();
      const t = await f.task(f.web.id, 'Ship iOS');
      const form = (n: number) => `**Fix the iOS profiles.** Who does the portal step? Then may the agent rebuild the profiles and re-run Mobile (run ${n})?`;
      const start = NOW - 3 * DAY;
      // Three timed asks of the same form, each running out unanswered.
      for (const [i, minutes] of [[0, 0], [1, 45], [2, 105]] as const) {
        await f.ask(t.id, form(45 + i), f.at(start + minutes * MIN));
        await f.view(t.id, { status: 'waiting', waitingFor: 'timer' }, f.at(start + (minutes + 44) * MIN));
      }
      await f.ask(t.id, form(48), f.at(start + 300 * MIN));
      await f.say(t.id, OWNER, '- Who does the portal step?: me', f.at(start + 400 * MIN));
      await f.view(t.id, {}, f.at(start + 401 * MIN));
      // …and asked once more after it was answered.
      await f.ask(t.id, form(49), f.at(start + 500 * MIN));
      await f.say(t.id, OWNER, 'I answered this already', f.at(start + 520 * MIN));
      await f.ledger.project();
      const touches = await f.touches();
      expect(touches.map((t) => [t.kind, t.cause, t.raisedAt])).toEqual([
        ['question', 'unclassified', start],
        ['question', 'asked-again', start + 500 * MIN],
      ]);
      expect(touches[1]!.verdict).toBe('avoidable');
      await f.store.close();
    });

    it('counts a request a person decided, never one an Authorizer decided; the same approval again could be a policy', async () => {
      const f = await seed();
      const a = await f.task(f.web.id, 'Release');
      const b = await f.task(f.web.id, 'Release again');
      const c = await f.task(f.web.id, 'Release with an Authorizer');
      const request = (taskId: string, id: string, extra: Record<string, unknown> = {}, ts?: number) => f.event(taskId, 'permission.approval-requested',
        { requestId: id, ask: 'Let its agent operate GitHub Actions?', capabilities: ['github:actions:write'], recipients: ['owner'], ...extra }, ts);
      const resolve = (taskId: string, id: string, by: string, ts?: number) => f.event(taskId, 'permission.approval-resolved',
        { requestId: id, capabilities: ['github:actions:write'], action: 'approve', resolvedBy: by, resumed: true }, ts);
      await request(a.id, 'preq_1', {}, f.at(NOW - 4 * DAY));
      await resolve(a.id, 'preq_1', OWNER, f.at(NOW - 4 * DAY + 10 * MIN));
      await request(b.id, 'preq_2', {}, f.at(NOW - 3 * DAY));
      await resolve(b.id, 'preq_2', OWNER, f.at(NOW - 3 * DAY + 20 * MIN));
      // Decided by an Authorizer: nobody stepped in.
      await request(c.id, 'preq_3', { avatarRecipients: ['task_avatar'] }, f.at(NOW - 2 * DAY));
      await resolve(c.id, 'preq_3', 'avatar:task_avatar', f.at(NOW - 2 * DAY + MIN));
      // Offered to an Authorizer, decided by a person anyway.
      await request(c.id, 'preq_4', { avatarRecipients: ['task_avatar'], capabilities: ['task:create'] }, f.at(NOW - DAY));
      await resolve(c.id, 'preq_4', DEV, f.at(NOW - DAY + 2 * MIN));
      await f.ledger.project();
      expect((await f.touches()).map((t) => [t.taskId, t.kind, t.action, t.userId, t.cause, t.verdict])).toEqual([
        [a.id, 'approval', 'approve', OWNER, 'access', 'necessary'],
        [b.id, 'approval', 'approve', OWNER, 'approved-before', 'avoidable'],
        [c.id, 'approval', 'approve', DEV, 'avatar-could', 'avoidable'],
      ]);
      expect((await f.touches())[0]).toMatchObject({ raisedAt: NOW - 4 * DAY, answeredAt: NOW - 4 * DAY + 10 * MIN, id: 'req:preq_1' });
      await f.store.close();
    });

    it('reads who decided a vault request from its record when the event does not say', async () => {
      const f = await seed();
      const t = await f.task(f.web.id, 'Check notarization');
      const vault = new VaultItems(f.store, undefined, undefined, f.organization.id);
      const item = await vault.save({ type: 'login', label: 'App Store key', domains: ['apple.com'], policy: { use: 'ask', reveal: 'ask' } });
      const raised = await vault.request({ taskId: t.id, caps: [`use-credential:item:${item.id}`], itemId: item.id, why: 'Sign a JWT' });
      expect(raised.requestId).toBeTruthy();
      await f.event(t.id, 'credential.approval-requested', { requestId: raised.requestId, itemId: item.id, mode: 'use', why: 'Sign a JWT' }, f.at(NOW - DAY));
      await vault.resolve(raised.requestId!, { action: 'task', by: OWNER });
      await f.event(t.id, 'credential.approval-resolved', { requestId: raised.requestId, itemId: item.id, action: 'task', resumed: true }, f.at(NOW - DAY + 5 * MIN));
      await f.ledger.project();
      const [touch] = await f.touches();
      expect(touch).toMatchObject({ kind: 'approval', action: 'approve', userId: OWNER, cause: 'access' });
      await f.store.close();
    });

    it('folds a person’s Confirm into one Review touch, skips an agent’s, and blames an agent reviewer that did not decide (#1121)', async () => {
      const f = await seed();
      const plain = await f.task(f.web.id, 'Plain review');
      const reviewed = await f.task(f.web.id, 'Agent-reviewed', { confirm: { layers: [{ kind: 'agent', provider: 'claude' }] } });
      const byAgent = await f.task(f.web.id, 'CEO confirms');
      for (const [task, day] of [[plain, 4], [reviewed, 3], [byAgent, 2]] as const) {
        await f.view(task.id, { stage: 'review', status: 'waiting', waitingFor: 'human', waitingDetail: 'Ready for your review' }, f.at(NOW - day * DAY));
      }
      await f.event(plain.id, 'task.transition-requested', { signal: 'confirm', by: OWNER, person: OWNER }, f.at(NOW - 4 * DAY + 30 * MIN));
      await f.event(plain.id, 'task.confirmation-voted', { userId: 'owner', satisfied: true }, f.at(NOW - 4 * DAY + 30 * MIN));
      await f.event(reviewed.id, 'task.confirmation-voted', { userId: 'owner', satisfied: true }, f.at(NOW - 3 * DAY + 60 * MIN));
      await f.event(byAgent.id, 'task.transition-requested', { signal: 'confirm', by: 'task-agent:ceo:do' }, f.at(NOW - 2 * DAY + MIN));
      await f.event(byAgent.id, 'task.confirmation-voted', { userId: 'owner', by: 'task-agent:ceo:do', satisfied: true }, f.at(NOW - 2 * DAY + MIN));
      // Recorded before `by` was: the signal says nothing of who, the vote says an agent did.
      const before = await f.task(f.web.id, 'CEO confirmed, long ago');
      await f.view(before.id, { stage: 'review', status: 'waiting', waitingFor: 'human', waitingDetail: 'Ready for your review' }, f.at(NOW - 2 * DAY + 2 * MIN));
      await f.event(before.id, 'task.transition-requested', { signal: 'confirm' }, f.at(NOW - 2 * DAY + 3 * MIN));
      await f.event(before.id, 'task.confirmation-voted', { userId: 'owner', by: 'task-agent:ceo:do', satisfied: true }, f.at(NOW - 2 * DAY + 3 * MIN));
      await f.ledger.project();
      const touches = await f.touches();
      expect(touches.map((t) => [t.taskId, t.kind, t.action, t.cause, t.acts, t.userId])).toEqual([
        [plain.id, 'review', 'confirm', 'review', 2, OWNER],
        [reviewed.id, 'review', 'confirm', 'review-fell-through', 1, OWNER],
      ]);
      expect(touches[0]).toMatchObject({ raisedAt: NOW - 4 * DAY, answeredAt: NOW - 4 * DAY + 30 * MIN, verdict: 'necessary' });
      await f.store.close();
    });

    it('classes a Retry by what failed, a CI hold’s Confirm as a retry, and Open PR as a nudge', async () => {
      const f = await seed();
      const crashed = await f.task(f.web.id, 'Crashed');
      const broke = await f.task(f.web.id, 'Out of credit');
      const ci = await f.task(f.web.id, 'CI hold');
      const silent = await f.task(f.web.id, 'Silent agent');
      await f.view(crashed.id, { status: 'failed', error: 'Sandbox is probably not running anymore' }, f.at(NOW - 4 * DAY));
      await f.event(crashed.id, 'task.transition-requested', { signal: 'retry', by: OWNER, person: OWNER }, f.at(NOW - 4 * DAY + 3 * 60 * MIN));
      await f.view(broke.id, { status: 'failed', error: 'Out of compute: the month’s credit is spent' }, f.at(NOW - 3 * DAY));
      await f.event(broke.id, 'task.transition-requested', { signal: 'retry', by: OWNER, person: OWNER }, f.at(NOW - 3 * DAY + MIN));
      await f.view(ci.id, { stage: 'merge', status: 'waiting', waitingFor: 'human', waitingReason: 'ci', waitingDetail: 'CI failed on main' }, f.at(NOW - 2 * DAY));
      await f.event(ci.id, 'task.transition-requested', { signal: 'confirm', by: OWNER, person: OWNER }, f.at(NOW - 2 * DAY + MIN));
      await f.event(ci.id, 'task.confirmation-voted', { userId: 'owner', satisfied: true }, f.at(NOW - 2 * DAY + MIN));
      await f.ask(silent.id, 'The agent ended its turn without replying.', f.at(NOW - DAY));
      await f.event(silent.id, 'task.transition-requested', { signal: 'retry', by: OWNER, person: OWNER }, f.at(NOW - DAY + MIN));
      await f.event(silent.id, 'task.transition-requested', { signal: 'openPr', by: OWNER, person: OWNER }, f.at(NOW - DAY + 20 * MIN));
      await f.ledger.project();
      expect((await f.touches()).map((t) => [t.taskId, t.kind, t.action, t.cause, t.verdict])).toEqual([
        [crashed.id, 'retry', 'retry', 'crash', 'avoidable'],
        [broke.id, 'retry', 'retry', 'money', 'necessary'],
        [ci.id, 'retry', 'confirm', 'ci-held', 'avoidable'],
        [silent.id, 'retry', 'retry', 'silent-turn', 'avoidable'],
        [silent.id, 'retry', 'open-pr', 'no-pr', 'avoidable'],
      ]);
      expect((await f.touches())[0]!.answeredAt - (await f.touches())[0]!.raisedAt).toBe(3 * 60 * MIN);
      await f.store.close();
    });

    it('counts follow-ups nobody asked for, folds a burst into one, and leaves conversations (Ask, a co-ordinator) alone', async () => {
      const f = await seed();
      const t = await f.task(f.web.id, 'Landing page');
      const ask = await f.task(f.web.id, 'Ask', { computer: { provider: 'none' } });
      await f.view(t.id, {}, f.at(NOW - 2 * DAY));
      await f.say(t.id, OWNER, "That's not what I asked: you forgot the mobile layout", f.at(NOW - 2 * DAY + 10 * MIN));
      await f.say(t.id, OWNER, 'And the footer', f.at(NOW - 2 * DAY + 12 * MIN));
      await f.say(t.id, OWNER, 'Also add a pricing section', f.at(NOW - DAY));
      // A tavya decision note is not a person's message.
      await f.event(t.id, 'conversation.message', { role: 'do', message: { id: 'n1', role: 'user', text: '[tavya permission decision]\n\nApproved' } }, f.at(NOW - DAY + MIN));
      await f.say(ask.id, OWNER, 'What waits on me?', f.at(NOW - DAY + 2 * MIN));
      await f.say(ask.id, OWNER, 'You misread that: I meant the CEO project', f.at(NOW - DAY + 20 * MIN));
      await f.ledger.project();
      expect((await f.touches()).map((t) => [t.taskId, t.kind, t.cause, t.acts])).toEqual([
        [t.id, 'message', 'agent-wrong', 2],
        [t.id, 'message', 'unclassified', 1],
        [ask.id, 'message', 'agent-wrong', 1],
      ]);
      await f.store.close();
    });

    it('records the "you" steps people ticked', async () => {
      const f = await seed();
      const t = await f.task(f.web.id, 'Publish app');
      const created = NOW - 2 * DAY;
      await f.store.db.prepare(`INSERT INTO task_todos (taskId, id, text, owner, done, doneBy, doneAt, createdBy, createdAt, updatedAt)
        VALUES (?, 'portal', 'Add the app group in the Apple portal', 'you', 1, ?, ?, 'agent', ?, ?)`).run(t.id, OWNER, created + 90 * MIN, created, created + 90 * MIN);
      await f.ledger.project();
      expect(await f.touches()).toMatchObject([{ id: `todo:${t.id}:portal`, kind: 'todo', action: 'tick', userId: OWNER, raisedAt: created, answeredAt: created + 90 * MIN }]);
      await f.store.close();
    });

    it('backfills 30 days, learning from a week before them what each task waited on', async () => {
      const f = await seed();
      const t = await f.task(f.web.id, 'Old');
      await f.ask(t.id, 'Which region should the bucket live in?', f.at(NOW - 33 * DAY));
      await f.say(t.id, OWNER, 'eu', f.at(NOW - 32 * DAY));
      await f.ask(t.id, 'Which region should the bucket live in?', f.at(NOW - 29 * DAY));
      await f.say(t.id, OWNER, 'I said eu', f.at(NOW - 29 * DAY + MIN));
      await f.ask(t.id, 'Ancient question nobody answered in time', f.at(NOW - 50 * DAY));
      await f.ledger.project();
      // The first answer is before the record starts; it still tells the later one apart.
      expect((await f.touches()).map((t) => [t.cause, t.answeredAt])).toEqual([['asked-again', NOW - 29 * DAY + MIN]]);
      expect((await f.ledger.coverage())?.from).toBe(NOW - 30 * DAY);
      await f.store.close();
    });

    it('deletes a task’s touches with it', async () => {
      const f = await seed();
      const t = await f.task(f.web.id, 'Temporary');
      await f.say(t.id, OWNER, 'You broke the build', f.at(NOW - DAY));
      await f.ledger.project();
      expect(await f.touches()).toHaveLength(1);
      await f.store.deleteTask(t.id);
      expect(await f.touches()).toHaveLength(0);
      await f.store.close();
    });
  });

  describe('the report', () => {
    it('gives touches per shipped task, waits, kinds, causes ranked with examples, weeks, and filters', async () => {
      const f = await seed();
      const shipped = await f.task(f.web.id, 'Shipped one');
      const other = await f.task(f.api.id, 'Backend one');
      const secret = await f.task(f.api.id, 'Secret plans');
      await f.ask(shipped.id, 'Which colour?', f.at(NOW - 3 * DAY));
      await f.say(shipped.id, OWNER, 'Blue', f.at(NOW - 3 * DAY + 30 * MIN));
      await f.view(shipped.id, { status: 'failed', error: 'Sandbox is probably not running anymore' }, f.at(NOW - 2 * DAY));
      await f.event(shipped.id, 'task.transition-requested', { signal: 'retry', by: DEV, person: DEV }, f.at(NOW - 2 * DAY + 90 * MIN));
      await f.view(shipped.id, { stage: 'done', status: 'done' }, f.at(NOW - DAY));
      await f.view(other.id, { status: 'failed', error: 'heartbeat timeout' }, f.at(NOW - DAY));
      await f.event(other.id, 'task.transition-requested', { signal: 'retry', by: OWNER, person: OWNER }, f.at(NOW - DAY + 30 * MIN));
      await f.say(secret.id, OWNER, 'You forgot the budget', f.at(NOW - 2 * DAY));
      await f.ledger.project();
      const report = await attentionReport(f.store, f.organization.id, { days: 7, now: NOW, coverageFrom: NOW - 30 * DAY,
        readable: (projectId) => projectId === f.web.id });
      expect(report.totals).toMatchObject({ touches: 4, avoidable: 3, necessary: 0, unsure: 1, completed: 1, perTask: 4 });
      expect(report.totals.waitedMs).toBe(30 * MIN + 90 * MIN + 30 * MIN);
      expect(report.kinds.map((k) => [k.kind, k.touches])).toEqual([['retry', 2], ['question', 1], ['message', 1]]);
      // Avoidable causes first, the biggest on top, each with example tasks.
      expect(report.causes.map((c) => [c.cause, c.verdict, c.touches])).toEqual([
        ['crash', 'avoidable', 2], ['agent-wrong', 'avoidable', 1], ['unclassified', 'unsure', 1]]);
      const crash = report.causes[0]!;
      expect(crash.examples).toEqual([
        { taskId: other.id, projectId: f.api.id },
        { taskId: shipped.id, projectId: f.web.id, num: shipped.num, title: 'Shipped one' },
      ]);
      // Only readable projects are named, in the ribbon too.
      expect(report.touches.find((t) => t.taskId === secret.id)).not.toHaveProperty('detail');
      expect(report.touches.find((t) => t.taskId === secret.id)).not.toHaveProperty('title');
      expect(report.projects.map((p) => p.name).sort()).toEqual(['Another project', 'Web']);
      expect(report.people.map((p) => [p.id, p.touches])).toEqual([[OWNER, 3], [DEV, 1]]);
      expect(report.weeks).toHaveLength(12);
      expect(report.weeks.at(-1)).toMatchObject({ touches: 4, completed: 1, covered: true });
      expect(report.weeks[0]).toMatchObject({ touches: 0, covered: false });
      expect(report.judgedBy).toEqual({ rule: 3, model: 0, none: 1 });
      // Filters: one project, one person.
      const web = await attentionReport(f.store, f.organization.id, { days: 7, now: NOW, projectId: f.web.id });
      expect(web.totals).toMatchObject({ touches: 2, completed: 1 });
      expect(web.projects).toHaveLength(2);
      const dev = await attentionReport(f.store, f.organization.id, { days: 7, now: NOW, userId: DEV });
      expect(dev.totals.touches).toBe(1);
      await f.store.close();
    });

    it('lets the cheap model judge what no rule could, never overriding a rule, and rests an hour when it cannot', async () => {
      const f = await seed();
      const t = await f.task(f.web.id, 'Copy');
      await f.ask(t.id, 'Should the hero say "Ship faster" or "Ship with confidence"?', f.at(NOW - DAY));
      await f.say(t.id, OWNER, 'confidence', f.at(NOW - DAY + MIN));
      await f.say(t.id, OWNER, 'You forgot the footer', f.at(NOW - DAY + 30 * MIN));
      await f.ledger.project();
      const asked: string[] = [];
      const judged = await f.ledger.judge(async (_org, _touch, _prompt, input) => { asked.push(input); return '1 taste 0.7\n2 could-find-out 0.9'; });
      expect(judged).toBe(1);
      expect(asked[0]).toMatch(/^1\. \[questions, answer\] "Should the hero say/);
      expect((await f.touches()).map((t) => [t.cause, t.judgedBy, t.confidence])).toEqual([['taste', 'model', 0.7], ['agent-wrong', 'rule', 0.7]]);
      // No key, or the model failing: held for an hour, not retried in a loop.
      const u = await f.task(f.web.id, 'More');
      await f.say(u.id, OWNER, 'Use the blue logo', f.at(NOW - 3 * MIN));
      await f.ledger.project();
      let calls = 0;
      await f.ledger.judge(async () => { calls++; return undefined; });
      await f.ledger.judge(async () => { calls++; return '1 taste 0.5'; });
      expect(calls).toBe(1);
      await f.store.close();
    });
  });
});
