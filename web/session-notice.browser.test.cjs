// Real DOM coverage for the notice a turn leaves when its agent's session was
// not backed up (pramana#231, src/agent/session-notice.ts): one line, the
// rest in its ⓘ tooltip, and "Turn on Long-running" while it can be taken.
// Run: node web/session-notice.browser.test.cjs [screenshot.png]
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 120 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.route('**/*', async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname.startsWith('/api/')) return route.fulfill({ json: [] });
      const file = path.join(__dirname, pathname === '/' ? 'index.html' : pathname);
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return route.abort();
      let body = fs.readFileSync(file, 'utf8');
      if (pathname === '/app.js') body = body.replace(/^boot\(\)\.catch\(.*$/m, 'window.noticeTest = { S, renderConversationEntry };');
      return route.fulfill({ body, contentType: file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' });
    });
    await page.goto('http://notice.test/');
    await page.waitForFunction(() => window.noticeTest);
    const detail = 'The agent’s session (what it remembers of this task) is on the computer it works on, and its next turns continue it there. '
      + 'If that computer were lost (its disk deleted, or the task moved to another computer), the agent would resume from its backup of 2026-12-14 09:30 UTC and forget what came after. '
      + 'Long-running keeps it small: the agent works from its working memory and starts fresh sessions.';
    const render = (view, activity) => page.evaluate(({ view, activity }) => {
      const t = window.noticeTest;
      document.body.innerHTML = `<main class="task-page"><div class="thread" style="padding:16px">${t.renderConversationEntry({ type: 'activity', activity, ts: Date.parse('2026-12-14T10:01:58Z') }, view)}</div></main>`;
      const row = document.querySelector('.agent-activity');
      return { text: row.innerText.replace(/\s+/g, ' ').trim(), tip: row.querySelector('.info-dot')?.title, details: !!row.querySelector('details'),
        button: row.querySelector('[data-long-running-on]')?.textContent || null };
    }, { view, activity });
    const tooLarge = { id: 'acp-session-export', kind: 'status', phase: 'completed', compact: true, suggest: 'long-running',
      title: 'Agent’s session not backed up: 1.1 GB, over 1 GB', detail };
    const view = { taskId: 't1', longRunning: false, editableParams: ['longRunning'] };
    const shown = await render(view, tooLarge);
    assert.match(shown.text, /^· Agent’s session not backed up: 1\.1 GB, over 1 GB ⓘ Turn on Long-running/);
    assert.equal(shown.tip, detail);
    assert.equal(shown.details, false, 'the detail is a tooltip, not a Details fold');
    assert.equal(shown.button, 'Turn on Long-running');
    if (process.argv[2]) await page.screenshot({ path: process.argv[2] });
    // Already long-running, or not the person's to change: no button.
    assert.equal((await render({ ...view, longRunning: true }, tooLarge)).button, null);
    assert.equal((await render({ ...view, editableParams: [] }, tooLarge)).button, null);
    // A failure that may pass: one line, no step to take.
    const passing = await render(view, { id: 'acp-session-export', kind: 'status', phase: 'completed', compact: true,
      title: 'Agent’s session not backed up this turn', detail: `${detail} Cause: could not reach the sandbox` });
    assert.equal(passing.button, null);
    assert.match(passing.tip, /Cause: could not reach the sandbox$/);
    assert.deepEqual(errors, []);
    console.log('session-notice browser test passed');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
