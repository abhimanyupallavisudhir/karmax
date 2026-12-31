import { describe, it, expect, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { Store } from '../src/store/db.js';
import { storeBackends, type StoreBackend } from './helpers/store-backends.js';

/**
 * The inbox is a list of LIVE asks, not a copy of the event log. These tests pin
 * the three properties that made the real one unusable (2,492 unread rows over
 * 216 tasks): every lifecycle tick minted a new row, machine waits were reported
 * as review requests, and nothing was ever removed once it had been answered.
 */

/** These views stand in for a workflow's publication, whose events (or, for
 * legacy databases, inbox rows) the tests write themselves. */
const PUBLISHED = { lifecycleEvent: false };

async function fixture(open: StoreBackend['open']) {
  const store = (await open());
  const organization = (await store.createOrganization({ name: 'Team', ownerUserId: 'owner' }));
  (await store.setOrganizationMembership(organization.id, 'reviewer', 'member'));
  const project = (await store.createProject('App', {}, organization.id));
  (await store.setProjectMembership(project.id, { kind: 'user', userId: 'reviewer' }, 'reviewer'));
  const task = (await store.createTask({ projectId: project.id, title: 'Ship', workflow: 'software-dev',
    workflowVersion: '1.0.0', params: { prompt: 'ship it' }, createdBy: { kind: 'user', userId: 'owner' } }));
  (await store.setTaskResponsibility(task.id, {
    confirmationPolicy: { targets: [{ kind: 'project-role', projectId: project.id, role: 'reviewer' }], rule: 'any' },
  }));
  const view = async (patch: Record<string, unknown>) => {
    const next = { taskId: task.id, title: task.title, workflow: task.workflow, stage: 'do', status: 'active',
      messages: [], actions: [], state: {}, updatedAt: Date.now(), ...patch } as any;
    (await store.saveView(task.id, next, undefined, undefined, undefined, PUBLISHED));
    (await store.appendEvent({ taskId: task.id, type: 'view.updated', ts: Date.now(), payload: {
      stage: next.stage, status: next.status, waitingFor: next.waitingFor?.kind ?? null,
    } }));
  };
  const inbox = async (userId = 'reviewer') => (await store.listInbox(userId, organization.id));
  // A second task in the same project, with its own live view, so ordering across
  // asks can be tested (one task holds at most one actionable row per user).
  const other = async (title: string, patch: Record<string, unknown>) => {
    const extra = (await store.createTask({ projectId: project.id, title, workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: title }, createdBy: { kind: 'user', userId: 'owner' } }));
    (await store.setTaskResponsibility(extra.id, {
      confirmationPolicy: { targets: [{ kind: 'project-role', projectId: project.id, role: 'reviewer' }], rule: 'any' },
    }));
    const next = { taskId: extra.id, title, workflow: 'software-dev', stage: 'do', status: 'active',
      messages: [], actions: [], state: {}, updatedAt: Date.now(), ...patch } as any;
    (await store.saveView(extra.id, next, undefined, undefined, undefined, PUBLISHED));
    return { task: extra, next };
  };
  return { store, organization, project, task, view, inbox, other };
}

const humanWait = (stage: string) => ({ stage, status: 'waiting', waitingFor: { kind: 'human', audience: ['user:reviewer'] } });

