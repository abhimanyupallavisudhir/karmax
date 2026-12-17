import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

/**
 * Task #1205: a request an Authorizer decides shows it at work, in the task's
 * conversation and its Status card (Needs you) — "✦ Authorizer deciding…" linked to the task it
 * decides in, then "✦ Approved by the Authorizer · for this task" with its reason
 * behind an ⓘ. The console's own markup and CSS, with the gateway's answers
 * stubbed. SHOTS=<dir> writes avatar-deciding.png and avatar-approved.png.
 */
it('shows the Authorizer deciding, then what it decided, how far and why', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1060, height: 560 }, deviceScaleFactor: 2 });
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('http://avatar.test/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<body class="avatar-shot"><div class="shot">
        <main class="shot-main"><div class="msg agent"><div class="role">Agent</div><div class="md"><p>I need to sign in to App Store Connect to upload the build; I’ve asked for the Apple ID.</p></div></div><div id="app"></div></main>
        <aside class="tp-rail shot-rail" id="rail"></aside></div><div id="modal-root"></div><div id="toast"></div></body>` });
      if (url.pathname.startsWith('/fonts/')) return route.fulfill({ body: fs.readFileSync(`web${url.pathname}`) });
      // The Authorizer's money pill (wiki features/approval-budgets): none set, so none shows.
      if (url.pathname.endsWith('/approval-budgets')) return route.fulfill({ contentType: 'application/json', body: '{}' });
      throw new Error(`Unexpected request: ${url}`);
    });
    await page.goto('http://avatar.test/');
    await page.addStyleTag({ content: fs.readFileSync('web/styles.css', 'utf8') });
    // Just the frame: a conversation beside its rail, as on a task page.
    await page.addStyleTag({ content: `.shot { display: grid; grid-template-columns: minmax(0, 1fr) 300px; gap: 28px; padding: 24px 28px; align-items: start; }
      .shot-main { display: flex; flex-direction: column; gap: 14px; } .shot-rail { border-left: 1px solid var(--line); padding-left: 20px; }` });
    await page.addScriptTag({ content: fs.readFileSync('web/totp-qr.js', 'utf8') });
    await page.addScriptTag({ content: fs.readFileSync('web/markdown.js', 'utf8') });
    await page.addScriptTag({ content: fs.readFileSync('web/recipients.js', 'utf8') });
    await page.addScriptTag({ content: fs.readFileSync('web/app.js', 'utf8').replace(/^boot\(\)\.catch\(.*$/m, '') });
    const deciding = { state: 'deciding', avatarId: 'task_judge', taskId: 'task_16', num: 16, projectId: 'proj_ceo' };
    const approved = { ...deciding, state: 'approved', scope: 'for this task',
      reason: 'Jane is shipping the iOS build Abhimanyu asked for, and App Store Connect needs the Apple ID.' };
    const render = async (decision: Record<string, unknown>, settled: boolean) => page.evaluate(async ({ decision, settled }) => {
      await (globalThis as any).eval(`(() => {
        const decision = ${JSON.stringify(decision)};
        const settled = ${JSON.stringify(settled)};
        Object.assign(S, { user: { id: 'abhi' }, organizationId: 'org',
          organizations: [{ id: 'org', slug: 'acme', name: 'Acme' }],
          projects: [{ id: 'proj_app', name: 'App', slug: 'app', organizationId: 'org' }, { id: 'proj_ceo', name: 'CEO', slug: 'ceo', organizationId: 'org' }],
          approvalItems: [{ id: 'item', label: 'general/apple_id', type: 'login' }], taskEvents: [], sessions: {}, meta: {},
          selected: 'task_1190', projectId: 'proj_app', statusFolds: settled ? { task_1190: new Set(['seen:you']) } : {} });
        const request = { id: 'vreq', taskId: 'task_1190', itemId: 'item', mode: 'use', why: 'Sign in to App Store Connect to upload the build',
          ask: 'Let Jane’s task #1190 use Abhimanyu’s general/apple_id login?', owner: { name: 'Abhimanyu' }, requester: { name: 'Jane' },
          status: settled ? 'granted' : 'pending', avatarDecision: decision,
          // What the server says the owner may do (the permission engine's flags; none shows no button).
          ...(settled ? {} : { mayApprove: true, mayDeny: true }),
          ...(settled ? { resolution: { action: 'task', by: 'avatar:task_judge' }, decidedBy: { by: 'avatar:task_judge', label: 'Authorizer Approve agent requests on your behalf (risky)', taskId: 'task_16', num: 16 } } : {}) };
        S.approvalRequests = [request];
        const item = { id: 'credential:vreq', kind: 'credential', requestId: 'vreq', owner: 'you', section: 'you', title: request.ask, done: settled,
          createdAt: 1, avatarDecision: decision, ...(settled ? { doneByLabel: 'Authorizer', doneAt: Date.now() } : { mayDecide: true }) };
        const agent = { id: 'a1', owner: 'agent', section: 'work', status: 'working', title: 'Upload build 2.4 to TestFlight', done: false, createdAt: 2 };
        S.view = { taskId: 'task_1190', stage: 'do', status: settled ? 'active' : 'waiting', actions: [], transcripts: [], todos: { items: [item, agent] } };
        document.getElementById('app').innerHTML = settled
          ? '<div class="msg agent"><div class="role">Approval requests</div><div class="approval-list">' + credentialRequestRows(S.approvalRequests, S.approvalItems, { showEmpty: false, inTask: true }) + '</div></div>'
          : conversationApprovalRequests();
        document.getElementById('rail').innerHTML = statusSection(S.view);
      })()`);
    }, { decision, settled });

    // ── Deciding ────────────────────────────────────────────────────────────
    await render(deciding, false);
    const card = page.locator('#task-approval-requests [data-vreq="vreq"]');
    const chip = card.locator('.avatar-decision[data-state="deciding"] a.avatar-decision-link');
    expect(await chip.textContent()).toBe('✦Authorizer deciding…');
    expect(await chip.getAttribute('href')).toBe('/acme/ceo/tasks/16');
    expect(await chip.getAttribute('title')).toBe('#16 is deciding. You can still answer.');
    // The person may still answer it themself.
    expect(await card.locator('[data-vreq-act="task"]').isVisible()).toBe(true);
    const todo = page.locator('#task-status .todo-item[data-todo-id="credential:vreq"] .avatar-decision.compact[data-state="deciding"]');
    expect(await todo.textContent()).toBe('✦Authorizer deciding…');
    // Compact: one line beside the title, never a paragraph.
    expect((await todo.boundingBox())!.height).toBeLessThan(20);
    if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, 'avatar-deciding.png') });

    // ── Approved ────────────────────────────────────────────────────────────
    await render(approved, true);
    const decided = page.locator('.approval-history-row .avatar-decision[data-state="approved"]');
    // Its row says how far already ("Allowed for this task"): the chip does not repeat it.
    expect(await decided.locator('a.avatar-decision-link').textContent()).toBe('✦Approved by the Authorizer');
    expect(await page.locator('.approval-history-row').textContent()).toContain('Allowed for this task');
    expect(await decided.locator('a.avatar-decision-link').getAttribute('href')).toBe('/acme/ceo/tasks/16');
    const why = decided.locator('.info-dot');
    expect(await why.getAttribute('title')).toBe(approved.reason);
    // A tap (no hover on a phone) shows the reason.
    const shown: string[] = [];
    await page.exposeFunction('noteToast', (text: string) => { shown.push(text); });
    await page.evaluate(() => (globalThis as any).eval('toast = (text) => window.noteToast(text); installInfoDotTips();'));
    await why.click();
    await expect.poll(() => shown).toEqual([approved.reason]);
    const done = page.locator('#task-status .todo-done-list .avatar-decision.compact[data-state="approved"]');
    expect(await done.textContent()).toBe('✦Authorizer approved');
    expect(await done.getAttribute('title')).toBe(`“${approved.reason}” Decided in #16.`);
    if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, 'avatar-approved.png') });
    expect(errors).toEqual([]);
  } finally { await browser.close(); }
});
