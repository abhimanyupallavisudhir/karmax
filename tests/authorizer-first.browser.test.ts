import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

/**
 * Authorizer first (wiki features/authorizer-first): while a
 * request's Authorizer decides it (`avatarDecision.hold`), its card says
 * "Authorizer deciding…" and keeps Approve and Deny behind one quiet "Decide
 * yourself"; the Status card lists it under a neutral "Authorizer deciding"
 * heading, not Needs you; the task's label says "Authorizer deciding" with no
 * urgency. Escalated (the Authorizer asked people), it is the normal ask again,
 * saying so. The console's own markup and CSS, with the gateway stubbed.
 * SHOTS=<dir> writes authorizer-first-*.png.
 */
it('holds the card while the Authorizer decides, then gives it back', async () => {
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
    const deciding = { state: 'deciding', avatarId: 'task_judge', taskId: 'task_16', num: 16, projectId: 'proj_ceo', hold: { until: Date.now() + 300_000 } };
    const escalated = { state: 'escalated', avatarId: 'task_judge', taskId: 'task_16', num: 16, projectId: 'proj_ceo', reason: 'Only Abhimanyu can say whether Jane may use his Apple ID.' };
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

    const card = page.locator('#task-approval-requests [data-vreq="vreq"]');
    const statusSection = (key: string) => page.locator(`#task-status .status-sec[data-section="${key}"]`);

    // ── Held ───────────────────────────────────────────────────────────────
    await render(deciding, false);
    const chip = card.locator('.avatar-decision[data-state="deciding"] a.avatar-decision-link');
    expect(await chip.textContent()).toBe('✦Authorizer deciding…');
    expect(await chip.getAttribute('title')).toBe('#16 is deciding. You’re told only if it needs you.');
    expect(await card.locator('[data-vreq-act="task"]').count()).toBe(0);
    const decide = card.locator('button.decide-yourself');
    expect(await decide.textContent()).toBe('Decide yourself');
    expect(await decide.getAttribute('title')).toBe('Decide now, instead of the Authorizer');
    // The Status card: under a neutral heading, not Needs you.
    expect(await statusSection('deciding').locator('.status-sh').textContent()).toBe('Authorizer deciding');
    expect(await statusSection('deciding').locator('[data-todo-id="credential:vreq"]').count()).toBe(1);
    expect(await statusSection('you').count()).toBe(0);
    // The task's label: deciding, no urgency, nobody asked.
    const label = await page.evaluate(() => (globalThis as any).eval(`taskLabel({ status: 'waiting', stage: 'do', waitingFor: { kind: 'human', detail: 'Use the Apple ID?' } },
      { kinds: ['credential'], open: 1, urgency: 2, held: 1, heldUntil: Date.now() + 300000 })`));
    expect(label).toMatchObject({ parts: [{ label: 'Authorizer deciding', tone: 'waiting' }], human: false, urgency: '' });
    // Its hold over, it is the normal ask.
    const after = await page.evaluate(() => (globalThis as any).eval(`taskLabel({ status: 'waiting', stage: 'do', waitingFor: { kind: 'human', detail: 'Use the Apple ID?' } },
      { kinds: ['credential'], open: 1, urgency: 2, held: 1, heldUntil: Date.now() - 1 })`));
    expect(after.human).toBe(true);
    if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, 'authorizer-first-deciding.png') });

    // ── Decide yourself ────────────────────────────────────────────────────
    await decide.click();
    // (The page re-renders on a task page; this harness renders by hand.)
    expect(await page.evaluate(() => (globalThis as any).eval('requestHeld.opened.has("vreq")'))).toBe(true);
    await render(deciding, false);
    await expect.poll(() => card.locator('[data-vreq-act="task"]').count()).toBe(1);
    expect(await card.locator('button.decide-yourself').count()).toBe(0);
    if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, 'authorizer-first-decide-yourself.png') });

    // ── Escalated ──────────────────────────────────────────────────────────
    await page.evaluate(() => (globalThis as any).eval('requestHeld.opened?.clear()'));
    await render(escalated, false);
    const asked = card.locator('.avatar-decision[data-state="escalated"]');
    expect(await asked.locator('a.avatar-decision-link').textContent()).toBe('✦Authorizer asked you');
    expect(await asked.locator('.info-dot').getAttribute('title')).toBe(escalated.reason);
    expect(await card.locator('[data-vreq-act="task"]').count()).toBe(1);
    expect(await statusSection('you').locator('[data-todo-id="credential:vreq"]').count()).toBe(1);
    expect(await statusSection('deciding').count()).toBe(0);
    if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, 'authorizer-first-escalated.png') });
    expect(errors).toEqual([]);
  } finally { await browser.close(); }
});