describe.each(storeBackends)('inbox ($name)', ({ name, open }) => {
  it('silences an ignored approval, but not the task waiting on a person', async () => {
    const f = (await fixture(open));
    (await f.store.appendEvent({ taskId: f.task.id, type: 'permission.approval-requested', ts: Date.now(),
      payload: { requestId: 'request', recipients: ['reviewer'] } }));
    expect((await f.inbox())).toHaveLength(1);
    (await f.store.appendEvent({ taskId: f.task.id, type: 'permission.approval-dismissed', ts: Date.now(),
      payload: { requestId: 'request' } }));
    expect((await f.inbox())).toEqual([]);
    // Its agent's question is an ask of its own: an ignored request asks nobody,
    // so it cannot stand in for it (LVPM #8, in nobody's For me for days).
    (await f.view({ status: 'waiting', waitingFor: { kind: 'human', audience: ['@creator'] } }));
    expect((await f.inbox('owner'))).toEqual([expect.objectContaining({ kind: 'escalated', actionable: true })]);
    (await f.store.pruneStaleInbox());
    expect((await f.inbox('owner'))).toHaveLength(1);
  });

  it('lists a task parked on a person when the request it showed for is ignored, quietly', async () => {
    const f = (await fixture(open));
    try {
      (await f.store.appendEvent({ taskId: f.task.id, type: 'permission.approval-requested', ts: Date.now(),
        payload: { requestId: 'request', recipients: ['reviewer'] } }));
      // The live approval is the ask while the task waits: no second row.
      (await f.view({ status: 'waiting', waitingFor: { kind: 'human', audience: ['@creator'] } }));
      expect((await f.inbox())).toEqual([expect.objectContaining({ kind: 'approval-requested' })]);
      expect((await f.inbox('owner'))).toEqual([]);
      (await f.store.appendEvent({ taskId: f.task.id, type: 'permission.approval-dismissed', ts: Date.now(),
        payload: { requestId: 'request' } }));
      expect((await f.inbox())).toEqual([]);
      const rows = (await f.inbox('owner'));
      expect(rows).toEqual([expect.objectContaining({ kind: 'escalated', actionable: true })]);
      // Not a new notification: the person just looked at the task.
      const deliveries = (await (f.store as any).db.prepare('SELECT COUNT(*) n FROM delivery_outbox WHERE inboxId=?').get(rows[0]!.id)) as { n: number | string };
      expect(Number(deliveries.n)).toBe(0);
    } finally { (await f.store.close()); }
  });

  it('counts a request passed on after an Ignore as asking again', async () => {
    const f = (await fixture(open));
    try {
      (await f.store.appendEvent({ taskId: f.task.id, type: 'connection.requested', ts: Date.now(),
        payload: { requestId: 'connection' } }));
      (await f.store.appendEvent({ taskId: f.task.id, type: 'connection.dismissed', ts: Date.now(),
        payload: { requestId: 'connection' } }));
      (await f.store.appendEvent({ taskId: f.task.id, type: 'connection.requested', ts: Date.now(),
        payload: { requestId: 'connection', audience: ['user:reviewer'] } }));
      (await f.view({ status: 'waiting', waitingFor: { kind: 'human', audience: ['@creator'] } }));
      expect((await f.inbox())).toEqual([expect.objectContaining({ kind: 'approval-requested' })]);
    } finally { (await f.store.close()); }
  });

  it('backfills a task waiting on a person that asks nobody', async () => {
    const f = (await fixture(open));
    try {
      (await f.view({ status: 'waiting', waitingFor: { kind: 'human' } }));
      // As an older build left it: parked on a person, and no row for anyone.
      (await (f.store as any).deleteInbox('taskId=?', [f.task.id]));
      expect((await f.inbox('owner'))).toEqual([]);
      (await f.store.pruneStaleInbox());
      expect((await f.inbox('owner'))).toEqual([expect.objectContaining({ kind: 'escalated', actionable: true })]);
    } finally { (await f.store.close()); }
  });

  it('silences dismissed credential and connection asks', async () => {
    const f = (await fixture(open));
    try {
      (await f.store.appendEvent({ taskId: f.task.id, type: 'credential.approval-requested', ts: Date.now(),
        payload: { requestId: 'credential' } }));
      expect((await f.inbox('owner'))).toHaveLength(1);
      (await f.store.appendEvent({ taskId: f.task.id, type: 'credential.approval-dismissed', ts: Date.now(),
        payload: { requestId: 'credential' } }));
      expect((await f.inbox('owner'))).toEqual([]);
      (await f.store.appendEvent({ taskId: f.task.id, type: 'connection.requested', ts: Date.now(),
        payload: { requestId: 'connection' } }));
      expect((await f.inbox('owner'))).toHaveLength(1);
      (await f.store.appendEvent({ taskId: f.task.id, type: 'connection.dismissed', ts: Date.now(),
        payload: { requestId: 'connection' } }));
      expect((await f.inbox('owner'))).toEqual([]);
      // Neither asks again: the task's own wait is its ask (its creator's, in Do).
      (await f.view({ status: 'waiting', waitingFor: { kind: 'human' } }));
      (await f.store.pruneStaleInbox());
      expect((await f.inbox('owner'))).toEqual([expect.objectContaining({ kind: 'escalated' })]);
    } finally { (await f.store.close()); }
  });

  it('keeps a connection ask visible while another approval is dismissed', async () => {
    const f = (await fixture(open));
    try {
      (await f.store.appendEvent({ taskId: f.task.id, type: 'connection.requested', ts: Date.now(),
        payload: { requestId: 'connection' } }));
      (await f.store.appendEvent({ taskId: f.task.id, type: 'permission.approval-requested', ts: Date.now(),
        payload: { requestId: 'permission', recipients: ['owner'] } }));
      (await f.store.appendEvent({ taskId: f.task.id, type: 'permission.approval-dismissed', ts: Date.now(),
        payload: { requestId: 'permission' } }));
      (await f.store.pruneStaleInbox());
      expect((await f.inbox('owner'))).toEqual([expect.objectContaining({ kind: 'approval-requested', actionable: true })]);
      (await f.store.appendEvent({ taskId: f.task.id, type: 'connection.resolved', ts: Date.now(),
        payload: { requestId: 'connection' } }));
      expect((await f.inbox('owner'))).toEqual([]);
      // Still waiting on a person once the live ask is answered: only the
      // ignored permission is left, and it asks nobody.
      (await f.view({ status: 'waiting', waitingFor: { kind: 'human' } }));
      (await f.store.pruneStaleInbox());
      expect((await f.inbox('owner'))).toEqual([expect.objectContaining({ kind: 'escalated', actionable: true })]);
    } finally { (await f.store.close()); }
  });

  it('keeps one row per ask instead of one per lifecycle event', async () => {
    const f = (await fixture(open));
    (await f.view(humanWait('review')));
    const first = (await f.inbox());
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ kind: 'review-requested', actionable: true, unread: true });

    // The same ask, re-published a dozen times while the task sits in review.
    for (let i = 0; i < 12; i++) (await f.view(humanWait('review')));
    const collapsed = (await f.inbox());
    expect(collapsed).toHaveLength(1);
    // The ask keeps its original age — a repeat is not "just now".
    expect(collapsed[0]!.createdAt).toBe(first[0]!.createdAt);
    expect(collapsed[0]!.id).toBe(first[0]!.id);
  });

  it('does not report machine waits or internal review events as an ask', async () => {
    const f = (await fixture(open));
    (await f.view({ stage: 'do', status: 'waiting', waitingFor: { kind: 'account' } }));
    (await f.view({ stage: 'do', status: 'waiting', waitingFor: { kind: 'agentSlot' } }));
    (await f.view({ stage: 'merge', status: 'waiting', waitingFor: { kind: 'mergeSlot' } }));
    (await f.store.appendEvent({ taskId: f.task.id, type: 'review.built', ts: Date.now(), payload: { files: 12 } }));
    await f.store.appendEvent({ taskId: f.task.id, type: 'github.pr.review_requested', ts: Date.now(), payload: {} });
    expect((await f.inbox())).toEqual([]);
  });

  it('splits a human wait into review vs escalation by stage', async () => {
    const f = (await fixture(open));
    (await f.view(humanWait('review')));
    expect((await f.inbox()).map((item) => item.kind)).toEqual(['review-requested']);
    (await f.view({ stage: 'do', status: 'active' }));
    (await f.view(humanWait('do')));
    expect((await f.inbox()).map((item) => item.kind)).toEqual(['escalated']);
  });

  // legibench3#18 (2026-10-01): a workflow's own escalation (Resolve and retries
  // exhausted) publishes stage `escalated`, status `blocked` and no `waitingFor`.
  // None of the seven tasks escalated that way on tavya.io had an inbox row, so
  // nobody was ever told; the task looked like it simply kept failing.
  it('asks a person about a task its workflow escalated, once, until it is retried', async () => {
    const f = (await fixture(open));
    const escalated = { stage: 'escalated', status: 'blocked', error: 'infrastructure: fetch failed (still failing after 5 waits)' };
    (await f.view(escalated));
    const first = (await f.inbox());
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ kind: 'escalated', actionable: true, unread: true });
    for (let i = 0; i < 3; i++) (await f.view(escalated));
    expect((await f.inbox()).map((item) => item.id)).toEqual([first[0]!.id]);
    const deliveries = (await f.store.db.prepare('SELECT COUNT(*) c FROM delivery_outbox WHERE inboxId=?').get(first[0]!.id)) as any;
    expect(Number(deliveries.c)).toBeLessThanOrEqual(3); // one per channel, not one per tick
    (await f.store.pruneStaleInbox());
    expect((await f.inbox())).toHaveLength(1);
    // A person's Retry resumes the failed stage: the ask is answered.
    (await f.view({ stage: 'do', status: 'active' }));
    expect((await f.inbox())).toEqual([]);
  });

  it('backfills an escalation whose notification an older build never raised, quietly', async () => {
    const f = (await fixture(open));
    const view = { taskId: f.task.id, title: f.task.title, workflow: f.task.workflow, stage: 'escalated', status: 'blocked',
      messages: [], actions: [], state: {}, updatedAt: Date.now() } as any;
    (await f.store.saveView(f.task.id, view, undefined, undefined, undefined, PUBLISHED));
    expect((await f.inbox())).toEqual([]);
    (await f.store.pruneStaleInbox());
    const items = (await f.inbox());
    expect(items.map((item) => item.kind)).toEqual(['escalated']);
    // Boot reconciliation surfaces it in the inbox without emailing about the past.
    const deliveries = (await f.store.db.prepare('SELECT COUNT(*) c FROM delivery_outbox WHERE inboxId=?').get(items[0]!.id)) as any;
    expect(Number(deliveries.c)).toBe(0);
    (await f.store.pruneStaleInbox());
    expect((await f.inbox())).toHaveLength(1);
  });

  it('removes an ask once the task stops waiting on a human', async () => {
    const f = (await fixture(open));
    (await f.view(humanWait('review')));
    expect((await f.inbox())).toHaveLength(1);
    (await f.view({ stage: 'merge', status: 'waiting', waitingFor: { kind: 'mergeSlot' } }));
    expect((await f.inbox())).toEqual([]);
  });

  it('clears every ask when the task finishes and leaves one update', async () => {
    const f = (await fixture(open));
    (await f.store.subscribeTask(f.task.id, { kind: 'user', userId: 'reviewer' }));
    (await f.view(humanWait('review')));
    expect((await f.inbox())).toHaveLength(1);
    (await f.view({ stage: 'done', status: 'done' }));
    expect((await f.inbox()).map((item) => item.kind)).toEqual(['update']);
    expect((await f.inbox())[0]).toMatchObject({ actionable: false });
    // A duplicate terminal event (a finishing task emits several) is not news twice.
    (await f.view({ stage: 'done', status: 'done' }));
    expect((await f.inbox())).toHaveLength(1);
    // ...and once the task runs again its old outcome stops being current.
    (await f.view({ stage: 'do', status: 'active' }));
    expect((await f.inbox())).toEqual([]);
  });

  it('supersedes the previous ask on the same task rather than stacking asks', async () => {
    const f = (await fixture(open));
    (await f.store.setTaskResponsibility(f.task.id, { assignee: { kind: 'user', userId: 'reviewer' } }));
    expect((await f.inbox()).map((item) => item.kind)).toEqual(['assigned']);
    (await f.view(humanWait('review')));
    expect((await f.inbox()).map((item) => item.kind)).toEqual(['review-requested']);
  });

  it('keeps a pending request’s row beside a newer question, and boot lists again one an older build replaced (pramana#292)', async () => {
    const f = (await fixture(open));
    try {
      const card = async (requestId: string) => {
        // The card's own record (open), as McpElicitations keeps it.
        (await f.store.kvSet(`mcp-elicitation:${f.task.id}:${requestId}`, JSON.stringify({ id: requestId, taskId: f.task.id,
          organizationId: f.organization.id, status: 'open', request: { mode: 'form', message: 'Continue?' }, source: { kind: 'browser', label: 'Browser' }, createdAt: Date.now() })));
        (await f.store.appendEvent({ taskId: f.task.id, type: 'mcp.elicitation-requested', ts: Date.now(),
          payload: { requestId, recipients: ['reviewer'], urgency: 'high' } }));
      };
      (await card('el_1'));
      (await f.store.appendEvent({ taskId: f.task.id, type: 'task.escalated', ts: Date.now(), payload: { audience: ['user:reviewer'], detail: 'Which one?' } }));
      expect((await f.inbox()).map((item) => item.kind).sort()).toEqual(['approval-requested', 'escalated']);
      expect([...(await f.store.attentionAsks('reviewer', f.organization.id)).keys()]).toEqual([f.task.id]);

      // As an older build left it: the question replaced the card's row.
      (await (f.store as any).deleteInbox("taskId=? AND kind='approval-requested'", [f.task.id]));
      const done = (await f.other('Shipped', { status: 'done', stage: 'done' }));
      (await f.store.appendEvent({ taskId: done.task.id, type: 'mcp.elicitation-requested', ts: Date.now(), payload: { requestId: 'el_done', recipients: ['reviewer'] } }));
      (await (f.store as any).deleteInbox('taskId=?', [done.task.id]));
      (await card('el_2'));
      (await f.store.appendEvent({ taskId: f.task.id, type: 'mcp.elicitation-resolved', ts: Date.now(), payload: { requestId: 'el_2', action: 'accept' } }));
      (await (f.store as any).deleteInbox("taskId=? AND kind='approval-requested'", [f.task.id]));
      expect((await f.store.restoreRequestRows())).toBe(1);
      const restored = (await f.inbox()).find((item) => item.kind === 'approval-requested')!;
      expect(restored).toMatchObject({ taskId: f.task.id, unread: true, actionable: true, urgency: 'high' });
      // Quietly: nobody is notified again.
      const deliveries = (await (f.store as any).db.prepare('SELECT COUNT(*) n FROM delivery_outbox WHERE inboxId=?').get(restored.id)) as { n: number | string };
      expect(Number(deliveries.n)).toBe(0);
      // Idempotent, and part of every boot.
      (await f.store.pruneStaleInbox());
      expect((await f.inbox()).filter((item) => item.kind === 'approval-requested')).toEqual([restored]);
      expect((await f.store.restoreRequestRows())).toBe(0);

    } finally { (await f.store.close()); }
  });

  // Each request kind's own record decides whether boot lists it again: closed
  // without its closing event (an organization card's spend, #1566; an app connection
  // on a failed task), it is not; the same record open, it is.
  const REQUEST_KINDS: Array<{ kind: string; event: string; asks: Record<string, unknown>;
    record: (f: Awaited<ReturnType<typeof fixture>>, taskId: string, id: string, open: boolean) => Promise<string> }> = [
    { kind: 'permission', event: 'permission.approval-requested', asks: { recipients: ['reviewer'] }, record: async (f, taskId, id, open) => {
      (await f.store.kvSet(`permission:request:${f.organization.id}:${taskId}:${id}`, JSON.stringify({ id, taskId, capabilities: ['project:settings:write'],
        reason: 'Previews', status: open ? 'pending' : 'approved', createdAt: Date.now() }))); return id; } },
    { kind: 'credential', event: 'credential.approval-requested', asks: { audience: ['user:reviewer'] }, record: async (f, taskId, id, open) => {
      const key = `vault:requests:${f.organization.id}`;
      const all = JSON.parse((await f.store.kvGet(key)) ?? '[]');
      (await f.store.kvSet(key, JSON.stringify([...all, { id, taskId, mode: 'use', name: 'GitHub', status: open ? 'pending' : 'approved', createdAt: Date.now() }]))); return id; } },
    { kind: 'authorization', event: 'authorization.approval-requested', asks: { recipients: ['reviewer'] }, record: async (f, taskId, id, open) => {
      const key = `authorization:requests:${f.organization.id}`;
      const all = JSON.parse((await f.store.kvGet(key)) ?? '[]');
      (await f.store.kvSet(key, JSON.stringify([...all, { id, target: { kind: 'task', taskId }, authorization: { level: 'maintainer' }, reason: 'Ship',
        status: open ? 'pending' : 'approved', createdAt: Date.now() }]))); return id; } },
    { kind: 'repository-access', event: 'repository-access.approval-requested', asks: { recipients: ['reviewer'] }, record: async (f, taskId, id, open) => {
      (await f.store.kvSet(`repository-access:request:${f.organization.id}:${taskId}:${id}`, JSON.stringify({ id, organizationId: f.organization.id, taskId,
        login: 'bot', slug: 'acme/app', status: open ? 'pending' : 'approved', createdAt: Date.now() }))); return id; } },
    { kind: 'connection', event: 'connection.requested', asks: { audience: ['user:reviewer'] }, record: async (f, taskId, id, open) => {
      (await f.store.kvSet(`service-connection:${id}`, JSON.stringify({ id, taskId, organizationId: f.organization.id, toolkit: 'gmail', label: 'Gmail',
        status: open ? 'requested' : 'failed', createdAt: Date.now(), updatedAt: Date.now() }))); return id; } },
    { kind: 'elicitation', event: 'mcp.elicitation-requested', asks: { recipients: ['reviewer'] }, record: async (f, taskId, id, open) => {
      (await f.store.kvSet(`mcp-elicitation:${taskId}:${id}`, JSON.stringify({ id, taskId, organizationId: f.organization.id, status: open ? 'open' : 'expired',
        request: { mode: 'form', message: 'Continue?' }, source: { kind: 'browser', label: 'Browser' }, createdAt: Date.now() }))); return id; } },
    { kind: 'spend', event: 'spend.approval-requested', asks: { audience: ['user:reviewer'] }, record: async (f, taskId, _id, open) =>
      (await f.store.createPaymentSpendRequest({ organizationId: f.organization.id, projectId: f.project.id, taskId, amount: 500,
        status: open ? 'pending_approval' : 'settled' })).id },
    { kind: 'relay', event: 'relay.approval-requested', asks: { audience: ['user:reviewer'] }, record: async (f, taskId, id, open) => {
      (await f.store.kvSet(`relay:request:${id}`, JSON.stringify({ id, taskId, organizationId: f.organization.id, owner: 'reviewer', requester: 'owner',
        want: 'use', status: open ? 'pending' : 'withdrawn', createdAt: Date.now() }))); return id; } },
    { kind: 'environment', event: 'environment.approval-requested', asks: { audience: ['user:reviewer'] }, record: async (f, taskId, id, open) => {
      (await f.store.kvSet(`environment-change:${taskId}:${id}`, JSON.stringify({ id, taskId, organizationId: f.organization.id, projectId: f.project.id,
        via: 'approval', change: { setup: ['apt-get install -y jq'] }, before: {}, checks: [], status: open ? 'pending' : 'applied', createdAt: Date.now() }))); return id; } },
  ];
  for (const { kind, event, asks, record } of REQUEST_KINDS) {
    it(`boot lists again a ${kind} request only while its own record is open`, async () => {
      const f = (await fixture(open));
      try {
        const ask = async (open: boolean, failed = false) => {
          const { task } = (await f.other(`${kind} ${open}`, failed ? { status: 'failed', stage: 'do' } : { status: 'waiting', stage: 'do' }));
          const requestId = (await record(f, task.id, `req_${kind}_${open}_${failed}`, open));
          (await f.store.appendEvent({ taskId: task.id, type: event, ts: Date.now(), payload: { requestId, ...asks } }));
          // As an older build left it, or a request closed without its closing event: no row now.
          (await (f.store as any).deleteInbox('taskId=?', [task.id]));
          return task.id;
        };
        (await ask(false));
        expect((await f.store.restoreRequestRows())).toBe(0);
        // A failed task is left alone, open or not.
        (await ask(true, true));
        expect((await f.store.restoreRequestRows())).toBe(0);
        const taskId = (await ask(true));
        expect((await f.store.restoreRequestRows())).toBe(1);
        expect((await f.inbox()).filter((item) => item.taskId === taskId).map((item) => item.kind)).toEqual(['approval-requested']);
      } finally { (await f.store.close()); }
    });
  }

  it('keeps a relay approval (no `want`) as a pending approval, through boot', async () => {
    const f = (await fixture(open));
    try {
      (await f.store.appendEvent({ taskId: f.task.id, type: 'relay.approval-requested', ts: Date.now(),
        payload: { requestId: 'rrq_allow', ownerUserId: 'reviewer', audience: ['user:reviewer'] } }));
      expect((await f.inbox()).map((item) => item.kind)).toEqual(['approval-requested']);
      // Its task waits on a person: the approval stands for that hold, as for any request.
      (await f.view(humanWait('do')));
      expect((await f.inbox('owner'))).toEqual([]);
      (await f.store.pruneStaleInbox());
      expect((await f.inbox()).map((item) => item.kind)).toEqual(['approval-requested']);
    } finally { (await f.store.close()); }
  });

  it('drops an approval ask only once every request on the task is resolved', async () => {
    const f = (await fixture(open));
    const request = async (requestId: string) => (await f.store.appendEvent({ taskId: f.task.id,
      type: 'credential.approval-requested', ts: Date.now(), payload: { requestId, status: 'approval-needed' } }));
    const resolve = async (requestId: string) => (await f.store.appendEvent({ taskId: f.task.id,
      type: 'credential.approval-resolved', ts: Date.now(), payload: { requestId, action: 'task' } }));
    (await request('vreq_1'));
    (await request('vreq_2'));
    expect((await f.inbox('owner')).map((item) => item.kind)).toEqual(['approval-requested']);
    (await resolve('vreq_1'));
    expect((await f.inbox('owner')).map((item) => item.kind)).toEqual(['approval-requested']);
    (await resolve('vreq_2'));
    expect((await f.inbox('owner'))).toEqual([]);
  });

  it('leaves the approval ask in place while the task parks on a human for it', async () => {
    const f = (await fixture(open));
    (await f.store.appendEvent({ taskId: f.task.id, type: 'permission.approval-requested', ts: Date.now(),
      payload: { requestId: 'preq_1', recipients: ['reviewer'] } }));
    (await f.view(humanWait('do')));
    expect((await f.inbox()).map((item) => item.kind)).toEqual(['approval-requested']);
  });

  it.skipIf(name !== 'SQLite')('collapses and prunes a legacy event-per-row inbox on boot', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-inbox-mig-'));
    const dbPath = path.join(dir, 'karmax.db');
    const legacy = (await Store.create(dbPath));
    const organization = (await legacy.createOrganization({ name: 'Team', ownerUserId: 'owner' }));
    const project = (await legacy.createProject('App', {}, organization.id));
    const task = (await legacy.createTask({ projectId: project.id, title: 'Ship', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'ship it' }, createdBy: { kind: 'user', userId: 'owner' } }));
    const live = (await legacy.createTask({ projectId: project.id, title: 'Still going', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'go' }, createdBy: { kind: 'user', userId: 'owner' } }));
    const base = { taskId: task.id, title: 'Ship', workflow: 'software-dev', messages: [], actions: [], state: {}, updatedAt: 1 } as any;
    (await legacy.saveView(task.id, { ...base, stage: 'done', status: 'done' }, undefined, undefined, undefined, PUBLISHED));
    (await legacy.saveView(live.id, { ...base, taskId: live.id, stage: 'review', status: 'waiting',
      waitingFor: { kind: 'human', audience: ['@creator'] } }, undefined, undefined, undefined, PUBLISHED));
    // The shape older builds wrote: one row per event, none ever removed.
    (await legacy.db.exec('DROP INDEX idx_inbox_live'));
    for (let seq = 1; seq <= 40; seq++) {
      (await legacy.db.prepare(`INSERT INTO inbox (id, organizationId, userId, eventSeq, taskId, kind, unread, actionable, createdAt)
        VALUES (?, ?, 'owner', ?, ?, 'review-requested', 1, 1, ?)`)
        .run(`inbox_legacy_${seq}`, organization.id, seq, seq <= 30 ? task.id : live.id, 1000 + seq));
      (await legacy.db.prepare(`INSERT INTO delivery_outbox (id, inboxId, channel, state, attempts, nextAt, createdAt)
        VALUES (?, ?, 'browser', 'pending', 0, 0, 0)`).run(`delivery_legacy_${seq}`, `inbox_legacy_${seq}`));
    }
    (await legacy.close());

    const migrated = (await Store.create(dbPath));
    // Production defers inbox reconciliation until the gateway is ready.
    await migrated.pruneStaleInbox();
    const items = (await migrated.listInbox('owner', organization.id));
    expect(items).toHaveLength(1);                       // the finished task's 30 rows are gone
    expect(items[0]).toMatchObject({ taskId: live.id, kind: 'review-requested' });
    expect(items[0]!.createdAt).toBe(1031);              // the surviving row keeps the ask's true age
    // Deliveries never outlive the row they belong to: `claimDelivery` inner-joins
    // `inbox`, so an orphan would sit in the outbox forever.
    const orphans = (await migrated.db.prepare(`SELECT COUNT(*) c FROM delivery_outbox d
      LEFT JOIN inbox i ON i.id = d.inboxId WHERE i.id IS NULL`).get()) as any;
    expect(Number(orphans.c)).toBe(0);
    (await migrated.close());
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

