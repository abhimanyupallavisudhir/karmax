import { describe, it, expect } from 'vitest';
import { storeBackends } from './helpers/store-backends.js';
import { LIVE_QUOTA_DETAIL, LOGIN_WAIT_ALERT_DELAY_MS } from '../src/domain/account-wait.js';
import { AuthorizationService, organizationScope } from '../src/platform/authorization.js';

/**
 * `for:<person>` reads the inbox's live asks: what a task needs from that person
 * now (review, input, approval, assignment), plus mentions they have not read.
 * Routine updates never count, and an ask stops counting once it is discharged.
 */
describe.each(storeBackends)('attention asks ($name)', ({ open }) => {
  it('lists live asks and unread mentions per organization, not updates or answered asks', async () => {
    const store = await open();
    const organization = await store.createOrganization({ name: 'Team', ownerUserId: 'owner' });
    const other = await store.createOrganization({ name: 'Elsewhere', ownerUserId: 'owner' });
    const project = await store.createProject('App', {}, organization.id);
    const foreign = await store.createProject('Other', {}, other.id);
    const make = async (projectId: string, title: string) => {
      const task = await store.createTask({ projectId, title, workflow: 'software-dev', workflowVersion: '1.0.0',
        params: { prompt: title }, createdBy: { kind: 'user', userId: 'owner' } });
      return task;
    };
    const view = async (taskId: string, patch: Record<string, unknown>) => {
      const next = { taskId, title: taskId, workflow: 'software-dev', stage: 'do', status: 'active', messages: [], actions: [],
        state: {}, updatedAt: Date.now(), ...patch } as any;
      await store.saveView(taskId, next, undefined, undefined, undefined, { lifecycleEvent: false });
      await store.appendEvent({ taskId, type: 'view.updated', ts: Date.now(),
        payload: { stage: next.stage, status: next.status, waitingFor: next.waitingFor?.kind ?? null } });
    };
    const review = await make(project.id, 'Review me');
    const mention = await make(project.id, 'Mentions me');
    const elsewhere = await make(foreign.id, 'Other org');
    await view(review.id, { stage: 'review', status: 'waiting', waitingFor: { kind: 'human' } });
    await store.appendEvent({ taskId: mention.id, type: 'task.mentioned', ts: Date.now(),
      payload: { principal: { kind: 'user', userId: 'owner' } } });
    await view(elsewhere.id, { stage: 'review', status: 'waiting', waitingFor: { kind: 'human' } });

    const asks = await store.attentionAsks('owner', organization.id);
    expect(Object.fromEntries([...asks].map(([id, ask]) => [id, ask.kinds]))).toEqual({ [review.id]: ['review-requested'], [mention.id]: ['mentioned'] });
    // When each ask arrived, so a list of what needs this person leads with the newest.
    expect(asks.get(mention.id)!.at).toBeGreaterThanOrEqual(asks.get(review.id)!.at);
    expect([...(await store.attentionAsks('owner', other.id)).keys()]).toEqual([elsewhere.id]);

    // (A task with no reviewers routes its review to its creator.)
    // Reading a mention settles it; answering a review discharges it.
    const mentionRow = (await store.listInbox('owner', organization.id)).find((item) => item.taskId === mention.id)!;
    await store.markInbox('owner', mentionRow.id, false);
    await view(review.id, { stage: 'do', status: 'active' });
    expect((await store.attentionAsks('owner', organization.id)).size).toBe(0);
  });

  /** #613, then pramana#184: an agent's message to a person stayed on For me
   * after they had read it — first a reply that asked nothing, then (a
   * sub-task's reply, `notify`, a person's @mention) every mention "that asks",
   * which only speaking in the task cleared. A mention is a notification:
   * reading it settles it, whatever it says. What a task cannot go on without
   * is a hold (Needs input, Review), and that stays until it is answered. */
  it('a mention counts until it is read, whether or not it asks', async () => {
    const store = await open();
    const organization = await store.createOrganization({ name: 'Team', ownerUserId: 'owner' });
    const project = await store.createProject('App', {}, organization.id);
    const make = (title: string) => store.createTask({ projectId: project.id, title, workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: title }, createdBy: { kind: 'user', userId: 'owner' } });
    const replied = await make('Replied to me');
    const asked = await make('Asked me');
    await store.appendEvent({ taskId: replied.id, type: 'task.mentioned', ts: Date.now(),
      payload: { recipients: ['user:owner'], by: 'agent:do', text: 'Moving to a bigger machine.', ask: false } });
    await store.appendEvent({ taskId: asked.id, type: 'task.mentioned', ts: Date.now(),
      payload: { recipients: ['user:owner'], by: 'agent:do', text: 'Which URL style?' } });

    const kinds = async () => Object.fromEntries([...(await store.attentionAsks('owner', organization.id))].map(([id, ask]) => [id, ask.kinds]));
    const readAll = async () => { for (const item of await store.listInbox('owner', organization.id)) await store.markInbox('owner', item.id, false); };
    expect(await kinds()).toEqual({ [replied.id]: ['mentioned'], [asked.id]: ['mentioned'] });
    await readAll();
    expect(await kinds()).toEqual({});
    // Marked unread again, it is back; speaking in the task answers it.
    const row = (await store.listInbox('owner', organization.id)).find((item) => item.taskId === asked.id)!;
    await store.markInbox('owner', row.id, true);
    expect(await kinds()).toEqual({ [asked.id]: ['mentioned'] });
    await store.dischargeMentions(asked.id, 'owner');
    expect(await kinds()).toEqual({});

    // A later message is news again, and a reply never demotes an ask (which
    // decides how it is delivered, not how long it is listed).
    await store.appendEvent({ taskId: replied.id, type: 'task.mentioned', ts: Date.now(),
      payload: { recipients: ['user:owner'], by: 'agent:do', text: 'Back. Tests pass.', ask: false } });
    await store.appendEvent({ taskId: asked.id, type: 'task.mentioned', ts: Date.now(),
      payload: { recipients: ['user:owner'], by: 'agent:do', text: 'Which URL style?' } });
    await store.appendEvent({ taskId: asked.id, type: 'task.mentioned', ts: Date.now(),
      payload: { recipients: ['user:owner'], by: 'agent:do', text: 'Waiting on CI.', ask: false } });
    expect(await kinds()).toEqual({ [replied.id]: ['mentioned'], [asked.id]: ['mentioned'] });
    expect((await store.listInbox('owner', organization.id)).find((item) => item.taskId === asked.id)).toMatchObject({ actionable: true, unread: true });
    await readAll();
    expect(await kinds()).toEqual({});
    // An ask on the task supersedes a reply that asked nothing.
    await store.appendEvent({ taskId: replied.id, type: 'task.mentioned', ts: Date.now(),
      payload: { recipients: ['user:owner'], by: 'agent:do', text: 'Done.', ask: false } });
    await store.saveView(replied.id, { taskId: replied.id, title: 'r', workflow: 'software-dev', stage: 'review', status: 'waiting',
      waitingFor: { kind: 'human' }, messages: [], actions: [], state: {}, updatedAt: Date.now() } as any, undefined, undefined, undefined, { lifecycleEvent: false });
    await store.appendEvent({ taskId: replied.id, type: 'view.updated', ts: Date.now(),
      payload: { stage: 'review', status: 'waiting', waitingFor: 'human' } });
    expect((await store.listInbox('owner', organization.id)).filter((item) => item.taskId === replied.id).map((item) => item.kind))
      .toEqual(['review-requested']);
  });

  /** The invariant "a task waiting on a person is always someone's ask" must not
   * lean on a mention: a read one lists nothing, so it cannot stand in for the hold. */
  it('a read mention does not stand in for a hold on the same task', async () => {
    const store = await open();
    const organization = await store.createOrganization({ name: 'Team', ownerUserId: 'owner' });
    const project = await store.createProject('App', {}, organization.id);
    const task = await store.createTask({ projectId: project.id, title: 'Parked', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'p' }, createdBy: { kind: 'user', userId: 'owner' } });
    // A build that raised no ask for the hold left only the mention behind.
    await store.saveView(task.id, { taskId: task.id, title: 'p', workflow: 'software-dev', stage: 'do', status: 'waiting',
      waitingFor: { kind: 'human' }, messages: [], actions: [], state: {}, updatedAt: Date.now() } as any, undefined, undefined, undefined, { lifecycleEvent: false });
    await store.appendEvent({ taskId: task.id, type: 'task.mentioned', ts: Date.now(),
      payload: { recipients: ['user:owner'], by: 'agent:do', text: 'Which URL style?' } });
    for (const item of await store.listInbox('owner', organization.id)) await store.markInbox('owner', item.id, false);
    expect((await store.attentionAsks('owner', organization.id)).size).toBe(0);
    await store.pruneStaleInbox();
    expect((await store.attentionAsks('owner', organization.id)).get(task.id)?.kinds).toContain('escalated');
  });

  /** A second reply made the row unread again but kept the first reply's time,
   * so it stayed below asks that came in between (For me and the bell). */
  it('a later reply arrives when it is sent, not when the first one was', async () => {
    const store = await open();
    const organization = await store.createOrganization({ name: 'Team', ownerUserId: 'owner' });
    const project = await store.createProject('App', {}, organization.id);
    const task = await store.createTask({ projectId: project.id, title: 'Replies', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'r' }, createdBy: { kind: 'user', userId: 'owner' } });
    const reply = (ts: number, text: string) => store.appendEvent({ taskId: task.id, type: 'task.mentioned', ts,
      payload: { recipients: ['user:owner'], by: 'agent:do', text, ask: false } });
    await reply(1_000, 'First.');
    for (const item of await store.listInbox('owner', organization.id)) await store.markInbox('owner', item.id, false);
    await reply(9_000, 'Second.');
    expect((await store.attentionAsks('owner', organization.id)).get(task.id)!.at).toBe(9_000);
    const [row] = (await store.listInbox('owner', organization.id)).filter((item) => item.taskId === task.id);
    expect(row).toMatchObject({ kind: 'mentioned', unread: true, createdAt: 9_000 });
  });

  it('narrows a task read to the candidates and every draft', async () => {
    const store = await open();
    const organization = await store.createOrganization({ name: 'Team', ownerUserId: 'owner' });
    const project = await store.createProject('App', {}, organization.id);
    const make = (title: string, params: Record<string, unknown> = {}) => store.createTask({ projectId: project.id, title,
      workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: title, ...params }, createdBy: { kind: 'user', userId: 'owner' } });
    const asked = await make('asked');
    await make('busy');
    const draft = await make('draft', { draft: true });
    const read = async (candidateIds?: string[]) => {
      const out: string[] = [];
      for await (const page of store.taskReadPages(project.id, { candidateIds })) out.push(...page.map((task) => task.title));
      return out.sort();
    };
    expect(await read([asked.id])).toEqual(['asked', 'draft']);
    expect(await read([])).toEqual(['draft']);
    expect(await read()).toEqual(['asked', 'busy', 'draft']);
    expect(draft.params.draft).toBe(true);
  });

  it('names the people of an organization by name and email', async () => {
    const store = await open();
    const organization = await store.createOrganization({ name: 'Team', ownerUserId: 'owner' });
    await store.setOrganizationMembership(organization.id, 'ana', 'member');
    await store.setOrganizationMembership(organization.id, 'guest', 'member');
    store.connectUserNames(() => [
      { id: 'owner', name: 'Olu', email: 'olu@example.com' },
      { id: 'ana', name: 'Ana Lima', email: 'ana@example.com' },
      { id: 'guest', name: 'Gus', email: 'gus@example.com' },
      { id: 'stranger', name: 'Stan', email: 'stan@example.com' },
    ]);
    const people = await store.organizationPeople(organization.id);
    expect(people.map((person) => person.id).sort()).toEqual(['ana', 'guest', 'owner']);
    expect(people.find((person) => person.id === 'ana')).toEqual({ id: 'ana', name: 'Ana Lima', email: 'ana@example.com' });
  });

  /** so-arena#2 (2026-12-09): a task whose every Claude login needed signing in
   * again waited "Needs a Claude account" for its creator, the organization's
   * owner, yet sat in nobody's For me: a model-login wait asked no one. A
   * login only a person can add or restore is an ask of the person the task
   * acts for and of whoever may add logins; quota, a busy login and the
   * scheduler's hold end by themselves and ask nobody. */
  describe('a turn waiting for a model login', () => {
    const setup = async () => {
      const store = await open();
      const organization = await store.createOrganization({ name: 'solab', ownerUserId: 'owner' });
      const authorization = await AuthorizationService.create(store);
      await authorization.bootstrapOrganizationOwner('system:test', 'owner', organization.id);
      for (const userId of ['admin', 'member', 'bystander']) await store.setOrganizationMembership(organization.id, userId, 'member');
      await authorization.grant('system:test', { principalId: 'user:admin', scopeKey: organizationScope(organization.id), profileId: 'administrator' });
      const project = await store.createProject('so-arena', {}, organization.id);
      const make = (title: string, createdBy: any = { kind: 'user', userId: 'member' }) => store.createTask({ projectId: project.id, title,
        workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: title }, createdBy });
      const view = async (taskId: string, patch: Record<string, unknown>, ts = Date.now(), lifecycleEvent = true) => {
        const next = { taskId, title: taskId, workflow: 'software-dev', stage: 'do', status: 'active', messages: [], actions: [],
          state: {}, updatedAt: ts, ...patch } as any;
        await store.saveView(taskId, next, undefined, undefined, undefined, { lifecycleEvent: false });
        if (lifecycleEvent) await store.appendEvent({ taskId, type: 'view.updated', ts, payload: { stage: next.stage, status: next.status,
          waitingFor: next.waitingFor?.kind ?? null, waitingDetail: next.waitingFor?.detail ?? null,
          waitingProvider: next.waitingFor?.provider ?? null, waitingResetAt: next.waitingFor?.earliestResetAt ?? null } });
      };
      const asked = async (userId: string) => Object.fromEntries([...(await store.attentionAsks(userId, organization.id))]
        .map(([id, ask]) => [id, ask.kinds]));
      const deliveries = async (taskId: string) => (await (store as any).db.prepare(`SELECT d.nextAt, d.createdAt, i.userId FROM delivery_outbox d
        JOIN inbox i ON i.id=d.inboxId WHERE i.taskId=?`).all(taskId)) as Array<{ nextAt: number | string; createdAt: number | string; userId: string }>;
      return { store, organization, make, view, asked, deliveries };
    };
    const signInAgain = { kind: 'account', provider: 'claude', detail: 'Every allowed credential needs attention — sign in again or add one' };

    it('asks the person it acts for and the administrators, until a login is back', async () => {
      const { make, view, asked } = await setup();
      const task = await make('Investigate the four attempts');
      await view(task.id, { status: 'waiting', waitingFor: signInAgain });
      expect(await asked('member')).toEqual({ [task.id]: ['escalated'] });
      expect(await asked('owner')).toEqual({ [task.id]: ['escalated'] });
      expect(await asked('admin')).toEqual({ [task.id]: ['escalated'] });
      // A member who neither started it nor may add logins is not asked.
      expect(await asked('bystander')).toEqual({});
      // Restated (the coordinator re-lists it), still one ask each.
      await view(task.id, { status: 'waiting', waitingFor: signInAgain });
      expect(await asked('owner')).toEqual({ [task.id]: ['escalated'] });
      // Someone signed in again: the turn runs and asks nobody.
      await view(task.id, { status: 'waiting', waitingFor: { kind: 'agentSlot', provider: 'claude', detail: 'Starting agent' } });
      expect(await asked('owner')).toEqual({});
      expect(await asked('member')).toEqual({});
    });

    it('every kind of missing login asks; quota, a busy login and the scheduler do not', async () => {
      const { make, view, asked } = await setup();
      const waits = {
        none: { kind: 'account', provider: 'opencode', detail: 'No opencode credential — add one, or stop this agent' },
        off: { kind: 'account', provider: 'codex', detail: 'Your codex account is switched off for this task — turn it on, or stop this agent' },
        policy: { kind: 'account', provider: 'claude', detail: "Couldn't read this task's credential policy — Retry reads it again" },
        quota: { kind: 'account', provider: 'claude', earliestResetAt: Date.now() + 3_600_000, detail: 'Provider usage limit reached; the task resumes automatically when quota resets' },
        busy: { kind: 'account', provider: 'claude', detail: 'Every allowed login is running all it may' },
        held: { kind: 'account', provider: 'claude', detail: 'Held for higher-priority work' },
        queued: { kind: 'account', provider: 'claude' },
      };
      const ids: Record<string, string> = {};
      for (const [name, waitingFor] of Object.entries(waits)) {
        const task = await make(name, { kind: 'user', userId: 'owner' });
        ids[name] = task.id;
        await view(task.id, { status: 'waiting', waitingFor });
      }
      expect(Object.keys(await asked('owner')).sort()).toEqual([ids.none, ids.off, ids.policy].sort());
    });

    it('lists it at once but alerts only once it has lasted, so a passing wait notifies nobody', async () => {
      const { make, view, asked, deliveries } = await setup();
      const flash = await make('Flash');
      await view(flash.id, { status: 'waiting', waitingFor: { kind: 'account', provider: 'opencode', detail: 'No opencode credential — add one, or stop this agent' } }, 1_000_000);
      const queued = await deliveries(flash.id);
      expect(queued.length).toBeGreaterThan(0);
      for (const delivery of queued) expect(Number(delivery.nextAt) - Number(delivery.createdAt)).toBe(LOGIN_WAIT_ALERT_DELAY_MS);
      await view(flash.id, { status: 'active', waitingFor: undefined }, 1_000_500);
      expect(await deliveries(flash.id)).toEqual([]);
      expect(await asked('member')).toEqual({});
    });

    it('a live flow out of quota (the person is mid sign-in) asks them and alerts at once, as no ordinary quota wait does', async () => {
      const { make, view, asked, deliveries } = await setup();
      const live = await make('Sign-in', { kind: 'user', userId: 'owner' });
      await view(live.id, { status: 'waiting', waitingFor: { kind: 'account', provider: 'codex', earliestResetAt: 2_000_000 + 3_600_000,
        detail: LIVE_QUOTA_DETAIL } }, 2_000_000);
      expect(await asked('owner')).toEqual({ [live.id]: ['escalated'] });
      const queued = await deliveries(live.id);
      expect(queued.length).toBeGreaterThan(0);
      for (const delivery of queued) expect(Number(delivery.nextAt) - Number(delivery.createdAt)).toBe(0);
    });

    it('a sub-task acting for a person asks that person', async () => {
      const { make, view, asked } = await setup();
      const parent = await make('Parent', { kind: 'user', userId: 'member' });
      const child = await make('Child', { kind: 'task-agent', taskId: parent.id, role: 'do' });
      await view(child.id, { status: 'waiting', waitingFor: signInAgain });
      expect(await asked('member')).toEqual({ [child.id]: ['escalated'] });
    });

    it('a wait a build listed for nobody is listed at boot, and kept there', async () => {
      const { store, make, view, asked, deliveries } = await setup();
      const task = await make('Parked before this fix');
      // so-arena#2's state in production: the wait, with no ask behind it.
      await view(task.id, { status: 'waiting', waitingFor: signInAgain }, Date.now(), false);
      expect(await asked('owner')).toEqual({});
      await store.pruneStaleInbox();
      expect(await asked('owner')).toEqual({ [task.id]: ['escalated'] });
      expect(await asked('member')).toEqual({ [task.id]: ['escalated'] });
      // Quietly: a wait that may be weeks old alerts nobody.
      expect(await deliveries(task.id)).toEqual([]);
      await store.pruneStaleInbox();
      expect(await asked('owner')).toEqual({ [task.id]: ['escalated'] });
      // A quota wait never is.
      const quota = await make('Quota');
      await view(quota.id, { status: 'waiting', waitingFor: { kind: 'account', provider: 'claude', earliestResetAt: Date.now() + 60_000 } }, Date.now(), false);
      await store.pruneStaleInbox();
      expect(await asked('owner')).not.toHaveProperty(quota.id);
    });
  });

  /** #952 (2026-12-09): in Review for weeks in nobody's For me. Its two
   * credential requests were still pending, so its Review hold deferred to
   * them — "the approval IS the ask" — but their rows were gone (a newer ask on
   * the task had replaced them). An approval stands for the hold only while it
   * is listed for someone. */
  it('a pending approval no longer listed does not keep a Review off every list', async () => {
    const store = await open();
    const organization = await store.createOrganization({ name: 'Team', ownerUserId: 'owner' });
    const project = await store.createProject('App', {}, organization.id);
    const task = await store.createTask({ projectId: project.id, title: 'Fix', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'p' }, createdBy: { kind: 'user', userId: 'owner' } });
    // The request's own record (as VaultItems keeps it): open, so boot may list it again below.
    await store.kvSet(`vault:requests:${organization.id}`, JSON.stringify([{ id: 'vreq_1', taskId: task.id, mode: 'use', name: 'GitHub', status: 'pending', createdAt: 1_000 }]));
    await store.appendEvent({ taskId: task.id, type: 'credential.approval-requested', ts: 1_000,
      payload: { requestId: 'vreq_1', status: 'approval-needed', mode: 'use', kind: 'access', itemId: 'vi_1' } });
    expect((await store.attentionAsks('owner', organization.id)).get(task.id)?.kinds).toEqual(['approval-requested']);
    // Its agent escalates to the owners (escalate_to_human). Until pramana#292 that
    // replaced the approval's row (and #952 sat in Review in nobody's For me); now
    // the request stands beside the question, and the task's one row asks both.
    await store.appendEvent({ taskId: task.id, type: 'task.escalated', ts: 2_000, payload: { audience: ['@owners'], detail: 'Please approve it' } });
    expect((await store.attentionAsks('owner', organization.id)).get(task.id)?.kinds.sort()).toEqual(['approval-requested', 'escalated']);
    // The answer sets it working again: the request still asks.
    await store.saveView(task.id, { taskId: task.id, title: 'p', workflow: 'software-dev', stage: 'do', status: 'active',
      messages: [], actions: [], state: {}, updatedAt: 2_500 } as any, undefined, undefined, undefined, { lifecycleEvent: false });
    await store.appendEvent({ taskId: task.id, type: 'view.updated', ts: 2_500, payload: { stage: 'do', status: 'active', waitingFor: null } });
    expect((await store.attentionAsks('owner', organization.id)).get(task.id)?.kinds).toEqual(['approval-requested']);
    // Then the task reaches Review: listed, its request standing for the hold.
    await store.saveView(task.id, { taskId: task.id, title: 'p', workflow: 'software-dev', stage: 'review', status: 'waiting',
      waitingFor: { kind: 'human', audience: ['@creator'] }, messages: [], actions: [], state: {}, updatedAt: 3_000 } as any, undefined, undefined, undefined, { lifecycleEvent: false });
    await store.appendEvent({ taskId: task.id, type: 'view.updated', ts: 3_000, payload: { stage: 'review', status: 'waiting', waitingFor: 'human' } });
    expect((await store.attentionAsks('owner', organization.id)).get(task.id)?.kinds).toEqual(['approval-requested']);
    // A row an older build replaced is listed again at boot, so the Review is
    // not kept off every list either way.
    await (store as any).deleteInbox("taskId=? AND kind='approval-requested'", [task.id]);
    expect((await store.attentionAsks('owner', organization.id)).get(task.id)).toBeUndefined();
    await store.pruneStaleInbox();
    expect((await store.attentionAsks('owner', organization.id)).get(task.id)?.kinds).toEqual(['approval-requested']);
    // Closed by its record without a closing event, it is no ask: the Review itself is listed.
    await store.kvSet(`vault:requests:${organization.id}`, JSON.stringify([{ id: 'vreq_1', taskId: task.id, mode: 'use', name: 'GitHub', status: 'approved', createdAt: 1_000 }]));
    await (store as any).deleteInbox("taskId=? AND kind='approval-requested'", [task.id]);
    await store.pruneStaleInbox();
    expect((await store.attentionAsks('owner', organization.id)).get(task.id)?.kinds).toEqual(['review-requested']);
  });
});

