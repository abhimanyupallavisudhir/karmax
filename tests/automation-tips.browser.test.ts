import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Automation tips (wiki features/automation-tips): the console's own markup and
 * CSS, with the gateway's answers stubbed. Review and Needs input show the tip
 * above the message box; an approval shows the Authorizer's floating where
 * toasts are. Only the links the server says the reader can act on show; ✕ and
 * "Don't show again" tell the server and put it away.
 * SHOTS=<dir> writes tip-{review,answer,approve}-{light,dark,phone}.png.
 */
type Tip = { kind: string; subject: string; taskId: string; taskNum: number; projectId: string; organizationId: string;
  projectName: string; organizationName: string; links: string[] };
const tipFor = (kind: string, links: string[]): Tip => ({ kind, subject: kind === 'approve' ? 'permission:preq_1' : 'task_1', taskId: 'task_1', taskNum: 1203,
  projectId: 'proj_app', organizationId: 'org', projectName: 'Website', organizationName: 'Acme', links });

let browser: Awaited<ReturnType<typeof chromium.launch>>;
beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
afterAll(async () => { await browser?.close(); });

async function open(viewport: { width: number; height: number }, theme: 'light' | 'dark') {
  const page = await browser.newPage({ viewport, deviceScaleFactor: 2 });
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const posted: Array<{ path: string; body: any }> = [];
  await page.route('http://tips.test/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<html data-theme="${theme}"><body class="tips-shot">
      <main class="tips-stage-main"><div class="ck-thread" id="ck-thread" data-task-id="task_1" data-role="do"><div class="thread" id="thread"></div></div>
      <div class="tips-stage-box"><div class="tips-stage-input">Message the agent…</div><div class="tips-stage-foot" id="tp-foot"></div></div></main>
      <div class="toasts" id="toasts" role="status" aria-live="polite"></div><div id="modal-root"></div></body></html>` });
    if (url.pathname.startsWith('/fonts/')) return route.fulfill({ body: fs.readFileSync(`web${url.pathname}`) });
    if (url.pathname.startsWith('/api/user/tips')) {
      posted.push({ path: url.pathname, body: route.request().postDataJSON() });
      return route.fulfill({ contentType: 'application/json', body: '{"ok":true}' });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  await page.goto('http://tips.test/');
  await page.addStyleTag({ content: fs.readFileSync('web/styles.css', 'utf8') });
  await page.addStyleTag({ content: `body.tips-shot { background: var(--paper); margin: 0; }
    .tips-stage-main { max-width: 680px; margin: 0 auto; padding: 22px 20px 120px; display: flex; flex-direction: column; gap: 12px; }
    .thread { display: flex; flex-direction: column; gap: 12px; }
    .tips-stage-box { display: flex; flex-direction: column; gap: 10px; }
    .tips-stage-input { border: 1px solid var(--line-strong); border-radius: var(--r-field); padding: 12px 14px; color: var(--ink-3); background: var(--surface); font-size: var(--fs-13); }
    .tips-stage-foot { display: flex; justify-content: flex-end; gap: 8px; }` });
  await page.addScriptTag({ content: fs.readFileSync('web/totp-qr.js', 'utf8') });
  await page.addScriptTag({ content: fs.readFileSync('web/markdown.js', 'utf8') });
  await page.addScriptTag({ content: fs.readFileSync('web/recipients.js', 'utf8') });
  await page.addScriptTag({ content: fs.readFileSync('web/app.js', 'utf8').replace(/^boot\(\)\.catch\(.*$/m, '') });
  await page.evaluate(() => (globalThis as any).eval(`Object.assign(S, { user: { id: 'abhi' }, organizationId: 'org', projectId: 'proj_app',
    organizations: [{ id: 'org', slug: 'acme', name: 'Acme' }], projects: [{ id: 'proj_app', name: 'Website', slug: 'website', organizationId: 'org' }],
    preferences: { dismissed: [] }, taskEvents: [], sessions: {}, meta: {} });`));
  return { page, errors, posted };
}

/** A task page's thread at the moment of a manual action, with the tip the server offered. */
async function renderTask(page: Page, kind: 'review' | 'answer', tip: Tip | null) {
  await page.evaluate(({ kind, tip }) => (globalThis as any).eval(`(() => {
    const kind = ${JSON.stringify(kind)}, tip = ${JSON.stringify(tip)};
    autoTipAsked.clear();
    autoTipAsked.set(kind + ':task_1', tip);
    const review = kind === 'review';
    const v = { taskId: 'task_1', projectId: 'proj_app', stage: review ? 'review' : 'do', status: 'waiting',
      waitingFor: { kind: 'human', audience: ['@creator'], ...(review ? {} : { reason: 'input' }) },
      reviewInfo: review ? { caption: 'Check the new pricing page in light and dark, then confirm.', actions: [{ kind: 'open', label: 'pricing-light.png', target: 'shots/pricing-light.png' }] } : {},
      actions: review ? [{ type: 'confirm', label: 'Confirm', enabled: true }] : [],
      todos: { reviewsForYou: review ? ['task_1'] : [], items: review ? [] : [{ id: 'question:wait', kind: 'question', wait: true, mayDecide: true, section: 'you', title: 'Which plan should be the default?' }] } };
    S.view = v; S.selected = 'task_1';
    const agent = review
      ? '<div class="msg agent"><div class="role">Agent</div><div class="md"><p>The pricing page is rebuilt with the three plans and the yearly switch. Screenshots are in the review.</p></div></div>'
      : '<div class="msg agent input-request"><div class="msg-meta"><span class="role">Input requested</span></div><div class="msg-text md"><p>Should <b>Team</b> or <b>Pro</b> be the plan selected by default on the pricing page?</p></div></div>';
    document.getElementById('thread').innerHTML = agent + (review ? conversationReviewInfo(v, true) : '') + autoTipSlotHtml(v);
    document.getElementById('tp-foot').innerHTML = review ? '<button class="btn primary">Confirm</button>' : '<button class="btn primary">Send</button>';
  })()`), { kind, tip });
}

async function renderApproval(page: Page, tip: Tip) {
  await page.evaluate(({ tip }) => (globalThis as any).eval(`(() => {
    S.view = null;
    document.getElementById('thread').innerHTML = '<div class="msg agent"><div class="role">Agent</div><div class="md"><p>Thanks — access granted, carrying on with the deploy.</p></div></div>'
      + '<div class="msg agent"><div class="role">Approval requests</div><div class="approval-request-help">✓ Approved: let #1203 deploy to Cloudflare Workers</div></div>';
    document.getElementById('tp-foot').innerHTML = '';
    document.getElementById('toasts').innerHTML = autoTipHtml(${JSON.stringify(tip)}, { floating: true });
  })()`), { tip });
}

describe('automation tips in the console', () => {
  const ALL = ['task', 'project', 'organization'];
  for (const [name, viewport] of [['light', { width: 900, height: 600 }], ['dark', { width: 900, height: 600 }], ['phone', { width: 390, height: 760 }]] as const) {
    it(`renders each tip (${name})`, async () => {
      const { page, errors } = await open(viewport, name === 'dark' ? 'dark' : 'light');
      try {
        for (const kind of ['review', 'answer'] as const) {
          await renderTask(page, kind, tipFor(kind, ALL));
          const tip = page.locator(`.auto-tip[data-auto-tip="${kind}"]`);
          expect(await tip.isVisible()).toBe(true);
          if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `tip-${kind}-${name}.png`) });
        }
        await renderApproval(page, tipFor('approve', ['store']));
        expect(await page.locator('.auto-tip-float .auto-tip-risk').isVisible()).toBe(true);
        await page.waitForTimeout(300); // its entry animation
        if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `tip-approve-${name}.png`) });
        expect(errors).toEqual([]);
      } finally { await page.close(); }
    });
  }
});

describe('switching mid-wait', () => {
  it('keeps the unsent draft, and one compact line says the agent took over', async () => {
    const { page, errors } = await open({ width: 900, height: 700 }, 'light');
    try {
      const render = (takenOver: boolean) => page.evaluate((takenOver) => (globalThis as any).eval(`(() => {
        const takenOver = ${JSON.stringify(takenOver)};
        autoTipAsked.clear();
        const messages = [
          { id: 'm1', role: 'user', text: 'Rebuild the pricing page.', ts: 1 },
          { id: 'm2', role: 'agent', text: 'Should Team or Pro be selected by default?', ts: 2, asks: true },
          ...(takenOver ? [{ id: 'takeover-2', role: 'system', to: [], text: 'The agent Responder took over this question.', ts: 3 }] : []),
        ];
        const v = { taskId: 'task_1', projectId: 'proj_app', stage: 'do', status: 'waiting',
          waitingFor: takenOver ? { kind: 'responder', detail: 'Should Team or Pro be selected by default?' }
            : { kind: 'human', audience: ['@creator'], reason: 'input', route: 'responder', detail: 'Should Team or Pro be selected by default?' },
          messages, actions: [{ name: 'followUp', kind: 'signal', label: 'Send', enabled: true }], transcripts: [],
          todos: { reviewsForYou: [], items: takenOver ? [] : [{ id: 'question:wait', kind: 'question', wait: true, mayDecide: true, section: 'you', title: 'Team or Pro?' }] } };
        S.view = v; S.selected = 'task_1';
        const main = document.querySelector('.tips-stage-main');
        main.id = 'main';
        main.innerHTML = '<div class="ck-pane">' + conversationPane(v, { role: 'do', shared: true, messages }) + '</div>';
        wireFollowups(v);
      })()`), takenOver);
      await render(false);
      // The person types an answer (the composer keeps it as the task's draft)…
      await page.locator('.followup-input').first().fill('Pro — most teams pick it.');
      // The person follows "this task" and an agent takes over; the page repaints.
      await render(true);
      expect(await page.locator('.followup-input').first().inputValue()).toBe('Pro — most teams pick it.');
      const note = page.locator('.msg', { hasText: 'The agent Responder took over this question.' });
      expect(await note.count()).toBe(1);
      if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, 'takeover-note.png') });
      expect((await note.boundingBox())!.height).toBeLessThan(60);
      if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, 'takeover-note.png') });
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });
});