/**
 * pramana#292 (2026-12-18): a task asked its person to turn on browsing through
 * their computer (a relay request with `want: online`) beside an app connection.
 * The person approved the connection; the task still read "Needs you: approval",
 * because the turn-on ask was filed as an approval (that nobody can give: it
 * ticks itself when the relay comes online). It is a step the person takes, so
 * it is a `needs-you` row of its own, beside any approval, never in place of one.
 */
describe.each(storeBackends)('browsing turn-on steps ($name)', ({ open }) => {
  const turnOn = (taskId: string, requestId = 'rrq_on', owner = 'owner') => ({ taskId, type: 'relay.approval-requested', ts: Date.now(),
    payload: { requestId, ownerUserId: owner, audience: [`user:${owner}`], ask: 'Turn on browsing through your computer (as Owner)', want: 'online' } });
  const settled = (taskId: string, requestId = 'rrq_on', type = 'relay.approval-resolved') => ({ taskId, type, ts: Date.now(),
    payload: { requestId, ownerUserId: 'owner', action: type === 'relay.approval-dismissed' ? 'dismiss' : 'online', by: 'user:owner' } });
  const kinds = async (f: Awaited<ReturnType<typeof fixture>>, userId = 'owner') =>
    (await f.inbox(userId)).filter((item) => item.actionable).map((item) => item.kind).sort();

  it('lists a turn-on ask as a step of its own, which the relay coming online ticks', async () => {
    const f = (await fixture(open));
    try {
      (await f.store.appendEvent(turnOn(f.task.id)));
      expect((await kinds(f))).toEqual(['needs-you']);
      const [row] = (await f.inbox('owner'));
      // What the person reads and hears: a step, in the ask's own words; never "Approve".
      expect((await f.store.inboxAsks([row!])).get(row!.id)).toBe('Turn on browsing through your computer (as Owner)');
      expect((await f.store.inboxAlerts([row!])).get(row!.id)?.title).toMatch(/^Turn on browsing for #\d+$/);
      (await f.store.appendEvent(settled(f.task.id)));
      expect((await f.inbox('owner'))).toEqual([]);
    } finally { (await f.store.close()); }
  });

  it('keeps the step when the approval asked before it is given (pramana#292)', async () => {
    const f = (await fixture(open));
    try {
      (await f.store.appendEvent({ taskId: f.task.id, type: 'connection.requested', ts: Date.now(),
        payload: { requestId: 'conn_gmail', toolkit: 'gmail', audience: ['user:owner'] } }));
      (await f.store.appendEvent(turnOn(f.task.id)));
      expect((await kinds(f))).toEqual(['approval-requested', 'needs-you']);
      (await f.store.appendEvent({ taskId: f.task.id, type: 'connection.resolved', ts: Date.now(),
        payload: { requestId: 'conn_gmail', status: 'active' } }));
      // The approval is given: no "approval" is left, only the step.
      expect((await kinds(f))).toEqual(['needs-you']);
      (await f.store.pruneStaleInbox());
      expect((await kinds(f))).toEqual(['needs-you']);
      (await f.store.appendEvent(settled(f.task.id)));
      expect((await kinds(f))).toEqual([]);
    } finally { (await f.store.close()); }
  });

  it('keeps an approval asked after the step until it is given, whenever the step ticks', async () => {
    const f = (await fixture(open));
    try {
      (await f.store.appendEvent(turnOn(f.task.id)));
      (await f.store.appendEvent({ taskId: f.task.id, type: 'permission.approval-requested', ts: Date.now(),
        payload: { requestId: 'preq_1', recipients: ['owner'] } }));
      expect((await kinds(f))).toEqual(['approval-requested', 'needs-you']);
      (await f.store.appendEvent(settled(f.task.id)));
      expect((await kinds(f))).toEqual(['approval-requested']);
      (await f.store.appendEvent({ taskId: f.task.id, type: 'permission.approval-resolved', ts: Date.now(),
        payload: { requestId: 'preq_1', action: 'approve' } }));
      expect((await kinds(f))).toEqual([]);
    } finally { (await f.store.close()); }
  });

  it('drops the step when the person puts it aside (Ignore)', async () => {
    const f = (await fixture(open));
    try {
      (await f.store.appendEvent(turnOn(f.task.id)));
      (await f.store.appendEvent(settled(f.task.id, 'rrq_on', 'relay.approval-dismissed')));
      expect((await kinds(f))).toEqual([]);
    } finally { (await f.store.close()); }
  });

  it('does not keep a hold on the same task off the person’s list', async () => {
    const f = (await fixture(open));
    try {
      (await f.store.appendEvent(turnOn(f.task.id)));
      (await f.view({ status: 'waiting', waitingFor: { kind: 'human', audience: ['@creator'] } }));
      expect((await kinds(f))).toEqual(['escalated', 'needs-you']);
      // A build that never listed the hold: the boot backfill lists it beside the step.
      (await (f.store as any).deleteInbox("taskId=? AND kind='escalated'", [f.task.id]));
      (await f.store.pruneStaleInbox());
      expect((await kinds(f))).toEqual(['escalated', 'needs-you']);
    } finally { (await f.store.close()); }
  });

  it('moves a turn-on ask an older build filed as an approval to a step at boot, once', async () => {
    const f = (await fixture(open));
    try {
      const db = (f.store as any).db;
      // As older builds left #292: the approval row, pointed at the turn-on ask,
      // after the connection beside it was approved.
      (await f.store.appendEvent({ taskId: f.task.id, type: 'connection.requested', ts: Date.now(),
        payload: { requestId: 'conn_gmail', toolkit: 'gmail', audience: ['user:owner'] } }));
      const seq = (await f.store.appendEvent({ ...turnOn(f.task.id), type: 'relay.legacy-placeholder' }));
      (await f.store.appendEvent({ taskId: f.task.id, type: 'connection.resolved', ts: Date.now(), payload: { requestId: 'conn_gmail' } }));
      (await (f.store as any).deleteInbox('taskId=?', [f.task.id]));
      (await db.prepare("UPDATE events SET type='relay.approval-requested' WHERE seq=?").run(seq));
      (await db.prepare(`INSERT INTO inbox (id, organizationId, userId, eventSeq, taskId, kind, urgency, unread, actionable, createdAt, readAt)
        VALUES ('inbox_legacy', ?, 'owner', ?, ?, 'approval-requested', 2, 0, 1, 1000, 2000)`).run(f.organization.id, seq, f.task.id));
      // A second task whose person was asked for a real approval as well: that approval stays, the step joins it.
      const both = (await f.other('Both', {}));
      const legacySeq = (await f.store.appendEvent({ ...turnOn(both.task.id, 'rrq_both'), type: 'relay.legacy-placeholder' }));
      (await f.store.appendEvent({ taskId: both.task.id, type: 'permission.approval-requested', ts: Date.now(),
        payload: { requestId: 'preq_both', recipients: ['owner'] } }));
      (await db.prepare("UPDATE events SET type='relay.approval-requested' WHERE seq=?").run(legacySeq));

      (await f.store.pruneStaleInbox());
      const first = (await f.inbox('owner'));
      const rows = (taskId: string) => first.filter((item) => item.taskId === taskId && item.actionable).map((item) => item.kind).sort();
      expect(rows(f.task.id)).toEqual(['needs-you']);
      expect(rows(both.task.id)).toEqual(['approval-requested', 'needs-you']);
      // Moved, not raised again: the row keeps its age and read state, and nobody is notified.
      const moved = first.find((item) => item.taskId === f.task.id)!;
      expect(moved).toMatchObject({ id: 'inbox_legacy', createdAt: 1000, unread: false });
      const deliveries = (await db.prepare('SELECT COUNT(*) n FROM delivery_outbox d JOIN inbox i ON i.id=d.inboxId WHERE i.kind=?').get('needs-you')) as { n: number | string };
      expect(Number(deliveries.n)).toBe(0);

      // Idempotent: a second boot changes nothing.
      (await f.store.pruneStaleInbox());
      const strip = (items: typeof first) => items.map(({ id, kind, taskId, eventSeq, unread, actionable, createdAt }) => ({ id, kind, taskId, eventSeq, unread, actionable, createdAt }))
        .sort((a, b) => a.id.localeCompare(b.id));
      expect(strip((await f.inbox('owner')))).toEqual(strip(first));

      // Once the relay comes online, both steps go and the real approval stays.
      (await f.store.appendEvent(settled(f.task.id)));
      (await f.store.appendEvent(settled(both.task.id, 'rrq_both')));
      (await f.store.pruneStaleInbox());
      expect((await f.inbox('owner')).filter((item) => item.actionable).map((item) => [item.taskId, item.kind]))
        .toEqual([[both.task.id, 'approval-requested']]);
    } finally { (await f.store.close()); }
  });
});

/**
 * Urgency is how loudly an ask asks. The requester states it once; the inbox
 * orders by it before anything else, so the thing that most needs a person is
 * the thing they see first.
 */
describe.each(storeBackends)('inbox urgency ($name)', ({ name, open }) => {
  it('gives each kind of ask a sensible level when nobody said', async () => {
    // An approval blocks an agent on a person: it is the one ask that starts high.
    const approval = (await fixture(open));
    (await approval.store.appendEvent({ taskId: approval.task.id, type: 'credential.approval-requested',
      ts: Date.now(), payload: { requestId: 'vreq_1', status: 'approval-needed' } }));
    expect((await approval.inbox('owner'))[0]).toMatchObject({ kind: 'approval-requested', urgency: 'high' });

    const review = (await fixture(open));
    (await review.view(humanWait('review')));
    expect((await review.inbox())[0]).toMatchObject({ kind: 'review-requested', urgency: 'normal' });

    // An outcome report asks nothing of anyone, so it sits at the bottom.
    const outcome = (await fixture(open));
    (await outcome.store.subscribeTask(outcome.task.id, { kind: 'user', userId: 'reviewer' }));
    (await outcome.view({ stage: 'done', status: 'done' }));
    expect((await outcome.inbox())).toEqual([expect.objectContaining({ kind: 'update', urgency: 'low' })]);
  });

  it('takes the urgency the agent stated, and keeps it while the ask is restated', async () => {
    const f = (await fixture(open));
    (await f.store.appendEvent({ taskId: f.task.id, type: 'task.escalated', ts: Date.now(),
      payload: { audience: ['user:reviewer'], detail: 'the disk is filling up', urgency: 'critical' } }));
    expect((await f.inbox())[0]).toMatchObject({ kind: 'escalated', urgency: 'critical' });

    // The lifecycle ticks that follow restate the same ask and carry no urgency.
    // They must not quietly demote it back to the kind's default.
    (await f.view(humanWait('do')));
    (await f.view(humanWait('do')));
    expect((await f.inbox())).toHaveLength(1);
    expect((await f.inbox())[0]).toMatchObject({ urgency: 'critical' });

    // Nonsense is not an error — urgency is advisory metadata and must never be
    // the reason an escalation fails to reach anyone.
    const g = (await fixture(open));
    (await g.store.appendEvent({ taskId: g.task.id, type: 'task.escalated', ts: Date.now(),
      payload: { audience: ['user:reviewer'], detail: 'hi', urgency: 'EXTREMELY' } }));
    expect((await g.inbox())[0]).toMatchObject({ urgency: 'normal' });
  });

  // `pause` with needs_input raises its ask through the task's own view, not a
  // separate event: the published lifecycle tick is what carries its urgency.
  it('takes the urgency a paused agent stated on its Needs input hold', async () => {
    const f = (await fixture(open));
    const ask = { stage: 'do', status: 'waiting', waitingFor: { kind: 'human', audience: ['user:reviewer'],
      detail: 'Which region?', until: Date.now() + 3_600_000, urgency: 'high' } };
    (await f.store.saveView(f.task.id, { taskId: f.task.id, title: f.task.title, workflow: f.task.workflow,
      messages: [], actions: [], state: {}, updatedAt: Date.now(), ...ask } as any));
    expect((await f.inbox())).toEqual([expect.objectContaining({ kind: 'escalated', urgency: 'high', actionable: true })]);
    // It carries on without an answer: the ask is withdrawn.
    (await f.store.saveView(f.task.id, { taskId: f.task.id, title: f.task.title, workflow: f.task.workflow,
      messages: [], actions: [], state: {}, updatedAt: Date.now(), stage: 'do', status: 'active' } as any));
    expect((await f.inbox())).toEqual([]);
  });

  it('puts the most urgent ask first, whatever its age', async () => {
    const f = (await fixture(open));
    const wait = { status: 'waiting', waitingFor: { kind: 'human', audience: ['user:reviewer'] } };
    const raise = async (title: string, urgency: string | undefined, ts: number) => {
      const { task } = (await f.other(title, { stage: 'do', ...wait }));
      (await f.store.appendEvent({ taskId: task.id, type: 'task.escalated', ts,
        payload: { audience: ['user:reviewer'], detail: title, ...(urgency ? { urgency } : {}) } }));
    };
    (await raise('oldest, but critical', 'critical', 1_000));
    (await raise('newest, but low', 'low', 3_000));
    (await raise('middling', undefined, 2_000));
    (await raise('also critical, older', 'critical', 500));

    expect((await f.inbox()).map((item) => item.urgency)).toEqual(['critical', 'critical', 'normal', 'low']);
    // Ties fall back to recency, so equally urgent asks still read newest-first.
    expect((await f.inbox()).slice(0, 2).map((item) => item.createdAt)).toEqual([1_000, 500]);

    // A limit therefore truncates the quiet tail, never the loud head.
    expect((await f.store.listInbox('reviewer', f.organization.id, { limit: 1 }))[0])
      .toMatchObject({ urgency: 'critical', createdAt: 1_000 });
  });

  it.skipIf(name !== 'SQLite')('adds the column to an inbox that predates it, reading old asks as normal', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-urgency-mig-'));
    const dbPath = path.join(dir, 'karmax.db');
    const before = (await Store.create(dbPath));
    const organization = (await before.createOrganization({ name: 'Team', ownerUserId: 'owner' }));
    const project = (await before.createProject('App', {}, organization.id));
    const task = (await before.createTask({ projectId: project.id, title: 'Ship', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'ship it' }, createdBy: { kind: 'user', userId: 'owner' } }));
    (await before.saveView(task.id, { taskId: task.id, title: 'Ship', workflow: 'software-dev', stage: 'review',
      status: 'waiting', waitingFor: { kind: 'human', audience: ['@creator'] },
      messages: [], actions: [], state: {}, updatedAt: 1 } as any, undefined, undefined, undefined, PUBLISHED));
    (await before.db.prepare(`INSERT INTO inbox (id, organizationId, userId, eventSeq, taskId, kind, unread, actionable, createdAt)
      VALUES ('inbox_old', ?, 'owner', 1, ?, 'review-requested', 1, 1, 1000)`).run(organization.id, task.id));
    // Exactly the schema shipped before urgency existed.
    (await before.db.exec('ALTER TABLE inbox DROP COLUMN urgency'));
    (await before.close());

    const migrated = (await Store.create(dbPath));
    expect((await migrated.listInbox('owner', organization.id))).toEqual([
      expect.objectContaining({ id: 'inbox_old', urgency: 'normal' }),
    ]);
    (await migrated.close());
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe.each(storeBackends)('bulk inbox reads (UI-18) ($name)', ({ open }) => {
  it('updates only requested rows owned by the caller in the specified organization', async () => {
    const f = await fixture(open);
    try {
      await f.view(humanWait('review'));
      const [item] = await f.inbox();
      expect(await f.store.markInboxMany('reviewer', 'another-org', [item!.id])).toEqual([]);
      expect(await f.store.markInboxMany('another-user', f.organization.id, [item!.id])).toEqual([]);
      expect((await f.inbox())[0]!.unread).toBe(true);
      expect(await f.store.markInboxMany('reviewer', f.organization.id, [item!.id, 'missing']))
        .toEqual([expect.objectContaining({ id: item!.id, unread: false })]);
      expect((await f.inbox())[0]!.unread).toBe(false);
      expect(await f.store.markInboxMany('reviewer', f.organization.id, [])).toEqual([]);
    } finally { await f.store.close(); }
  });

  // GET /api/inbox read each row's event on its own, twice (its ask, its alert): 300 statements for 150 rows (#1895).
  it('reads the events of every row at once, each the same as alone', async () => {
    const f = await fixture(open);
    try {
      for (let i = 0; i < 12; i++) {
        const { task } = await f.other(`Ask ${i}`, { status: 'waiting', waitingFor: { kind: 'human', audience: ['user:reviewer'], detail: `Which way, ${i}?` } });
        await f.store.appendEvent({ taskId: task.id, type: 'view.updated', ts: Date.now(),
          payload: { stage: 'do', status: 'waiting', waitingFor: 'human', waitingDetail: `Which way, ${i}?` } });
      }
      await f.store.appendEvent({ taskId: f.task.id, type: 'permission.approval-requested', ts: Date.now(),
        payload: { requestId: 'request', recipients: ['reviewer'], ask: 'Let agents use **example.org**?' } });
      const rows = await f.inbox();
      expect(rows.length).toBeGreaterThanOrEqual(13);
      const alone = { asks: new Map<string, string>(), alerts: new Map<string, unknown>() };
      for (const row of rows) {
        for (const [id, text] of await f.store.inboxAsks([row])) alone.asks.set(id, text);
        for (const [id, alert] of await f.store.inboxAlerts([row], 'tavya')) alone.alerts.set(id, alert);
      }
      const reads = vi.spyOn((f.store as any).db, 'prepare');
      const asks = await f.store.inboxAsks(rows);
      const alerts = await f.store.inboxAlerts(rows, 'tavya');
      expect(reads.mock.calls.length).toBeLessThanOrEqual(6);
      reads.mockRestore();
      expect(asks).toEqual(alone.asks);
      expect(alerts).toEqual(alone.alerts);
      expect([...asks.values()]).toContain('Let agents use example.org?');
      // A row whose event belongs to another task says nothing of that event.
      expect(await f.store.eventsAt([{ taskId: 'task_other', seq: rows[0]!.eventSeq }])).toEqual(new Map());
    } finally { await f.store.close(); }
  });
});

/**
 * A task someone cancelled themselves is not news to them (the hourly smoke
 * check cancels its own task with its person's token, and each one landed in
 * their bell as "cancelled"). Others subscribed still hear of it. The cancel
 * is recorded when the workflow has accepted it, so the task may already have
 * ended by then: either order leaves the canceller nothing to read.
 */
describe.each(storeBackends)('own cancellation ($name)', ({ open }) => {
  const cancelRequested = (f: Awaited<ReturnType<typeof fixture>>, payload: Record<string, unknown>) =>
    f.store.appendEvent({ taskId: f.task.id, type: 'task.cancel-requested', ts: Date.now(), payload });

  it('tells subscribers, not the person who cancelled it', async () => {
    const f = await fixture(open);
    try {
      await f.store.subscribeTask(f.task.id, { kind: 'user', userId: 'reviewer' });
      await cancelRequested(f, { by: 'owner' });
      await f.view({ stage: 'cancelled', status: 'cancelled' });
      expect(await f.inbox('owner')).toEqual([]);
      expect((await f.inbox('reviewer')).map((item) => item.kind)).toEqual(['update']);
    } finally { await f.store.close(); }
  });

  it('withdraws the news when the cancel is recorded after the task ended', async () => {
    const f = await fixture(open);
    try {
      await f.store.subscribeTask(f.task.id, { kind: 'user', userId: 'reviewer' });
      await f.view({ stage: 'cancelled', status: 'cancelled' });
      expect((await f.inbox('owner')).map((item) => item.kind)).toEqual(['update']);
      await cancelRequested(f, { by: 'owner' });
      expect(await f.inbox('owner')).toEqual([]);
      expect((await f.inbox('reviewer')).map((item) => item.kind)).toEqual(['update']);
    } finally { await f.store.close(); }
  });

  it('still tells everyone when nobody in particular cancelled it', async () => {
    const f = await fixture(open);
    try {
      await cancelRequested(f, {});
      await f.view({ stage: 'cancelled', status: 'cancelled' });
      expect((await f.inbox('owner')).map((item) => item.kind)).toEqual(['update']);
    } finally { await f.store.close(); }
  });
});

/**
 * Archiving a task is how a person says they are done with it, so its end is
 * not news to them: the hourly smoke check archives each of its tasks with its
 * person's token, and each one that ended Done by itself landed in their bell.
 * This holds for every archive, not only the smoke check's. Others subscribed
 * still hear of it, and only the "finished" row goes: an ask stays an ask.
 * Archive and end come in either order; unarchiving makes the end news again.
 */
describe.each(storeBackends)('own archiving ($name)', ({ open }) => {
  const archived = (f: Awaited<ReturnType<typeof fixture>>, payload: Record<string, unknown>) =>
    f.store.appendEvent({ taskId: f.task.id, type: 'task.archived', ts: Date.now(), payload });

  it('tells subscribers, not the person who archived it', async () => {
    const f = await fixture(open);
    try {
      await f.store.subscribeTask(f.task.id, { kind: 'user', userId: 'reviewer' });
      await archived(f, { by: 'owner', archived: true });
      await f.view({ stage: 'done', status: 'done' });
      expect(await f.inbox('owner')).toEqual([]);
      expect((await f.inbox('reviewer')).map((item) => item.kind)).toEqual(['update']);
    } finally { await f.store.close(); }
  });

  it('withdraws the news when it is archived after it ended', async () => {
    const f = await fixture(open);
    try {
      await f.store.subscribeTask(f.task.id, { kind: 'user', userId: 'reviewer' });
      await f.view({ stage: 'done', status: 'done' });
      expect((await f.inbox('owner')).map((item) => item.kind)).toEqual(['update']);
      await archived(f, { by: 'owner', archived: true });
      expect(await f.inbox('owner')).toEqual([]);
      expect((await f.inbox('reviewer')).map((item) => item.kind)).toEqual(['update']);
    } finally { await f.store.close(); }
  });

  it('is news again to whoever unarchived it before it ended', async () => {
    const f = await fixture(open);
    try {
      await archived(f, { by: 'owner', archived: true });
      await archived(f, { by: 'owner', archived: false });
      await f.view({ stage: 'done', status: 'done' });
      expect((await f.inbox('owner')).map((item) => item.kind)).toEqual(['update']);
    } finally { await f.store.close(); }
  });

  it('still tells everyone when nobody in particular archived it', async () => {
    const f = await fixture(open);
    try {
      await archived(f, { archived: true });
      await f.view({ stage: 'done', status: 'done' });
      expect((await f.inbox('owner')).map((item) => item.kind)).toEqual(['update']);
    } finally { await f.store.close(); }
  });

  it('leaves an ask standing', async () => {
    const f = await fixture(open);
    try {
      await f.view(humanWait('review'));
      expect((await f.inbox('reviewer')).map((item) => item.kind)).toEqual(['review-requested']);
      await f.store.appendEvent({ taskId: f.task.id, type: 'task.archived', ts: Date.now(), payload: { by: 'reviewer', archived: true } });
      expect((await f.inbox('reviewer')).map((item) => item.kind)).toEqual(['review-requested']);
    } finally { await f.store.close(); }
  });
});