/**
 * pramana#231: an answer the task goes on from (a pause, a co-ordinator's
 * rest) reaches the people it answers as news, and the owner's own account,
 * which works in that organization without being a member of it, heard
 * nothing there at all: `user:` recipients were members only.
 */
describe.each(storeBackends)('answers that ask nothing, and the people who spoke ($name)', ({ open }) => {
  const setup = async () => {
    const store = await open();
    const organization = await store.createOrganization({ name: 'Nisada', ownerUserId: 'owner' });
    const authorization = await AuthorizationService.create(store);
    await authorization.bootstrapOrganizationOwner('system:test', 'owner', organization.id);
    await store.setOrganizationMembership(organization.id, 'member', 'member');
    // Not members: an installation God, and an administrator by grant alone.
    await authorization.grant('system:test', { principalId: 'user:god', scopeKey: 'global', profileId: 'god' });
    await authorization.grant('system:test', { principalId: 'user:reader', scopeKey: 'global', profileId: 'god' });
    await authorization.grant('system:test', { principalId: 'user:guest', scopeKey: organizationScope(organization.id), profileId: 'administrator' });
    const project = await store.createProject('pramana', {}, organization.id);
    const task = await store.createTask({ projectId: project.id, title: 'Chronology', workflow: 'software-dev',
      workflowVersion: '1.30.0', params: { prompt: 'p' }, createdBy: { kind: 'user', userId: 'owner' } });
    const said = (author: string, text: string) => store.appendEvent({ taskId: task.id, type: 'conversation.message', ts: Date.now(),
      payload: { role: 'do', message: { id: `u-${author}-${text.length}`, role: 'user', author, text, ts: Date.now(), to: ['agent:do'] } } });
    const reply = (recipients: string[], text: string) => store.appendEvent({ taskId: task.id, type: 'task.mentioned', ts: Date.now(),
      payload: { recipients, by: 'agent:do', text, ask: false } });
    const wait = async (audience: string[]) => {
      await store.saveView(task.id, { taskId: task.id, title: 'Chronology', workflow: 'software-dev', stage: 'do', status: 'waiting',
        waitingFor: { kind: 'human', audience, detail: 'Which reading?' }, messages: [], actions: [], state: {}, updatedAt: Date.now() } as any,
        undefined, undefined, undefined, { lifecycleEvent: false });
      await store.appendEvent({ taskId: task.id, type: 'view.updated', ts: Date.now(),
        payload: { stage: 'do', status: 'waiting', waitingFor: 'human', waitingDetail: 'Which reading?' } });
    };
    const rows = async (userId: string) => (await store.listInbox(userId, organization.id)).filter((item) => item.taskId === task.id)
      .map((item) => ({ kind: item.kind, actionable: item.actionable, unread: item.unread }));
    const channels = async (userId: string) => ((await (store as any).db.prepare(`SELECT d.channel FROM delivery_outbox d
      JOIN inbox i ON i.id=d.inboxId WHERE i.taskId=? AND i.userId=? ORDER BY d.channel`).all(task.id, userId)) as Array<{ channel: string }>)
      .map((row) => row.channel);
    return { store, organization, authorization, project, task, said, reply, wait, rows, channels };
  };

  it('a reply that asks nothing is one row until read, rings no device, and gives way to a later ask', async () => {
    const { store, organization, reply, wait, rows, channels } = await setup();
    // Someone who wants every normal notice by email and on their phone.
    await store.setDeliveryPreferences({ userId: 'owner', organizationId: organization.id, browser: true, email: true, slack: false,
      routine: true, emailUrgencies: { normal: true }, pushUrgencies: { normal: true } });
    await store.savePushSubscription('owner', { endpoint: 'https://fcm.googleapis.com/fcm/send/owner', keys: { p256dh: 'p', auth: 'a' } });
    await reply(['user:owner'], 'The Mahabharata core moves to 561 BCE.');
    await reply(['user:owner'], 'Rerunning the fit, back in an hour.');
    expect(await rows('owner')).toEqual([{ kind: 'mentioned', actionable: false, unread: true }]);
    // Listed for them; nothing emailed or pushed (the page alone is told).
    expect(await channels('owner')).toEqual(['browser']);
    expect((await store.attentionAsks('owner', organization.id)).size).toBe(1);
    for (const item of await store.listInbox('owner', organization.id)) await store.markInbox('owner', item.id, false);
    expect((await store.attentionAsks('owner', organization.id)).size).toBe(0);
    // An ask still rings as it did.
    await reply(['user:owner'], 'Done for today.');
    await wait(['@creator']);
    expect(await rows('owner')).toEqual([{ kind: 'escalated', actionable: true, unread: true }]);
    expect(await channels('owner')).toEqual(expect.arrayContaining(['browser', 'email', 'push']));
  });

  it('a reply before Review is that Review alone for the people it asks, whichever comes first', async () => {
    const { store, task, reply, rows } = await setup();
    const review = async () => {
      await store.saveView(task.id, { taskId: task.id, title: 'Chronology', workflow: 'software-dev', stage: 'review', status: 'waiting',
        waitingFor: { kind: 'human', audience: ['@creator'] }, messages: [], actions: [], state: {}, updatedAt: Date.now() } as any,
        undefined, undefined, undefined, { lifecycleEvent: false });
      await store.appendEvent({ taskId: task.id, type: 'view.updated', ts: Date.now(),
        payload: { stage: 'review', status: 'waiting', waitingFor: 'human' } });
    };
    await reply(['user:owner', 'user:member'], 'The second reading; the PR is ready.');
    await review();
    expect(await rows('owner')).toEqual([{ kind: 'review-requested', actionable: true, unread: true }]);
    // Review does not ask the member: the answer stays theirs, as news.
    expect(await rows('member')).toEqual([{ kind: 'mentioned', actionable: false, unread: true }]);
    // News after the ask is no second row.
    await reply(['user:owner'], 'Also rebased.');
    expect(await rows('owner')).toEqual([{ kind: 'review-requested', actionable: true, unread: true }]);
  });

  it('a person who spoke in a task and can read it hears its answers and questions, member or not', async () => {
    const { said, reply, wait, rows } = await setup();
    await said('user:god', 'Why is the Ramayana dated so late?');
    await said('user:member', 'And the Jatakas?');
    await reply(['user:god', 'user:member', 'user:reader'], 'Because one gatha is shared with Ram 2.98.');
    expect(await rows('god')).toEqual([{ kind: 'mentioned', actionable: false, unread: true }]);
    expect(await rows('member')).toEqual([{ kind: 'mentioned', actionable: false, unread: true }]);
    // Can read it, never spoke there: nobody here.
    expect(await rows('reader')).toEqual([]);
    // A question answering them asks them (the task waits on the creator and the speakers).
    await wait(['@creator', 'user:god']);
    expect(await rows('god')).toEqual([{ kind: 'escalated', actionable: true, unread: true }]);
    expect(await rows('owner')).toEqual([{ kind: 'escalated', actionable: true, unread: true }]);
  });

  it('a speaker who can no longer read the task hears nothing of it', async () => {
    const { store, task, organization, authorization, said, reply, wait, rows } = await setup();
    await said('user:guest', 'Is Kausambi in the model?');
    expect(await store.humanAudience(task.id, ['user:guest'])).toEqual(['guest']);
    await authorization.revoke('system:test', 'user:guest', organizationScope(organization.id));
    await reply(['user:guest'], 'Yes, as a settlement horizon.');
    await wait(['@creator', 'user:guest']);
    expect(await rows('guest')).toEqual([]);
  });

  it('a speaker with read access by grant alone is admitted, and the same selectors resolve the same way everywhere', async () => {
    const { store, task, said } = await setup();
    await said('user:guest', 'Is Kausambi in the model?');
    // humanAudience is what a wait's audience, a mention and a Confirm's "who it waits on" all read.
    expect((await store.humanAudience(task.id, ['user:guest', 'user:reader', 'user:member', 'user:nobody'])).sort())
      .toEqual(['guest', 'member']);
    // A message that only names them is not theirs.
    await said('user:reader', '');
    expect(await store.humanAudience(task.id, ['user:reader'])).toEqual(['reader']);
    await store.appendEvent({ taskId: task.id, type: 'conversation.message', ts: Date.now(),
      payload: { role: 'do', message: { id: 'a1', role: 'agent', author: 'do', text: 'user:nobody asked', ts: Date.now(), to: ['user:nobody'] } } });
    expect(await store.humanAudience(task.id, ['user:nobody'])).toEqual([]);
  });
});
