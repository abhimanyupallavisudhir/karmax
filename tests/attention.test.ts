import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { Store } from '../src/store/db.js';
import { AttentionLedger, attentionReport, personWait } from '../src/platform/attention.js';
import { askSignature, failureCause, parseJudgment, sameAsk, saysAgentWasWrong } from '../src/domain/attention.js';
import { insertTouch, touchesBetween } from '../src/store/attention.js';
import { rejudgeStillCorrections } from '../src/platform/attention-still-migration.js';
import { ModelTextError } from '../src/agent/explanation.js';
import { judgeOutage, JudgeUnpaid, JUDGE_MAX_TRIES } from '../src/domain/attention.js';
import { DEFAULT_THRESHOLDS } from '../src/domain/metrics.js';
import { evaluateThresholds, MetricsLedger, metricsReport } from '../src/platform/metrics.js';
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
  });

  it('reads "still …" as a correction only beside a word about the agent’s own work (#1633)', () => {
    // The owner's question on the co-ordinator, 2026-12-18 08:26 UTC (its organization's address left out).
    expect(saysAgentWasWrong('Why does https://tavya.io/an-organization/pramana/tasks/292 still show "needs approval" even though the user approved the request?')).toBe(false);
    expect(saysAgentWasWrong('your fix still shows the bug')).toBe(true);
    expect(saysAgentWasWrong('You said it was fixed, but the banner is still there')).toBe(true);
    expect(saysAgentWasWrong('The PR still shows the old label')).toBe(true);
    expect(saysAgentWasWrong("You've merged it and the build is still failing")).toBe(true);
    // Asking for help is not saying the agent did it.
    expect(saysAgentWasWrong('Can you check why the sidebar still shows the old count?')).toBe(false);
    expect(saysAgentWasWrong('Is the nightly job still failing?')).toBe(false);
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
      // Offered to an Authorizer that asked people to decide (its defer, Authorizer first): theirs to decide.
      await request(c.id, 'preq_5', { avatarRecipients: ['task_avatar'], capabilities: ['payment:read'] }, f.at(NOW - DAY + 10 * MIN));
      await f.event(c.id, 'avatar.decision-missing', { subject: { kind: 'permission', id: 'preq_5' }, avatarId: 'task_avatar', ended: 'deferred',
        deferred: true, reason: 'Only the owner can judge this.' }, f.at(NOW - DAY + 11 * MIN));
      await resolve(c.id, 'preq_5', OWNER, f.at(NOW - DAY + 12 * MIN));
      await f.ledger.project();
      expect((await f.touches()).map((t) => [t.taskId, t.kind, t.action, t.userId, t.cause, t.verdict])).toEqual([
        [a.id, 'approval', 'approve', OWNER, 'access', 'necessary'],
        [b.id, 'approval', 'approve', OWNER, 'approved-before', 'avoidable'],
        [c.id, 'approval', 'approve', DEV, 'avatar-could', 'avoidable'],
        [c.id, 'approval', 'approve', OWNER, 'authorizer-asked', 'necessary'],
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

    it('re-reads the touches the old "still …" rule judged, from their full words, and changes only those (#1633)', async () => {
      const f = await seed();
      const ceo = await f.task(f.web.id, 'CEO (Organization Co-ordinator)', { coordinator: { wakeHours: 24 } });
      const work = await f.task(f.web.id, 'Fix the deploy');
      const said = new Map<string, { taskId: string; seq: number; at: number }>();
      const say = async (name: string, taskId: string, text: string, at: number) =>
        said.set(name, { taskId, seq: await f.say(taskId, OWNER, text, f.at(at)), at });
      await say('question', ceo.id, 'Why does https://tavya.io/an-organization/pramana/tasks/292 still show "needs approval" even though the user approved the request?', NOW - 2 * DAY);
      await say('asking', work.id, 'Why is the nightly deploy still failing?', NOW - DAY);
      await say('yours', work.id, 'your fix still shows the bug', NOW - DAY + 30 * MIN);
      // A burst folded into one touch: its second message is the correction.
      await say('burst', work.id, 'The menu still shows on mobile', NOW - DAY + 60 * MIN);
      await f.say(work.id, OWNER, 'you broke the header too', f.at(NOW - DAY + 62 * MIN));
      await say('model', work.id, 'The banner is still there', NOW - DAY + 90 * MIN);
      // As the old rule recorded them (the chat's question too), and one the model judged.
      const record = (name: string, judgedBy: 'rule' | 'model', acts = 1) => {
        const { taskId, seq, at } = said.get(name)!;
        return insertTouch(f.store.db, { id: `${taskId}:${seq}`, organizationId: f.organization.id, projectId: f.web.id, taskId,
          kind: 'message', action: 'message', userId: OWNER, raisedAt: at, answeredAt: at, cause: 'agent-wrong', verdict: 'avoidable',
          confidence: judgedBy === 'rule' ? 0.7 : 0.6, judgedBy, detail: name, acts });
      };
      for (const name of ['question', 'asking', 'yours']) await record(name, 'rule');
      await record('burst', 'rule', 2);
      await record('model', 'model');
      const id = (name: string) => `${said.get(name)!.taskId}:${said.get(name)!.seq}`;

      const report = await rejudgeStillCorrections(f.store);
      expect(report).toMatchObject({ judged: 4, unjudged: [id('asking')], removed: [id('question')], failures: [] });
      const after = new Map((await f.touches()).map((touch) => [touch.id, touch]));
      // The chat's question is no touch: the projector records a chat's follow-up only when it corrects.
      expect(after.has(id('question'))).toBe(false);
      expect(after.get(id('asking'))).toMatchObject({ cause: 'unclassified', verdict: 'unsure', judgedBy: 'none', confidence: 0 });
      expect(after.get(id('asking'))!.judgeTries).toBeUndefined();
      for (const name of ['yours', 'burst']) expect(after.get(id(name))).toMatchObject({ cause: 'agent-wrong', judgedBy: 'rule' });
      expect(after.get(id('model'))).toMatchObject({ cause: 'agent-wrong', judgedBy: 'model' });
      // Once; and projecting the same events afresh gives the same touches.
      expect(await rejudgeStillCorrections(f.store)).toBeUndefined();
      await f.store.kvDelete('attention:cursor');
      await f.ledger.project();
      const again = await f.touches();
      expect(again.find((touch) => touch.id === id('question'))).toBeUndefined();
      expect(again.map((touch) => [touch.id, touch.judgedBy, touch.cause])).toEqual([...after.values()].map((touch) => [touch.id, touch.judgedBy, touch.cause]));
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
      await new MetricsLedger(f.store, { now: () => NOW }).project();
      const report = await attentionReport(f.store, f.organization.id, { days: 7, now: NOW, coverageFrom: NOW - 30 * DAY,
        readable: (projectId) => projectId === f.web.id });
      expect(report.totals).toMatchObject({ touches: 4, avoidable: 3, necessary: 0, unsure: 1, landed: 1, perTask: 4 });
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
      expect(report.weeks.at(-1)).toMatchObject({ touches: 4, landed: 1, covered: true });
      expect(report.weeks[0]).toMatchObject({ touches: 0, covered: false });
      expect(report.judgedBy).toEqual({ rule: 3, model: 0, none: 1 });
      // Filters: one project, one person.
      const web = await attentionReport(f.store, f.organization.id, { days: 7, now: NOW, projectId: f.web.id });
      expect(web.totals).toMatchObject({ touches: 2, landed: 1 });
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
      const judged = await f.ledger.judge(async (_org, _prompt, input) => { asked.push(input); return '1 taste 0.7\n2 could-find-out 0.9'; });
      expect(judged).toBe(1);
      expect(asked[0]).toMatch(/^1\. \[questions, answer\] "Should the hero say/);
      expect((await f.touches()).map((t) => [t.cause, t.judgedBy, t.confidence])).toEqual([['taste', 'model', 0.7], ['agent-wrong', 'rule', 0.7]]);
      // No key, or the model failing: held for an hour, not retried in a loop.
      const u = await f.task(f.web.id, 'More');
      await f.say(u.id, OWNER, 'Use the blue logo', f.at(NOW - 3 * MIN));
      await f.ledger.project();
      let calls = 0;
      await f.ledger.judge(async () => { calls++; throw new JudgeUnpaid('Judging needs an OpenRouter API key'); });
      await f.ledger.judge(async () => { calls++; return '1 taste 0.5'; });
      expect(calls).toBe(1);
      await f.store.close();
    });

    // #1627: one batch the model failed on every hour (newest first, the whole
    // organization held after it) left 64 touches unjudged for five days.
    it('tries a touch the model failed on alone, gives it up after three tries, and never lets it hold back the rest (#1627)', async () => {
      const f = await seed();
      let clock = NOW;
      const ledger = new AttentionLedger(f.store, { now: () => clock });
      const t = await f.task(f.web.id, 'Many follow-ups');
      // 25 follow-ups, an hour apart; the newest is one the model cannot answer.
      for (let i = 0; i < 25; i++) await f.say(t.id, OWNER, i === 24 ? 'POISON please rename it' : `Also do step ${i} of the plan`, f.at(NOW - 2 * DAY + i * 60 * MIN));
      await ledger.project();
      const calls: number[] = [];
      const ask = async (_org: string, _prompt: string, input: string) => {
        const lines = input.split('\n');
        calls.push(lines.length);
        if (input.includes('POISON')) throw new ModelTextError('openrouter explanation API returned no text (content_filter)');
        return lines.map((_, index) => `${index + 1} direction 0.6`).join('\n');
      };
      // Pass 1: the 20 newest fail together (the poison is among them); the other 5 are judged; no hold.
      expect(await ledger.judge(ask)).toBe(5);
      expect(calls).toEqual([20, 5]);
      expect((await ledger.judgeStatus(f.organization.id)).heldUntil).toBeUndefined();
      // Pass 2, at once: each of the 20 alone; 19 are judged, the poison fails only itself.
      calls.length = 0;
      expect(await ledger.judge(ask)).toBe(19);
      expect(calls).toEqual(Array(20).fill(1));
      // Pass 3: its third try; then it is given up, and nobody asks the model about it again.
      clock += 1000;
      expect(await ledger.judge(ask)).toBe(0);
      calls.length = 0;
      clock += 2 * 3600_000;
      expect(await ledger.judge(ask)).toBe(0);
      expect(calls).toEqual([]);
      const touches = await f.touches();
      expect(touches.filter((touch) => touch.judgedBy === 'model')).toHaveLength(24);
      expect(touches.filter((touch) => touch.judgedBy === 'none').map((touch) => [touch.detail, touch.judgeTries])).toEqual([['POISON please rename it', JUDGE_MAX_TRIES]]);
      const report = await attentionReport(f.store, f.organization.id, { days: 7, now: clock });
      expect(report.judgedBy).toEqual({ rule: 0, model: 24, none: 1 });
      expect(report.judge).toMatchObject({ gaveUp: 1, error: 'openrouter explanation API returned no text (content_filter)' });
      expect(report.judge.okAt).toBeLessThan(report.judge.failedAt!);
      await f.store.close();
    });

    it('rests the organization an hour on an outage (no key, credit, rate limit, the provider down), counting it against no touch', async () => {
      expect(judgeOutage(new ModelTextError('openrouter explanation API 402: Insufficient credits', 402))).toBe(true);
      expect(judgeOutage(new ModelTextError('openrouter explanation API 429: Rate limited', 429))).toBe(true);
      expect(judgeOutage(new ModelTextError('openrouter explanation API 503: down', 503))).toBe(true);
      expect(judgeOutage(new TypeError('fetch failed'))).toBe(true);
      expect(judgeOutage(new ModelTextError('openrouter explanation API 400: bad request', 400))).toBe(false);
      expect(judgeOutage(new ModelTextError('openrouter explanation API returned no text'))).toBe(false);
      const f = await seed();
      let clock = NOW;
      const ledger = new AttentionLedger(f.store, { now: () => clock });
      const t = await f.task(f.web.id, 'Copy');
      await f.say(t.id, OWNER, 'Use the blue logo', f.at(NOW - DAY));
      await f.say(t.id, OWNER, 'And a bigger header', f.at(NOW - DAY + 60 * MIN));
      await ledger.project();
      let calls = 0;
      const outage = async () => { calls++; throw new ModelTextError('openrouter explanation API 402: Insufficient credits', 402); };
      expect(await ledger.judge(outage)).toBe(0);
      expect(await ledger.judgeStatus(f.organization.id)).toEqual({ failedAt: clock, error: 'openrouter explanation API 402: Insufficient credits', heldUntil: clock + 3600_000 });
      await ledger.judge(outage);
      expect(calls).toBe(1);
      expect((await f.touches()).map((touch) => touch.judgeTries ?? 0)).toEqual([0, 0]);
      // No key: the same, and said.
      clock += 3600_001;
      expect(await ledger.judge(async () => { throw new JudgeUnpaid('Judging needs an OpenRouter API key'); })).toBe(0);
      expect(await ledger.judgeStatus(f.organization.id)).toMatchObject({ error: 'Judging needs an OpenRouter API key', noKey: true });
      // The hour over and the key back: everything is judged, and the hold is gone.
      clock += 3600_001;
      expect(await ledger.judge(async () => '1 direction 0.6\n2 taste 0.5')).toBe(2);
      const status = await ledger.judgeStatus(f.organization.id);
      expect(status.okAt).toBe(clock);
      expect(status.heldUntil).toBeUndefined();
      // A touch the model leaves out of its answer counts one try, and is asked again alone.
      await f.say(t.id, OWNER, 'Make the footer smaller', f.at(NOW - 30 * MIN));
      await f.say(t.id, OWNER, 'Use serif for headings', f.at(NOW - 10 * MIN));
      await ledger.project();
      const asked: string[] = [];
      expect(await ledger.judge(async (_o, _p, input) => { asked.push(input); return '1 taste 0.6'; })).toBe(1);
      expect(await ledger.judge(async (_o, _p, input) => { asked.push(input); return '1 taste 0.6'; })).toBe(1);
      expect(asked.map((input) => input.split('\n').length)).toEqual([2, 1]);
      await f.store.close();
    });

    it('divides by the tasks the metrics count as landed, so the page and the attentionPerTask alert agree (#1627)', async () => {
      const f = await seed();
      // Shipped work: a pull request's task and a report, each with a touch.
      const work = await f.task(f.web.id, 'Feature');
      const report = await f.task(f.web.id, 'Report');
      // Not work the metrics count: an Ask chat and tavya's own smoke check.
      const chat = await f.task(f.web.id, 'Ask', { computer: { provider: 'none' } });
      const smoke = await f.task(f.web.id, 'Smoke check 2026-12-02T10:00Z');
      await f.view(work.id, { status: 'active' }, f.at(NOW - 3 * DAY));
      await f.ask(work.id, 'Which colour?', f.at(NOW - 3 * DAY + MIN));
      await f.say(work.id, OWNER, 'Blue', f.at(NOW - 3 * DAY + 30 * MIN));
      await f.view(work.id, { stage: 'done', status: 'done', pr: { number: 1 } }, f.at(NOW - 2 * DAY));
      await f.view(report.id, { status: 'active' }, f.at(NOW - 3 * DAY));
      await f.say(report.id, OWNER, 'Also cover December', f.at(NOW - 2 * DAY));
      await f.view(report.id, { stage: 'done', status: 'done' }, f.at(NOW - DAY));
      for (const other of [chat, smoke]) {
        await f.view(other.id, { status: 'active' }, f.at(NOW - 2 * DAY));
        await f.view(other.id, { stage: 'done', status: 'done' }, f.at(NOW - 2 * DAY + MIN));
      }
      // A question answered in the chat: people's attention, counted, but not per landed task.
      await f.ask(chat.id, 'Which city should the report cover?', f.at(NOW - 2 * DAY + 2 * MIN));
      await f.say(chat.id, OWNER, 'London', f.at(NOW - 2 * DAY + 3 * MIN));
      await f.ledger.project();
      await new MetricsLedger(f.store, { now: () => NOW }).project();
      const page = await attentionReport(f.store, f.organization.id, { days: 7, now: NOW });
      const metrics = await metricsReport(f.store, f.organization.id, { days: 7, now: NOW });
      const alert = (await evaluateThresholds(f.store, f.organization.id, DEFAULT_THRESHOLDS, NOW)).find((finding) => finding.rule === 'attentionPerTask')!;
      expect(page.totals).toMatchObject({ touches: 3, inChats: 1, landed: 2, perTask: 1 });
      // What the weekly chart stacks is what perTask counts: the work touches, by verdict.
      expect(page.totals.work).toEqual({ touches: 2, avoidable: 0, necessary: 0, unsure: 2 });
      expect(page.weeks.at(-1)).toMatchObject({ inChats: 1, perTask: 1, work: { touches: 2 } });
      expect(metrics.attention.perLanded.now).toBe(1);
      expect(metrics.attention.inChats.now).toBe(1);
      expect(alert.value).toBe(1);
      expect(alert.summary).toMatch(/^Last 7 days: 1\.00 touches per landed task \(2 landed\) vs — \(0 landed\) the 7 days before \(1 more in Ask and co-ordinator chats, not counted per task\)/);
      // Both touches are follow-ups nobody judged yet: the alert says so.
      expect(alert.summary).toMatch(/; 2 of the 2 touches of the last 7 days are not judged avoidable or necessary yet \(0 the 7 days before; the model has not judged any\)$/);
      await f.store.close();
    });

    it('wakes the CEO when touches stay unjudged, saying why the model failed', async () => {
      const f = await seed();
      const ledger = new AttentionLedger(f.store, { now: () => NOW });
      const t = await f.task(f.web.id, 'Chatty');
      for (let i = 0; i < 5; i++) await f.say(t.id, OWNER, `Another idea number ${i}`, f.at(NOW - DAY + i * 10 * MIN));
      await f.say(t.id, OWNER, 'A fresh one', f.at(NOW - 60 * MIN));
      await ledger.project();
      await ledger.judge(async () => { throw new ModelTextError('openrouter explanation API 401: User not found.', 401); });
      const finding = async () => (await evaluateThresholds(f.store, f.organization.id, DEFAULT_THRESHOLDS, NOW)).find((entry) => entry.rule === 'attentionUnjudged')!;
      // Five answered more than 6 h ago; the one of an hour ago is not late yet.
      expect(await finding()).toMatchObject({ firing: true, value: 5, examples: [t.id] });
      expect((await finding()).summary).toBe('5 touches answered more than 6 h ago are not judged avoidable or necessary (the oldest 2026-12-02 12:00 UTC, in 1 task); '
        + 'the model has not judged any; it last failed at 2026-12-03 12:00 UTC: openrouter explanation API 401: User not found.');
      await ledger.judge(async () => '1 direction 0.6');
      // Still held for the hour: nothing judged, still firing.
      expect((await finding()).firing).toBe(true);
      await new AttentionLedger(f.store, { now: () => NOW + 3600_001 }).judge(async (_o, _p, input) => input.split('\n').map((_, i) => `${i + 1} direction 0.6`).join('\n'));
      expect(await finding()).toMatchObject({ firing: false, value: 0 });
      await f.store.close();
    });

    it('never alerts an organization with nothing to pay the judge that never had judging, but does once judging worked (#1627)', async () => {
      const f = await seed();
      const ledger = new AttentionLedger(f.store, { now: () => NOW });
      const t = await f.task(f.web.id, 'Chatty');
      for (let i = 0; i < 6; i++) await f.say(t.id, OWNER, `Another idea number ${i}`, f.at(NOW - 2 * DAY + i * 10 * MIN));
      await ledger.project();
      const finding = async () => (await evaluateThresholds(f.store, f.organization.id, DEFAULT_THRESHOLDS, NOW)).find((entry) => entry.rule === 'attentionUnjudged')!;
      // Before the judge has tried: nothing to say yet.
      expect((await finding()).firing).toBe(false);
      // No key, and never judged: told on the page, not alerted.
      await ledger.judge(async () => { throw new JudgeUnpaid('Judging needs an OpenRouter API key'); });
      expect(await finding()).toMatchObject({ firing: false, value: 6 });
      expect((await attentionReport(f.store, f.organization.id, { days: 7, now: NOW })).judge).toMatchObject({ noKey: true, gaveUp: 0 });
      // Judging worked before (a touch the model judged), then the key went: alerted.
      await f.store.db.prepare(`UPDATE attention_touches SET judgedBy = 'model', cause = 'direction', verdict = 'necessary', confidence = 0.6
        WHERE detail = ?`).run('Another idea number 0');
      expect(await finding()).toMatchObject({ firing: true, value: 5 });
      await f.store.close();
    });
  });
});
