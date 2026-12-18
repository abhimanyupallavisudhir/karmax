import { afterAll, describe, expect, it } from 'vitest';
import { closeConsoleBrowser, consolePage } from './helpers/console-page.js';

afterAll(closeConsoleBrowser);

/**
 * The Queues page's Agent work (wiki features/quota-scheduling): running work,
 * then waiting work in the order it gets model quota, held work below a
 * divider; dragging a task between two others records that order, and its pin
 * returns it to the scheduler's own order.
 */
const row = (taskId: string, num: number, extra: Record<string, unknown> = {}) =>
  ({ taskId, root: taskId, projectId: 'p1', num, title: `Task ${num}`, priority: 'medium', ...extra });
const queue = {
  organizationId: 'org',
  running: [{ ...row('run', 1), turnId: 'r1', accountId: 'login:org:claude:a' }],
  waiting: [
    { ...row('next', 2, { priority: 'high' }), turnId: 'w1', status: 'next' },
    { ...row('sub', 5, { root: 'next', rootNum: 2, rootTitle: 'Task 2' }), turnId: 'w2', status: 'next' },
    { ...row('held', 3, { priority: 'low' }), turnId: 'w3', status: 'held', until: Date.UTC(2030, 0, 1, 14, 20) },
    { ...row('pinned', 4), turnId: 'w4', status: 'quota', until: Date.UTC(2030, 0, 1, 18, 50),
      pins: [{ above: 'held', below: 'pinned', by: 'user:1' }] },
    // Held where a login has quota, but a login out of quota resets sooner (#1378).
    { ...row('reset', 6, { priority: 'high' }), turnId: 'w6', status: 'held', until: Date.UTC(2030, 0, 1, 2, 10), untilReset: true },
  ],
};

describe('Agent work on the Queues page', () => {
  it('shows running work, then waiting trees in quota order with their sub-tasks, and a divider where holding back starts', async () => {
    const ui = await consolePage();
    const view = await ui.run<{ trees: string[]; subs: string[]; divider: number; status: string[]; pins: number }>(`
      S.agentWork = ${JSON.stringify(queue)};
      $('#main').innerHTML = agentWorkPanel();
      const rows = [...$('#main').querySelectorAll('.work-tree')];
      ({ trees: rows.map((r) => r.dataset.root),
         subs: [...$('#main').querySelectorAll('.work-sub')].map((r) => r.dataset.task),
         divider: [...$('#main').querySelector('.work-list').children].findIndex((e) => e.classList.contains('work-divider')),
         status: rows.map((r) => r.querySelector('.task-sub').textContent.trim()),
         pins: $('#main').querySelectorAll('[data-unpin]').length })
    `);
    expect(view.trees).toEqual(['run', 'next', 'held', 'pinned', 'reset']);
    expect(view.subs).toEqual(['sub']);
    // Running, the waiting tree that starts next, then the divider, then held and out-of-quota work.
    expect(view.divider).toBe(2);
    expect(view.status[0]).toBe('Running');
    expect(view.status[1]).toBe('Next');
    expect(view.status[2]).toMatch(/^Held until /);
    expect(view.status[3]).toMatch(/^Quota resets /);
    expect(view.status[4]).toMatch(/^Login resets ~/);
    expect(view.pins).toBe(1);
    expect(ui.errors).toEqual([]);
    await ui.close();
  });

  it('records a drop between two trees, and returns a pinned task to automatic order', async () => {
    const ui = await consolePage({ api: () => ({ ok: true }) });
    await ui.run(`
      S.agentWork = ${JSON.stringify(queue)};
      $('#main').innerHTML = '<div class="work-host">' + agentWorkPanel() + '</div>';
      wireAgentWork($('#main').querySelector('.work-list'));
    `);
    // Drag "pinned" (#4) up between "next" (#2) and "held" (#3).
    await ui.page.locator('.work-tree[data-root="pinned"]').dragTo(ui.page.locator('.work-tree[data-root="held"]'), { targetPosition: { x: 20, y: 4 } });
    await expect.poll(() => ui.calls.find((c) => c.method === 'POST' && c.path.startsWith('/api/scheduling/order'))?.body)
      .toEqual({ taskId: 'pinned', above: 'next', below: 'held' });
    await ui.page.locator('[data-unpin="pinned"]').click();
    await expect.poll(() => ui.calls.some((c) => c.method === 'DELETE' && c.path.startsWith('/api/scheduling/order/pinned'))).toBe(true);
    expect(ui.errors).toEqual([]);
    await ui.close();
  });

  it('runs a held task now from its row, and undoes that from the mark it leaves', async () => {
    const ui = await consolePage({ api: () => ({ ok: true }) });
    const marked = { ...queue, waiting: queue.waiting.map((w) => (w.taskId === 'held' ? { ...w, status: 'next', runNow: true } : w)) };
    // boot() installs the delegated handler; the test page does not boot.
    await ui.run(`
      installRunNow();
      S.tab = 'none';
      S.agentWork = ${JSON.stringify(queue)};
      $('#main').innerHTML = agentWorkPanel() + '<div id="marked">' + (S.agentWork = ${JSON.stringify(marked)}, agentWorkPanel()) + '</div>';
    `);
    // Only held trees offer it (one waiting for a login to reset is held too: Skip the queue starts it on the login kept back).
    expect(await ui.page.locator('#main > .work-list [data-run-now]').evaluateAll((bs) => bs.map((b) => b.getAttribute('data-run-now')))).toEqual(['held', 'reset']);
    await ui.page.locator('#main > .work-list [data-run-now="held"]').click();
    await expect.poll(() => ui.calls.some((c) => c.method === 'PUT' && c.path.startsWith('/api/scheduling/run-now/held'))).toBe(true);
    await ui.page.locator('#marked [data-run-now-undo="held"]').click();
    await expect.poll(() => ui.calls.some((c) => c.method === 'DELETE' && c.path.startsWith('/api/scheduling/run-now/held'))).toBe(true);
    expect(ui.errors).toEqual([]);
    await ui.close();
  });

  it('offers Skip the queue beside a held task\'s wait on its own page', async () => {
    const ui = await consolePage({ api: () => ({ ok: true }) });
    await ui.run(`installRunNow(); $('#main').innerHTML = conversationWaitNotice({ taskId: 't1',
      waitingFor: { kind: 'account', detail: 'Held for higher-priority work', until: Date.UTC(2030, 0, 1, 14, 20) } })`);
    expect(await ui.page.locator('.wait-notice').innerText()).toMatch(/^Held for higher-priority work until .*Skip the queue$/);
    await ui.page.locator('.wait-notice [data-run-now="t1"]').click();
    await expect.poll(() => ui.calls.some((c) => c.method === 'PUT' && c.path.startsWith('/api/scheduling/run-now/t1'))).toBe(true);
    expect(ui.errors).toEqual([]);
    await ui.close();
  });

  it('explains a held task\'s wait on its own page', async () => {
    const ui = await consolePage();
    const text = await ui.run<string>(`waitingText({ kind: 'account', detail: 'Held for higher-priority work', until: Date.UTC(2030, 0, 1, 14, 20) })`);
    expect(text).toMatch(/^Held for higher-priority work until /);
    await ui.close();
  });
});
