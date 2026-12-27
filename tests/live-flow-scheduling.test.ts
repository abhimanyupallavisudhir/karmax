import { describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { ArrivalForecast } from '../src/scheduling/forecast.js';
import { PRIOR } from '../src/scheduling/model.js';
import { planGrants, type PlanInput } from '../src/scheduling/planner.js';
import { modelKey, observedKey } from '../src/scheduling/state.js';
import { ANSWER_WINDOW_MS, DEVICE_WINDOW_MS, letThroughKey, liveFlow, markPersonDeviceUse, readDeviceUse, personDeviceUseKey } from '../src/scheduling/live-flow.js';
import { liveFlowFacts, personActed } from '../src/platform/live-flow-facts.js';
import { accountWaitLive, accountWaitNeedsPerson, accountWaitReason, LIVE_QUOTA_DETAIL } from '../src/domain/account-wait.js';
import { flushRelayLog } from '../src/platform/relays.js';

/**
 * A quota priority hold never applies to a turn that continues a flow live now
 * (wiki features/quota-scheduling § Live flows): a person just answered one of
 * the task's asks, a one-time code is out, or the task is working in the
 * person's own browser or computer. Each case below is held without it and runs
 * with it, through the planner with the facts read from a real store.
 */
const MIN = 60_000;
const now = Date.UTC(2030, 0, 1, 12);

async function setup() {
  const store = await Store.create(':memory:');
  await store.claimPersonalOrganization('owner');
  const project = await store.createProject('Live flows');
  const org = project.organizationId ?? 'org_personal';
  const task = async (title: string, priority = 1) => store.createTask({ projectId: project.id, title, workflow: 'software-dev',
    workflowVersion: '1.30.0', createdBy: { kind: 'user', userId: 'owner' } as any, params: { prompt: title, priority } as any });
  // A busy organization (urgent work every hour) and a login whose 5-hour window is nearly spent: a low task is held.
  const forecast = new ArrivalForecast();
  for (let h = 0; h < 14 * 24; h++) for (let k = 0; k < 3; k++) forecast.observe(now / MIN - (14 * 24 - h) * 60 + k, 'urgent');
  forecast.advanceTo(now / MIN);
  await store.kvSet(modelKey(org), JSON.stringify({ fittedAt: now, forecast: forecast.toJSON(), providers: { claude: forecast.toJSON() },
    size: PRIOR.size, burn: PRIOR.burn, lanes: 1, trees: 0 }));
  const usage = (session: number) => JSON.stringify({ session: { utilization: session, resetsAt: now + 4 * 3_600_000, at: now, spentAt: 0 },
    week: { utilization: 0.2, resetsAt: now + 5 * 86_400_000, at: now, spentAt: 0 } });
  await store.kvSet(observedKey('login:a'), usage(0.9));
  await store.kvSet(observedKey('login:b'), usage(0.9));
  const input = (taskId: string, allowed = ['login:a']): PlanInput => ({
    accounts: ['login:a', 'login:b'].map((id) => ({ id, provider: 'claude', kind: 'login' as const, status: 'available', inUse: 0, maxConcurrent: 10 })),
    queue: [{ taskId, turnId: 't1', provider: 'claude', allowed }], granted: [] });
  const plan = (taskId: string, at = now, over?: Partial<PlanInput>) =>
    planGrants(store, { ...input(taskId), ...over }, at, (id, nowMs) => liveFlowFacts(store, id, nowMs));
  /** Its conversation, as its published view says it (what its Status card reads). */
  const said = (taskId: string, messages: object[]) => store.saveView(taskId, { taskId, title: 'T', workflow: 'software-dev', stage: 'do',
    status: 'waiting', waitingFor: { kind: 'account', provider: 'claude' }, messages: [{ id: 'p', role: 'user', text: 'Sign me up', ts: now - 60 * MIN }, ...messages],
    actions: [], state: {}, updatedAt: now } as any);
  return { store, org, task, plan, said, usage, input };
}

const status = (p: Awaited<ReturnType<typeof planGrants>>) => p.grants.length ? 'admit' : p.holds[0]?.status;

describe('live-flow facts and windows', () => {
  it('a flow is live for 15 minutes after an answer, 30 after the person\'s device ran something, and while a code lasts', () => {
    expect(ANSWER_WINDOW_MS).toBe(15 * MIN);
    expect(DEVICE_WINDOW_MS).toBe(30 * MIN);
    expect(liveFlow({ answeredAt: now - 14 * MIN }, now)).toEqual({ reason: 'answered', until: now + MIN });
    expect(liveFlow({ answeredAt: now - 16 * MIN }, now)).toBeUndefined();
    expect(liveFlow({ device: { at: now - 29 * MIN, kind: 'browser' } }, now)?.reason).toBe('device');
    expect(liveFlow({ device: { at: now - 31 * MIN, kind: 'browser' } }, now)).toBeUndefined();
    expect(liveFlow({ timeLimited: [{ askedAt: now - 9 * MIN, minutes: 10 }] }, now)?.reason).toBe('code');
    expect(liveFlow({ timeLimited: [{ askedAt: now - 11 * MIN, minutes: 10 }] }, now)).toBeUndefined();
    // Answered late, a code ask still lives as an answer does: the person is at the screen now.
    expect(liveFlow({ timeLimited: [{ askedAt: now - 40 * MIN, minutes: 10, answeredAt: now - 2 * MIN }] }, now)?.reason).toBe('code');
    // Several at once: the code is named first, then the device.
    expect(liveFlow({ answeredAt: now - MIN, device: { at: now - MIN, kind: 'computer' } }, now)?.reason).toBe('device');
    expect(liveFlow(undefined, now)).toBeUndefined();
  });

  it('only a signed-in person acting starts one: their message, or a decision', () => {
    expect(personActed({ type: 'conversation.message', payload: { message: { role: 'user', author: 'user:owner' } } })).toBe(true);
    expect(personActed({ type: 'conversation.message', payload: { message: { role: 'user', author: 'task:task_ceo' } } })).toBe(false);
    expect(personActed({ type: 'conversation.message', payload: { message: { role: 'user' } } })).toBe(false);
    expect(personActed({ type: 'spend.approval-resolved', payload: {} })).toBe(true);
    expect(personActed({ type: 'mcp.elicitation-resolved', payload: {} })).toBe(true);
    expect(personActed({ type: 'view.updated', payload: {} })).toBe(false);
  });
});

describe('a priority hold never applies to a turn that continues a live flow', () => {
  it('1. a person just answered one of the task\'s asks: held before, runs now; 15 minutes on it is ordinary work again', async () => {
    const { store, task, plan, said } = await setup();
    const t = await task('Sign up');
    expect(status(await plan(t.id))).toBe('held');
    const asked = { id: 'a1', role: 'agent', text: 'Which plan should I pick, Basic or Plus?', asks: true, ts: now - 10 * MIN };
    await said(t.id, [asked, { id: 'u1', role: 'user', text: 'Basic', author: 'user:owner', ts: now - 2 * MIN }]);
    const run = await plan(t.id);
    expect(run.grants).toEqual([{ taskId: t.id, turnId: 't1', accountId: 'login:a', liveFlow: 'answered' }]);
    expect(status(await plan(t.id, now + 12 * MIN))).toBe('admit');
    expect(status(await plan(t.id, now + 14 * MIN))).toBe('held');
    await store.close();
  });

  it('an ordinary resume is still held: a person\'s message that answers no ask, or an agent that answers for them', async () => {
    const { store, task, plan, said } = await setup();
    const t = await task('Report');
    // Nothing was asked: a new instruction is new work, ranked as any.
    await said(t.id, [{ id: 'a1', role: 'agent', text: 'Done: the report is in Files.', ts: now - 10 * MIN },
      { id: 'u1', role: 'user', text: 'Now also do the appendix', author: 'user:owner', ts: now - MIN }]);
    expect(status(await plan(t.id))).toBe('held');
    // Asked, but answered by another task's agent (the CEO relaying): no person is waiting at the screen.
    await said(t.id, [{ id: 'a1', role: 'agent', text: 'Which plan should I pick?', asks: true, ts: now - 10 * MIN },
      { id: 'u1', role: 'user', text: 'Basic', author: 'task:task_ceo', ts: now - MIN }]);
    expect(status(await plan(t.id))).toBe('held');
    await store.close();
  });

  it('2. a one-time code ask is out (or just answered): held before, runs now; lapsed and unanswered, held again', async () => {
    const { store, task, plan, said } = await setup();
    const t = await task('Verify');
    expect(status(await plan(t.id))).toBe('held');
    const code = { id: 'a1', role: 'agent', asks: true, ts: now - 3 * MIN,
      text: 'Tello texted you a code.\n\n```form\n{"fields": [{"name": "code", "label": "6-digit code from the SMS"}]}\n```' };
    await said(t.id, [code]);
    const run = await plan(t.id);
    expect(run.grants).toEqual([{ taskId: t.id, turnId: 't1', accountId: 'login:a', liveFlow: 'code' }]);
    // Its 10 minutes passed with no answer: nothing is live any more.
    expect(status(await plan(t.id, now + 8 * MIN))).toBe('held');
    await store.close();
  });

  it('3. the person\'s browser or computer ran something for it in the last 30 minutes: held before, runs now', async () => {
    const { store, task, plan } = await setup();
    const t = await task('Checkout');
    expect(status(await plan(t.id))).toBe('held');
    await markPersonDeviceUse(store, t.id, 'browser', now - 5 * MIN);
    expect((await plan(t.id)).grants).toEqual([{ taskId: t.id, turnId: 't1', accountId: 'login:a', liveFlow: 'device' }]);
    expect(status(await plan(t.id, now + 26 * MIN))).toBe('held');
    // Traffic through the person's computer (the browsing relay's log) marks it too.
    const other = await task('Relay');
    await flushRelayLog(store, [{ owner: 'owner', taskId: other.id, host: 'tello.com', connections: 3, bytes: 100, first: now - 4 * MIN, last: now - 2 * MIN }], now);
    expect(readDeviceUse(await store.kvGet(personDeviceUseKey(other.id)))).toEqual({ at: now - 2 * MIN, kind: 'computer' });
    expect((await plan(other.id)).grants[0]?.liveFlow).toBe('device');
    // Refused connections only (a private address) are no use of it.
    const refused = await task('Refused');
    await flushRelayLog(store, [{ owner: 'owner', taskId: refused.id, host: '10.0.0.1', connections: 1, bytes: 0, refused: 1, first: now - MIN, last: now - MIN }], now);
    expect(await store.kvGet(personDeviceUseKey(refused.id))).toBeUndefined();
    await store.close();
  });

  it('a live turn is never asked to yield mid-flow, while an ordinary one is', async () => {
    const { store, task } = await setup();
    const hog = await task('Hog');
    const urgent = await task('Urgent', 4);
    const input: PlanInput = { accounts: [{ id: 'login:c', provider: 'claude', kind: 'login', status: 'available', inUse: 1, maxConcurrent: 1 }],
      queue: [{ taskId: urgent.id, turnId: 'u', provider: 'claude', allowed: ['login:c'] }],
      granted: [{ taskId: hog.id, turnId: 'h', accountId: 'login:c', grantedAt: now - 30 * MIN }] };
    const facts = (id: string, at: number) => liveFlowFacts(store, id, at);
    expect((await planGrants(store, input, now, facts)).yields).toEqual([{ taskId: hog.id, turnId: 'h' }]);
    await markPersonDeviceUse(store, hog.id, 'computer-browser', now - 3 * MIN);
    expect((await planGrants(store, input, now, facts)).yields).toEqual([]);
    await store.close();
  });

  it('logins really exhausted: it moves to a login that has quota; with none, it says so as a wait the person hears of at once', async () => {
    const { store, task, plan, usage } = await setup();
    const t = await task('Sign in');
    await markPersonDeviceUse(store, t.id, 'browser', now - MIN);
    // Its first login is spent; the other only priced out for better work: it moves there.
    await store.kvSet(observedKey('login:a'), usage(1));
    const both = { queue: [{ taskId: t.id, turnId: 't1', provider: 'claude', allowed: ['login:a', 'login:b'] }] };
    expect((await plan(t.id, now, both)).grants).toEqual([{ taskId: t.id, turnId: 't1', accountId: 'login:b', liveFlow: 'device' }]);
    // Both spent: no hold for better work, but the real reason, marked as a live flow.
    await store.kvSet(observedKey('login:b'), usage(1));
    const out = await plan(t.id, now, both);
    expect(out.grants).toEqual([]);
    expect(out.holds).toEqual([expect.objectContaining({ taskId: t.id, status: 'quota', live: 'device' })]);
    // What the coordinator answers then (accountLeaseQuery) is a wait on a person: For you and its alert at once.
    const wait = { kind: 'account', detail: LIVE_QUOTA_DETAIL, earliestResetAt: now + 4 * 3_600_000 };
    expect(accountWaitReason(wait)).toBe('quota');
    expect(accountWaitLive(wait)).toBe(true);
    expect(accountWaitNeedsPerson(wait)).toBe(true);
    expect(accountWaitNeedsPerson({ kind: 'account', detail: 'Out of quota until a login resets' })).toBe(false);
    await store.close();
  });

  it('what it spends counts as any turn\'s, and its status says why it ran', async () => {
    const { store, task, plan } = await setup();
    const t = await task('Pay');
    await markPersonDeviceUse(store, t.id, 'browser', now - MIN);
    const run = await plan(t.id);
    expect(run.grants[0]?.liveFlow).toBe('device');
    // The let-through mark (written by planAccountGrants) is what the task's status tooltip reads while that turn runs.
    await store.kvSet(letThroughKey(t.id), JSON.stringify({ turnId: 't1', reason: 'device', at: now }));
    const signals: string[] = [];
    const api = new KarmaxApi({ store, tokens: new TokenAuthority(store), taskQueue: 'test',
      client: { workflow: { getHandle: () => ({ query: async () => ({}), signal: async (name: string) => { signals.push(name); } }) } } as any });
    const running = { status: 'active', agentTurn: { turnId: 't1', role: 'do', state: 'running' } } as any;
    expect((await api.withLiveWait(t.id, running)).letThrough).toBe('device');
    expect((await api.withLiveWait(t.id, { ...running, agentTurn: { ...running.agentTurn, turnId: 't2' } })).letThrough).toBeUndefined();
    // A person acting on a task whose turn waits for a login replans at once, so the turn runs now, not at the next plan.
    await api.replanForLiveFlow(t.id);
    expect(signals).toEqual([]);
    await store.saveView(t.id, { taskId: t.id, title: 'Pay', workflow: 'software-dev', stage: 'do', status: 'waiting',
      waitingFor: { kind: 'account', provider: 'claude', detail: 'Held for higher-priority work' }, messages: [], actions: [], state: {}, updatedAt: now } as any);
    await api.replanForLiveFlow(t.id);
    expect(signals).toEqual(['replanAccounts']);
    await store.close();
  });
});
