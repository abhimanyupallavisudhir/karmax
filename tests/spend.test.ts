import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bootHarness, Harness } from './helpers/harness.js';

describe('request_spend through the agent loop (SPEC §7.6)', () => {
  let h: Harness;
  let base: string;
  let token: string;
  let projectId: string;
  let cardId: string;
  const auth = () => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });
  const J = (r: Response) => r.json() as Promise<any>;
  const get = (p: string) => fetch(`${base}${p}`, { headers: auth() }).then(J);
  const post = (p: string, b: any) => fetch(`${base}${p}`, { method: 'POST', headers: auth(), body: JSON.stringify(b) }).then(J);
  const poll = async (id: string, stage: string) => {
    for (let i = 0; i < 60; i++) {
      const v = await get(`/api/tasks/${id}`);
      if (v?.stage === stage) return v;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`${id} never reached ${stage}`);
  };

  beforeAll(async () => {
    h = await bootHarness('mock');
    const gw = await h.startGateway();
    base = gw.url;
    token = ((await (await fetch(`${base}/api/session`)).json()) as any).token;
    const repo = await h.makeRepo('spend');
    projectId = (await post('/api/projects', { name: 'Pay', config: { repos: [repo] } })).id;
    const card = await post('/api/cards', { scope: 'project', projectId, label: 'Ops', cap: 1000000 });
    cardId = card.id;
    (await h.store.setSettings(projectId, 'payments', { budget: null }));
    await post(`/api/cards/${cardId}/fund`, { amount: 500000 }); // $5,000.00
  }, 60_000);
  afterAll(async () => {
    await h?.stop();
  });

  it('grants a spend within funds and decrements the card', async () => {
    const t = await post(`/api/projects/${projectId}/tasks`, { workflow: 'just-do', params: { prompt: '@spend 2000 :: buy a widget' } });
    await poll(t.id, 'review');
    await post(`/api/tasks/${t.id}/signal`, { signal: 'confirm' });
    await poll(t.id, 'done');
    const cards = await get(`/api/cards?projectId=${projectId}`);
    expect(cards.find((c: any) => c.id === cardId).available).toBe(498000); // 500000 - 2000
    const events = await get(`/api/tasks/${t.id}/events?since=0`);
    expect(events.some((e: any) => e.type === 'spend.requested' && e.payload.status === 'granted')).toBe(true);
  });

  // A spend's one place to decide it is its Needs-you item (#1592): nothing is written into the review info.
  const spendItem = async (taskId: string) => ((await get(`/api/tasks/${taskId}/status`)).items ?? [])
    .find((item: any) => item.kind === 'spend');
  const act = (item: any, label: string) => {
    const action = item.actions.find((a: any) => a.label === label);
    return fetch(`${base}${action.route.path}`, { method: action.route.method, headers: auth(), body: JSON.stringify(action.route.body ?? {}) }).then(J);
  };

  it('surfaces needs_funding when the card is short', async () => {
    const t = await post(`/api/projects/${projectId}/tasks`, { workflow: 'just-do', params: { prompt: '@spend 600000 :: buy something expensive' } });
    const v = await poll(t.id, 'review');
    expect(JSON.stringify(v.reviewInfo ?? {})).not.toMatch(/Funding needed|"kind":"payment"/);
    const item = await spendItem(t.id);
    expect(item).toMatchObject({ section: 'you', done: false, mayDecide: true });
    // Which card and by how much (wiki features/payments § A card's limit too low); nothing failed, so no Retry.
    expect(item.title).toBe('Add $1,020.00 of test funds to “Ops” to pay $6,000.00');
    expect(item.line).toBe('Within budget · waiting for test funds on “Ops” ($4,980.00 left)');
    expect(item.actions.map((a: any) => a.label)).toEqual(['Add funds and pay']);
    const events = await get(`/api/tasks/${t.id}/events?since=0`);
    expect(events.some((e: any) => e.type === 'spend.requested' && e.payload.status === 'needs_funding')).toBe(true);
    // funds unchanged (no charge on a non-granted spend)
    const cards = await get(`/api/cards?projectId=${projectId}`);
    expect(cards.find((c: any) => c.id === cardId).available).toBe(498000);

    // One click adds exactly what is missing and pays: the durable request settles once, and the task retries.
    // The retried request_spend observes that settlement instead of charging a second time.
    const resolved = await act(item, 'Add funds and pay');
    expect(resolved.status).toBe('granted');
    const after = await get(`/api/cards?projectId=${projectId}`);
    expect(after.find((c: any) => c.id === cardId).available).toBe(0);
  });
  it('shows a spend waiting for approval while the turn still runs, and settles its buttons once approved', async () => {
    await post(`/api/cards/${cardId}/fund`, { amount: 10000 });
    const t = await post(`/api/projects/${projectId}/tasks`, { workflow: 'just-do', params: {
      prompt: '@spend 1200 :: a domain\n@sleep 6000', paymentPolicy: { cardIds: [cardId], budget: 0 } } });
    // The ask reaches the page as it is made: its Needs-you item, with its buttons,
    // and the task's label says so (#960: they needed a reload).
    let during: any;
    for (let i = 0; i < 80 && !during; i++) {
      const item = await spendItem(t.id);
      if (item?.actions?.length) during = item;
      else await new Promise((r) => setTimeout(r, 100));
    }
    expect(during, 'the spend never showed while the turn ran').toBeTruthy();
    expect((await get(`/api/tasks/${t.id}`)).stage).toBe('do');
    const needs = async () => (await get(`/api/tasks/${t.id}`)).needs?.kinds ?? [];
    for (let i = 0; i < 50 && !(await needs()).includes('spend'); i++) await new Promise((r) => setTimeout(r, 100));
    expect(await needs()).toContain('spend');
    const asked = await get(`/api/tasks/${t.id}/events?since=0`);
    const seen = asked.at(-1).seq;

    const first = await act(during, 'Approve');
    expect(first.status).toBe('granted');
    expect(first.resumed).toBe(true);
    // Every tab hears it, and what they read no longer asks (#960: approved twice).
    const after = await get(`/api/tasks/${t.id}/events?since=${seen}`);
    expect(after.some((e: any) => e.type === 'spend.approval-resolved')).toBe(true);
    const settled = await spendItem(t.id);
    expect(settled).toMatchObject({ done: true });
    // Decided: no Approve or Deny left; only master's No charge (wiki features/payments § Payments that didn't go through).
    expect((settled.actions ?? []).map((a: any) => a.label)).toEqual(['No charge']);
    for (let i = 0; i < 50 && (await needs()).length; i++) await new Promise((r) => setTimeout(r, 100));
    expect(await needs()).toEqual([]);
    // A second click (a stale page) changes nothing and tells the agent nothing.
    const second = await act(during, 'Approve');
    expect(second).toMatchObject({ resumed: false, alreadyResolved: true });
    const told = async () => (JSON.stringify(await get(`/api/tasks/${t.id}/conversation`)).match(/is approved and ready/g) ?? []).length;
    // The agent hears it once its 6 s sleep ends, which a slow runner takes longer
    // than 5 s to reach after the approval (CI #2983): wait for it, then for any repeat.
    for (let i = 0; i < 300 && !(await told()); i++) await new Promise((r) => setTimeout(r, 100));
    await new Promise((r) => setTimeout(r, 1000));
    expect(await told()).toBe(1);
    // The fill window opens at this approval, not at the ask (#1456).
    expect(JSON.stringify(await get(`/api/tasks/${t.id}/conversation`))).toContain('reserved for 30 minutes from this approval');
  }, 60_000);

  it('raises the task budget through HTTP and resumes the earliest payment without a separate approval', async () => {
    await post(`/api/cards/${cardId}/fund`, { amount: 10000 });
    const created = await post(`/api/projects/${projectId}/tasks`, { workflow: 'just-do', params: {
      prompt: '@spend 1500 :: budget approval', paymentPolicy: { cardIds: [cardId], budget: 1000 },
    } });
    await poll(created.id, 'review');
    const before = await get(`/api/tasks/${created.id}/payments`);
    expect(before).toMatchObject({ budget: 1000, spent: 0, cardIds: [cardId] });
    const response = await fetch(`${base}/api/tasks/${created.id}/payments`, { method: 'PUT', headers: auth(),
      body: JSON.stringify({ cardIds: [cardId], budget: 1500 }) });
    const after = await J(response);
    expect(response.status, JSON.stringify(after)).toBe(200);
    expect(after).toMatchObject({ budget: 1500, spent: 1500 });
    expect(after.released).toHaveLength(1);
    for (let i = 0; i < 60; i++) {
      const events = await get(`/api/tasks/${created.id}/events?since=0`);
      if (events.filter((event: any) => event.type === 'turn.prompt' && event.payload.role === 'do').length >= 2) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const resumed = await get(`/api/tasks/${created.id}/events?since=0`);
    expect(resumed.filter((event: any) => event.type === 'turn.prompt' && event.payload.role === 'do')).toHaveLength(2);
    const saved = (await h.store.getTask(created.id))!;
    expect((saved.params as any).paymentPolicy.budget).toBe(1500);
    // Retrying the edit cannot charge the already-resolved request again.
    const again = await fetch(`${base}/api/tasks/${created.id}/payments`, { method: 'PUT', headers: auth(),
      body: JSON.stringify({ cardIds: [cardId], budget: 1500 }) }).then(J);
    expect(again).toMatchObject({ spent: 1500, released: [] });
  });

  it('requires payment authority, rejects invalid policies and duplicate organization names', async () => {
    const created = await post(`/api/projects/${projectId}/tasks`, { workflow: 'just-do', draft: true, params: { prompt: 'Draft payment' } });
    const actor = (await h.tokens.mint({ taskId: created.id, projectId, profileId: 'test', principal: `task:${created.id}`, ceiling: ['task:read', 'task:edit', 'task:create'], grantorCaps: ['task:read', 'task:edit', 'task:create'] }));
    const headers = { authorization: `Bearer ${actor.token}`, 'content-type': 'application/json' };
    const readOnly = await fetch(`${base}/api/tasks/${created.id}/payments`, { headers }).then(J);
    expect(readOnly).toMatchObject({ spent: 0, canEdit: false });
    expect((await fetch(`${base}/api/tasks/${created.id}/payments`, { method: 'PUT', headers,
      body: JSON.stringify({ cardIds: [cardId], budget: 999999 }) })).status).toBe(403);
    expect((await fetch(`${base}/api/tasks/${created.id}/params`, { method: 'PATCH', headers,
      body: JSON.stringify({ params: { paymentPolicy: { cardIds: [cardId], budget: 999999 } } }) })).status).not.toBe(200);
    expect((await fetch(`${base}/api/tasks/${created.id}/payments`, { method: 'PUT', headers: auth(),
      body: JSON.stringify({ cardIds: [cardId], budget: -1 }) })).status).not.toBe(200);
    const duplicate = await post('/api/cards', { scope: 'organization', label: ' ops ', cap: 1000 });
    expect(duplicate.error).toMatch(/name.*unique/i);
    const otherProject = (await h.store.createProject('Another project', {}));
    const otherCard = await post('/api/cards', { scope: 'project', projectId: otherProject.id, label: 'Other', cap: 1000 });
    expect((await fetch(`${base}/api/tasks/${created.id}/payments`, { method: 'PUT', headers: auth(),
      body: JSON.stringify({ cardIds: [otherCard.id], budget: 100 }) })).status).not.toBe(200);
  });

  it('captures the zero organization default on new tasks', async () => {
    const project = (await h.store.createProject('Zero defaults', {}));
    const task = await post(`/api/projects/${project.id}/tasks`, { workflow: 'just-do', draft: true, params: { prompt: 'Default budget' } });
    expect(task.params.paymentPolicy.budget).toBe(0);
  });

  it('captures inherited defaults and preserves them when a draft is replaced', async () => {
    (await h.store.setSettings(projectId, 'payments', { cardIds: [cardId], budget: 4500 }));
    const task = await post(`/api/projects/${projectId}/tasks`, { workflow: 'just-do', draft: true, params: { prompt: 'Inherited payments' } });
    expect(task.params.paymentPolicy).toEqual({ cardIds: [cardId], budget: 4500, currency: 'usd' });
    (await h.store.setSettings(projectId, 'payments', { cardIds: [], budget: 0 }));
    const response = await fetch(`${base}/api/tasks/${task.id}/params`, { method: 'PATCH', headers: auth(),
      body: JSON.stringify({ params: { prompt: 'Edited prompt' }, replace: true }) });
    expect(response.status).toBe(200);
    expect(await get(`/api/tasks/${task.id}/payments`)).toMatchObject({ cardIds: [cardId], budget: 4500, spent: 0 });
    const next = await post(`/api/projects/${projectId}/tasks`, { workflow: 'just-do', draft: true, params: { prompt: 'New defaults' } });
    expect(next.params.paymentPolicy).toEqual({ cardIds: [], budget: 0, currency: 'usd' });
  });

});
